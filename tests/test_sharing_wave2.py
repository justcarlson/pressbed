"""Cover Wave 2 sharing: the Quick-Share page, JSON sharing posts, and the share panel markup."""
from __future__ import annotations

import json
import re
import unittest

from test_sharing_wave1 import NOT_FOUND_API, Wave1Case

import tailplan_server as server
from tailplan_web import render


class SharePageTests(Wave1Case):
    def share(self, cookie: str | None, query: str = "", *, ref: str | None = None,
              headers: dict | None = None) -> tuple[int, dict, str]:
        path = f"/dashboard/drafts/{ref or self.draft_id}/share{query}"
        status, response_headers, body = self.request(path, cookies=[cookie] if cookie else None, headers=headers)
        return status, response_headers, body.decode()

    def test_signed_out_caller_gets_the_sign_in_page(self) -> None:
        status, headers, body = self.share(None)
        self.assertNotIn("Roadmap", body)
        if status in {302, 303}:
            self.assertIn("/auth/", headers["Location"])
        else:
            self.assertEqual(200, status)
            self.assertIn("Sign in", body)

    def test_owner_gets_the_panel_with_no_script_needed(self) -> None:
        status, _headers, body = self.share(self.zach)
        self.assertEqual(200, status)
        self.assertIn("<title>Share Roadmap", body)
        self.assertIn('<h1 class="share-title">Roadmap</h1>', body)
        self.assertIn('data-share-panel', body)
        self.assertIn("You own this draft.", body)
        # The default back link goes to the details page.
        self.assertIn(f'href="{self.base}{self.detail}">← Details</a>', body)
        # Each form posts back to the share page.
        self.assertIn(f'name="next" value="/dashboard/drafts/{self.draft_id}/share"', body)

    def test_return_picks_the_back_link(self) -> None:
        cases = {
            "?return=/dashboard": (f'href="{self.base}/dashboard">← Drafts</a>', "/share?return=/dashboard"),
            f"?return=/d/{self.draft_id}/": (f'href="{self.base}/d/{self.draft_id}/">← Back to draft</a>',
                                             f"/share?return=/d/{self.draft_id}/"),
        }
        for query, (link, next_path) in cases.items():
            with self.subTest(query):
                status, _headers, body = self.share(self.zach, query)
                self.assertEqual(200, status)
                self.assertIn(link, body)
                self.assertIn(f'name="next" value="/dashboard/drafts/{self.draft_id}{next_path}"', body)

    def test_unsafe_return_falls_back_to_details(self) -> None:
        for value in ("https://evil.test/", "//evil.test", "/auth/sign-out", "javascript:alert(1)", "/dashboardx"):
            with self.subTest(value):
                status, _headers, body = self.share(self.zach, "?return=" + value)
                self.assertEqual(200, status)
                self.assertIn(f'href="{self.base}{self.detail}">← Details</a>', body)
                self.assertNotIn("evil.test", body)

    def test_return_to_a_cli_page_falls_back_to_details(self) -> None:
        # Only a dashboard page or a draft page is a back target for the share page.
        for value in ("/cli/auth", "/cli/auth/keys", "/cli/activate"):
            with self.subTest(value):
                status, _headers, body = self.share(self.zach, "?return=" + value)
                self.assertEqual(200, status)
                self.assertIn(f'href="{self.base}{self.detail}">← Details</a>', body)
                self.assertNotIn(f'href="{self.base}{value}">←', body)

    def test_viewer_is_sent_to_the_public_share_page(self) -> None:
        status, headers, _body = self.share(self.viewer)
        self.assertEqual(303, status)
        self.assertEqual(f"{self.base}/d/{self.draft_id}/share", headers["Location"])

    def test_editor_sees_the_panel_without_seen_by(self) -> None:
        self.request(f"/d/{self.draft_id}/", cookies=[self.viewer])
        status, _headers, body = self.share(self.collab, "?return=/dashboard")
        self.assertEqual(200, status)
        self.assertIn("You can edit this draft and its sharing.", body)
        self.assertIn('class="sp-add"', body)
        self.assertNotIn("Seen by", body)
        # An editor cannot move the workspace.
        self.assertNotIn('class="sp-ws"', body)
        status, _headers, body = self.share(self.zach)
        self.assertIn("Seen by", body)
        self.assertIn("Vic Viewer", body)

    def test_stranger_and_missing_drafts_get_one_404(self) -> None:
        missing_status, _headers, missing = self.share(self.stranger, ref="zzzzzz-missing")
        status, _headers, body = self.share(self.stranger)
        self.assertEqual((404, 404), (missing_status, status))
        self.assertEqual(missing, body)
        self.assertNotIn("Roadmap", body)
        self.assertIn("Draft not found", body)

    def test_disabled_draft_is_a_404_for_the_editor(self) -> None:
        csrf = self.csrf(self.zach)
        self.request(self.detail + "/disable", "POST", cookies=[self.zach], form={"csrf": csrf, "reason": "x"})
        self.assertEqual(404, self.share(self.collab)[0])
        self.assertEqual(200, self.share(self.zach)[0])
        self.assertEqual(200, self.share(self.boss)[0])

    def test_misses_use_the_viewer_limiter(self) -> None:
        self.primary.viewer_404_limit = 2
        self.assertEqual(404, self.share(self.stranger)[0])
        self.assertEqual(404, self.share(self.stranger, ref="zzzzzz-missing")[0])
        status, headers, _body = self.share(self.stranger)
        self.assertEqual(429, status)
        self.assertGreaterEqual(int(headers["Retry-After"]), 1)

    def test_owner_visits_do_not_count_as_misses(self) -> None:
        self.primary.viewer_404_limit = 2
        for _ in range(5):
            self.assertEqual(200, self.share(self.zach)[0])

    def test_json_mode_returns_the_payload_and_the_panel(self) -> None:
        status, _headers, body = self.share(self.zach, "?format=json&return=/dashboard")
        self.assertEqual(200, status)
        data = json.loads(body)
        self.assertTrue(data["ok"])
        self.assertEqual(self.draft_id, data["draftId"])
        self.assertTrue(data["shareUrl"].endswith(f"/d/{self.draft_id}/share"))
        self.assertNotIn("/dashboard", data["shareUrl"])
        self.assertEqual("members of the collab workspace can open it", data["copyNote"])
        self.assertIn("data-share-panel", data["panelHtml"])
        # The sheet panel returns to the page that opened it.
        self.assertIn('name="next" value="/dashboard"', data["panelHtml"])
        status, _headers, body = self.share(self.stranger, "?format=json")
        self.assertEqual((404, NOT_FOUND_API), (status, json.loads(body)))
        status, _headers, body = self.share(self.collab, headers={"Accept": "application/json"})
        self.assertEqual(200, status)
        self.assertNotIn("seenBy", json.loads(body))


