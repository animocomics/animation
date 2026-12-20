#!/usr/bin/env python3
"""Validate a mixed OCR recovery artifact without exposing source examples."""
from __future__ import annotations

import argparse
import json
import math
import pickle
from pathlib import Path
from typing import Any

from training_events import validate_training_event_log

CHECKPOINT_KEYS = frozenset({
    "format_version",
    "contract",
    "completed_epochs",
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
})
CONTRACT_KEYS = frozenset({
    "architecture",
    "target_height",
    "epochs",
    "batch_size",
    "seed",
    "training_rows",
    "characters",
    "source_revisions",
    "source_split_rows",
    "dataset_fingerprint",
})


def _require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def _assert_no_private_sample_fields(value: Any, location: str = "artifact") -> None:
    prohibited = {"image", "image_path", "sample_id", "text", "transcript", "prediction", "raw_image"}
    if isinstance(value, dict):
        for key, nested in value.items():
            _require(str(key).lower() not in prohibited, f"{location} contains a prohibited sample field")
            _assert_no_private_sample_fields(nested, location)
    elif isinstance(value, (list, tuple)):
        for nested in value:
            _assert_no_private_sample_fields(nested, location)


def verify_resume_artifact(directory: Path, *, allow_legacy: bool = False) -> dict[str, Any]:
    directory = directory.resolve()
    checkpoint_path = directory / "training-resume.pt"
    progress_path = directory / "training-progress.json"
    manifest_path = directory / "training-checkpoint-ready.json"
    event_log_path = directory / "training-step-events.jsonl"
    for required_path in (checkpoint_path, progress_path):
        _require(required_path.is_file() and not required_path.is_symlink(), f"resume artifact is missing {required_path.name}")
    _require(checkpoint_path.stat().st_size > 0, "resume checkpoint is empty")

    try:
        import torch

        checkpoint = torch.load(checkpoint_path, map_location="cpu", weights_only=True)
    except (OSError, RuntimeError, ValueError, EOFError, pickle.UnpicklingError) as error:
        raise ValueError("resume checkpoint could not be loaded safely") from error
    _require(isinstance(checkpoint, dict), "resume checkpoint must be a dictionary")
    _assert_no_private_sample_fields(checkpoint, "resume checkpoint")
    _require(set(checkpoint) == CHECKPOINT_KEYS, "resume checkpoint has an unexpected or missing field")
    _require(checkpoint.get("format_version") == 2, "resume checkpoint uses an unsupported format")
    contract = checkpoint.get("contract")
    _require(isinstance(contract, dict) and set(contract) == CONTRACT_KEYS, "resume checkpoint contract is malformed")
    _require(isinstance(contract.get("architecture"), str) and contract["architecture"], "resume architecture is missing")
    _require(type(contract.get("target_height")) is int and contract["target_height"] >= 32, "resume image height is invalid")
    epochs = contract.get("epochs")
    batch_size = contract.get("batch_size")
    training_rows = contract.get("training_rows")
    _require(type(epochs) is int and epochs >= 1, "resume epoch count is invalid")
    _require(type(batch_size) is int and batch_size >= 1, "resume batch size is invalid")
    _require(type(training_rows) is int and training_rows >= 1, "resume training row count is invalid")
    _require(type(contract.get("seed")) is int and contract["seed"] >= 0, "resume seed is invalid")
    fingerprint = contract.get("dataset_fingerprint")
    _require(isinstance(fingerprint, str) and len(fingerprint) == 64 and all(c in "0123456789abcdef" for c in fingerprint), "resume dataset fingerprint is invalid")
    _require(isinstance(contract.get("source_revisions"), dict), "resume source revisions are malformed")
    _require(isinstance(contract.get("source_split_rows"), dict), "resume source split counts are malformed")
    _require(isinstance(contract.get("characters"), list) and len(contract["characters"]) >= 2, "resume vocabulary is malformed")

    completed_epochs = checkpoint.get("completed_epochs")
    current_epoch = checkpoint.get("current_epoch")
    completed_batches = checkpoint.get("completed_batches")
    rows_seen = checkpoint.get("epoch_rows_seen")
    _require(type(completed_epochs) is int and 0 <= completed_epochs <= epochs, "resume completed-epoch count is invalid")
    _require(type(current_epoch) is int and current_epoch == completed_epochs + 1 and current_epoch <= epochs + 1, "resume current epoch is invalid")
    _require(type(completed_batches) is int and type(rows_seen) is int, "resume batch counters are malformed")
    batch_total = (training_rows + batch_size - 1) // batch_size
    _require(0 <= completed_batches <= batch_total, "resume completed-batch count is invalid")
    _require(rows_seen == min(completed_batches * batch_size, training_rows), "resume rows seen do not match the completed batches")
    _require(not (current_epoch == epochs + 1 and completed_batches), "completed resume checkpoint still has an active batch")
    for key in ("epoch_loss_sum", "epoch_elapsed_seconds", "training_seconds"):
        value = checkpoint.get(key)
        _require(isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(float(value)) and value >= 0, f"resume {key} is invalid")
    history = checkpoint.get("history")
    _require(isinstance(history, list) and len(history) == completed_epochs, "resume history does not match completed epochs")
    for index, item in enumerate(history, start=1):
        _require(
            isinstance(item, dict)
            and set(item) == {"epoch", "training_loss"}
            and item.get("epoch") == index
            and isinstance(item.get("training_loss"), (int, float))
            and math.isfinite(float(item["training_loss"]))
            and item["training_loss"] >= 0,
            "resume loss history is malformed",
        )

    try:
        progress = json.loads(progress_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise ValueError("resume progress JSON is malformed") from error
    _assert_no_private_sample_fields(progress, "resume progress")
    _require(isinstance(progress, dict), "resume progress must be a JSON object")
    expected_current_epoch = current_epoch if current_epoch <= epochs else None
    expected_progress = {
        "checkpoint_format_version": 2,
        "completed_epochs": completed_epochs,
        "target_epochs": epochs,
        "current_epoch": expected_current_epoch,
        "completed_batches": completed_batches,
        "epoch_rows_seen": rows_seen,
        "training_rows": training_rows,
        "batch_size": batch_size,
        "seed": contract["seed"],
        "epoch_loss_sum": checkpoint["epoch_loss_sum"],
        "dataset_fingerprint": fingerprint,
        "source_revisions": contract["source_revisions"],
        "source_split_rows": contract["source_split_rows"],
        "history": history,
    }
    for key, expected in expected_progress.items():
        _require(progress.get(key) == expected, f"resume progress disagrees with checkpoint: {key}")
    _require(progress.get("status") in {"ready_to_train", "in_epoch", "resumable", "complete"}, "resume progress status is invalid")

    if not manifest_path.exists():
        _require(allow_legacy, "resume artifact is missing its checkpoint-ready manifest")
        event_count, _, last_event = validate_training_event_log(event_log_path, allow_missing=True)
        if last_event is not None:
            _verify_last_event(last_event, checkpoint, contract)
        return {
            "legacy": True,
            "completed_epochs": completed_epochs,
            "current_epoch": expected_current_epoch,
            "completed_batches": completed_batches,
            "training_rows": training_rows,
            "dataset_fingerprint": fingerprint,
            "step_event_count": event_count,
        }
    _require(manifest_path.is_file() and not manifest_path.is_symlink(), "checkpoint-ready manifest is not a regular file")
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise ValueError("checkpoint-ready manifest is malformed") from error
    _require(isinstance(manifest, dict) and manifest.get("format_version") == 1, "checkpoint-ready manifest format is unsupported")
    expected_manifest = {
        "completed_epochs": completed_epochs,
        "current_epoch": expected_current_epoch,
        "completed_batches": completed_batches,
        "epoch_rows_seen": rows_seen,
        "training_rows": training_rows,
        "dataset_fingerprint": fingerprint,
    }
    for key, expected in expected_manifest.items():
        _require(manifest.get(key) == expected, f"checkpoint-ready manifest disagrees with checkpoint: {key}")
    checkpoint_identity = manifest.get("checkpoint")
    _require(isinstance(checkpoint_identity, dict), "checkpoint-ready manifest has no checkpoint identity")
    _require(checkpoint_identity.get("size_bytes") == checkpoint_path.stat().st_size, "resume checkpoint size disagrees with its manifest")
    _require(isinstance(checkpoint_identity.get("inode"), str) and checkpoint_identity["inode"].isdigit(), "checkpoint inode metadata is invalid")
    _require(isinstance(checkpoint_identity.get("mtime_ns"), str) and checkpoint_identity["mtime_ns"].isdigit(), "checkpoint timestamp metadata is invalid")
    _require(manifest.get("progress_size_bytes") == progress_path.stat().st_size, "resume progress size disagrees with its manifest")
    event_count, event_bytes, last_event = validate_training_event_log(event_log_path)
    _require(manifest.get("step_event_count") == event_count, "resume event count disagrees with its manifest")
    _require(manifest.get("step_event_log_bytes") == event_bytes, "resume event log size disagrees with its manifest")
    _require(last_event is not None, "resume event log is empty")
    _verify_last_event(last_event, checkpoint, contract)
    return {
        "legacy": False,
        "completed_epochs": completed_epochs,
        "current_epoch": expected_current_epoch,
        "completed_batches": completed_batches,
        "training_rows": training_rows,
        "dataset_fingerprint": fingerprint,
        "step_event_count": event_count,
    }


def _verify_last_event(event: dict[str, Any], checkpoint: dict[str, Any], contract: dict[str, Any]) -> None:
    expected = {
        "completed_epochs": checkpoint["completed_epochs"],
        "current_epoch": checkpoint["current_epoch"] if checkpoint["current_epoch"] <= contract["epochs"] else None,
        "completed_batches": checkpoint["completed_batches"],
        "rows_seen": checkpoint["epoch_rows_seen"],
        "training_rows": contract["training_rows"],
        "dataset_fingerprint": contract["dataset_fingerprint"],
    }
    for key, value in expected.items():
        _require(event.get(key) == value, f"last training event disagrees with checkpoint: {key}")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--directory", type=Path, required=True, help="directory containing a downloaded recovery artifact")
    parser.add_argument("--allow-legacy", action="store_true", help="allow older checkpoint artifacts without a step log/ready manifest")
    arguments = parser.parse_args()
    result = verify_resume_artifact(arguments.directory, allow_legacy=arguments.allow_legacy)
    position = (
        f"complete epochs={result['completed_epochs']}"
        if result["current_epoch"] is None
        else f"epoch={result['current_epoch']} batches={result['completed_batches']}"
    )
    print(
        f"Verified {'legacy ' if result['legacy'] else ''}aggregate-only OCR recovery artifact: {position}; "
        f"rows={result['training_rows']} events={result['step_event_count']}"
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
