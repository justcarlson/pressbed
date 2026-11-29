"""Tests for pressbed connect, credentials, skill install and the single-source CLI."""
import ast
import json
import os
import stat
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

import tailplan_cli as cli  # canonical module; pressbed_cli re-exports it

ROOT = Path(__file__).resolve().parents[1]
KEY = "tp_" + "a1" * 24


class FakePressbed:
    """A tiny Pressbed stand-in that serves the connect endpoints."""

    def __init__(self, me=None, healthy=True):
        self.requests = []
        self.me = me if me is not None else {
            "ok": True, "accountName": "Ada", "defaultWorkspace": "team", "apiKeyId": "key-1",
            "workspaces": [{"name": "team", "role": "editor"}, {"name": "docs", "role": "viewer"}],
        }
        self.healthy = healthy
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def reply(self, status, payload):
                body = json.dumps(payload).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def body(self):
                length = int(self.headers.get("Content-Length") or 0)
                return json.loads(self.rfile.read(length) or b"{}")

            def do_GET(self):
                outer.requests.append(("GET", self.path, self.headers.get("Authorization")))
                if self.path == "/healthz":
                    return self.reply(200 if outer.healthy else 503, {"ok": outer.healthy})
                if self.path == "/api/me":
                    if self.headers.get("Authorization") != "Bearer " + KEY:
                        return self.reply(401, {"ok": False})
                    return self.reply(200, outer.me)
                return self.reply(404, {})

            def do_POST(self):
                payload = self.body()
                outer.requests.append(("POST", self.path, payload))
                if self.path == "/api/auth/cli/poll":
                    if payload.get("deviceCode") == "GOOD-CODE":
                        return self.reply(200, {"status": "approved", "apiKey": KEY, "keyId": "key-1"})
                    return self.reply(410, {"status": "expired"})
                return self.reply(404, {})

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = "http://127.0.0.1:%d" % self.httpd.server_address[1]
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *exc):
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join()


@pytest.fixture
def home(tmp_path, monkeypatch):
    folder = tmp_path / "home"
    folder.mkdir()
    monkeypatch.setenv("HOME", str(folder))
    monkeypatch.setenv("USERPROFILE", str(folder))
    for name in ("TAILPLAN_API_KEY", "TAILPLAN_TOKEN_FILE", "TAILPLAN_BASE_URL",
                 "PRESSBED_API_KEY", "PRESSBED_TOKEN_FILE", "PRESSBED_BASE_URL"):
        monkeypatch.delenv(name, raising=False)
    return folder


def run_connect(capsys, *args):
    code = cli.main(["connect", *args])
    captured = capsys.readouterr()
    return code, captured.out, captured.err


def test_connect_code_saves_key_without_printing_it(home, capsys):
    with FakePressbed() as server:
        code, out, err = run_connect(capsys, server.url, "--code", "GOOD-CODE", "--allow-insecure-http",
                                     "--client-name", "laptop")
    assert code == 0, err
    assert KEY not in out + err
    assert "Ada" in out and "team" in out
    assert "docs" not in out.split("Publish workspaces:")[1].splitlines()[0]
    poll = next(r for r in server.requests if r[1] == "/api/auth/cli/poll")
    assert poll[2] == {"deviceCode": "GOOD-CODE", "clientName": "laptop"}
    saved = json.loads((home / ".pressbed" / "credentials.json").read_text())
    assert saved["version"] == 1 and saved["defaultBaseUrl"] == server.url
    entry = saved["origins"][server.url]
    assert entry["apiKey"] == KEY and entry["keyId"] == "key-1"
    assert entry["accountName"] == "Ada" and entry["defaultWorkspace"] == "team" and entry["updatedAt"]
    if os.name == "posix":
        assert stat.S_IMODE((home / ".pressbed" / "credentials.json").stat().st_mode) == 0o600
        assert stat.S_IMODE((home / ".pressbed" / "token").stat().st_mode) == 0o600
    assert (home / ".pressbed" / "token").read_text().strip() == KEY
    assert server.url in (home / ".pressbed" / "env").read_text()


def test_connect_installs_skill_into_present_agent_folders(home, capsys):
    (home / ".claude").mkdir()
    (home / ".cursor").mkdir()
    with FakePressbed() as server:
        code, out, err = run_connect(capsys, server.url, "--code", "GOOD-CODE", "--allow-insecure-http")
    assert code == 0, err
    expected = (ROOT / "skills" / "pressbed" / "SKILL.md").read_text(encoding="utf-8")
    for folder in (".agents", ".claude", ".cursor"):
        assert (home / folder / "skills" / "pressbed" / "SKILL.md").read_text(encoding="utf-8") == expected
    assert not (home / ".codex").exists()