class SharingJsonPostTests(Wave1Case):
    def post_json(self, cookie: str, suffix: str, payload: dict) -> tuple[int, dict]:
        csrf = self.csrf(cookie)
        return self.api(f"{self.detail}/sharing{suffix}", "POST", {"csrf": csrf, **payload}, cookies=[cookie])

    def test_json_posts_return_the_payload(self) -> None:
        status, body = self.post_json(self.zach, "", {"visibility": "private"})
        self.assertEqual(200, status, body)
        self.assertEqual("private", body["visibility"])
        self.assertEqual("Only you can open this", body["audienceSummary"])
        self.assertEqual("only you can open it", body["copyNote"])
        self.assertIn('<option value="private" selected>', body["panelHtml"])
        status, body = self.post_json(self.zach, "/grants", {"value": "friend@example.test"})
        self.assertEqual(200, status, body)
        self.assertIn({"type": "email", "value": "friend@example.test", "role": "viewer"},
                      [{k: grant[k] for k in ("type", "value", "role")} for grant in body["grants"]])
        status, body = self.post_json(self.zach, "/grants",
                                      {"type": "email", "value": "friend@example.test", "role": "editor"})
        self.assertEqual(200, status, body)
        self.assertEqual(["editor"], [grant["role"] for grant in body["grants"]])
        status, body = self.post_json(self.zach, "/revoke", {"type": "email", "value": "friend@example.test"})
        self.assertEqual((200, []), (status, body["grants"]))

    def test_json_errors_keep_their_codes(self) -> None:
        cases = (
            ("", {}, 400),
            ("", {"visibility": "bogus"}, 400),
            ("/grants", {"value": "!!"}, 400),
            ("/grants", {"value": "a@example.test", "role": "owner"}, 400),
            ("", {"workspace": "family"}, 403),
            ("/revoke", {"type": "email", "value": "nobody@example.test"}, 404),
        )
        for suffix, payload, code in cases:
            with self.subTest(suffix=suffix, payload=payload):
                status, body = self.post_json(self.zach, suffix, payload)
                self.assertEqual(code, status, body)
                self.assertFalse(body["ok"])
                self.assertTrue(body["error"])
        status, body = self.post_json(self.viewer, "", {"visibility": "link"})
        self.assertEqual(403, status)
        self.assertFalse(body["ok"])

    def test_visibility_above_the_server_maximum_is_422(self) -> None:
        self.primary.auth = server.AuthConfig(
            modes=self.primary.auth.modes, policy=self.primary.auth.policy, viewer_mode=self.primary.auth.viewer_mode,
            max_visibility="workspace", oidc=self.primary.auth.oidc, link_emails=self.primary.auth.link_emails)
        status, body = self.post_json(self.zach, "", {"visibility": "link"})
        self.assertEqual(422, status, body)
        self.assertFalse(body["ok"])

    def test_form_posts_redirect_to_a_safe_next(self) -> None:
        csrf = self.csrf(self.zach, self.detail)
        share = f"/dashboard/drafts/{self.draft_id}/share?return=/dashboard"
        cases = ((share, share), ("https://evil.test/", self.detail), (None, self.detail),
                 (share + "#sharing", share))
        for next_path, expected in cases:
            with self.subTest(next_path):
                form = {"csrf": csrf, "visibility": "private"}
                if next_path is not None:
                    form["next"] = next_path
                status, headers, _body = self.request(self.detail + "/sharing", "POST", cookies=[self.zach],
                                                      form=form)
                self.assertEqual(303, status)
                self.assertEqual(self.base + expected, headers["Location"])

    def test_post_to_the_share_page_is_a_404(self) -> None:
        # `share` is a page, so a POST to it never reaches a draft change.
        csrf = self.csrf(self.zach)
        status, body = self.api(f"{self.detail}/share", "POST", {"csrf": csrf, "reason": "x"}, cookies=[self.zach])
        self.assertEqual(404, status, body)
        self.assertFalse(body["ok"])
        status, _headers, raw = self.request(f"{self.detail}/share", "POST", cookies=[self.zach],
                                             form={"csrf": self.csrf(self.zach, self.detail)})
        self.assertEqual(404, status)
        self.assertNotIn(b"Forbidden", raw)
        status, body = self.api(f"{self.detail}/share", "POST", {"csrf": self.csrf(self.viewer)}, cookies=[self.viewer])
        self.assertEqual(404, status, body)
        self.assertEqual(200, self.request(f"{self.detail}/share", cookies=[self.zach])[0])
        self.assertIsNone(server.DASHBOARD_DRAFT_RE.fullmatch("/dashboard/drafts/share"))
        self.assertIn("share", server.RESERVED_SLUGS)

    def test_form_grant_without_type_still_works(self) -> None:
        csrf = self.csrf(self.zach, self.detail)
        status, headers, _body = self.request(
            self.detail + "/sharing/grants", "POST", cookies=[self.zach],
            form={"csrf": csrf, "value": "collabteam", "role": "viewer",
                  "next": f"/dashboard/drafts/{self.draft_id}/share"})
        self.assertEqual(303, status)
        self.assertEqual(f"{self.base}/dashboard/drafts/{self.draft_id}/share", headers["Location"])
        grants = self.sharing(self.zach_key)[1]["grants"]
        self.assertEqual([("group", "collabteam")], [(grant["type"], grant["value"]) for grant in grants])


