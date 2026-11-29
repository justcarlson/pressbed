"""Opt-in iPhone Duo proof gate for the Quick-Share page and the Dashboard share sheet.

The tests run a real Tailplan server with production-shaped sharing data.
The data has 4 movable workspaces, 4 general access choices, 2 grants, 7 suggested picks, and Seen by.
Each test checks the page at 382x580, 466x580, 594x368, 678x368, 390x844, and 1280x900.
CI runs this file on Chromium and WebKit with TAILPLAN_BROWSER_TESTS=1.
A test must never skip, and no test reads the clipboard.
"""
from __future__ import annotations

import os

import pytest
from playwright.sync_api import expect

from auth_harness import AuthCase

pytestmark = pytest.mark.skipif(not os.getenv("TAILPLAN_BROWSER_TESTS"),
                                reason="Set TAILPLAN_BROWSER_TESTS=1 for browser checks")

# The 64px bottom pill of iPhone Safari covers the lowest part of the screen on first paint.
PILL = 64
# A touch target is 44px tall, by its own box or by its ::after box. A hit test snaps to whole
# pixels, so the points that reach the control must cover at least 42px.
TARGET = 44
REACHED = 42
# Landscape fields stay 36px tall. The folded screen has 368px of height, and a field cannot take an ::after box.
LANDSCAPE_FIELD = 36
VIEWPORTS = {
    "duo-portrait": (382, 580),
    "duo-portrait-open": (466, 580),
    "duo-landscape": (594, 368),
    "duo-landscape-open": (678, 368),
    "iphone": (390, 844),
    "desktop": (1280, 900),
}
PORTRAIT = {"duo-portrait", "duo-portrait-open", "iphone"}
LANDSCAPE = {"duo-landscape", "duo-landscape-open"}
PHONES = PORTRAIT | LANDSCAPE
SCHEMES = ("light", "dark")

WORKSPACES = {"zach": "admin", "team": "editor", "ops": "editor", "family": "editor"}
PEOPLE = [
    ("ann.lindqvist@example.test", "Ann Lindqvist", ["platform-engineering", "design"]),
    ("bo.okafor@example.test", "Bo Okafor", ["platform-engineering"]),
    ("cy.nakamura@example.test", "Cy Nakamura", ["design", "family"]),
    ("dee.alvarez@example.test", "Dee Alvarez", []),
]
GROUPS = [("platform-engineering", "Platform engineering"), ("design", "Design"), ("family", "Family"),
          ("leads", "Leads")]
PAT = ("pat.rivera-hollingsworth@example.test", "Pat Rivera-Hollingsworth")
POLICY = {
    "legacy_workspace": "owner",
    "default_workspace": "team",
    "rules": [
        {"match": {"email": "zach@example.test"}, "workspaces": WORKSPACES, "default_workspace": "team",
         "display_name": "Zach Stone"},
        {"match": {"email": PAT[0]}, "workspaces": {"team": "editor"}, "display_name": PAT[1]},
        *({"match": {"email": email}, "workspaces": {"team": "viewer"}, "display_name": name}
          for email, name, _groups in PEOPLE),
        *({"match": {"group": value}, "workspaces": {"team": "viewer"}, "display_name": name}
          for value, name in GROUPS),
    ],
}
TITLE = "Q4 launch plan with the long partner rollout checklist"


class DuoCase(AuthCase):
    policy = POLICY
    max_visibility = "link"

    def runTest(self) -> None:  # unittest needs a method name; pytest drives this case.
        pass

    def build(self) -> None:
        """Sign in the owner and the readers, then make the first draft."""
        self.owner = self.oidc_login(sub="zach", email="zach@example.test", name="Zach Stone", groups=[])
        self.owner_key = self.create_key(self.owner)
        self.readers = {}
        for email, name, groups in PEOPLE:
            self.readers[email] = self.oidc_login(sub=email.split("@")[0], email=email, name=name, groups=groups)
        self.draft_id = self.new_draft(TITLE)
        self.extra = [self.new_draft(f"Notes {index} for the quarterly operations review") for index in range(3)]

    def new_draft(self, title: str, *, views: bool = True) -> str:
        """Make a draft with two grants. Two readers open it, so the page has Seen by."""
        draft = self.upload(f"<title>{title}</title><h1>{title}</h1><p>Plan.</p>", token=self.owner_key,
                            workspace="team", visibility="workspace")
        draft_id = draft["draftId"]
        for kind, value, role in (("email", PAT[0], "editor"), ("group", "leads", "viewer")):
            status, body = self.api(f"/api/drafts/{draft_id}/sharing/grants", "POST",
                                    {"type": kind, "value": value, "role": role}, token=self.owner_key)
            assert status in {200, 201}, body
        if views:
            for email in (PEOPLE[0][0], PEOPLE[1][0]):
                status, _headers, _body = self.request(f"/d/{draft_id}/", cookies=[self.readers[email]])
                assert status == 200
        return draft_id

    def sharing(self, draft_id: str) -> dict:
        status, body = self.api(f"/api/drafts/{draft_id}/sharing", token=self.owner_key)
        assert status == 200, body
        return body

    def cookies(self) -> list[dict]:
        name, value = self.owner.split("=", 1)
        return [{"name": name, "value": value, "url": self.base}]


