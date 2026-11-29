"""Opt-in browser checks for the dashboard script: instant actions, search, keys, and the CSP nonce.

CI runs this file on Chromium and WebKit with TAILPLAN_BROWSER_TESTS=1.
"""
from __future__ import annotations

import os
import re

import pytest
from playwright.sync_api import expect

from auth_harness import TOKEN, AuthCase

pytestmark = pytest.mark.skipif(not os.getenv("TAILPLAN_BROWSER_TESTS"),
                                reason="Set TAILPLAN_BROWSER_TESTS=1 for browser checks")

DRAFTS = [
    ("alpha-plan", "Alpha plan", "Notes on the rollout of the quokka migration."),
    ("bravo-plan", "Bravo plan", "A budget for the next quarter."),
    ("charlie-plan", "Charlie plan", "Hiring steps and interview loops."),
    ("delta-plan", "Delta plan", "Incident review for the cache outage."),
]


class DashboardCase(AuthCase):
    use_oidc = False

    def runTest(self) -> None:  # unittest needs a method name; pytest drives this case.
        pass


@pytest.fixture
def dash(page):
    case = DashboardCase()
    case.setUp()
    try:
        case.ids = {}
        for slug, title, text in DRAFTS:
            case.ids[slug] = case.upload(f"<title>{title}</title><h1>{title}</h1><p>{text}</p>", slug=slug)["draftId"]
        cookie = case.bootstrap_session()
        name, value = cookie.split("=", 1)
        page.context.add_cookies([{"name": name, "value": value, "url": case.base}])
        case.errors = []
        page.on("pageerror", lambda error: case.errors.append(str(error)))
        page.on("console", lambda message: message.type == "error" and case.errors.append(message.text))
        yield case
    finally:
        case.doCleanups()


def open_dashboard(page, dash, query: str = ""):
    response = page.goto(f"{dash.base}/dashboard{query}")
    # The page CSP blocks eval, so wait on selectors, not on wait_for_function strings.
    page.wait_for_selector("html.js-ready", state="attached")
    page.evaluate("window.__marker = 1")
    return response


def row(page, dash, slug):
    return page.locator(f'section.group .draft-row[data-draft-id="{dash.ids[slug]}"]')


def api_draft(dash, slug) -> dict:
    status, body = dash.api(f"/api/drafts/{slug}", token=TOKEN)
    assert status == 200, body
    return body["draft"]


def same_page(page) -> bool:
    return page.evaluate("window.__marker") == 1


def test_script_loads_under_a_nonce_without_errors(page, dash):
    response = open_dashboard(page, dash)
    csp = response.headers["content-security-policy"]
    nonce = re.search(r"script-src 'nonce-([A-Za-z0-9_-]+)'", csp)[1]
    assert "connect-src 'self'" in csp and "font-src 'self'" in csp
    assert "unsafe-inline" not in csp.split("script-src", 1)[1].split(";", 1)[0]
    script = page.locator("script[type=module]")
    assert script.count() == 1
    assert script.evaluate("(s) => s.nonce") == nonce
    assert re.search(r"/assets/dashboard\.[0-9a-f]{8}\.js$", script.get_attribute("src"))
    assert page.locator(".draft-row .row-select:visible").count() == len(DRAFTS)
    # Each page load gets a new nonce.
    again = page.reload()
    assert nonce not in again.headers["content-security-policy"]
    viewer = page.request.get(f"{dash.base}/d/{dash.ids['alpha-plan']}/")
    assert "script-src 'none'" in viewer.headers["content-security-policy"]
    assert "nonce-" not in viewer.headers["content-security-policy"]
    assert not dash.errors


def test_star_does_not_navigate_or_jump_and_persists(page, dash):
    page.set_viewport_size({"width": 1280, "height": 500})
    open_dashboard(page, dash)
    target = row(page, dash, "delta-plan")
    target.scroll_into_view_if_needed()
    top = target.evaluate("(r) => r.getBoundingClientRect().top")
    favorites = page.locator('.tab[data-view="favorites"] .num')
    before = int(favorites.inner_text() or 0)
    target.locator(".star-form button").click()
    page.wait_for_selector(f'.pin[data-draft-id="{dash.ids["delta-plan"]}"]')
    assert target.get_attribute("data-favorite") == "1"
    assert int(favorites.inner_text()) == before + 1
    assert abs(target.evaluate("(r) => r.getBoundingClientRect().top") - top) <= 1
    assert same_page(page)
    page.wait_for_timeout(200)
    assert page.locator(".toast.error").count() == 0
    assert api_draft(dash, "delta-plan")["favorite"]
    page.reload()
    assert row(page, dash, "delta-plan").get_attribute("data-favorite") == "1"
    assert not dash.errors


def test_archive_then_undo(page, dash):
    open_dashboard(page, dash)
    target = row(page, dash, "bravo-plan")
    active = page.locator('.tab[data-view="active"] .num')
    before = int(active.inner_text())
    target.locator(".archive-form button").click()
    page.wait_for_selector(".toast button:has-text('Undo')")
    assert target.is_hidden()
    assert int(active.inner_text()) == before - 1
    assert api_draft(dash, "bravo-plan")["archived"]
    page.locator("body").press("z")
    page.wait_for_selector(".toast:has-text('Restored')")
    assert target.is_visible()
    assert int(active.inner_text()) == before
    assert not api_draft(dash, "bravo-plan")["archived"]
    assert same_page(page)
    assert not dash.errors


def test_search_filters_marks_and_updates_the_url(page, dash):
    open_dashboard(page, dash)
    page.locator("#dash-q").fill("quokka")
    expect(page).to_have_url(re.compile(r".*[?&]q=quokka"))
    page.wait_for_selector(".draft-row .row-desc mark")
    assert page.locator(".draft-row .row-desc mark").first.inner_text().lower() == "quokka"
    assert row(page, dash, "alpha-plan").is_visible()
    assert row(page, dash, "bravo-plan").is_hidden()
    assert page.locator(".shelf:visible").count() == 0
    # Esc clears the search, and every row comes back.
    page.locator("#dash-q").press("Escape")
    expect(page).not_to_have_url(re.compile(r".*[?&]q="))
    assert row(page, dash, "bravo-plan").is_visible()
    assert same_page(page)
    assert not dash.errors


