#!/usr/bin/env python3
"""Load a saved OCR checkpoint and run a silent shape/finite-value smoke test."""
from __future__ import annotations

import argparse
from pathlib import Path

import torch

from crnn_model import PersianCRNN


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("checkpoint", type=Path)
    args = parser.parse_args()
    checkpoint = torch.load(args.checkpoint, map_location="cpu", weights_only=True)
    characters = checkpoint.get("characters")
    if not isinstance(characters, list) or len(characters) < 3 or characters[0] != "<BLANK>":
        raise SystemExit("checkpoint character vocabulary is missing or malformed")
    model = PersianCRNN(class_count=len(characters))
    model.load_state_dict(checkpoint["state_dict"], strict=True)
    model.eval()
    height = int(checkpoint.get("target_height", 0))
    if height < 32 or int(checkpoint.get("horizontal_stride", 0)) != 4:
        raise SystemExit("checkpoint image geometry is unsupported")
    with torch.no_grad():
        logits = model(torch.ones((1, 1, height, 128), dtype=torch.float32))
    if logits.ndim != 3 or logits.shape[0] != 1 or logits.shape[2] != len(characters) or not torch.isfinite(logits).all():
        raise SystemExit("checkpoint inference smoke test failed")
    print(f"checkpoint OK: classes={len(characters)}, time_steps={logits.shape[1]}, height={height}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
