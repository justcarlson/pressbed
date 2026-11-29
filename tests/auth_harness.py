"""Shared setup for the sign-in, role, and sharing tests.

Two environment variables choose how the tests reach the server.

- `TAILPLAN_SERVER_CMD` holds a command, for example `python3 tailplan_server.py`.
  The tests start it as a child process on loopback ports. They drive it over HTTP.
  A leading `python3` or `python` runs with the interpreter of the test run.
  The project dependencies stay available that way.
- `TAILPLAN_TEST_BASE_URL` names a server that already runs. Only black-box tests use it.

With neither set, the server runs in the test process, as it always did.
"""
from __future__ import annotations

import io
import json
import os
import re
import shlex
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from http.client import HTTPConnection, HTTPException
from pathlib import Path
from typing import ClassVar
from urllib.parse import parse_qs, urlencode, urlparse

from fake_idp import CLIENT_ID, CLIENT_SECRET, FakeIdP

import tailplan_server as server

SERVER_CMD_ENV = "TAILPLAN_SERVER_CMD"
BASE_URL_ENV = "TAILPLAN_TEST_BASE_URL"
BASE_URL_TOKEN_ENV = "TAILPLAN_TEST_TOKEN"
REPO_ROOT = Path(__file__).resolve().parents[1]
READY_TIMEOUT = 30.0

TOKEN = "bootstrap-test"
SESSION_SECRET = "dedicated-session-secret-for-tests"
POLICY = {
    "legacy_workspace": "owner",
    "default_workspace": "team",
    "rules": [
        {"match": {"group": "staff"}, "workspaces": {"team": "editor"}, "default_workspace": "team"},
        {"match": {"group": "readers"}, "workspaces": {"team": "viewer"}},
        {"match": {"group": "ops"}, "workspaces": {"ops": "admin"}, "default_workspace": "ops"},
        {"match": {"group": "auditors"}, "instance_role": "auditor"},
        {"match": {"email": "boss@example.test"}, "instance_role": "admin"},
        {"match": {"group": "outsiders"}},
    ],
}


def cookie_pair(header: str) -> str:
    return header.split(";", 1)[0]


class ExternalModeUnsupported(unittest.SkipTest):
    """Raised when a test changes server state that only exists inside the test process."""


def server_command() -> list[str] | None:
    """Return the argv prefix from `TAILPLAN_SERVER_CMD`, or None when the server runs in-process."""
    raw = os.environ.get(SERVER_CMD_ENV, "").strip()
    if not raw:
        return None
    argv = shlex.split(raw)
    if argv and Path(argv[0]).name in {"python", "python3"}:
        argv[0] = sys.executable
    return argv


def default_server_command() -> list[str]:
    """Return `TAILPLAN_SERVER_CMD`, or the Python server of this checkout when it is unset."""
    return server_command() or [sys.executable, str(REPO_ROOT / "tailplan_server.py")]


def base_url_target() -> str | None:
    """Return the `TAILPLAN_TEST_BASE_URL` of a server that already runs, without a trailing slash."""
    return os.environ.get(BASE_URL_ENV, "").strip().rstrip("/") or None


def free_ports(count: int) -> list[int]:
    """Return distinct free loopback TCP ports."""
    sockets = []
    try:
        for _ in range(count):
            probe = socket.socket()
            probe.bind(("127.0.0.1", 0))
            sockets.append(probe)
        return [probe.getsockname()[1] for probe in sockets]
    finally:
        for probe in sockets:
            probe.close()


class HeaderMap(dict):
    """A header dict that finds a key in any letter case, as HTTP clients do.

    Servers differ: the Python server writes `Content-Type`, while others write `content-type`.
    """

    def __missing__(self, key):
        wanted = str(key).lower()
        for name, value in self.items():
            if name.lower() == wanted:
                return value
        raise KeyError(key)

    def get(self, key, default=None):
        try:
            return self[key]
        except KeyError:
            return default

    def __contains__(self, key) -> bool:
        return any(name.lower() == str(key).lower() for name in self)


def split_cookies(pairs) -> HeaderMap:
    """Build a header map from response pairs. `Set-Cookie` becomes a list."""
    result = HeaderMap((key, value) for key, value in pairs if key.lower() != "set-cookie")
    result["Set-Cookie"] = [value for key, value in pairs if key.lower() == "set-cookie"]
    return result


