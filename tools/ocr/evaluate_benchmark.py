#!/usr/bin/env python3
"""Evaluate a trained DastKhat OCR model on the benchmark without training on its images.

The upstream `handwriting` and `printed` split names are reported as source groups only; this
dataset exposes no writer IDs or declared train/validation/test roles in the prepared manifest.
All images are read from temporary runner storage and only aggregate metrics are written out.
"""
from __future__ import annotations

import argparse
import json
import math
from pathlib import Path
from typing import Any

import torch
from torch import nn

from crnn_model import BLANK_INDEX, UNKNOWN_CHARACTER, PersianCRNN
from train_crnn import LineDataset, normalize_transcription, run_epoch

BENCHMARK_REPO = "Reza2kn/persian-ocr-double-benchmark"


def load_benchmark_splits(data_dir: Path) -> tuple[dict[str, list[dict[str, Any]]], dict[str, Any], int]:
    summary_path = data_dir / "summary.json"
    if not summary_path.is_file():
        raise FileNotFoundError(f"missing evaluation data summary: {summary_path}")
    summary = json.loads(summary_path.read_text(encoding="utf-8"))
    datasets = summary.get("datasets")
    if not isinstance(datasets, list) or len(datasets) != 1:
        raise ValueError("benchmark evaluation accepts only the printed/handwriting benchmark, never training data")
    metadata = datasets[0]
    if metadata.get("repo_id") != BENCHMARK_REPO:
        raise ValueError(f"unexpected benchmark repository: {metadata.get('repo_id')!r}")
    if summary.get("selection") != "printed":
        raise ValueError("benchmark evaluation requires a separately fetched `printed` dataset selection")
    reports = metadata.get("splits")
    if not isinstance(reports, list) or not reports:
        raise ValueError("benchmark summary contains no upstream splits")

    root = data_dir.resolve()
    splits: dict[str, list[dict[str, Any]]] = {}
    expected_rows = 0
    for report in reports:
        split_name = str(report.get("split") or "").strip()
        if not split_name or split_name in splits:
            raise ValueError("benchmark split names are missing or duplicated")
        if split_name not in {"handwriting", "printed"}:
            raise ValueError(f"unexpected benchmark split name: {split_name!r}")
        expected_rows += int(report.get("rows_written", 0))
        manifest_path = data_dir / str(report.get("manifest") or "")
        if root not in manifest_path.resolve().parents or not manifest_path.is_file():
            raise ValueError(f"benchmark manifest is missing or outside the data directory: {manifest_path}")
        rows: list[dict[str, Any]] = []
        manifest_rows = 0
        for line_number, line in enumerate(manifest_path.read_text(encoding="utf-8").splitlines(), start=1):
            if not line.strip():
                continue
            record = json.loads(line)
            manifest_rows += 1
            if record.get("dataset") != BENCHMARK_REPO or record.get("split") != split_name:
                raise ValueError(f"unexpected dataset or split in {manifest_path.name}:{line_number}")
            record["text"] = normalize_transcription(record.get("text"))
            if not record["text"]:
                continue
            if not isinstance(record.get("width"), int) or not isinstance(record.get("height"), int):
                raise ValueError(f"benchmark image dimensions are missing in {manifest_path.name}:{line_number}")
            image_path = (data_dir / str(record.get("image") or "")).resolve()
            if root not in image_path.parents or not image_path.is_file():
                raise ValueError(f"benchmark image is missing or escapes the data directory: {record.get('image')!r}")
            record["_image_path"] = str(image_path)
            rows.append(record)
        if manifest_rows != int(report.get("rows_written", 0)):
            raise ValueError(f"manifest row count does not match the fetch report for {split_name!r}")
        if not rows:
            raise ValueError(f"benchmark split {split_name!r} contains no non-empty labeled lines")
        splits[split_name] = rows
    if set(splits) != {"handwriting", "printed"}:
        raise ValueError("expected the upstream `handwriting` and `printed` evaluation groups")
    return splits, metadata, expected_rows


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", type=Path, required=True, help="trained DastKhat CRNN checkpoint")
    parser.add_argument("--data-dir", type=Path, required=True, help="temporary prepared benchmark output")
    parser.add_argument("--output", type=Path, required=True, help="aggregate metrics JSON; no images or transcripts are written")
    parser.add_argument("--batch-size", type=int, default=8)
    args = parser.parse_args()
    if args.batch_size < 1 or args.batch_size > 32:
        parser.error("batch size must be between one and 32")
    return args