def test_connect_no_skill_skips_skill(home, capsys):
    with FakePressbed() as server:
        code, _out, err = run_connect(capsys, server.url, "--code", "GOOD-CODE", "--allow-insecure-http",
                                      "--no-skill")
    assert code == 0, err
    assert not (home / ".agents").exists()


def test_connect_protects_ssh_skill_unless_replace_ssh(home, capsys):
    target = home / ".agents" / "skills" / "pressbed" / "SKILL.md"
    target.parent.mkdir(parents=True)
    target.write_text("Run tailplan-share-remote through SSH.\n", encoding="utf-8")
    with FakePressbed() as server:
        code, out, err = run_connect(capsys, server.url, "--code", "GOOD-CODE", "--allow-insecure-http")
        assert code == 0, err
        assert target.read_text() == "Run tailplan-share-remote through SSH.\n"
        assert "--replace-ssh" in out
        code, out, err = run_connect(capsys, server.url, "--code", "GOOD-CODE", "--allow-insecure-http",
                                     "--replace-ssh")
    assert code == 0, err
    assert "tailplan-share-remote" not in target.read_text()


def test_connect_unreachable_server_prints_share_hint(home, capsys):
    with FakePressbed() as server:
        url = server.url
    code, out, err = run_connect(capsys, url, "--code", "GOOD-CODE", "--allow-insecure-http")
    assert code != 0
    assert (f"Cannot reach {url}. Accept the Tailscale share invite and run this on a machine "
            "connected to Tailscale.") in err
    assert not (home / ".pressbed").exists()


def test_connect_unhealthy_server_fails_before_exchanging_code(home, capsys):
    with FakePressbed(healthy=False) as server:
        code, _out, err = run_connect(capsys, server.url, "--code", "GOOD-CODE", "--allow-insecure-http")
    assert code != 0 and "not a Pressbed server" in err
    assert not any(r[1] == "/api/auth/cli/poll" for r in server.requests)


@pytest.mark.parametrize("url,flags", [
    ("http://plans.example.test", ["--allow-insecure-http"]),
    ("http://127.0.0.1:9", []),
    ("ftp://plans.example.test", []),
])
def test_connect_rejects_insecure_urls(home, capsys, url, flags):
    code, _out, err = run_connect(capsys, url, "--code", "x", *flags)
    assert code != 0 and err.strip()
    assert not (home / ".pressbed").exists()


def test_connect_rejects_bad_code(home, capsys):
    with FakePressbed() as server:
        code, out, err = run_connect(capsys, server.url, "--code", "BAD", "--allow-insecure-http")
    assert code != 0 and "expired" in err
    assert not (home / ".pressbed" / "credentials.json").exists()


def test_connect_warns_when_account_cannot_publish(home, capsys):
    me = {"ok": True, "accountName": "Viewer", "defaultWorkspace": "docs", "canPublish": False,
          "workspaces": [{"name": "docs", "role": "viewer"}]}
    with FakePressbed(me=me) as server:
        code, out, err = run_connect(capsys, server.url, "--code", "GOOD-CODE", "--allow-insecure-http",
                                     "--no-skill", "--json")
    assert code == 0, err
    result = json.loads(out)
    assert result["canPublish"] is False and result["warnings"]
    assert KEY not in out + err


@pytest.mark.parametrize("reply", [
    (302, {}), (200, {"apiKey": 123}), (200, {"apiKey": "tp_a\r\nb"}),
])
def test_connect_rejects_redirect_and_malformed_key(home, capsys, monkeypatch, reply):
    def fake(base, path, **kwargs):
        return (200, {"ok": True}) if path == "/healthz" else reply
    monkeypatch.setattr(cli, "_http_json", fake)
    code, out, err = run_connect(capsys, "http://127.0.0.1:9", "--code", "X", "--allow-insecure-http")
    assert code == 1 and "pressbed connect" in err and "Traceback" not in err
    assert not (home / ".pressbed" / "credentials.json").exists()


def test_connect_network_error_during_exchange_prints_hint(home, capsys, monkeypatch):
    def fake(base, path, **kwargs):
        if path == "/healthz":
            return 200, {"ok": True}
        raise cli.urllib.error.URLError("dropped")
    monkeypatch.setattr(cli, "_http_json", fake)
    code, out, err = run_connect(capsys, "http://127.0.0.1:9", "--code", "X", "--allow-insecure-http")
    assert code == 1 and "Tailscale" in err and "Could not save" not in err


def test_device_login_rejects_incomplete_start(tmp_path):
    with (tmp_path / "err").open("w") as sink:
        with pytest.raises(cli.ConfigurationFailure):
            cli.device_login(lambda *a, **k: {"ok": True}, "http://x", client_name="n", stderr=sink)