def raw_http(port: int, method: str, path: str, body: bytes | None = None, headers: dict | None = None,
             *, host: str = "127.0.0.1", timeout: float = 10) -> tuple[int, dict, bytes]:
    """Send one request. Return the status, the headers (`Set-Cookie` as a list) and the body."""
    connection = HTTPConnection(host, port, timeout=timeout)
    try:
        connection.request(method, path, body=body, headers=headers or {})
        response = connection.getresponse()
        raw = response.read()
        return response.status, split_cookies(response.getheaders()), raw
    finally:
        connection.close()


# Server settings that both server handles understand. Each maps to one `TAILPLAN_*` variable.
_ENV_SETTINGS = {
    "base_url": "TAILPLAN_BASE_URL",
    "redirect_view_base_url": "TAILPLAN_REDIRECT_VIEW_BASE_URL",
    "owner_login": "TAILPLAN_OWNER_LOGIN",
    "allowed_logins": "TAILPLAN_ALLOWED_LOGINS",
    "viewer_404_limit": "TAILPLAN_VIEWER_404_LIMIT",
    "upload_ip_limit": "TAILPLAN_UPLOAD_IP_LIMIT",
    "upload_key_limit": "TAILPLAN_UPLOAD_KEY_LIMIT",
    "viewer_mode": "TAILPLAN_VIEWER_AUTH_MODE",
    "max_visibility": "TAILPLAN_MAX_VISIBILITY",
    "audit_hmac_key": "TAILPLAN_AUDIT_HMAC_KEY",
}
_FLAG_SETTINGS = {
    "allow_anonymous_uploads": "TAILPLAN_ALLOW_ANONYMOUS_UPLOADS",
    "trust_tailscale_identity": "TAILPLAN_TRUST_TAILSCALE_IDENTITY",
    "tailscale_viewer": "TAILPLAN_TAILSCALE_VIEWER",
}
SERVER_SETTINGS = frozenset({
    "token", "session_secret", "policy", "auth_modes", "link_emails", "oidc", "proxy",
    *_ENV_SETTINGS, *_FLAG_SETTINGS,
})


def _login_list(value) -> str:
    return value if isinstance(value, str) else ",".join(sorted(value))


