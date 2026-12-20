#!/usr/bin/env python3
"""Safe, atomic checkpoint helpers for resumable mixed OCR training."""
from __future__ import annotations

import math
import os
import pickle
import random
from pathlib import Path
from typing import Any, Mapping

import numpy as np
import torch

from training_events import validate_training_event_log

CHECKPOINT_FORMAT_VERSION = 2


def capture_rng_state() -> dict[str, Any]:
    """Capture CPU RNGs as tensors and built-in values so weights-only loading stays safe."""
    numpy_state = np.random.get_state()
    return {
        "python": random.getstate(),
        "numpy": {
            "bit_generator": str(numpy_state[0]),
            "keys": numpy_state[1].astype(np.uint32, copy=False).tolist(),
            "position": int(numpy_state[2]),
            "has_gaussian": int(numpy_state[3]),
            "cached_gaussian": float(numpy_state[4]),
        },
        "torch_cpu": torch.get_rng_state().cpu(),
    }


def _nested_tuple(value: Any) -> Any:
    if isinstance(value, (list, tuple)):
        return tuple(_nested_tuple(item) for item in value)
    return value


def restore_rng_state(state: Mapping[str, Any]) -> None:
    """Restore the RNG states saved after the last completed optimizer step."""
    try:
        python_state = _nested_tuple(state["python"])
        numpy_state = state["numpy"]
        torch_state = state["torch_cpu"]
        random.setstate(python_state)
        np.random.set_state((
            str(numpy_state["bit_generator"]),
            np.asarray(numpy_state["keys"], dtype=np.uint32),
            int(numpy_state["position"]),
            int(numpy_state["has_gaussian"]),
            float(numpy_state["cached_gaussian"]),
        ))
        if not isinstance(torch_state, torch.Tensor):
            raise TypeError("torch RNG state must be a tensor")
        torch.set_rng_state(torch_state.detach().cpu().to(dtype=torch.uint8))
    except (KeyError, TypeError, ValueError, IndexError, RuntimeError) as error:
        raise ValueError("resume checkpoint has invalid RNG state") from error


