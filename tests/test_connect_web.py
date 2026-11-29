"""Dashboard connect: one-time connect codes, the /connect page, expiring CLI keys, and TAILPLAN_BASE_URL=auto."""
from __future__ import annotations

import json
import os
import re
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path
from unittest import mock

from auth_harness import SESSION_SECRET, TOKEN, AuthCase, cookie_pair

import tailplan_server as server
from tailplan_web import render


def form_csrf(body: bytes) -> str:
    return re.search(rb'name="csrf" value="([^"]+)"', body)[1].decode()


class ConnectCase(AuthCase):
    def mint(self, cookie: str, *, json_reply: bool = True) -> tuple[int, dict, bytes]:
        csrf = self.csrf(cookie, "/connect")
        headers = {"Accept": "application/json"} if json_reply else {}
        return self.request("/connect/code", "POST", cookies=[cookie], headers=headers, form={"csrf": csrf})

    def redeem(self, code: str, client_name: str | None = "laptop") -> tuple[int, dict]:
        payload = {"deviceCode": code}
        if client_name is not None:
            payload["clientName"] = client_name
        return self.api("/api/auth/cli/poll", "POST", payload)


class MeTests(ConnectCase):
    def test_editor_viewer_and_admin_fields(self) -> None:
        cases = [
            ({"groups": ["staff"]}, True, ["team"]),
            ({"groups": ["readers"]}, False, []),
            ({"groups": ["ops"]}, True, ["ops"]),
            ({"groups": ["outsiders"]}, False, []),
            ({"groups": ["staff", "ops"]}, True, ["team", "ops"]),
        ]
        for claims, publish, spaces in cases:
            with self.subTest(claims=claims):
                key = self.create_key(self.oidc_login(**claims))
                status, me = self.api("/api/me", token=key)
                self.assertEqual(200, status, me)
                self.assertIs(publish, me["canPublish"])
                self.assertEqual(spaces, me["publishWorkspaces"])

    def test_instance_admin_can_publish_to_the_default(self) -> None:
        key = self.create_key(self.oidc_login(email="boss@example.test", groups=[]))
        _status, me = self.api("/api/me", token=key)
        self.assertTrue(me["canPublish"])
        self.assertEqual("team", me["publishWorkspaces"][0])
        # An instance admin publishes anywhere, so list every workspace the policy names.
        self.assertEqual(["team", "ops", "owner"], me["publishWorkspaces"])

    def test_activate_names_instance_admin_reach(self) -> None:
        _status, started = self.api("/api/auth/cli/start", "POST", {"clientName": "laptop"})
        cookie = self.oidc_login(email="boss@example.test", groups=[])
        _status, _headers, body = self.request("/cli/activate?code=" + started["userCode"], cookies=[cookie])
        self.assertIn(b"so the key can publish to every workspace", body)
        _status, _headers, body = self.request("/cli/activate?code=" + started["userCode"],
                                               cookies=[self.oidc_login(sub="e", email="e@example.test",
                                                                        groups=["staff"])])
        self.assertNotIn(b"every workspace", body)


class ReadOnlyDefaultTests(ConnectCase):
    """A viewer rule sets the default workspace, and a later rule grants editor elsewhere."""

    policy = {"default_workspace": "team", "rules": [
        {"match": {"group": "readers"}, "workspaces": {"team": "viewer"}, "default_workspace": "team"},
        {"match": {"group": "ops"}, "workspaces": {"ops": "editor"}},
    ]}

    def test_upload_without_a_workspace_uses_the_listed_one(self) -> None:
        key = self.create_key(self.oidc_login(groups=["readers", "ops"]))
        _status, me = self.api("/api/me", token=key)
        self.assertEqual(["ops"], me["publishWorkspaces"])
        self.assertEqual("ops", self.upload(token=key)["workspace"])
        status, _result = self.api("/api/uploads", "POST", {"html": "<p>x</p>", "workspace": "team"}, token=key)
        self.assertEqual(403, status)

    def test_bootstrap_key_keeps_working(self) -> None:
        status, me = self.api("/api/me", token=TOKEN)
        self.assertEqual(200, status)
        self.assertIn("canPublish", me)
        self.assertIn("publishWorkspaces", me)