@pytest.mark.parametrize("modifier", ["Control", "Meta"])
def test_palette_opens_with_k(page, dash, modifier):
    open_dashboard(page, dash)
    page.keyboard.press(f"{modifier}+k")
    palette = page.locator("dialog.palette")
    assert palette.evaluate("(d) => d.open")
    page.keyboard.type("charlie")
    options = palette.locator("li[role=option]")
    assert options.first.inner_text().startswith("Charlie plan")
    page.keyboard.press("Escape")
    assert not palette.evaluate("(d) => d.open")
    page.keyboard.press(f"{modifier}+k")
    page.keyboard.type("view archived")
    page.keyboard.press("Enter")
    page.wait_for_url(re.compile(r".*view=archived"))
    assert not dash.errors


def test_keys_move_star_and_show_help(page, dash):
    open_dashboard(page, dash)
    rows = page.locator("section.group .draft-row")
    page.keyboard.press("j")
    assert rows.nth(0).get_attribute("data-cursor") == "1"
    page.keyboard.press("j")
    assert rows.nth(1).get_attribute("data-cursor") == "1"
    assert rows.nth(0).get_attribute("data-cursor") is None
    page.keyboard.press("k")
    assert rows.nth(0).get_attribute("data-cursor") == "1"
    draft_id = rows.nth(0).get_attribute("data-draft-id")
    page.keyboard.press("f")
    page.wait_for_selector(f'.pin[data-draft-id="{draft_id}"]')
    assert rows.nth(0).get_attribute("data-favorite") == "1"
    page.keyboard.press("?")
    assert page.locator("dialog.shortcuts").evaluate("(d) => d.open")
    page.keyboard.press("Escape")
    page.keyboard.press("/")
    assert page.evaluate("document.activeElement.id") == "dash-q"
    assert same_page(page)
    assert not dash.errors


def test_bulk_archive_of_two(page, dash):
    open_dashboard(page, dash)
    row(page, dash, "alpha-plan").locator(".row-select").check()
    row(page, dash, "charlie-plan").locator(".row-select").check()
    bar = page.locator(".bulk-bar")
    assert bar.is_visible()
    assert bar.locator(".count").inner_text() == "2 selected"
    bar.get_by_role("button", name="Archive").click()
    page.wait_for_selector(".toast:has-text('Archived 2 drafts')")
    assert row(page, dash, "alpha-plan").is_hidden() and row(page, dash, "charlie-plan").is_hidden()
    assert bar.is_hidden()
    assert api_draft(dash, "alpha-plan")["archived"] and api_draft(dash, "charlie-plan")["archived"]
    assert not api_draft(dash, "bravo-plan")["archived"]
    assert same_page(page)
    assert not dash.errors


def test_theme_changes_without_reload_and_persists(page, dash):
    open_dashboard(page, dash)
    page.locator('.theme-switch button[value="dark"]').click()
    assert page.evaluate("document.documentElement.dataset.theme") == "dark"
    assert same_page(page)
    page.wait_for_timeout(200)
    page.reload()
    assert page.evaluate("document.documentElement.dataset.theme") == "dark"
    page.locator('.theme-switch button[value="system"]').click()
    page.wait_for_timeout(200)
    page.reload()
    assert page.evaluate("document.documentElement.dataset.theme") is None
    assert not dash.errors


def test_fits_a_phone_with_the_bulk_bar(page, dash):
    page.set_viewport_size({"width": 390, "height": 800})
    open_dashboard(page, dash)
    row(page, dash, "alpha-plan").locator(".row-select").check()
    assert page.locator(".bulk-bar").is_visible()
    assert page.evaluate("document.documentElement.scrollWidth") <= 390
    box = page.locator(".bulk-bar").bounding_box()
    assert box["x"] >= 0 and box["x"] + box["width"] <= 390
    page.keyboard.press("Control+k")
    assert page.evaluate("document.documentElement.scrollWidth") <= 390
    assert not dash.errors


def favorite(dash, slug, on=True):
    status, body = dash.api(f"/api/drafts/{slug}", "PATCH", {"favorite": on}, token=TOKEN)
    assert status == 200, body


def pin(page, dash, slug):
    return page.locator(f'.pin[data-draft-id="{dash.ids[slug]}"]')


def fail_route(page, pattern):
    page.route(pattern, lambda route: route.fulfill(status=500, content_type="application/json",
                                                    body='{"ok": false, "error": "Test failure."}'))


def real_errors(dash):
    # A forced 500 logs "Failed to load resource" in the console. Other errors are bugs.
    return [error for error in dash.errors if "Failed to load resource" not in error]


def test_unstar_from_the_shelf_removes_the_pin_and_holds_the_page(page, dash):
    favorite(dash, "alpha-plan")
    # 520px is short enough to scroll, but above the 480px band where the shelf folds into a bar.
    page.set_viewport_size({"width": 1280, "height": 520})
    open_dashboard(page, dash)
    assert pin(page, dash, "alpha-plan").is_visible()
    # Scroll so the shelf is at the top, then hold the first list section in place.
    page.evaluate("window.scrollTo(0, document.querySelector('.shelf').offsetTop - 8)")
    below = page.locator("section.group").first
    top = below.evaluate("(n) => n.getBoundingClientRect().top")
    count = page.locator('.tab[data-view="favorites"] .num')
    pin(page, dash, "alpha-plan").locator(".star-form button").click()
    expect(pin(page, dash, "alpha-plan")).to_have_count(0)
    expect(page.locator(".shelf")).to_be_hidden()
    assert row(page, dash, "alpha-plan").get_attribute("data-favorite") == "0"
    assert count.inner_text() == "0"
    assert abs(below.evaluate("(n) => n.getBoundingClientRect().top") - top) <= 1
    page.wait_for_timeout(200)
    assert not api_draft(dash, "alpha-plan")["favorite"]
    # A new star puts the pin back on the shelf.
    row(page, dash, "alpha-plan").locator(".star-form button").click()
    expect(pin(page, dash, "alpha-plan")).to_be_visible()
    assert same_page(page)
    assert not dash.errors