def test_skill_install_skips_symlinked_parent(tmp_path, capsys):
    real = tmp_path / "real"
    real.mkdir()
    (tmp_path / "skills").mkdir()
    (tmp_path / "skills" / "pressbed").symlink_to(real, target_is_directory=True)
    results = cli.install_skill_files([tmp_path / "skills" / "pressbed" / "SKILL.md"])
    assert results[0]["status"] == "skipped" and not (real / "SKILL.md").exists()


def test_connect_json_hides_key(home, capsys):
    with FakePressbed() as server:
        code, out, err = run_connect(capsys, server.url, "--code", "GOOD-CODE", "--allow-insecure-http",
                                     "--no-skill", "--json")
    assert code == 0, err
    result = json.loads(out)
    assert result["publishWorkspaces"] == ["team"] and result["accountName"] == "Ada"
    assert KEY not in out + err


def test_skill_install_dir_and_ssh_protection(tmp_path, capsys):
    code = cli.main(["skill", "install", "--dir", str(tmp_path), "--json"])
    assert code == 0
    installed = tmp_path / "pressbed" / "SKILL.md"
    assert installed.read_text(encoding="utf-8") == (ROOT / "skills/pressbed/SKILL.md").read_text(encoding="utf-8")
    assert json.loads(capsys.readouterr().out)["skills"][0]["status"] == "installed"
    installed.write_text("see install-client.sh\n", encoding="utf-8")
    assert cli.main(["skill", "install", "--dir", str(tmp_path)]) == 0
    assert installed.read_text() == "see install-client.sh\n"
    assert "--replace-ssh" in capsys.readouterr().out
    assert cli.main(["skill", "install", "--dir", str(tmp_path), "--replace-ssh"]) == 0
    assert "install-client.sh" not in installed.read_text()


def test_shipped_skill_is_not_an_ssh_skill():
    text = (ROOT / "skills/pressbed/SKILL.md").read_text(encoding="utf-8")
    assert not any(marker in text for marker in cli.SSH_SKILL_MARKERS)
    assert "pressbed connect" in text and "pressbed upload" in text


class TestCredentialOrder:
    def test_env_beats_file_beats_legacy(self, home, monkeypatch):
        state = home / ".tailplan"
        state.mkdir()
        (state / "token").write_text("legacy-key\n")
        (state / "env").write_text("TAILPLAN_BASE_URL=https://legacy.example.test\n")
        assert cli.lookup_api_key("https://legacy.example.test") == "legacy-key"
        assert cli.default_base_url() == "https://legacy.example.test"
        cli.save_credentials("https://plans.example.test", "tp_file", make_default=False)
        assert cli.lookup_api_key("https://plans.example.test") == "tp_file"
        assert cli.lookup_api_key("https://legacy.example.test") == "legacy-key"
        monkeypatch.setenv("TAILPLAN_API_KEY", "tp_env")
        assert cli.lookup_api_key("https://plans.example.test") == "tp_env"

    def test_origins_are_kept_apart_and_default_is_mirrored(self, home):
        cli.save_credentials("https://one.example.test/", "tp_one", account_name="One")
        cli.save_credentials("https://two.example.test", "tp_two")
        document = cli.read_credentials()
        assert set(document["origins"]) == {"https://one.example.test", "https://two.example.test"}
        assert document["defaultBaseUrl"] == "https://two.example.test"
        assert cli.lookup_api_key("https://one.example.test/path") == "tp_one"
        assert (home / ".pressbed" / "token").read_text().strip() == "tp_two"
        assert cli.default_base_url() == "https://two.example.test"

    def test_key_is_never_sent_to_an_unconnected_origin(self, home):
        cli.save_credentials("https://work.example.test", "tp_work")
        with pytest.raises(cli.MissingToken):
            cli.lookup_api_key("https://other.example.test")
        assert cli.lookup_api_key("https://work.example.test") == "tp_work"

    def test_mirror_keeps_server_settings_and_unsafe_urls_out(self, home, monkeypatch):
        state = home / ".tailplan"
        state.mkdir()
        (state / "env").write_text("TAILPLAN_DATA_DIR=/srv/tailplan\n")
        (state / "token").write_text("server-upload-token\n")
        cli.save_credentials("https://one.example.test", "tp_one")
        assert (state / "env").read_text() == "TAILPLAN_DATA_DIR=/srv/tailplan\n"
        assert (state / "token").read_text().strip() == "server-upload-token"
        assert cli.lookup_api_key("https://one.example.test") == "tp_one"

    def test_mirror_skips_url_with_shell_characters(self, home):
        cli.save_credentials("https://one.example.test/$(id)", "tp_one")
        assert not (home / ".pressbed" / "env").exists()

    def test_explicit_token_file_receives_the_saved_key(self, home, monkeypatch, tmp_path):
        separate = tmp_path / "separate-token"
        separate.write_text("old\n")
        monkeypatch.setenv("TAILPLAN_TOKEN_FILE", str(separate))
        cli.save_credentials("https://one.example.test", "tp_one")
        assert separate.read_text() == "tp_one\n"
        assert cli.lookup_api_key("https://one.example.test") == "tp_one"
        assert not (home / ".pressbed" / "token").exists()
        if os.name == "posix":
            assert stat.S_IMODE(separate.stat().st_mode) == 0o600

    def test_connect_with_explicit_token_file_updates_it(self, home, monkeypatch, tmp_path, capsys):
        separate = tmp_path / "separate-token"
        monkeypatch.setenv("TAILPLAN_TOKEN_FILE", str(separate))
        with FakePressbed() as server:
            code, out, err = run_connect(capsys, server.url, "--code", "GOOD-CODE", "--allow-insecure-http")
        assert code == 0, err
        assert separate.read_text() == KEY + "\n"
        assert KEY not in out + err

    def test_auth_set_with_explicit_token_file_updates_it(self, home, monkeypatch, tmp_path, capsys):
        separate = tmp_path / "separate-token"
        separate.write_text("stale\n")
        monkeypatch.setenv("TAILPLAN_TOKEN_FILE", str(separate))
        with FakePressbed() as server:
            code = cli.main(["auth", "set", KEY, "--base-url", server.url, "--json"])
        capsys.readouterr()
        assert code == 0
        assert separate.read_text() == KEY + "\n"

    def test_logout_of_another_origin_keeps_default_mirror(self, home, capsys):
        cli.save_credentials("https://a.example.test", "tp_a")
        cli.save_credentials("https://b.example.test", "tp_b")
        cli.remove_credentials("https://a.example.test")
        assert (home / ".pressbed" / "token").read_text().strip() == "tp_b"
        cli.remove_credentials("https://b.example.test")
        assert not (home / ".pressbed" / "token").exists()
        assert not (home / ".pressbed" / "env").exists()
        assert cli.read_credentials()["defaultBaseUrl"] == ""

    def test_damaged_file_reads_as_empty(self, home):
        state = home / ".tailplan"
        state.mkdir()
        (state / "credentials.json").write_text("{not json")
        assert cli.read_credentials()["origins"] == {}


