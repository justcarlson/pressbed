"""The public-share subcommands hand off to the `pressbed-public` program on PATH."""
import json
import stat
import sys
from pathlib import Path

import pytest

import tailplan_cli as cli

COMMANDS = ["publish-public", "revoke-public", "sweep-expired", "open", "export-capsule", "list-public"]
KEY = "tp_" + "b2" * 24

# A stand-in program: it records its arguments, its two settings and its stdin, then exits 7.
FAKE_PROGRAM = """#!{python}
import json, os, sys
record = {{
    "argv": sys.argv[1:],
    "base": os.environ.get("PRESSBED_BASE_URL"),
    "key": os.environ.get("PRESSBED_API_KEY"),
}}
open(os.environ["RECORD_PATH"], "w").write(json.dumps(record))
sys.exit(7)
"""


@pytest.fixture
def isolated(tmp_path, monkeypatch):
    """An empty PATH, an empty home and no Pressbed settings."""
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    monkeypatch.setenv("PATH", str(tmp_path / "empty-bin"))
    for name in ("PRESSBED_API_KEY", "TAILPLAN_API_KEY", "PRESSBED_BASE_URL", "TAILPLAN_BASE_URL",
                 "PRESSBED_TOKEN_FILE", "TAILPLAN_TOKEN_FILE", "PRESSBED_HOME", "TAILPLAN_HOME"):
        monkeypatch.delenv(name, raising=False)
    return tmp_path


def install_fake(tmp_path: Path, monkeypatch) -> Path:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    program = bin_dir / "pressbed-public"
    program.write_text(FAKE_PROGRAM.format(python=sys.executable), encoding="utf-8")
    program.chmod(program.stat().st_mode | stat.S_IXUSR)
    record = tmp_path / "record.json"
    monkeypatch.setenv("RECORD_PATH", str(record))
    monkeypatch.setenv("PATH", str(bin_dir))
    return record


@pytest.mark.parametrize("command", COMMANDS)
def test_missing_program_exits_69_with_a_clear_message(isolated, capsys, command):
    assert cli.main([command, "--help"]) == 69
    error = capsys.readouterr().err
    assert "pressbed-public" in error
    assert "not on PATH" in error


@pytest.mark.parametrize("command", COMMANDS)
def test_each_command_passes_its_arguments_and_exit_code_through(isolated, monkeypatch, command):
    record = install_fake(isolated, monkeypatch)
    arguments = [command, "plan.html", "--json", "--ttl", "7d"]
    assert cli.main(arguments) == 7
    assert json.loads(record.read_text())["argv"] == arguments


def test_publish_public_passes_key_and_server_in_the_environment_only(isolated, monkeypatch):
    record = install_fake(isolated, monkeypatch)
    monkeypatch.setenv("PRESSBED_API_KEY", KEY)
    monkeypatch.setenv("PRESSBED_BASE_URL", "https://pressbed.example.test")
    arguments = ["publish-public", "plan.html", "--i-approve-public-sharing"]
    assert cli.main(arguments) == 7
    seen = json.loads(record.read_text())
    assert seen["argv"] == arguments
    assert KEY not in " ".join(seen["argv"])
    assert (seen["key"], seen["base"]) == (KEY, "https://pressbed.example.test")


def test_publish_public_takes_the_key_from_the_stored_credentials(isolated, monkeypatch):
    record = install_fake(isolated, monkeypatch)
    token = isolated / "token"
    token.write_text(KEY + "\n", encoding="utf-8")
    token.chmod(0o600)
    monkeypatch.setenv("PRESSBED_TOKEN_FILE", str(token))
    arguments = ["publish-public", "draft1", "--base-url", "https://pressbed.example.test"]
    assert cli.main(arguments) == 7
    seen = json.loads(record.read_text())
    assert seen["key"] == KEY
    assert seen["base"] == "https://pressbed.example.test"
    assert KEY not in " ".join(seen["argv"])


def test_other_commands_never_receive_the_api_key(isolated, monkeypatch):
    record = install_fake(isolated, monkeypatch)
    token =isolated / "token"
    token.write_text(KEY + "\n", encoding="utf-8")
    token.chmod(0o600)
    monkeypatch.setenv("PRESSBED_TOKEN_FILE", str(token))
    assert cli.main(["sweep-expired", "--json"]) == 7
    assert json.loads(record.read_text())["key"] is None


def test_publish_public_without_any_key_still_runs_the_program(isolated, monkeypatch):
    record = install_fake(isolated, monkeypatch)
    assert cli.main(["publish-public", "plan.html"]) == 7
    assert json.loads(record.read_text())["key"] is None


def test_help_lists_the_public_share_commands(isolated, capsys):
    with pytest.raises(SystemExit):
        cli.main(["--help"])
    output = capsys.readouterr().out
    for command in COMMANDS:
        assert command in output
