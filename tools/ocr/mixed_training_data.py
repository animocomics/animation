#!/usr/bin/env python3
"""Validate and load every row from the full DastKhat + Reza2kn training fetch."""
from __future__ import annotations

import json
import re
import unicodedata
from pathlib import Path
from typing import Any

from PIL import Image

DASTKHAT_REPO = "MrFarahmand/DastKhat"
BENCHMARK_REPO = "Reza2kn/persian-ocr-double-benchmark"
DASTKHAT_LICENSE = "cc-by-4.0"
EXPECTED_DATASETS = {DASTKHAT_REPO, BENCHMARK_REPO}
EXPECTED_SPLITS = {
    DASTKHAT_REPO: {"train"},
    BENCHMARK_REPO: {"handwriting", "printed"},
}


def normalize_label(value: Any) -> str:
    return re.sub(r"\s+", " ", unicodedata.normalize("NFC", str(value or ""))).strip()


def load_mixed_records(data_dir: Path) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    """Require a complete, uncapped fetch and retain every non-empty labeled image row."""
    summary_path = data_dir / "summary.json"
    if not summary_path.is_file():
        raise FileNotFoundError(f"missing complete mixed-training fetch summary: {summary_path}")
    summary = json.loads(summary_path.read_text(encoding="utf-8"))
    if summary.get("status") != "complete":
        raise ValueError("mixed training requires a complete Hugging Face fetch")
    if summary.get("selection") != "both" or summary.get("max_samples_per_split") != 0:
        raise ValueError("mixed training requires every row from both datasets")
    if summary.get("image_target_height") != 48:
        raise ValueError("mixed training requires temporary images normalized to the model's 48-pixel input height")

    datasets = summary.get("datasets")
    if not isinstance(datasets, list) or len(datasets) != 2:
        raise ValueError("mixed training requires exactly DastKhat and Reza2kn, without any other data source")
    metadata_by_repo: dict[str, dict[str, Any]] = {}
    for metadata in datasets:
        repo_id = metadata.get("repo_id")
        if repo_id not in EXPECTED_DATASETS or repo_id in metadata_by_repo:
            raise ValueError(f"unexpected or duplicate training dataset: {repo_id!r}")
        if metadata.get("status") != "complete":
            raise ValueError(f"dataset fetch was not complete: {repo_id}")
        revision = metadata.get("source_revision")
        if not isinstance(revision, str) or not re.fullmatch(r"[0-9a-fA-F]{40,64}", revision.strip()):
            raise ValueError(f"immutable source revision is missing or malformed: {repo_id}")
        metadata_by_repo[repo_id] = metadata
    if set(metadata_by_repo) != EXPECTED_DATASETS:
        raise ValueError("both the DastKhat and Reza2kn datasets must be present")

    dastkhat_license = str(metadata_by_repo[DASTKHAT_REPO].get("license") or "").strip().lower()
    if dastkhat_license != DASTKHAT_LICENSE:
        raise ValueError(f"DastKhat license guard failed: expected {DASTKHAT_LICENSE}, got {dastkhat_license or 'unspecified'}")

    root = data_dir.resolve()
    records: list[dict[str, Any]] = []
    source_split_rows: dict[str, int] = {}
    for repo_id in (DASTKHAT_REPO, BENCHMARK_REPO):
        metadata = metadata_by_repo[repo_id]
        split_reports = metadata.get("splits")
        if not isinstance(split_reports, list) or {str(item.get("split")) for item in split_reports} != EXPECTED_SPLITS[repo_id]:
            raise ValueError(f"{repo_id} must contain exactly these full source groups: {sorted(EXPECTED_SPLITS[repo_id])}")

        for split_report in split_reports:
            split_name = str(split_report.get("split") or "")
            if split_report.get("status") != "complete":
                raise ValueError(f"upstream split fetch was not complete: {repo_id}/{split_name}")
            expected_rows = int(split_report.get("rows_written", 0))
            if expected_rows < 1:
                raise ValueError(f"upstream split is empty: {repo_id}/{split_name}")
            if not split_report.get("image_column") or not split_report.get("text_column"):
                raise ValueError(f"image/text schema is missing: {repo_id}/{split_name}")

            manifest_path = data_dir / str(split_report.get("manifest") or "")
            if root not in manifest_path.resolve().parents or not manifest_path.is_file():
                raise ValueError(f"manifest is missing or escapes the mixed-training directory: {manifest_path}")
            manifest_rows = 0
            for line_number, line in enumerate(manifest_path.read_text(encoding="utf-8").splitlines(), start=1):
                if not line.strip():
                    continue
                record = json.loads(line)
                manifest_rows += 1
                if record.get("dataset") != repo_id or record.get("split") != split_name:
                    raise ValueError(f"unexpected dataset or split in {manifest_path.name}:{line_number}")
                text = normalize_label(record.get("text"))
                if not text:
                    raise ValueError(f"empty transcription cannot be used for training: {repo_id}/{split_name} row {line_number}")
                if (
                    not isinstance(record.get("width"), int)
                    or not isinstance(record.get("height"), int)
                    or record["width"] <= 0
                    or record["height"] <= 0
                ):
                    raise ValueError(f"source image dimensions are missing or invalid: {repo_id}/{split_name} row {line_number}")
                relative_image = Path(str(record.get("image") or ""))
                image_path = (data_dir / relative_image).resolve()
                if root not in image_path.parents or not image_path.is_file():
                    raise ValueError(f"training image is missing or escapes the mixed-training directory: {relative_image}")
                try:
                    with Image.open(image_path) as image:
                        if image.format != "PNG":
                            raise ValueError(f"prepared training image must be PNG: {repo_id}/{split_name} row {line_number}")
                        if image.height != 48:
                            raise ValueError(
                                f"prepared training image must be 48 pixels high: {repo_id}/{split_name} row {line_number} "
                                f"is {image.width}x{image.height}"
                            )
                        image.verify()
                except (OSError, ValueError) as error:
                    raise ValueError(f"prepared training image is invalid: {repo_id}/{split_name} row {line_number}: {error}") from error
                record["text"] = text
                record["_image_path"] = str(image_path)
                records.append(record)

            if manifest_rows != expected_rows:
                raise ValueError(
                    f"manifest row count {manifest_rows} does not match the full fetch report "
                    f"({expected_rows}) for {repo_id}/{split_name}"
                )
            source_split_rows[f"{repo_id}/{split_name}"] = manifest_rows

    if not records or len(records) != sum(source_split_rows.values()):
        raise ValueError("not every fetched training row was retained")
    return records, {
        "datasets": metadata_by_repo,
        "source_split_rows": source_split_rows,
        "total_rows": len(records),
    }
