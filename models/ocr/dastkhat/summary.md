# DastKhat Persian OCR baseline

- Dataset: `MrFarahmand/DastKhat`; declared license: `cc-by-4.0`.
- Samples: 2,786; writer-disjoint split: 2,212 train / 574 validation.
- Writers: 116 train / 29 validation; no `participant_id` overlap.
- Best epoch: 19 of 20 completed; held-out CER: **39.44%**; WER: **88.45%**.
- Architecture: grayscale CNN + bidirectional LSTM + CTC; trained on CPU unless the runner provides CUDA.
- This baseline was trained only on DastKhat. The printed benchmark is never used for training; it is evaluated separately and only aggregate metrics are retained.
- Before product use, evaluate the model on independently licensed material and review its predictions; this training split is not an official benchmark.

## Attribution

DastKhat by AmirReza Farahmand, https://github.com/AmirRezaFarahmand/DastKhat; Hugging Face dataset card declares CC BY 4.0.

## External benchmark evaluation (evaluation only)

- Dataset card license: `unspecified`. Images were fetched to temporary runner storage only; no benchmark images or labels were uploaded or committed.
- The upstream `handwriting` and `printed` labels are source groups, not documented train/validation/test roles. This dataset was not used for model fitting, vocabulary fitting, or checkpoint selection.
- `handwriting`: 6,669 rows; CER **94.79%**; WER **99.99%**.
- `printed`: 6,669 rows; CER **76.17%**; WER **126.31%**.

These descriptive external metrics are not a production accuracy claim.

