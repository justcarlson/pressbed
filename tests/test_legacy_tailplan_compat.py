"""Legacy Tailplan installs must keep working under the Pressbed server.

Each test boots the real server in a subprocess. The env fallback, the database choice
and the cookie, key and header names then run through the production code path.
"""
from __future__ import annotations

import hashlib
import hmac
import importlib.machinery
import importlib.util
import json
import os
import re
import socket
import subprocess
import sys
import time
from contextlib import contextmanager
from http.client import HTTPConnection
from pathlib import Path
from unittest.mock import patch

import pytest

import pressbed_brand
import tailplan_server as server
from entrypoint_harness import run_entrypoint

ROOT = Path(__file__).resolve().parents[1]
GUARD = ROOT / "bin" / "tailplan-publish-guard"
TOKEN = "bootstrap-compat-token"
LEGACY_UI_PAGE = (
    '<!doctype html><html><head><meta name="tailplan-ui" content="1"><title>Legacy</title></head>'
    '<body><main data-slot="doc-header"><h1>Legacy</h1></main></body></html>'
)
FRESH_UI_PAGE = LEGACY_UI_PAGE.replace("tailplan-ui", "pressbed-ui").replace("Legacy", "Fresh")


def free_port() -> int:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def clean_environment() -> dict[str, str]:
    environment = {key: value for key, value in os.environ.items()
                   if not key.startswith(("TAILPLAN_", "PRESSBED_"))}
    environment["PYTHONPATH"] = str(ROOT)
    environment["PYTHONDONTWRITEBYTECODE"] = "1"
    return environment


def make_legacy_data_dir(root: Path) -> tuple[Path, str]:
    """Build a data dir that only holds tailplan.db and a tp_ key."""
    data = root / "data"
    store = server.Store(data)
    with patch.object(pressbed_brand, "API_KEY_PREFIX", pressbed_brand.LEGACY_API_KEY_PREFIX):
        token = store.create_key("local", "Legacy key")["token"]
    for path in list(data.glob(pressbed_brand.DB_FILENAME + "*")):
        path.rename(data / path.name.replace(pressbed_brand.DB_FILENAME, pressbed_brand.LEGACY_DB_FILENAME, 1))
    assert (data / "tailplan.db").exists() and not list(data.glob("pressbed.db*"))
    return data, token


