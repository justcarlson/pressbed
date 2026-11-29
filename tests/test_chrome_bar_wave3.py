"""Cover Wave 3: the zero-JS `<tailplan-bar>` top bar on draft pages, its bypasses, and CLI read-back."""
from __future__ import annotations

import hashlib
import html
import re
import unittest
import urllib.request
from pathlib import Path
from unittest.mock import patch
from urllib.parse import quote, urlparse

from test_share import BundledReadbackTests, share
from test_sharing_wave1 import Wave1Case
from test_tailscale_viewer import ALICE, FRIEND, OWNER, ROSTER, ViewerCase

import tailplan_server as server

BAR_RE = re.compile(r"<tailplan-bar>.*?</tailplan-bar>", re.DOTALL)
DOC = "<!doctype html><html><head><title>Roadmap</title></head><body><main><h1>Roadmap</h1></main></body></html>"


def bar_of(body: str) -> str:
    """Return the one top bar in a page, or an empty string."""
    found = BAR_RE.findall(body)
    assert len(found) <= 1, "more than one top bar"
    return found[0] if found else ""


def without_bar(body: str) -> str:
    return BAR_RE.sub("", body)


class InjectionTests(unittest.TestCase):
    BAR = "<tailplan-bar>X</tailplan-bar>"

    def inject(self, doc: str) -> str:
        result = server.inject_chrome_bar(doc, self.BAR)
        self.assertIsNotNone(result)
        self.assertEqual(doc, result.replace(self.BAR, "", 1))
        return result

    def test_bar_is_the_first_child_of_body(self) -> None:
        self.assertIn("<body>" + self.BAR + "<main>", self.inject(DOC))

    def test_body_with_attributes(self) -> None:
        doc = '<!doctype html><head><title>T</title></head><body class="x y" data-a=\'>\'><p>Hi</p>'
        self.assertIn("data-a='>'>" + self.BAR + "<p>", self.inject(doc))

    def test_body_in_comments_and_raw_text_does_not_count(self) -> None:
        doc = ("<!doctype html><head><!-- <body> --><title>a <body> b</title>"
               "<script>var s = '<body>';</script><style>/* <body> */</style>"
               "</head><body id=real><p>Hi</p>")
        self.assertIn("<body id=real>" + self.BAR + "<p>", self.inject(doc))
        # A textarea starts the body, so the bar goes before it, and the <body> in its text never counts.
        doc = "<!doctype html><head><title>T</title><textarea><body></textarea></head><p>Hi</p>"
        self.assertIn("</title>" + self.BAR + "<textarea>", self.inject(doc))

    def test_no_body_tag_goes_after_head(self) -> None:
        doc = "<!doctype html><html><head><title>T</title></head ><main>Hi</main>"
        self.assertIn("</head >" + self.BAR + "<main>", self.inject(doc))

    def test_no_body_or_head_goes_before_the_first_body_content(self) -> None:
        doc = "<!doctype html><meta charset=utf-8><title>T</title>\n<main>Hi</main>"
        self.assertIn("</title>\n" + self.BAR + "<main>", self.inject(doc))
        self.assertTrue(self.inject("<!doctype html><title>T</title>Hello").endswith(self.BAR + "Hello"))
        self.assertTrue(self.inject("<!doctype html><title>T</title>").endswith(self.BAR))

    def test_character_references_keep_true_offsets(self) -> None:
        # Review F2: a reference must not move the parser offsets.
        doc = "<!doctype html><title>Caf&eacute; &amp; more</title><p>x</p>"
        self.assertIn("</title>" + self.BAR + "<p>", self.inject(doc))
        doc = "<!doctype html><head><title>&lt;&lt;&lt;&lt;&lt;&lt;&lt;&lt;</title></head><body><p>x</p>"
        self.assertIn("<body>" + self.BAR + "<p>", self.inject(doc))
        # A visible reference starts the implied body. A white-space reference does not.
        self.assertTrue(self.inject("<!doctype html><title>T</title>&nbsp;Hello").endswith(self.BAR + "&nbsp;Hello"))
        for space in ("&#x20;", "&#9;", "&#10;", "&#32;"):
            with self.subTest(space):
                result = self.inject(f"<!doctype html><title>T</title>{space}<main>Hi</main>")
                self.assertTrue(result.endswith(self.BAR + "<main>Hi</main>"), result)
        self.assertTrue(self.inject("<!doctype html><title>T</title>&#x41;bc").endswith(self.BAR + "&#x41;bc"))

    def test_nested_templates_and_foreign_bodies_do_not_count(self) -> None:
        # Review F3: a nested template closes only at its own end tag.
        doc = ("<!doctype html><head><template><template></template><body id=fake></template></head>"
               "<body id=real><p>x</p>")
        self.assertIn("<body id=real>" + self.BAR + "<p>", self.inject(doc))
        doc = "<!doctype html><title>T</title><template><template></template><p>in</p></template>\n<main>Hi</main>"
        self.assertIn("\n" + self.BAR + "<main>", self.inject(doc))
        # A <body> after content started is not the document body.
        doc = "<!doctype html><title>T</title><svg><foreignObject><body><p>x</p></body></foreignObject></svg>"
        self.assertIn("</title>" + self.BAR + "<svg>", self.inject(doc))

    def test_meta_chrome_off_turns_the_bar_off(self) -> None:
        for meta in ('<meta name="tailplan-chrome" content="off">', "<META NAME=Tailplan-Chrome CONTENT=OFF>",
                     "<meta content='off' name='tailplan-chrome'/>",
                     '<meta name="tailplan-chrome" content="&#111;ff">',
                     '<meta name="tailplan&#45;chrome" content="&#x6F;&#x66;&#x66;">'):
            with self.subTest(meta):
                self.assertIsNone(server.inject_chrome_bar(f"<head>{meta}</head><body>x", self.BAR))
        for meta in ('<meta name="tailplan-chrome" content="on">', "<!-- <meta name=tailplan-chrome content=off> -->",
                     "<script>'<meta name=tailplan-chrome content=off>'</script>"):
            with self.subTest(meta):
                self.assertIsNotNone(server.inject_chrome_bar(f"<head>{meta}</head><body>x", self.BAR))

    def test_bar_markup_uses_a_closed_shadow_root_and_holds_no_sensitive_data(self) -> None:
        manage = server.chrome_bar_html("https://t.test", manage=True, draft_id="abc123", title='A "<b>"',
                                        version=3, return_path="/d/abc123/share", share_url="https://t.test/x")
        self.assertTrue(manage.startswith('<tailplan-bar><template shadowrootmode="closed"><style>'))
        self.assertIn('href="https://t.test/dashboard"', manage)
        self.assertIn('href="https://t.test/dashboard/drafts/abc123"', manage)
        self.assertIn('href="https://t.test/dashboard/drafts/abc123/share?return=%2Fd%2Fabc123%2Fshare"', manage)
        self.assertIn("A &quot;&lt;b&gt;&quot;", manage)
        self.assertIn('<span class="chip">v3</span>', manage)
        self.assertNotIn("<script", manage)
        self.assertNotIn("popovertarget", manage)
        view = server.chrome_bar_html("https://t.test", manage=False, draft_id="abc123", title="T",
                                      version=1, return_path="/d/abc123", share_url="https://t.test/d/abc123/share")
        self.assertIn('href="https://t.test/dashboard?view=shared"', view)
        self.assertIn('popovertarget="tp-bar-link"', view)
        self.assertIn('<span class="url">https://t.test/d/abc123/share</span>', view)
        self.assertNotIn("/dashboard/drafts/", view)
        for css in (":host{all:initial!important", "@media print{:host{display:none!important}}",
                    "@supports (container-type:scroll-state)", "user-select:all", "env(safe-area-inset-top,0px)"):
            with self.subTest(css):
                self.assertIn(css, manage)
        self.assertNotRegex(server.CHROME_BAR_CSS, r"\d(?:rem|em)\b")

    def test_bar_css_has_valid_fonts_and_screen_only_root_rules(self) -> None:
        # Review F4: `inherit` is not valid inside the `font` shorthand.
        self.assertNotRegex(server.CHROME_BAR_CSS, r"font:(?!inherit[;}])[^;}]*\binherit\b")
        self.assertIn("font-weight:400;font-size:13px;line-height:18px;", server.CHROME_BAR_CSS)
        # Review F5: the host is fixed to the viewport, and every root rule is for screens only.
        self.assertIn("position:fixed!important;top:0!important", server.CHROME_BAR_CSS)
        host_rule = server.CHROME_BAR_CSS.split("}", 1)[0]
        self.assertNotIn("position:absolute", host_rule)
        self.assertIn("animation-timeline:scroll(root block)", server.CHROME_BAR_CSS)
        root = server.CHROME_ROOT_CSS
        self.assertTrue(root.startswith("@media screen{"))
        self.assertEqual(root.count("{"), root.count("}"))
        depth = 0
        for index, char in enumerate(root):
            depth += {"{": 1, "}": -1}.get(char, 0)
            if depth == 0 and char == "}":
                self.assertEqual(len(root) - 1, index, "a root rule is outside @media screen")
                break
        self.assertIn("scroll-padding-top:calc(44px + env(safe-area-inset-top,0px))", root)