@pytest.fixture(scope="module")
def duo():
    case = DuoCase()
    case.setUp()
    try:
        case.build()
        yield case
    finally:
        case.doCleanups()


def open_device(new_context, duo, name, scheme="light", *, js=True):
    """Open a page in a new context sized as the device. A phone has touch. A stub replaces share."""
    width, height = VIEWPORTS[name]
    phone = name in PHONES
    context = new_context(viewport={"width": width, "height": height}, has_touch=phone, is_mobile=phone,
                          color_scheme=scheme, java_script_enabled=js)
    context.add_cookies(duo.cookies())
    if js:
        context.add_init_script("window.__shares = [];"
                                "Object.defineProperty(navigator, 'share', {configurable: true, writable: true,"
                                " value: (data) => { window.__shares.push(data); return Promise.resolve(); }});")
    page = context.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.on("console", lambda message: message.type == "error" and errors.append(message.text))
    page.errors = errors
    return page


def open_share_page(page, duo, draft_id=None, *, js=True):
    page.goto(f"{duo.base}/dashboard/drafts/{draft_id or duo.draft_id}/share?return=/dashboard")
    if js:
        page.wait_for_selector("html.js-ready", state="attached")
        expect(page.locator(".sp-copy")).to_be_visible()
    return page.locator("main")


def open_sheet(page, duo, draft_id=None):
    draft_id = draft_id or duo.draft_id
    page.goto(f"{duo.base}/dashboard")
    page.wait_for_selector("html.js-ready", state="attached")
    page.locator(f'section.group .draft-row[data-draft-id="{draft_id}"] a.share-link').click()
    sheet = page.locator("dialog.share-sheet")
    expect(sheet).to_have_attribute("open", "")
    expect(sheet.locator("[data-share-panel]")).to_be_visible()
    expect(sheet.locator(".sp-copy")).to_be_visible()
    return sheet


# One call returns the geometry of the panel. A control is visible when its box is inside the
# viewport and inside every ancestor that clips or scrolls, such as the dialog and the columns.
GEOMETRY = """(rootSelector) => {
  const root = document.querySelector(rootSelector);
  const clipped = (value) => ['hidden', 'auto', 'scroll', 'clip'].includes(value);
  const box = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    let clip = {top: 0, left: 0, right: innerWidth, bottom: innerHeight};
    for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
      const s = getComputedStyle(p);
      if (!clipped(s.overflowX) && !clipped(s.overflowY)) continue;
      const c = p.getBoundingClientRect();
      clip = {top: Math.max(clip.top, c.top), left: Math.max(clip.left, c.left),
              right: Math.min(clip.right, c.right), bottom: Math.min(clip.bottom, c.bottom)};
    }
    const shown = r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
    return {top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height,
            mid: r.top + r.height / 2, radius: getComputedStyle(el).borderTopLeftRadius,
            visible: shown && r.top >= clip.top - 0.5 && r.bottom <= clip.bottom + 0.5
              && r.left >= clip.left - 0.5 && r.right <= clip.right + 0.5,
            name: el.className || el.tagName};
  };
  const all = (sel) => [...root.querySelectorAll(sel)].map(box).filter((b) => b.width > 0);
  const dialog = root.matches('dialog') ? root : null;
  return {
    scheme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
    doc: {scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth},
    dialog: dialog && {scroll: dialog.scrollWidth, client: dialog.clientWidth, top: dialog.scrollTop,
                       box: box(dialog)},
    copy: box(root.querySelector('.sp-copy')),
    native: box(root.querySelector('.sp-native')),
    open: box(root.querySelector('.sp-open')),
    url: box(root.querySelector('.sp-url')),
    save: box(root.querySelector('.sp-save')),
    select: box(root.querySelector('.sp-access select')),
    add: box(root.querySelector('.sp-add input[name=value]')),
    go: box(root.querySelector('.sp-add > button')),
    audience: box(root.querySelector('.sp-audience')),
    access: box(root.querySelector('.sp-access')),
    people: box(root.querySelector('.sp-people')),
    grant: box(root.querySelector('.sp-grant')),
    actions: all('.sp-actions > :is(button, a, input)'),
    adds: all('.sp-add > :is(input[name=value], button)'),
    grants: [...root.querySelectorAll('.sp-grant')].map((li) => ({
      who: box(li.querySelector('.sp-who')), trigger: box(li.querySelector('.sp-role-trigger'))})),
    height: innerHeight,
  };
}"""

