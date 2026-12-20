"""Small, dependency-free utilities for the DastKhat OCR baseline."""
from __future__ import annotations

import random
import unicodedata
from collections.abc import Mapping, Sequence
from typing import Any


def split_by_writer(
    records: Sequence[Mapping[str, Any]],
    *,
    seed: int = 42,
    validation_fraction: float = 0.2,
    writer_key: str = "participant_id",
) -> tuple[list[Mapping[str, Any]], list[Mapping[str, Any]]]:
    """Create a deterministic train/validation split with no writer overlap."""
    if not records:
        raise ValueError("cannot split an empty OCR manifest")
    if not 0 < validation_fraction < 1:
        raise ValueError("validation_fraction must be between zero and one")

    writers: list[str] = []
    for row in records:
        writer = str(row.get(writer_key) or "").strip()
        if not writer:
            raise ValueError(f"manifest row is missing required writer field {writer_key!r}")
        writers.append(writer)
    unique_writers = sorted(set(writers))
    if len(unique_writers) < 2:
        raise ValueError("writer-disjoint validation requires at least two distinct writers")

    shuffled = list(unique_writers)
    random.Random(seed).shuffle(shuffled)
    validation_count = max(1, min(len(shuffled) - 1, round(len(shuffled) * validation_fraction)))
    validation_writers = set(shuffled[:validation_count])
    train = [row for row, writer in zip(records, writers) if writer not in validation_writers]
    validation = [row for row, writer in zip(records, writers) if writer in validation_writers]
    if not train or not validation:
        raise ValueError("writer split produced an empty train or validation set")
    return train, validation


def writer_count(records: Sequence[Mapping[str, Any]], writer_key: str = "participant_id") -> int:
    return len({str(row.get(writer_key) or "").strip() for row in records if str(row.get(writer_key) or "").strip()})


def rtl_visual_order(text: str) -> str:
    """Reverse Persian/Arabic grapheme clusters into the left-to-right image sequence.

    CTC traverses image columns from left to right while Persian transcriptions are stored
    in logical right-to-left order. Combining marks stay attached to their base letter.
    """
    clusters: list[str] = []
    for char in text:
        category = unicodedata.category(char)
        if clusters and (unicodedata.combining(char) or category.startswith("M")):
            clusters[-1] += char
        else:
            clusters.append(char)
    return "".join(reversed(clusters))


def edit_distance(reference: Sequence[Any], hypothesis: Sequence[Any]) -> int:
    """Levenshtein distance using O(min(n, m)) working memory."""
    if len(reference) < len(hypothesis):
        reference, hypothesis = hypothesis, reference
    if not hypothesis:
        return len(reference)
    previous = list(range(len(hypothesis) + 1))
    for row_index, ref_item in enumerate(reference, start=1):
        current = [row_index]
        for column_index, hyp_item in enumerate(hypothesis, start=1):
            current.append(min(
                current[-1] + 1,
                previous[column_index] + 1,
                previous[column_index - 1] + (ref_item != hyp_item),
            ))
        previous = current
    return previous[-1]


def character_error_rate(references: Sequence[str], hypotheses: Sequence[str]) -> float:
    if len(references) != len(hypotheses):
        raise ValueError("reference and hypothesis counts differ")
    total_chars = sum(len(reference) for reference in references)
    if not total_chars:
        return 0.0
    return sum(edit_distance(reference, hypothesis) for reference, hypothesis in zip(references, hypotheses)) / total_chars


def word_error_rate(references: Sequence[str], hypotheses: Sequence[str]) -> float:
    if len(references) != len(hypotheses):
        raise ValueError("reference and hypothesis counts differ")
    total_words = sum(len(reference.split()) for reference in references)
    if not total_words:
        return 0.0
    return sum(edit_distance(reference.split(), hypothesis.split()) for reference, hypothesis in zip(references, hypotheses)) / total_words