def test_a_failed_first_star_removes_the_new_pin(page, dash):
    open_dashboard(page, dash)
    fail_route(page, "**/favorite")
    row(page, dash, "charlie-plan").locator(".star-form button").click()
    page.wait_for_selector(".toast.error")
    expect(pin(page, dash, "charlie-plan")).to_have_count(0)
    expect(page.locator(".shelf")).to_be_hidden()
    assert row(page, dash, "charlie-plan").get_attribute("data-favorite") == "0"
    assert page.locator('.tab[data-view="favorites"] .num').inner_text() == "0"
    assert not real_errors(dash)


def test_unstar_on_favorites_hides_the_row_and_a_failure_restores_it(page, dash):
    favorite(dash, "alpha-plan")
    favorite(dash, "bravo-plan")
    open_dashboard(page, dash, "?view=favorites")
    alpha, bravo = row(page, dash, "alpha-plan"), row(page, dash, "bravo-plan")
    alpha.locator(".star-form button").click()
    expect(alpha).to_be_hidden()
    page.wait_for_timeout(200)
    assert not api_draft(dash, "alpha-plan")["favorite"]
    fail_route(page, "**/unfavorite")
    bravo.locator(".star-form button").click()
    page.wait_for_selector(".toast.error")
    expect(bravo).to_be_visible()
    assert bravo.get_attribute("data-favorite") == "1"
    assert api_draft(dash, "bravo-plan")["favorite"]
    assert same_page(page)
    assert not real_errors(dash)


def test_each_undo_button_undoes_its_own_archive(page, dash):
    open_dashboard(page, dash)
    bravo, charlie = row(page, dash, "bravo-plan"), row(page, dash, "charlie-plan")
    bravo.locator(".archive-form button").click()
    page.wait_for_selector(".toast:has-text('Archived “Bravo plan”')")
    charlie.locator(".archive-form button").click()
    page.wait_for_selector(".toast:has-text('Archived “Charlie plan”')")
    page.locator(".toast", has_text="Bravo plan").get_by_role("button", name="Undo").click()
    page.wait_for_selector(".toast:has-text('Restored “Bravo plan”')")
    expect(bravo).to_be_visible()
    expect(charlie).to_be_hidden()
    assert not api_draft(dash, "bravo-plan")["archived"]
    assert api_draft(dash, "charlie-plan")["archived"]
    # The z key still undoes the latest archive.
    page.locator("body").press("z")
    page.wait_for_selector(".toast:has-text('Restored “Charlie plan”')")
    expect(charlie).to_be_visible()
    assert not api_draft(dash, "charlie-plan")["archived"]
    assert not dash.errors


def test_archive_key_moves_the_cursor(page, dash):
    open_dashboard(page, dash)
    ids = page.locator("section.group .draft-row").evaluate_all("(rows) => rows.map((r) => r.dataset.draftId)")
    cursor = page.locator('.draft-row[data-cursor="1"]')
    page.keyboard.press("j")
    page.keyboard.press("e")
    expect(cursor).to_have_attribute("data-draft-id", ids[1])
    # On the last row, the cursor goes to the row above.
    for _ in ids:
        page.keyboard.press("j")
    expect(cursor).to_have_attribute("data-draft-id", ids[-1])
    page.keyboard.press("e")
    expect(cursor).to_have_attribute("data-draft-id", ids[-2])
    page.wait_for_timeout(200)
    assert api_draft(dash, next(s for s, i in dash.ids.items() if i == ids[0]))["archived"]
    assert not dash.errors


def test_the_bulk_bar_follows_the_filter(page, dash):
    open_dashboard(page, dash)
    row(page, dash, "alpha-plan").locator(".row-select").check()
    bar = page.locator(".bulk-bar")
    expect(bar).to_be_visible()
    page.locator("#dash-q").fill("bravo")
    expect(bar).to_be_hidden()
    page.locator("#dash-q").fill("")
    expect(bar).to_be_visible()
    expect(bar.locator(".count")).to_have_text("1 selected")
    assert not dash.errors


def test_is_archived_finds_a_draft_archived_on_this_page(page, dash):
    open_dashboard(page, dash)
    row(page, dash, "bravo-plan").locator(".archive-form button").click()
    page.wait_for_selector(".toast:has-text('Archived')")
    page.locator("#dash-q").fill("is:archived")
    page.wait_for_url(re.compile(r".*q=is%3Aarchived"))
    expect(row(page, dash, "bravo-plan")).to_be_visible()
    expect(row(page, dash, "alpha-plan")).to_have_count(0)
    assert not dash.errors


def test_search_restores_plain_descriptions_and_syncs_links(page, dash):
    dash.upload("<title>Echo plan</title><p>A wombat count.</p>", slug="echo-plan", description="Field notes.",
                tags=["fauna"])
    # A page loaded with ?q= shows a snippet. A tag search has no snippet, so the row shows its description.
    open_dashboard(page, dash, "?q=wombat")
    echo = page.locator('section.group .draft-row[data-title="Echo plan"]')
    expect(echo.locator(".row-desc mark")).to_have_count(1)
    page.locator("#dash-q").fill("tag:fauna")
    expect(page).to_have_url(re.compile(r".*[?&]q=tag%3Afauna"))
    expect(echo.locator(".row-desc mark")).to_have_count(0)
    expect(echo.locator(".row-desc")).to_have_text("Field notes.")
    assert same_page(page)
    open_dashboard(page, dash)
    expect(page.locator("a.clear")).to_have_count(0)
    page.locator("#dash-q").fill("budget")
    expect(page).to_have_url(re.compile(r".*[?&]q=budget"))
    expect(page.locator("a.clear")).to_be_visible()
    assert "q=budget" in page.locator("a.dir").get_attribute("href")
    assert all("q=budget" in href for href in page.locator(".facets a.pill").evaluate_all("(a) => a.map((n) => n.href)"))
    page.locator("#dash-q").press("Escape")
    expect(page).not_to_have_url(re.compile(r".*[?&]q="))
    expect(page.locator("a.clear")).to_be_hidden()
    assert "q=" not in page.locator("a.dir").get_attribute("href")
    assert not dash.errors


