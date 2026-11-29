"""Opt-in browser checks for /connect, the read-only dashboard, and the approval page.

CI runs this file on Chromium and WebKit with TAILPLAN_BROWSER_TESTS=1.
Set TAILPLAN_CONNECT_SHOTS to a folder to save screenshots of each page.
"""
from __future__ import annotations

import os
import re
from pathlib import Path

import pytest
from auth_harness import AuthCase
from playwright.sync_api import expect

pytestmark = pytest.mark.skipif(not os.getenv("TAILPLAN_BROWSER_TESTS"),
                                reason="Set TAILPLAN_BROWSER_TESTS=1 for browser checks")

VIEWPORTS = [(320, 640), (382, 580), (390, 844), (594, 368), (768, 1024), (1280, 800)]
SHOTS = os.getenv("TAILPLAN_CONNECT_SHOTS")


class ConnectBrowserCase(AuthCase):
    def runTest(self) -> None:  # unittest needs a method name; pytest drives this case.
        pass


@pytest.fixture
def tp():
    case = ConnectBrowserCase()
    case.setUp()
    try:
        case.errors = []
        case.editor = case.oidc_login(sub="editor", email="editor@example.test", groups=["staff", "ops"])
        case.viewer = case.oidc_login(sub="viewer", email="viewer@example.test", groups=["readers"])
        yield case
    finally:
        case.doCleanups()


def open_as(new_context, tp, cookie: str, width: int = 1280, height: int = 800, **options):
    touch = width < 700
    context = new_context(viewport={"width": width, "height": height}, has_touch=touch, is_mobile=touch, **options)
    name, value = cookie.split("=", 1)
    context.add_cookies([{"name": name, "value": value, "url": tp.base}])
    page = context.new_page()
    page.on("pageerror", lambda error: tp.errors.append(str(error)))
    page.on("console", lambda message: message.type == "error" and tp.errors.append(message.text))
    return page


def go(page, url: str):
    response = page.goto(url)
    if page.evaluate("document.querySelector('script[type=module]') !== null"):
        page.wait_for_selector("html.js-ready", state="attached")
    return response


def mint(page, tp):
    go(page, f"{tp.base}/connect")
    page.get_by_role("button", name="Generate 10-min connect command").click()
    page.wait_for_selector(".connect-minted")
    if page.evaluate("document.querySelector('script[type=module]') !== null"):
        page.wait_for_selector("html.js-ready", state="attached")


def overflow(page) -> int:
    return page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")


def shoot(page, name: str) -> None:
    if SHOTS:
        Path(SHOTS).mkdir(parents=True, exist_ok=True)
        page.screenshot(path=str(Path(SHOTS) / f"{name}.png"), full_page=True)


def test_connect_page_loads_under_a_nonce_and_mints_on_post(new_context, tp):
    page = open_as(new_context, tp, tp.editor)
    response = go(page, f"{tp.base}/connect")
    csp = response.headers["content-security-policy"]
    nonce = re.search(r"script-src 'nonce-([A-Za-z0-9_-]+)'", csp)[1]
    assert page.locator("script[type=module]").evaluate("(s) => s.nonce") == nonce
    assert page.locator(".nav a[aria-current=page]").inner_text() == "Connect"
    expect(page.locator(".connect-minted")).to_have_count(0)
    expect(page.locator("#self-host")).to_be_visible()
    expect(page.locator(".connect .meta")).to_contain_text("team")
    expect(page.locator(".connect .meta")).to_contain_text("ops")
    page.get_by_role("button", name="Generate 10-min connect command").click()
    page.wait_for_selector(".connect-minted")
    npx = page.locator("#connect-npx pre").inner_text()
    assert re.search(r"--code tpc_[A-Za-z0-9_-]{30,}$", npx), npx
    expect(page.locator("#connect-npx .copy-text-button")).to_be_visible()
    expect(page.get_by_text("Runs on a machine connected to Tailscale.").first).to_be_visible()
    assert not tp.errors


def test_countdown_runs_and_the_code_expires(new_context, tp):
    page = open_as(new_context, tp, tp.editor)
    page.clock.install()
    mint(page, tp)
    clock = page.locator(".connect-timer time")
    expect(clock).to_have_text(re.compile(r"^(10:00|9:5\d)$"))
    page.clock.run_for(65_000)
    expect(clock).to_have_text(re.compile(r"^8:5\d$"))
    expect(page.locator(".expired-note")).to_be_hidden()
    page.clock.run_for(9 * 60_000)
    expect(clock).to_have_text("0:00")
    expect(page.locator(".connect-minted")).to_have_class(re.compile(r"\bexpired\b"))
    expect(page.locator(".expired-note")).to_be_visible()
    for button in page.locator(".connect-minted .copy-text-button").all():
        expect(button).to_be_disabled()
    expect(page.get_by_role("button", name="Generate a new command")).to_be_enabled()
    # The browser-approval prompt has no code, so it stays usable after expiry.
    page.get_by_text("Use browser approval instead").click()
    expect(page.locator("#connect-agent .copy-text-button")).to_be_enabled()
    expect(page.locator("#connect-npx .copy-text-button")).to_be_disabled()
    assert page.locator("#connect-agent .variant-browser").evaluate("(n) => getComputedStyle(n).opacity") == "1"
    page.get_by_text("Use browser approval instead").click()
    expect(page.locator("#connect-agent .copy-text-button")).to_be_disabled()
    assert page.locator(".connect-timer").get_attribute("aria-live") is None
    assert not tp.errors


