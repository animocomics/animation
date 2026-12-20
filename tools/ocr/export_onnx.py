#!/usr/bin/env python3
"""Export the trained mixed Persian CRNN for the browser's experimental local OCR path."""
from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
import onnx
import onnxruntime as ort
import torch

from crnn_model import BLANK_INDEX, PersianCRNN


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--checkpoint", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()

    checkpoint = torch.load(args.checkpoint, map_location="cpu", weights_only=True)
    characters = checkpoint.get("characters")
    height = int(checkpoint.get("target_height", 0))
    if not isinstance(characters, list) or len(characters) < 3 or characters[BLANK_INDEX] != "<BLANK>" or height != 48:
        raise ValueError("mixed checkpoint vocabulary or 48-pixel input geometry is missing")
    model = PersianCRNN(class_count=len(characters))
    model.load_state_dict(checkpoint["state_dict"], strict=True)
    model.eval()

    args.output.parent.mkdir(parents=True, exist_ok=True)
    sample = torch.ones((1, 1, height, 256), dtype=torch.float32)
    torch.onnx.export(
        model,
        sample,
        str(args.output),
        input_names=["images"],
        output_names=["logits"],
        dynamic_axes={
            "images": {0: "batch", 3: "width"},
            "logits": {0: "batch", 1: "time"},
        },
        opset_version=17,
        do_constant_folding=True,
        dynamo=False,
    )
    onnx.checker.check_model(str(args.output))

    session = ort.InferenceSession(str(args.output), providers=["CPUExecutionProvider"])
    for width in (128, 256):
        sample_array = np.ones((1, 1, height, width), dtype=np.float32)
        logits = session.run(["logits"], {"images": sample_array})[0]
        if logits.shape != (1, width // 4, len(characters)) or not np.isfinite(logits).all():
            raise ValueError(f"ONNX smoke test failed for dynamic input width {width}: shape={logits.shape}")
    print(f"ONNX export validated: {args.output} ({args.output.stat().st_size:,} bytes), classes={len(characters)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
