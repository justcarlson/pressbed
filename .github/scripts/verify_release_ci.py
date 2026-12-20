#!/usr/bin/env python3
"""Verify that the required CI gate passed on the release commit or its squash PR."""
from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Callable


FetchJson = Callable[[str], Any]


def matching_actions_runs(payload: Any, required_check: str) -> list[dict[str, Any]]:
    """Return GitHub Actions check runs matching required_check."""
    if not isinstance(payload, dict):
        return []
    runs = payload.get("check_runs")
    if not isinstance(runs, list):
        return []
    matched: list[dict[str, Any]] = []
    for run in runs:
        if not isinstance(run, dict):
            continue
        app = run.get("app")
        slug = app.get("slug") if isinstance(app, dict) else None
        if slug == "github-actions" and run.get("name") == required_check:
            matched.append(run)
    return matched


def has_passing_check(payload: Any, required_check: str) -> bool:
    """Return True when GitHub Actions completed the named check with success."""
    return any(
        run.get("status") == "completed" and run.get("conclusion") == "success"
        for run in matching_actions_runs(payload, required_check)
    )


def tree_sha_of(payload: Any) -> str | None:
    """Extract the git tree SHA from a GitHub commit payload."""
    if not isinstance(payload, dict):
        return None
    tree = payload.get("tree")
    if not isinstance(tree, dict):
        return None
    sha = tree.get("sha")
    return sha if isinstance(sha, str) and sha else None


def verify_commit(
    repo: str,
    commit_sha: str,
    fetch_json: FetchJson,
    required_check: str = "quality-gate",
    base_branch: str = "main",
) -> tuple[bool, str]:
    """Check whether required_check passed on commit_sha or a tree-identical squash PR."""
    query = urllib.parse.urlencode({"check_name": required_check, "filter": "latest", "per_page": "100"})
    direct = fetch_json(f"/repos/{repo}/commits/{commit_sha}/check-runs?{query}")
    direct_runs = matching_actions_runs(direct, required_check)
    if direct_runs:
        if has_passing_check(direct, required_check):
            return True, f"direct {required_check} passed on {commit_sha[:12]}"
        return False, f"direct {required_check} on {commit_sha[:12]} did not pass"

    pulls = fetch_json(f"/repos/{repo}/commits/{commit_sha}/pulls?per_page=20")
    if not isinstance(pulls, list):
        return False, f"no PR metadata for {commit_sha[:12]}"

    candidates = [
        pr
        for pr in pulls
        if isinstance(pr, dict)
        and pr.get("state") == "closed"
        and pr.get("merged_at")
        and pr.get("merge_commit_sha") == commit_sha
        and isinstance(pr.get("base"), dict)
        and pr["base"].get("ref") == base_branch
        and isinstance(pr.get("head"), dict)
        and isinstance(pr["head"].get("sha"), str)
    ]
    if not candidates:
        return False, f"no merged PR found for {commit_sha[:12]}"

    commit_tree = tree_sha_of(fetch_json(f"/repos/{repo}/git/commits/{commit_sha}"))
    if not commit_tree:
        return False, f"could not read git tree for {commit_sha[:12]}"

    for pr in candidates:
        pr_head = pr["head"]["sha"]
        pr_tree = tree_sha_of(fetch_json(f"/repos/{repo}/git/commits/{pr_head}"))
        if pr_tree != commit_tree:
            continue
        pr_checks = fetch_json(f"/repos/{repo}/commits/{pr_head}/check-runs?{query}")
        if has_passing_check(pr_checks, required_check):
            number = pr.get("number", "?")
            return (
                True,
                f"PR #{number} head {pr_head[:12]} matched tree {commit_tree[:12]} and passed {required_check}",
            )

    return False, f"no tree-matching passing {required_check} found for {commit_sha[:12]}"


def make_github_fetcher(api_url: str, token: str) -> FetchJson:
    """Create a GitHub REST API JSON fetcher."""
    base = api_url.rstrip("/")

    def fetch_json(path: str) -> Any:
        headers = {
            "Accept": "application/vnd.github+json",
            "User-Agent": "pressbed-release-ci-check",
            "X-GitHub-Api-Version": "2022-11-28",
        }
        if token:
            headers["Authorization"] = f"Bearer {token}"
        req = urllib.request.Request(f"{base}{path}", headers=headers)
        with urllib.request.urlopen(req, timeout=20) as response:
            return json.loads(response.read().decode("utf-8"))

    return fetch_json


def main() -> int:
    """Run the release CI check and write verified=true|false to GITHUB_OUTPUT."""
    repo = os.environ.get("GITHUB_REPOSITORY", "").strip()
    commit_sha = os.environ.get("COMMIT_SHA", "").strip()
    if not repo or not commit_sha:
        print("GITHUB_REPOSITORY and COMMIT_SHA are required.", file=sys.stderr)
        return 2

    api_url = os.environ.get("GITHUB_API_URL", "https://api.github.com").strip()
    token = os.environ.get("GITHUB_TOKEN", "").strip()
    required_check = os.environ.get("REQUIRED_CHECK", "quality-gate").strip() or "quality-gate"

    try:
        verified, reason = verify_commit(
            repo,
            commit_sha,
            make_github_fetcher(api_url, token),
            required_check=required_check,
        )
    except (urllib.error.URLError, TimeoutError, json.JSONDecodeError, ValueError) as exc:
        verified = False
        reason = f"API lookup failed ({exc}); falling back to full CI"

    flag = "true" if verified else "false"
    print(f"verified={flag} ({reason})")
    output = os.environ.get("GITHUB_OUTPUT")
    if output:
        with open(output, "a", encoding="utf-8") as handle:
            handle.write(f"verified={flag}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
