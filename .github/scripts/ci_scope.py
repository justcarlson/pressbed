#!/usr/bin/env python3
"""Choose which scoped CI lanes a change needs. The script fails closed.

The `lint` and `node` jobs always run. Two lanes are scoped:

    python_cli  The Python CLI tests, the wheel check, and the installed-package check.
    container   The image build and the hardened-container smoke test.

Only a pull request, or a push to a branch, can skip a lane. On a pull request, a lane is
skipped only when every changed file is named as safe to skip for that lane. A file that no
rule names turns the lane on. A failed or empty diff turns every lane on. A push to a branch
is the lockfile cache warmer: it runs the Python lane and skips the image. Every other
event, such as a release call on a tag or a manual run, runs every lane.

Usage:
    ci_scope.py              Print the lane decisions and write them to GITHUB_OUTPUT.
    ci_scope.py --self-test  Check the rules and exit.
"""
from __future__ import annotations

import os
import re
import subprocess
import sys

LANES = ("python_cli", "container")

# Files that no scoped lane reads. Change these alone and every lane can skip.
COMMON_SKIP = (
    "CHANGELOG.md", "CONTRIBUTING.md", "SECURITY.md", "SUPPORT.md", "docs/**",
    ".github/ISSUE_TEMPLATE/**", ".github/pull_request_template.md",
    ".github/workflows/container.yml", ".gitignore",
)
# The Node workspace: the Effect packages and the files that pin their tools. The Python lane
# never reads them. `package.json` is not here because the npm launcher test reads it.
NODE_FILES = (
    "packages/**", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.json", ".oxlintrc.jsonc",
    "scripts/**", "evals/**",
)
# The UI eval suite is dev-only. The image build never installs or reads it, so the source, the
# tests and the `evals` folder skip the image lane. Its `package.json` is still copied for the
# workspace, so a change there runs the image lane.
EVALS_ONLY = ("evals/**", "packages/evals-ui/src/**", "packages/evals-ui/test/**")
# The image reads the data folders and the packages. The Python lane reads none of the Node
# side, except `packages/ui/assets`, which the CLI reads through `tailplan_ui/assets`.
IMAGE_FILES = ("Dockerfile", ".dockerignore", "compose.yaml", "tailplan_themes/**", "tailplan_web/**")
# The Python CLI and its tests. The image never reads them.
PYTHON_FILES = (
    "tailplan_cli.py", "pressbed_cli.py", "pressbed_brand.py", "tailplan_cli_templates/**",
    "pyproject.toml", "uv.lock", "bin/**", "npm/**", "skills/**", "tests/**",
    "install-client.sh", "install-ssh-publisher.sh", ".github/dependabot.yml", "tailplan_ui/**",
    ".github/release-allowed-signers", ".github/workflows/release.yml",
)

# The CLI reads these Node-side files, so a change keeps the Python lane on.
PYTHON_READS = ("packages/ui/assets/**",)

# lane -> files that are safe to skip. A file in no list keeps the lane on.
RULES = {
    "python_cli": COMMON_SKIP + NODE_FILES + IMAGE_FILES,
    # The image is built from the packages, the lockfile, the data folders, the entrypoint, and
    # three package documents. The entrypoint test is in the Python lane too.
    "container": COMMON_SKIP + PYTHON_FILES + ("scripts/**", ".oxlintrc.jsonc") + EVALS_ONLY,
}


def _regex(pattern: str) -> re.Pattern[str]:
    out, i = [], 0
    while i < len(pattern):
        if pattern.startswith("**", i):
            out.append(".*")
            i += 2
        elif pattern[i] == "*":
            out.append("[^/]*")
            i += 1
        elif pattern[i] == "?":
            out.append("[^/]")
            i += 1
        else:
            out.append(re.escape(pattern[i]))
            i += 1
    return re.compile("".join(out))


def matches(path: str, patterns) -> bool:
    return any(_regex(pattern).fullmatch(path) for pattern in patterns)


def lane_needed(lane: str, files: list[str]) -> bool:
    return any(
        not matches(f, RULES[lane]) or (lane == "python_cli" and matches(f, PYTHON_READS))
        for f in files
    )


def classify(event: str, files: list[str] | None, ref: str = "") -> dict[str, bool]:
    """Return the lane decisions. `files` is None when the diff is unknown."""
    if event == "pull_request" and files:
        return {lane: lane_needed(lane, files) for lane in LANES}
    if event == "push" and ref.startswith("refs/heads/"):
        # The lockfile cache warmer: install both toolchains, skip the image.
        return {"python_cli": True, "container": False}
    return {lane: True for lane in LANES}


def changed_files(base: str, head: str) -> list[str] | None:
    result = subprocess.run(
        ["git", "diff", "--name-only", "--no-renames", "-z", base, head],
        capture_output=True, check=False,
    )
    if result.returncode != 0:
        print(f"git diff failed: {result.stderr.decode(errors='replace').strip()}", file=sys.stderr)
        return None
    return [name for name in result.stdout.decode().split("\0") if name]


def render(decision: dict[str, bool]) -> list[str]:
    return [f"{lane}={'true' if decision[lane] else 'false'}" for lane in LANES]


