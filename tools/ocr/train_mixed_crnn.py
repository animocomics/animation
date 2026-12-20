#!/usr/bin/env python3
"""Train one experimental Persian line OCR model on every row from both approved datasets.

All DastKhat and Reza2kn rows are training inputs at the operator's direction. No row-level
validation split is made; consequently, this script reports training loss only and makes no
independent CER/WER claim for the resulting checkpoint.
"""
from __future__ import annotations

import argparse
import json
import math
import random
import time
from pathlib import Path
from typing import Any

import numpy as np
import torch
from torch import nn

from crnn_model import BLANK_INDEX, UNKNOWN_CHARACTER, PersianCRNN
from mixed_training_data import load_mixed_records
from train_crnn import LineDataset, run_epoch

ARCHITECTURE = "PersianCRNN-CNN-BiLSTM-CTC-v1"
TARGET_HEIGHT = 48


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, required=True, help="complete `both` fetch of DastKhat and Reza2kn")
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--epochs", type=int, default=20)
    parser.add_argument("--batch-size", type=int, default=8)
    parser.add_argument("--seed", type=int, default=42)
    args = parser.parse_args()
    if args.epochs < 1 or args.epochs > 100 or not 1 <= args.batch_size <= 32 or args.seed < 0:
        parser.error("epochs must be 1-100, batch size 1-32, and seed nonnegative")
    return args


def _write_json(path: Path, data: dict[str, Any]) -> None:
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def main() -> int:
    args = parse_args()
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

    model = PersianCRNN(class_count=len(characters)).to(device)
    loss_function = nn.CTCLoss(blank=BLANK_INDEX, zero_infinity=True)
    optimizer = torch.optim.AdamW(model.parameters(), lr=1e-3, weight_decay=1e-4)
    args.output_dir.mkdir(parents=True, exist_ok=True)
    start_time = time.monotonic()
    history: list[dict[str, float | int]] = []

    print(
        f"TRAIN state=ready rows={len(rows)} classes={len(characters)} "
        f"sources={source_metadata['source_split_rows']} device={device.type}",
        flush=True,
    )
    print("TRAIN policy=all_rows_no_holdout_no_independent_metrics", flush=True)

    for epoch in range(1, args.epochs + 1):
        epoch_started = time.monotonic()
        print(f"TRAIN state=epoch_started epoch={epoch}/{args.epochs}", flush=True)

        def report_batch(batch_number: int, batch_total: int, rows_seen: int, average_loss: float) -> None:
            elapsed = max(time.monotonic() - epoch_started, 0.001)
            print(
                f"TRAIN state=batch_progress epoch={epoch}/{args.epochs} "
                f"batches={batch_number}/{batch_total} rows={rows_seen}/{len(dataset)} "
                f"in_sample_loss={average_loss:.4f} elapsed_s={elapsed:.0f}",
                flush=True,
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
        )
        if not math.isfinite(training_loss):
            raise ValueError(f"training loss became non-finite at epoch {epoch}")
        history.append({"epoch": epoch, "training_loss": round(training_loss, 6)})
        print(
            f"TRAIN state=epoch_complete epoch={epoch}/{args.epochs} "
            f"in_sample_loss={training_loss:.4f} elapsed_s={time.monotonic() - epoch_started:.0f}",
            flush=True,
        )

    elapsed_seconds = round(time.monotonic() - start_time, 2)
    metadata_by_repo = source_metadata["datasets"]
    source_revisions = {repo: report.get("source_revision") for repo, report in metadata_by_repo.items()}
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
            "batch_size": args.batch_size,
            "target_height": TARGET_HEIGHT,
            "elapsed_seconds": elapsed_seconds,
            "training_rows": len(rows),
            "held_out_rows": 0,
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
