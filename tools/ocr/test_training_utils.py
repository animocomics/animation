import unittest

import torch
from torch import nn

from train_crnn import run_epoch
from training_utils import character_error_rate, edit_distance, rtl_visual_order, split_by_writer, word_error_rate, writer_count


class TrainingUtilityTests(unittest.TestCase):
    def test_writer_split_is_deterministic_and_disjoint(self):
        rows = [
            {"participant_id": writer, "sample_id": f"{writer}-{sample}"}
            for writer in ["writer-a", "writer-b", "writer-c", "writer-d", "writer-e"]
            for sample in range(3)
        ]
        train, validation = split_by_writer(rows, seed=7)
        train_again, validation_again = split_by_writer(rows, seed=7)
        train_writers = {row["participant_id"] for row in train}
        validation_writers = {row["participant_id"] for row in validation}
        self.assertTrue(train)
        self.assertTrue(validation)
        self.assertTrue(train_writers.isdisjoint(validation_writers))
        self.assertEqual(len(train) + len(validation), len(rows))
        self.assertEqual([row["sample_id"] for row in train], [row["sample_id"] for row in train_again])
        self.assertEqual([row["sample_id"] for row in validation], [row["sample_id"] for row in validation_again])
        self.assertEqual(writer_count(rows), 5)

    def test_writer_split_refuses_missing_or_single_participant_ids(self):
        with self.assertRaisesRegex(ValueError, "missing required writer.*participant_id"):
            split_by_writer([{"participant_id": "writer-a"}, {"participant_id": ""}])
        with self.assertRaisesRegex(ValueError, "at least two"):
            split_by_writer([{"participant_id": "writer-a"}, {"participant_id": "writer-a"}])

    def test_dastkhat_split_does_not_silently_fall_back_to_a_generic_writer_id(self):
        rows = [
            {"participant_id": f"participant-{index}", "writer_id": "all-same"}
            for index in range(4)
        ]
        train, validation = split_by_writer(rows, seed=3)
        self.assertTrue({row["participant_id"] for row in train}.isdisjoint(
            {row["participant_id"] for row in validation}
        ))

    def test_rtl_visual_order_reverses_clusters_without_detaching_marks(self):
        self.assertEqual(rtl_visual_order("سلام"), "مالس")
        self.assertEqual(rtl_visual_order("بَت"), "تبَ")
        self.assertEqual(rtl_visual_order(rtl_visual_order("بَت")), "بَت")

    def test_error_rates_use_weighted_character_and_word_counts(self):
        self.assertEqual(edit_distance("kitten", "sitting"), 3)
        self.assertAlmostEqual(character_error_rate(["abc", "x"], ["abc", "y"]), 0.25)
        self.assertAlmostEqual(word_error_rate(["one two", "three"], ["one two", "four"]), 1 / 3)

    def test_training_epoch_reports_batch_progress_with_counts_only(self):
        class TinyDataset:
            widths = [8, 8]

            def __len__(self):
                return len(self.widths)

            def __getitem__(self, index):
                return torch.zeros((1, 48, 8)), 8, torch.tensor([1]), "private label"

        class TinyModel(nn.Module):
            def __init__(self):
                super().__init__()
                self.logits = nn.Parameter(torch.randn(1, 2, 3))

            def forward(self, images):
                return self.logits.expand(images.shape[0], images.shape[-1] // 4, 3)

        model = TinyModel()
        progress = []
        run_epoch(
            model,
            TinyDataset(),
            batch_size=1,
            height=48,
            device=torch.device("cpu"),
            loss_function=nn.CTCLoss(blank=0, zero_infinity=True),
            optimizer=torch.optim.SGD(model.parameters(), lr=0.01),
            seed=42,
            progress_callback=lambda batch, total, rows, loss: progress.append((batch, total, rows, loss)),
        )
        self.assertEqual([item[:3] for item in progress], [(1, 2, 1), (2, 2, 2)])
        self.assertTrue(all(torch.isfinite(torch.tensor(item[3])) for item in progress))


if __name__ == "__main__":
    unittest.main()