def test_palette_labels_facets_with_a_repo_filter(page, dash):
    dash.upload("<title>Echo plan</title><p>Echo.</p>", slug="echo-plan", tags=["ops"],
                metadata={"repoOrg": "acme", "repoName": "web"})
    open_dashboard(page, dash, "?repo=acme%2Fweb")
    assert page.locator('.facets a.pill[data-facet="tag"]').count() >= 1
    page.keyboard.press("Control+k")
    labels = page.locator("dialog.palette li[role=option] > span").all_inner_texts()
    assert "Tag: ops" in labels and "Repo: acme/web" in labels
    assert "Repo: ops" not in labels
    page.keyboard.type("zzzz-no-match")
    assert page.locator("#pal-list").evaluate("() => document.querySelector('dialog.palette input').hasAttribute('aria-activedescendant')") is False
    assert not dash.errors


def device_page(new_context, page, dash, width, height, *, touch=True, **options):
    """Open a second context with the dashboard session, sized and typed as a device."""
    context = new_context(viewport={"width": width, "height": height}, has_touch=touch, is_mobile=touch, **options)
    context.add_cookies(page.context.cookies())
    other = context.new_page()
    other.on("pageerror", lambda error: dash.errors.append(str(error)))
    return other


PAINT = """() => ({html: getComputedStyle(document.documentElement).backgroundColor,
  body: getComputedStyle(document.body).backgroundColor,
  metas: [...document.querySelectorAll('meta[name="theme-color"]')].map((m) => [m.media, m.content])})"""
RGB = {"#ffffff": "rgb(255, 255, 255)", "#0a0a0a": "rgb(10, 10, 10)"}


@pytest.mark.parametrize("scheme", ["light", "dark"])
def test_theme_color_follows_the_live_theme_toggle(new_context, page, dash, scheme):
    phone = device_page(new_context, page, dash, 382, 580, color_scheme=scheme)
    open_dashboard(phone, dash)
    paint = phone.evaluate(PAINT)
    assert paint["html"] == paint["body"] == RGB["#ffffff" if scheme == "light" else "#0a0a0a"]
    assert sorted(paint["metas"]) == [["(prefers-color-scheme: dark)", "#0a0a0a"],
                                      ["(prefers-color-scheme: light)", "#ffffff"]]
    for theme, color in (("dark", "#0a0a0a"), ("light", "#ffffff")):
        phone.locator(f'.theme-switch button[value="{theme}"]').click()
        paint = phone.evaluate(PAINT)
        assert paint["metas"] == [["", color]], paint
        assert paint["html"] == paint["body"] == RGB[color], paint
    phone.locator('.theme-switch button[value="system"]').click()
    assert len(phone.evaluate(PAINT)["metas"]) == 2
    phone.wait_for_timeout(200)
    assert not dash.errors


def test_the_bulk_bar_docks_at_the_top_on_a_folded_phone(new_context, page, dash):
    phone = device_page(new_context, page, dash, 382, 580)
    open_dashboard(phone, dash)
    # A touch screen hides the row boxes until a long press starts bulk mode.
    alpha = row(phone, dash, "alpha-plan")
    expect(alpha.locator(".row-select")).to_be_hidden()
    long_press(phone, alpha.locator(".row-main"))
    expect(alpha.locator(".row-select")).to_be_checked()
    expect(row(phone, dash, "bravo-plan").locator(".row-select")).to_be_visible()
    bar = phone.locator(".bulk-bar")
    expect(bar).to_be_visible()
    box = bar.bounding_box()
    assert box["y"] <= 16 and box["x"] == 0 and box["width"] == 382, box
    # A 16px field stops iOS Safari from zooming in on focus.
    assert bar.locator("input").first.evaluate("(e) => parseFloat(getComputedStyle(e).fontSize)") >= 16
    assert phone.evaluate("document.documentElement.scrollWidth") == 382
    assert not dash.errors


def test_archived_pins_leave_live_favorites_in_the_compact_strip(page, dash):
    for slug, _, _ in DRAFTS:
        favorite(dash, slug)
    page.set_viewport_size({"width": 382, "height": 580})
    open_dashboard(page, dash)
    pins = page.locator(".shelf .pin")
    expect(pins.locator("visible=true")).to_have_count(2)
    # Archive the two pins the strip shows. The next two favorites take their places.
    first = pins.evaluate_all("(ps) => ps.slice(0, 2).map((p) => p.dataset.draftId)")
    for draft_id in first:
        page.locator(f'section.group .draft-row[data-draft-id="{draft_id}"] .archive-form button').evaluate("(b) => b.click()")
        expect(page.locator(f'.pin[data-draft-id="{draft_id}"]')).to_be_hidden()
    shown = pins.locator("visible=true")
    expect(shown).to_have_count(2)
    assert not set(shown.evaluate_all("(ps) => ps.map((p) => p.dataset.draftId)")) & set(first)
    assert not dash.errors


def test_the_filters_menu_submits_without_javascript(new_context, page, dash):
    phone = device_page(new_context, page, dash, 382, 580, java_script_enabled=False)
    phone.goto(f"{dash.base}/dashboard")
    assert phone.locator("#dash-sort").is_hidden()
    phone.locator(".filters-menu > summary").click()
    phone.locator("#dash-sort").select_option(label="Title")
    with phone.expect_navigation():
        phone.locator(".filters-sheet .apply").click()
    assert "/dashboard?" in phone.url and "sort=title" in phone.url
    assert phone.locator('.filters-menu > summary').get_attribute("aria-label") == "Filters, 1 active"