class ServerProcess:
    """Run `TAILPLAN_SERVER_CMD` as a child process and wait until `/readyz` answers 200.

    The ports and the data folder stay the same across `restart()`, so a test can change a
    setting and keep its drafts. Output of the child goes to `server.log` in the run folder.
    """

    def __init__(self, root: Path, command: list[str] | None = None, **settings) -> None:
        unknown = set(settings) - SERVER_SETTINGS
        if unknown:
            raise TypeError("unknown server settings: " + ", ".join(sorted(unknown)))
        self.command = command or default_server_command()
        self.root = Path(root)
        self.data_dir = self.root / "data"
        self.run_dir = self.root / "run"
        self.run_dir.mkdir(parents=True, exist_ok=True)
        self.log_path = self.run_dir / "server.log"
        self.settings: dict = {"token": TOKEN, "proxy": False, **settings}
        self.process: subprocess.Popen | None = None
        self.port = 0
        self.proxy_port = 0
        self.dirty = False

    @property
    def base(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    @property
    def proxy_base(self) -> str:
        return f"http://127.0.0.1:{self.proxy_port}"

    def _write_secret(self, name: str, value: str) -> str:
        path = self.run_dir / name
        path.write_text(value, encoding="utf-8")
        path.chmod(0o600)
        return str(path)

    def _environment(self) -> dict[str, str]:
        settings = self.settings
        env = {key: value for key, value in os.environ.items() if not key.startswith("TAILPLAN_")}
        env["TAILPLAN_TOKEN_FILE"] = self._write_secret("token", settings["token"])
        if settings.get("session_secret"):
            env["TAILPLAN_SESSION_SECRET_FILE"] = self._write_secret("session-secret", settings["session_secret"])
        if settings.get("policy") is not None:
            env["TAILPLAN_RBAC_POLICY_FILE"] = self._write_secret("rbac.json", json.dumps(settings["policy"]))
        if settings.get("auth_modes"):
            env["TAILPLAN_AUTH_MODES"] = ",".join(settings["auth_modes"])
        if settings.get("link_emails"):
            env["TAILPLAN_OIDC_LINK_EMAILS"] = ",".join(sorted(settings["link_emails"]))
        oidc = settings.get("oidc")
        if oidc is not None:
            env.update({
                "TAILPLAN_OIDC_ISSUER": oidc.issuer,
                "TAILPLAN_OIDC_CLIENT_ID": oidc.client_id,
                "TAILPLAN_OIDC_CLIENT_SECRET_FILE": self._write_secret("oidc-secret", oidc.client_secret),
                "TAILPLAN_OIDC_SCOPES": oidc.scopes,
                "TAILPLAN_OIDC_GROUPS_CLAIM": oidc.groups_claim,
            })
            if oidc.allow_private:
                env["TAILPLAN_OIDC_ALLOW_PRIVATE_ISSUER"] = "1"
        for name, variable in _ENV_SETTINGS.items():
            value = settings.get(name)
            if value not in (None, ""):
                env[variable] = _login_list(value) if name == "allowed_logins" else str(value)
        for name, variable in _FLAG_SETTINGS.items():
            if settings.get(name):
                env[variable] = "1"
        return env

    def _arguments(self) -> list[str]:
        arguments = [*self.command, "--host", "127.0.0.1", "--port", str(self.port),
                     "--data-dir", str(self.data_dir)]
        if self.settings["proxy"]:
            arguments += ["--proxy-host", "127.0.0.1", "--proxy-port", str(self.proxy_port)]
        return arguments

    def tail(self, lines: int = 25) -> str:
        try:
            return "\n".join(self.log_path.read_text(encoding="utf-8", errors="replace").splitlines()[-lines:])
        except OSError:
            return ""

    def _spawn(self) -> None:
        try:
            self._launch()
        except BaseException:
            # Never leave a child running when the start fails or the test run stops.
            self.stop()
            raise

    def _launch(self) -> None:
        with self.log_path.open("ab") as log:
            self.process = subprocess.Popen(
                self._arguments(), cwd=REPO_ROOT, env=self._environment(), stdout=log,
                stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL)
        deadline = time.monotonic() + READY_TIMEOUT
        while True:
            if self.process.poll() is not None:
                raise RuntimeError(f"server exited with {self.process.returncode}:\n{self.tail()}")
            ports = [self.port, self.proxy_port] if self.settings["proxy"] else [self.port]
            try:
                if all(raw_http(port, "GET", "/readyz", timeout=2)[0] == 200 for port in ports):
                    return
            except (OSError, HTTPException):
                pass
            if time.monotonic() > deadline:
                raise RuntimeError("server did not answer /readyz with 200 in time:\n" + self.tail())
            time.sleep(0.05)

    def start(self) -> ServerProcess:
        last: Exception | None = None
        for attempt in range(4):
            # Another process can take a port between the probe and the bind. Pick new ports and retry.
            if not self.port or attempt:
                self.port, self.proxy_port = free_ports(2)
            try:
                self._spawn()
                self.dirty = False
                return self
            except RuntimeError as error:
                last = error
                self.stop()
        raise RuntimeError(f"cannot start {' '.join(self.command)}") from last

    def stop(self) -> None:
        process, self.process = self.process, None
        if process is None or process.poll() is not None:
            return
        process.terminate()
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=10)

    close = stop

    def set(self, **changes) -> None:
        """Change settings. The next `sync()` (or request through a listener handle) restarts the server."""
        unknown = set(changes) - SERVER_SETTINGS
        if unknown:
            raise TypeError("unknown server settings: " + ", ".join(sorted(unknown)))
        self.settings.update(changes)
        self.dirty = True

    def sync(self) -> None:
        if self.dirty:
            self.stop()
            self._spawn()
            self.dirty = False

    def audit_lines(self) -> str:
        """Return the wide events that the server printed, one JSON object per line."""
        try:
            text = self.log_path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            return ""
        return "".join(line + "\n" for line in text.splitlines() if line.startswith("{"))

    def request(self, path: str, method: str = "GET", body: bytes | None = None,
                headers: dict | None = None, *, proxy: bool = False) -> tuple[int, dict, bytes]:
        self.sync()
        return raw_http(self.proxy_port if proxy else self.port, method, path, body, headers)


_UNSET = object()


