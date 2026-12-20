#!/usr/bin/env python3
import json
import random
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np
import torch
from torch import nn

from training_checkpoint import (
    capture_rng_state,
    load_resume_checkpoint,
    restore_rng_state,
    save_resume_checkpoint,
)
from training_events import validate_training_event_log


class TrainingCheckpointTests(unittest.TestCase):
    def make_payload(self, contract):
        model = nn.Linear(2, 1)
        optimizer = torch.optim.AdamW(model.parameters(), lr=1e-3)
        model(torch.ones((1, 2))).sum().backward()
        optimizer.step()
        return {
            "contract": contract,
            "completed_epochs": 1,
            "current_epoch": 2,
            "completed_batches": 0,
            "epoch_rows_seen": 0,
            "epoch_loss_sum": 0.0,
            "epoch_elapsed_seconds": 0.0,
            "model_state": model.state_dict(),
            "optimizer_state": optimizer.state_dict(),
            "history": [{"epoch": 1, "training_loss": 0.75}],
            "rng_state": capture_rng_state(),
            "training_seconds": 12.5,
        }

    def test_checkpoint_round_trips_with_weights_only_loading(self):
        contract = {"architecture": "test-model", "epochs": 3, "seed": 42, "training_rows": 5, "batch_size": 2}
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "training-resume.pt"
            save_resume_checkpoint(path, self.make_payload(contract))

            checkpoint = load_resume_checkpoint(path, contract)

        self.assertEqual(checkpoint["completed_epochs"], 1)
        self.assertEqual(checkpoint["history"][0]["training_loss"], 0.75)
        self.assertEqual(checkpoint["contract"], contract)
        self.assertEqual(set(checkpoint["model_state"]), {"weight", "bias"})
        self.assertTrue(checkpoint["optimizer_state"]["state"])

    def test_epoch_boundary_checkpoint_resumes_with_zero_batch_counters(self):
        contract = {"architecture": "test-model", "epochs": 3, "seed": 42, "training_rows": 5, "batch_size": 2}
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "training-resume.pt"
            payload = self.make_payload(contract)
            save_resume_checkpoint(path, payload)

            checkpoint = load_resume_checkpoint(path, contract)

        self.assertEqual(checkpoint["current_epoch"], 2)
        self.assertEqual(checkpoint["completed_batches"], 0)
        self.assertEqual(checkpoint["epoch_rows_seen"], 0)
        self.assertEqual(checkpoint["epoch_loss_sum"], 0.0)

    def test_legacy_epoch_checkpoint_migrates_to_batch_resume_schema(self):
        contract = {"architecture": "test-model", "epochs": 3, "seed": 42, "training_rows": 5, "batch_size": 2}
        payload = self.make_payload(contract)
        for key in ("current_epoch", "completed_batches", "epoch_rows_seen", "epoch_loss_sum", "epoch_elapsed_seconds"):
            payload.pop(key)
        payload["format_version"] = 1
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "training-resume.pt"
            torch.save(payload, path)

            checkpoint = load_resume_checkpoint(path, contract)

        self.assertEqual(checkpoint["format_version"], 2)
        self.assertEqual(checkpoint["current_epoch"], 2)
        self.assertEqual(checkpoint["completed_batches"], 0)

    def test_checkpoint_rejects_changed_training_contract(self):
        contract = {"architecture": "test-model", "epochs": 3, "seed": 42, "training_rows": 5, "batch_size": 2}
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "training-resume.pt"
            save_resume_checkpoint(path, self.make_payload(contract))
            with self.assertRaisesRegex(ValueError, "seed"):
                load_resume_checkpoint(path, {**contract, "seed": 43})

    def test_atomic_save_keeps_previous_checkpoint_if_a_write_fails(self):
        contract = {"architecture": "test-model", "epochs": 3, "seed": 42, "training_rows": 5, "batch_size": 2}
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "training-resume.pt"
            save_resume_checkpoint(path, self.make_payload(contract))
            previous = path.read_bytes()

            with patch("training_checkpoint.torch.save", side_effect=OSError("simulated disk error")):
                with self.assertRaisesRegex(OSError, "simulated disk error"):
                    save_resume_checkpoint(path, self.make_payload(contract))

            self.assertEqual(path.read_bytes(), previous)
            self.assertEqual(sorted(child.name for child in path.parent.iterdir()), [path.name])

    def test_initial_epoch_zero_checkpoint_is_resumable(self):
        contract = {"architecture": "test-model", "epochs": 3, "seed": 42, "training_rows": 5, "batch_size": 2}
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "training-resume.pt"
            payload = self.make_payload(contract)
            payload["completed_epochs"] = 0
            payload["current_epoch"] = 1
            payload["history"] = []
            payload["training_seconds"] = 0.0
            save_resume_checkpoint(path, payload)

            checkpoint = load_resume_checkpoint(path, contract)

        self.assertEqual(checkpoint["completed_epochs"], 0)
        self.assertEqual(checkpoint["history"], [])

    def test_training_event_log_records_aggregate_state_and_rejects_sample_fields(self):
        record = {
            "recorded_at_utc": "2026-11-05T12:00:00+00:00",
            "event": "optimizer_step_checkpointed",
            "completed_epochs": 0,
            "current_epoch": 1,
            "completed_batches": 1,
            "rows_seen": 2,
            "training_rows": 5,
            "dataset_fingerprint": "a" * 64,
            "epoch": 1,
            "target_epochs": 2,
            "batch": 1,
            "batch_total": 3,
            "average_in_sample_loss": 0.75,
            "epoch_loss_sum": 1.5,
            "elapsed_epoch_seconds": 3.0,
            "elapsed_training_seconds": 3.0,
        }
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / "training-step-events.jsonl"
            path.write_text(json.dumps(record) + "\n", encoding="utf-8")
            count, byte_count, last = validate_training_event_log(path)
            self.assertEqual(count, 1)
            self.assertEqual(byte_count, path.stat().st_size)
            self.assertEqual(last, record)

            path.write_text(json.dumps({**record, "text": "private"}) + "\n", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "prohibited fields"):
                validate_training_event_log(path)

    def test_rng_state_restores_python_numpy_and_torch_sequences(self):
        previous = capture_rng_state()
        try:
            random.seed(1234)
            np.random.seed(5678)
            torch.manual_seed(9012)
            saved = capture_rng_state()
            expected = (random.random(), np.random.random(), torch.rand(3))

            restore_rng_state(saved)
            actual = (random.random(), np.random.random(), torch.rand(3))

            self.assertEqual(actual[0], expected[0])
            self.assertEqual(actual[1], expected[1])
            torch.testing.assert_close(actual[2], expected[2], rtol=0, atol=0)
        finally:
            restore_rng_state(previous)


if __name__ == "__main__":
    unittest.main()
