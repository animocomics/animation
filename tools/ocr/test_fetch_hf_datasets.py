#!/usr/bin/env python3
import unittest

from fetch_hf_datasets import choose_column, safe_component, value_as_text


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


if __name__ == "__main__":
    unittest.main()