class InProcessServer:
    """Run the Python server in the test process, with the same handle as `ServerProcess`."""

    def __init__(self, root: Path, **settings) -> None:
        unknown = set(settings) - SERVER_SETTINGS
        if unknown:
            raise TypeError("unknown server settings: " + ", ".join(sorted(unknown)))
        self.root = Path(root)
        self.data_dir = self.root / "data"
        self.settings: dict = {"token": TOKEN, "proxy": False, **settings}
        self.primary = self.proxy_listener = None
        self.threads: list[threading.Thread] = []
        self.audit_stream = io.StringIO()
        self.store: server.Store | None = None
        self.port = 0
        self.proxy_port = 0
        self.dirty = False

    @property
    def base(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    @property
    def proxy_base(self) -> str:
        return f"http://127.0.0.1:{self.proxy_port}"

    _saved_audit_key: object = _UNSET

    def _restore_audit_key(self) -> None:
        saved, self._saved_audit_key = self._saved_audit_key, _UNSET
        if saved is _UNSET:
            return
        if saved is None:
            os.environ.pop("TAILPLAN_AUDIT_HMAC_KEY", None)
        else:
            os.environ["TAILPLAN_AUDIT_HMAC_KEY"] = str(saved)

    def start(self) -> InProcessServer:
        try:
            return self._start()
        except BaseException:
            self._restore_audit_key()
            raise

    def _start(self) -> InProcessServer:
        settings = self.settings
        if settings.get("audit_hmac_key"):
            # The audit code reads the key from the environment, so set it for the life of the handle.
            self._saved_audit_key = os.environ.get("TAILPLAN_AUDIT_HMAC_KEY")
            os.environ["TAILPLAN_AUDIT_HMAC_KEY"] = str(settings["audit_hmac_key"])
        self.store = server.Store(self.data_dir)
        self.store.audit_stream = self.audit_stream
        auth = server.AuthConfig(
            modes=tuple(settings["auth_modes"]) if settings.get("auth_modes") else server.parse_auth_modes(
                None, oidc=settings.get("oidc") is not None),
            policy=server.RBACPolicy(settings.get("policy")),
            viewer_mode=settings.get("viewer_mode") or "network",
            max_visibility=settings.get("max_visibility") or "link",
            oidc=settings.get("oidc"), link_emails=frozenset(settings.get("link_emails") or ()))
        self.primary, self.proxy_listener = server.create_servers(
            ("127.0.0.1", 0), ("127.0.0.1", 0) if settings["proxy"] else None, store=self.store,
            token=settings["token"], base_url=settings.get("base_url") or "",
            redirect_view_base_url=settings.get("redirect_view_base_url") or "",
            session_secret=settings.get("session_secret"), auth=auth)
        for listener in (self.primary, self.proxy_listener):
            if listener is None:
                continue
            listener.allow_anonymous_uploads = bool(settings.get("allow_anonymous_uploads"))
            if settings.get("upload_ip_limit") is not None:
                listener.upload_ip_limit = int(settings["upload_ip_limit"])
            if settings.get("upload_key_limit") is not None:
                listener.upload_key_limit = int(settings["upload_key_limit"])
            if settings.get("viewer_404_limit") is not None:
                listener.viewer_404_limit = int(settings["viewer_404_limit"])
        if self.proxy_listener is not None:
            self.proxy_listener.trust_tailscale_identity = bool(settings.get("trust_tailscale_identity"))
            self.proxy_listener.tailscale_viewer = bool(
                settings.get("tailscale_viewer") and settings.get("trust_tailscale_identity"))
            self.proxy_listener.owner_login = settings.get("owner_login") or ""
            self.proxy_listener.allowed_logins = server.parse_allowed_logins(
                _login_list(settings.get("allowed_logins") or ""))
            self.proxy_port = self.proxy_listener.server_port
        self.port = self.primary.server_port
        self.threads = [threading.Thread(target=listener.serve_forever, daemon=True)
                        for listener in (self.primary, self.proxy_listener) if listener is not None]
        for thread in self.threads:
            thread.start()
        self.dirty = False
        return self

    def stop(self) -> None:
        for listener in (self.primary, self.proxy_listener):
            if listener is not None:
                listener.shutdown()
                listener.server_close()
        for thread in self.threads:
            thread.join()
        self._restore_audit_key()
        self.primary = self.proxy_listener = None
        self.threads = []

    close = stop

    def set(self, **changes) -> None:
        unknown = set(changes) - SERVER_SETTINGS
        if unknown:
            raise TypeError("unknown server settings: " + ", ".join(sorted(unknown)))
        self.settings.update(changes)
        self.dirty = True

    def sync(self) -> None:
        if self.dirty:
            self.stop()
            self.start()

    def audit_lines(self) -> str:
        return self.audit_stream.getvalue()

    def request(self, path: str, method: str = "GET", body: bytes | None = None,
                headers: dict | None = None, *, proxy: bool = False) -> tuple[int, dict, bytes]:
        self.sync()
        return raw_http(self.proxy_port if proxy else self.port, method, path, body, headers)


class ExternalListener:
    """Stand in for a `TailplanHTTPServer` when the server runs as a child process.

    A test can read the port and the base URL, and set the options that the server takes from
    its settings. Anything else lives only inside the server process, so the test is skipped
    with a clear reason instead of silently passing.
    """

    _SETTABLE: ClassVar[dict[str, str]] = {
        "base_url": "base_url", "viewer_404_limit": "viewer_404_limit", "upload_ip_limit": "upload_ip_limit",
        "upload_key_limit": "upload_key_limit", "allow_anonymous_uploads": "allow_anonymous_uploads",
        "redirect_view_base_url": "redirect_view_base_url",
    }

    def __init__(self, handle: ServerProcess) -> None:
        object.__setattr__(self, "_handle", handle)

    @property
    def server_port(self) -> int:
        self._handle.sync()
        return self._handle.port

    @property
    def base_url(self) -> str:
        return self._handle.settings.get("base_url") or self._handle.base

    def __getattr__(self, name: str):
        setting = self._SETTABLE.get(name)
        if setting is not None:
            return self._handle.settings.get(setting)
        raise ExternalModeUnsupported(f"{name} lives inside the server process; run this test in-process")

    def __setattr__(self, name: str, value) -> None:
        setting = self._SETTABLE.get(name)
        if setting is None:
            raise ExternalModeUnsupported(f"cannot set {name} on a server that runs as a child process")
        self._handle.set(**{setting: value})
        self._handle.sync()


class _Watched:
    """Wrap a settings object of the in-process server. A change marks the child process for a restart."""

    _SETTINGS: ClassVar[dict[str, str]] = {}

    def __init__(self, target, handle: ServerProcess) -> None:
        object.__setattr__(self, "_target", target)
        object.__setattr__(self, "_handle", handle)

    @property
    def __class__(self):
        return type(self._target)

    def __getattr__(self, name: str):
        return getattr(self._target, name)

    def _changed(self, name: str, value) -> None:
        setting = self._SETTINGS.get(name)
        if setting is None:
            raise ExternalModeUnsupported(f"cannot change {name} on a server that runs as a child process")
        self._handle.set(**{setting: value})

    def __setattr__(self, name: str, value) -> None:
        if name not in self._SETTINGS:
            raise ExternalModeUnsupported(f"cannot change {name} on a server that runs as a child process")
        setattr(self._target, name, value)
        self._changed(name, value)
        # Restart now: a test can reach the server with a URL it saved earlier, not only through a handle.
        self._handle.sync()


class _WatchedOIDC(_Watched):
    _SETTINGS: ClassVar[dict[str, str]] = {"groups_claim": "oidc", "scopes": "oidc"}

    def _changed(self, name: str, value) -> None:
        super()._changed(name, self._target)


class _WatchedAuth(_Watched):
    _SETTINGS: ClassVar[dict[str, str]] = {"modes": "auth_modes", "max_visibility": "max_visibility", "viewer_mode": "viewer_mode",
                 "link_emails": "link_emails"}

    def __init__(self, target, handle: ServerProcess) -> None:
        super().__init__(target, handle)
        if target.oidc is not None:
            object.__setattr__(self, "_oidc", _WatchedOIDC(target.oidc, handle))

    @property
    def oidc(self):
        return self._oidc if self._target.oidc is not None else None


_external_cases = 0
_mock_guard_installed = False


def _guard_server_mocks() -> None:
    """Skip a test that patches server code while the server runs as a child process.

    `mock.patch` on `tailplan_*` code changes the test process only. The child process would
    never see it, so the test could pass or fail for the wrong reason.
    """
    global _mock_guard_installed
    if _mock_guard_installed:
        return
    from unittest import mock

    original = mock._patch.__enter__

    def guarded(patcher):
        if _external_cases:
            target = patcher.getter()
            module = target.__name__ if hasattr(target, "__path__") or hasattr(target, "__file__") \
                else getattr(target, "__module__", "") or ""
            if module.split(".")[0] in {"tailplan_server", "tailplan_ui", "tailplan_themes", "tailplan_web"}:
                raise ExternalModeUnsupported(
                    f"patches {module}.{patcher.attribute}, which only works in-process")
        return original(patcher)

    mock._patch.__enter__ = guarded
    _mock_guard_installed = True


def enter_external_case() -> None:
    """Mark a running test as one that drives a child-process server."""
    global _external_cases
    _guard_server_mocks()
    _external_cases += 1


def leave_external_case() -> None:
    global _external_cases
    _external_cases -= 1


class _ExternalAuditLines:
    """Give `AuthCase.events()` the wide events of a child process, plus those the test process wrote."""

    def __init__(self, handle: ServerProcess) -> None:
        self.handle = handle
        self.local = io.StringIO()

    def write(self, text: str) -> int:
        return self.local.write(text)

    def flush(self) -> None:
        self.local.flush()

    def getvalue(self) -> str:
        return self.handle.audit_lines() + self.local.getvalue()


class AuthCase(unittest.TestCase):
    """Run Tailplan with a fake OIDC provider. Subclasses can change the settings."""

    viewer_mode = "network"
    max_visibility = "link"
    modes: tuple[str, ...] | None = None
    policy: dict | None = POLICY
    link_emails: frozenset[str] = frozenset()
    use_oidc = True

    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.idp = FakeIdP()
        self.addCleanup(self.idp.close)
        self.store = server.Store(Path(self.temporary.name) / "data")
        self.audit_lines = io.StringIO()
        self.store.audit_stream = self.audit_lines
        self.auth = self.make_auth()
        command = server_command()
        if command is not None:
            self.start_external(command)
            return
        self.primary, self.proxy = server.create_servers(
            ("127.0.0.1", 0), None, store=self.store, token=TOKEN, base_url="",
            redirect_view_base_url="", session_secret=SESSION_SECRET, auth=self.auth,
        )
        thread = threading.Thread(target=self.primary.serve_forever, daemon=True)
        thread.start()

        def stop() -> None:
            self.primary.shutdown()
            self.primary.server_close()
            thread.join()

        self.addCleanup(stop)
        self.base = self.primary.base_url

    def start_external(self, command: list[str]) -> None:
        """Run the server as `TAILPLAN_SERVER_CMD` with this case's settings.

        `self.store` still opens the same data folder inside the test process, so a test can
        read and seed state. `self.primary` is an `ExternalListener` and `self.proxy` is None.
        """
        handle = ServerProcess(
            Path(self.temporary.name), command, token=TOKEN, session_secret=SESSION_SECRET,
            policy=self.policy, auth_modes=self.auth.modes, viewer_mode=self.viewer_mode,
            max_visibility=self.max_visibility, link_emails=self.link_emails, oidc=self.auth.oidc)
        handle.start()
        enter_external_case()
        self.addCleanup(leave_external_case)
        self.addCleanup(handle.stop)
        self.external = handle
        self.auth = _WatchedAuth(self.auth, handle)
        self.audit_lines = _ExternalAuditLines(handle)
        self.store.audit_stream = self.audit_lines
        self.primary, self.proxy = ExternalListener(handle), None
        self.base = handle.base

    def make_client(self, **options) -> server.OIDCClient:
        return server.OIDCClient(issuer=self.idp.issuer, client_id=CLIENT_ID, client_secret=CLIENT_SECRET,
                                 allow_private=True, **options)

    def make_auth(self) -> server.AuthConfig:
        oidc = self.make_client() if self.use_oidc else None
        modes = self.modes or server.parse_auth_modes(None, oidc=oidc is not None)
        return server.AuthConfig(modes=modes, policy=server.RBACPolicy(self.policy), viewer_mode=self.viewer_mode,
                                 max_visibility=self.max_visibility, oidc=oidc, link_emails=self.link_emails)

    def request(self, path: str, method: str = "GET", payload: object = None, *, token: str | None = None,
                cookies: list[str] | None = None, headers: dict | None = None,
                form: dict | None = None) -> tuple[int, dict, bytes]:
        request_headers = dict(headers or {})
        if token:
            request_headers["Authorization"] = "Bearer " + token
        if cookies:
            request_headers["Cookie"] = "; ".join(cookies)
        body = None
        if form is not None:
            body = urlencode(form).encode()
            request_headers["Content-Type"] = "application/x-www-form-urlencoded"
        elif payload is not None:
            body = json.dumps(payload).encode()
            request_headers["Content-Type"] = "application/json"
        connection = HTTPConnection("127.0.0.1", self.primary.server_port, timeout=10)
        try:
            connection.request(method, path, body=body, headers=request_headers)
            response = connection.getresponse()
            raw = response.read()
            return response.status, split_cookies(response.getheaders()), raw
        finally:
            connection.close()

    def api(self, path: str, method: str = "GET", payload: object = None, **options) -> tuple[int, dict]:
        status, _headers, body = self.request(path, method, payload,
                                              headers={"Accept": "application/json"}, **options)
        return status, json.loads(body) if body else {}

    def upload(self, doc: str = "<title>Plan</title><p>Body</p>", *, token: str = TOKEN, **fields) -> dict:
        payload = fields if "files" in fields else {"html": doc, **fields}
        status, result = self.api("/api/uploads", "POST", payload, token=token)
        self.assertIn(status, {200, 201}, result)
        return result

    def oidc_login(self, **claims) -> str:
        """Sign in through the fake provider and return the session cookie."""
        self.idp.claims = {**self.idp.claims, **claims}
        status, headers, _body = self.request("/auth/oidc/start?next=/dashboard")
        self.assertEqual(302, status)
        flow_cookie = cookie_pair(headers["Set-Cookie"][0])
        authorize = urlparse(headers["Location"])
        connection = HTTPConnection(authorize.hostname, authorize.port, timeout=5)
        connection.request("GET", authorize.path + "?" + authorize.query)
        response = connection.getresponse()
        response.read()
        connection.close()
        callback = urlparse(response.getheader("Location"))
        status, headers, body = self.request(callback.path + "?" + callback.query, cookies=[flow_cookie])
        self.assertEqual(303, status, body)
        session = [value for value in headers["Set-Cookie"] if value.startswith("pressbed_session=")]
        return cookie_pair(session[0])

    def oidc_attempt(self, **claims) -> tuple[int, bytes]:
        self.idp.claims = {**self.idp.claims, **claims}
        status, headers, _body = self.request("/auth/oidc/start")
        flow_cookie = cookie_pair(headers["Set-Cookie"][0])
        query = parse_qs(urlparse(headers["Location"]).query)
        code = "code-" + query["state"][0][:8]
        self.idp.codes[code] = {key: values[0] for key, values in query.items()}
        status, _headers, body = self.request(
            "/auth/oidc/callback?" + urlencode({"code": code, "state": query["state"][0]}), cookies=[flow_cookie])
        return status, body

    def csrf(self, cookie: str, path: str = "/dashboard") -> str:
        status, _headers, body = self.request(path, cookies=[cookie])
        self.assertEqual(200, status, body[:300])
        return re.search(rb'name="csrf" value="([^"]+)"', body)[1].decode()

    def bootstrap_session(self) -> str:
        status, headers, body = self.request("/auth/sign-in")
        csrf = re.search(rb'name="csrf" value="([^"]+)"', body)[1].decode()
        login = cookie_pair(headers["Set-Cookie"][0])
        status, headers, _body = self.request("/auth/sign-in", "POST", cookies=[login],
                                              form={"csrf": csrf, "next": "/dashboard", "token": TOKEN})
        self.assertEqual(303, status)
        return cookie_pair(headers["Set-Cookie"][0])

    def events(self, name: str | None = None) -> list[dict]:
        """Return the audit wide events that were printed, or those of one event name such as `auth.login`."""
        lines = [json.loads(line) for line in self.audit_lines.getvalue().splitlines() if line]
        return [line for line in lines if name is None or line["event"] == "tailplan." + name]

    def event_names(self, name: str | None = None) -> list[str]:
        return [event["event"].removeprefix("tailplan.") for event in self.events(name)]

    def create_key(self, cookie: str) -> str:
        """Create an API key on the account of a browser session."""
        csrf = self.csrf(cookie, "/cli/auth")
        status, _headers, body = self.request("/cli/auth/keys", "POST", cookies=[cookie],
                                              form={"csrf": csrf, "name": "test key"})
        self.assertEqual(200, status, body[:300])
        return re.search(rb'id="key" readonly value="([^"]+)"', body)[1].decode()
