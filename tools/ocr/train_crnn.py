#!/usr/bin/env python3
"""Train and evaluate a writer-disjoint Persian handwriting OCR baseline on DastKhat."""
from __future__ import annotations

import argparse
import json
import math
from collections import OrderedDict
import random
import re
import time
import unicodedata
from pathlib import Path
from typing import Any, Callable, Mapping, Sequence

import numpy as np
import torch
from torch import nn

from crnn_model import (
    BLANK_INDEX,
    UNKNOWN_CHARACTER,
    PersianCRNN,
    greedy_decode,
    load_line_image,
    load_line_pixels,
    rounded_input_width,
)
from training_utils import character_error_rate, rtl_visual_order, split_by_writer, word_error_rate, writer_count

DASTKHAT_REPO = "MrFarahmand/DastKhat"
DASTKHAT_LICENSE = "cc-by-4.0"
ATTRIBUTION = "DastKhat by AmirReza Farahmand, https://github.com/AmirRezaFarahmand/DastKhat; Hugging Face dataset card declares CC BY 4.0."


def normalize_transcription(value: Any) -> str:
    text = unicodedata.normalize("NFC", str(value or ""))
    return re.sub(r"\s+", " ", text).strip()


def minimum_ctc_steps(visual_text: str) -> int:
    if not visual_text:
        return 1
    repeats = sum(left == right for left, right in zip(visual_text, visual_text[1:]))
    return len(visual_text) + repeats


def load_dastkhat_records(data_dir: Path) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    summary_path = data_dir / "summary.json"
    if not summary_path.is_file():
        raise FileNotFoundError(f"missing fetch summary: {summary_path}")
    summary = json.loads(summary_path.read_text(encoding="utf-8"))
    datasets = summary.get("datasets")
    if not isinstance(datasets, list) or len(datasets) != 1:
        raise ValueError("training accepts only the single, explicitly licensed DastKhat dataset")
    metadata = datasets[0]
    if metadata.get("repo_id") != DASTKHAT_REPO:
        raise ValueError(f"unexpected dataset repo: {metadata.get('repo_id')!r}")
    license_name = str(metadata.get("license") or "").strip().lower()
    if license_name != DASTKHAT_LICENSE:
        raise ValueError(f"refusing to train: expected declared CC-BY-4.0, got {license_name or 'unspecified'}")
    if summary.get("max_samples_per_split") != 0:
        raise ValueError("training requires the complete upstream split; a capped preflight sample is not eligible")
    split_reports = metadata.get("splits")
    if not isinstance(split_reports, list) or not split_reports or any(item.get("split") != "train" for item in split_reports):
        raise ValueError("only DastKhat's upstream train split may be used for model fitting")
    if any("participant_id" not in {str(column).casefold() for column in item.get("columns", [])} for item in split_reports):
        raise ValueError("DastKhat's upstream train split must declare its participant_id writer column")
    expected_manifest_rows = sum(int(item.get("rows_written", 0)) for item in split_reports)

    root = data_dir.resolve()
    records: list[dict[str, Any]] = []
    manifest_rows = 0
    manifest_paths = sorted((data_dir / "datasets" / "dastkhat" / "train").glob("manifest.jsonl"))
    if not manifest_paths:
        raise ValueError("missing DastKhat upstream train manifest")
    for manifest_path in manifest_paths:
        for line_number, line in enumerate(manifest_path.read_text(encoding="utf-8").splitlines(), start=1):
            if not line.strip():
                continue
            record = json.loads(line)
            manifest_rows += 1
            if record.get("dataset") != DASTKHAT_REPO or record.get("split") != "train":
                raise ValueError(f"unexpected dataset or upstream split in {manifest_path.name}:{line_number}")
            # Earlier fetch artifacts mapped DastKhat's declared participant_id into writer_id;
            # the source schema guard above proves that this field is the upstream participant ID.
            if record.get("participant_id") is None and record.get("writer_id") is not None:
                record["participant_id"] = record["writer_id"]
            record["text"] = normalize_transcription(record.get("text"))
            if not record["text"]:
                continue
            if not isinstance(record.get("width"), int) or not isinstance(record.get("height"), int):
                raise ValueError(f"manifest image dimensions are missing in {manifest_path.name}:{line_number}")
            relative_image = Path(str(record.get("image") or ""))
            image_path = (data_dir / relative_image).resolve()
            if root not in image_path.parents or not image_path.is_file():
                raise ValueError(f"manifest image path is missing or escapes the data directory: {relative_image}")
            record["_image_path"] = str(image_path)
            records.append(record)
    if manifest_rows != expected_manifest_rows:
        raise ValueError(f"manifest row count {manifest_rows} does not match the fetch report {expected_manifest_rows}")
    if not records:
        raise ValueError("DastKhat manifest contains no non-empty image/transcription pairs")
    return records, metadata


