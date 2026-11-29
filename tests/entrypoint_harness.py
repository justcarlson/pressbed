"""Run `docker-entrypoint.sh` in a sandbox, without root or Docker.

The script fixes its runtime folder, user, group, and staging owner in four plain lines.
No environment variable can change them. The harness copies the script and rewrites those
four lines, then puts a fake `setpriv` first on PATH. The fake records its arguments and the
environment it would give to the command.
"""
from __future__ import annotations

import os
import re
import shlex
import subprocess
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SCRIPT = ROOT / "docker-entrypoint.sh"

PRODUCTION_CONSTANTS = {
    "RUNTIME_DIRECTORY": "/run/tailplan",
    "RUNTIME_UID": "10001",
    "RUNTIME_GID": "10001",
    "STAGING_OWNER": "0:0",
}

FAKE_SETPRIV = """#!/bin/sh
printf '%s\\n' "$@" > "$HARNESS_DIR/setpriv-args"
env > "$HARNESS_DIR/setpriv-env"
"""


def optional_suffixes(text: str | None = None) -> list[str]:
    """Return the `OPTIONAL_SUFFIXES` list of the script."""
    text = SCRIPT.read_text() if text is None else text
    match = re.search(r'^OPTIONAL_SUFFIXES="\n(.*?)"$', text, re.S | re.M)
    assert match, "OPTIONAL_SUFFIXES block not found"
    return match.group(1).split()


def constants(text: str | None = None) -> dict[str, str]:
    """Return the four fixed values, as written in the script."""
    text = SCRIPT.read_text() if text is None else text
    found = {}
    for name in PRODUCTION_CONSTANTS:
        match = re.search(rf"^{name}=(\S+)$", text, re.M)
        assert match, name
        found[name] = match.group(1)
    return found


@dataclass
class Run:
    returncode: int
    stdout: str
    stderr: str
    directory: Path
    runtime: Path
    uid: int
    gid: int

    @property
    def called(self) -> bool:
        return (self.directory / "setpriv-args").exists()

    @property
    def setpriv_args(self) -> list[str]:
        return (self.directory / "setpriv-args").read_text().splitlines()

    @property
    def environment(self) -> dict[str, str]:
        pairs = (self.directory / "setpriv-env").read_text().splitlines()
        return dict(line.split("=", 1) for line in pairs if "=" in line)


def sandbox_script(directory: Path) -> tuple[Path, Path]:
    """Write the rewritten script and a fake bin folder. Return (script, runtime folder)."""
    runtime = directory / "run-tailplan"
    owner = f"{os.getuid()}:{os.getgid()}"
    text = SCRIPT.read_text()
    replacements = {
        "RUNTIME_DIRECTORY": str(runtime),
        "RUNTIME_UID": str(os.getuid()),
        "RUNTIME_GID": str(os.getgid()),
        "STAGING_OWNER": owner,
    }
    for name, value in replacements.items():
        text, count = re.subn(rf"^{name}=\S+$", f"{name}={value}", text, flags=re.M)
        assert count == 1, name
    script = directory / "entrypoint.sh"
    script.write_text(text)
    script.chmod(0o755)
    fake_bin = directory / "bin"
    fake_bin.mkdir()
    setpriv = fake_bin / "setpriv"
    setpriv.write_text(FAKE_SETPRIV)
    setpriv.chmod(0o755)
    return script, runtime


def run_entrypoint(directory: Path, environ: dict[str, str], *command: str,
                   before: Callable[[Path], None] | None = None) -> Run:
    """Run the rewritten script with exactly `environ` and a minimal PATH.

    `before` gets the runtime folder path first, to plant files as an earlier start would.
    """
    script, runtime = sandbox_script(directory)
    if before is not None:
        before(runtime)
    env = {
        "PATH": f"{directory / 'bin'}:/usr/bin:/bin",
        "HARNESS_DIR": str(directory),
        **environ,
    }
    result = subprocess.run(
        ["/bin/sh", str(script), *command],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    return Run(result.returncode, result.stdout, result.stderr, directory, runtime,
               os.getuid(), os.getgid())


def secret(directory: Path, name: str, content: str = "s3cret-value\n", mode: int = 0o400) -> Path:
    path = directory / name
    path.write_text(content)
    path.chmod(mode)
    return path


def quote(values: list[str]) -> str:
    return " ".join(shlex.quote(value) for value in values)
