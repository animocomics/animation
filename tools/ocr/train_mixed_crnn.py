#!/usr/bin/env python3
"""Train one experimental Persian line OCR model on every row from both approved datasets.

All DastKhat and Reza2kn rows are training inputs at the operator's direction. No row-level
validation split is made; consequently, this script reports training loss only and makes no
independent CER/WER claim for the resulting checkpoint.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import random
import shutil
import signal
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import torch
from torch import nn

from crnn_model import BLANK_INDEX, UNKNOWN_CHARACTER, PersianCRNN
from mixed_training_data import load_mixed_records
from train_crnn import LineDataset, run_epoch
from training_checkpoint import (
    capture_rng_state,
    load_resume_checkpoint,
    restore_rng_state,
    save_resume_checkpoint,
    write_json_atomic,
)
from training_events import validate_training_event_log

ARCHITECTURE = "PersianCRNN-CNN-BiLSTM-CTC-v1"
TARGET_HEIGHT = 48
CHECKPOINT_EVERY_BATCHES = 1


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, required=True, help="complete `both` fetch of DastKhat and Reza2kn")
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--epochs", type=int, default=20)
    parser.add_argument("--batch-size", type=int, default=8)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--resume-from", type=Path, help="compatible checkpoint from a prior workflow run; resumes within an epoch when possible")
    args = parser.parse_args()
    if args.epochs < 1 or args.epochs > 100 or not 1 <= args.batch_size <= 32 or args.seed < 0:
        parser.error("epochs must be 1-100, batch size 1-32, and seed nonnegative")
    return args


def _dataset_fingerprint(rows: list[dict[str, Any]]) -> str:
    """Fingerprint immutable source row identities, labels, dimensions, and prepared image hashes."""
    digest = hashlib.sha256()
    stable_fields = ("dataset", "split", "row_index", "sample_id", "image", "sha256", "width", "height", "text")
    for row in rows:
        identity = {field: row.get(field) for field in stable_fields}
        encoded = json.dumps(identity, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
        digest.update(encoded)
        digest.update(b"\n")
    return digest.hexdigest()


def _write_json(path: Path, data: dict[str, Any]) -> None:
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def _append_training_event(path: Path, event: str, **fields: Any) -> None:
    """Append aggregate-only progress and flush it before publishing a ready manifest."""
    path.parent.mkdir(parents=True, exist_ok=True)
    record = {
        "recorded_at_utc": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "event": event,
        **fields,
    }
    with path.open("a", encoding="utf-8") as destination:
        destination.write(json.dumps(record, ensure_ascii=False, separators=(",", ":")) + "\n")
        destination.flush()


def main() -> int:
    args = parse_args()
    stop_requested = False

    def request_graceful_stop(signum: int, _frame: Any) -> None:
        nonlocal stop_requested
        stop_requested = True
        print(f"TRAIN state=stop_requested signal={signal.Signals(signum).name}; saving the last completed optimizer step", flush=True)

    signal.signal(signal.SIGINT, request_graceful_stop)
    signal.signal(signal.SIGTERM, request_graceful_stop)
    random.seed(args.seed)
    np.random.seed(args.seed)
    torch.manual_seed(args.seed)
    torch.set_num_threads(max(1, min(2, torch.get_num_threads())))
    device = torch.device("cpu")

    rows, source_metadata = load_mixed_records(args.data_dir)
    text_characters = sorted({character for row in rows for character in row["text"]})
    characters = ["<BLANK>", *[character for character in text_characters if character != UNKNOWN_CHARACTER], UNKNOWN_CHARACTER]
    char_to_index = {character: index for index, character in enumerate(characters) if index > BLANK_INDEX}
    if len(char_to_index) <= 1:
        raise ValueError("the mixed training data contains too few distinct characters")

    dataset = LineDataset(rows, char_to_index, TARGET_HEIGHT, augment=True)
    dataset.characters = characters
    if dataset.unknown_characters:
        raise ValueError("vocabulary was built from all training rows but still has unknown-character occurrences")

    metadata_by_repo = source_metadata["datasets"]
    source_revisions = {repo: report.get("source_revision") for repo, report in sorted(metadata_by_repo.items())}
    source_split_rows = dict(sorted(source_metadata["source_split_rows"].items()))
    contract = {
        "architecture": ARCHITECTURE,
        "target_height": TARGET_HEIGHT,
        "epochs": args.epochs,
        "batch_size": args.batch_size,
        "seed": args.seed,
        "training_rows": len(rows),
        "characters": characters,
        "source_revisions": source_revisions,
        "source_split_rows": source_split_rows,
        "dataset_fingerprint": _dataset_fingerprint(rows),
    }

    model = PersianCRNN(class_count=len(characters)).to(device)
    loss_function = nn.CTCLoss(blank=BLANK_INDEX, zero_infinity=True)
    optimizer = torch.optim.AdamW(model.parameters(), lr=1e-3, weight_decay=1e-4)
    args.output_dir.mkdir(parents=True, exist_ok=True)
    resume_path = args.output_dir / "training-resume.pt"
    progress_path = args.output_dir / "training-progress.json"
    event_log_path = args.output_dir / "training-step-events.jsonl"
    ready_manifest_path = args.output_dir / "training-checkpoint-ready.json"
    history: list[dict[str, float | int]] = []
    completed_epochs = 0
    current_epoch = 1
    completed_batches = 0
    epoch_rows_seen = 0
    epoch_loss_sum = 0.0
    epoch_elapsed_before_resume = 0.0
    training_seconds = 0.0

    print(
        f"TRAIN state=ready rows={len(rows)} classes={len(characters)} "
        f"sources={source_split_rows} device={device.type} "
        f"image_cache_budget_mib={dataset.image_cache_stats()['budget_bytes'] // (1024 * 1024)}",
        flush=True,
    )
    print("TRAIN policy=all_rows_no_holdout_no_independent_metrics", flush=True)

    if args.resume_from:
        resumed = load_resume_checkpoint(args.resume_from, contract)
        model.load_state_dict(resumed["model_state"])
        optimizer.load_state_dict(resumed["optimizer_state"])
        completed_epochs = int(resumed["completed_epochs"])
        current_epoch = int(resumed["current_epoch"])
        completed_batches = int(resumed["completed_batches"])
        epoch_rows_seen = int(resumed["epoch_rows_seen"])
        epoch_loss_sum = float(resumed["epoch_loss_sum"])
        history = list(resumed["history"])
        training_seconds = float(resumed["training_seconds"])
        epoch_elapsed_before_resume = float(resumed["epoch_elapsed_seconds"])
        restore_rng_state(resumed["rng_state"])
        print(
            f"TRAIN state=resume_loaded completed_epochs={completed_epochs}/{args.epochs} "
            f"current_epoch={current_epoch if current_epoch <= args.epochs else 'complete'}/"
            f"{args.epochs} batches={completed_batches}/{math.ceil(len(dataset) / args.batch_size)}",
            flush=True,
        )

    if args.resume_from:
        prior_event_log = args.resume_from.parent / event_log_path.name
        if prior_event_log.is_file() and not event_log_path.exists():
            validate_training_event_log(prior_event_log)
            temporary_event_log = event_log_path.with_name(f".{event_log_path.name}.{os.getpid()}.tmp")
            try:
                shutil.copyfile(prior_event_log, temporary_event_log)
                os.replace(temporary_event_log, event_log_path)
            finally:
                temporary_event_log.unlink(missing_ok=True)
    event_count, _, _ = validate_training_event_log(event_log_path, allow_missing=True)

    resumed_from_epoch = completed_epochs
    resumed_from_batch = completed_batches

    def write_ready_manifest() -> None:
        checkpoint_stat = resume_path.stat()
        progress_stat = progress_path.stat()
        event_stat = event_log_path.stat()
        progress = json.loads(progress_path.read_text(encoding="utf-8"))
        write_json_atomic(ready_manifest_path, {
            "format_version": 1,
            "completed_epochs": progress["completed_epochs"],
            "current_epoch": progress["current_epoch"],
            "completed_batches": progress["completed_batches"],
            "epoch_rows_seen": progress["epoch_rows_seen"],
            "training_rows": progress["training_rows"],
            "dataset_fingerprint": progress["dataset_fingerprint"],
            "checkpoint": {
                "inode": str(checkpoint_stat.st_ino),
                "size_bytes": checkpoint_stat.st_size,
                "mtime_ns": str(checkpoint_stat.st_mtime_ns),
            },
            "progress_size_bytes": progress_stat.st_size,
            "step_event_count": event_count,
            "step_event_log_bytes": event_stat.st_size,
        })

    def record_event(event: str, **fields: Any) -> None:
        nonlocal event_count
        base_fields = {
            "completed_epochs": completed_epochs,
            "current_epoch": current_epoch if current_epoch <= args.epochs else None,
            "completed_batches": completed_batches,
            "rows_seen": epoch_rows_seen,
            "training_rows": len(rows),
            "dataset_fingerprint": contract["dataset_fingerprint"],
        }
        _append_training_event(event_log_path, event, **base_fields, **fields)
        event_count += 1
        write_ready_manifest()

    def persist_progress(
        status: str,
        *,
        checkpoint_training_seconds: float | None = None,
        checkpoint_epoch_elapsed_seconds: float | None = None,
        log_checkpoint: bool = True,
        event: str | None = None,
        event_fields: dict[str, Any] | None = None,
    ) -> None:
        saved_training_seconds = training_seconds if checkpoint_training_seconds is None else checkpoint_training_seconds
        saved_epoch_elapsed = (
            epoch_elapsed_before_resume
            if checkpoint_epoch_elapsed_seconds is None
            else checkpoint_epoch_elapsed_seconds
        )
        payload = {
            "contract": contract,
            "completed_epochs": completed_epochs,
            "current_epoch": current_epoch,
            "completed_batches": completed_batches,
            "epoch_rows_seen": epoch_rows_seen,
            "epoch_loss_sum": epoch_loss_sum,
            "model_state": model.state_dict(),
            "optimizer_state": optimizer.state_dict(),
            "history": history,
            "rng_state": capture_rng_state(),
            "training_seconds": saved_training_seconds,
            "epoch_elapsed_seconds": saved_epoch_elapsed,
        }
        save_resume_checkpoint(resume_path, payload)
        progress = {
            "status": status,
            "checkpoint_format_version": 2,
            "completed_epochs": completed_epochs,
            "target_epochs": args.epochs,
            "current_epoch": current_epoch if current_epoch <= args.epochs else None,
            "completed_batches": completed_batches,
            "current_epoch_batch_total": math.ceil(len(dataset) / args.batch_size)
            if current_epoch <= args.epochs else None,
            "epoch_rows_seen": epoch_rows_seen,
            "training_rows": len(rows),
            "batch_size": args.batch_size,
            "seed": args.seed,
            "epoch_loss_sum": epoch_loss_sum,
            "epoch_elapsed_seconds": round(saved_epoch_elapsed, 2),
            "elapsed_training_seconds": round(saved_training_seconds, 2),
            "dataset_fingerprint": contract["dataset_fingerprint"],
            "source_revisions": source_revisions,
            "source_split_rows": source_split_rows,
            "history": history,
        }
        write_json_atomic(progress_path, progress)
        if event is not None:
            record_event(event, **(event_fields or {}))
        else:
            write_ready_manifest()
        if log_checkpoint:
            print(
                f"TRAIN state=checkpoint_saved completed_epochs={completed_epochs}/{args.epochs} "
                f"current_epoch={current_epoch if current_epoch <= args.epochs else 'complete'} "
                f"batches={completed_batches}/{math.ceil(len(dataset) / args.batch_size) if current_epoch <= args.epochs else 0}",
                flush=True,
            )

    initial_status = "ready_to_train" if completed_epochs == 0 else (
        "complete" if current_epoch > args.epochs else (
            "in_epoch" if completed_batches else "resumable"
        )
    )
    persist_progress(
        initial_status,
        event="run_started",
        event_fields={
            "target_epochs": args.epochs,
            "resumed_from_epoch": resumed_from_epoch,
            "resumed_from_batch": resumed_from_batch,
        },
    )

    for epoch in range(current_epoch, args.epochs + 1):
        start_batch = completed_batches if epoch == current_epoch else 0
        initial_seen = epoch_rows_seen if start_batch else 0
        initial_loss_sum = epoch_loss_sum if start_batch else 0.0
        epoch_started = time.monotonic()
        batch_total = math.ceil(len(dataset) / args.batch_size)
        print(
            f"TRAIN state=epoch_started epoch={epoch}/{args.epochs} "
            f"resume_batch={start_batch}/{batch_total}",
            flush=True,
        )
        record_event(
            "epoch_started",
            epoch=epoch,
            target_epochs=args.epochs,
            batch=start_batch,
            batch_total=batch_total,
        )

        def report_batch(batch_number: int, batch_total: int, rows_seen: int, average_loss: float) -> None:
            elapsed = max(epoch_elapsed_before_resume + time.monotonic() - epoch_started, 0.001)
            print(
                f"TRAIN state=batch_progress epoch={epoch}/{args.epochs} "
                f"batches={batch_number}/{batch_total} rows={rows_seen}/{len(dataset)} "
                f"in_sample_loss={average_loss:.4f} elapsed_s={elapsed:.0f} "
                f"checkpoint_every={CHECKPOINT_EVERY_BATCHES}",
                flush=True,
            )

        def checkpoint_batch(
            batch_number: int,
            batch_total: int,
            rows_seen: int,
            average_loss: float,
            loss_sum: float,
        ) -> None:
            nonlocal completed_batches, epoch_rows_seen, epoch_loss_sum
            completed_batches = batch_number
            epoch_rows_seen = rows_seen
            epoch_loss_sum = loss_sum
            elapsed_this_process = time.monotonic() - epoch_started
            epoch_elapsed = epoch_elapsed_before_resume + elapsed_this_process
            persist_progress(
                "in_epoch",
                checkpoint_training_seconds=training_seconds + elapsed_this_process,
                checkpoint_epoch_elapsed_seconds=epoch_elapsed,
                log_checkpoint=False,
                event="optimizer_step_checkpointed",
                event_fields={
                    "epoch": epoch,
                    "target_epochs": args.epochs,
                    "batch": batch_number,
                    "batch_total": batch_total,
                    "average_in_sample_loss": round(average_loss, 8),
                    "epoch_loss_sum": round(loss_sum, 8),
                    "elapsed_epoch_seconds": round(epoch_elapsed, 2),
                    "elapsed_training_seconds": round(training_seconds + elapsed_this_process, 2),
                },
            )

        training_loss, _, _ = run_epoch(
            model,
            dataset,
            batch_size=args.batch_size,
            height=TARGET_HEIGHT,
            device=device,
            loss_function=loss_function,
            optimizer=optimizer,
            seed=args.seed + epoch,
            progress_callback=report_batch,
            checkpoint_callback=checkpoint_batch,
            checkpoint_every_batches=CHECKPOINT_EVERY_BATCHES,
            start_batch=start_batch,
            initial_seen=initial_seen,
            initial_total_loss=initial_loss_sum,
            stop_requested=lambda: stop_requested,
        )
        if stop_requested:
            record_event(
                "training_stopped",
                epoch=epoch,
                target_epochs=args.epochs,
                batch_total=batch_total,
                elapsed_epoch_seconds=round(epoch_elapsed_before_resume + time.monotonic() - epoch_started, 2),
                elapsed_training_seconds=round(training_seconds + time.monotonic() - epoch_started, 2),
            )
            print(
                f"TRAIN state=stopped_resumable epoch={epoch}/{args.epochs} "
                f"completed_batches={completed_batches}; checkpoint remains at {resume_path.name}",
                flush=True,
            )
            return 130
        if not math.isfinite(training_loss):
            raise ValueError(f"training loss became non-finite at epoch {epoch}")
        elapsed_this_process = time.monotonic() - epoch_started
        epoch_elapsed = epoch_elapsed_before_resume + elapsed_this_process
        training_seconds += elapsed_this_process
        history.append({"epoch": epoch, "training_loss": round(training_loss, 6)})
        completed_epochs = epoch
        current_epoch = epoch + 1
        completed_batches = 0
        epoch_rows_seen = 0
        epoch_loss_sum = 0.0
        epoch_elapsed_before_resume = 0.0
        persist_progress(
            "complete" if completed_epochs == args.epochs else "resumable",
            event="epoch_completed",
            event_fields={
                "epoch": epoch,
                "target_epochs": args.epochs,
                "average_in_sample_loss": round(training_loss, 8),
                "elapsed_epoch_seconds": round(epoch_elapsed, 2),
                "elapsed_training_seconds": round(training_seconds, 2),
            },
        )
        cache_stats = dataset.image_cache_stats()
        cache_resident_mib = cache_stats["bytes"] / (1024 * 1024)
        print(
            f"TRAIN state=epoch_complete epoch={epoch}/{args.epochs} "
            f"in_sample_loss={training_loss:.4f} elapsed_s={epoch_elapsed:.0f} "
            f"image_cache_hits={cache_stats['hits']} image_cache_misses={cache_stats['misses']} "
            f"image_cache_resident_mib={cache_resident_mib:.1f}",
            flush=True,
        )

    record_event(
        "training_completed",
        target_epochs=args.epochs,
        average_in_sample_loss=float(history[-1]["training_loss"]),
        elapsed_training_seconds=round(training_seconds, 2),
    )
    elapsed_seconds = round(training_seconds, 2)
    source_attributions = {repo: report.get("attribution") for repo, report in metadata_by_repo.items()}
    licenses = {repo: str(report.get("license") or "unspecified") for repo, report in metadata_by_repo.items()}
    checkpoint = {
        "format_version": 1,
        "architecture": ARCHITECTURE,
        "target_height": TARGET_HEIGHT,
        "horizontal_stride": 4,
        "blank_index": BLANK_INDEX,
        "rtl_transcriptions": True,
        "characters": characters,
        "state_dict": {name: tensor.detach().cpu() for name, tensor in model.state_dict().items()},
        "training_sources": list(source_revisions),
        "training_source_revisions": source_revisions,
        "training_source_attributions": source_attributions,
        "training_source_split_rows": source_metadata["source_split_rows"],
        "training_rows": len(rows),
        "held_out_rows": 0,
    }
    torch.save(checkpoint, args.output_dir / "persian_mixed_crnn.pt")
    _write_json(args.output_dir / "vocab.json", {
        "blank_index": BLANK_INDEX,
        "unknown_token": UNKNOWN_CHARACTER,
        "characters": characters,
        "rtl_transcriptions": True,
        "horizontal_stride": 4,
        "target_height": TARGET_HEIGHT,
    })

    metrics = {
        "status": "trained_all_rows_no_holdout",
        "model": ARCHITECTURE,
        "training_sources": list(source_revisions),
        "source_revisions": source_revisions,
        "source_attributions": source_attributions,
        "licenses_reported_by_dataset_cards": licenses,
        "training": {
            "seed": args.seed,
            "epochs": args.epochs,
            "epochs_completed": completed_epochs,
            "resumed_from_epoch": resumed_from_epoch,
            "resumed_from_batch": resumed_from_batch,
            "batch_size": args.batch_size,
            "target_height": TARGET_HEIGHT,
            "elapsed_seconds": elapsed_seconds,
            "training_rows": len(rows),
            "held_out_rows": 0,
            "image_cache": dataset.image_cache_stats(),
            "source_split_rows": source_metadata["source_split_rows"],
            "character_vocabulary_size": len(characters) - 1,
            "selection_method": "final epoch; every row from both datasets was used for training",
        },
        "evaluation": {
            "status": "not_run",
            "note": "All rows from both datasets were used for training at the operator's direction. The previous Reza2kn metrics belong to the older DastKhat-only checkpoint and are not an evaluation of this mixed model. An independent evaluation requires a separate dataset.",
        },
        "history": history,
    }
    _write_json(args.output_dir / "training-metrics.json", metrics)

    summary = [
        "# Experimental mixed Persian OCR line model",
        "",
        f"- Architecture: `{ARCHITECTURE}`; input height: {TARGET_HEIGHT}px; trained for {args.epochs} epochs on CPU.",
        f"- Training rows: {len(rows):,}; all rows from both datasets were used. No holdout was reserved.",
        "- Source rows by group:",
    ]
    for source, count in sorted(source_metadata["source_split_rows"].items()):
        summary.append(f"  - `{source}`: {count:,}")
    summary.extend([
        f"- Source attribution: {source_attributions.get('MrFarahmand/DastKhat')}; {source_attributions.get('Reza2kn/persian-ocr-double-benchmark')}.",
        f"- Reported dataset-card licenses: DastKhat `{licenses.get('MrFarahmand/DastKhat', 'unspecified')}`; Reza2kn `{licenses.get('Reza2kn/persian-ocr-double-benchmark', 'unspecified')}`. This is a metadata report, not a legal conclusion.",
        f"- Character vocabulary: {len(characters) - 1}; final in-sample training loss: {history[-1]['training_loss']:.6f}.",
        "- No validation CER/WER is reported: every source row was used for training, and the upstream Reza2kn groups do not define official validation/test roles.",
        "- This is an experimental single-line recognizer, not a page-layout reader or a grading model. Its platform path must remain selectable and must not replace the existing default OCR/vision flow.",
        "",
    ])
    (args.output_dir / "summary.md").write_text("\n".join(summary), encoding="utf-8")
    print(f"Saved mixed checkpoint to {args.output_dir / 'persian_mixed_crnn.pt'}; no independent evaluation was run.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