def test_the_filters_menu_closes_on_escape_and_outside_clicks(new_context, page, dash):
    phone = device_page(new_context, page, dash, 382, 580)
    open_dashboard(phone, dash)
    menu = phone.locator("details.filters-menu")
    phone.locator(".filters-menu > summary").click()
    expect(menu).to_have_attribute("open", "")
    phone.keyboard.press("Escape")
    expect(menu).not_to_have_attribute("open", "")
    phone.locator(".filters-menu > summary").click()
    phone.locator("#dash-sort").focus()
    phone.mouse.click(200, 560)
    expect(menu).not_to_have_attribute("open", "")
    assert not dash.errors


def open_sheet(page, dash, slug):
    row(page, dash, slug).locator("a.share-link").click()
    sheet = page.locator('dialog.share-sheet[data-slot="sheet"]')
    expect(sheet).to_have_attribute("open", "")
    expect(sheet.locator("[data-share-panel]")).to_be_visible()
    return sheet


def test_share_sheet_changes_access_with_undo_and_copies_the_share_url(page, dash):
    # WebKit has no clipboard permissions, so only Chromium reads the clipboard back.
    chromium = page.context.browser.browser_type.name == "chromium"
    if chromium:
        page.context.grant_permissions(["clipboard-read", "clipboard-write"])
    open_dashboard(page, dash)
    sheet = open_sheet(page, dash, "bravo-plan")
    assert page.evaluate("document.activeElement.id") == "sharing-title"
    expect(sheet.locator("#sharing-title")).to_have_text("Share · Bravo plan")
    expect(sheet.locator(".sp-save")).to_be_hidden()
    # A change on the select saves at once. There is no Save button.
    pick_access(page, sheet, "private")
    expect(sheet.locator(".toast")).to_contain_text("Only you can open this")
    expect(row(page, dash, "bravo-plan").locator(".badge.scope")).to_have_text("private")
    assert api_draft(dash, "bravo-plan")["visibility"] == "private"
    # Focus stays on the select after the panel is drawn again.
    assert page.evaluate("[document.activeElement.name, document.activeElement.value]") == ["visibility", "private"]
    sheet.locator(".sp-copy").click()
    expect(sheet.locator(".toast").last).to_have_text("Link copied · only you can open it")
    if chromium:
        copied = page.evaluate("navigator.clipboard.readText()")
        assert copied == f"{dash.base}/d/bravo-plan/share" and "/dashboard" not in copied
    sheet.locator(".toast button", has_text="Undo").first.click()
    expect(sheet.locator(".toast").last).to_have_text("Undone")
    assert api_draft(dash, "bravo-plan")["visibility"] != "private"
    page.keyboard.press("Escape")
    expect(sheet).not_to_have_attribute("open", "")
    assert page.evaluate("document.activeElement.classList.contains('share-link')")
    assert same_page(page)
    assert not dash.errors


def test_share_sheet_adds_changes_and_removes_a_person(page, dash):
    open_dashboard(page, dash)
    sheet = open_sheet(page, dash, "alpha-plan")
    sheet.locator(".sp-add input[name=value]").fill("pal@example.test")
    sheet.locator(".sp-add input[name=value]").press("Enter")
    grant = sheet.locator('.sp-grant[data-value="pal@example.test"]')
    expect(grant).to_be_visible()
    expect(sheet.locator(".toast").last).to_contain_text("Added pal@example.test")
    assert page.evaluate("document.activeElement.name") == "value"
    expect(sheet.locator(".sp-add input[name=value]")).to_have_value("")
    choose_role(grant, "Editor")
    expect(sheet.locator('.sp-grant[data-value="pal@example.test"]')).to_have_attribute("data-role", "editor")
    expect(sheet.locator(".toast").last).to_contain_text("can now edit")
    choose_role(grant, "Remove pal@example.test")
    expect(sheet.locator(".sp-grant")).to_have_count(0)
    sheet.locator(".toast button", has_text="Undo").last.click()
    expect(sheet.locator('.sp-grant[data-value="pal@example.test"]')).to_have_attribute("data-role", "editor")
    status, body = dash.api(f"/api/drafts/{dash.ids['alpha-plan']}/sharing", token=TOKEN)
    assert [(g["value"], g["role"]) for g in body["grants"]] == [("pal@example.test", "editor")]
    assert not dash.errors


# Hold the first fetch whose URL has `match` and whose method is `method`, until release().
HOLD_FETCH = """([match, method]) => {
  const real = window.fetch.bind(window);
  window.__held = [];
  window.__sent = [];
  let hold = true;
  window.fetch = (url, opts = {}) => {
    const text = String(url);
    if (!text.includes(match) || (opts.method || 'GET') !== method) return real(url, opts);
    window.__sent.push(opts.body || text);
    if (!hold) return real(url, opts);
    hold = false;
    return new Promise((resolve) => window.__held.push(() => resolve(real(url, opts))));
  };
}"""


def hold_fetch(page, match, method):
    page.evaluate(HOLD_FETCH, [match, method])
    return lambda: page.evaluate("window.__held.shift()()")


def pick_access(page, sheet, value):
    select = sheet.locator(".sp-access select")
    select.focus()
    select.select_option(value)


def choose_role(grant, name):
    grant.locator(".sp-role-trigger").click()
    grant.get_by_role("button", name=name).click()


def long_press(page, target):
    box = target.bounding_box()
    point = {"bubbles": True, "pointerType": "touch", "isPrimary": True,
             "clientX": box["x"] + box["width"] / 2, "clientY": box["y"] + box["height"] / 2}
    target.dispatch_event("pointerdown", point)
    page.wait_for_timeout(650)
    target.dispatch_event("pointerup", point)