DEFAULT_IMAGE_CACHE_BYTES = 512 * 1024 * 1024


class LineDataset:
    def __init__(
        self,
        rows: Sequence[Mapping[str, Any]],
        char_to_index: Mapping[str, int],
        height: int,
        augment: bool,
        *,
        image_cache_bytes: int = DEFAULT_IMAGE_CACHE_BYTES,
    ):
        if image_cache_bytes < 0:
            raise ValueError("image cache budget cannot be negative")
        self.rows = list(rows)
        self.char_to_index = char_to_index
        self.height = height
        self.augment = augment
        self.image_cache_bytes_limit = image_cache_bytes
        self._image_cache: OrderedDict[int, np.ndarray] = OrderedDict()
        self._image_cache_bytes = 0
        self.image_cache_hits = 0
        self.image_cache_misses = 0
        self.unknown_index = char_to_index[UNKNOWN_CHARACTER]
        self.widths: list[int] = []
        self.targets: list[list[int]] = []
        self.references: list[str] = []
        self.unknown_characters = 0
        for row in self.rows:
            text = normalize_transcription(row["text"])
            visual = rtl_visual_order(text)
            target = []
            for char in visual:
                index = char_to_index.get(char)
                if index is None:
                    self.unknown_characters += 1
                    index = self.unknown_index
                target.append(index)
            min_steps = minimum_ctc_steps(visual)
            self.widths.append(rounded_input_width(int(row["width"]), int(row["height"]), height, min_steps))
            self.targets.append(target)
            self.references.append(text)

    def __len__(self) -> int:
        return len(self.rows)

    def _source_pixels(self, index: int) -> np.ndarray | None:
        if self.image_cache_bytes_limit == 0:
            return None
        cached = self._image_cache.pop(index, None)
        if cached is not None:
            self._image_cache[index] = cached
            self.image_cache_hits += 1
            return cached
        self.image_cache_misses += 1
        pixels = load_line_pixels(self.rows[index]["_image_path"])
        if pixels.nbytes <= self.image_cache_bytes_limit:
            while self._image_cache and self._image_cache_bytes + pixels.nbytes > self.image_cache_bytes_limit:
                _, evicted = self._image_cache.popitem(last=False)
                self._image_cache_bytes -= evicted.nbytes
            self._image_cache[index] = pixels
            self._image_cache_bytes += pixels.nbytes
        return pixels

    def image_cache_stats(self) -> dict[str, int]:
        return {
            "hits": self.image_cache_hits,
            "misses": self.image_cache_misses,
            "bytes": self._image_cache_bytes,
            "budget_bytes": self.image_cache_bytes_limit,
        }

    def __getitem__(self, index: int) -> tuple[torch.Tensor, int, torch.Tensor, str]:
        row = self.rows[index]
        image, width = load_line_image(
            row["_image_path"],
            target_height=self.height,
            minimum_steps=minimum_ctc_steps(rtl_visual_order(row["text"])),
            augment=self.augment,
            source_pixels=self._source_pixels(index),
        )
        return image, width, torch.tensor(self.targets[index], dtype=torch.long), self.references[index]