class OpenPolicyMeTests(ConnectCase):
    policy = None

    def test_unconfigured_rbac_publishes_to_the_default(self) -> None:
        self.assertFalse(self.auth.policy.configured)
        _status, me = self.api("/api/me", token=TOKEN)
        self.assertTrue(me["canPublish"])
        self.assertEqual([self.auth.policy.default_workspace], me["publishWorkspaces"])
        identity = {"accountId": "a", "workspaces": {}}
        self.assertTrue(server.can_publish(identity, self.auth))
        self.assertEqual([self.auth.policy.default_workspace], server.publish_workspaces(identity, self.auth))
        self.assertFalse(server.can_publish(None, self.auth))
        self.assertEqual([], server.publish_workspaces(None, self.auth))

    def test_named_default_workspace_upload_works_for_any_account(self) -> None:
        self.store.ensure_account("acct-open", "Open user")
        key = self.store.create_key("acct-open", "k", None)["token"]
        _status, me = self.api("/api/me", token=key)
        default = me["publishWorkspaces"][0]
        self.assertEqual(default, self.upload(token=key)["workspace"])
        self.assertEqual(default, self.upload(token=key, workspace=default)["workspace"])
        status, _result = self.api("/api/uploads", "POST", {"html": "<p>x</p>", "workspace": "elsewhere"}, token=key)
        self.assertEqual(403, status)