def self_test() -> None:
    full = {lane: True for lane in LANES}
    none = {lane: False for lane in LANES}

    def pr(*files):
        return classify("pull_request", list(files))

    def only(*lanes):
        return {lane: lane in lanes for lane in LANES}

    # A tag push, a release call, a manual run and an unknown event run every lane.
    for event in ("push", "schedule", "workflow_dispatch", "workflow_call", "", "unknown"):
        assert classify(event, ["docs/themes.md"]) == full, event
    assert classify("push", ["docs/themes.md"], "refs/tags/v1.0.0") == full
    # A push to a branch is the cache warmer: Python on, image off.
    assert classify("push", None, "refs/heads/main") == only("python_cli")
    # An unknown or empty diff fails closed.
    assert classify("pull_request", None) == full
    assert classify("pull_request", []) == full
    # Documents alone skip every scoped lane.
    assert pr("docs/themes.md", "CHANGELOG.md") == none
    assert pr(".github/workflows/container.yml", ".github/ISSUE_TEMPLATE/bug.yml") == none
    # The Node workspace builds into the image. The Python lane never reads it.
    for path in ("packages/server/src/main.ts", "packages/core/test/oidc.test.ts", "pnpm-lock.yaml",
                 "pnpm-workspace.yaml", "tsconfig.json"):
        assert pr(path) == only("container"), path
    assert pr(".oxlintrc.jsonc", "scripts/oxlint-plugin-executor.js") == none
    # The UI eval suite is dev-only: neither lane reads its source, tests or data. Its manifest
    # is copied into the image for the workspace, so a change there runs the image lane.
    assert pr("evals/ui/rubric.json", "packages/evals-ui/src/checks.ts",
              "packages/evals-ui/test/evals-ui.test.ts") == none
    assert pr("packages/evals-ui/package.json") == only("container")
    # The image inputs run the image lane. The entrypoint test is a Python test, so it runs both.
    assert pr("Dockerfile") == only("container")
    assert pr(".dockerignore", "compose.yaml") == only("container")
    assert pr("tailplan_themes/reading.css", "tailplan_web/static/app.css") == only("container")
    assert pr("docker-entrypoint.sh") == full
    # The CLI, its data, its tests, and its packaging run the Python lane only.
    for path in ("tailplan_cli.py", "pressbed_cli.py", "pressbed_brand.py", "tailplan_cli_templates/compose.yaml",
                 "pyproject.toml", "uv.lock", "bin/tailplan-share", "npm/bin/pressbed.mjs",
                 "skills/pressbed/SKILL.md", "tests/test_share.py", "install-client.sh",
                 ".github/workflows/release.yml", ".github/dependabot.yml"):
        assert pr(path) == only("python_cli"), path
    # The CLI imports `tailplan_ui`. The image never copies it.
    assert pr("tailplan_ui/registry.py") == only("python_cli")
    # The UI assets live in the Node workspace, and the CLI reads them through a link.
    assert pr("packages/ui/assets/css/base.css") == full
    # The npm launcher test reads `package.json`, and the image installs from it.
    assert pr("package.json") == full
    # The image copies these package documents, and the Python tests read the README.
    assert pr("README.md") == full
    assert pr("LICENSE", "THIRD_PARTY_NOTICES.md") == full
    # CI wiring runs every lane.
    for path in (".github/workflows/ci.yml", ".github/scripts/ci_scope.py"):
        assert pr(path) == full, path
    # A file that no rule names turns every lane on.
    assert pr("something/new.dat") == full
    # A mixed change runs the union of its lanes.
    assert pr("docs/themes.md", "tests/test_share.py", "Dockerfile") == full
    assert pr("docs/themes.md", "tailplan_cli.py") == only("python_cli")
    # A rename lists the old and the new path, so both count.
    assert pr("docs/old.md", "tailplan_web/static/new.css") == only("container")
    # Glob rules: `*` stays inside a folder and `**` crosses folders.
    assert matches("docs/a/b.md", ["docs/**"]) and not matches("docs/a/b.md", ["docs/*"])
    assert matches("install.sh", ["install*.sh"]) and not matches("sub/install.sh", ["install*.sh"])
    # The output has one line for each lane.
    assert render(full) == ["python_cli=true", "container=true"]
    assert render(only("container")) == ["python_cli=false", "container=true"]


def main(argv: list[str]) -> int:
    self_test()
    if argv[1:] == ["--self-test"]:
        print("ci_scope self-test passed")
        return 0
    if argv[1:]:
        print(__doc__, file=sys.stderr)
        return 2
    event = os.environ.get("GITHUB_EVENT_NAME", "")
    files = None
    if event == "pull_request":
        files = changed_files(os.environ.get("CI_SCOPE_BASE", "HEAD^1"), os.environ.get("CI_SCOPE_HEAD", "HEAD"))
    decision = classify(event, files, os.environ.get("GITHUB_REF", ""))
    lines = render(decision)
    print(f"event={event or 'unknown'} changed_files={'unknown' if files is None else len(files)}")
    print("\n".join(lines))
    output = os.environ.get("GITHUB_OUTPUT")
    if output:
        with open(output, "a", encoding="utf-8") as handle:
            handle.write("\n".join(lines) + "\n")
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a", encoding="utf-8") as handle:
            handle.write("### CI scope\n\n```\n" + "\n".join(lines) + "\n```\n")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