# A touch target is as tall as the points that reach the control. The ::after boxes widen the hit area.
HIT = """(args) => {
  const [selector, rootSelector] = args;
  const root = document.querySelector(rootSelector);
  const out = [];
  for (const el of root.querySelectorAll(selector)) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    el.scrollIntoView({block: 'center'});
    const b = el.getBoundingClientRect();
    const x = b.left + b.width / 2, y = b.top + b.height / 2;
    const reaches = (px, py) => { const hit = document.elementFromPoint(px, py); return !!hit && (hit === el || el.contains(hit)); };
    // Walk out from the centre in quarter pixels, so the height is exact to a quarter pixel.
    let up = 0, down = 0;
    while (up < 30 && reaches(x, y - up - 0.25)) up += 0.25;
    while (down < 30 && reaches(x, y + down + 0.25)) down += 0.25;
    // The ::after box is the declared hit area. The walk shows that no neighbour covers it.
    const after = getComputedStyle(el, '::after');
    const pseudo = after.position === 'absolute' && !['none', 'normal'].includes(after.content) ? parseFloat(after.height) : 0;
    out.push({selector, height: Math.max(b.height, pseudo || 0), reached: up + down, visual: b.height,
              centre: reaches(x, y)});
  }
  return out;
}"""


def geometry(page, root):
    return page.evaluate(GEOMETRY, root)


def assert_no_overflow(geo, where):
    assert geo["doc"]["scroll"] <= geo["doc"]["client"], (where, geo["doc"])
    if geo["dialog"]:
        assert geo["dialog"]["scroll"] <= geo["dialog"]["client"], (where, geo["dialog"])


def assert_first_paint(geo, name, where, *, page_surface):
    """The Copy link button, General access, the Add field, and the first grant show on first paint."""
    for key in ("copy", "select", "add", "grant"):
        control = geo[key]
        assert control and control["visible"], (where, key, control)
        if page_surface and (name in PORTRAIT or name in LANDSCAPE):
            assert control["bottom"] <= geo["height"] - PILL + 0.5, (where, key, "below the Safari pill", control)
    if geo["dialog"]:
        assert geo["dialog"]["top"] == 0, (where, "the sheet scrolled", geo["dialog"])
        assert geo["dialog"]["box"]["bottom"] <= geo["height"] + 0.5, (where, geo["dialog"])


def assert_columns(geo, name, where):
    access, people = geo["access"], geo["people"]
    if name in LANDSCAPE:
        assert people["left"] >= access["right"] - 1, (where, "landscape needs two columns", access, people)
    elif name in PORTRAIT:
        assert people["top"] >= access["bottom"] - 1, (where, "portrait needs one column", access, people)


def assert_matched(boxes, label, where):
    """Sibling controls share the height, the radius, and the vertical centre within 1px."""
    assert len(boxes) >= 2, (where, label, boxes)
    assert max(b["height"] for b in boxes) - min(b["height"] for b in boxes) <= 1, (where, label, boxes)
    assert max(b["mid"] for b in boxes) - min(b["mid"] for b in boxes) <= 1, (where, label, boxes)
    assert len({b["radius"] for b in boxes}) == 1, (where, label, boxes)


def assert_grant_rows(geo, width, where):
    assert len(geo["grants"]) == 2, (where, geo["grants"])
    for row in geo["grants"]:
        who, trigger = row["who"], row["trigger"]
        assert abs(who["mid"] - trigger["mid"]) <= 1, (where, row)
        if width == 382:
            assert who["width"] >= 200, (where, row)


FIELDS = (".sp-access select", ".sp-add input[name=value]")


