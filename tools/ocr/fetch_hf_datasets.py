#!/usr/bin/env python3
"""Fetch small, auditable image/text slices of the Persian OCR datasets from Hugging Face.

The script streams rows instead of cloning a dataset repository wholesale. It preserves the
upstream split names and writes a JSONL manifest plus lossless PNGs under a temporary output folder.
For evaluation-only runs it can resize those PNGs to model height while retaining source geometry
in the manifest. It never commits dataset content into the source repository.
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import re
import time
from io import BytesIO
from pathlib import Path, PurePosixPath
from typing import Any, Callable, Iterable

DATASETS = {
    "dastkhat": "MrFarahmand/DastKhat",
    "printed": "Reza2kn/persian-ocr-double-benchmark",
}
DATASET_ATTRIBUTION = {
    "dastkhat": "DastKhat, AmirReza Farahmand — https://github.com/AmirRezaFarahmand/DastKhat",
    "printed": "Persian OCR Double Benchmark, Reza2kn — https://huggingface.co/datasets/Reza2kn/persian-ocr-double-benchmark",
}
IMAGE_COLUMNS = ("image", "img", "picture", "image_path", "image_file", "file_name", "filename", "path", "file")
TEXT_COLUMNS = ("text", "label", "transcription", "transcript", "ground_truth", "reference", "target", "sentence")
ID_COLUMNS = ("sample_id", "example_id", "id", "uid")
WRITER_COLUMNS = ("participant_id", "writer_id", "writer", "author_id")
METADATA_FILENAMES = {"metadata.csv", "metadata.jsonl", "metadata.parquet"}
PROGRESS_EVERY_ROWS = 50
MAX_IMAGE_PIXELS = 100_000_000


class _RowStream:
    """Small metadata-only stream compatible with the dataset split interface below."""

    def __init__(self, rows: list[dict[str, Any]], columns: list[str]):
        self._rows = rows
        self.column_names = columns

    def __iter__(self):
        return iter(self._rows)


def choose_column(columns: Iterable[str], candidates: Iterable[str]) -> str | None:
    """Choose a known column name case-insensitively, preferring the candidate order."""
    lookup = {str(column).casefold(): str(column) for column in columns}
    return next((lookup[name.casefold()] for name in candidates if name.casefold() in lookup), None)


def safe_component(value: str) -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9._-]+", "-", str(value)).strip(".-_")
    return cleaned[:100] or "unknown"


def value_as_text(value: Any) -> str:
    if value is None:
        raise ValueError("the selected transcription field is null")
    if isinstance(value, bytes):
        return value.decode("utf-8")
    if isinstance(value, str):
        return value
    if isinstance(value, (list, tuple)):
        return "\n".join(value_as_text(part) for part in value)
    if isinstance(value, dict):
        for key in TEXT_COLUMNS:
            if key in value:
                return value_as_text(value[key])
    return str(value)


def _image_from_value(value: Any, repo_id: str, token: str | None, revision: str | None = None):
    """Decode a HF Image value or retrieve a relative image file from that dataset repo."""
    from PIL import Image

    Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS
    if isinstance(value, Image.Image):
        return value.copy()
    if isinstance(value, (bytes, bytearray, memoryview)):
        return Image.open(BytesIO(bytes(value)))

    if isinstance(value, dict):
        encoded = value.get("bytes")
        if encoded:
            return Image.open(BytesIO(encoded))
        value = value.get("path")

    if isinstance(value, (str, os.PathLike)):
        raw_path = str(value)
        if raw_path.startswith(("http://", "https://")):
            raise ValueError("remote image URLs are not fetched; provide an HF Image/path column")

        local = Path(raw_path)
        if local.is_absolute():
            resolved_local = local.resolve()
            cache_roots = [
                Path(os.environ.get("HF_HOME", Path.home() / ".cache" / "huggingface")).resolve(),
                Path(os.environ.get("HF_DATASETS_CACHE", Path.home() / ".cache" / "huggingface" / "datasets")).resolve(),
            ]
            if not any(resolved_local == root or root in resolved_local.parents for root in cache_roots):
                raise ValueError("absolute image paths outside the Hugging Face cache are refused")
            if not resolved_local.is_file():
                raise ValueError(f"image path does not exist in the Hugging Face cache: {raw_path!r}")
            return Image.open(resolved_local)

        relative = PurePosixPath(raw_path.replace("\\", "/"))
        if relative.is_absolute() or ".." in relative.parts or not relative.parts:
            raise ValueError(f"unsafe or invalid image path in dataset row: {raw_path!r}")
        from huggingface_hub import hf_hub_download

        resolved = hf_hub_download(
            repo_id=repo_id,
            filename=relative.as_posix(),
            repo_type="dataset",
            revision=revision,
            token=token or None,
        )
        return Image.open(resolved)

    raise ValueError(f"unsupported image value type: {type(value).__name__}")


def _model_input_dimensions(width: int, height: int, target_height: int) -> tuple[int, int]:
    """Return the same stride-four dimensions used by the CRNN image loader."""
    if width <= 0 or height <= 0 or target_height <= 0:
        raise ValueError("source and target image dimensions must be positive")
    scaled_width = max(4, round(width * target_height / height))
    return ((scaled_width + 3) // 4 * 4, target_height)


def save_image(
    value: Any,
    destination: Path,
    repo_id: str,
    token: str | None,
    target_height: int = 0,
    revision: str | None = None,
) -> tuple[int, int, int, str]:
    """Save a lossless PNG; optionally normalize it to compact grayscale model geometry."""
    from PIL import Image, ImageOps

    source_image = _image_from_value(value, repo_id, token, revision=revision)
    oriented = None
    rgb = None
    grayscale = None
    resized = None
    try:
        oriented = ImageOps.exif_transpose(source_image)
        width, height = oriented.size
        if width <= 0 or height <= 0 or width * height > MAX_IMAGE_PIXELS:
            raise ValueError(f"image dimensions are invalid or exceed {MAX_IMAGE_PIXELS:,} pixels: {width}x{height}")
        destination.parent.mkdir(parents=True, exist_ok=True)
        if target_height:
            target_width, target_height = _model_input_dimensions(width, height, target_height)
            grayscale = oriented.convert("L")
            resized = grayscale.resize((target_width, target_height), Image.Resampling.BILINEAR)
            resized.save(destination, format="PNG", optimize=False)
        else:
            rgb = oriented.convert("RGB")
            rgb.save(destination, format="PNG", optimize=False)
    finally:
        if resized is not None:
            resized.close()
        if grayscale is not None:
            grayscale.close()
        if rgb is not None and rgb is not oriented:
            rgb.close()
        if oriented is not None and oriented is not source_image:
            oriented.close()
        source_image.close()
    with destination.open("rb") as image_file:
        digest = hashlib.file_digest(image_file, "sha256").hexdigest()
    # Preserve the upstream geometry in the manifest even when the temporary PNG is resized.
    return width, height, destination.stat().st_size, digest


def _progress(message: str) -> None:
    """Emit a controlled, row-free progress line and flush it for CI visibility."""
    print(message, flush=True)


def _safe_error_detail(message: str) -> str:
    """Make a concise CI diagnostic without printing tokens, URL credentials, or multiline data."""
    token = os.environ.get("HF_TOKEN", "").strip()
    if token:
        message = message.replace(token, "[redacted]")
    message = re.sub(r"\bhf_[A-Za-z0-9]{20,}\b", "[redacted-token]", message)
    message = re.sub(r"(?i)(authorization|token|password|secret)(\s*[:=]\s*)(?:bearer\s+)?\S+", r"\1\2[redacted]", message)
    message = re.sub(r"(https?://[^\s?]+)\?[^\s]+", r"\1?[redacted]", message)
    message = re.sub(r"(https?://)([^/@\s]+(?::[^/@\s]*)?@)", r"\1[redacted]@", message)
    message = " ".join(part.strip() for part in message.splitlines() if part.strip())
    message = "".join(character if character.isprintable() else " " for character in message)
    return message[:600]


def _workflow_notice(message: str) -> None:
    if os.environ.get("GITHUB_ACTIONS") != "true":
        return
    safe = message.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")
    print(f"::notice title=Hugging Face OCR data::{safe}", flush=True)


def _feature_summary(features: Any) -> dict[str, str]:
    if not features:
        return {}
    try:
        return {str(name): str(feature) for name, feature in features.items()}
    except AttributeError:
        return {}


def _read_license(repo_id: str, token: str | None) -> tuple[str | None, str | None]:
    """Best-effort dataset-card metadata; never blocks a public data inspection."""
    try:
        from huggingface_hub import HfApi

        info = HfApi().dataset_info(repo_id, token=token or None)
        card = getattr(info, "cardData", None) or {}
        if hasattr(card, "to_dict"):
            card = card.to_dict()
        if not isinstance(card, dict):
            return None, getattr(info, "sha", None)
        return card.get("license") or card.get("license_name"), getattr(info, "sha", None)
    except Exception as error:  # noqa: BLE001 - card metadata is advisory, dataset loading is authoritative.
        _progress(f"FETCH dataset={safe_component(repo_id.rsplit('/', 1)[-1])} state=license_unavailable error_type={type(error).__name__}")
        return None, None


def _iter_splits(loaded: Any) -> list[tuple[str, Any]]:
    if hasattr(loaded, "items"):
        items = list(loaded.items())
        if items:
            return [(str(name), dataset) for name, dataset in items]
    return [("default", loaded)]


def _read_metadata_rows(path: Path, extension: str) -> tuple[list[str], list[dict[str, Any]]]:
    """Read a small dataset metadata file without exposing its rows in logs or reports."""
    if extension == ".csv":
        with path.open("r", encoding="utf-8-sig", newline="") as source:
            reader = csv.DictReader(source)
            raw_columns = reader.fieldnames or []
            columns = [str(name).lstrip("\ufeff").strip() for name in raw_columns]
            if not columns or any(not name for name in columns):
                raise ValueError("metadata CSV has no usable header")
            if len({name.casefold() for name in columns}) != len(columns):
                raise ValueError("metadata CSV has duplicate column names")
            rows: list[dict[str, Any]] = []
            for row_number, raw_row in enumerate(reader, start=2):
                if None in raw_row:
                    raise ValueError(f"metadata CSV row {row_number} has more values than its header")
                rows.append({
                    str(name).lstrip("\ufeff").strip(): value
                    for name, value in raw_row.items()
                    if name is not None
                })
            return columns, rows

    if extension == ".jsonl":
        rows = []
        column_names: list[str] = []
        with path.open("r", encoding="utf-8-sig") as source:
            for row_number, line in enumerate(source, start=1):
                if not line.strip():
                    continue
                row = json.loads(line)
                if not isinstance(row, dict):
                    raise ValueError(f"metadata JSONL row {row_number} is not an object")
                row = {str(name).lstrip("\ufeff").strip(): value for name, value in row.items()}
                for name in row:
                    if name not in column_names:
                        column_names.append(name)
                rows.append(row)
        return column_names, rows

    if extension == ".parquet":
        import pyarrow.parquet as parquet

        table = parquet.read_table(path)
        return [str(name) for name in table.column_names], table.to_pylist()

    raise ValueError("unsupported metadata file format")


def _resolve_metadata_image_path(
    value: Any,
    metadata_path: str,
    repo_files: set[str],
    files_by_basename: dict[str, list[str]],
) -> Any:
    """Resolve a metadata image reference to one file at the pinned HF repository revision."""
    if isinstance(value, dict):
        image_path = value.get("path")
        if isinstance(image_path, (str, os.PathLike)):
            result = dict(value)
            result["path"] = _resolve_metadata_image_path(
                image_path, metadata_path, repo_files, files_by_basename
            )
            return result
        return value
    if not isinstance(value, (str, os.PathLike)):
        return value

    raw_path = str(value).strip()
    if not raw_path or raw_path.startswith(("http://", "https://")):
        raise ValueError("metadata image reference is empty or remote")
    relative = PurePosixPath(raw_path.replace("\\", "/"))
    if relative.is_absolute() or ".." in relative.parts or not relative.parts:
        raise ValueError("metadata image reference is unsafe")

    candidates = [relative.as_posix()]
    metadata_parent = PurePosixPath(metadata_path).parent
    if metadata_parent.parts:
        candidates.append((metadata_parent / relative).as_posix())
    matches = list(dict.fromkeys(candidate for candidate in candidates if candidate in repo_files))
    if len(matches) == 1:
        return matches[0]
    if len(matches) > 1:
        raise ValueError("metadata image reference matches multiple files in the pinned dataset revision")

    basename_matches = files_by_basename.get(relative.name, [])
    if len(basename_matches) == 1:
        return basename_matches[0]
    if len(basename_matches) > 1:
        raise ValueError("metadata image basename is ambiguous in the pinned dataset revision")
    raise ValueError("metadata image reference does not match a file in the pinned dataset revision")


def _load_metadata_streams(repo_id: str, token: str | None, revision: str | None) -> dict[str, _RowStream]:
    """Read nonstandard image/text metadata when HF ImageFolder rejects its missing `file_name`."""
    from huggingface_hub import HfApi, hf_hub_download

    repo_files = set(HfApi().list_repo_files(
        repo_id=repo_id,
        repo_type="dataset",
        revision=revision,
        token=token or None,
    ))
    metadata_paths = sorted(
        filename for filename in repo_files if PurePosixPath(filename).name.casefold() in METADATA_FILENAMES
    )
    if not metadata_paths:
        raise ValueError("no supported metadata file was found in the dataset repository")

    files_by_basename: dict[str, list[str]] = {}
    for filename in repo_files:
        files_by_basename.setdefault(PurePosixPath(filename).name, []).append(filename)

    rows_by_split: dict[str, list[dict[str, Any]]] = {}
    columns_by_split: dict[str, list[str]] = {}
    recognized_splits = {"train", "validation", "valid", "test", "handwriting", "printed"}
    for metadata_path in metadata_paths:
        extension = PurePosixPath(metadata_path).suffix.casefold()
        local_path = Path(hf_hub_download(
            repo_id=repo_id,
            filename=metadata_path,
            repo_type="dataset",
            revision=revision,
            token=token or None,
        ))
        columns, rows = _read_metadata_rows(local_path, extension)
        if not rows:
            raise ValueError("a dataset metadata file is empty")
        image_column = choose_column(columns, IMAGE_COLUMNS)
        text_column = choose_column(columns, TEXT_COLUMNS)
        if image_column is None or text_column is None:
            raise ValueError("dataset metadata does not expose a recognized image/text pair")

        split_column = choose_column(columns, ("split", "subset", "partition"))
        parent_name = PurePosixPath(metadata_path).parent.name
        inferred_split = parent_name if parent_name.casefold() in recognized_splits else ""
        if split_column is None and not inferred_split:
            if len(metadata_paths) == 1:
                inferred_split = "train"
            else:
                raise ValueError("dataset metadata does not identify its upstream split")

        for row in rows:
            if split_column is not None:
                split_value = row.get(split_column)
                if split_value is None or not str(split_value).strip():
                    raise ValueError("dataset metadata contains a row with no split name")
                split_name = str(split_value).strip()
            else:
                split_name = inferred_split
            previous_columns = columns_by_split.get(split_name)
            if previous_columns is not None and {name.casefold() for name in previous_columns} != {
                name.casefold() for name in columns
            }:
                raise ValueError("metadata files for one split have different schemas")
            columns_by_split.setdefault(split_name, columns)
            row[image_column] = _resolve_metadata_image_path(
                row.get(image_column), metadata_path, repo_files, files_by_basename
            )
            rows_by_split.setdefault(split_name, []).append(row)

    return {
        split_name: _RowStream(rows, columns_by_split[split_name])
        for split_name, rows in rows_by_split.items()
    }


def fetch_dataset(
    key: str,
    repo_id: str,
    output_dir: Path,
    token: str | None,
    max_samples_per_split: int,
    max_total_bytes: int,
    already_written_bytes: int,
    image_target_height: int = 0,
    on_progress: Callable[[dict[str, Any]], None] | None = None,
) -> tuple[dict[str, Any], int]:
    from datasets import load_dataset
    from datasets.utils import logging as datasets_logging
    from huggingface_hub.utils import logging as hub_logging

    # Keep third-party network/log output out of Actions; the explicit progress lines below
    # contain only a fixed dataset key, split slug, counters, and state.
    datasets_logging.set_verbosity_error()
    datasets_logging.disable_progress_bar()
    hub_logging.set_verbosity_error()

    _progress(f"FETCH dataset={safe_component(key)} state=license_lookup")
    license_name, revision = _read_license(repo_id, token)
    dataset_report: dict[str, Any] = {
        "key": key,
        "repo_id": repo_id,
        "attribution": DATASET_ATTRIBUTION[key],
        "source_revision": revision,
        "license": license_name,
        "streaming": True,
        "prepared_image_target_height": image_target_height or None,
        "status": "in_progress",
        "splits": [],
    }
    if on_progress is not None:
        on_progress(dataset_report)
    _progress(f"FETCH dataset={safe_component(key)} state=load_dataset")
    total_written = already_written_bytes
    try:
        load_options = {"streaming": True, "token": token or None}
        if revision:
            load_options["revision"] = revision
        try:
            loaded = load_dataset(repo_id, **load_options)
        except Exception as load_error:  # noqa: BLE001 - HF ImageFolder metadata can use nonstandard image-path keys.
            load_message = str(load_error).casefold()
            if "metadata files" not in load_message or "file_name" not in load_message:
                raise
            try:
                loaded = _load_metadata_streams(repo_id, token, revision)
            except Exception as metadata_error:  # noqa: BLE001 - keep the failure actionable without logging sample rows.
                raise RuntimeError(
                    "the default Hugging Face loader rejected metadata without file_name, and "
                    f"the explicit image/text metadata fallback failed: {type(metadata_error).__name__}: {metadata_error}"
                ) from metadata_error
            dataset_report["loader"] = "explicit_metadata_fallback"
            _progress(f"FETCH dataset={safe_component(key)} state=metadata_fallback")
    except Exception as error:  # noqa: BLE001 - retain a metadata-only partial report on fetch failures.
        dataset_report["status"] = "failed"
        dataset_report["error_type"] = type(error).__name__
        if on_progress is not None:
            on_progress(dataset_report)
        raise RuntimeError(f"failed to load {repo_id}: {type(error).__name__}: {error}") from error

    reports = dataset_report["splits"]
    try:
        split_items = _iter_splits(loaded)
    except Exception as error:  # noqa: BLE001 - preserve metadata when split discovery fails.
        dataset_report["status"] = "failed"
        dataset_report["error_type"] = type(error).__name__
        if on_progress is not None:
            on_progress(dataset_report)
        raise

    for split_name, stream in split_items:
        columns = list(getattr(stream, "column_names", []) or [])
        features = _feature_summary(getattr(stream, "features", None))
        image_column = choose_column(columns, IMAGE_COLUMNS)
        text_column = choose_column(columns, TEXT_COLUMNS)
        split_slug = safe_component(split_name)
        split_root = output_dir / "datasets" / key / split_slug
        manifest_path = split_root / "manifest.jsonl"
        report: dict[str, Any] = {
            "split": split_name,
            "columns": columns,
            "features": features,
            "image_column": image_column,
            "text_column": text_column,
            "rows_written": 0,
            "images_bytes": 0,
            "manifest": manifest_path.relative_to(output_dir).as_posix(),
            "status": "in_progress",
        }
        reports.append(report)
        _progress(f"FETCH dataset={safe_component(key)} split={split_slug} state=stream_open")
        row_count = 0
        split_bytes = 0
        split_started = time.monotonic()
        try:
            if image_column is None or text_column is None:
                raise RuntimeError(
                    f"{repo_id}/{split_name} does not expose a recognized image/text pair. "
                    f"Columns: {columns}. Features: {features}"
                )

            id_column = choose_column(columns, ID_COLUMNS)
            writer_column = choose_column(columns, WRITER_COLUMNS)
            split_root.mkdir(parents=True, exist_ok=True)
            with manifest_path.open("w", encoding="utf-8", newline="\n") as manifest:
                _progress(f"FETCH dataset={safe_component(key)} split={split_slug} state=iterating")
                for row_index, row in enumerate(stream):
                    if max_samples_per_split and row_count >= max_samples_per_split:
                        break
                    text = value_as_text(row.get(text_column))
                    image_rel = Path("datasets") / key / split_slug / "images" / f"{row_count:06d}.png"
                    image_path = output_dir / image_rel
                    width, height, byte_size, digest = save_image(
                        row.get(image_column),
                        image_path,
                        repo_id,
                        token,
                        target_height=image_target_height,
                        revision=revision,
                    )
                    next_total = total_written + byte_size
                    if max_total_bytes and next_total > max_total_bytes:
                        image_path.unlink(missing_ok=True)
                        raise RuntimeError(
                            f"prepared image data exceeded the {max_total_bytes / (1024**3):.2f} GiB safety budget; "
                            "rerun with fewer rows or raise --max-total-gib"
                        )
                    record = {
                        "dataset": repo_id,
                        "source_revision": revision,
                        "split": split_name,
                        "row_index": row_index,
                        "sample_id": str(row.get(id_column)) if id_column and row.get(id_column) is not None else None,
                        # Preserve DastKhat's actual participant column for strict writer-disjoint splitting.
                        "participant_id": str(row.get(writer_column)) if writer_column and writer_column.casefold() == "participant_id" and row.get(writer_column) is not None else None,
                        # Keep a generic writer field for future datasets whose identifier has another name.
                        "writer_id": str(row.get(writer_column)) if writer_column and row.get(writer_column) is not None else None,
                        "image": image_rel.as_posix(),
                        "width": width,
                        "height": height,
                        "sha256": digest,
                        "text": text,
                    }
                    manifest.write(json.dumps(record, ensure_ascii=False) + "\n")
                    total_written = next_total
                    row_count += 1
                    split_bytes += byte_size
                    report["rows_written"] = row_count
                    report["images_bytes"] = split_bytes
                    if row_count % PROGRESS_EVERY_ROWS == 0:
                        elapsed = max(time.monotonic() - split_started, 0.001)
                        rate = row_count / elapsed
                        _progress(
                            f"FETCH dataset={safe_component(key)} split={split_slug} state=rows_written "
                            f"rows={row_count} image_mib={split_bytes / (1024**2):.1f} "
                            f"elapsed_s={elapsed:.0f} rows_per_s={rate:.2f}"
                        )
                    if on_progress is not None and row_count % 250 == 0:
                        on_progress(dataset_report)
            report["status"] = "complete"
            elapsed = max(time.monotonic() - split_started, 0.001)
            _progress(
                f"FETCH dataset={safe_component(key)} split={split_slug} state=complete "
                f"rows={row_count} image_mib={split_bytes / (1024**2):.1f} "
                f"elapsed_s={elapsed:.0f} rows_per_s={row_count / elapsed:.2f}"
            )
            _workflow_notice(
                f"{repo_id}/{split_name}: rows={row_count}, columns={','.join(columns)}, "
                f"image={image_column}, text={text_column}, writer={writer_column or 'none'}, "
                f"license={license_name or 'unspecified'}"
            )
            if on_progress is not None:
                on_progress(dataset_report)
        except Exception as error:  # noqa: BLE001 - retain counts but never sample content in the report.
            report["rows_written"] = row_count
            report["images_bytes"] = split_bytes
            report["status"] = "failed"
            report["error_type"] = type(error).__name__
            dataset_report["status"] = "failed"
            dataset_report["error_type"] = type(error).__name__
            if on_progress is not None:
                on_progress(dataset_report)
            raise

    dataset_report["status"] = "complete"
    _progress(f"FETCH dataset={safe_component(key)} state=complete")
    if on_progress is not None:
        on_progress(dataset_report)
    return dataset_report, total_written - already_written_bytes


def write_fetch_summary(
    output_dir: Path,
    *,
    selection: str,
    max_samples_per_split: int,
    image_target_height: int,
    dataset_reports: list[dict[str, Any]],
    status: str,
    failure_type: str | None = None,
) -> None:
    total_written = sum(
        int(split.get("images_bytes", 0))
        for dataset_report in dataset_reports
        for split in dataset_report.get("splits", [])
    )
    summary: dict[str, Any] = {
        "source": "Hugging Face datasets API",
        "status": status,
        "selection": selection,
        "max_samples_per_split": max_samples_per_split,
        "image_target_height": image_target_height or None,
        "total_image_bytes": total_written,
        "datasets": dataset_reports,
    }
    if failure_type:
        summary["failure_type"] = failure_type
    (output_dir / "summary.json").write_text(json.dumps(summary, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")

    markdown = [
        "# Persian OCR data fetched from Hugging Face",
        "",
        f"Status: `{status}`; selection: `{selection}`; max rows per upstream split: `{max_samples_per_split or 'all'}`.",
        f"Prepared image height: `{image_target_height or 'source size'}`; the original dimensions remain in each temporary manifest.",
        "",
        "The original upstream split names are preserved. This output is metadata only; image files and manifests remain in temporary runner storage.",
        "",
        "| Dataset | Split | Status | Rows prepared | Image column | Text column | License |",
        "| --- | --- | --- | ---: | --- | --- | --- |",
    ]
    for dataset_report in dataset_reports:
        splits = dataset_report.get("splits", [])
        if not splits:
            markdown.append(
                f"| `{dataset_report['repo_id']}` | _(not discovered)_ | `{dataset_report.get('status', 'in_progress')}` | 0 | — | — | `{dataset_report.get('license') or 'unspecified'}` |"
            )
        for split in splits:
            markdown.append(
                f"| `{dataset_report['repo_id']}` | `{split['split']}` | `{split.get('status', 'in_progress')}` | {split['rows_written']} | "
                f"`{split['image_column']}` | `{split['text_column']}` | `{dataset_report.get('license') or 'unspecified'}` |"
            )
    if failure_type:
        markdown.extend(["", f"Failure type: `{failure_type}`. No sample text or image data is included in this report."])
    markdown.extend(["", f"Prepared PNG bytes: {total_written:,}.", "", "## Attribution", ""])
    for dataset_report in dataset_reports:
        markdown.append(f"- {dataset_report['attribution']} (license: {dataset_report.get('license') or 'unspecified'}).")
    markdown.append("")
    (output_dir / "summary.md").write_text("\n".join(markdown), encoding="utf-8")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dataset", choices=("dastkhat", "printed", "both"), default="both")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--max-samples-per-split", type=int, default=64, help="0 means all rows")
    parser.add_argument("--max-total-gib", type=float, default=2.0, help="safety cap for prepared PNGs; 0 disables it")
    parser.add_argument(
        "--image-target-height",
        type=int,
        default=0,
        help="optionally resize temporary images to this model-input height (0 preserves source resolution)",
    )
    args = parser.parse_args()
    if args.max_samples_per_split < 0:
        parser.error("--max-samples-per-split must be 0 (all) or a positive integer")
    if args.max_total_gib < 0:
        parser.error("--max-total-gib must be 0 (unlimited) or a positive number")
    if args.image_target_height != 0 and not 32 <= args.image_target_height <= 1024:
        parser.error("--image-target-height must be 0 or between 32 and 1024 pixels")
    return args


def main() -> int:
    args = parse_args()
    token = os.environ.get("HF_TOKEN", "").strip() or None
    selected = list(DATASETS) if args.dataset == "both" else [args.dataset]
    output_dir = args.output.resolve()
    if output_dir.exists() and any(output_dir.iterdir()):
        raise RuntimeError(f"output directory must be empty to avoid mixing datasets: {output_dir}")
    output_dir.mkdir(parents=True, exist_ok=True)

    max_total_bytes = int(args.max_total_gib * (1024**3)) if args.max_total_gib else 0
    total_written = 0
    dataset_reports: list[dict[str, Any]] = []

    def record_progress(report: dict[str, Any]) -> None:
        if not any(existing is report for existing in dataset_reports):
            dataset_reports.append(report)
        write_fetch_summary(
            output_dir,
            selection=args.dataset,
            max_samples_per_split=args.max_samples_per_split,
            image_target_height=args.image_target_height,
            dataset_reports=dataset_reports,
            status="in_progress",
        )

    for key in selected:
        try:
            report, written = fetch_dataset(
                key=key,
                repo_id=DATASETS[key],
                output_dir=output_dir,
                token=token,
                max_samples_per_split=args.max_samples_per_split,
                max_total_bytes=max_total_bytes,
                already_written_bytes=total_written,
                image_target_height=args.image_target_height,
                on_progress=record_progress,
            )
        except Exception as error:  # noqa: BLE001 - save metadata-only failure details without exposing row content.
            write_fetch_summary(
                output_dir,
                selection=args.dataset,
                max_samples_per_split=args.max_samples_per_split,
                image_target_height=args.image_target_height,
                dataset_reports=dataset_reports,
                status="failed",
                failure_type=type(error).__name__,
            )
            detail = _safe_error_detail(str(error))
            _progress(
                f"FETCH dataset={safe_component(key)} state=failed "
                f"error_type={type(error).__name__} detail={detail}"
            )
            return 1
        total_written += written
        if not any(existing is report for existing in dataset_reports):
            dataset_reports.append(report)

    write_fetch_summary(
        output_dir,
        selection=args.dataset,
        max_samples_per_split=args.max_samples_per_split,
        image_target_height=args.image_target_height,
        dataset_reports=dataset_reports,
        status="complete",
    )
    total_rows = sum(
        int(split.get("rows_written", 0))
        for report in dataset_reports
        for split in report.get("splits", [])
    )
    _progress(
        f"FETCH state=all_datasets_complete datasets={len(dataset_reports)} "
        f"rows={total_rows} image_mib={total_written / (1024**2):.1f}"
    )
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as error:  # noqa: BLE001 - keep CI output concise and avoid raw third-party tracebacks.
        detail = _safe_error_detail(str(error))
        _progress(f"FETCH state=failed error_type={type(error).__name__} detail={detail}")
        raise SystemExit(1) from None
