"""Cross-engine oracle for the web render port.

Usage: python -I py_render_oracle.py [<repo-root>]

Runs every public `tailplan_web.render` function on a fixed set of inputs, with the clock frozen at
2026-11-29T12:00:00Z, and prints one JSON object on stdout:

    {"now": "<iso>", "cases": {"<name>": {"fn" | "const": ..., "args": [...], "kwargs": {...},
     "env": {...}, "out": <result>}}}

The TypeScript test replays each case's inputs and compares the output with exact equality.
"""

import json
import os
import sys
from datetime import UTC, datetime
from pathlib import Path

repo = sys.argv[1] if len(sys.argv) > 1 else str(Path(__file__).resolve().parents[4])
sys.path.insert(0, repo)

from tailplan_web import render  # noqa: E402

FROZEN = datetime(2026, 11, 29, 12, 0, 0, tzinfo=UTC)


class FrozenDatetime(datetime):
    @classmethod
    def now(cls, tz=None):
        return FROZEN if tz is None else FROZEN.astimezone(tz)


render.datetime = FrozenDatetime

BASE = "https://pb.example/"
SESSION = {"csrf": "tok<>&\"'", "accountName": "Ada <Lovelace>", "instanceRole": "member"}
ADMIN = {"csrf": "adm", "accountName": "Root", "instanceRole": "admin"}


def draft(i, title, updated, **kw):
    item = {
        "draftId": f"d_{i}", "title": title, "description": "", "slug": f"slug-{i}",
        "shareUrl": f"https://pb.example/d/d_{i}", "rawUrl": f"https://pb.example/d/d_{i}/raw",
        "tags": [], "favorite": False, "archived": False, "disabled": False, "disabledReason": None,
        "visibility": "private", "workspace": "eng", "versionCount": 1, "latestVersionNumber": 1,
        "createdAt": updated, "updatedAt": updated,
    }
    item.update(kw)
    return item


DRAFTS = [
    draft(1, "Roadmap Q4", "2026-11-29T11:55:00Z", tags=["plan", "dawn"], favorite=True, repoOrg="acme",
          repoName="site", versionCount=3, latestVersionNumber=3, visibility="link",
          description="Quarterly <plan> & \"goals\""),
    draft(2, "Old notes", "2026-10-20T09:00:00Z", archived=True, tags=["misc"], slug="", workspace=""),
    draft(3, "Search hit", "2026-11-29T09:00:00.123456+00:00", snippet="a <mark>hit</mark> in text",
          description="plain desc", visibility="workspace", repoName="solo"),
    draft(4, "Unsafe snippet", "2026-11-27T12:00:00Z", snippet="x <b>bold</b> <mark>m</mark>",
          shareUrl="https://user:pw@pb.example/d/d_4", disabled=True, disabledReason="Policy <hold>",
          visibility="authenticated"),
    draft(5, "", "2026-11-22T12:00:00Z", tags=["a", "b", "c", "d", "e"], favorite=True, repoOrg="acme",
          repoName="docs", workspace="ops"),
    draft(6, "Café ☕ résumé", "2025-03-04T10:00:00Z", tags=["zeta"], versionCount=2, latestVersionNumber=4,
          repoOrg="beta"),
    draft(7, "No stamp", None, tags=["dawn"], createdAt=None),
    draft(8, "Naive time", "2026-11-26T09:30:00", favorite=True, tags=["Dawn"], versionCount=2),
    draft(9, "Offset", "2026-11-29T13:00:00+02:00", tags=["plan"], repoOrg="acme", repoName="site"),
    draft(10, "Fresh", "2026-11-29T11:59:30Z", draftId="d&1"),
    draft(11, "Month old", "2026-11-05T08:00:00Z", tags=["plan"], visibility="link", versionCount=5),
]
SHARED = [draft(20 + n, f"Shared {n}", f"2026-11-{20 + n}T10:00:00Z", visibility="link", workspace="ops")
          for n in range(7)]


def state(view="active", drafts=None, shared=None, **extra):
    base = dict(render._default_state(DRAFTS, SHARED if shared is None else shared))
    live = base["drafts"]
    views = {
        "active": live,
        "favorites": base["favorites"],
        "living": [d for d in live if (d.get("versionCount") or 0) > 1],
        "archived": [d for d in DRAFTS if d.get("archived")],
        "shared": SHARED,
    }
    base["view"] = view
    base["drafts"] = views[view] if drafts is None else drafts
    base.update(extra)
    return base