class ConnectCodeTests(ConnectCase):
    def test_get_connect_never_mints(self) -> None:
        cookie = self.oidc_login()
        status, headers, body = self.request("/connect", cookies=[cookie])
        self.assertEqual(200, status)
        self.assertIn(b"Generate 10-min connect command", body)
        self.assertNotIn(b"tpc_", body)
        self.assertNotIn("device.approve", self.event_names())
        self.assertIn(b'aria-current="page"', body)
        self.assertIn(b">Connect<", body)
        self.assertIn(b"Use this Tailplan", body)
        self.assertIn(b'id="self-host"', body)
        self.assertIn("nonce-", headers.get("Content-Security-Policy", ""))

    def test_connect_needs_a_session(self) -> None:
        _status, _headers, body = self.request("/connect")
        self.assertIn(b"Sign in", body)
        self.assertIn(b"/connect", body)
        self.assertNotIn(b"Generate 10-min connect command", body)

    def test_json_mint_redeems_once_with_the_client_name(self) -> None:
        cookie = self.oidc_login()
        status, headers, body = self.mint(cookie)
        self.assertEqual(200, status, body)
        self.assertIn("no-store", headers.get("Cache-Control", ""))
        minted = json.loads(body)
        self.assertTrue(minted["code"].startswith("tpc_"))
        self.assertGreaterEqual(len(minted["code"]), 36)
        self.assertEqual(600, minted["expiresIn"])
        self.assertEqual(self.base, minted["baseUrl"])
        self.assertEqual(["team"], minted["workspaces"])
        self.assertIn("--code " + minted["code"], minted["commands"]["npxCode"])
        self.assertIn("--code " + minted["code"], minted["commands"]["uvxCode"])
        status, approved = self.redeem(minted["code"], "  work laptop  ")
        self.assertEqual(200, status, approved)
        self.assertTrue(approved["apiKey"].startswith("tp_"))
        expires = server.datetime.fromisoformat(approved["expiresAt"].replace("Z", "+00:00"))
        self.assertIn((expires - server.datetime.now(server.UTC)).days, {89, 90})
        _status, me = self.api("/api/me", token=approved["apiKey"])
        self.assertEqual("work laptop", me["apiKeyName"])
        self.assertTrue(me["canPublish"])
        status, _again = self.redeem(minted["code"])
        self.assertEqual(410, status)

    def test_key_name_defaults_without_a_client_name(self) -> None:
        _status, _headers, body = self.mint(self.oidc_login())
        _status, approved = self.redeem(json.loads(body)["code"], None)
        _status, me = self.api("/api/me", token=approved["apiKey"])
        self.assertEqual(server.CONNECT_CLIENT_NAME, me["apiKeyName"])

    def test_device_codes_keep_their_device_login_name(self) -> None:
        _status, started = self.api("/api/auth/cli/start", "POST", {"clientName": "laptop"})
        cookie = self.oidc_login()
        csrf = self.csrf(cookie, "/cli/activate?code=" + started["userCode"])
        self.request("/cli/activate", "POST", cookies=[cookie],
                     form={"csrf": csrf, "code": started["userCode"], "decision": "approve", "confirm": "1"})
        _status, approved = self.redeem(started["deviceCode"], "other")
        _status, me = self.api("/api/me", token=approved["apiKey"])
        self.assertEqual("Device login: laptop", me["apiKeyName"])

    def test_device_flow_cannot_pose_as_a_connect_code(self) -> None:
        _status, started = self.api("/api/auth/cli/start", "POST", {"clientName": server.CONNECT_CLIENT_NAME})
        cookie = self.oidc_login()
        csrf = self.csrf(cookie, "/cli/activate?code=" + started["userCode"])
        self.request("/cli/activate", "POST", cookies=[cookie],
                     form={"csrf": csrf, "code": started["userCode"], "decision": "approve", "confirm": "1"})
        _status, approved = self.redeem(started["deviceCode"], "prod-deploy")
        _status, me = self.api("/api/me", token=approved["apiKey"])
        self.assertEqual("Device login: Dashboard connect", me["apiKeyName"])

    def test_html_mint_shows_the_command(self) -> None:
        cookie = self.oidc_login()
        status, headers, body = self.mint(cookie, json_reply=False)
        self.assertEqual(200, status, body[:300])
        self.assertIn("no-store", headers.get("Cache-Control", ""))
        code = re.search(rb"--code (tpc_[A-Za-z0-9_-]+)", body)[1].decode()
        self.assertIn(b"Expires in", body)
        self.assertIn(b"10:00", body)
        self.assertIn(b"Use browser approval instead", body)
        self.assertIn(b"Runs on a machine connected to Tailscale.", body)
        self.assertIn(b"Generate a new command", body)
        self.assertIn(b"npx -y github:justcarlson/taildoc connect", body)
        self.assertIn(b"uvx --from git+https://github.com/justcarlson/taildoc tailplan connect", body)
        self.assertIn(b"data-expires=", body)
        status, approved = self.redeem(code)
        self.assertEqual(200, status, approved)

    def test_mint_needs_csrf(self) -> None:
        cookie = self.oidc_login()
        status, _headers, _body = self.request("/connect/code", "POST", cookies=[cookie],
                                               headers={"Accept": "application/json"}, form={"csrf": "wrong"})
        self.assertEqual(403, status)
        self.assertNotIn("device.approve", self.event_names())

    def test_mint_needs_a_session(self) -> None:
        status, _headers, _body = self.request("/connect/code", "POST",
                                               headers={"Accept": "application/json"}, form={"csrf": "x"})
        self.assertIn(status, {401, 403})

    def test_viewer_cannot_mint(self) -> None:
        cookie = self.oidc_login(groups=["readers"])
        status, _headers, body = self.mint(cookie)
        self.assertEqual(403, status)
        self.assertFalse(json.loads(body)["ok"])
        status, _headers, body = self.mint(cookie, json_reply=False)
        self.assertEqual(403, status)
        self.assertNotIn(b"tpc_", body)
        self.assertNotIn("device.approve", self.event_names())

    def test_audit_row_names_the_user_code(self) -> None:
        self.mint(self.oidc_login())
        rows = self.events("device.approve")
        self.assertEqual(1, len(rows))
        row = rows[0]
        self.assertIs(row, server.check_audit_row(row))
        self.assertEqual("device_code", row.get("target_type"))
        self.assertRegex(row.get("target_id", ""), r"^[A-Z]{4}-[A-Z]{4}$")
        self.assertNotIn("tpc_", self.audit_lines.getvalue())

    def test_mint_rate_limit(self) -> None:
        cookie = self.oidc_login()
        csrf = self.csrf(cookie, "/connect")
        statuses = []
        for _ in range(server.CONNECT_CODE_LIMIT + 1):
            status, _headers, _body = self.request("/connect/code", "POST", cookies=[cookie],
                                                   headers={"Accept": "application/json"}, form={"csrf": csrf})
            statuses.append(status)
        self.assertEqual([200] * server.CONNECT_CODE_LIMIT + [429], statuses)

    def test_expired_connect_code_cannot_redeem(self) -> None:
        account = server.oidc_account_id(self.idp.issuer, "user-1")
        self.oidc_login()
        minted = self.store.create_connect_code(account, ttl=-1)
        status, _result = self.redeem(minted["code"])
        self.assertEqual(410, status)