def test_python_39_syntax_for_cli_and_ui():
    paths = [ROOT / "pressbed_cli.py", ROOT / "tailplan_cli.py", ROOT / "pressbed_brand.py", *sorted((ROOT / "tailplan_ui").rglob("*.py"))]
    assert len(paths) > 2
    for path in paths:
        ast.parse(path.read_text(encoding="utf-8"), filename=str(path), feature_version=(3, 9))


def test_cli_guards_posix_only_calls():
    tree = ast.parse((ROOT / "tailplan_cli.py").read_text(encoding="utf-8"))
    names = {node.func.attr for node in ast.walk(tree)
             if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
             and isinstance(node.func.value, ast.Name) and node.func.value.id == "os"}
    source = (ROOT / "tailplan_cli.py").read_text(encoding="utf-8")
    assert "msvcrt" in source and "fcntl" in source
    helper = {node.name for node in tree.body if isinstance(node, ast.FunctionDef)}
    assert {"_fchmod", "_fsync_dir", "_lock_exclusive"} <= helper
    assert "fchmod" in names  # only inside the guarded helper
    guarded = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "_fchmod")
    assert "fchmod" in ast.dump(guarded)
    for node in tree.body:
        if isinstance(node, ast.FunctionDef) and node.name != "_fchmod":
            calls = [n for n in ast.walk(node) if isinstance(n, ast.Attribute) and n.attr == "fchmod"]
            assert not calls, node.name


@pytest.mark.parametrize("entry", ["tailplan", "tailplan-share"])
def test_shims_run_from_checkout(entry):
    result = subprocess.run([sys.executable, str(ROOT / "bin" / entry), "--version"],
                            capture_output=True, text=True, timeout=60)
    assert result.returncode == 0 and result.stdout.startswith("pressbed ")


def test_shim_is_thin():
    for entry in ("tailplan", "tailplan-share"):
        assert len((ROOT / "bin" / entry).read_text().splitlines()) < 60


def test_pressbed_cli_reexports_the_canonical_main():
    import pressbed_cli
    assert pressbed_cli.main is cli.main


@pytest.mark.parametrize("entry,notices", [("pressbed", 0), ("tailplan", 1), ("tailplan-share", 1)])
def test_legacy_shims_print_one_deprecation_notice_on_stderr(entry, notices):
    result = subprocess.run([sys.executable, str(ROOT / "bin" / entry), "--version"],
                            capture_output=True, text=True, timeout=60)
    assert result.returncode == 0 and result.stdout.startswith("pressbed ")
    assert result.stderr.count("deprecated; use pressbed") == notices