def ranked_state():
    hits = [DRAFTS[2], DRAFTS[3]]
    return state(q="hit", sort="relevance", ranked=True, drafts=hits)


# -- Sharing payloads ----------------------------------------------------------------------

SHARING = {
    "draftId": "d_1", "shareUrl": "https://pb.example/d/d_1", "workspace": "eng", "visibility": "workspace",
    "audienceSummary": "Everyone in eng can open this", "copyNote": "Link works for signed-in members",
    "allowedVisibilities": ["private", "workspace", "authenticated", "link"], "maxVisibility": "authenticated",
    "canMoveWorkspace": True,
    "movableWorkspaces": [{"name": "eng", "memberCount": 5}, {"name": "ops", "memberCount": 1}, {"name": "solo"}],
    "seenBy": [
        {"displayName": "Bo <b>", "version": 2, "viewedAt": "2026-11-29T11:55:00Z"},
        {"viewedAt": "2026-11-29T09:00:00Z"},
        {"displayName": "Cy", "viewedAt": "2026-11-29T11:59:50Z", "version": 1},
        {"displayName": "Dee", "viewedAt": "2026-10-01T09:00:00Z"},
    ],
    "grants": [
        {"type": "email", "value": "ann@example.com", "displayName": "Ann Lee", "role": "editor"},
        {"type": "email", "value": "zed@example.com", "role": "viewer"},
        {"type": "group", "value": "design", "memberCount": 4},
        {"type": "group", "value": "solo", "memberCount": 1},
        {"type": "group", "value": "empty", "memberCount": 0},
        {"type": "workspace", "value": "eng"},
        {"type": "tailscale_login", "value": "cy@tail.net", "displayName": "Cy"},
        {"type": "other", "value": "x_y-z"},
    ],
    "directory": {
        "people": [
            {"type": "email", "value": "ann@example.com", "displayName": "Ann Lee"},
            {"type": "email", "value": "new.person@example.com", "displayName": "New Person"},
            {"value": "plain@example.com"},
            {"type": "tailscale_login", "value": "ts@tail.net"},
        ],
        "groups": [
            {"value": "design", "memberCount": 4},
            {"value": "ops", "displayName": "Ops Team", "memberCount": 12},
            {"value": "nocount"},
        ],
    },
}
SHARING_RANKED = {
    **SHARING,
    "directory": {
        "ranked": [
            {"type": "group", "value": "ops", "displayName": "Ops", "memberCount": 9},
            {"type": "email", "value": "r1@example.com"},
            {"value": "r2@example.com", "displayName": "R <Two>"},
            {"type": "email", "value": "ann@example.com"},
            {"type": "group", "value": "design"},
        ],
        "groups": [{"value": "design", "memberCount": 4}],
    },
}
SHARING_BARE = {"draftId": "d_2", "visibility": "private", "grants": [], "directory": {}}
SHARING_LOW = {**SHARING, "visibility": "private", "maxVisibility": "private", "allowedVisibilities": ["private"],
               "canMoveWorkspace": False, "seenBy": [], "audienceSummary": "", "workspace": "",
               "shareUrl": "javascript:alert(1)", "copyNote": ""}
SHARING_ODD = {**SHARING, "maxVisibility": "bogus", "allowedVisibilities": ["link", "workspace"],
               "workspace": "we$1 {ix}", "movableWorkspaces": [{"name": "eng"}], "seenBy": [{"viewedAt": "bad"}]}

# -- Detail --------------------------------------------------------------------------------

