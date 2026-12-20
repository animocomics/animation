from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from typing import Any

from PIL import Image

from train_crnn import DASTKHAT_LICENSE, DASTKHAT_REPO, load_dastkhat_records
from training_utils import split_by_writer


class DastKhatManifestTests(unittest.TestCase):
    def make_data(self, *, max_samples: int = 0, legacy_writer_field: bool = False, license_name: str = DASTKHAT_LICENSE) -> Path:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        data_dir = Path(temporary.name)
        split_root = data_dir / "datasets" / "dastkhat" / "train"
        image_dir = split_root / "images"
        image_dir.mkdir(parents=True)
        rows: list[dict[str, Any]] = []
        for index, participant in enumerate(("p-1", "p-1", "p-2", "p-2")):
            image_path = image_dir / f"{index}.png"
            Image.new("L", (32 + index, 12), color=255).save(image_path)
            row: dict[str, Any] = {
                "dataset": DASTKHAT_REPO,
                "split": "train",
                "sample_id": str(index),
                "writer_id": participant,
                "image": image_path.relative_to(data_dir).as_posix(),
                "width": 32 + index,
                "height": 12,
                "text": f"متن {index}",
            }
            if not legacy_writer_field:
                row["participant_id"] = participant
            rows.append(row)
        (split_root / "manifest.jsonl").write_text(
            "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows),
            encoding="utf-8",
        )
        summary = {
            "max_samples_per_split": max_samples,
            "datasets": [{
                "repo_id": DASTKHAT_REPO,
                "license": license_name,
                "source_revision": "fixture-revision",
                "splits": [{
                    "split": "train",
                    "columns": ["image", "sample_id", "participant_id", "text"],
                    "rows_written": len(rows),
                    "manifest": "datasets/dastkhat/train/manifest.jsonl",
                }],
            }],
        }
        (data_dir / "summary.json").write_text(json.dumps(summary), encoding="utf-8")
        return data_dir

    def test_full_manifest_uses_upstream_participant_id_for_disjoint_split(self):
        rows, metadata = load_dastkhat_records(self.make_data())
        self.assertEqual(metadata["repo_id"], DASTKHAT_REPO)
        self.assertEqual(len(rows), 4)
        train, validation = split_by_writer(rows, seed=11)
        train_ids = {row["participant_id"] for row in train}
        validation_ids = {row["participant_id"] for row in validation}
        self.assertTrue(train_ids.isdisjoint(validation_ids))

    def test_legacy_writer_id_is_used_only_when_source_schema_proves_its_origin(self):
        rows, _ = load_dastkhat_records(self.make_data(legacy_writer_field=True))
        self.assertEqual({row["participant_id"] for row in rows}, {"p-1", "p-2"})
        train, validation = split_by_writer(rows, seed=11)
        self.assertTrue(
            {row["participant_id"] for row in train}.isdisjoint(
                {row["participant_id"] for row in validation}
            )
        )

    def test_capped_preflight_data_is_rejected_for_training(self):
        with self.assertRaisesRegex(ValueError, "complete upstream split"):
            load_dastkhat_records(self.make_data(max_samples=64))

    def test_missing_declared_license_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "expected declared CC-BY-4.0"):
            load_dastkhat_records(self.make_data(license_name="unspecified"))

    def test_missing_manifest_dimensions_are_rejected(self):
        data_dir = self.make_data()
        manifest_path = data_dir / "datasets" / "dastkhat" / "train" / "manifest.jsonl"
        rows = [json.loads(line) for line in manifest_path.read_text(encoding="utf-8").splitlines()]
        rows[0].pop("width")
        manifest_path.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "image dimensions are missing"):
            load_dastkhat_records(data_dir)


if __name__ == "__main__":
    unittest.main()