def test_share_sheet_keeps_the_last_of_quick_access_changes(page, dash):
    # A reply that comes back late must not undo a newer, stricter choice.
    open_dashboard(page, dash)
    sheet = open_sheet(page, dash, "bravo-plan")
    first = sheet.locator(".sp-access select").input_value()
    assert first not in {"private", "authenticated"}
    release = hold_fetch(page, "/sharing", "POST")
    pick_access(page, sheet, "authenticated")
    page.wait_for_function("() => window.__held.length === 1")
    pick_access(page, sheet, "link")
    pick_access(page, sheet, "private")
    release()
    expect(sheet.locator(".toast")).to_contain_text("Only you can open this")
    expect(sheet.locator(".sp-access select")).to_have_value("private")
    assert api_draft(dash, "bravo-plan")["visibility"] == "private"
    # The middle choice was replaced while it waited, so only two changes went to the server.
    sent = page.evaluate("window.__sent")
    assert len(sent) == 2 and '"authenticated"' in sent[0] and '"private"' in sent[1], sent
    bravo = row(page, dash, "bravo-plan")
    expect(bravo.locator(".badge.scope")).to_have_text("private")
    expect(bravo.locator(".vis .dot")).to_have_class("dot vis-private")
    # Undo goes back to the state before the first change.
    sheet.locator(".toast button", has_text="Undo").last.click()
    expect(sheet.locator(".toast").last).to_have_text("Undone")
    assert api_draft(dash, "bravo-plan")["visibility"] == first
    expect(bravo.locator(".vis .dot")).to_have_class(f"dot vis-{first}")
    assert not dash.errors


def test_share_sheet_reports_a_role_change_from_the_add_box_with_undo(page, dash):
    open_dashboard(page, dash)
    sheet = open_sheet(page, dash, "alpha-plan")
    add = sheet.locator(".sp-add input[name=value]")
    add.fill("pal@example.test")
    add.press("Enter")
    grant = sheet.locator('.sp-grant[data-value="pal@example.test"]')
    expect(grant).to_be_visible()
    choose_role(grant, "Editor")
    expect(grant).to_have_attribute("data-role", "editor")
    # The add box has no type, and it adds the same person again as a viewer.
    add = sheet.locator(".sp-add input[name=value]")
    add.fill("pal@example.test")
    add.press("Enter")
    expect(sheet.locator(".toast").last).to_contain_text("pal@example.test can now view")
    expect(sheet.locator('.sp-grant[data-value="pal@example.test"]')).to_have_attribute("data-role", "viewer")
    sheet.locator(".toast button", has_text="Undo").last.click()
    expect(sheet.locator(".toast").last).to_have_text("Undone")
    expect(sheet.locator('.sp-grant[data-value="pal@example.test"]')).to_have_attribute("data-role", "editor")
    _status, body = dash.api(f"/api/drafts/{dash.ids['alpha-plan']}/sharing", token=TOKEN)
    assert [(g["value"], g["role"]) for g in body["grants"]] == [("pal@example.test", "editor")]
    assert not dash.errors


def test_share_sheet_shows_only_the_newest_open_request(page, dash):
    open_dashboard(page, dash)
    release = hold_fetch(page, f"/drafts/{dash.ids['alpha-plan']}/share", "GET")
    row(page, dash, "alpha-plan").locator("a.share-link").click()
    page.wait_for_function("() => window.__held.length === 1")
    sheet = open_sheet(page, dash, "bravo-plan")
    release()
    page.wait_for_function("() => window.__held.length === 0")
    page.wait_for_timeout(200)
    expect(sheet.locator("[data-share-panel]")).to_have_attribute("data-draft-id", dash.ids["bravo-plan"])
    expect(sheet.locator("#sharing-title")).to_have_text("Share · Bravo plan")
    assert same_page(page)
    assert not dash.errors


def test_native_share_uses_the_draft_title(page, dash):
    open_dashboard(page, dash)
    page.evaluate("navigator.share = (data) => { window.__shared = data; return Promise.resolve(); }")
    sheet = open_sheet(page, dash, "delta-plan")
    sheet.locator(".sp-native").click()
    page.wait_for_function("() => window.__shared")
    shared = page.evaluate("window.__shared")
    assert shared == {"title": "Delta plan", "url": f"{dash.base}/d/delta-plan/share"}, shared
    assert not dash.errors


def test_s_key_and_palette_open_the_share_sheet(page, dash):
    open_dashboard(page, dash)
    page.keyboard.press("j")
    page.keyboard.press("s")
    sheet = page.locator("dialog.share-sheet")
    expect(sheet).to_have_attribute("open", "")
    first = page.locator("section.group .draft-row").first
    expect(sheet.locator("[data-share-panel]")).to_have_attribute("data-draft-id", first.get_attribute("data-draft-id"))
    page.keyboard.press("Escape")
    page.keyboard.press("Control+k")
    page.keyboard.type("share focused")
    expect(page.locator("dialog.palette li[role=option]").first).to_contain_text("Share focused draft…")
    page.keyboard.press("Enter")
    expect(sheet).to_have_attribute("open", "")
    page.keyboard.press("Escape")
    page.keyboard.press("Control+k")
    page.keyboard.type("share delta")
    page.keyboard.press("Enter")
    expect(sheet.locator("[data-share-panel]")).to_have_attribute("data-draft-id", dash.ids["delta-plan"])
    assert not dash.errors


@pytest.mark.parametrize("width,height,shape", [(390, 844, "bottom"), (382, 580, "bottom"), (594, 368, "columns"),
                                                (768, 1024, "drawer"), (1280, 900, "drawer")])