class DeviceMissTests(ConnectCase):
    def test_unknown_codes_hit_a_limit(self) -> None:
        statuses = []
        for index in range(server.DEVICE_MISS_LIMIT + 1):
            status, _result = self.redeem(f"tpc_unknown-code-{index:04d}-padding")
            statuses.append(status)
        self.assertEqual([410] * server.DEVICE_MISS_LIMIT + [429], statuses)
        status, headers, _body = self.request("/api/auth/cli/poll", "POST", {"deviceCode": "tpc_valid-length-code"},
                                              headers={"Accept": "application/json"})
        self.assertEqual(429, status)
        self.assertGreaterEqual(int(headers["Retry-After"]), 1)

    def test_pending_polls_are_not_misses(self) -> None:
        _status, started = self.api("/api/auth/cli/start", "POST", {"clientName": "laptop"})
        for _ in range(server.DEVICE_MISS_LIMIT + 2):
            status, pending = self.redeem(started["deviceCode"])
            self.assertEqual((200, "pending"), (status, pending["status"]))


class ExpiringKeyTests(ConnectCase):
    def device_key(self) -> str:
        _status, _headers, body = self.mint(self.oidc_login())
        _status, approved = self.redeem(json.loads(body)["code"])
        return approved["apiKey"]

    def test_expiring_key_cannot_create_keys(self) -> None:
        key = self.device_key()
        status, result = self.api("/api/api-keys", "POST", {"name": "more"}, token=key)
        self.assertEqual(403, status)
        self.assertEqual("Expiring CLI keys cannot create new API keys.", result["error"])
        status, listed = self.api("/api/api-keys", token=key)
        self.assertEqual(200, status)
        self.assertEqual(1, len(listed["apiKeys"]))

    def test_named_key_still_creates_keys(self) -> None:
        key = self.create_key(self.oidc_login())
        status, result = self.api("/api/api-keys", "POST", {"name": "more"}, token=key)
        self.assertIn(status, {200, 201}, result)

    def test_expiring_key_cannot_sign_in_to_the_web(self) -> None:
        key = self.device_key()
        status, headers, body = self.request("/auth/sign-in")
        login = cookie_pair(headers["Set-Cookie"][0])
        status, headers, body = self.request("/auth/sign-in", "POST", cookies=[login],
                                             form={"csrf": form_csrf(body), "next": "/dashboard", "token": key})
        self.assertEqual(403, status)
        self.assertIn(b"Expiring CLI keys cannot sign in to the web.", body)
        self.assertFalse([value for value in headers["Set-Cookie"] if value.startswith("tailplan_session=")])
        self.assertIn("auth.denied", self.event_names())

    def test_bootstrap_and_named_keys_still_sign_in(self) -> None:
        self.assertTrue(self.bootstrap_session().startswith("tailplan_session="))
        key = self.create_key(self.oidc_login())
        status, headers, body = self.request("/auth/sign-in")
        login = cookie_pair(headers["Set-Cookie"][0])
        status, _headers, _body = self.request("/auth/sign-in", "POST", cookies=[login],
                                               form={"csrf": form_csrf(body), "next": "/dashboard", "token": key})
        self.assertEqual(303, status)

    def test_session_from_an_expiring_key_is_refused(self) -> None:
        account = server.oidc_account_id(self.idp.issuer, "user-1")
        self.oidc_login()
        created = self.store.create_key(account, "cli", server.DEVICE_KEY_TTL)
        identity = self.store.authenticate(created["token"], TOKEN)
        self.assertTrue(identity["apiKeyExpiresAt"])
        named = self.store.authenticate(self.create_key(self.oidc_login()), TOKEN)
        self.assertIsNone(named["apiKeyExpiresAt"])

    def key_session(self, account: str, key_id: str) -> tuple[str, str]:
        """Store a web session for an API key, as an older server did, and return its two cookies."""
        csrf = "c" * 48
        session_id = self.store.create_session(account_id=account, auth_method="api_key", csrf=csrf,
                                               ttl=3600, api_key_id=key_id)
        expires = int(server.time.time()) + 3600
        session = server.signed_value({"accountId": account, "apiKeyId": key_id, "csrf": csrf, "sid": session_id,
                                       "epoch": 0, "expires": expires}, SESSION_SECRET)
        view = server.signed_value({"t": "cookie", "h": server.sha256_text(session_id), "expires": expires},
                                   server.purpose_secret(SESSION_SECRET, "view"))
        return f"tailplan_session={session}", f"tailplan_view={view}"

    def test_old_web_sessions_from_an_expiring_key_stop_working(self) -> None:
        cookie = self.oidc_login(groups=["staff"])
        account = server.oidc_account_id(self.idp.issuer, "user-1")
        draft = self.upload("<title>Team plan</title>", workspace="team", visibility="workspace")
        path = f"/d/{draft['draftId']}/"
        expiring = self.store.create_key(account, "cli", server.DEVICE_KEY_TTL)["apiKey"]["id"]
        named = self.store.authenticate(self.create_key(cookie), TOKEN)["apiKeyId"]
        for key_id, works in ((named, True), (expiring, False)):
            with self.subTest(works=works):
                session, view = self.key_session(account, key_id)
                status, _headers, body = self.request("/dashboard", cookies=[session], headers={"Accept": "text/html"})
                self.assertEqual(works, status == 200 and b"Team plan" in body, (status, body[:200]))
                status, _headers, _body = self.request(path, cookies=[view], headers={"Accept": "text/html"})
                self.assertEqual(200 if works else 302, status)


