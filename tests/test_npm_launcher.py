"""Tests for the standalone Node command in `npm/bin/pressbed.mjs`."""
import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
COMMAND = ROOT / "npm" / "bin" / "pressbed.mjs"


def _real_node():
    """Resolve the real binary, since a version-manager shim may need the user's HOME."""
    found = shutil.which("node")
    if found is None:
        return None
    probe = subprocess.run([found, "-p", "process.execPath"], capture_output=True, text=True, timeout=60)
    return probe.stdout.strip() or found if probe.returncode == 0 else found


NODE = _real_node()

pytestmark = pytest.mark.skipif(NODE is None, reason="node is not installed")


def run_command(*args, home, path=None):
    """Run the bundle with a bare environment: no Python, no uv, only the node binary."""
    env = {"PATH": path if path is not None else str(Path(NODE).parent), "HOME": str(home)}
    return subprocess.run([NODE, str(COMMAND), *args], capture_output=True, text=True, env=env, timeout=120)


def test_package_json_shape():
    package = json.loads((ROOT / "package.json").read_text())
    assert package["type"] == "module"
    assert package["bin"] == {
        "pressbed": "./npm/bin/pressbed.mjs",
        "tailplan": "./npm/bin/pressbed.mjs",
        "tailplan-share": "./npm/bin/pressbed.mjs",
    }
    assert package["engines"] == {"node": ">=24"}
    assert not package.get("dependencies") and not package.get("scripts", {}).get("postinstall")
    for entry in package["files"]:
        assert (ROOT / entry).exists(), entry


def test_command_prints_the_package_version(tmp_path):
    version = json.loads((ROOT / "package.json").read_text())["version"]
    result = run_command("--version", home=tmp_path)
    assert result.returncode == 0, result.stderr
    assert result.stdout == f"pressbed {version}\n"


def test_command_needs_no_python_on_the_path(tmp_path):
    empty = tmp_path / "empty"
    empty.mkdir()
    result = run_command("init", str(tmp_path / "pod"), "--mode", "local", "--json", home=tmp_path, path=str(empty))
    assert result.returncode == 0, result.stderr
    assert json.loads(result.stdout)["ok"] is True
    assert (tmp_path / "pod" / "compose.yaml").is_file()


def test_command_passes_exit_codes_through(tmp_path):
    bad = run_command("init", str(tmp_path / "stack"), "--hostname", "Bad Name", home=tmp_path)
    assert bad.returncode == 1 and "hostname" in bad.stderr
    usage = run_command("--no-such-option", home=tmp_path)
    assert usage.returncode == 2