def test_share_sheet_fits_each_viewport(new_context, page, dash, width, height, shape):
    phone = device_page(new_context, page, dash, width, height, touch=width < 701)
    open_dashboard(phone, dash)
    link = row(phone, dash, "alpha-plan").locator("a.share-link")
    expect(link).to_be_visible()
    assert phone.evaluate("document.documentElement.scrollWidth") <= width
    sheet = open_sheet(phone, dash, "alpha-plan")
    box = sheet.bounding_box()
    assert box["x"] >= 0 and box["x"] + box["width"] <= width + 0.5, box
    if shape == "bottom":
        assert box["width"] == width and abs(box["y"] + box["height"] - height) <= 1, box
    elif shape == "drawer":
        assert abs(box["x"] + box["width"] - width) <= 1 and box["height"] == height, box
        assert box["width"] <= 441
    else:
        people = sheet.locator(".sp-people").bounding_box()
        access = sheet.locator(".sp-access").bounding_box()
        assert people["x"] > access["x"] + access["width"] - 1, (people, access)
        assert box["height"] <= height
    assert sheet.evaluate("(d) => d.scrollWidth <= d.clientWidth")
    expect(sheet.locator(".sp-copy")).to_be_visible()
    assert phone.evaluate("document.documentElement.scrollWidth") <= width
    assert not dash.errors


def test_share_link_opens_the_share_page_without_javascript(new_context, page, dash):
    phone = device_page(new_context, page, dash, 390, 844, java_script_enabled=False)
    phone.goto(f"{dash.base}/dashboard")
    with phone.expect_navigation():
        row(phone, dash, "charlie-plan").locator("a.share-link").click()
    assert phone.url.endswith(f"/dashboard/drafts/{dash.ids['charlie-plan']}/share?return=/dashboard")
    # A phone hides the site bar. The panel head has the way back.
    expect(phone.locator("header.top, .top").first).to_be_hidden()
    expect(phone.locator(".sp-back")).to_have_attribute("href", f"{dash.base}/dashboard")
    expect(phone.locator(".sp-save")).to_be_visible()
    expect(phone.locator(".sp-copy")).to_be_hidden()
    assert phone.locator(".sp-url").evaluate("(e) => getComputedStyle(e).userSelect") == "all"
    phone.locator(".sp-access select").select_option("link")
    with phone.expect_navigation():
        phone.locator(".sp-save").click()
    assert phone.url.endswith("/share?return=/dashboard")
    expect(phone.locator(".sp-access select")).to_have_value("link")
    # The role menu is a details element, so it works with no script.
    phone.locator(".sp-add input[name=value]").fill("pal@example.test")
    with phone.expect_navigation():
        phone.locator(".sp-add .sp-go").click()
    pal = phone.locator('.sp-grant[data-value="pal@example.test"]')
    pal.locator(".sp-role-trigger").click()
    with phone.expect_navigation():
        pal.get_by_role("button", name="Editor").click()
    expect(phone.locator('.sp-grant[data-value="pal@example.test"]')).to_have_attribute("data-role", "editor")
    assert phone.evaluate("document.documentElement.scrollWidth") <= 390


# Sibling controls must line up: the same height, radius, and vertical center within 1px.
ALIGN = """(sheet) => {
  const boxes = (sel) => [...sheet.querySelectorAll(sel)].filter((n) => n.getClientRects().length)
    .map((n) => { const r = n.getBoundingClientRect(); return { h: r.height, mid: r.top + r.height / 2,
      radius: getComputedStyle(n).borderTopLeftRadius, name: n.className || n.tagName }; });
  const pairs = [...sheet.querySelectorAll('.sp-grant')].map((li) => {
    const who = li.querySelector('.sp-who').getBoundingClientRect();
    const role = li.querySelector('.sp-role-trigger').getBoundingClientRect();
    return Math.abs((who.top + who.height / 2) - (role.top + role.height / 2));
  });
  return { actions: boxes('.sp-actions > :is(button, a)'), add: boxes('.sp-add > :is(input[name=value], button)'),
    select: boxes('.sp-access select'), grants: pairs };
}"""


def assert_aligned(sheet, height):
    geo = sheet.evaluate(ALIGN)
    for group in ("actions", "add"):
        boxes = geo[group]
        assert len(boxes) >= 2, geo
        assert max(b["h"] for b in boxes) - min(b["h"] for b in boxes) <= 1, geo
        assert max(b["mid"] for b in boxes) - min(b["mid"] for b in boxes) <= 1, geo
        assert len({b["radius"] for b in boxes}) == 1, geo
        assert all(abs(b["h"] - height) <= 1 for b in boxes), (height, geo)
    assert all(gap <= 1 for gap in geo["grants"]), geo


@pytest.mark.parametrize("width,height,touch,size", [(382, 580, True, 44), (594, 368, True, 36), (1280, 900, False, 36)])
def test_share_sheet_controls_line_up(new_context, page, dash, width, height, touch, size):
    phone = device_page(new_context, page, dash, width, height, touch=touch)
    open_dashboard(phone, dash)
    phone.evaluate("navigator.share = () => Promise.resolve()")
    for value in ("pal@example.test", "ann@example.test"):
        dash.api(f"/api/drafts/{dash.ids['alpha-plan']}/sharing/grants", "POST", {"type": "email", "value": value},
                 token=TOKEN)
    sheet = open_sheet(phone, dash, "alpha-plan")
    expect(sheet.locator(".sp-native")).to_be_visible()
    expect(sheet.locator(".sp-grant")).to_have_count(2)
    assert_aligned(sheet, size)
    assert sheet.locator(".sp-open").get_attribute("aria-label") == "Open"
    expect(sheet.locator(".sp-url")).to_be_hidden()
    # A touch field has 16px text, so iOS does not zoom in on focus.
    if touch:
        for sel in (".sp-add input[name=value]", ".sp-access select"):
            assert sheet.locator(sel).evaluate("(e) => parseFloat(getComputedStyle(e).fontSize)") >= 16
    # More opens by itself only on a wide and tall screen.
    more = sheet.locator(".sp-more")
    if width > 700 and height > 480:
        expect(more).to_have_attribute("open", "")
    else:
        expect(more).not_to_have_attribute("open", "")
    assert not dash.errors


