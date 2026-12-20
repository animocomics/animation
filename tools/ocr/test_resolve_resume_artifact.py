#!/usr/bin/env python3
import io
import json
import unittest
from urllib.parse import parse_qs, urlparse

from resolve_resume_artifact import list_workflow_run_artifacts, select_resume_artifact


class JsonResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()


class ResolveResumeArtifactTests(unittest.TestCase):
    def artifact(self, artifact_id, name, created_at="2026-11-05T12:00:00Z", *, expired=False):
        return {"id": artifact_id, "name": name, "created_at": created_at, "expired": expired}

    def test_prefers_verified_final_checkpoint_over_periodic_snapshots(self):
        run_id = "12345"
        selected = select_resume_artifact([
            self.artifact(10, f"mixed-persian-ocr-resume-{run_id}-snapshot-0009-a1"),
            self.artifact(11, f"mixed-persian-ocr-resume-{run_id}"),
            self.artifact(12, f"mixed-persian-ocr-resume-{run_id}-verified"),
        ], run_id)
        self.assertEqual(selected["id"], 11)

    def test_falls_back_to_latest_snapshot_if_final_checkpoint_was_not_verified(self):
        run_id = "12345"
        selected = select_resume_artifact([
            self.artifact(10, f"mixed-persian-ocr-resume-{run_id}"),
            self.artifact(11, f"mixed-persian-ocr-resume-{run_id}-snapshot-0009-a1"),
            self.artifact(12, f"mixed-persian-ocr-resume-{run_id}-snapshot-0010-a2"),
            self.artifact(13, f"mixed-persian-ocr-resume-{run_id}-snapshot-0011-a1", expired=True),
        ], run_id)
        self.assertEqual(selected["id"], 12)

    def test_selects_only_the_latest_workflow_attempt_and_uses_its_verified_final(self):
        run_id = "12345"
        selected = select_resume_artifact([
            self.artifact(1, f"mixed-persian-ocr-resume-{run_id}-attempt-1"),
            self.artifact(2, f"mixed-persian-ocr-resume-{run_id}-attempt-1-verified"),
            self.artifact(3, f"mixed-persian-ocr-resume-{run_id}-attempt-2-snapshot-0003-a1"),
            self.artifact(4, f"mixed-persian-ocr-resume-{run_id}-attempt-2"),
            self.artifact(5, f"mixed-persian-ocr-resume-{run_id}-attempt-2-verified"),
        ], run_id)
        self.assertEqual(selected["id"], 4)

    def test_rerun_without_a_verified_final_uses_its_newest_snapshot_not_an_older_attempt(self):
        run_id = "12345"
        selected = select_resume_artifact([
            self.artifact(10, f"mixed-persian-ocr-resume-{run_id}-attempt-1-verified"),
            self.artifact(11, f"mixed-persian-ocr-resume-{run_id}-attempt-1"),
            self.artifact(12, f"mixed-persian-ocr-resume-{run_id}-attempt-2"),
            self.artifact(13, f"mixed-persian-ocr-resume-{run_id}-attempt-2-snapshot-0002-a1"),
            self.artifact(14, f"mixed-persian-ocr-resume-{run_id}-attempt-2-snapshot-0005-a2"),
        ], run_id)
        self.assertEqual(selected["id"], 14)

    def test_supports_older_runs_that_only_uploaded_the_static_checkpoint(self):
        selected = select_resume_artifact([
            self.artifact(3, "mixed-persian-ocr-resume-987"),
        ], "987")
        self.assertEqual(selected["id"], 3)

    def test_ignores_boolean_ids_and_unrelated_artifact_names(self):
        with self.assertRaisesRegex(ValueError, "no unexpired"):
            select_resume_artifact([
                {"id": True, "name": "mixed-persian-ocr-resume-987"},
                self.artifact(4, "mixed-persian-ocr-987"),
            ], "987")

    def test_paginates_github_artifact_list_and_uses_read_only_headers(self):
        pages = {
            1: [{"id": index, "name": f"unrelated-{index}"} for index in range(100)],
            2: [{"id": 101, "name": "mixed-persian-ocr-resume-999-snapshot-0001-a1"}],
        }
        seen = []

        def fake_urlopen(request, timeout):
            query = parse_qs(urlparse(request.full_url).query)
            page = int(query["page"][0])
            seen.append((request, timeout, page))
            return JsonResponse(json.dumps({"artifacts": pages[page]}).encode())

        artifacts = list_workflow_run_artifacts(
            "https://api.github.com/",
            "owner/repository",
            "999",
            "test-token",
            urlopen=fake_urlopen,
        )
        self.assertEqual(len(artifacts), 101)
        self.assertEqual([item[2] for item in seen], [1, 2])
        self.assertTrue(all(item[1] == 30 for item in seen))
        self.assertEqual(seen[0][0].get_header("Authorization"), "Bearer test-token")
        self.assertEqual(seen[0][0].get_header("X-github-api-version"), "2022-11-28")


if __name__ == "__main__":
    unittest.main()
