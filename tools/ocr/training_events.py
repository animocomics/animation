#!/usr/bin/env python3
"""Validate aggregate-only step logs without importing the training runtime."""
from __future__ import annotations

import json
import math
import re
from pathlib import Path
from typing import Any

TRAINING_EVENT_TYPES = frozenset({
    "run_started",
    "epoch_started",
    "optimizer_step_checkpointed",
    "epoch_completed",
    "training_stopped",
    "training_completed",
})
TRAINING_EVENT_INTEGER_FIELDS = frozenset({
    "epoch",
    "target_epochs",
    "batch",
    "batch_total",
    "completed_epochs",
    "completed_batches",
    "rows_seen",
    "training_rows",
    "resumed_from_epoch",
    "resumed_from_batch",
})
TRAINING_EVENT_FLOAT_FIELDS = frozenset({
    "average_in_sample_loss",
    "epoch_loss_sum",
    "elapsed_epoch_seconds",
    "elapsed_training_seconds",
})
TRAINING_EVENT_FIELDS = frozenset({
    "epoch",
    "target_epochs",
    "batch",
    "batch_total",
    "completed_epochs",
    "current_epoch",
    "completed_batches",
    "rows_seen",
    "training_rows",
    "average_in_sample_loss",
    "epoch_loss_sum",
    "elapsed_epoch_seconds",
    "elapsed_training_seconds",
    "resumed_from_epoch",
    "resumed_from_batch",
    "dataset_fingerprint",
})


def validate_training_event_log(path: Path, *, allow_missing: bool = False) -> tuple[int, int, dict[str, Any] | None]:
    """Validate aggregate-only JSONL progress events and return count, bytes, and last record."""
    if not path.exists():
        if allow_missing:
            return 0, 0, None
        raise FileNotFoundError(f"training step log is missing: {path}")
    if path.is_symlink() or not path.is_file():
        raise ValueError("training step log must be a regular file")
    count = 0
    last_record = None
    with path.open("r", encoding="utf-8") as source:
        for line_number, line in enumerate(source, start=1):
            try:
                record = json.loads(line)
            except json.JSONDecodeError as error:
                raise ValueError(f"training step log is malformed at line {line_number}") from error
            if not isinstance(record, dict) or not isinstance(record.get("event"), str):
                raise ValueError(f"training step log has an invalid record at line {line_number}")
            if record["event"] not in TRAINING_EVENT_TYPES:
                raise ValueError(f"training step log has an unknown event at line {line_number}")
            if not isinstance(record.get("recorded_at_utc"), str) or not record["recorded_at_utc"]:
                raise ValueError(f"training step log has no timestamp at line {line_number}")
            unexpected = set(record) - (TRAINING_EVENT_FIELDS | {"recorded_at_utc", "event"})
            if unexpected:
                raise ValueError(f"training step log contains prohibited fields at line {line_number}")
            fingerprint = record.get("dataset_fingerprint")
            if fingerprint is not None and (not isinstance(fingerprint, str) or not re.fullmatch(r"[0-9a-f]{64}", fingerprint)):
                raise ValueError(f"training step log has an invalid dataset fingerprint at line {line_number}")
            for field, value in record.items():
                if field in {"recorded_at_utc", "event", "dataset_fingerprint", "current_epoch"}:
                    continue
                if field in TRAINING_EVENT_INTEGER_FIELDS:
                    valid_number = type(value) is int and value >= 0
                elif field in TRAINING_EVENT_FLOAT_FIELDS:
                    valid_number = (
                        isinstance(value, (int, float))
                        and not isinstance(value, bool)
                        and math.isfinite(float(value))
                        and value >= 0
                    )
                else:
                    valid_number = False
                if not valid_number:
                    raise ValueError(f"training step log has an invalid aggregate value at line {line_number}: {field}")
            if record.get("current_epoch") is not None and (
                type(record["current_epoch"]) is not int or record["current_epoch"] < 1
            ):
                raise ValueError(f"training step log has an invalid current epoch at line {line_number}")
            count += 1
            last_record = record
    return count, path.stat().st_size, last_record