DETAIL = {
    "draft": draft(1, "Roadmap <Q4>", "2026-11-29T11:55:00Z", tags=["plan", "dawn"], favorite=True,
                   repoOrg="acme", repoName="site", versionCount=3, latestVersionNumber=3,
                   description="About <it>", visibility="link"),
    "versions": [
        {"versionNumber": 3, "gitCommitSubject": "Fix <typo>", "gitBranch": "main",
         "gitCommitSha": "0123456789abcdef0123", "gitDirty": True, "createdAt": "2026-11-29T11:55:00Z",
         "fileSize": 1234, "ciRunUrl": "https://ci.example/run/1", "fileSha256": "ab" * 32,
         "requestId": "req-1", "apiKeyId": "key-1", "sourceIp": "203.0.113.9", "cliVersion": "1.2.3",
         "ciActor": "bot", "hasInlineScript": False, "externalImageHosts": ["a.example", "b.example"]},
        {"versionNumber": 2, "createdAt": "2026-11-28T10:00:00Z", "fileSize": 99, "gitCommitSha": None,
         "hasInlineScript": True, "ciRunUrl": "ftp://nope"},
        {"versionNumber": 1, "createdAt": "2026-11-20T10:00:00Z", "fileSize": 5, "gitCommitSubject": None},
    ],
}
DETAIL_ARCHIVED = {
    "draft": draft(2, "Disabled", "2026-11-01T10:00:00Z", archived=True, disabled=True,
                   disabledReason="Policy <hold>", versionBaseUrl="https://alt.example/x/", description="",
                   tags=[], shareUrl="https://user:pw@pb.example/d/d_2", repoName="solo"),
    "versions": [{"versionNumber": 1, "createdAt": "2026-11-01T10:00:00Z", "fileSize": 7}],
}

# -- Cases ---------------------------------------------------------------------------------

CASES: dict[str, dict] = {}


def case(name, fn, *args, env=None, **kwargs):
    CASES[name] = {"fn": fn, "args": list(args), "kwargs": kwargs}
    if env is not None:
        CASES[name]["env"] = env


for const in ("WEB_CSS", "VISIBILITY_LABELS", "THEMES", "SHARE_ACCESS_LABELS", "THEME_COLORS",
              "CONNECT_SPEC_DEFAULTS"):
    CASES[f"const_{const}"] = {"const": const}

# Small helpers.
for value in (None, "", "a<b>&\"'", 5, True, 1.5, ["x", 1, None], {"k": "v<"}, "é☕"):
    case(f"esc_{json.dumps(value, ensure_ascii=False)}", "esc", value)
for value in ("tok<\"x>", "", None):
    case(f"csrf_{value}", "csrf_field", value)
case("link_ok", "external_link", "https://a.example/x?y=1&z=2", "Label <b>")
case("link_css", "external_link", "http://a.example", "L", css="button sm")
case("link_creds", "external_link", "https://u:p@a.example", "L")
case("link_scheme", "external_link", "javascript:alert(1)", "L")
case("link_nohost", "external_link", "https:///x", "L")
case("link_none", "external_link", None, "L")
case("link_bad_port", "external_link", "https://a.example:99999/x", "L")
case("badges_both", "sharing_badges", {"workspace": "eng", "visibility": "link"})
case("badges_ws", "sharing_badges", {"workspace": "a<b"})
case("badges_none", "sharing_badges", {})

# web_page and login.
for theme in ("system", "light", "dark", "weird"):
    case(f"page_{theme}", "web_page", "Title <x>", "<p>body</p>", BASE, SESSION, theme=theme, nav="drafts")
case("page_nosession", "web_page", "T", "<p>b</p>", "https://pb.example", None)
case("page_nav_connect", "web_page", "T", "b", BASE, SESSION, nav="connect", next_path="/connect?x=1&y=2")
case("page_nonext", "web_page", "T", "b", BASE, SESSION, next_path=None, main_attrs=' id="m" data-x="1"')
case("page_empty_session", "web_page", "T", "b", BASE, {}, theme="dark")
case("page_nonce", "web_page", "T", "b", BASE, SESSION, script_nonce="n\"1", theme="light")
case("login_default", "render_login", BASE, "csrf1", "/dashboard", False)
case("login_all", "render_login", BASE, "csrf<2>", "/d?a=b c&x=é", True, oidc=True, theme="dark")
case("login_nokey", "render_login", "https://pb.example", "c", "/", False, api_key=False)

# Dashboard.
case("dash_default", "render_dashboard", BASE, SESSION, DRAFTS, shared=SHARED[:3])
case("dash_default_many_shared", "render_dashboard", BASE, SESSION, DRAFTS, shared=SHARED)
case("dash_nonce_dark", "render_dashboard", BASE, SESSION, DRAFTS, state=state(), theme="dark",
     script_nonce="n0nce")
