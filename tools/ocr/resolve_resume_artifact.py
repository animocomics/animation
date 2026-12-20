#!/usr/bin/env python3
"""Resolve the newest verified or finalized mixed OCR recovery artifact for a run."""
from __future__ import annotations

import argparse
import json
import os
import re
import urllib.error
import urllib.request
from typing import Any, Callable


def select_resume_artifact(artifacts: list[dict[str, Any]], run_id: str) -> dict[str, Any]:
    if not re.fullmatch(r"[0-9]{1,20}", run_id):
        raise ValueError("resume run ID must be numeric")
    base_name = f"mixed-persian-ocr-resume-{run_id}"
    attempt_exact_pattern = re.compile(re.escape(base_name) + r"-attempt-([0-9]+)\Z")
    attempt_marker_pattern = re.compile(re.escape(base_name) + r"-attempt-([0-9]+)-verified\Z")
    attempt_snapshot_pattern = re.compile(
        re.escape(base_name) + r"-attempt-([0-9]+)-snapshot-([0-9]{4,})-a([0-9]+)\Z"
    )
    legacy_marker_name = f"{base_name}-verified"
    legacy_snapshot_pattern = re.compile(re.escape(base_name) + r"-snapshot-([0-9]{4,})-a([0-9]+)\Z")
    attempt_exact: list[tuple[int, dict[str, Any]]] = []
    attempt_snapshots: list[tuple[int, int, int, str, dict[str, Any]]] = []
    verified_attempts: set[int] = set()
    legacy_exact: list[dict[str, Any]] = []
    legacy_snapshots: list[tuple[int, int, str, dict[str, Any]]] = []
    legacy_verified = False

    for artifact in artifacts:
        if not isinstance(artifact, dict):
            continue
        artifact_id = artifact.get("id")
        if artifact.get("expired") is True or type(artifact_id) is not int or artifact_id < 1:
            continue
        name = str(artifact.get("name") or "")
        created_at = str(artifact.get("created_at", ""))
        match = attempt_marker_pattern.fullmatch(name)
        if match:
            verified_attempts.add(int(match.group(1)))
            continue
        match = attempt_exact_pattern.fullmatch(name)
        if match:
            attempt_exact.append((int(match.group(1)), artifact))
            continue
        match = attempt_snapshot_pattern.fullmatch(name)
        if match:
            workflow_attempt, sequence, upload_attempt = map(int, match.groups())
            attempt_snapshots.append((workflow_attempt, sequence, upload_attempt, created_at, artifact))
            continue
        if name == legacy_marker_name:
            legacy_verified = True
        elif name == base_name:
            legacy_exact.append(artifact)
        else:
            match = legacy_snapshot_pattern.fullmatch(name)
            if match:
                sequence, upload_attempt = map(int, match.groups())
                legacy_snapshots.append((sequence, upload_attempt, created_at, artifact))

    if attempt_exact or attempt_snapshots:
        latest_workflow_attempt = max(
            [item[0] for item in attempt_exact] + [item[0] for item in attempt_snapshots]
        )
        exact_for_attempt = [artifact for attempt, artifact in attempt_exact if attempt == latest_workflow_attempt]
        snapshots_for_attempt = [item for item in attempt_snapshots if item[0] == latest_workflow_attempt]
        if latest_workflow_attempt in verified_attempts and exact_for_attempt:
            return max(exact_for_attempt, key=lambda artifact: (str(artifact.get("created_at", "")), artifact["id"]))
        if snapshots_for_attempt:
            return max(snapshots_for_attempt, key=lambda item: item[1:4])[4]
        if exact_for_attempt:
            return max(exact_for_attempt, key=lambda artifact: (str(artifact.get("created_at", "")), artifact["id"]))

    if legacy_verified and legacy_exact:
        return max(legacy_exact, key=lambda artifact: (str(artifact.get("created_at", "")), artifact["id"]))
    if legacy_snapshots:
        return max(legacy_snapshots, key=lambda item: item[:3])[3]
    if legacy_exact:
        # Backward-compatible support for older runs that only uploaded one recovery artifact.
        return max(legacy_exact, key=lambda artifact: (str(artifact.get("created_at", "")), artifact["id"]))
    raise ValueError(f"run {run_id} has no unexpired mixed OCR recovery artifact")

def list_workflow_run_artifacts(
    api_url: str,
    repository: str,
    run_id: str,
    token: str,
    *,
    urlopen: Callable[..., Any] = urllib.request.urlopen,
) -> list[dict[str, Any]]:
    if not re.fullmatch(r"[0-9]{1,20}", run_id):
        raise ValueError("resume run ID must be numeric")
    if not re.fullmatch(r"[^/]+/[^/]+", repository):
        raise ValueError("repository must use owner/name form")
    artifacts: list[dict[str, Any]] = []
    for page in range(1, 11):
        url = f"{api_url.rstrip('/')}/repos/{repository}/actions/runs/{run_id}/artifacts?per_page=100&page={page}"
        request = urllib.request.Request(
            url,
            headers={
                "Accept": "application/vnd.github+json",
                "Authorization": f"Bearer {token}",
                "X-GitHub-Api-Version": "2022-11-28",
                "User-Agent": "mixed-persian-ocr-resume-resolver",
            },
        )
        try:
            with urlopen(request, timeout=30) as response:
                payload = json.load(response)
        except urllib.error.HTTPError as error:
            raise RuntimeError(f"GitHub could not list recovery artifacts (HTTP {error.code})") from None
        except (urllib.error.URLError, TimeoutError) as error:
            raise RuntimeError(f"GitHub recovery-artifact lookup failed: {type(error).__name__}") from None
        if not isinstance(payload, dict) or not isinstance(payload.get("artifacts"), list):
            raise RuntimeError("GitHub returned a malformed recovery-artifact list")
        page_artifacts = payload["artifacts"]
        artifacts.extend(page_artifacts)
        if len(page_artifacts) < 100:
            return artifacts
    raise RuntimeError("resume run has too many artifacts to resolve safely")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--run-id", default=os.environ.get("RESUME_RUN_ID", ""))
    parser.add_argument("--repository", default=os.environ.get("GITHUB_REPOSITORY", ""))
    parser.add_argument("--api-url", default=os.environ.get("GITHUB_API_URL", "https://api.github.com"))
    arguments = parser.parse_args()
    token = os.environ.get("GITHUB_TOKEN", "")
    output_path = os.environ.get("GITHUB_OUTPUT")
    if not token or not output_path:
        raise SystemExit("GitHub token and output path are required to resolve a recovery artifact")
    try:
        artifacts = list_workflow_run_artifacts(
            arguments.api_url,
            arguments.repository,
            arguments.run_id,
            token,
        )
        selected = select_resume_artifact(artifacts, arguments.run_id)
    except (ValueError, RuntimeError) as error:
        raise SystemExit(str(error)) from None
    with open(output_path, "a", encoding="utf-8") as target:
        print(f"artifact_id={selected['id']}", file=target)
    print(f"Selected finalized recovery artifact ID {selected['id']} from run {arguments.run_id}.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
