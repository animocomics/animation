import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import torch
from PIL import Image
from torch import nn

from crnn_model import UNKNOWN_CHARACTER, load_line_pixels
from train_crnn import LineDataset, run_epoch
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

    def test_line_dataset_reuses_bounded_source_image_cache(self):
        with tempfile.TemporaryDirectory() as temporary:
            image_path = Path(temporary) / "line.png"
            Image.new("L", (8, 48), color=200).save(image_path)
            dataset = LineDataset(
                [{"_image_path": str(image_path), "width": 8, "height": 48, "text": "ا"}],
                {UNKNOWN_CHARACTER: 1, "ا": 2},
                height=48,
                augment=False,
                image_cache_bytes=1024,
            )

            with patch("train_crnn.load_line_pixels", wraps=load_line_pixels) as reader:
                first = dataset[0]
                second = dataset[0]

            self.assertEqual(reader.call_count, 1)
            self.assertEqual(first[1], 8)
            self.assertTrue(torch.equal(first[0], second[0]))
            self.assertEqual(dataset.image_cache_stats(), {
                "hits": 1,
                "misses": 1,
                "bytes": 48 * 8,
                "budget_bytes": 1024,
            })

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

    def test_optimizer_step_checkpoint_resumes_to_the_same_final_state(self):
        class TinyDataset:
            widths = [8, 12, 4, 8, 12]

            def __len__(self):
                return len(self.widths)

            def __getitem__(self, index):
                width = self.widths[index]
                image = torch.full((1, 48, width), 0.1 * (index + 1), dtype=torch.float32)
                return image, width, torch.tensor([1 + index % 2]), f"sample-{index}"

        class TinyModel(nn.Module):
            def __init__(self):
                super().__init__()
                self.projection = nn.Linear(1, 3)

            def forward(self, images):
                frames = images.mean(dim=(1, 2))[:, ::4]
                return self.projection(frames.unsqueeze(-1))

        def make_model():
            torch.manual_seed(2026)
            return TinyModel()

        dataset = TinyDataset()
        loss_function = nn.CTCLoss(blank=0, zero_infinity=True)
        full_model = make_model()
        full_optimizer = torch.optim.AdamW(full_model.parameters(), lr=0.01)
        full_loss, _, _ = run_epoch(
            full_model,
            dataset,
            batch_size=2,
            height=48,
            device=torch.device("cpu"),
            loss_function=loss_function,
            optimizer=full_optimizer,
            seed=19,
        )

        interrupted_model = make_model()
        interrupted_optimizer = torch.optim.AdamW(interrupted_model.parameters(), lr=0.01)
        saved = {}
        stop = False

        def save_batch(batch, _total, rows_seen, _average_loss, loss_sum):
            nonlocal stop
            if batch == 1:
                saved.update(batch=batch, rows_seen=rows_seen, loss_sum=loss_sum)
                stop = True

        run_epoch(
            interrupted_model,
            dataset,
            batch_size=2,
            height=48,
            device=torch.device("cpu"),
            loss_function=loss_function,
            optimizer=interrupted_optimizer,
            seed=19,
            checkpoint_callback=save_batch,
            checkpoint_every_batches=1,
            stop_requested=lambda: stop,
        )

        resumed_model = make_model()
        resumed_model.load_state_dict(interrupted_model.state_dict())
        resumed_optimizer = torch.optim.AdamW(resumed_model.parameters(), lr=0.01)
        resumed_optimizer.load_state_dict(interrupted_optimizer.state_dict())
        resumed_loss, _, _ = run_epoch(
            resumed_model,
            dataset,
            batch_size=2,
            height=48,
            device=torch.device("cpu"),
            loss_function=loss_function,
            optimizer=resumed_optimizer,
            seed=19,
            start_batch=saved["batch"],
            initial_seen=saved["rows_seen"],
            initial_total_loss=saved["loss_sum"],
        )

        self.assertEqual(saved["batch"], 1)
        self.assertEqual(saved["rows_seen"], 2)
        self.assertAlmostEqual(resumed_loss, full_loss, places=7)
        for name, expected in full_model.state_dict().items():
            torch.testing.assert_close(resumed_model.state_dict()[name], expected, rtol=0, atol=1e-7)
        for parameter_id, expected in full_optimizer.state_dict()["state"].items():
            actual = resumed_optimizer.state_dict()["state"][parameter_id]
            for key, expected_value in expected.items():
                if isinstance(expected_value, torch.Tensor):
                    torch.testing.assert_close(actual[key], expected_value, rtol=0, atol=1e-7)
                else:
                    self.assertEqual(actual[key], expected_value)


if __name__ == "__main__":
    unittest.main()
