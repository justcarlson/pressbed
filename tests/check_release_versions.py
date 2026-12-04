#!/usr/bin/env python3
"""Fail when the release version differs between the files that carry it."""

import json
import re
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def read(name: str) -> str:
    return (ROOT / name).read_text(encoding="utf-8")


def literal(name: str, pattern: str) -> str:
    match = re.search(pattern, read(name), re.MULTILINE)
    return match.group(1) if match else "<missing>"


def lock_version() -> str:
    packages = tomllib.loads(read("uv.lock")).get("package", [])
    return next((p["version"] for p in packages if p["name"] == "pressbed"), "<missing>")


def versions() -> dict[str, str]:
    return {
        "pyproject.toml": tomllib.loads(read("pyproject.toml"))["project"]["version"],
        "package.json": json.loads(read("package.json"))["version"],
        "uv.lock": lock_version(),
        "tailplan_cli.py CLI_VERSION": literal("tailplan_cli.py", r'^CLI_VERSION = "([^"]+)"'),
        "packages/server/src/cli.ts RELEASE": literal(
            "packages/server/src/cli.ts", r'^export const RELEASE = "([^"]+)"'
        ),
    }


def main() -> int:
    found = versions()
    if len(set(found.values())) == 1:
        print(f"release version {next(iter(found.values()))} agrees in {len(found)} files")
        return 0
    for name, version in found.items():
        print(f"{name}: {version}", file=sys.stderr)
    print("The release version must match in every file above.", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
