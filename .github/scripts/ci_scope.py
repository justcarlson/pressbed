#!/usr/bin/env python3
"""Choose which CI lanes a change needs. The script fails closed.

Only a `pull_request` run can skip a lane. Every other event, such as a release
call, a manual run, or the weekly schedule, runs every lane on every Python
version. On a pull request, a lane is skipped only when every changed file is
named as safe to skip for that lane. A file that no rule names turns the lane
on. A failed or empty diff turns every lane on.

Usage:
    ci_scope.py              Print the lane decisions and write them to GITHUB_OUTPUT.
    ci_scope.py --self-test  Check the rules and exit.
"""
from __future__ import annotations

import json
import os
import re
import subprocess
import sys

LANES = ("browser", "interop", "system_installer", "distributions", "container", "node")
PULL_REQUEST_PYTHON = ["3.11", "3.13"]
FULL_PYTHON = ["3.11", "3.12", "3.13"]

# Files that no lane reads. Change these alone and every lane can skip.
COMMON_SKIP = (
    "CHANGELOG.md", "CONTRIBUTING.md", "SECURITY.md", "SUPPORT.md",
    "docs/**", "skills/**",
    ".github/ISSUE_TEMPLATE/**", ".github/pull_request_template.md",
    ".github/dependabot.yml", ".github/release-allowed-signers",
    ".github/workflows/container.yml", ".github/workflows/release.yml",
    "tests/test_ci_workflow.py", "tests/test_ci_scope.py",
)
DOCKER_FILES = ("Dockerfile", ".dockerignore", "compose.yaml", "docker-entrypoint.py", "docker-entrypoint.sh")
INSTALL_FILES = ("install.sh", "install-client.sh", "install-ssh-publisher.sh", "systemd/**")
PACKAGE_DOCS = ("README.md", "LICENSE", "THIRD_PARTY_NOTICES.md")
# The Node workspace: the Effect packages and the files that pin their tools. The Python lanes
# never read them. `package.json` is not here because the npm distribution is built from it.
NODE_FILES = (
    "packages/**", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.json", ".oxlintrc.jsonc",
)

BROWSER_TESTS = (
    "tests/test_*_browser.py", "tests/test_theme_browser.py", "tests/test_duo_themes.py",
    "tests/test_dashboard_interactive.py",
)
# Browser tests import these helpers. A test checks that this list stays complete.
BROWSER_SUPPORT = (
    "tests/auth_harness.py", "tests/fake_idp.py", "tests/test_sharing_wave1.py",
    "tests/test_tailscale_viewer.py", "tests/check_junit.py", "tests/fixtures/**",
)

# The Node lane runs these Python files. A test checks that this list stays complete.
NODE_TESTS = (
    "tests/test_effect_parity_oracle.py", "tests/test_postplan_006.py", "tests/auth_harness.py",
    "tests/fake_idp.py", "tests/check_junit.py", "tests/fixtures/**",
)

