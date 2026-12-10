#!/usr/bin/env python3
"""Pinned evaluator for Pressbed W3b Poteto + Distill hill-climb."""
from __future__ import annotations

import json
import os
import subprocess
import sys

DM = "/home/jc/.t3/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/config/plugins/jstack/skills/distill/scripts/distill-metrics.py"
PATHS = [
    "packages/core",
    "packages/server",
    "packages/ui",
    "packages/themes",
    "packages/cloudflare",
    "packages/public-share",
    "packages/cli",
]

def run(cmd: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(cmd, text=True, capture_output=True)

def main() -> int:
    repo = os.getcwd()
    baseline = os.environ.get("CLIMB_BASELINE", os.path.join(repo, ".climb", "baseline.json"))
    tests_pass = 1
    for cmd in (
        ["pnpm", "run", "build:cli"],
        ["pnpm", "run", "check"],
        ["pnpm", "run", "eval:ui"],
    ):
        r = run(cmd)
        if r.returncode != 0:
            sys.stderr.write(f"FAIL {' '.join(cmd)} (exit {r.returncode})\n{r.stdout[-2000:]}\n{r.stderr[-2000:]}\n")
            tests_pass = 0
            break

    cmp_proc = run(
        ["python3", DM, "compare", "--repo", repo, "--baseline", baseline, "--paths", *PATHS, "--fail-on-shell-game", "--json"]
    )
    if cmp_proc.returncode not in (0, 2):
        sys.stderr.write(f"FAIL distill-metrics compare: {cmp_proc.stderr}\n")
        return 1
    shell_game = 1 if cmp_proc.returncode == 2 else 0
    if shell_game:
        tests_pass = 0
        sys.stderr.write(f"SHELL GAME DETECTED: {cmp_proc.stdout}\n")
    data = json.loads(cmp_proc.stdout)
    m = data["metrics"]
    out = {
        "tests_pass": tests_pass,
        "source_loc": m["source_loc"]["after"],
        "branches": m["branches"]["after"],
        "slop_signals": m["slop_signals"]["after"],
        "shell_game": shell_game,
    }
    print(json.dumps(out))
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