class ActivateTests(ConnectCase):
    def start(self) -> dict:
        status, started = self.api("/api/auth/cli/start", "POST", {"clientName": "laptop"})
        self.assertEqual(200, status)
        return started

    def test_page_shows_client_source_and_grant(self) -> None:
        started = self.start()
        cookie = self.oidc_login(groups=["staff", "ops"])
        status, _headers, body = self.request("/cli/activate?code=" + started["userCode"], cookies=[cookie])
        self.assertEqual(200, status)
        self.assertIn(b"laptop", body)
        self.assertIn(b"127.0.0.1", body)
        self.assertIn(b"This creates a 90-day key that can publish to:", body)
        self.assertIn(b"team", body)
        self.assertIn(b"ops", body)
        self.assertIn(b'name="confirm" value="1" required', body)

    def test_unknown_source_has_a_note(self) -> None:
        started = self.store.start_device_login("script")
        cookie = self.oidc_login()
        _status, _headers, body = self.request("/cli/activate?code=" + started["userCode"], cookies=[cookie])
        self.assertIn(b"Approve only a sign-in that you started.", body)

    def test_approve_needs_confirmation(self) -> None:
        started = self.start()
        cookie = self.oidc_login()
        csrf = self.csrf(cookie, "/cli/activate?code=" + started["userCode"])
        status, _headers, body = self.request("/cli/activate", "POST", cookies=[cookie], form={
            "csrf": csrf, "code": started["userCode"], "decision": "approve"})
        self.assertEqual(400, status)
        self.assertIn(b"Confirm that the code matches your terminal", body)
        status, pending = self.redeem(started["deviceCode"])
        self.assertEqual((200, "pending"), (status, pending["status"]))
        self.assertNotIn("device.approve", self.event_names())
        status, _headers, body = self.request("/cli/activate", "POST", cookies=[cookie], form={
            "csrf": csrf, "code": started["userCode"], "decision": "approve", "confirm": "1"})
        self.assertEqual(200, status)
        self.assertIn(b"CLI approved", body)

    def test_unknown_code_without_confirmation_is_missing(self) -> None:
        cookie = self.oidc_login()
        csrf = self.csrf(cookie, "/cli/activate")
        status, _headers, _body = self.request("/cli/activate", "POST", cookies=[cookie], form={
            "csrf": csrf, "code": "BCDF-GHJK", "decision": "approve"})
        self.assertEqual(404, status)

    def test_deny_needs_no_confirmation(self) -> None:
        started = self.start()
        cookie = self.oidc_login()
        csrf = self.csrf(cookie, "/cli/activate")
        self.request("/cli/activate", "POST", cookies=[cookie],
                     form={"csrf": csrf, "code": started["userCode"], "decision": "deny"})
        status, denied = self.redeem(started["deviceCode"])
        self.assertEqual((403, "denied"), (status, denied["status"]))