# lane -> (files that are safe to skip, files that always keep the lane on).
# `keep` wins over `skip`. A file in neither list keeps the lane on.
RULES = {
    "browser": (
        COMMON_SKIP + DOCKER_FILES + INSTALL_FILES + PACKAGE_DOCS + NODE_FILES
        + ("package.json", "bin/**", "tests/**"),
        BROWSER_TESTS + BROWSER_SUPPORT,
    ),
    "interop": (
        COMMON_SKIP + DOCKER_FILES + INSTALL_FILES + PACKAGE_DOCS + NODE_FILES
        + ("package.json", "bin/**", "scripts/**", "tailplan_themes/**", "tailplan_ui/**", "tests/**"),
        ("tests/test_oidc_interop.py", "tests/auth_harness.py", "tests/fake_idp.py",
         "tests/check_junit.py"),
    ),
    "system_installer": (
        COMMON_SKIP + DOCKER_FILES + PACKAGE_DOCS + NODE_FILES
        + ("package.json", "scripts/**", "tailplan_themes/**", "tailplan_ui/**", "tailplan_web/**", "tests/**"),
        ("tests/test_install.py", "tests/test_ssh_publisher.py", "tests/check_junit.py"),
    ),
    "distributions": (
        COMMON_SKIP + DOCKER_FILES + INSTALL_FILES + NODE_FILES
        + ("bin/**", "scripts/**", ".gitignore", "tests/**"),
        ("tests/check_distribution.py",),
    ),
    # The image is built from the packages, the lockfile, the data folders, and the entrypoint.
    "container": (
        COMMON_SKIP + INSTALL_FILES + ("bin/**", "scripts/**", ".gitignore", ".oxlintrc.jsonc", "tests/**"),
        (),
    ),
    # The Node lane runs the Effect packages against the Python reference. It reads the parity
    # tests, their helpers, and the golden fixtures. Python sources are not named, so they keep it on.
    "node": (
        COMMON_SKIP + DOCKER_FILES + INSTALL_FILES + PACKAGE_DOCS
        + ("bin/**", "scripts/**", ".gitignore", "tests/**"),
        NODE_TESTS,
    ),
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
    skip, keep = RULES[lane]
    return any(matches(f, keep) or not matches(f, skip) for f in files)


def classify(event: str, files: list[str] | None) -> dict[str, object]:
    """Return the lane decisions. `files` is None when the diff is unknown."""
    if event != "pull_request" or not files:
        return {**{lane: True for lane in LANES}, "python_versions": FULL_PYTHON}
    return {**{lane: lane_needed(lane, files) for lane in LANES},
            "python_versions": PULL_REQUEST_PYTHON}


def changed_files(base: str, head: str) -> list[str] | None:
    result = subprocess.run(
        ["git", "diff", "--name-only", "--no-renames", "-z", base, head],
        capture_output=True, check=False,
    )
    if result.returncode != 0:
        print(f"git diff failed: {result.stderr.decode(errors='replace').strip()}", file=sys.stderr)
        return None
    return [name for name in result.stdout.decode().split("\0") if name]


def render(decision: dict[str, object]) -> list[str]:
    lines = [f"{lane}={'true' if decision[lane] else 'false'}" for lane in LANES]
    lines.append(f"python_versions={json.dumps(decision['python_versions'], separators=(',', ':'))}")
    return lines


def self_test() -> None:
    full = {**{lane: True for lane in LANES}, "python_versions": FULL_PYTHON}
    none = {**{lane: False for lane in LANES}, "python_versions": PULL_REQUEST_PYTHON}

    def pr(*files):
        return classify("pull_request", list(files))

    def only(*lanes):
        return {**{lane: lane in lanes for lane in LANES}, "python_versions": PULL_REQUEST_PYTHON}

    # Every event but a pull request runs the full matrix, even with a docs-only diff.
    for event in ("push", "schedule", "workflow_dispatch", "workflow_call", "", "unknown"):
        assert classify(event, ["docs/themes.md"]) == full, event
    # An unknown or empty diff fails closed.
    assert classify("pull_request", None) == full
    assert classify("pull_request", []) == full
    # Documents alone skip every lane. The unit lane still runs on two Python versions.
    assert pr("docs/themes.md", "CHANGELOG.md") == none
    assert pr(".github/dependabot.yml", ".github/workflows/container.yml") == none
    # A package document is a build input only for the build lanes.
    assert pr("README.md") == only("distributions", "container")
    # Any page, style, script, or theme change runs the browser lane, which runs both engines.
    for path in ("tailplan_web/static/app.css", "tailplan_web/render.py", "tailplan_themes/reading.css",
                 "tailplan_ui/css/base.css", "tailplan_server.py", "tests/test_theme_browser.py",
                 "tests/test_chrome_bar_browser.py", "tests/auth_harness.py",
                 "tests/test_sharing_wave1.py", "tests/fixtures/phone/a.png"):
        assert pr(path)["browser"] is True, path
    # A test for another lane leaves the browser lane off.
    assert pr("tests/test_install.py")["browser"] is False
    assert pr("tests/test_server.py") == none
    # Each narrow change runs only its own lane.
    assert pr("tests/test_oidc_interop.py") == only("interop")
    assert pr("tests/test_install.py", "tests/test_ssh_publisher.py") == only("system_installer")
    assert pr("tests/check_distribution.py") == only("distributions")
    assert pr("Dockerfile") == only("container")
    assert pr("docker-entrypoint.sh") == only("container")
    assert pr("docker-entrypoint.py") == only("container")
    # The Node workspace runs the Node lane and builds into the image. No Python lane reads it.
    for path in ("packages/server/src/main.ts", "packages/core/test/oidc.test.ts", "pnpm-lock.yaml",
                 "pnpm-workspace.yaml", "tsconfig.json"):
        assert pr(path) == only("node", "container"), path
    assert pr(".oxlintrc.jsonc") == only("node")
    # The npm distribution is built from `package.json`, so that file also runs the build lane.
    assert pr("package.json") == only("node", "container", "distributions")
    # The parity tests and their fixtures run in the Node lane. Shared helpers keep the old lanes on.
    assert pr("tests/test_effect_parity_oracle.py", "tests/fixtures/effect_parity/a.json") == only("browser", "node")
    assert pr("tests/test_postplan_006.py") == only("node")
    assert pr("tests/fake_idp.py") == only("browser", "interop", "node")
    assert pr("install.sh") == only("system_installer")
    assert pr("bin/tailplan-share") == only("system_installer")
    # Packaging and build inputs run the build lanes.
    assert pr("pyproject.toml") == full | {"python_versions": PULL_REQUEST_PYTHON}
    assert pr("uv.lock") == full | {"python_versions": PULL_REQUEST_PYTHON}
    # CI wiring runs every lane.
    for path in (".github/workflows/ci.yml", ".github/scripts/ci_scope.py"):
        assert pr(path) == full | {"python_versions": PULL_REQUEST_PYTHON}, path
    # A file that no rule names turns every lane on.
    assert pr("something/new.dat") == full | {"python_versions": PULL_REQUEST_PYTHON}
    # A mixed change runs the union of its lanes.
    assert pr("docs/themes.md", "tests/test_oidc_interop.py", "Dockerfile") == only("interop", "container")
    # A rename lists the old and the new path, so both count.
    assert pr("docs/old.md", "tailplan_web/static/new.css")["browser"] is True
    # Glob rules: `*` stays inside a folder and `**` crosses folders.
    assert matches("docs/a/b.md", ["docs/**"]) and not matches("docs/a/b.md", ["docs/*"])
    assert matches("install.sh", ["install*.sh"]) and not matches("sub/install.sh", ["install*.sh"])
    # The output has one line for each lane and a compact JSON matrix.
    assert render(full)[-1] == 'python_versions=["3.11","3.12","3.13"]'
    assert len(render(full)) == len(LANES) + 1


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
    decision = classify(event, files)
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