class SharePanelMarkupTests(Wave1Case):
    def panel(self, cookie: str) -> str:
        status, _headers, body = self.request(f"/dashboard/drafts/{self.draft_id}/share", cookies=[cookie])
        self.assertEqual(200, status)
        return body.decode()

    def test_owner_gets_workspace_chips_with_counts(self) -> None:
        body = self.panel(self.zach)
        chips = re.findall(r'<button type="submit" class="chip" name="workspace" value="([^"]+)" '
                           r'aria-pressed="(true|false)" title="(\d+) members?">', body)
        self.assertIn(("collab", "true"), [(name, pressed) for name, pressed, _count in chips])
        self.assertIn("zach", [name for name, _pressed, _count in chips])
        self.assertTrue(all(int(count) >= 0 for _name, _pressed, count in chips))

    def test_general_access_follows_the_server_maximum(self) -> None:
        body = self.panel(self.zach)
        self.assertIn('<option value="workspace" selected>Everyone in collab</option>', body)
        self.assertIn("Anyone with the link", body)
        sharing = {"draftId": "d1", "visibility": "private", "workspace": "team", "maxVisibility": "workspace",
                   "grants": [], "shareUrl": "https://x.test/d/d1/share"}
        options = render.share_access_options(sharing)
        self.assertEqual(["private", "workspace"], [value for value, _label in options])

    def test_smart_input_and_chips_skip_existing_grants(self) -> None:
        self.sharing(self.zach_key, "POST", {"type": "email", "value": "collab@example.test"}, "/grants")
        body = self.panel(self.zach)
        self.assertNotIn('<select name="type"', body)
        self.assertIn(f'list="sp-dir-{self.draft_id}"', body)
        self.assertIn('inputmode="email" enterkeyhint="done" placeholder="Add people or groups"', body)
        suggest = body.split('class="sp-suggest"', 1)[1].split("</div>", 1)[0]
        datalist = body.split(f'<datalist id="sp-dir-{self.draft_id}">', 1)[1].split("</datalist>", 1)[0]
        self.assertIn("viewer@example.test", datalist)
        self.assertNotIn("collab@example.test", suggest)
        self.assertNotIn("collab@example.test", datalist)
        grant = body.split('class="sp-grant"', 1)[1].split("</li>", 1)[0]
        self.assertIn("Casey Collab", grant)
        self.assertIn('<span class="sp-av" aria-hidden="true">CC</span>', grant)
        self.assertIn('<summary class="sp-role-trigger"', grant)
        self.assertIn('name="role" value="viewer" aria-pressed="true"', grant)
        self.assertIn('name="role" value="editor" aria-pressed="false"', grant)
        self.assertIn('aria-label="Remove Casey Collab">Remove access</button>', grant)
        # A form is never inside another form.
        self.assertEqual(grant.count("<form"), grant.count("</form>"))
        self.assertNotRegex(grant, r"<form(?:(?!</form>).)*<form")

    def test_actions_row_comes_first_and_copies_the_public_share_url(self) -> None:
        body = self.panel(self.zach)
        self.assertNotIn("sp-foot", body)
        actions = body.split('class="sp-actions"', 1)[1].split("</div>", 1)[0]
        self.assertLess(body.index('class="sp-actions"'), body.index('class="sp-access"'))
        self.assertIn(f'class="sp-url" readonly value="{self.base}/d/{self.draft_id}/share"', actions)
        self.assertIn('class="sp-copy" hidden>Copy link', actions)
        self.assertIn('class="sp-native secondary" hidden>Share…', actions)
        self.assertIn('aria-label="Open" title="Open">↗</a>', actions)
        self.assertIn(f'data-share-url="{self.base}/d/{self.draft_id}/share"', body)
        # The badges stay on the dashboard row. The panel has none.
        self.assertNotIn("sp-badges", body)

    def test_access_is_one_select_and_more_folds_workspace_and_seen_by(self) -> None:
        self.request(f"/d/{self.draft_id}/", cookies=[self.viewer])
        body = self.panel(self.zach)
        access = body.split('class="sp-access"', 1)[1].split("</form>", 1)[0]
        self.assertIn('General access</label><select id="sp-vis-', access)
        self.assertIn('name="visibility"', access)
        self.assertNotIn('type="radio"', body)
        more = body.split('<details class="sp-more" data-part="more">', 1)[1].split("</details>", 1)[0]
        self.assertRegex(more, r'<span class="sp-more-label">Workspace · collab \(\d+\) · Seen by 1</span>')
        self.assertIn('class="sp-ws"', more)
        self.assertIn("Vic Viewer", more)

    def test_share_page_has_a_back_link_and_the_title_in_the_head(self) -> None:
        body = self.panel(self.zach)
        head = body.split('class="sp-head"', 1)[1].split("</h2>", 1)[0]
        self.assertIn(f'<a class="sp-back" href="{self.base}{self.detail}" aria-label="Details">', head)
        self.assertIn('<span class="sheet-title"><span aria-hidden="true"> · </span>Roadmap</span>', head)

    def test_detail_page_has_the_summary_above_version_history(self) -> None:
        status, _headers, raw = self.request(self.detail, cookies=[self.zach])
        body = raw.decode()
        self.assertEqual(200, status)
        summary = body.index("data-share-summary")
        self.assertLess(summary, body.index('id="sharing"'))
        self.assertLess(body.index('id="sharing"'), body.index("Version history"))
        self.assertIn(f'href="{self.base}/dashboard/drafts/{self.draft_id}/share?return=/dashboard/drafts/'
                      f'{self.draft_id}">Manage</a>', body)
        # The full panel is only for a browser with no script, so the page has one live panel.
        noscript = body.split("<noscript>", 1)[1].split("</noscript>", 1)[0]
        self.assertIn('id="sharing"', noscript)
        self.assertEqual(1, body.count('id="sharing"'))
        self.assertIn('class="badge scope">workspace</span>', body.split("data-share-summary", 1)[1])
        self.assertIn('data-copy-note="members of the collab workspace can open it"', body)

    def test_dashboard_rows_link_to_the_share_page(self) -> None:
        status, _headers, raw = self.request("/dashboard", cookies=[self.zach])
        self.assertEqual(200, status)
        self.assertIn(f'href="{self.base}/dashboard/drafts/{self.draft_id}/share?return=/dashboard" '
                      f'data-draft-id="{self.draft_id}" aria-label="Share Roadmap">'
                      '<span class="dot vis-workspace" aria-hidden="true"></span>Share</a>', raw.decode())

    def test_owner_only_seen_by(self) -> None:
        self.request(f"/d/{self.draft_id}/", cookies=[self.viewer])
        self.assertIn('<span class="sp-label">Seen by</span>', self.panel(self.zach))
        self.assertNotIn("Seen by", self.panel(self.collab))