class DashboardTests(ConnectCase):
    def test_viewer_starts_on_shared_with_a_banner(self) -> None:
        cookie = self.oidc_login(groups=["readers"])
        status, _headers, body = self.request("/dashboard", cookies=[cookie])
        self.assertEqual(200, status)
        self.assertIn(b'data-view="shared"', body)
        self.assertIn(b"Read-only access in <strong>team</strong>", body)
        self.assertIn(b'/connect#self-host">Deploy your own Tailplan</a>', body)
        self.assertNotIn(b"tailplan upload", body)
        self.assertNotIn(b"Connect to publish", body)
        status, _headers, body = self.request("/dashboard?view=active", cookies=[cookie])
        self.assertIn(b'data-view="active"', body)
        self.assertIn(b"You have no drafts of your own.", body)
        self.assertNotIn(b"tailplan upload", body)

    def test_publisher_gets_connect_and_empty_state(self) -> None:
        cookie = self.oidc_login()
        _status, _headers, body = self.request("/dashboard", cookies=[cookie])
        self.assertIn(b'data-view="active"', body)
        self.assertIn(b"Connect to publish", body)
        self.assertIn(b'class="button secondary sm" href="/connect"', body.replace(self.base.encode(), b""))
        self.assertNotIn(b"Read-only access", body)
        self.assertNotIn(b"tailplan upload", body)

    def test_viewer_connect_page_features_self_host(self) -> None:
        cookie = self.oidc_login(groups=["readers"])
        _status, _headers, body = self.request("/connect", cookies=[cookie])
        self.assertIn(b"Read-only access in <strong>team</strong>.", body)
        self.assertIn(b"Ask your Tailplan admin for editor access to publish here.", body)
        self.assertIn(b'class="card featured" id="self-host"', body)
        self.assertNotIn(b"Generate 10-min connect command", body)
        self.assertIn(b"init ./tailplan", body)
        self.assertIn(b"docker compose", body)


