#!/usr/bin/env python3
"""Run the trained DastKhat CRNN on one line image and print its Persian transcription."""
from __future__ import annotations

import argparse
from pathlib import Path

import torch

from crnn_model import PersianCRNN, greedy_decode, load_line_image


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", type=Path, default=Path("models/ocr/dastkhat/dastkhat_crnn.pt"))
    parser.add_argument("--image", type=Path, required=True)
    args = parser.parse_args()
    checkpoint = torch.load(args.model, map_location="cpu", weights_only=True)
    characters = checkpoint["characters"]
    height = int(checkpoint["target_height"])
    model = PersianCRNN(class_count=len(characters))
    model.load_state_dict(checkpoint["state_dict"])
    model.eval()
    image, width = load_line_image(args.image, target_height=height)
    with torch.no_grad():
        logits = model(image.unsqueeze(0))
    prediction = greedy_decode(logits, torch.tensor([width // 4]), characters)[0]
    print(prediction)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
