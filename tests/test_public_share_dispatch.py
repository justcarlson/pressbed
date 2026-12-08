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


def store_key(base_url: str, key: str, *, make_default: bool = True) -> None:
    cli.save_credentials(base_url, key, make_default=make_default)


def test_an_env_server_never_gets_the_default_servers_key(isolated, monkeypatch):
    record = install_fake(isolated, monkeypatch)
    store_key("https://default.example.test", KEY)
    monkeypatch.setenv("PRESSBED_BASE_URL", "https://other.example.test")
    for command in ("publish-public", "export-capsule"):
        assert cli.main([command, "draft1"]) == 7
        seen = json.loads(record.read_text())
        assert seen["key"] is None
        assert seen["base"] == "https://other.example.test"


def test_the_legacy_env_server_never_gets_the_default_servers_key(isolated, monkeypatch):
    record = install_fake(isolated, monkeypatch)
    store_key("https://default.example.test", KEY)
    monkeypatch.setenv("TAILPLAN_BASE_URL", "https://other.example.test")
    assert cli.main(["publish-public", "draft1"]) == 7
    assert json.loads(record.read_text())["key"] is None


def test_the_flag_server_beats_the_env_server_for_the_key(isolated, monkeypatch):
    record = install_fake(isolated, monkeypatch)
    store_key("https://default.example.test", "tp_default", make_default=True)
    store_key("https://flag.example.test", KEY, make_default=False)
    monkeypatch.setenv("PRESSBED_BASE_URL", "https://other.example.test")
    assert cli.main(["publish-public", "draft1", "--base-url=https://flag.example.test"]) == 7
    assert json.loads(record.read_text())["key"] == KEY


def test_the_last_repeated_base_url_picks_the_key(isolated, monkeypatch):
    record = install_fake(isolated, monkeypatch)
    store_key("https://a.example.test", "tp_a", make_default=False)
    store_key("https://b.example.test", KEY, make_default=False)
    arguments = [
        "publish-public", "draft1",
        "--base-url", "https://a.example.test",
        "--base-url", "https://b.example.test",
    ]
    assert cli.main(arguments) == 7
    seen = json.loads(record.read_text())
    assert (seen["key"], seen["base"]) == (KEY, "https://b.example.test")


def test_a_base_url_after_double_dash_is_not_an_option(isolated, monkeypatch):
    record = install_fake(isolated, monkeypatch)
    store_key("https://a.example.test", KEY, make_default=False)
    store_key("https://b.example.test", "tp_b", make_default=False)
    arguments = ["publish-public", "--base-url", "https://a.example.test", "--",
                 "--base-url", "https://b.example.test"]
    assert cli.main(arguments) == 7
    seen = json.loads(record.read_text())
    assert (seen["key"], seen["base"]) == (KEY, "https://a.example.test")


def test_the_env_key_is_not_sent_to_a_flag_server_on_another_origin(isolated, monkeypatch):
    record = install_fake(isolated, monkeypatch)
    monkeypatch.setenv("PRESSBED_API_KEY", "tp_env")
    monkeypatch.setenv("PRESSBED_BASE_URL", "https://a.example.test")
    arguments = [
        "publish-public", "draft1",
        "--base-url", "https://a.example.test",
        "--base-url", "https://b.example.test",
    ]
    assert cli.main(arguments) == 7
    seen = json.loads(record.read_text())
    assert seen["key"] is None
    assert seen["base"] == "https://b.example.test"


def test_publish_public_uses_the_stored_default_server_and_key(isolated, monkeypatch):
    record = install_fake(isolated, monkeypatch)
    store_key("https://default.example.test", KEY)
    assert cli.main(["publish-public", "draft1"]) == 7
    seen = json.loads(record.read_text())
    assert (seen["key"], seen["base"]) == (KEY, "https://default.example.test")


def test_export_capsule_gets_the_stored_key_for_its_server(isolated, monkeypatch):
    record = install_fake(isolated, monkeypatch)
    store_key("https://default.example.test", "tp_default")
    store_key("https://capsule.example.test", KEY, make_default=False)
    arguments = ["export-capsule", "draft1", "--base-url", "https://capsule.example.test"]
    assert cli.main(arguments) == 7
    seen = json.loads(record.read_text())
    assert (seen["key"], seen["base"]) == (KEY, "https://capsule.example.test")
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