case("dash_state_theme", "render_dashboard", BASE, SESSION, DRAFTS, state=state(theme="light"))
case("dash_favorites", "render_dashboard", BASE, SESSION, DRAFTS, state=state("favorites"))
case("dash_living", "render_dashboard", BASE, SESSION, DRAFTS, state=state("living"))
case("dash_archived", "render_dashboard", BASE, SESSION, DRAFTS, state=state("archived"))
case("dash_shared_readonly", "render_dashboard", BASE, SESSION, [], state=state("shared"), can_publish=False,
     readable=["eng", "ops<"])
case("dash_shared_group_repo", "render_dashboard", BASE, SESSION, [], state=state("shared", group="repo"))
case("dash_shared_group_tag", "render_dashboard", BASE, SESSION, [], state=state("shared", group="tag"))
case("dash_group_none", "render_dashboard", BASE, SESSION, DRAFTS, state=state(group="none"))
case("dash_group_tag", "render_dashboard", BASE, SESSION, DRAFTS, state=state(group="tag"))
case("dash_group_repo", "render_dashboard", BASE, SESSION, DRAFTS, state=state(group="repo"))
case("dash_sort_title", "render_dashboard", BASE, SESSION, DRAFTS, state=state(sort="title", direction="asc"))
case("dash_sort_title_desc", "render_dashboard", BASE, SESSION, DRAFTS,
     state=state(sort="title", direction="desc", group="none"))
case("dash_sort_created_asc", "render_dashboard", BASE, SESSION, DRAFTS,
     state=state(sort="created", direction="asc"))
case("dash_sort_living", "render_dashboard", BASE, SESSION, DRAFTS, state=state(sort="living"))
case("dash_search", "render_dashboard", BASE, SESSION, DRAFTS, state=ranked_state())
case("dash_search_unranked", "render_dashboard", BASE, SESSION, DRAFTS,
     state=state(q="hit", ranked=False, drafts=[DRAFTS[2]]))
case("dash_search_norank_key", "render_dashboard", BASE, SESSION, DRAFTS,
     state=state(q="hit", drafts=[DRAFTS[2]]))
case("dash_tag_filter", "render_dashboard", BASE, SESSION, DRAFTS,
     state=state(tag="plan", drafts=[DRAFTS[0], DRAFTS[8], DRAFTS[10]]))
case("dash_repo_filter", "render_dashboard", BASE, SESSION, DRAFTS,
     state=state(repo="acme/site", drafts=[DRAFTS[0], DRAFTS[8]], group="repo"))
case("dash_filtered_empty", "render_dashboard", BASE, SESSION, DRAFTS, state=state(q="zzz", drafts=[]))
case("dash_empty_connect", "render_dashboard", BASE, SESSION, [])
case("dash_empty_readonly", "render_dashboard", BASE, SESSION, [], can_publish=False)
case("dash_empty_readonly_nospaces", "render_dashboard", BASE, SESSION, [], can_publish=False, readable=[])
case("dash_empty_shared", "render_dashboard", BASE, SESSION, [], state=state("shared", shared=[], drafts=[]))
case("dash_empty_archived", "render_dashboard", BASE, SESSION, DRAFTS[:1], state=state("archived", drafts=[]))
case("dash_suggestion", "render_dashboard", BASE, SESSION, DRAFTS,
     state=state(suggestedTags={"d_10": "dawn<", "d_1": "plan"}))
case("dash_drafts_fallback", "render_dashboard", BASE, SESSION, DRAFTS[:2],
     state={k: v for k, v in state().items() if k != "drafts"})
case("dash_dir_nondefault", "render_dashboard", BASE, SESSION, DRAFTS, state=state(sort="updated", direction="asc"))
case("dash_all_filters", "render_dashboard", BASE, SESSION, DRAFTS,
     state=state(sort="title", direction="desc", group="repo", tag="plan", repo="acme/site",
                 drafts=[DRAFTS[0], DRAFTS[8]]))
case("dash_noslash_base", "render_dashboard", "https://pb.example/sub///", SESSION, DRAFTS[:3])

# Sharing.
case("sharing_full", "render_sharing", BASE, SESSION, SHARING, next_path="/dashboard?view=favorites",
     title="Roadmap <Q4>", back=["https://pb.example/dashboard", "← Drafts"])