class OidcChromeTests(Wave1Case):
    def get(self, path: str, cookie: str | None = None, *, method: str = "GET",
            headers: dict | None = None, token: str | None = None) -> tuple[int, dict, str]:
        status, response_headers, body = self.request(
            path, method, cookies=[cookie] if cookie else None, token=token,
            headers={"Accept": "text/html", **(headers or {})})
        return status, response_headers, body.decode()

    def stored(self, draft_id: str | None = None) -> str:
        draft, _version, doc, _scripts, _redirect = self.store.get_page(draft_id or self.draft_id, None, "")
        return doc

    def view_events(self) -> int:
        return len(self.store.list_audit(limit=500, event="draft.view"))

    def assert_no_bar(self, headers: dict, body: str) -> None:
        self.assertNotIn("<tailplan-bar>", body)
        self.assertNotIn("X-Tailplan-Chrome", headers)

    def test_owner_share_page_gets_the_manage_bar(self) -> None:
        status, headers, body = self.get(f"/d/{self.draft_id}/share", self.zach)
        self.assertEqual(200, status)
        self.assertEqual("bar", headers["X-Tailplan-Chrome"])
        bar = bar_of(body)
        self.assertIn(f'href="{self.base}/dashboard" target="_top">', bar)
        self.assertIn('<span class="name">Roadmap</span><span class="chip">v1</span>', bar)
        self.assertIn(f'href="{self.base}/dashboard/drafts/{self.draft_id}" target="_top">Details</a>', bar)
        share_href = (f"{self.base}/dashboard/drafts/{self.draft_id}/share?return="
                      + quote(f"/d/{self.draft_id}/share", safe=""))
        self.assertIn(f'href="{share_href}" target="_top">Share</a>', bar)
        self.assertEqual(str(len(body.encode())), headers["Content-Length"])
        # The stored page has no body tag, so the bar follows the link preview head.
        self.assertIn("</head><tailplan-bar>", body)
        self.assertIn('property="og:title"', body)

    def test_versioned_share_and_page_views_get_the_bar(self) -> None:
        for path in (f"/d/{self.draft_id}/v/1/share", f"/d/{self.draft_id}", f"/d/{self.draft_id}/v/1"):
            with self.subTest(path):
                status, headers, body = self.get(path, self.zach)
                self.assertEqual(200, status)
                self.assertEqual("bar", headers["X-Tailplan-Chrome"])
                self.assertIn(f"return={quote(path, safe='')}", bar_of(body))
        _status, _headers, body = self.get(f"/d/{self.draft_id}", self.zach)
        self.assertEqual(self.stored(), without_bar(body))

    def test_page_view_keeps_the_stored_digest_and_a_true_length(self) -> None:
        status, headers, body = self.get(f"/d/{self.draft_id}", self.zach)
        self.assertEqual(200, status)
        self.assertEqual(hashlib.sha256(self.stored().encode()).hexdigest(), headers["X-Tailplan-Content-SHA256"])
        self.assertEqual(str(len(body.encode())), headers["Content-Length"])
        status, head_headers, head_body = self.get(f"/d/{self.draft_id}", self.zach, method="HEAD")
        self.assertEqual("", head_body)
        self.assertEqual(headers["Content-Length"], head_headers["Content-Length"])
        self.assertEqual("bar", head_headers["X-Tailplan-Chrome"])

    def test_editor_and_admin_get_the_manage_bar(self) -> None:
        for cookie in (self.collab, self.boss):
            with self.subTest(cookie=cookie[:24]):
                _status, headers, body = self.get(f"/d/{self.draft_id}/share", cookie)
                self.assertEqual("bar", headers["X-Tailplan-Chrome"])
                self.assertIn(">Share</a>", bar_of(body))

    def test_viewer_gets_the_copy_link_bar(self) -> None:
        _status, headers, body = self.get(f"/d/{self.draft_id}", self.viewer)
        self.assertEqual("bar", headers["X-Tailplan-Chrome"])
        bar = bar_of(body)
        self.assertIn(f'href="{self.base}/dashboard?view=shared" target="_top">', bar)
        self.assertIn('<button class="btn" type="button" popovertarget="tp-bar-link">Copy link</button>', bar)
        self.assertIn(f'<span class="url">{self.base}/d/{self.draft_id}/share</span>', bar)
        for hidden in ("/dashboard/drafts/", ">Share</a>", ">Details</a>", "Roadmap"):
            with self.subTest(hidden):
                self.assertNotIn(hidden, bar)

    def test_bar_holds_no_email_workspace_visibility_or_token(self) -> None:
        for cookie in (self.zach, self.viewer):
            _status, _headers, body = self.get(f"/d/{self.draft_id}/share?tv=bogus&x=1", cookie)
            bar = bar_of(body)
            self.assertTrue(bar)
            for secret in ("example.test", "Zach", "collab", "workspace", "csrf", "tv=", "actorLogin",
                           self.csrf(self.zach)):
                with self.subTest(secret=secret):
                    self.assertNotIn(secret, bar)

    def test_encoded_view_token_never_reaches_the_return_link(self) -> None:
        # Review F1: `%74v` decodes to `tv`.
        for query in ("tv=SECRET_TOKEN", "%74v=SECRET_TOKEN", "%74%76=SECRET_TOKEN", "t%76=SECRET_TOKEN"):
            with self.subTest(query):
                _status, _headers, body = self.get(f"/d/{self.draft_id}/share?{query}&x=1", self.zach)
                bar = bar_of(body)
                self.assertIn(quote(f"/d/{self.draft_id}/share?x=1", safe=""), bar)
                self.assertNotIn("SECRET_TOKEN", bar)

    def test_link_draft_bar_for_a_signed_in_owner_only(self) -> None:
        draft = self.upload("<title>Open</title><p>Body</p>", token=self.zach_key, visibility="link")
        path = f"/d/{draft['draftId']}"
        events = self.view_events()
        status, headers, body = self.get(path)
        self.assertEqual(200, status)
        self.assert_no_bar(headers, body)
        self.assertEqual([], headers["Set-Cookie"])
        status, headers, body = self.get(path, self.zach)
        self.assertEqual(200, status)
        self.assertEqual("bar", headers["X-Tailplan-Chrome"])
        self.assertIn(">Share</a>", bar_of(body))
        # The bar lookup writes no audit event and sets no cookie.
        self.assertEqual([], headers["Set-Cookie"])
        self.assertEqual(events, self.view_events())

    def test_byte_exact_bypasses(self) -> None:
        stored = self.stored()
        cases = {
            "raw": (f"/d/{self.draft_id}/raw", {}, None),
            "content": (f"/d/{self.draft_id}/content", {}, None),
            "v raw": (f"/d/{self.draft_id}/v/1/raw", {}, None),
            "v content": (f"/d/{self.draft_id}/v/1/content", {}, None),
            "verify": (f"/d/{self.draft_id}?verify=abc", {}, None),
            "chrome=0": (f"/d/{self.draft_id}?chrome=0", {}, None),
            "cli agent": (f"/d/{self.draft_id}", {"User-Agent": "tailplan-share/2.0"}, None),
            "bearer": (f"/d/{self.draft_id}", {}, self.zach_key),
        }
        for name, (path, headers, token) in cases.items():
            with self.subTest(name):
                status, response_headers, body = self.get(path, None if token else self.zach,
                                                          headers=headers, token=token)
                self.assertEqual(200, status)
                self.assert_no_bar(response_headers, body)
                self.assertEqual(stored, body)
                self.assertEqual(hashlib.sha256(body.encode()).hexdigest(),
                                 response_headers["X-Tailplan-Content-SHA256"])
        _status, headers, body = self.get(f"/d/{self.draft_id}/share?chrome=0", self.zach)
        self.assert_no_bar(headers, body)
        _status, headers, _body = self.request(f"/d/{self.draft_id}/preview.png", cookies=[self.zach])
        self.assertNotIn("X-Tailplan-Chrome", headers)
        self.assertEqual("image/png", headers["Content-Type"])

    def test_meta_opt_out_keeps_the_stored_bytes(self) -> None:
        doc = '<title>Kiosk</title><meta name="Tailplan-Chrome" content="OFF"><p>Body</p>'
        draft = self.upload(doc, token=self.zach_key)
        _status, headers, body = self.get(f"/d/{draft['draftId']}", self.zach)
        self.assert_no_bar(headers, body)
        self.assertEqual(self.stored(draft["draftId"]), body)

    def test_csp_and_frame_headers_do_not_change(self) -> None:
        plain = self.draft_id
        scripted = self.upload("<title>Calc</title><p id=o></p><script>o.textContent=1</script>",
                               token=self.zach_key)["draftId"]
        for draft_id, scripts in ((plain, False), (scripted, True)):
            with self.subTest(scripts=scripts):
                _status, with_bar, body = self.get(f"/d/{draft_id}", self.zach)
                _status, bare, _body = self.get(f"/d/{draft_id}?chrome=0", self.zach)
                self.assertTrue(bar_of(body))
                self.assertEqual(server.draft_content_security_policy(allow_inline_scripts=scripts),
                                 with_bar["Content-Security-Policy"])
                for name in ("Content-Security-Policy", "X-Frame-Options", "X-Content-Type-Options",
                             "Referrer-Policy", "Cache-Control"):
                    self.assertEqual(bare[name], with_bar[name])
                csp = with_bar["Content-Security-Policy"]
                self.assertIn("frame-ancestors 'none'", csp)
                self.assertEqual("DENY", with_bar["X-Frame-Options"])
                for weak in ("allow-same-origin", "connect-src 'self'", "form-action 'self'", "nonce-"):
                    self.assertNotIn(weak, csp)
                if scripts:
                    self.assertIn("sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox", csp)
                else:
                    self.assertIn("script-src 'none'", csp)

    def test_multi_page_views_get_the_bar_and_tokens_skip_bar_links(self) -> None:
        files = [{"path": "index.html", "html": '<title>Site</title><body><a href="about.html">About</a>'},
                 {"path": "about.html", "html": "<title>About</title><body><p>About</p>"}]
        draft = self.upload(token=self.zach_key, files=files, filename="site", workspace="collab",
                            visibility="workspace")
        draft_id = draft["draftId"]
        for path in (f"/d/{draft_id}/", f"/d/{draft_id}/about", f"/d/{draft_id}/share"):
            with self.subTest(path):
                status, headers, body = self.get(path, self.zach)
                self.assertEqual(200, status)
                self.assertEqual("bar", headers["X-Tailplan-Chrome"])
                self.assertNotIn("tv=", bar_of(body))
                self.assertTrue(any(cookie.startswith("pressbed_view=") for cookie in headers["Set-Cookie"]))
        _status, _headers, body = self.get(f"/d/{draft_id}/share", self.zach)
        self.assertRegex(without_bar(body), r'href="about\.html\?tv=[^"]+"')

    def test_multi_page_raw_and_content_stay_byte_exact(self) -> None:
        # Review F7: raw and content aliases get no view token links in a multi-page draft.
        files = [{"path": "index.html", "html": '<title>Site</title><body><a href="about.html">About</a>'},
                 {"path": "about.html", "html": '<title>About</title><body><a href="index.html">Home</a>'}]
        draft = self.upload(token=self.zach_key, files=files, filename="site", workspace="collab",
                            visibility="workspace")
        draft_id = draft["draftId"]
        stored = self.store.get_page(draft_id, None, "")[2]
        for prefix in (f"/d/{draft_id}", f"/d/{draft_id}/v/1"):
            for alias in ("raw", "content"):
                path = f"{prefix}/{alias}"
                with self.subTest(path):
                    status, headers, body = self.get(path, self.zach)
                    self.assertEqual(200, status, body)
                    self.assert_no_bar(headers, body)
                    self.assertNotIn("tv=", body)
                    self.assertEqual(stored, body)
                    self.assertEqual(hashlib.sha256(body.encode()).hexdigest(),
                                     headers["X-Tailplan-Content-SHA256"])