def assert_touch(page, root, where, *, selectors, landscape=False):
    for selector in selectors:
        floor = LANDSCAPE_FIELD if landscape and selector in FIELDS else TARGET
        reached = floor - 1.5 if floor < TARGET else REACHED
        hits = page.evaluate(HIT, [selector, root])
        assert hits, (where, selector, "missing")
        for hit in hits:
            assert hit["centre"] and hit["height"] >= floor - 0.01 and hit["reached"] >= reached, (where, hit)


@pytest.mark.parametrize("scheme", SCHEMES)
@pytest.mark.parametrize("name", list(VIEWPORTS))
def test_share_page_fits_each_duo_viewport(new_context, duo, name, scheme):
    width, _height = VIEWPORTS[name]
    page = open_device(new_context, duo, name, scheme)
    open_share_page(page, duo)
    geo = geometry(page, "main")
    where = f"/share {name} {scheme}"
    assert geo["scheme"] == scheme
    assert_no_overflow(geo, where)
    assert_first_paint(geo, name, where, page_surface=True)
    if name != "desktop":
        assert_columns(geo, name, where)
    expect(page.locator(".sp-native")).to_be_visible()
    assert_matched(geo["actions"], "actions", where)
    assert_matched(geo["adds"], "add", where)
    assert {b["name"] for b in geo["actions"]} >= {"sp-copy", "sp-native secondary", "button secondary sp-open"}
    assert_grant_rows(geo, width, where)
    if name in PHONES:
        assert_touch(page, "main", where, selectors=[".sp-actions > :is(button, a)", ".sp-access select",
                                                     ".sp-add input[name=value]", ".sp-add > button",
                                                     ".sp-role-trigger"], landscape=name in LANDSCAPE)
    assert not page.errors, page.errors


@pytest.mark.parametrize("scheme", SCHEMES)
@pytest.mark.parametrize("name", list(VIEWPORTS))
def test_dashboard_share_sheet_fits_each_duo_viewport(new_context, duo, name, scheme):
    width, _height = VIEWPORTS[name]
    page = open_device(new_context, duo, name, scheme)
    sheet = open_sheet(page, duo)
    geo = geometry(page, "dialog.share-sheet")
    where = f"sheet {name} {scheme}"
    assert geo["scheme"] == scheme
    assert_no_overflow(geo, where)
    assert_first_paint(geo, name, where, page_surface=False)
    if name != "desktop":
        assert_columns(geo, name, where)
    expect(sheet.locator(".sp-native")).to_be_visible()
    assert_matched(geo["actions"], "actions", where)
    assert_matched(geo["adds"], "add", where)
    assert_grant_rows(geo, width, where)
    if name in PHONES:
        assert_touch(page, "dialog.share-sheet", where,
                     selectors=[".sp-actions > :is(button, a)", ".sp-access select", ".sp-add input[name=value]",
                                ".sp-add > button", ".sp-role-trigger", ".sheet-close"],
                     landscape=name in LANDSCAPE)
    expect(sheet.locator(".sp-url")).to_be_hidden()
    assert not page.errors, page.errors


@pytest.mark.parametrize("name", [name for name in VIEWPORTS if name in PHONES])
def test_dashboard_share_link_is_a_touch_target_and_keeps_the_title(new_context, duo, name):
    page = open_device(new_context, duo, name)
    page.goto(f"{duo.base}/dashboard")
    page.wait_for_selector("html.js-ready", state="attached")
    row = page.locator(f'section.group .draft-row[data-draft-id="{duo.draft_id}"]')
    expect(row.locator("a.share-link")).to_be_visible()
    assert page.evaluate("document.documentElement.scrollWidth <= document.documentElement.clientWidth")
    hits = page.evaluate(HIT, ["section.group .draft-row a.share-link", "main"])
    assert len(hits) >= 4, hits
    assert all(hit["centre"] and hit["height"] >= TARGET - 0.01 and hit["reached"] >= REACHED for hit in hits), hits
    title = row.locator(".row-title")
    box = title.bounding_box()
    assert box["width"] >= 160, (name, box)
    assert not page.errors, page.errors