def save_resume_checkpoint(path: Path, payload: Mapping[str, Any]) -> None:
    """Replace a checkpoint atomically, leaving the previous optimizer-step checkpoint on write failure."""
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    checkpoint = dict(payload)
    checkpoint["format_version"] = CHECKPOINT_FORMAT_VERSION
    try:
        with temporary.open("wb") as destination:
            torch.save(checkpoint, destination)
            destination.flush()
            os.fsync(destination.fileno())
        os.replace(temporary, path)
        try:
            directory_fd = os.open(path.parent, os.O_RDONLY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
        except OSError:
            # Some filesystems do not expose directory fsync; the file itself was flushed.
            pass
    finally:
        try:
            temporary.unlink()
        except FileNotFoundError:
            pass


def load_resume_checkpoint(path: Path, expected_contract: Mapping[str, Any]) -> dict[str, Any]:
    """Load a workflow-produced checkpoint and refuse incompatible data/configuration."""
    if not path.is_file():
        raise FileNotFoundError(f"resume checkpoint is missing: {path}")
    try:
        checkpoint = torch.load(path, map_location="cpu", weights_only=True)
    except (OSError, RuntimeError, ValueError, EOFError, pickle.UnpicklingError) as error:
        raise ValueError(f"resume checkpoint could not be loaded safely: {path}") from error
    if not isinstance(checkpoint, dict):
        raise ValueError("resume checkpoint format is unsupported")
    checkpoint_version = checkpoint.get("format_version")
    if type(checkpoint_version) is not int or checkpoint_version not in (1, CHECKPOINT_FORMAT_VERSION):
        raise ValueError("resume checkpoint format is unsupported")
    actual_contract = checkpoint.get("contract")
    if not isinstance(actual_contract, dict):
        raise ValueError("resume checkpoint is missing its training contract")
    expected = dict(expected_contract)
    if actual_contract != expected:
        differing = sorted(
            key for key in set(actual_contract) | set(expected)
            if actual_contract.get(key) != expected.get(key)
        )
        names = ", ".join(differing) or "unknown fields"
        raise ValueError(f"resume checkpoint does not match the current data/training configuration: {names}")

    completed_epochs = checkpoint.get("completed_epochs")
    max_epochs = int(expected.get("epochs", 0))
    if type(completed_epochs) is not int or not 0 <= completed_epochs <= max_epochs:
        raise ValueError("resume checkpoint has an invalid completed-epoch count")
    if checkpoint_version == 1:
        legacy_required = ("model_state", "optimizer_state", "history", "rng_state", "training_seconds")
        missing = [key for key in legacy_required if key not in checkpoint]
        if missing:
            raise ValueError(f"resume checkpoint is incomplete: {', '.join(missing)}")
        checkpoint.update({
            "current_epoch": completed_epochs + 1,
            "completed_batches": 0,
            "epoch_rows_seen": 0,
            "epoch_loss_sum": 0.0,
            "epoch_elapsed_seconds": 0.0,
        })
        checkpoint["format_version"] = CHECKPOINT_FORMAT_VERSION
    required = (
        "current_epoch",
        "completed_batches",
        "epoch_rows_seen",
        "epoch_loss_sum",
        "epoch_elapsed_seconds",
        "model_state",
        "optimizer_state",
        "history",
        "rng_state",
        "training_seconds",
    )
    missing = [key for key in required if key not in checkpoint]
    if missing:
        raise ValueError(f"resume checkpoint is incomplete: {', '.join(missing)}")
    if not isinstance(checkpoint["model_state"], dict) or not isinstance(checkpoint["optimizer_state"], dict):
        raise ValueError("resume checkpoint model or optimizer state is malformed")
    if not isinstance(checkpoint["history"], list) or len(checkpoint["history"]) != completed_epochs:
        raise ValueError("resume checkpoint training history does not match its completed-epoch count")

    current_epoch = checkpoint["current_epoch"]
    completed_batches = checkpoint["completed_batches"]
    epoch_rows_seen = checkpoint["epoch_rows_seen"]
    training_rows = int(expected.get("training_rows", 0))
    batch_size = int(expected.get("batch_size", 0))
    if type(current_epoch) is not int or current_epoch != completed_epochs + 1 or current_epoch > max_epochs + 1:
        raise ValueError("resume checkpoint has an invalid current epoch")
    if type(completed_batches) is not int or type(epoch_rows_seen) is not int:
        raise ValueError("resume checkpoint batch counters are malformed")
    if training_rows < 1 or batch_size < 1:
        raise ValueError("resume contract is missing its dataset row count or batch size")
    batch_total = (training_rows + batch_size - 1) // batch_size
    if not 0 <= completed_batches <= batch_total:
        raise ValueError("resume checkpoint has an invalid completed-batch count")
    if current_epoch == max_epochs + 1 and completed_batches != 0:
        raise ValueError("a fully completed checkpoint cannot have an active batch")
    expected_rows_seen = min(completed_batches * batch_size, training_rows)
    if epoch_rows_seen != expected_rows_seen:
        raise ValueError("resume checkpoint row count does not match its completed batches")
    if completed_batches == 0 and float(checkpoint["epoch_loss_sum"]) != 0.0:
        raise ValueError("an empty in-progress epoch cannot have accumulated loss")
    if (
        not isinstance(checkpoint["epoch_loss_sum"], (int, float))
        or not math.isfinite(float(checkpoint["epoch_loss_sum"]))
        or checkpoint["epoch_loss_sum"] < 0
    ):
        raise ValueError("resume checkpoint accumulated epoch loss is invalid")
    for key, label in (
        ("training_seconds", "elapsed training time"),
        ("epoch_elapsed_seconds", "elapsed epoch time"),
    ):
        value = checkpoint[key]
        if not isinstance(value, (int, float)) or not math.isfinite(float(value)) or value < 0:
            raise ValueError(f"resume checkpoint {label} is invalid")
    if completed_batches == 0 and float(checkpoint["epoch_elapsed_seconds"]) != 0.0:
        raise ValueError("an empty in-progress epoch cannot have elapsed epoch time")
    if not isinstance(checkpoint["rng_state"], dict):
        raise ValueError("resume checkpoint RNG state is malformed")
    return checkpoint


def write_json_atomic(path: Path, data: Mapping[str, Any]) -> None:
    """Atomically write small, non-sensitive progress metadata next to the binary checkpoint."""
    import json

    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.{os.getpid()}.tmp")
    try:
        temporary.write_text(json.dumps(dict(data), ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(temporary, path)
    finally:
        try:
            temporary.unlink()
        except FileNotFoundError:
            pass