class PassiveChromeTests(ViewerCase):
    def get(self, path: str, login: str | None, **options) -> tuple[int, dict, str]:
        status, headers, body = self.request(path, login=login, **options)
        return status, headers, body.decode()

    def test_owner_login_gets_the_manage_bar_and_writes_nothing(self) -> None:
        draft_id = self.draft("Owner Plan")
        before = self.state()
        for path in (f"/d/{draft_id}", f"/d/{draft_id}/share"):
            with self.subTest(path):
                status, headers, body = self.get(path, OWNER)
                self.assertEqual(200, status)
                self.assertEqual("bar", headers["X-Tailplan-Chrome"])
                bar = bar_of(body)
                self.assertIn(">Share</a>", bar)
                self.assertNotIn(OWNER, bar)
                self.assertIsNone(headers.get("Set-Cookie"))
        self.assertEqual(before, self.state())

    def test_editor_login_manages_and_viewer_login_copies(self) -> None:
        draft_id = self.draft("Team Plan", workspace="collab", visibility="workspace")
        _status, headers, body = self.get(f"/d/{draft_id}", ROSTER)
        self.assertEqual("bar", headers["X-Tailplan-Chrome"])
        self.assertIn(">Share</a>", bar_of(body))
        _status, headers, body = self.get(f"/d/{draft_id}", ALICE)
        self.assertEqual("bar", headers["X-Tailplan-Chrome"])
        self.assertIn("Copy link", bar_of(body))
        self.assertNotIn(">Share</a>", bar_of(body))

    def test_passive_share_link_signs_in_and_returns_to_the_draft(self) -> None:
        # Review F8: Share -> sign-in `next` -> Quick-Share -> "Back to draft" for an owner and an editor.
        owner_draft = self.draft("Owner Plan")
        team_draft = self.draft("Team Plan", workspace="collab", visibility="workspace")
        for login, draft_id in ((OWNER, owner_draft), (ROSTER, team_draft)):
            with self.subTest(login=login):
                back = f"/d/{draft_id}/share"
                _status, _headers, body = self.get(back, login)
                href = html.unescape(re.search(r'href="([^"]+)" target="_top">Share</a>', bar_of(body))[1])
                share_path = urlparse(href).path + "?" + urlparse(href).query
                self.assertEqual(f"/dashboard/drafts/{draft_id}/share?return={quote(back, safe='')}", share_path)
                status, headers, body = self.get(share_path, login)
                self.assertEqual(200, status)
                login_cookie = next(value.split(";", 1)[0] for value in headers.get_all("Set-Cookie")
                                    if value.startswith("tailplan_login="))
                csrf = re.search(r'name="csrf" value="([^"]+)"', body)[1]
                self.assertIn(f'name="next" value="{html.escape(share_path, quote=True)}"', body)
                status, headers, _body = self.get("/auth/sign-in", login, method="POST", cookies=[login_cookie],
                                                  form={"csrf": csrf, "method": "tailscale", "next": share_path})
                self.assertIn(status, {302, 303})
                self.assertTrue(headers["Location"].endswith(share_path), headers["Location"])
                session = next(value.split(";", 1)[0] for value in headers.get_all("Set-Cookie")
                               if value.startswith("pressbed_session="))
                status, _headers, body = self.get(share_path, login, cookies=[session])
                self.assertEqual(200, status)
                self.assertIn(f'href="{self.proxy.base_url.rstrip("/")}{back}">← Back to draft</a>', body)

    def test_unmatched_guest_gets_no_bar_on_a_link_draft(self) -> None:
        draft_id = self.draft("Open Plan", visibility="link")
        status, headers, body = self.get(f"/d/{draft_id}", FRIEND)
        self.assertEqual(200, status)
        self.assertNotIn("<tailplan-bar>", body)
        self.assertIsNone(headers.get("X-Tailplan-Chrome"))
        status, headers, body = self.get(f"/d/{draft_id}", None)
        self.assertNotIn("<tailplan-bar>", body)

    def test_signed_in_tailnet_guest_gets_no_bar(self) -> None:
        draft_id = self.draft("Open Plan", visibility="link")
        status, session = self.tailscale_sign_in(ROSTER)
        self.assertIsNotNone(session, status)
        _status, headers, _body = self.get(f"/d/{draft_id}", ROSTER, cookies=[session])
        self.assertEqual("bar", headers.get("X-Tailplan-Chrome"))
        # Take the roster rule away: the live session is now a tailnet guest.
        rules = [rule for rule in self.policy["rules"] if rule["match"].get("email") != ROSTER]
        for listener in (self.primary, self.proxy):
            listener.auth.policy = server.RBACPolicy({**self.policy, "rules": rules})
        for path in (f"/d/{draft_id}", f"/d/{draft_id}/share"):
            with self.subTest(path):
                status, headers, body = self.get(path, ROSTER, cookies=[session])
                self.assertEqual(200, status)
                self.assertNotIn("<tailplan-bar>", body)
                self.assertIsNone(headers.get("X-Tailplan-Chrome"))

    def test_legacy_cli_readback_stays_byte_exact_with_a_login_header(self) -> None:
        draft_id = self.draft("CLI Plan")
        stored = self.store.get_page(draft_id, None, "")[2]
        for options in ({"headers": {"User-Agent": "tailplan-share/2.0"}},
                        {"headers": {"User-Agent": "tailplan-share/2.0"}, "token": "bootstrap-test"}):
            with self.subTest(options=options):
                status, headers, body = self.get(f"/d/{draft_id}?verify=abc", OWNER, **options)
                self.assertEqual(200, status)
                self.assertEqual(stored, body)
                self.assertIsNone(headers.get("X-Tailplan-Chrome"))

        def opener(request, timeout):
            request.add_header("Tailscale-User-Login", OWNER)
            return urllib.request.urlopen(request, timeout=timeout)

        url = f"http://127.0.0.1:{self.proxy.server_port}/d/{draft_id}"
        share.verify_readback(url, stored, opener=opener)
        share.verify_readback(url, stored, opener=opener, token="bootstrap-test")