@pytest.mark.parametrize("name", ["duo-portrait", "duo-landscape"])
def test_share_page_works_without_javascript(new_context, duo, name):
    page = open_device(new_context, duo, name, js=False)
    draft_id = duo.new_draft("Zero script draft for the Duo proof gate")
    open_share_page(page, duo, draft_id, js=False)
    geo = geometry(page, "main")
    where = f"no-js {name}"
    assert_no_overflow(geo, where)
    for key in ("url", "save", "select", "add", "grant"):
        assert geo[key] and geo[key]["visible"], (where, key, geo[key])
        assert geo[key]["bottom"] <= geo["height"] - PILL + 0.5, (where, key, geo[key])
    assert geo["copy"] is None or not geo["copy"]["visible"], (where, geo["copy"])
    assert page.locator(".sp-url").evaluate("(e) => e.readOnly")
    assert page.locator(".sp-url").evaluate("(e) => e.value").endswith(f"/d/{draft_id}/share")
    # The access form saves with the Save button and comes back on the same page.
    page.locator(".sp-access select").select_option("link")
    with page.expect_navigation():
        page.locator(".sp-save").click()
    expect(page.locator(".sp-access select")).to_have_value("link")
    # The add form takes a typed address.
    page.locator(".sp-add input[name=value]").fill("cy.nakamura@example.test")
    with page.expect_navigation():
        page.locator(".sp-add .sp-go").click()
    row = page.locator('.sp-grant[data-value="cy.nakamura@example.test"]')
    expect(row).to_have_attribute("data-role", "viewer")
    # The role menu is a details element, so it needs no script.
    row.locator(".sp-role-trigger").click()
    with page.expect_navigation():
        row.get_by_role("button", name="Editor").click()
    expect(page.locator('.sp-grant[data-value="cy.nakamura@example.test"]')).to_have_attribute("data-role", "editor")
    assert_no_overflow(geometry(page, "main"), where)


@pytest.mark.parametrize("name", ["duo-portrait", "duo-landscape"])
def test_share_button_calls_the_stubbed_share_sheet(new_context, duo, name):
    page = open_device(new_context, duo, name)
    open_share_page(page, duo)
    page.locator(".sp-native").click()
    shares = page.evaluate("window.__shares")
    assert len(shares) == 1, shares
    assert shares[0]["url"].endswith(f"/d/{duo.draft_id}/share"), shares
    assert not page.errors, page.errors


def test_suggestions_follow_the_ranked_directory_and_the_audience_comes_first(new_context, duo):
    sharing = duo.sharing(duo.draft_id)
    ranked = sharing["directory"]["ranked"]
    granted = {(grant["type"], grant["value"]) for grant in sharing["grants"]}
    picks = [item for item in ranked if (item.get("type") or "email", item["value"]) not in granted]
    # The data has 2 grants, 4 workspaces, 4 access choices, Seen by, and 7 picks of both kinds.
    assert len(sharing["grants"]) == 2 and len(sharing["movableWorkspaces"]) == 4
    assert sharing["allowedVisibilities"] == ["private", "workspace", "authenticated", "link"]
    assert len(sharing["seenBy"]) == 2
    assert len(picks) == 7, picks
    assert {item["type"] for item in picks} == {"email", "group"}
    assert all(isinstance(item["memberCount"], int) for item in picks if item["type"] == "group")
    page = open_device(new_context, duo, "duo-portrait")
    open_share_page(page, duo)
    options = page.locator(".sp-add datalist option").evaluate_all("(es) => es.map((e) => e.value)")
    assert options == [item["value"] for item in picks]
    chips = page.locator(".sp-suggest .chip").evaluate_all("(es) => es.map((e) => e.getAttribute('data-s'))")
    assert len(chips) == 6
    for chip, item in zip(chips, picks):
        assert item["value"].lower() in chip, (chip, item)
    # A group chip shows its size.
    group = next(item for item in picks[:6] if item["type"] == "group")
    assert f"· {group['memberCount']}" in page.locator(".sp-suggest .chip", has_text=group["displayName"]).inner_text()
    audience = page.locator(".sp-audience").inner_text()
    assert audience.startswith("Members of the team workspace can open this"), audience
    assert [option for option in page.locator(".sp-access select option").all_inner_texts()] == [
        "Only people you add", "Everyone in team", "Anyone signed in", "Anyone with the link"]
    assert page.locator(".sp-access select").evaluate("(e) => e.value") == "workspace"
    # The group grant names its kind. A person grant names the address under the display name.
    person = page.locator(f'.sp-grant[data-value="{PAT[0]}"]')
    expect(person.locator(".sp-name")).to_have_text(PAT[1])
    expect(person.locator(".sp-sub")).to_have_text(PAT[0])
    expect(page.locator('.sp-grant[data-value="leads"] .sp-sub')).to_contain_text("Group")
    assert not page.errors, page.errors