class HomeAndPathTests(unittest.TestCase):
    def test_home_shows_connect_and_init(self) -> None:
        page = server.home("http://host.test", render.CONNECT_SPEC_DEFAULTS)
        self.assertIn("npx -y github:justcarlson/taildoc connect http://host.test", page)
        self.assertIn("npx -y github:justcarlson/taildoc init ./tailplan", page)
        for link in ("/dashboard", "/connect", "/ui"):
            self.assertIn(f'href="http://host.test{link}"', page)
        self.assertNotIn("tailplan upload", page)

    def test_safe_next_path_allows_connect(self) -> None:
        self.assertEqual("/connect", server.safe_next_path("/connect"))
        self.assertEqual("/dashboard", server.safe_next_path("/connect/../x"))
        self.assertEqual("/dashboard", server.safe_next_path("//evil.test/connect"))

    def test_specs_come_from_env_and_reject_shell_text(self) -> None:
        with mock.patch.dict(os.environ, {"TAILPLAN_CONNECT_NPX_SPEC": "@acme/tailplan@1.2.3",
                                          "TAILPLAN_CONNECT_UVX_SPEC": "tailplan==1.2.3"}):
            self.assertEqual({"npx": "@acme/tailplan@1.2.3", "uvx": "tailplan==1.2.3"}, render.connect_specs())
        for bad in ("x; rm", "-y", "a b", "$(id)", "a`b", "x" * 300, "a'b"):
            with self.subTest(bad=bad), mock.patch.dict(os.environ, {"TAILPLAN_CONNECT_NPX_SPEC": bad}):
                self.assertEqual(render.CONNECT_SPEC_DEFAULTS["npx"], render.connect_specs()["npx"])

    def test_commands_quote_the_base_url_and_code(self) -> None:
        commands = render.connect_commands("https://a.test/x y", "tpc_abc", render.CONNECT_SPEC_DEFAULTS, ["team"])
        self.assertIn("connect 'https://a.test/x y' --code tpc_abc", commands["npxCode"])
        self.assertIn("team", commands["agentCode"])
        self.assertNotIn("npxCode", render.connect_commands("https://a.test", None, render.CONNECT_SPEC_DEFAULTS))