@pytest.mark.parametrize("width,height,shown", [(390, 844, False), (594, 368, False), (1280, 800, True)])
def test_dashboard_connect_button_leaves_the_tab_order_when_hidden(new_context, tp, width, height, shown):
    page = open_as(new_context, tp, tp.editor, width, height)
    go(page, f"{tp.base}/dashboard")
    button = page.locator(".page-head .button")
    expect(button).to_have_count(1)
    if shown:
        expect(button).to_be_visible()
    else:
        assert button.evaluate("(n) => getComputedStyle(n).display") == "none"
        expect(page.locator(".nav a", has_text="Connect")).to_be_visible()
    assert not tp.errors


def test_browser_approval_toggle_and_copy(new_context, tp):
    page = open_as(new_context, tp, tp.editor)
    chromium = page.context.browser.browser_type.name == "chromium"
    if chromium:
        page.context.grant_permissions(["clipboard-read", "clipboard-write"])
    mint(page, tp)
    card = page.locator("#connect-agent")
    expect(card.locator(".variant-code")).to_be_visible()
    expect(card.locator(".variant-browser")).to_be_hidden()
    card.get_by_text("Use browser approval instead").click()
    expect(card.locator(".variant-code")).to_be_hidden()
    expect(card.locator(".variant-browser")).to_be_visible()
    card.locator(".copy-text-button").click()
    expect(card.locator(".copy-text-button")).to_have_text("Copied")
    expect(page.locator(".toast").first).to_contain_text("Copied")
    if chromium:
        copied = page.evaluate("navigator.clipboard.readText()")
        assert copied == card.locator(".variant-browser").inner_text()
        assert "--code" not in copied
    assert not tp.errors


def test_connect_works_without_javascript(new_context, tp):
    page = open_as(new_context, tp, tp.editor, java_script_enabled=False)
    page.goto(f"{tp.base}/connect")
    page.get_by_role("button", name="Generate 10-min connect command").click()
    page.wait_for_selector(".connect-minted")
    assert "--code tpc_" in page.locator("#connect-npx pre").inner_text()
    # Without the script, the text stays selectable and the Copy buttons stay hidden.
    expect(page.locator("#connect-npx .copy-text-button")).to_be_hidden()
    page.locator("#connect-agent .toggle-label").click()
    expect(page.locator("#connect-agent .variant-browser")).to_be_visible()


def test_viewer_sees_read_only_and_self_host(new_context, tp):
    page = open_as(new_context, tp, tp.viewer)
    go(page, f"{tp.base}/dashboard")
    expect(page.locator(".banner")).to_contain_text("Read-only access in team")
    assert "tailplan upload" not in page.content()
    assert page.locator(".tab[aria-current=page]").get_attribute("data-view") == "shared"
    page.locator(".banner a").click()
    page.wait_for_url(re.compile(r"/connect#self-host$"))
    expect(page.locator("#self-host.featured")).to_be_visible()
    expect(page.get_by_text("Ask your Tailplan admin for editor access to publish here.")).to_be_visible()
    expect(page.get_by_role("button", name="Generate 10-min connect command")).to_have_count(0)
    assert not tp.errors


def test_activate_needs_the_confirm_box(new_context, tp):
    status, started = tp.api("/api/auth/cli/start", "POST", {"clientName": "laptop"})
    assert status == 200
    page = open_as(new_context, tp, tp.editor)
    go(page, f"{tp.base}/cli/activate?code={started['userCode']}")
    expect(page.get_by_text("This creates a 90-day key that can publish to:")).to_be_visible()
    page.get_by_role("button", name=re.compile("Approve")).click()
    # The browser blocks the submit until the box is checked.
    assert "/cli/activate?code=" in page.url
    page.get_by_role("checkbox").check()
    page.get_by_role("button", name=re.compile("Approve")).click()
    expect(page.get_by_text("CLI approved")).to_be_visible()
    assert not tp.errors


@pytest.mark.parametrize("scheme", ["light", "dark"])
@pytest.mark.parametrize("width,height", VIEWPORTS)
def test_pages_fit_without_side_scroll(new_context, tp, width, height, scheme):
    status, started = tp.api("/api/auth/cli/start", "POST", {"clientName": "laptop"})
    assert status == 200
    editor = open_as(new_context, tp, tp.editor, width, height, color_scheme=scheme)
    viewer = open_as(new_context, tp, tp.viewer, width, height, color_scheme=scheme)
    tag = f"{width}x{height}-{scheme}"
    pages = [
        (editor, f"{tp.base}/connect", "connect-editor"),
        (editor, None, "connect-minted"),
        (editor, f"{tp.base}/connect#self-host", "connect-self-host"),
        (editor, f"{tp.base}/dashboard", "dashboard-editor"),
        (editor, f"{tp.base}/cli/activate?code={started['userCode']}", "activate"),
        (viewer, f"{tp.base}/connect", "connect-viewer"),
        (viewer, f"{tp.base}/dashboard", "dashboard-viewer"),
        (viewer, f"{tp.base}/", "home"),
    ]
    for page, url, name in pages:
        if url is None:
            mint(page, tp)
        else:
            go(page, url)
        assert overflow(page) <= 0, (name, tag, overflow(page))
        wide = page.evaluate(
            """(w) => [...document.querySelectorAll('main *')].filter((n) => {
                 const r = n.getBoundingClientRect();
                 return r.width && (r.right > w + 1 || r.left < -1) && !n.closest('.sr-only,[hidden]')
                   && getComputedStyle(n).position !== 'fixed' && n.checkVisibility();
               }).map((n) => n.tagName + '.' + n.className).slice(0, 5)""", width)
        assert not wide, (name, tag, wide)
        shoot(page, f"{name}-{tag}")
    assert not tp.errors