case("sharing_plain", "render_sharing", BASE, SESSION, SHARING)
case("sharing_ranked", "render_sharing", BASE, SESSION, SHARING_RANKED, next_path="/x")
case("sharing_bare", "render_sharing", BASE, SESSION, SHARING_BARE)
case("sharing_low", "render_sharing", BASE, SESSION, SHARING_LOW, title="T")
case("sharing_odd", "render_sharing", BASE, SESSION, SHARING_ODD, back=["/b", "← Back to draft"])
case("summary_basic", "render_share_summary", BASE, SHARING, return_path="/dashboard", title="Roadmap <Q4>")
case("summary_path", "render_share_summary", BASE, SHARING_BARE, return_path="/d/d_1?x=1&y=é z")
case("summary_low", "render_share_summary", "https://pb.example/", SHARING_LOW, return_path="/dashboard/drafts/d_1")
for name, payload in (("full", SHARING), ("bare", SHARING_BARE), ("low", SHARING_LOW), ("odd", SHARING_ODD),
                      ("empty", {})):
    case(f"access_{name}", "share_access_options", payload)
for path in ("/d/abc?x=1", "/dashboard", "/dashboard?view=x", "/dashboard/drafts/d_1", "", "/dashboard/"):
    case(f"back_{path}", "share_back_label", path)
for role in ("owner", "editor", "admin", "viewer"):
    case(f"sharepage_{role}", "render_share_page", BASE, SESSION, DRAFTS[0], SHARING, role=role)
case("sharepage_return_draft", "render_share_page", BASE, SESSION, DRAFTS[0], SHARING,
     return_path="/dashboard/drafts/d_1", theme="dark", script_nonce="n1")
case("sharepage_return_public", "render_share_page", BASE, SESSION, DRAFTS[2], SHARING_LOW,
     return_path="/d/d_3?x=1&y=2")
case("sharepage_untitled", "render_share_page", BASE, SESSION, DRAFTS[4], SHARING_BARE, return_path="/a b/é")

# Activate.
INFO = {"userCode": "ABCD-1234", "clientName": "pressbed <cli>", "expiresAt": "2026-11-29T12:10:00Z"}
case("activate_result_approved", "render_activate", BASE, SESSION, "ABCD", None, result="approved")
case("activate_result_denied", "render_activate", BASE, SESSION, None, None, result="denied")
case("activate_result_other", "render_activate", BASE, SESSION, "x", None, result="zzz")
case("activate_form", "render_activate", BASE, SESSION, None, None)
case("activate_notfound", "render_activate", BASE, SESSION, "AB CD&1", None)
case("activate_info", "render_activate", BASE, SESSION, "ABCD-1234", INFO, workspaces=["eng", "o<ps"],
     source_ip="203.0.113.9")
case("activate_info_admin", "render_activate", BASE, ADMIN, "ABCD-1234", {**INFO, "clientName": ""},
     workspaces=[], confirm_error=True, theme="dark", script_nonce="n")
case("activate_info_noip", "render_activate", BASE, SESSION, "A", INFO)

# Detail.
case("detail_owner", "render_detail", BASE, SESSION, DETAIL)
case("detail_owner_sharing", "render_detail", BASE, SESSION, DETAIL, sharing=SHARING, theme="light",
     script_nonce="n")
case("detail_editor", "render_detail", BASE, SESSION, DETAIL, role="editor", sharing=SHARING_BARE)
case("detail_admin", "render_detail", BASE, ADMIN, DETAIL, role="admin")
case("detail_archived", "render_detail", BASE, SESSION, DETAIL_ARCHIVED)
case("detail_archived_editor", "render_detail", BASE, SESSION, DETAIL_ARCHIVED, role="editor")

# Keys.
KEYS = [
    {"id": "k1", "name": "Laptop <agent>", "createdAt": "2026-11-01T10:20:30Z", "lastUsedAt": "2026-11-28T09:08:07Z"},
    {"id": "k/2", "name": "CI", "createdAt": "2026-10-01T00:00:00Z", "lastUsedAt": None},
]
case("keys_empty", "render_keys", BASE, SESSION, [])
case("keys_some", "render_keys", BASE, SESSION, KEYS, theme="dark", script_nonce="n")
case("key_new", "render_key", BASE, SESSION, {"apiKey": {"name": "Laptop <x>"}, "token": "pb_tok&1"})
case("key_theme", "render_key", BASE, SESSION, {"apiKey": {"name": "n"}, "token": "t"}, theme="light")

