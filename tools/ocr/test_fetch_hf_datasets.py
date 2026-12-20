#!/usr/bin/env python3
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from PIL import Image

from fetch_hf_datasets import _model_input_dimensions, choose_column, safe_component, save_image, value_as_text, write_fetch_summary


class FetchHelpersTest(unittest.TestCase):
    def test_column_selection_is_case_insensitive_and_obeys_preference(self):
        self.assertEqual(choose_column(["Text", "image"], ("image", "img")), "image")
        self.assertEqual(choose_column(["Transcript", "Label"], ("text", "label", "transcript")), "Label")
        self.assertIsNone(choose_column(["filename"], ("image", "img")))

    def test_safe_component_never_creates_paths(self):
        self.assertEqual(safe_component("printed/test"), "printed-test")
        self.assertEqual(safe_component("../"), "unknown")

    def test_text_conversion_preserves_persian_and_multiline_labels(self):
        self.assertEqual(value_as_text("می‌روم"), "می‌روم")
        self.assertEqual(value_as_text(["خط اول", "خط دوم"]), "خط اول\nخط دوم")
        self.assertEqual(value_as_text({"transcription": "متن"}), "متن")

    def test_null_label_is_not_silently_replaced(self):
        with self.assertRaisesRegex(ValueError, "null"):
            value_as_text(None)

    def test_model_input_dimensions_match_stride_four_rounding(self):
        self.assertEqual(_model_input_dimensions(1000, 500, 48), (96, 48))
        self.assertEqual(_model_input_dimensions(10, 1000, 48), (4, 48))

    def test_compact_image_preserves_source_geometry_in_the_manifest(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            destination = Path(temporary_directory) / "line.png"
            source = Image.new("RGB", (1000, 500), color=(220, 180, 140))
            with patch("fetch_hf_datasets._image_from_value", return_value=source):
                width, height, size, digest = save_image(
                    None,
                    destination,
                    "example/dataset",
                    None,
                    target_height=48,
                )
            self.assertEqual((width, height), (1000, 500))
            self.assertEqual(size, destination.stat().st_size)
            self.assertEqual(len(digest), 64)
            with Image.open(destination) as prepared:
                self.assertEqual(prepared.size, (96, 48))
                self.assertEqual(prepared.mode, "L")

    def test_failed_fetch_summary_records_status_without_sample_content(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            output_directory = Path(temporary_directory)
            reports = [{
                "repo_id": "Reza2kn/persian-ocr-double-benchmark",
                "attribution": "benchmark source",
                "license": None,
                "status": "failed",
                "splits": [{
                    "split": "handwriting",
                    "status": "failed",
                    "rows_written": 250,
                    "images_bytes": 12345,
                    "image_column": "image",
                    "text_column": "label",
                }],
            }]
            write_fetch_summary(
                output_directory,
                selection="printed",
                max_samples_per_split=0,
                image_target_height=48,
                dataset_reports=reports,
                status="failed",
                failure_type="RuntimeError",
            )
            summary = json.loads((output_directory / "summary.json").read_text(encoding="utf-8"))
            markdown = (output_directory / "summary.md").read_text(encoding="utf-8")
            self.assertEqual(summary["status"], "failed")
            self.assertEqual(summary["failure_type"], "RuntimeError")
            self.assertEqual(summary["datasets"][0]["splits"][0]["rows_written"], 250)
            self.assertIn("Failure type: `RuntimeError`", markdown)
            self.assertNotIn("text sample", markdown)


if __name__ == "__main__":
    unittest.main()
