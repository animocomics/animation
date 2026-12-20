#!/usr/bin/env python3
import json
import tempfile
import unittest
from pathlib import Path
from typing import Any

from PIL import Image

from mixed_training_data import BENCHMARK_REPO, DASTKHAT_REPO, load_mixed_records


class MixedTrainingDataTests(unittest.TestCase):
    def make_data(
        self,
        *,
        max_samples: int = 0,
        dastkhat_license: str = "cc-by-4.0",
        benchmark_license: str = "unspecified",
        empty_label: bool = False,
    ) -> Path:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        data_dir = Path(temporary.name)
        dataset_specs = [
            (DASTKHAT_REPO, "dastkhat", dastkhat_license, ["train"]),
            (BENCHMARK_REPO, "printed", benchmark_license, ["handwriting", "printed"]),
        ]
        reports: list[dict[str, Any]] = []
        row_counter = 0
        for repo_id, key, dataset_license, splits in dataset_specs:
            split_reports = []
            for split in splits:
                split_root = data_dir / "datasets" / key / split
                image_dir = split_root / "images"
                image_dir.mkdir(parents=True)
                manifest_path = split_root / "manifest.jsonl"
                rows = []
                for index in range(2):
                    image_path = image_dir / f"{index}.png"
                    Image.new("L", (128 + index * 4, 48), color=255).save(image_path)
                    rows.append({
                        "dataset": repo_id,
                        "split": split,
                        "row_index": index,
                        "image": image_path.relative_to(data_dir).as_posix(),
                        "width": 128 + index * 4,
                        "height": 48,
                        "text": "   " if empty_label and row_counter == 0 else f"متن {row_counter}",
                    })
                    row_counter += 1
                manifest_path.write_text(
                    "".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows),
                    encoding="utf-8",
                )
                split_reports.append({
                    "split": split,
                    "status": "complete",
                    "rows_written": len(rows),
                    "image_column": "image",
                    "text_column": "text" if repo_id == DASTKHAT_REPO else "label",
                    "manifest": manifest_path.relative_to(data_dir).as_posix(),
                })
            reports.append({
                "repo_id": repo_id,
                "license": dataset_license,
                "status": "complete",
                "source_revision": ("a" if key == "dastkhat" else "b") * 40,
                "splits": split_reports,
            })
        (data_dir / "summary.json").write_text(json.dumps({
            "status": "complete",
            "selection": "both",
            "max_samples_per_split": max_samples,
            "image_target_height": 48,
            "datasets": reports,
        }, ensure_ascii=False), encoding="utf-8")
        return data_dir

    def test_loads_every_source_group_and_preserves_counts(self):
        rows, metadata = load_mixed_records(self.make_data())
        self.assertEqual(len(rows), 6)
        self.assertEqual(metadata["total_rows"], 6)
        self.assertEqual(metadata["source_split_rows"], {
            f"{DASTKHAT_REPO}/train": 2,
            f"{BENCHMARK_REPO}/handwriting": 2,
            f"{BENCHMARK_REPO}/printed": 2,
        })
        self.assertTrue(all(row["text"] for row in rows))
        self.assertTrue(all(Path(row["_image_path"]).is_file() for row in rows))
        for row in rows:
            with Image.open(row["_image_path"]) as image:
                self.assertEqual(image.height, 48)

    def test_rejects_preflight_samples(self):
        with self.assertRaisesRegex(ValueError, "every row"):
            load_mixed_records(self.make_data(max_samples=64))

    def test_rejects_a_non_cc_by_dastkhat_card(self):
        with self.assertRaisesRegex(ValueError, "DastKhat license guard"):
            load_mixed_records(self.make_data(dastkhat_license="unspecified"))

    def test_rejects_missing_immutable_source_revision(self):
        data_dir = self.make_data()
        summary_path = data_dir / "summary.json"
        summary = json.loads(summary_path.read_text(encoding="utf-8"))
        summary["datasets"][1]["source_revision"] = None
        summary_path.write_text(json.dumps(summary), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "immutable source revision is missing"):
            load_mixed_records(data_dir)

    def test_rejects_empty_transcriptions_instead_of_silently_dropping_rows(self):
        with self.assertRaisesRegex(ValueError, "empty transcription"):
            load_mixed_records(self.make_data(empty_label=True))

    def test_requires_both_benchmark_source_groups(self):
        data_dir = self.make_data()
        summary_path = data_dir / "summary.json"
        summary = json.loads(summary_path.read_text(encoding="utf-8"))
        summary["datasets"][1]["splits"].pop()
        summary_path.write_text(json.dumps(summary), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "exactly these full source groups"):
            load_mixed_records(data_dir)


if __name__ == "__main__":
    unittest.main()
