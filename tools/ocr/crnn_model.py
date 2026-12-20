"""A compact CNN + BiLSTM + CTC recognizer for single-line Persian handwriting."""
from __future__ import annotations

from pathlib import Path
from typing import Sequence

import numpy as np
import torch
from PIL import Image, ImageOps
from torch import nn


BLANK_INDEX = 0
UNKNOWN_CHARACTER = "�"


class PersianCRNN(nn.Module):
    """Small CPU-trainable baseline; the horizontal feature stride is exactly four."""

    def __init__(self, class_count: int) -> None:
        super().__init__()
        self.features = nn.Sequential(
            nn.Conv2d(1, 32, kernel_size=3, padding=1, bias=False),
            nn.BatchNorm2d(32),
            nn.ReLU(inplace=True),
            nn.MaxPool2d(kernel_size=2, stride=2),
            nn.Conv2d(32, 64, kernel_size=3, padding=1, bias=False),
            nn.BatchNorm2d(64),
            nn.ReLU(inplace=True),
            nn.MaxPool2d(kernel_size=2, stride=2),
            nn.Conv2d(64, 128, kernel_size=3, padding=1, bias=False),
            nn.BatchNorm2d(128),
            nn.ReLU(inplace=True),
            nn.MaxPool2d(kernel_size=(2, 1), stride=(2, 1)),
            nn.Conv2d(128, 192, kernel_size=3, padding=1, bias=False),
            nn.BatchNorm2d(192),
            nn.ReLU(inplace=True),
            nn.MaxPool2d(kernel_size=(2, 1), stride=(2, 1)),
        )
        self.sequence = nn.LSTM(
            input_size=192,
            hidden_size=128,
            num_layers=2,
            dropout=0.15,
            bidirectional=True,
            batch_first=True,
        )
        self.classifier = nn.Linear(256, class_count)

    def forward(self, images: torch.Tensor) -> torch.Tensor:
        features = self.features(images)
        # Height is 3 for the training height of 48; average it into a time sequence.
        sequence = features.mean(dim=2).transpose(1, 2)
        encoded, _ = self.sequence(sequence)
        return self.classifier(encoded)


def rounded_input_width(width: int, height: int, target_height: int = 48, minimum_steps: int = 1) -> int:
    if width <= 0 or height <= 0:
        raise ValueError(f"invalid image dimensions: {width}x{height}")
    scaled = max(4, round(width * target_height / height))
    scaled = max(scaled, minimum_steps * 4)
    return ((scaled + 3) // 4) * 4


def load_line_pixels(path: str | Path) -> np.ndarray:
    """Read an oriented grayscale source image as an immutable uint8 array for bounded caching."""
    with Image.open(path) as source:
        oriented = ImageOps.exif_transpose(source)
        try:
            grayscale = oriented.convert("L")
            try:
                return np.asarray(grayscale, dtype=np.uint8).copy()
            finally:
                grayscale.close()
        finally:
            if oriented is not source:
                oriented.close()


def load_line_image(
    path: str | Path,
    *,
    target_height: int = 48,
    minimum_steps: int = 1,
    augment: bool = False,
    source_pixels: np.ndarray | None = None,
) -> tuple[torch.Tensor, int]:
    """Resize a grayscale line without changing its aspect ratio, then white-pad to stride four."""
    from PIL import ImageEnhance

    if source_pixels is None:
        with Image.open(path) as source:
            oriented = ImageOps.exif_transpose(source).convert("L")
    else:
        if source_pixels.ndim != 2 or source_pixels.dtype != np.uint8:
            raise ValueError("cached source pixels must be a two-dimensional uint8 grayscale array")
        oriented = Image.fromarray(np.ascontiguousarray(source_pixels))
    try:
        width, height = oriented.size
        target_width = rounded_input_width(width, height, target_height, minimum_steps)
        if oriented.size == (target_width, target_height):
            resized = oriented.copy()
        else:
            resized = oriented.resize((target_width, target_height), Image.Resampling.BILINEAR)
    finally:
        oriented.close()
    try:
        if augment:
            # Mild per-line contrast/brightness variation only; no labels or writer IDs are changed.
            import random

            contrasted = ImageEnhance.Contrast(resized).enhance(random.uniform(0.88, 1.15))
            resized.close()
            brightened = ImageEnhance.Brightness(contrasted).enhance(random.uniform(0.92, 1.08))
            contrasted.close()
            resized = brightened
        pixels = np.asarray(resized, dtype=np.float32) / 255.0
    finally:
        resized.close()
    # White background is +1; it remains the pad value for all samples in a batch.
    tensor = torch.from_numpy((pixels - 0.5) / 0.5).unsqueeze(0)
    return tensor, target_width


def greedy_decode(
    logits: torch.Tensor,
    lengths: torch.Tensor,
    characters: Sequence[str],
) -> list[str]:
    """Greedy CTC decode. `characters[0]` is reserved for CTC blank."""
    if logits.ndim != 3:
        raise ValueError("logits must have shape [batch, time, classes]")
    predictions = logits.argmax(dim=-1)
    results: list[str] = []
    for batch_index, raw_length in enumerate(lengths.tolist()):
        previous = BLANK_INDEX
        emitted: list[str] = []
        for token_id in predictions[batch_index, :raw_length].tolist():
            if token_id != BLANK_INDEX and token_id != previous:
                token = characters[token_id]
                emitted.append(UNKNOWN_CHARACTER if token == "<UNK>" else token)
            previous = token_id
        # CTC traverses from left to right; DastKhat transcripts are logical RTL strings.
        visual = "".join(emitted)
        logical_clusters: list[str] = []
        import unicodedata

        for char in visual:
            if logical_clusters and (unicodedata.combining(char) or unicodedata.category(char).startswith("M")):
                logical_clusters[-1] += char
            else:
                logical_clusters.append(char)
        results.append("".join(reversed(logical_clusters)))
    return results
