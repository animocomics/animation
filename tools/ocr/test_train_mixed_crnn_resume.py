#!/usr/bin/env python3
import json
import signal
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import torch
from PIL import Image

import train_mixed_crnn
from mixed_training_data import BENCHMARK_REPO, DASTKHAT_REPO
from verify_resume_artifact import verify_resume_artifact


class MixedTrainerResumeIntegrationTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        root = Path(temporary.name)
        self.data_dir = root / "data"
        self.data_dir.mkdir()
        self.rows = []
        specs = [
            (DASTKHAT_REPO, "train", "باب"),
            (BENCHMARK_REPO, "handwriting", "تاب"),
            (BENCHMARK_REPO, "printed", "جابر"),
            (BENCHMARK_REPO, "printed", "نور"),
        ]
        for index, (dataset, split, text) in enumerate(specs):
            image_path = self.data_dir / f"line-{index}.png"
            Image.new("L", (48, 48), color=220 - index * 20).save(image_path)
            self.rows.append({
                "dataset": dataset,
                "split": split,
                "row_index": index,
                "sample_id": f"sample-{index}",
                "image": image_path.name,
                "sha256": f"{index:064x}",
                "width": 48,
                "height": 48,
                "text": text,
                "_image_path": str(image_path),
            })
        self.metadata = {
            "datasets": {
                DASTKHAT_REPO: {
                    "source_revision": "a" * 40,
                    "attribution": "test fixture",
                    "license": "cc-by-4.0",
                },
                BENCHMARK_REPO: {
                    "source_revision": "b" * 40,
                    "attribution": "test fixture",
                    "license": None,
                },
            },
            "source_split_rows": {
                f"{DASTKHAT_REPO}/train": 1,
                f"{BENCHMARK_REPO}/handwriting": 1,
                f"{BENCHMARK_REPO}/printed": 2,
            },
            "total_rows": len(self.rows),
        }
        self.output_root = root / "output"
        self.output_root.mkdir()

    def run_training(self, output_dir: Path, *, resume_from: Path | None = None, interrupt_after_first_batch=False):
        arguments = [
            "train_mixed_crnn.py",
            "--data-dir", str(self.data_dir),
            "--output-dir", str(output_dir),
            "--epochs", "1",
            "--batch-size", "2",
            "--seed", "42",
        ]
        if resume_from is not None:
            arguments.extend(("--resume-from", str(resume_from)))

        original_run_epoch = train_mixed_crnn.run_epoch

        def load_fixture(_data_dir):
            return [dict(row) for row in self.rows], self.metadata

        def interrupting_run_epoch(*args, **kwargs):
            checkpoint_callback = kwargs["checkpoint_callback"]

            def checkpoint_then_signal(batch, total, rows_seen, average_loss, loss_sum):
                checkpoint_callback(batch, total, rows_seen, average_loss, loss_sum)
                if batch == 1:
                    handler = signal.getsignal(signal.SIGTERM)
                    handler(signal.SIGTERM, None)

            kwargs["checkpoint_callback"] = checkpoint_then_signal
            return original_run_epoch(*args, **kwargs)

        previous_sigint = signal.getsignal(signal.SIGINT)
        previous_sigterm = signal.getsignal(signal.SIGTERM)
        try:
            with patch("sys.argv", arguments), patch.object(
                train_mixed_crnn, "load_mixed_records", side_effect=load_fixture
            ), patch.object(
                train_mixed_crnn,
                "run_epoch",
                side_effect=interrupting_run_epoch if interrupt_after_first_batch else original_run_epoch,
            ):
                return train_mixed_crnn.main()
        finally:
            signal.signal(signal.SIGINT, previous_sigint)
            signal.signal(signal.SIGTERM, previous_sigterm)

    def test_sigterm_checkpoint_resumes_to_same_model_as_uninterrupted_training(self):
        interrupted_dir = self.output_root / "interrupted"
        interrupted_dir.mkdir()
        interrupted_status = self.run_training(interrupted_dir, interrupt_after_first_batch=True)
        self.assertEqual(interrupted_status, 130)

        resume_path = interrupted_dir / "training-resume.pt"
        partial = torch.load(resume_path, map_location="cpu", weights_only=True)
        self.assertEqual(partial["format_version"], 2)
        self.assertEqual(partial["completed_epochs"], 0)
        self.assertEqual(partial["current_epoch"], 1)
        self.assertEqual(partial["completed_batches"], 1)
        self.assertEqual(partial["epoch_rows_seen"], 2)
        self.assertNotIn("text", partial)
        interrupted_log = (interrupted_dir / "training-step-events.jsonl").read_text(encoding="utf-8")
        self.assertNotIn('"text"', interrupted_log)
        self.assertIn('"event":"optimizer_step_checkpointed"', interrupted_log)
        self.assertIn('"event":"training_stopped"', interrupted_log)
        self.assertEqual(verify_resume_artifact(interrupted_dir)["completed_batches"], 1)

        resumed_dir = self.output_root / "resumed"
        resumed_dir.mkdir()
        self.assertEqual(self.run_training(resumed_dir, resume_from=resume_path), 0)

        uninterrupted_dir = self.output_root / "uninterrupted"
        uninterrupted_dir.mkdir()
        self.assertEqual(self.run_training(uninterrupted_dir), 0)

        resumed = torch.load(resumed_dir / "persian_mixed_crnn.pt", map_location="cpu", weights_only=True)
        uninterrupted = torch.load(
            uninterrupted_dir / "persian_mixed_crnn.pt", map_location="cpu", weights_only=True
        )
        for name, expected in uninterrupted["state_dict"].items():
            torch.testing.assert_close(resumed["state_dict"][name], expected, rtol=0, atol=0)

        resumed_metrics = json.loads((resumed_dir / "training-metrics.json").read_text())
        uninterrupted_metrics = json.loads((uninterrupted_dir / "training-metrics.json").read_text())
        self.assertEqual(resumed_metrics["history"], uninterrupted_metrics["history"])
        self.assertEqual(resumed_metrics["training"]["resumed_from_batch"], 1)
        verified = verify_resume_artifact(resumed_dir)
        self.assertFalse(verified["legacy"])
        self.assertEqual(verified["completed_epochs"], 1)
        self.assertIsNone(verified["current_epoch"])


if __name__ == "__main__":
    unittest.main()