def test_add_keeps_its_node_and_more_stays_open(page, dash):
    page.set_viewport_size({"width": 1280, "height": 900})
    open_dashboard(page, dash)
    sheet = open_sheet(page, dash, "alpha-plan")
    page.evaluate("window.__add = document.querySelector('dialog.share-sheet .sp-add input[name=value]')")
    expect(sheet.locator(".sp-more")).to_have_attribute("open", "")
    for value in ("pal@example.test", "ann@example.test"):
        add = sheet.locator(".sp-add input[name=value]")
        add.fill(value)
        add.press("Enter")
        expect(sheet.locator(f'.sp-grant[data-value="{value}"]')).to_be_visible()
        expect(add).to_have_value("")
    assert page.evaluate("window.__add === document.querySelector('dialog.share-sheet .sp-add input[name=value]')")
    assert page.evaluate("document.activeElement === window.__add")
    expect(sheet.locator(".sp-more")).to_have_attribute("open", "")
    assert not dash.errors


def test_role_menu_opens_one_at_a_time_and_closes_on_escape(page, dash):
    for value in ("pal@example.test", "ann@example.test"):
        dash.api(f"/api/drafts/{dash.ids['alpha-plan']}/sharing/grants", "POST", {"type": "email", "value": value},
                 token=TOKEN)
    open_dashboard(page, dash)
    sheet = open_sheet(page, dash, "alpha-plan")
    menus = sheet.locator("details.sp-role-menu")
    menus.nth(0).locator("summary").click()
    expect(menus.nth(0)).to_have_attribute("open", "")
    # The open menu covers the row below it, so the keyboard opens the next one.
    menus.nth(1).locator("summary").focus()
    page.keyboard.press("Enter")
    expect(menus.nth(1)).to_have_attribute("open", "")
    expect(menus.nth(0)).not_to_have_attribute("open", "")
    # The open menu stays inside the sheet.
    pop = menus.nth(1).locator(".sp-menu").bounding_box()
    frame = sheet.bounding_box()
    assert pop["y"] >= frame["y"] and pop["y"] + pop["height"] <= frame["y"] + frame["height"] + 1, (pop, frame)
    # Escape closes the menu first. The sheet stays open.
    page.keyboard.press("Escape")
    expect(menus.nth(1)).not_to_have_attribute("open", "")
    expect(sheet).to_have_attribute("open", "")
    menus.nth(0).locator("summary").click()
    sheet.locator(".sp-audience").click()
    expect(menus.nth(0)).not_to_have_attribute("open", "")
    page.keyboard.press("Escape")
    expect(sheet).not_to_have_attribute("open", "")
    assert not dash.errors


def test_keyboard_mode_hides_the_controls_above_the_add_field(new_context, page, dash):
    phone = device_page(new_context, page, dash, 382, 580)
    open_dashboard(phone, dash)
    sheet = open_sheet(phone, dash, "alpha-plan")
    add = sheet.locator(".sp-add input[name=value]")
    add.focus()
    expect(phone.locator("html.kb-open")).to_have_count(1)
    expect(sheet.locator(".sp-access")).to_be_hidden()
    expect(sheet.locator(".sp-actions")).to_be_hidden()
    expect(add).to_be_visible()
    assert phone.evaluate("getComputedStyle(document.documentElement).getPropertyValue('--vvh')").endswith("px")
    sheet.locator("#sharing-title").focus()
    expect(phone.locator("html.kb-open")).to_have_count(0)
    expect(sheet.locator(".sp-access")).to_be_visible()
    assert not dash.errors


def test_detail_page_manage_opens_the_sheet(page, dash):
    page.goto(f"{dash.base}/dashboard/drafts/{dash.ids['bravo-plan']}")
    page.wait_for_selector("html.js-ready", state="attached")
    summary = page.locator("[data-share-summary]")
    expect(summary.locator(".sp-copy")).to_be_visible()
    # The script ignores the full panel in <noscript>, so the page has no second panel.
    assert page.locator("main [data-share-panel]").count() == 0
    summary.get_by_role("link", name="Manage").click()
    sheet = page.locator("dialog.share-sheet")
    expect(sheet).to_have_attribute("open", "")
    expect(sheet.locator("#sharing-title")).to_have_text("Share · Bravo plan")
    pick_access(page, sheet, "private")
    expect(summary.locator(".badge.scope")).to_have_text("private")
    expect(summary.locator(".dot")).to_have_class("dot vis-private")
    assert not dash.errors


def test_row_share_link_dot_follows_the_access(page, dash):
    open_dashboard(page, dash)
    sheet = open_sheet(page, dash, "charlie-plan")
    pick_access(page, sheet, "private")
    expect(row(page, dash, "charlie-plan").locator("a.share-link .dot")).to_have_class("dot vis-private")
    assert not dash.errors


def test_wide_short_share_page_keeps_the_draft_title(new_context, page, dash):
    phone = device_page(new_context, page, dash, 844, 390)
    phone.goto(f"{dash.base}/dashboard/drafts/{dash.ids['bravo-plan']}/share?return=/dashboard")
    phone.wait_for_selector("html.js-ready", state="attached")
    expect(phone.locator(".sp-head .sheet-title")).to_be_visible()
    expect(phone.locator("#sharing-title")).to_contain_text("Bravo plan")
    assert not dash.errors


def test_role_menu_replaces_when_keyboard_mode_closes(new_context, page, dash):
    for name in ("a", "b", "c", "d", "e"):
        dash.api(f"/api/drafts/{dash.ids['alpha-plan']}/sharing/grants", "POST",
                 {"type": "email", "value": f"{name}@example.test"}, token=TOKEN)
    phone = device_page(new_context, page, dash, 382, 580)
    open_dashboard(phone, dash)
    sheet = open_sheet(phone, dash, "alpha-plan")
    sheet.locator(".sp-add input[name=value]").focus()
    expect(phone.locator("html.kb-open")).to_have_count(1)
    menu = sheet.locator("details.sp-role-menu").nth(1)
    menu.locator("summary").click()
    expect(phone.locator("html.kb-open")).to_have_count(0)
    pop = menu.locator(".sp-menu").bounding_box()
    assert pop["y"] + pop["height"] <= 580 + 1, pop
    assert not dash.errors