class CopyNoteTests(unittest.TestCase):
    def test_copy_note_reads_after_link_copied(self) -> None:
        cases = {
            "Only you can open this": "only you can open it",
            "Anyone with the link can open this": "anyone with the link can open it",
            "Collab workspace can edit; You and 2 people can view": "Collab workspace can edit",
            "The owner and 1 person can edit": "the owner and 1 person can edit",
        }
        for summary, note in cases.items():
            with self.subTest(summary):
                self.assertEqual(note, server.copy_note(summary))

    def test_back_labels(self) -> None:
        self.assertEqual("← Back to draft", render.share_back_label("/d/abc/"))
        self.assertEqual("← Drafts", render.share_back_label("/dashboard"))
        self.assertEqual("← Drafts", render.share_back_label("/dashboard?view=living"))
        self.assertEqual("← Details", render.share_back_label("/dashboard/drafts/abc"))


if __name__ == "__main__":
    unittest.main()


class ShareReturnPathTests(unittest.TestCase):
    def test_return_path_drops_the_base_path_and_cli_pages(self) -> None:
        handler = type("Handler", (), {"base_url": "https://plans.example.test/tp"})()
        default = "/dashboard/drafts/abc"
        cases = {
            "/dashboard": "/dashboard",
            "/tp/dashboard": "/dashboard",
            "/tp/dashboard/drafts/abc?x=1": "/dashboard/drafts/abc?x=1",
            "/tp/d/abc/": "/d/abc/",
            "/d/abc/": "/d/abc/",
            "/tp/cli/auth": default,
            "/cli/activate": default,
            "/tp//evil.test": default,
            "/tpdashboard": default,
            None: default,
        }
        for value, expected in cases.items():
            with self.subTest(value):
                self.assertEqual(expected, server.Handler.share_return_path(handler, value, default))