def main() -> int:
    args = parse_args()
    checkpoint = torch.load(args.model, map_location="cpu", weights_only=True)
    characters = checkpoint.get("characters")
    height = int(checkpoint.get("target_height", 0))
    if not isinstance(characters, list) or len(characters) < 3 or characters[BLANK_INDEX] != "<BLANK>" or height < 32:
        raise ValueError("checkpoint vocabulary or image geometry is missing")
    char_to_index = {character: index for index, character in enumerate(characters) if index > BLANK_INDEX}
    if UNKNOWN_CHARACTER not in char_to_index:
        raise ValueError("checkpoint does not contain the unknown-character token")

    torch.set_num_threads(max(1, min(2, torch.get_num_threads())))
    model = PersianCRNN(class_count=len(characters))
    model.load_state_dict(checkpoint["state_dict"], strict=True)
    model.eval()
    device = torch.device("cpu")
    loss_function = nn.CTCLoss(blank=BLANK_INDEX, zero_infinity=True)
    splits, metadata, total_rows = load_benchmark_splits(args.data_dir)

    split_metrics: dict[str, dict[str, Any]] = {}
    for split_name, rows in sorted(splits.items()):
        dataset = LineDataset(rows, char_to_index, height, augment=False)
        dataset.characters = characters
        loss, cer, wer = run_epoch(
            model,
            dataset,
            batch_size=args.batch_size,
            height=height,
            device=device,
            loss_function=loss_function,
            optimizer=None,
            seed=0,
        )
        split_metrics[split_name] = {
            "labeled_rows": len(rows),
            "unknown_character_occurrences": dataset.unknown_characters,
            "ctc_loss": round(loss, 6) if math.isfinite(loss) else None,
            "character_error_rate": round(cer, 6),
            "word_error_rate": round(wer, 6),
        }
        print(f"evaluation {split_name}: rows={len(rows)}, CER={cer:.4f}, WER={wer:.4f}")

    license_name = str(metadata.get("license") or "").strip() or "unspecified"
    result = {
        "status": "complete",
        "model": checkpoint.get("architecture"),
        "dataset": BENCHMARK_REPO,
        "license_reported_by_dataset_card": license_name,
        "role": "evaluation-only; never used for optimization, vocabulary fitting, or checkpoint selection",
        "source_split_note": "The upstream split labels `handwriting` and `printed` describe source groups; no official train/validation/test roles or participant IDs were supplied.",
        "training_used": False,
        "images_uploaded_or_committed": False,
        "fetched_rows": total_rows,
        "split_metrics": split_metrics,
        "metric_note": "Greedy CTC decode on labeled benchmark rows. Treat as a descriptive, external evaluation only; source roles and license are not declared, and these figures are not a production accuracy claim.",
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    serialized = json.dumps(result, ensure_ascii=False, indent=2) + "\n"
    args.output.write_text(serialized, encoding="utf-8")

    # Keep a small aggregate-only report beside the model outputs. Never copy benchmark images,
    # labels, or per-sample predictions into the repository or the uploaded model artifact.
    metrics_path = args.output.parent / "training-metrics.json"
    if metrics_path.is_file():
        metrics = json.loads(metrics_path.read_text(encoding="utf-8"))
        metrics["external_evaluation"] = result
        metrics_path.write_text(json.dumps(metrics, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    summary_path = args.output.parent / "summary.md"
    if summary_path.is_file():
        lines = [
            "",
            "## External benchmark evaluation (evaluation only)",
            "",
            f"- Dataset card license: `{license_name}`. Images were fetched to temporary runner storage only; no benchmark images or labels were uploaded or committed.",
            "- The upstream `handwriting` and `printed` labels are source groups, not documented train/validation/test roles. This dataset was not used for model fitting, vocabulary fitting, or checkpoint selection.",
        ]
        for split_name, values in sorted(split_metrics.items()):
            lines.append(
                f"- `{split_name}`: {values['labeled_rows']:,} rows; CER **{values['character_error_rate']:.2%}**; WER **{values['word_error_rate']:.2%}**."
            )
        lines.extend(["", "These descriptive external metrics are not a production accuracy claim.", ""])
        existing_summary = summary_path.read_text(encoding="utf-8")
        # Replace any older skipped/unavailable note instead of leaving two contradictory statuses.
        marker = "## External benchmark evaluation"
        if marker in existing_summary:
            existing_summary = existing_summary.split(marker, 1)[0].rstrip()
        updated_summary = existing_summary.rstrip() + "\n\n" + "\n".join(lines).lstrip() + "\n"
        summary_path.write_text(updated_summary, encoding="utf-8")
    print(f"Benchmark evaluation report saved to {args.output}; license={license_name}; evaluation only.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
