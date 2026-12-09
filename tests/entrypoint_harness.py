"""Run `docker-entrypoint.sh` in a sandbox, without root or Docker.

The script fixes five values in five plain lines: the runtime folder, user, group, staging owner
and default token file. No environment variable can change them. The harness copies the script and
rewrites those five lines. Then it puts fakes first on PATH:

- `setpriv` records its arguments and the environment it would give to the command.
- `id` answers `-u` with root (the default) or with a non-root user id. Both modes then run in a
  test that is not root.
- `pressbed-server` records its arguments and its environment. The non-root mode needs it, because
  there the script starts the command itself.
"""
from __future__ import annotations

import os
import re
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
    "DEFAULT_TOKEN_FILE": "/run/secrets/tailplan_upload_token",
}

FAKE_SETPRIV = """#!/bin/sh
printf '%s\\n' "$@" > "$HARNESS_DIR/setpriv-args"
env > "$HARNESS_DIR/setpriv-env"
"""

FAKE_COMMAND = """#!/bin/sh
printf '%s\\n' "$@" > "$HARNESS_DIR/command-args"
env > "$HARNESS_DIR/command-env"
"""

FAKE_ID = """#!/bin/sh
if [ "$1" = "-u" ]; then
    echo "${HARNESS_FAKE_UID:-0}"
else
    exec /usr/bin/id "$@"
fi
"""


def constants(text: str | None = None) -> dict[str, str]:
    """Return the fixed values, as written in the script."""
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
        """True when the script dropped privileges through `setpriv`."""
        return (self.directory / "setpriv-args").exists()

    @property
    def ran(self) -> bool:
        """True when the script started the command itself, as a non-root user."""
        return (self.directory / "command-args").exists()

    @property
    def started(self) -> bool:
        return self.called or self.ran

    @property
    def setpriv_args(self) -> list[str]:
        return (self.directory / "setpriv-args").read_text().splitlines()

    @property
    def command_args(self) -> list[str]:
        return (self.directory / "command-args").read_text().splitlines()

    @property
    def environment(self) -> dict[str, str]:
        name = "setpriv-env" if self.called else "command-env"
        pairs = (self.directory / name).read_text().splitlines()
        return dict(line.split("=", 1) for line in pairs if "=" in line)


def sandbox_script(directory: Path, default_token: Path | None = None) -> tuple[Path, Path]:
    """Write the rewritten script and a fake bin folder. Return (script, runtime folder).

    `default_token` replaces the default secret path. With none, it points at a file that does not
    exist, so no test depends on the real `/run/secrets`.
    """
    runtime = directory / "run-tailplan"
    owner = f"{os.getuid()}:{os.getgid()}"
    text = SCRIPT.read_text()
    replacements = {
        "RUNTIME_DIRECTORY": str(runtime),
        "RUNTIME_UID": str(os.getuid()),
        "RUNTIME_GID": str(os.getgid()),
        "STAGING_OWNER": owner,
        "DEFAULT_TOKEN_FILE": str(default_token or directory / "no-default-token"),
    }
    for name, value in replacements.items():
        text, count = re.subn(rf"^{name}=\S+$", f"{name}={value}", text, flags=re.M)
        assert count == 1, name
    script = directory / "entrypoint.sh"
    script.write_text(text)
    script.chmod(0o755)
    fake_bin = directory / "bin"
    fake_bin.mkdir()
    for name, body in (("setpriv", FAKE_SETPRIV), ("id", FAKE_ID), ("pressbed-server", FAKE_COMMAND)):
        fake = fake_bin / name
        fake.write_text(body)
        fake.chmod(0o755)
    return script, runtime


def run_entrypoint(directory: Path, environ: dict[str, str], *command: str,
                   before: Callable[[Path], None] | None = None,
                   as_root: bool = True, default_token: Path | None = None) -> Run:
    """Run the rewritten script with exactly `environ` and a minimal PATH.

    `before` gets the runtime folder path first, to plant files as an earlier start would.
    `as_root` picks the mode: the fake `id` says root (staging and `setpriv`) or a runtime user.
    """
    script, runtime = sandbox_script(directory, default_token)
    if before is not None:
        before(runtime)
    env = {
        "PATH": f"{directory / 'bin'}:/usr/bin:/bin",
        "HARNESS_DIR": str(directory),
        "HARNESS_FAKE_UID": "0" if as_root else "10001",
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