class CliReadbackTests(BundledReadbackTests):
    def spy_publish(self, source: Path, home: Path, base_url: str) -> list[str]:
        urls = []
        real = share.verify_readback

        def spy(url, expected, **kwargs):
            urls.append(url)
            return real(url, expected, **kwargs)

        with patch.object(share, "verify_readback", spy):
            self.publish(source, home, base_url)
        return urls

    def test_html_and_folder_uploads_read_back_stored_content(self) -> None:
        with self.live_server() as (root, home, base_url):
            page = root / "page.html"
            page.write_text("<!doctype html><title>Page</title><p>Body</p>", encoding="utf-8")
            urls = self.spy_publish(page, home, base_url)
            self.assertEqual(1, len(urls))
            self.assertRegex(urls[0], r"/d/[a-z0-9-]+/v/1/content$")
            page.write_text("<!doctype html><title>Page</title><p>Body two</p>", encoding="utf-8")
            self.assertRegex(self.spy_publish(page, home, base_url)[0], r"/v/2/content$")
            folder = root / "site"
            folder.mkdir()
            (folder / "index.html").write_text("<title>Home</title><a href=about.html>About</a>", encoding="utf-8")
            (folder / "about.html").write_text("<title>About</title><p>About</p>", encoding="utf-8")
            self.assertRegex(self.spy_publish(folder, home, base_url)[0], r"/v/1/content$")


if __name__ == "__main__":
    unittest.main()
