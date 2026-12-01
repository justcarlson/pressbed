#!/usr/bin/env python3
"""Smoke-test the Python CLI from a checkout: it starts, reports its version and lists its commands."""
from __future__ import annotations

import subprocess
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def run(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(ROOT / "pressbed_cli.py"), *args],
        capture_output=True, text=True, timeout=60, check=False,
    )


version = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"]["version"]

reported = run("--version")
assert reported.returncode == 0, reported.stderr
assert version in reported.stdout, (version, reported.stdout)

helped = run("--help")
assert helped.returncode == 0, helped.stderr
assert "usage: pressbed" in helped.stdout, helped.stdout

for retired in ("tailplan_server", "pressbed_server", "pressbed-server"):
    assert retired not in (ROOT / "pyproject.toml").read_text(encoding="utf-8"), retired

print("CLI smoke passed")