# Connect.
SPECS = {"npx": "github:acme/pressbed#v1", "uvx": "git+https://example.com/pressbed"}
DEFAULT_SPECS = {"npx": "github:justcarlson/pressbed", "uvx": "git+https://github.com/justcarlson/pressbed"}
for name, code, workspaces in (("nocode", None, None), ("code", "AB CD'1", ["eng", "ops"]),
                               ("plain", "ABCD1234", []), ("quoted", "a;b", ["x"])):
    case(f"commands_{name}", "connect_commands", BASE, code, SPECS, workspaces)
case("commands_default", "connect_commands", "https://pb.example/sub/", None, DEFAULT_SPECS, None)
case("commands_space_base", "connect_commands", "https://pb.example/a b'c", "c", DEFAULT_SPECS, ["w"])
case("connect_readonly", "render_connect", BASE, SESSION, can_publish=False, workspaces=[], readable=["eng", "o<"],
     specs=SPECS)
case("connect_readonly_none", "render_connect", BASE, SESSION, can_publish=False, workspaces=[], specs=SPECS)
case("connect_publisher_none", "render_connect", BASE, SESSION, can_publish=True, workspaces=[], specs=SPECS)
case("connect_publisher_one", "render_connect", BASE, SESSION, can_publish=True, workspaces=["eng"], specs=SPECS,
     theme="dark", script_nonce="n")
case("connect_publisher_many", "render_connect", BASE, SESSION, can_publish=True,
     workspaces=["eng", "ops", "x<y"], specs=DEFAULT_SPECS)
case("connect_minted", "render_connect", BASE, SESSION, can_publish=True, workspaces=["eng", "ops"],
     minted={"code": "AB CD", "expiresAt": "2026-11-29T12:10:00Z"}, specs=SPECS)

# connect_specs reads the environment. Each case sets exactly the variables it lists.
for name, env in (
    ("empty", {}),
    ("new", {"PRESSBED_CONNECT_NPX_SPEC": "github:acme/x#v1"}),
    ("legacy", {"TAILPLAN_CONNECT_UVX_SPEC": "git+https://example.com/x"}),
    ("trim", {"PRESSBED_CONNECT_NPX_SPEC": "  @scope/pkg@1.2  "}),
    ("bad", {"PRESSBED_CONNECT_NPX_SPEC": "bad spec; rm -rf", "PRESSBED_CONNECT_UVX_SPEC": "-leading"}),
    ("long", {"PRESSBED_CONNECT_NPX_SPEC": "a" * 200, "PRESSBED_CONNECT_UVX_SPEC": "a" * 201}),
    ("conflict", {"PRESSBED_CONNECT_NPX_SPEC": "one", "TAILPLAN_CONNECT_NPX_SPEC": "two"}),
    ("same", {"PRESSBED_CONNECT_UVX_SPEC": "same", "TAILPLAN_CONNECT_UVX_SPEC": "same"}),
):
    case(f"specs_{name}", "connect_specs", env=env)


def run(spec: dict):
    if "const" in spec:
        return getattr(render, spec["const"])
    for key in [k for k in os.environ if k.startswith(("PRESSBED_", "TAILPLAN_"))]:
        del os.environ[key]
    os.environ.update(spec.get("env", {}))
    return getattr(render, spec["fn"])(*spec["args"], **spec["kwargs"])


if hasattr(render.pressbed_brand, "_warned"):
    render.pressbed_brand._warned.clear()

for spec in CASES.values():
    spec["out"] = run(spec)

from tailplan_web import assets  # noqa: E402

SERVER_FILE = str(Path(repo) / "tailplan_server.py")
ASSETS = {
    "digest": assets.assets_digest(),
    "buildId": assets.build_id(SERVER_FILE),
    "serverFile": SERVER_FILE,
    "sources": [str(p) for p in sorted(assets.ROOT.glob("*.py"))],
    "urls": {
        name: assets.asset_url("https://pb.example/", name)
        for name in ("tailplan-mark.svg", "geist-sans.woff2", "fonts/geist-mono.woff2", "dashboard.js")
    },
    "required": list(assets.REQUIRED),
    "dashboard": {"etag": assets.lookup_asset(Path(assets.asset_url("", "dashboard.js")).name)[2]},
}

sys.stdout.reconfigure(encoding="utf-8")
print(json.dumps({"now": FROZEN.isoformat(), "cases": CASES, "assets": ASSETS}, ensure_ascii=False))