@contextmanager
def running_server(root: Path, data: Path, prefix: str):
    """Start the server with only `prefix` env names, and yield (port, process)."""
    port = free_port()
    token_file = root / "token"
    token_file.write_text(TOKEN + "\n")
    environment = clean_environment()
    environment.update({
        f"{prefix}HOST": "127.0.0.1", f"{prefix}PORT": str(port), f"{prefix}DATA_DIR": str(data),
        f"{prefix}TOKEN_FILE": str(token_file), f"{prefix}BASE_URL": f"http://127.0.0.1:{port}",
    })
    process = subprocess.Popen([sys.executable, str(ROOT / "tailplan_server.py")], env=environment,
                               stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    try:
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            if process.poll() is not None:
                raise AssertionError(f"server exited early: {process.stderr.read()}")
            try:
                with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                    break
            except OSError:
                time.sleep(0.05)
        else:
            raise AssertionError("server did not start")
        yield port, process
    finally:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
        for stream in (process.stdout, process.stderr):
            if stream:
                stream.close()


def request(port: int, path: str, method: str = "GET", payload=None, *, token: str | None = None,
            headers: dict[str, str] | None = None):
    request_headers = dict(headers or {})
    if token:
        request_headers["Authorization"] = "Bearer " + token
    body = None
    if payload is not None:
        body = json.dumps(payload).encode()
        request_headers["Content-Type"] = "application/json"
    conn = HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        conn.request(method, path, body=body, headers=request_headers)
        response = conn.getresponse()
        return response.status, response.headers, response.read()
    finally:
        conn.close()


def upload(port: int, html: str, token: str) -> dict:
    status, _headers, body = request(port, "/api/uploads", "POST", {"html": html}, token=token)
    assert status in {200, 201}, body
    return json.loads(body)


def legacy_session_cookie(token: str, account_id: str = "local") -> str:
    secret = hmac.new(token.encode(), b"tailplan-session-v1", hashlib.sha256).hexdigest()
    payload = {"accountId": account_id, "apiKeyId": "bootstrap", "csrf": "csrf",
               "expires": int(time.time()) + 600}
    return "tailplan_session=" + server.signed_value(payload, secret)


def test_legacy_env_opens_tailplan_db_in_place_and_serves_a_tp_key(tmp_path: Path) -> None:
    data, legacy_key = make_legacy_data_dir(tmp_path)
    assert legacy_key.startswith("tp_")
    with running_server(tmp_path, data, "TAILPLAN_") as (port, process):
        status, _headers, body = request(port, "/api/me", token=legacy_key)
        assert status == 200, body
        result = upload(port, LEGACY_UI_PAGE, legacy_key)
        draft_id = result["draftId"]
        # A stale pressbed.db would hide the legacy drafts, so it must never appear.
        assert not list(data.glob("pressbed.db*"))
        assert (data / "tailplan.db").exists()

        status, headers, body = request(port, f"/d/{draft_id}", token=legacy_key,
                                        headers={"User-Agent": "tailplan-share/2.0"})
        assert status == 200
        page = body.decode()
        assert '<meta name="tailplan-ui" content="1">' in page
        assert '<style id="tp-ui"' in page, "legacy tailplan-ui page must still be bundled"
        assert headers[pressbed_brand.HEADER_DRAFT_ID] == draft_id
        assert headers[pressbed_brand.HEADER_DRAFT_VERSION] == "1"
        assert headers[pressbed_brand.LEGACY_HEADER_DRAFT_ID] == draft_id
        assert headers[pressbed_brand.POSTPLAN_HEADER_DRAFT_ID] == draft_id
        assert headers[pressbed_brand.LEGACY_HEADER_DRAFT_VERSION] == "1"
        assert process.poll() is None
    assert not list(data.glob("pressbed.db*"))


def test_legacy_env_prints_one_stderr_warning_per_name(tmp_path: Path) -> None:
    data, _key = make_legacy_data_dir(tmp_path)
    with running_server(tmp_path, data, "TAILPLAN_") as (port, process):
        request(port, "/readyz")
        process.terminate()
        process.wait(timeout=5)
        errors = process.stderr.read()
    assert "TAILPLAN_PORT" in errors and "PRESSBED_PORT" in errors
    assert errors.count("TAILPLAN_PORT") == 1


def test_legacy_user_agent_bypasses_the_reader_chrome(tmp_path: Path) -> None:
    data, legacy_key = make_legacy_data_dir(tmp_path)
    with running_server(tmp_path, data, "TAILPLAN_") as (port, _process):
        draft_id = upload(port, "<!doctype html><title>Plain</title><p>body</p>", legacy_key)["draftId"]
        session = {"Cookie": legacy_session_cookie(TOKEN)}
        _status, browser_headers, browser_body = request(port, f"/d/{draft_id}", headers=session)
        assert b"<tailplan-bar" in browser_body
        assert browser_headers[pressbed_brand.HEADER_CHROME] == "bar"
        assert browser_headers[pressbed_brand.LEGACY_HEADER_CHROME] == "bar"
        for agent in ("tailplan-share/2.0", "pressbed/1.0", "tailplan/0.6"):
            _status, headers, body = request(port, f"/d/{draft_id}", headers={**session, "User-Agent": agent})
            assert b"<tailplan-bar" not in body, agent
            assert pressbed_brand.HEADER_CHROME not in headers


def test_legacy_session_cookie_still_authenticates(tmp_path: Path) -> None:
    data, _key = make_legacy_data_dir(tmp_path)
    with running_server(tmp_path, data, "TAILPLAN_") as (port, _process):
        cookie = {"Cookie": legacy_session_cookie(TOKEN)}
        status, _headers, body = request(port, "/dashboard", headers=cookie)
        assert status == 200
        assert b"Sign in" not in body
        # A browser session is never an API credential, so /api/me stays closed to it.
        status, _headers, _body = request(port, "/api/me", headers=cookie)
        assert status == 401
        status, _headers, body = request(port, "/cli/auth", headers=cookie)
        assert status == 200 and b"Sign in" not in body
        # A cookie signed with some other label must not pass.
        forged = legacy_session_cookie("another-token")
        _status, _headers, body = request(port, "/dashboard", headers={"Cookie": forged})
        assert b"Sign in" in body


def test_fresh_pressbed_env_creates_pressbed_db_and_pb_keys(tmp_path: Path) -> None:
    data = tmp_path / "fresh"
    with running_server(tmp_path, data, "PRESSBED_") as (port, process):
        assert (data / "pressbed.db").exists() and not (data / "tailplan.db").exists()
        status, headers, body = request(port, "/dashboard")
        assert status == 200
        login_cookie = headers["Set-Cookie"].split(";", 1)[0]
        csrf = re.search(rb'name="csrf" value="([^"]+)"', body)[1].decode()
        form = f"csrf={csrf}&next=/dashboard&token={TOKEN}".encode()
        conn = HTTPConnection("127.0.0.1", port, timeout=10)
        conn.request("POST", "/auth/sign-in", body=form, headers={
            "Cookie": login_cookie, "Content-Type": "application/x-www-form-urlencoded"})
        response = conn.getresponse()
        response.read()
        cookies = response.headers.get_all("Set-Cookie")
        conn.close()
        assert response.status == 303
        assert any(value.startswith("pressbed_session=") for value in cookies), cookies
        assert not any(value.startswith("tailplan_session=") for value in cookies), cookies

        status, _headers, body = request(port, "/api/api-keys", "POST", {"name": "New"}, token=TOKEN)
        assert status in {200, 201}, body
        assert json.loads(body)["token"].startswith("pb_")
        page = upload(port, FRESH_UI_PAGE, TOKEN)
        status, headers, body = request(port, f"/d/{page['draftId']}", token=TOKEN,
                                        headers={"User-Agent": "pressbed/1.0"})
        assert status == 200
        assert b'<meta name="pressbed-ui" content="1">' in body and b'<style id="tp-ui"' in body
        assert headers[pressbed_brand.HEADER_DRAFT_ID] == page["draftId"]
        assert process.poll() is None
    assert not (data / "tailplan.db").exists()


def test_conflicting_port_names_fail_fast(tmp_path: Path) -> None:
    token_file = tmp_path / "token"
    token_file.write_text(TOKEN)
    environment = clean_environment()
    environment.update({"PRESSBED_PORT": str(free_port()), "TAILPLAN_PORT": str(free_port()),
                        "PRESSBED_DATA_DIR": str(tmp_path / "data"), "PRESSBED_TOKEN_FILE": str(token_file)})
    completed = subprocess.run([sys.executable, str(ROOT / "tailplan_server.py")], env=environment,
                               capture_output=True, text=True, timeout=20, check=False)
    assert completed.returncode != 0
    assert "PRESSBED_PORT" in completed.stderr and "TAILPLAN_PORT" in completed.stderr
    assert "Traceback" not in completed.stderr
    assert not (tmp_path / "data").exists()


def test_legacy_connect_code_prefix_still_redeems() -> None:
    assert server.CONNECT_CODE_PREFIXES == ("pbc_", "tpc_")
    assert server.CONNECT_CODE_PREFIX == "pbc_"


def test_kdf_labels_are_frozen() -> None:
    assert server.SESSION_SECRET_LABEL == b"tailplan-session-v1"
    assert server.purpose_secret.__module__ == "tailplan_server"
    assert pressbed_brand.KDF_PURPOSE_TEMPLATE == "tailplan-{purpose}-v1"


# -- SSH publish guard ----------------------------------------------------------------------

loader = importlib.machinery.SourceFileLoader("pressbed_publish_guard_compat", str(GUARD))
spec = importlib.util.spec_from_loader(loader.name, loader)
assert spec and spec.loader
guard = importlib.util.module_from_spec(spec)
spec.loader.exec_module(guard)


@pytest.mark.parametrize("prefix", ["pressbed", "tailplan"])
def test_guard_allows_both_upload_directory_prefixes(prefix: str) -> None:
    command = ["mktemp", "-d", f"/tmp/{prefix}-upload.XXXXXXXX"]
    with patch.object(guard.os, "execv", side_effect=SystemExit(0)) as execute, pytest.raises(SystemExit) as exited:
        guard.execute(command)
    assert exited.value.code == 0
    execute.assert_called_once_with("/usr/bin/mktemp", command)


@pytest.mark.parametrize("command", [
    ["mktemp", "-d"],
    ["mktemp", "-d", "/tmp/other-upload.XXXXXXXX"],
    ["mktemp", "-d", "/tmp/pressbed-upload.XXXXXXXX", "extra"],
    ["rm", "-rf", "/"],
    ["pressbed-share", "../escape.html"],
])
def test_guard_rejects_unsafe_commands(command: list[str]) -> None:
    with patch.object(guard.os, "execv", side_effect=AssertionError("executed")), pytest.raises(SystemExit) as raised:
        guard.execute(command)
    assert raised.value.code == 126


@pytest.mark.parametrize("name", ["pressbed", "pressbed-share", "tailplan-share"])
def test_guard_runs_the_configured_command_for_every_share_name(tmp_path: Path, name: str) -> None:
    directory = tmp_path / "pressbed-upload.Ab12Cd34"
    directory.mkdir(mode=0o700)
    source = directory / "draft.md"
    source.write_text("# Draft\n")
    file_pattern = re.compile(guard.FILE_RE.pattern.replace("/tmp", re.escape(str(tmp_path)), 1))
    with (
        patch.object(guard, "FILE_RE", file_pattern),
        patch.object(guard, "configured_share_command", return_value="/publisher"),
        patch.object(guard.os, "execv", side_effect=SystemExit(0)) as execute,
        pytest.raises(SystemExit) as exited,
    ):
        guard.execute([name, str(source), "--draft", "draft123"])
    assert exited.value.code == 0
    execute.assert_called_once_with("/publisher", ["/publisher", str(source), "--draft", "draft123"])




def test_legacy_connect_code_tpc_redeems_end_to_end(tmp_path: Path) -> None:
    data = tmp_path / "data"
    store = server.Store(data)
    with patch.object(server, "CONNECT_CODE_PREFIX", pressbed_brand.LEGACY_CONNECT_CODE_PREFIX):
        minted = store.create_connect_code("local")
    legacy_code = minted["code"]
    assert legacy_code.startswith("tpc_")
    with running_server(tmp_path, data, "PRESSBED_") as (port, _proc):
        status, _headers, body = request(
            port,
            "/api/auth/cli/poll",
            "POST",
            {"deviceCode": legacy_code},
        )
        assert status == 200, body
        payload = json.loads(body)
        assert payload["status"] == "approved"
        assert payload["apiKey"].startswith("pb_")


def test_sign_out_clears_both_pressbed_and_tailplan_cookies(tmp_path: Path) -> None:
    data, _key = make_legacy_data_dir(tmp_path)
    cookie_header = legacy_session_cookie(TOKEN)
    with running_server(tmp_path, data, "TAILPLAN_") as (port, _proc):
        status, _headers, body = request(port, "/dashboard", headers={"Cookie": cookie_header})
        assert status == 200
        csrf_match = re.search(rb'name="csrf" value="([^"]+)"', body)
        assert csrf_match, "missing csrf input on dashboard"
        csrf = csrf_match.group(1).decode()
        conn = HTTPConnection("127.0.0.1", port, timeout=10)
        try:
            conn.request(
                "POST",
                "/auth/sign-out",
                body=f"csrf={csrf}".encode(),
                headers={
                    "Cookie": cookie_header,
                    "Content-Type": "application/x-www-form-urlencoded",
                },
            )
            resp = conn.getresponse()
            resp.read()
            assert resp.status in (302, 303), resp.status
            set_cookies = resp.headers.get_all("Set-Cookie") or []
        finally:
            conn.close()
        joined = "\n".join(set_cookies)
        for name in ("pressbed_session=", "tailplan_session=", "pressbed_view=", "tailplan_view="):
            assert name in joined, set_cookies


def test_docker_entrypoint_env_fallback_and_conflict() -> None:
    entrypoint_path = ROOT / "docker-entrypoint.py"
    ep_loader = importlib.machinery.SourceFileLoader("pressbed_docker_entrypoint_test", str(entrypoint_path))
    ep_spec = importlib.util.spec_from_loader(ep_loader.name, ep_loader)
    assert ep_spec and ep_spec.loader
    ep_mod = importlib.util.module_from_spec(ep_spec)
    ep_spec.loader.exec_module(ep_mod)
    env = {"TAILPLAN_DATA_DIR": "/tmp/legacy-ep"}
    ep_mod.apply_container_defaults(env)
    assert env["PRESSBED_DATA_DIR"] == "/tmp/legacy-ep"
    assert "TAILPLAN_DATA_DIR" not in env
    with pytest.raises(SystemExit):
        ep_mod.resolve(
            "DATA_DIR",
            {"PRESSBED_DATA_DIR": "/tmp/new-ep", "TAILPLAN_DATA_DIR": "/tmp/old-ep"},
        )


def test_shell_entrypoint_env_fallback_and_conflict(tmp_path: Path) -> None:
    """The POSIX entrypoint reads the legacy name like the Python one, and refuses a clash."""
    token = tmp_path / "token"
    token.write_text(TOKEN + "\n")
    command = ("pressbed-server",)
    legacy = run_entrypoint(tmp_path, {"TAILPLAN_TOKEN_FILE": str(token), "TAILPLAN_DATA_DIR": "/tmp/legacy-ep"}, *command)
    assert legacy.returncode == 0, legacy.stderr
    assert legacy.environment["PRESSBED_DATA_DIR"] == "/tmp/legacy-ep"
    assert "TAILPLAN_DATA_DIR" not in legacy.environment
    assert "TAILPLAN_DATA_DIR is deprecated; use PRESSBED_DATA_DIR instead" in legacy.stderr
    clash_dir = tmp_path / "clash"
    clash_dir.mkdir()
    clash = run_entrypoint(clash_dir, {
        "PRESSBED_TOKEN_FILE": str(token),
        "PRESSBED_DATA_DIR": "/tmp/new-ep", "TAILPLAN_DATA_DIR": "/tmp/old-ep",
    }, *command)
    assert clash.returncode != 0
    assert "PRESSBED_DATA_DIR" in clash.stderr and "TAILPLAN_DATA_DIR" in clash.stderr
    assert not clash.called


def test_server_starts_when_home_is_unreadable_in_container(tmp_path: Path) -> None:
    data = tmp_path / "data"
    unreadable_home = tmp_path / "root-home"
    unreadable_home.mkdir(mode=0o000)
    try:
        port = free_port()
        token_file = tmp_path / "token"
        token_file.write_text(TOKEN + "\n")
        environment = clean_environment()
        environment.update({
            "HOME": str(unreadable_home),
            "TAILPLAN_HOST": "127.0.0.1",
            "TAILPLAN_PORT": str(port),
            "TAILPLAN_DATA_DIR": str(data),
            "TAILPLAN_TOKEN_FILE": str(token_file),
            "TAILPLAN_BASE_URL": f"http://127.0.0.1:{port}",
        })
        proc = subprocess.Popen(
            [sys.executable, str(ROOT / "pressbed_server.py")],
            env=environment,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            deadline = time.monotonic() + 15
            while time.monotonic() < deadline:
                if proc.poll() is not None:
                    raise AssertionError(f"server exited early: {proc.stderr.read()}")
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                        break
                except OSError:
                    time.sleep(0.05)
            status, _headers, body = request(port, "/readyz")
            assert status == 200 and b"ok" in body.lower()
        finally:
            proc.terminate()
            proc.wait(timeout=5)
    finally:
        unreadable_home.chmod(0o700)
