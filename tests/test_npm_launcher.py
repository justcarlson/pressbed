"""Tests for the zero-dependency Node launcher."""
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
LAUNCHER = ROOT / "npm" / "bin" / "tailplan.mjs"

def _real_node():
    """Resolve the real binary, since a version-manager shim may need the user's HOME."""
    found = shutil.which("node")
    if found is None:
        return None
    probe = subprocess.run([found, "-p", "process.execPath"], capture_output=True, text=True, timeout=60)
    return probe.stdout.strip() or found if probe.returncode == 0 else found


NODE = _real_node()

pytestmark = pytest.mark.skipif(NODE is None, reason="node is not installed")


def run_launcher(*args, env=None, home=None):
    merged = {k: v for k, v in os.environ.items() if k != "PYTHONPATH"}
    if home is not None:
        merged["HOME"] = str(home)
        merged["USERPROFILE"] = str(home)
    merged.update(env or {})
    return subprocess.run([NODE, str(LAUNCHER), *args], capture_output=True, text=True, env=merged,
                          timeout=120)


def test_package_json_shape():
    package = json.loads((ROOT / "package.json").read_text())
    assert package["type"] == "module"
    assert package["bin"] == {"tailplan": "./npm/bin/tailplan.mjs", "tailplan-share": "./npm/bin/tailplan.mjs"}
    assert not package.get("dependencies") and not package.get("scripts", {}).get("postinstall")
    for entry in package["files"]:
        assert (ROOT / entry).exists(), entry


def test_launcher_runs_version():
    result = run_launcher("--version")
    assert result.returncode == 0, result.stderr
    assert result.stdout.startswith("tailplan ")


def test_launcher_passes_arguments_and_exit_code(tmp_path):
    result = run_launcher("init", str(tmp_path / "stack"), "--hostname", "Bad Name", home=tmp_path)
    assert result.returncode == 1 and "hostname" in result.stderr
    result = run_launcher("init", str(tmp_path / "stack"), "--json", home=tmp_path)
    assert result.returncode == 0 and json.loads(result.stdout)["ok"] is True


def test_launcher_without_python_or_uv_exits_69(tmp_path):
    empty = tmp_path / "empty"
    empty.mkdir()
    result = subprocess.run([NODE, str(LAUNCHER), "--version"], capture_output=True, text=True,
                            env={"PATH": str(empty), "HOME": str(tmp_path)}, timeout=60)
    assert result.returncode == 69
    assert "Python 3.9+ or uv is required. Install uv: https://docs.astral.sh/uv/" in result.stderr


@pytest.mark.skipif(os.name != "posix", reason="shell stubs")
def test_launcher_skips_old_python_and_uses_uv(tmp_path):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    old = bin_dir / "python3"
    old.write_text("#!/bin/sh\necho 3.8\n")
    old.chmod(0o755)
    log = tmp_path / "uv.log"
    uv = bin_dir / "uv"
    uv.write_text(f'#!/bin/sh\necho "$@" > "{log}"\nexit 0\n')
    uv.chmod(0o755)
    result = subprocess.run([NODE, str(LAUNCHER), "connect", "https://x.example.test"],
                            capture_output=True, text=True,
                            env={"PATH": str(bin_dir) + os.pathsep + str(Path(NODE).parent),
                                 "HOME": str(tmp_path)}, timeout=60)
    assert result.returncode == 0, result.stderr
    arguments = log.read_text().split()
    assert arguments[:5] == ["run", "--no-project", "--python", "3.11", str(ROOT / "tailplan_cli.py")]
    assert arguments[5:] == ["connect", "https://x.example.test"]


@pytest.mark.skipif(os.name != "posix", reason="shell stubs")
def test_launcher_finds_newer_python_later_on_path(tmp_path):
    old_dir, new_dir = tmp_path / "old", tmp_path / "new"
    for folder, version in ((old_dir, "3.8"), (new_dir, "3.12")):
        folder.mkdir()
        stub = folder / "python3"
        stub.write_text('#!/bin/sh\nif [ "$1" = "-c" ]; then printf %s; exit 0; fi\necho ran-%s\n' % (version, version))
        stub.chmod(0o755)
    result = subprocess.run([NODE, str(LAUNCHER), "x"], capture_output=True, text=True,
                            env={"PATH": os.pathsep.join([str(old_dir), str(new_dir), str(Path(NODE).parent)]),
                                 "HOME": str(tmp_path)}, timeout=60)
    assert result.returncode == 0 and result.stdout.strip() == "ran-3.12", result.stderr


@pytest.mark.skipif(os.name != "posix", reason="shell stubs")
def test_launcher_sets_pythonpath_to_package_root(tmp_path):
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    probe = bin_dir / "python3"
    probe.write_text(
        "#!/bin/sh\n"
        'if [ "$1" = "-c" ]; then printf 3.12; exit 0; fi\n'
        'echo "$PYTHONPATH"\n')
    probe.chmod(0o755)
    result = subprocess.run([NODE, str(LAUNCHER), "x"], capture_output=True, text=True,
                            env={"PATH": str(bin_dir) + os.pathsep + str(Path(NODE).parent),
                                 "HOME": str(tmp_path)}, timeout=60)
    assert result.returncode == 0, result.stderr
    assert result.stdout.strip().split(os.pathsep)[0] == str(ROOT)


def test_launcher_source_skips_windows_store_stub():
    text = LAUNCHER.read_text()
    assert "WindowsApps" in text and "py" in text and "-3" in text
