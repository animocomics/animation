#!/usr/bin/env python3
import json
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


class JsonBackedTorch:
    @staticmethod
    def load(path, *, map_location, weights_only):
        if map_location != "cpu" or weights_only is not True:
            raise AssertionError("resume artifacts must be loaded with weights_only on CPU")
        return json.loads(Path(path).read_text(encoding="utf-8"))


from verify_resume_artifact import verify_resume_artifact


def verify_json_resume_artifact(directory, *, allow_legacy=False):
    with patch.dict(sys.modules, {"torch": JsonBackedTorch}):
        return verify_resume_artifact(directory, allow_legacy=allow_legacy)


class VerifyResumeArtifactTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.directory = Path(self.temporary.name)
        self.fingerprint = "a" * 64
        self.checkpoint = {
            "format_version": 2,
            "contract": {
                "architecture": "test-model",
                "target_height": 48,
                "epochs": 1,
                "batch_size": 2,
                "seed": 42,
                "training_rows": 4,
                "characters": ["<BLANK>", "a"],
                "source_revisions": {"source": "revision"},
                "source_split_rows": {"source/train": 4},
                "dataset_fingerprint": self.fingerprint,
            },
            "completed_epochs": 0,
            "current_epoch": 1,
            "completed_batches": 1,
            "epoch_rows_seen": 2,
            "epoch_loss_sum": 1.25,
            "epoch_elapsed_seconds": 2.5,
            "model_state": {},
            "optimizer_state": {},
            "history": [],
            "rng_state": {},
            "training_seconds": 2.5,
        }
        self.progress = {
            "status": "in_epoch",
            "checkpoint_format_version": 2,
            "completed_epochs": 0,
            "target_epochs": 1,
            "current_epoch": 1,
            "completed_batches": 1,
            "current_epoch_batch_total": 2,
            "epoch_rows_seen": 2,
            "training_rows": 4,
            "batch_size": 2,
            "seed": 42,
            "epoch_loss_sum": 1.25,
            "epoch_elapsed_seconds": 2.5,
            "elapsed_training_seconds": 2.5,
            "dataset_fingerprint": self.fingerprint,
            "source_revisions": {"source": "revision"},
            "source_split_rows": {"source/train": 4},
            "history": [],
        }
        self.event = {
            "recorded_at_utc": "2026-11-05T12:00:00+00:00",
            "event": "optimizer_step_checkpointed",
            "completed_epochs": 0,
            "current_epoch": 1,
            "completed_batches": 1,
            "rows_seen": 2,
            "training_rows": 4,
            "dataset_fingerprint": self.fingerprint,
            "epoch": 1,
            "target_epochs": 1,
            "batch": 1,
            "batch_total": 2,
            "average_in_sample_loss": 0.625,
            "epoch_loss_sum": 1.25,
            "elapsed_epoch_seconds": 2.5,
            "elapsed_training_seconds": 2.5,
        }
        self.write_new_artifact()

    def write_new_artifact(self):
        checkpoint_path = self.directory / "training-resume.pt"
        progress_path = self.directory / "training-progress.json"
        event_log_path = self.directory / "training-step-events.jsonl"
        checkpoint_path.write_text(json.dumps(self.checkpoint), encoding="utf-8")
        progress_path.write_text(json.dumps(self.progress), encoding="utf-8")
        event_log_path.write_text(json.dumps(self.event, separators=(",", ":")) + "\n", encoding="utf-8")
        stat = checkpoint_path.stat()
        manifest = {
            "format_version": 1,
            "completed_epochs": self.progress["completed_epochs"],
            "current_epoch": self.progress["current_epoch"],
            "completed_batches": self.progress["completed_batches"],
            "epoch_rows_seen": self.progress["epoch_rows_seen"],
            "training_rows": self.progress["training_rows"],
            "dataset_fingerprint": self.fingerprint,
            "checkpoint": {
                "inode": str(stat.st_ino),
                "size_bytes": stat.st_size,
                "mtime_ns": str(stat.st_mtime_ns),
            },
            "progress_size_bytes": progress_path.stat().st_size,
            "step_event_count": 1,
            "step_event_log_bytes": event_log_path.stat().st_size,
        }
        (self.directory / "training-checkpoint-ready.json").write_text(json.dumps(manifest), encoding="utf-8")

    def test_verifies_consistent_aggregate_only_checkpoint_and_event_history(self):
        result = verify_json_resume_artifact(self.directory)
        self.assertFalse(result["legacy"])
        self.assertEqual(result["completed_batches"], 1)
        self.assertEqual(result["step_event_count"], 1)

    def test_rejects_progress_containing_sample_text(self):
        self.progress["text"] = "private transcription"
        self.write_new_artifact()
        with self.assertRaisesRegex(ValueError, "prohibited sample field"):
            verify_json_resume_artifact(self.directory)

    def test_accepts_legacy_checkpoint_only_when_explicitly_allowed(self):
        (self.directory / "training-checkpoint-ready.json").unlink()
        (self.directory / "training-step-events.jsonl").unlink()
        self.assertTrue(verify_json_resume_artifact(self.directory, allow_legacy=True)["legacy"])
        with self.assertRaisesRegex(ValueError, "missing its checkpoint-ready manifest"):
            verify_json_resume_artifact(self.directory)


if __name__ == "__main__":
    unittest.main()