def collate_lines(batch: Sequence[tuple[torch.Tensor, int, torch.Tensor, str]], height: int) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor, list[str]]:
    widths = [item[1] for item in batch]
    max_width = max(widths)
    images = torch.ones((len(batch), 1, height, max_width), dtype=torch.float32)
    targets: list[torch.Tensor] = []
    target_lengths: list[int] = []
    references: list[str] = []
    for index, (image, width, target, reference) in enumerate(batch):
        images[index, :, :, :width] = image
        targets.append(target)
        target_lengths.append(int(target.numel()))
        references.append(reference)
    flattened_targets = torch.cat(targets) if targets else torch.empty((0,), dtype=torch.long)
    input_lengths = torch.tensor([width // 4 for width in widths], dtype=torch.long)
    target_length_tensor = torch.tensor(target_lengths, dtype=torch.long)
    return images, input_lengths, flattened_targets, target_length_tensor, references


def bucketed_batches(widths: Sequence[int], batch_size: int, seed: int, pool_multiplier: int = 12) -> list[list[int]]:
    indices = list(range(len(widths)))
    random.Random(seed).shuffle(indices)
    pool_size = max(batch_size, batch_size * pool_multiplier)
    batches: list[list[int]] = []
    for start in range(0, len(indices), pool_size):
        pool = sorted(indices[start:start + pool_size], key=lambda index: widths[index])
        batches.extend(pool[offset:offset + batch_size] for offset in range(0, len(pool), batch_size))
    random.Random(seed ^ 0x5A17).shuffle(batches)
    return batches


def run_epoch(
    model: PersianCRNN,
    dataset: LineDataset,
    *,
    batch_size: int,
    height: int,
    device: torch.device,
    loss_function: nn.CTCLoss,
    optimizer: torch.optim.Optimizer | None,
    seed: int,
    progress_callback: Callable[[int, int, int, float], None] | None = None,
    checkpoint_callback: Callable[[int, int, int, float, float], None] | None = None,
    checkpoint_every_batches: int = 0,
    start_batch: int = 0,
    initial_seen: int = 0,
    initial_total_loss: float = 0.0,
    stop_requested: Callable[[], bool] | None = None,
) -> tuple[float, float, float]:
    training = optimizer is not None
    if start_batch < 0 or initial_seen < 0 or not math.isfinite(initial_total_loss) or initial_total_loss < 0:
        raise ValueError("resume batch counters and accumulated loss must be finite and nonnegative")
    if checkpoint_callback is not None and (not training or checkpoint_every_batches < 1):
        raise ValueError("batch checkpoint callbacks require training and a positive save interval")
    if not training and (start_batch or initial_seen or initial_total_loss):
        raise ValueError("evaluation cannot resume from a training checkpoint")
    model.train(training)
    total_loss = float(initial_total_loss)
    seen = initial_seen
    references: list[str] = []
    hypotheses: list[str] = []
    context = torch.enable_grad() if training else torch.no_grad()
    batches = bucketed_batches(dataset.widths, batch_size, seed)
    if start_batch > len(batches):
        raise ValueError("resume batch index exceeds the epoch batch count")
    expected_seen = sum(len(batch) for batch in batches[:start_batch])
    if initial_seen != expected_seen:
        raise ValueError(f"resume row count {initial_seen} does not match {expected_seen} completed batches")
    with context:
        for batch_number, indices in enumerate(batches[start_batch:], start=start_batch + 1):
            if stop_requested is not None and stop_requested():
                break
            batch = collate_lines([dataset[index] for index in indices], height)
            images, input_lengths, targets, target_lengths, batch_references = batch
            images = images.to(device)
            targets = targets.to(device)
            logits = model(images)
            log_probabilities = logits.log_softmax(dim=-1).transpose(0, 1)
            loss = loss_function(
                log_probabilities,
                targets,
                input_lengths.to(device),
                target_lengths.to(device),
            )
            if not bool(torch.isfinite(loss).item()):
                raise ValueError(f"training loss became non-finite at batch {batch_number}")
            if stop_requested is not None and stop_requested():
                break
            if training:
                optimizer.zero_grad(set_to_none=True)
                loss.backward()
                torch.nn.utils.clip_grad_norm_(model.parameters(), max_norm=5.0, error_if_nonfinite=True)
                optimizer.step()
            batch_count = len(indices)
            total_loss += float(loss.detach().cpu()) * batch_count
            seen += batch_count
            if not training:
                predictions = greedy_decode(logits.detach().cpu(), input_lengths, dataset.characters)
                references.extend(batch_references)
                hypotheses.extend(predictions)
            if progress_callback is not None and (
                batch_number == 1 or batch_number == start_batch + 1 or batch_number % 100 == 0 or batch_number == len(batches)
            ):
                progress_callback(batch_number, len(batches), seen, total_loss / max(1, seen))
            if checkpoint_callback is not None and (
                batch_number % checkpoint_every_batches == 0 or batch_number == len(batches)
            ):
                checkpoint_callback(
                    batch_number,
                    len(batches),
                    seen,
                    total_loss / max(1, seen),
                    total_loss,
                )
            if stop_requested is not None and stop_requested():
                break
    if training:
        return total_loss / max(1, seen), math.nan, math.nan
    return (
        total_loss / max(1, seen),
        character_error_rate(references, hypotheses),
        word_error_rate(references, hypotheses),
    )


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", type=Path, required=True, help="prepared output of fetch_hf_datasets.py")
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--epochs", type=int, default=20)
    parser.add_argument("--batch-size", type=int, default=8)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--height", type=int, default=48)
    parser.add_argument("--validation-fraction", type=float, default=0.2)
    parser.add_argument("--patience", type=int, default=6)
    args = parser.parse_args()
    if args.epochs < 1 or args.batch_size < 1 or args.height < 32 or args.patience < 1:
        parser.error("epochs, batch size and patience must be positive; image height must be at least 32")
    if not 0 < args.validation_fraction < 1:
        parser.error("validation fraction must be between zero and one")
    return args


def main() -> int:
    args = parse_args()
    random.seed(args.seed)
    np.random.seed(args.seed)
    torch.manual_seed(args.seed)
    torch.set_num_threads(max(1, min(2, torch.get_num_threads())))
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(args.seed)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")

    rows, metadata = load_dastkhat_records(args.data_dir)
    train_rows, validation_rows = split_by_writer(rows, seed=args.seed, validation_fraction=args.validation_fraction)
    train_characters = sorted({char for row in train_rows for char in row["text"]})
    characters = ["<BLANK>", *[char for char in train_characters if char != UNKNOWN_CHARACTER], UNKNOWN_CHARACTER]
    char_to_index = {char: index for index, char in enumerate(characters) if index > BLANK_INDEX}
    if len(char_to_index) <= 1:
        raise ValueError("training split contains too few distinct characters")

    train_dataset = LineDataset(train_rows, char_to_index, args.height, augment=True)
    validation_dataset = LineDataset(validation_rows, char_to_index, args.height, augment=False)
    # Validation uses only characters seen in training; unseen characters map to a stable UNK token.
    validation_dataset.characters = characters
    train_dataset.characters = characters

    model = PersianCRNN(class_count=len(characters)).to(device)
    loss_function = nn.CTCLoss(blank=BLANK_INDEX, zero_infinity=True)
    optimizer = torch.optim.AdamW(model.parameters(), lr=1e-3, weight_decay=1e-4)
    args.output_dir.mkdir(parents=True, exist_ok=True)
    checkpoint_path = args.output_dir / "dastkhat_crnn.pt"
    start_time = time.monotonic()
    best_cer = math.inf
    best_wer = math.inf
    best_epoch = 0
    completed_epochs = 0
    stale_epochs = 0
    history: list[dict[str, float | int]] = []

    print(
        f"Training DastKhat baseline: rows={len(rows)}, writers={writer_count(rows)}, "
        f"train_rows={len(train_rows)}, train_writers={writer_count(train_rows)}, "
        f"validation_rows={len(validation_rows)}, validation_writers={writer_count(validation_rows)}, "
        f"classes={len(characters)}, device={device.type}"
    )
    print("Split: deterministic 80/20 by participant_id; no participant is shared across train and validation.")

    for epoch in range(1, args.epochs + 1):
        train_loss, _, _ = run_epoch(
            model,
            train_dataset,
            batch_size=args.batch_size,
            height=args.height,
            device=device,
            loss_function=loss_function,
            optimizer=optimizer,
            seed=args.seed + epoch,
        )
        validation_loss, validation_cer, validation_wer = run_epoch(
            model,
            validation_dataset,
            batch_size=args.batch_size,
            height=args.height,
            device=device,
            loss_function=loss_function,
            optimizer=None,
            seed=args.seed,
        )
        completed_epochs = epoch
        history.append({
            "epoch": epoch,
            "train_loss": round(train_loss, 6),
            "validation_loss": round(validation_loss, 6),
            "validation_cer": round(validation_cer, 6),
            "validation_wer": round(validation_wer, 6),
        })
        print(
            f"epoch {epoch:02d}/{args.epochs}: train_loss={train_loss:.4f} "
            f"val_loss={validation_loss:.4f} val_CER={validation_cer:.4f} val_WER={validation_wer:.4f}"
        )
        if validation_cer < best_cer:
            best_cer = validation_cer
            best_wer = validation_wer
            best_epoch = epoch
            stale_epochs = 0
            checkpoint = {
                "format_version": 1,
                "architecture": "PersianCRNN-CNN-BiLSTM-CTC-v1",
                "target_height": args.height,
                "horizontal_stride": 4,
                "blank_index": BLANK_INDEX,
                "rtl_transcriptions": True,
                "characters": characters,
                "state_dict": {name: tensor.detach().cpu() for name, tensor in model.state_dict().items()},
            }
            torch.save(checkpoint, checkpoint_path)
        else:
            stale_epochs += 1
            if stale_epochs >= args.patience:
                print(f"Early stopping after {epoch} epochs (validation CER did not improve for {args.patience} epochs).")
                break

    elapsed_seconds = round(time.monotonic() - start_time, 2)
    metrics = {
        "model": "PersianCRNN-CNN-BiLSTM-CTC-v1",
        "dataset": metadata.get("repo_id"),
        "license": metadata.get("license"),
        "attribution": ATTRIBUTION,
        "source_revision": metadata.get("source_revision"),
        "training": {
            "seed": args.seed,
            "requested_epochs": args.epochs,
            "completed_epochs": completed_epochs,
            "best_epoch": best_epoch,
            "batch_size": args.batch_size,
            "target_height": args.height,
            "elapsed_seconds": elapsed_seconds,
            "split_method": "deterministic participant_id-disjoint 80/20 holdout from the upstream train split",
            "train_rows": len(train_rows),
            "validation_rows": len(validation_rows),
            "train_writers": writer_count(train_rows),
            "validation_writers": writer_count(validation_rows),
            "all_writers": writer_count(rows),
            "validation_unseen_characters": validation_dataset.unknown_characters,
            "character_vocabulary_size": len(characters) - 1,
        },
        "validation": {
            "character_error_rate": round(best_cer, 6),
            "word_error_rate": round(best_wer, 6),
            "metric_note": "Greedy CTC decode; held-out writers only. Lower is better; these are baseline metrics, not a production accuracy claim.",
        },
        "history": history,
    }
    (args.output_dir / "vocab.json").write_text(json.dumps({
        "blank_index": BLANK_INDEX,
        "unknown_token": "<UNK>",
        "characters": characters,
        "rtl_transcriptions": True,
        "horizontal_stride": 4,
        "target_height": args.height,
    }, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (args.output_dir / "training-metrics.json").write_text(json.dumps(metrics, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    summary = [
        "# DastKhat Persian OCR baseline",
        "",
        f"- Dataset: `{metadata.get('repo_id')}`; declared license: `{metadata.get('license')}`.",
        f"- Samples: {len(rows):,}; writer-disjoint split: {len(train_rows):,} train / {len(validation_rows):,} validation.",
        f"- Writers: {writer_count(train_rows):,} train / {writer_count(validation_rows):,} validation; no `participant_id` overlap.",
        f"- Best epoch: {best_epoch} of {completed_epochs} completed; held-out CER: **{best_cer:.2%}**; WER: **{best_wer:.2%}**.",
        "- Architecture: grayscale CNN + bidirectional LSTM + CTC; trained on CPU unless the runner provides CUDA.",
        "- This baseline was trained only on DastKhat. The printed benchmark is never used for training; if explicitly requested, it is evaluated separately and only aggregate metrics are retained.",
        "- Before product use, evaluate the model on independently licensed material and review its predictions; this training split is not an official benchmark.",
        "",
        "## Attribution",
        "",
        f"{ATTRIBUTION}",
        "",
    ]
    (args.output_dir / "summary.md").write_text("\n".join(summary), encoding="utf-8")
    print(f"Best held-out writer CER={best_cer:.4f}; WER={best_wer:.4f}; checkpoint={checkpoint_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
