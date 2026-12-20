# DastKhat Persian OCR baseline

- Dataset: `MrFarahmand/DastKhat`; declared license: `cc-by-4.0`.
- Samples: 2,786; writer-disjoint split: 2,212 train / 574 validation.
- Writers: 116 train / 29 validation; no `participant_id` overlap.
- Best epoch: 19 of 20 completed; held-out CER: **39.44%**; WER: **88.45%**.
- Architecture: grayscale CNN + bidirectional LSTM + CTC; trained on CPU unless the runner provides CUDA.
- This is an initial baseline trained from scratch on DastKhat only. The printed benchmark is not included because its license is unspecified.
- Before product use, evaluate the model on independently licensed material and review its predictions; this training split is not an official benchmark.

## Attribution

DastKhat by AmirReza Farahmand, https://github.com/AmirRezaFarahmand/DastKhat; Hugging Face dataset card declares CC BY 4.0.

## External benchmark evaluation

Benchmark metrics are unavailable for this run; the DastKhat model and held-out-writer metrics are still saved. See the GitHub Actions log for details.
