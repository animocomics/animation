#!/usr/bin/env python3
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from unittest.mock import patch

from PIL import Image

from fetch_hf_datasets import (
    _load_metadata_streams,
    _model_input_dimensions,
    _safe_error_detail,
    choose_column,
    fetch_dataset,
    safe_component,
    save_image,
    value_as_text,
    write_fetch_summary,
)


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

    def test_explicit_metadata_fallback_resolves_paths_and_keeps_all_rows(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            metadata_path = Path(temporary_directory) / "metadata.csv"
            metadata_path.write_text(
                "sample_id,participant_id,image_path,text,split\n"
                "one,writer-a,images/one.png,first line,train\n"
                "two,writer-b,images/two.png,second line,train\n",
                encoding="utf-8",
            )
            repo_files = [
                "data/metadata.csv",
                "data/images/one.png",
                "data/images/two.png",
            ]
            with patch("huggingface_hub.HfApi") as api_class, patch(
                "huggingface_hub.hf_hub_download", return_value=str(metadata_path)
            ) as download:
                api_class.return_value.list_repo_files.return_value = repo_files
                streams = _load_metadata_streams("example/dataset", "test-token", "a" * 40)

            self.assertEqual(set(streams), {"train"})
            self.assertEqual(streams["train"].column_names, ["sample_id", "participant_id", "image_path", "text", "split"])
            rows = list(streams["train"])
            self.assertEqual(len(rows), 2)
            self.assertEqual(rows[0]["image_path"], "data/images/one.png")
            self.assertEqual(rows[1]["image_path"], "data/images/two.png")
            self.assertEqual(rows[0]["participant_id"], "writer-a")
            api_class.return_value.list_repo_files.assert_called_once_with(
                repo_id="example/dataset",
                repo_type="dataset",
                revision="a" * 40,
                token="test-token",
            )
            self.assertEqual(download.call_count, 1)

    def test_explicit_metadata_fallback_refuses_ambiguous_image_basenames(self):
        with tempfile.TemporaryDirectory() as temporary_directory:
            metadata_path = Path(temporary_directory) / "metadata.csv"
            metadata_path.write_text(
                "image_path,text\nline.png,sample text\n",
                encoding="utf-8",
            )
            repo_files = ["metadata.csv", "train/line.png", "other/line.png"]
            with patch("huggingface_hub.HfApi") as api_class, patch(
                "huggingface_hub.hf_hub_download", return_value=str(metadata_path)
            ):
                api_class.return_value.list_repo_files.return_value = repo_files
                with self.assertRaisesRegex(ValueError, "basename is ambiguous"):
                    _load_metadata_streams("example/dataset", None, "a" * 40)

    def test_fetch_dataset_falls_back_only_for_folder_metadata_schema_errors(self):
        class Stream:
            column_names = ["image_path", "text", "participant_id"]

            def __iter__(self):
                return iter([{"image_path": "data/images/one.png", "text": "sample line", "participant_id": "writer-a"}])

        with tempfile.TemporaryDirectory() as temporary_directory:
            output_directory = Path(temporary_directory)
            revision = "a" * 40
            with patch("fetch_hf_datasets._read_license", return_value=("CC-BY-4.0", revision)), patch(
                "datasets.load_dataset", side_effect=ValueError("file_name must be present in metadata files")
            ) as load_dataset, patch(
                "fetch_hf_datasets._load_metadata_streams", return_value={"train": Stream()}
            ), patch("fetch_hf_datasets.save_image", return_value=(100, 50, 123, "b" * 64)):
                report, written_bytes = fetch_dataset(
                    key="dastkhat",
                    repo_id="MrFarahmand/DastKhat",
                    output_dir=output_directory,
                    token=None,
                    max_samples_per_split=0,
                    max_total_bytes=0,
                    already_written_bytes=0,
                    image_target_height=48,
                )

            load_dataset.assert_called_once_with(
                "MrFarahmand/DastKhat",
                streaming=True,
                token=None,
                revision=revision,
            )
            self.assertEqual(report["loader"], "explicit_metadata_fallback")
            self.assertEqual(report["status"], "complete")
            self.assertEqual(report["splits"][0]["rows_written"], 1)
            self.assertEqual(written_bytes, 123)

    def test_fetch_progress_is_visible_without_logging_transcription_rows(self):
        class Stream:
            column_names = ["image", "text"]

            def __iter__(self):
                return iter([
                    {"image": None, "text": "private transcription one"},
                    {"image": None, "text": "private transcription two"},
                ])

        with tempfile.TemporaryDirectory() as temporary_directory:
            output = StringIO()
            with patch("fetch_hf_datasets.PROGRESS_EVERY_ROWS", 2), patch(
                "fetch_hf_datasets._read_license", return_value=("cc-by-4.0", "a" * 40)
            ), patch("datasets.load_dataset", return_value={"train": Stream()}), patch(
                "fetch_hf_datasets.save_image", return_value=(640, 48, 100, "b" * 64)
            ), redirect_stdout(output):
                report, written = fetch_dataset(
                    key="dastkhat",
                    repo_id="MrFarahmand/DastKhat",
                    output_dir=Path(temporary_directory),
                    token=None,
                    max_samples_per_split=0,
                    max_total_bytes=0,
                    already_written_bytes=0,
                    image_target_height=48,
                )

        progress = output.getvalue()
        self.assertIn("state=rows_written rows=2", progress)
        self.assertIn("state=complete", progress)
        self.assertNotIn("private transcription", progress)
        self.assertEqual(report["splits"][0]["rows_written"], 2)
        self.assertEqual(written, 200)

    def test_fetch_error_details_redact_tokens_credentials_and_newlines(self):
        token = "hf_sensitive_test_token_value"
        with patch.dict("os.environ", {"HF_TOKEN": token}):
            detail = _safe_error_detail(
                f"failed with {token}; authorization: Bearer bearer-secret; "
                "https://alice:password@example.test/file?token=query-secret\nsecond line"
            )
        self.assertNotIn(token, detail)
        self.assertNotIn("bearer-secret", detail)
        self.assertNotIn("password@example", detail)
        self.assertNotIn("query-secret", detail)
        self.assertNotIn("\n", detail)
        self.assertIn("[redacted]", detail)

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