class AutoBaseUrlTests(unittest.TestCase):
    """TAILPLAN_BASE_URL=auto: only the trusted loopback proxy derives `https://<host>.ts.net`."""

    trust = True
    base_url = "auto"

    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        store = server.Store(Path(temporary.name) / "data")
        self.primary, self.proxy = server.create_servers(
            ("127.0.0.1", 0), ("127.0.0.1", 0), store=store, token=TOKEN, base_url=self.base_url,
            redirect_view_base_url="", session_secret="dedicated-session-secret-for-tests")
        self.proxy.trust_tailscale_identity = self.trust
        for listener in (self.primary, self.proxy):
            thread = threading.Thread(target=listener.serve_forever, daemon=True)
            thread.start()
            self.addCleanup(lambda listener=listener, thread=thread: (
                listener.shutdown(), listener.server_close(), thread.join()))

    def start(self, listener, headers: list[tuple[str, str]]) -> tuple[dict, dict]:
        """Return the origin that the home page links to, as a verification URI, for the given headers."""
        connection = HTTPConnection("127.0.0.1", listener.server_port, timeout=10)
        try:
            connection.putrequest("GET", "/", skip_host=True)
            for name, value in headers:
                connection.putheader(name, value)
            connection.endheaders()
            response = connection.getresponse()
            body = response.read().decode()
            origin = re.search(r'href="([^"]*)/dashboard"', body)[1]
            return {"verificationUri": origin + "/cli/activate"}, dict(response.getheaders())
        finally:
            connection.close()

    def test_device_start_uses_the_derived_origin(self) -> None:
        connection = HTTPConnection("127.0.0.1", self.proxy.server_port, timeout=10)
        try:
            connection.putrequest("POST", "/api/auth/cli/start", skip_host=True)
            connection.putheader("Host", "tailplan.tail1234.ts.net")
            connection.putheader("Content-Type", "application/json")
            connection.putheader("Content-Length", "2")
            connection.endheaders(b"{}")
            started = json.loads(connection.getresponse().read())
        finally:
            connection.close()
        expected = "https://tailplan.tail1234.ts.net" if self.trust else self.fallback()
        self.assertEqual(expected + "/cli/activate", started["verificationUri"])

    def sign_in_cookie(self, listener, host: str) -> str:
        connection = HTTPConnection("127.0.0.1", listener.server_port, timeout=10)
        try:
            connection.putrequest("GET", "/auth/sign-in", skip_host=True)
            connection.putheader("Host", host)
            connection.endheaders()
            response = connection.getresponse()
            response.read()
            return response.getheader("Set-Cookie") or ""
        finally:
            connection.close()

    def fallback(self) -> str:
        host, port = self.primary.server_address[:2]
        return f"http://{host}:{port}"

    def test_valid_ts_net_host_sets_the_origin(self) -> None:
        for header in ("Host", "X-Forwarded-Host"):
            with self.subTest(header=header):
                started, _headers = self.start(self.proxy, [(header, "Tailplan.Tail1234.TS.net.")])
                self.assertEqual("https://tailplan.tail1234.ts.net/cli/activate", started["verificationUri"])
        self.assertIn("Secure", self.sign_in_cookie(self.proxy, "tailplan.tail1234.ts.net"))

    def test_forwarded_host_wins_over_host(self) -> None:
        started, _ = self.start(self.proxy, [("Host", "a.tail1.ts.net"), ("X-Forwarded-Host", "b.tail1.ts.net")])
        self.assertEqual("https://b.tail1.ts.net/cli/activate", started["verificationUri"])

    def test_invalid_hosts_fall_back(self) -> None:
        bad = ["evil.test", "tail1234.ts.net", "tailplan.tail1.ts.net:8443", "tailplan.tail1.ts.net/x", "ts.net",
               "a..ts.net", "-a.ts.net", "a_b.ts.net", "evil.test#.ts.net", "a.ts.net.evil.test",
               "user@a.ts.net", "a.ts.net%0d%0a", "xn--é.ts.net", "a" * 64 + ".ts.net"]
        for host in bad:
            with self.subTest(host=host):
                started, _ = self.start(self.proxy, [("Host", host)])
                self.assertEqual(self.fallback() + "/cli/activate", started["verificationUri"])
        started, _ = self.start(self.proxy, [("Host", "good.tail1.ts.net"), ("X-Forwarded-Host", "evil.test")])
        self.assertEqual(self.fallback() + "/cli/activate", started["verificationUri"])
        started, _ = self.start(self.proxy, [("Host", "a.tail1.ts.net"), ("Host", "b.tail1.ts.net")])
        self.assertEqual(self.fallback() + "/cli/activate", started["verificationUri"])
        self.assertNotIn("Secure", self.sign_in_cookie(self.proxy, "evil.test"))

    def test_primary_listener_never_derives(self) -> None:
        started, _ = self.start(self.primary, [("Host", "tailplan.tail1234.ts.net")])
        self.assertEqual(self.fallback() + "/cli/activate", started["verificationUri"])


class AutoBaseUrlUntrustedTests(AutoBaseUrlTests):
    trust = False

    def test_valid_ts_net_host_sets_the_origin(self) -> None:
        started, _ = self.start(self.proxy, [("Host", "tailplan.tail1234.ts.net")])
        self.assertEqual(self.fallback() + "/cli/activate", started["verificationUri"])

    def test_forwarded_host_wins_over_host(self) -> None:
        self.test_valid_ts_net_host_sets_the_origin()


class AutoBaseUrlCaseTests(AutoBaseUrlTests):
    base_url = " AUTO "


class ConfiguredBaseUrlTests(unittest.TestCase):
    def test_configured_url_ignores_the_host_header(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        primary, proxy = server.create_servers(
            ("127.0.0.1", 0), ("127.0.0.1", 0), store=server.Store(Path(temporary.name) / "data"), token=TOKEN,
            base_url="https://fixed.test", redirect_view_base_url="", session_secret="dedicated-session-secret-x")
        proxy.trust_tailscale_identity = True
        self.assertFalse(proxy.auto_base_url)
        self.assertEqual("https://fixed.test", proxy.base_url)
        primary.server_close()
        proxy.server_close()


if __name__ == "__main__":
    unittest.main()
