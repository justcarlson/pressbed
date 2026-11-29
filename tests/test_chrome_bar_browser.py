"""Opt-in browser checks for the `<tailplan-bar>` top bar: shadow root, layout, scroll, print and click-through.

Run with TAILPLAN_BROWSER_TESTS=1. Set TAILPLAN_BAR_SHOTS to a folder to save screenshots.
"""
from __future__ import annotations

import base64
import os
from pathlib import Path
from urllib.parse import urlparse

import pytest

from test_sharing_wave1 import Wave1Case

pytestmark = pytest.mark.skipif(not os.getenv("TAILPLAN_BROWSER_TESTS"),
                                reason="Set TAILPLAN_BROWSER_TESTS=1 for browser checks")

VIEWPORTS = [(320, 640), (382, 580), (390, 844), (594, 368), (768, 1024), (1280, 900)]
SHOTS = [(390, 844), (382, 580), (594, 368), (1280, 900)]
LONG = "".join(f"<p>Paragraph {n} of the rollout plan.</p>" for n in range(80))
DRAFTS = {
    "plain": (f"<!doctype html><html><head><title>Roadmap</title><meta name=color-scheme content='light dark'></head>"
              f"<body><h1>Roadmap</h1>{LONG}</body></html>"),
    "scripted": ("<!doctype html><html><head><title>Script</title></head><body><h1 id=t>Script</h1>"
                 "<script>document.getElementById('t').textContent = 'Ran';</script></body></html>"),
    "flex": ("<!doctype html><html><head><title>Flex</title><style>body{display:flex;margin:0}"
             "body>div{flex:1 1 50%;min-height:150vh}</style></head><body><div id=a>A</div><div id=b>B</div>"
             "</body></html>"),
    "grid": ("<!doctype html><html><head><title>Grid</title><style>body{display:grid;"
             "grid-template-columns:1fr 1fr;margin:0}body>div{min-height:150vh}</style></head>"
             "<body><div>A</div><div>B</div></body></html>"),
    "hostile": ("<!doctype html><html><head><title>Red</title><style>*{color:red!important;"
                "font-size:40px!important;display:block!important;padding:30px!important}"
                "a{background:lime!important}nav,tailplan-bar{display:none!important}</style></head>"
                f"<body><h1>Red</h1>{LONG}</body></html>"),
    "positioned": ("<!doctype html><html><head><title>Boxed</title><style>body{position:relative;"
                   "max-width:600px;margin:20px auto}</style></head>"
                   f"<body><h1 id=top>Boxed</h1>{LONG}<h2 id=mid>Middle</h2>{LONG}</body></html>"),
}


class BarCase(Wave1Case):
    def runTest(self) -> None:  # unittest needs a method name; pytest drives this case.
        pass


@pytest.fixture
def bar():
    case = BarCase()
    case.setUp()
    try:
        case.ids = {name: case.upload(doc, token=case.zach_key, workspace="collab", visibility="workspace")["draftId"]
                    for name, doc in DRAFTS.items()}
        yield case
    finally:
        case.doCleanups()


def sign_in(context, case, cookie: str | None = None) -> None:
    name, value = (cookie or case.zach).split("=", 1)
    context.add_cookies([{"name": name, "value": value, "url": case.base}])


def open_page(browser, case, draft: str, *, size=(390, 844), scheme="light", path="/share", cookie=None,
              inspect=False):
    context = browser.new_context(viewport={"width": size[0], "height": size[1]}, color_scheme=scheme)
    sign_in(context, case, cookie)
    if inspect:
        context.route(f"{case.base}/d/**", open_root)
    page = context.new_page()
    response = page.goto(f"{case.base}/d/{case.ids[draft]}{path}")
    assert response.status == 200
    return context, page


def bar_box(page) -> dict:
    return page.locator("tailplan-bar").bounding_box()


def client_width(page) -> int:
    """Return the layout width without a classic scroll bar, which can take some px of the viewport."""
    return page.evaluate("document.documentElement.clientWidth")


def wheel(page, dy: int) -> None:
    """Scroll with the wheel over the middle of the page, so the root scroller gets the event."""
    size = page.viewport_size
    page.mouse.move(size["width"] // 2, size["height"] // 2)
    page.mouse.wheel(0, dy)
    page.wait_for_timeout(600)


def bar_hit(page) -> bool:
    """Tell whether the visible bar is at the top of the viewport. A hidden bar lets the hit through."""
    return page.evaluate("document.elementFromPoint(200, 20).localName") == "tailplan-bar"


def overflow(page) -> int:
    return page.evaluate("document.documentElement.scrollWidth - document.documentElement.clientWidth")


def open_root(route) -> None:
    """Serve the page with an open shadow root, so a test can read the bar. The layout does not change."""
    response = route.fetch()
    body = response.text()
    if "<tailplan-bar>" in body:
        body = body.replace('<template shadowrootmode="closed">', '<template shadowrootmode="open">', 1)
    route.fulfill(response=response, body=body)


def shown(page) -> set[str]:
    """Return the text of the rendered links, buttons, title and link of the bar."""
    return set(page.evaluate("""() => [...document.querySelector('tailplan-bar').shadowRoot
        .querySelectorAll('a, button, .name, .url')]
        .filter((node) => node.checkVisibility()).map((node) => node.textContent.trim())"""))


def click_bar(page, label: str) -> None:
    page.locator("tailplan-bar").get_by_text(label, exact=True).click()


def count_pixels(context, png: bytes) -> tuple[int, int]:
    """Count pure red and lime pixels in a PNG with a canvas in a blank page."""
    probe = context.new_page()
    try:
        return tuple(probe.evaluate("""async (data) => {
            const img = new Image();
            img.src = 'data:image/png;base64,' + data;
            await img.decode();
            const canvas = document.createElement('canvas');
            canvas.width = img.width; canvas.height = img.height;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0);
            const px = ctx.getImageData(0, 0, img.width, img.height).data;
            let red = 0, lime = 0;
            for (let i = 0; i < px.length; i += 4) {
                if (px[i] > 200 && px[i + 1] < 60 && px[i + 2] < 60) red++;
                if (px[i + 1] > 200 && px[i] < 60 && px[i + 2] < 60) lime++;
            }
            return [red, lime];
        }""", base64.b64encode(png).decode()))
    finally:
        probe.close()


def test_bar_uses_a_closed_shadow_root(browser, bar):
    context, page = open_page(browser, bar, "plain")
    try:
        assert page.evaluate("document.querySelector('tailplan-bar').shadowRoot") is None
        assert page.evaluate("document.querySelector('tailplan-bar template')") is None
        assert page.evaluate("document.body.firstElementChild.localName") == "tailplan-bar"
        box = bar_box(page)
        assert box["y"] == 0 and box["height"] == 44
        # The light DOM holds only the root scroll style, so the page text cannot see the bar's links.
        assert "Share" not in page.evaluate("document.body.innerText.slice(0, 40)")
    finally:
        context.close()


@pytest.mark.parametrize("scheme", ["light", "dark"])
def test_no_horizontal_scroll_at_any_width(browser, bar, scheme):
    for draft in ("plain", "flex", "grid", "hostile", "positioned"):
        for size in VIEWPORTS:
            context, page = open_page(browser, bar, draft, size=size, scheme=scheme)
            try:
                # The bar adds no width: compare with the same page without the bar.
                with_bar = overflow(page)
                page.goto(page.url + "?chrome=0")
                assert page.locator("tailplan-bar").count() == 0
                assert with_bar <= max(0, overflow(page)), (draft, size, with_bar)
                page.go_back()
                box = bar_box(page)
                assert box["x"] == 0 and box["width"] == client_width(page) and box["height"] == 44, \
                    (draft, size, box)
            finally:
                context.close()


def test_title_hides_on_narrow_screens(browser, bar):
    for size, visible in (((390, 844), False), ((594, 368), True), ((1280, 900), True)):
        context, page = open_page(browser, bar, "plain", size=size, inspect=True)
        try:
            names = shown(page)
            assert ("Roadmap" in names) is visible, (size, names)
            assert {"Drafts", "Details", "Share"} <= names, (size, names)
        finally:
            context.close()


def test_page_styles_do_not_leak_into_the_bar(browser, bar):
    context, page = open_page(browser, bar, "hostile", size=(1280, 900))
    try:
        box = bar_box(page)
        assert box["height"] == 44
        # Colors in the bar stay neutral: no red text, no lime fill.
        shot = page.screenshot(clip={"x": 0, "y": 0, "width": 1280, "height": 44})
        red, lime = count_pixels(context, shot)
        assert red == 0 and lime == 0, (red, lime)
    finally:
        context.close()


def test_flex_and_grid_bodies_put_the_bar_on_its_own_row(browser, bar):
    for draft in ("flex", "grid"):
        context, page = open_page(browser, bar, draft, size=(768, 1024))
        try:
            box = bar_box(page)
            assert box["y"] == 0 and box["width"] == client_width(page)
            first = page.locator("body > div").first.bounding_box()
            assert first["y"] >= 44, (draft, first)
            assert first["x"] == 0 and first["width"] > 300, (draft, first)
        finally:
            context.close()


def test_bar_hides_on_scroll_down_and_returns_on_scroll_up(browser, bar):
    context, page = open_page(browser, bar, "plain", size=(390, 844))
    try:
        scroll_state = page.evaluate("CSS.supports('container-type', 'scroll-state')")
        scroll_driven = page.evaluate("CSS.supports('animation-timeline', 'scroll()')")
        assert bar_hit(page)
        wheel(page, 1200)
        assert page.evaluate("scrollY") > 0
        # The host stays fixed at the top. Only the nav moves.
        assert bar_box(page)["y"] == 0
        assert bar_hit(page) is not (scroll_state or scroll_driven)
        wheel(page, -200)
        assert page.evaluate("scrollY") > 0
        # Scroll-state queries bring the bar back on scroll up. Scroll-driven animations need the top.
        assert bar_hit(page) is (scroll_state or not scroll_driven)
        page.evaluate("window.scrollTo(0, 0)")
        page.wait_for_timeout(600)
        assert bar_hit(page)
    finally:
        context.close()


def test_positioned_body_does_not_cover_or_move_the_bar(browser, bar):
    # Review F5: a relative body with a margin is not the containing block of the bar.
    for size in ((390, 844), (1280, 900)):
        context, page = open_page(browser, bar, "positioned", size=size)
        try:
            box = bar_box(page)
            assert box["x"] == 0 and box["y"] == 0 and box["width"] == client_width(page), (size, box)
            assert bar_hit(page)
            heading = page.locator("#top").bounding_box()
            assert heading["y"] >= 44, (size, heading)
            # An anchor jump keeps its target below the bar.
            page.goto(page.url + "#mid")
            page.wait_for_timeout(200)
            assert page.evaluate("scrollY") > 0
            assert page.locator("#mid").bounding_box()["y"] >= 43  # Scroll offsets snap to device px.
        finally:
            context.close()


def test_bar_is_hidden_in_print(browser, bar):
    context, page = open_page(browser, bar, "plain")
    try:
        page.emulate_media(media="print")
        assert bar_box(page) is None
        page.emulate_media(media="screen")
        assert bar_box(page)["height"] == 44
    finally:
        context.close()


def test_share_click_through_and_back_to_draft(browser, bar):
    context, page = open_page(browser, bar, "plain", size=(1280, 900), inspect=True)
    draft_id = bar.ids["plain"]
    try:
        click_bar(page, "Share")
        page.wait_for_url(f"{bar.base}/dashboard/drafts/{draft_id}/share?return=%2Fd%2F{draft_id}%2Fshare")
        back = page.get_by_role("link", name="← Back to draft")
        assert back.get_attribute("href") == f"{bar.base}/d/{draft_id}/share"
        back.click()
        page.wait_for_url(f"{bar.base}/d/{draft_id}/share")
        assert urlparse(page.url).path == f"/d/{draft_id}/share"
        click_bar(page, "Details")
        page.wait_for_url(f"{bar.base}/dashboard/drafts/{draft_id}")
        page.go_back()
        page.wait_for_url(f"{bar.base}/d/{draft_id}/share")
        click_bar(page, "Drafts")
        page.wait_for_url(f"{bar.base}/dashboard")
    finally:
        context.close()


def test_viewer_copy_link_popover(browser, bar):
    context, page = open_page(browser, bar, "plain", size=(390, 844), cookie=bar.viewer, inspect=True)
    try:
        names = shown(page)
        assert "Copy link" in names and "Share" not in names and "Details" not in names, names
        link = f"{bar.base}/d/{bar.ids['plain']}/share"
        assert link not in names  # The popover starts closed.
        click_bar(page, "Copy link")
        page.wait_for_timeout(200)
        assert link in shown(page)
        assert overflow(page) <= 0
    finally:
        context.close()


def test_screenshots(browser, bar, tmp_path):
    folder = Path(os.getenv("TAILPLAN_BAR_SHOTS") or tmp_path)
    folder.mkdir(parents=True, exist_ok=True)
    for scheme in ("light", "dark"):
        for size in SHOTS:
            context, page = open_page(browser, bar, "plain", size=size, scheme=scheme)
            try:
                page.screenshot(path=str(folder / f"bar-{size[0]}x{size[1]}-{scheme}-top.png"))
                wheel(page, 900)
                page.screenshot(path=str(folder / f"bar-{size[0]}x{size[1]}-{scheme}-scrolled.png"))
                wheel(page, -120)
                page.screenshot(path=str(folder / f"bar-{size[0]}x{size[1]}-{scheme}-back.png"))
            finally:
                context.close()


def test_scripted_draft_keeps_its_sandbox_and_bar_links_work(browser, bar):
    context, page = open_page(browser, bar, "scripted", size=(1280, 900), inspect=True)
    draft_id = bar.ids["scripted"]
    try:
        assert page.locator("#t").inner_text() == "Ran"
        # The sandbox gives the page an opaque origin, so the page script cannot reach the server.
        assert page.evaluate("self.origin") == "null"
        click_bar(page, "Share")
        page.wait_for_url(f"{bar.base}/dashboard/drafts/{draft_id}/share?return=%2Fd%2F{draft_id}%2Fshare")
        assert page.get_by_role("link", name="← Back to draft").count() == 1
    finally:
        context.close()


def touch_page(browser, case, draft: str, size: tuple[int, int], cookie: str | None = None):
    """Open a draft share page as a touch device, so the coarse pointer rules apply."""
    context = browser.new_context(viewport={"width": size[0], "height": size[1]}, has_touch=True)
    sign_in(context, case, cookie)
    context.route(f"{case.base}/d/**", open_root)
    page = context.new_page()
    assert page.goto(f"{case.base}/d/{case.ids[draft]}/share").status == 200
    return context, page


def deep_hit(page, x: float, y: float) -> str:
    """Return the class of the element in the bar shadow root at a point. Needs an open root."""
    return page.evaluate("""([x, y]) => {
        const node = document.querySelector('tailplan-bar').shadowRoot.elementFromPoint(x, y);
        return node ? node.className || node.localName : '';
    }""", [x, y])


def test_touch_targets_are_44px_tall_but_look_32px(browser, bar):
    for size in ((382, 580), (594, 368)):
        context, page = touch_page(browser, bar, "plain", size, cookie=bar.zach)
        try:
            for sel in (".btn.primary", ".btn:not(.primary)", ".brand"):
                box = page.locator("tailplan-bar").locator(f"css={sel}").bounding_box()
                assert 31.5 <= box["height"] <= 32.5, (size, sel, box)
                after_h = page.evaluate("""(sel) => {
                    const el = document.querySelector('tailplan-bar').shadowRoot.querySelector(sel);
                    return parseFloat(getComputedStyle(el, '::after').height);
                }""", sel)
                assert 43.5 <= after_h <= 44.5, (size, sel, after_h)
                x = box["x"] + box["width"] / 2
                for y in (0, 43):
                    assert deep_hit(page, x, y) in {"btn primary", "btn", "brand"}, (size, sel, y)
            assert overflow(page) <= 0
        finally:
            context.close()


def test_fine_pointer_keeps_the_32px_hit_area(browser, bar):
    context, page = open_page(browser, bar, "plain", size=(1280, 900), inspect=True)
    try:
        box = page.locator("tailplan-bar").get_by_text("Share", exact=True).bounding_box()
        assert deep_hit(page, box["x"] + box["width"] / 2, 1) == "bar"
    finally:
        context.close()


def test_duo_portrait_has_room_between_actions(browser, bar):
    context, page = touch_page(browser, bar, "plain", (382, 580), cookie=bar.zach)
    try:
        brand = page.locator("tailplan-bar").locator("css=.brand").bounding_box()
        details = page.locator("tailplan-bar").get_by_text("Details", exact=True).bounding_box()
        share = page.locator("tailplan-bar").get_by_text("Share", exact=True).bounding_box()
        assert share["x"] - (details["x"] + details["width"]) == 6
        assert details["x"] - (brand["x"] + brand["width"]) >= 6
        assert share["x"] + share["width"] <= 382 - 12 + 0.5
    finally:
        context.close()


def test_popover_fits_a_short_landscape_viewport(browser, bar):
    folder = Path(os.getenv("TAILPLAN_BAR_SHOTS") or "")
    for size in ((382, 580), (594, 368)):
        context, page = touch_page(browser, bar, "plain", size, cookie=bar.viewer)
        try:
            click_bar(page, "Copy link")
            page.wait_for_timeout(200)
            box = page.evaluate("""() => document.querySelector('tailplan-bar').shadowRoot
                .getElementById('tp-bar-link').getBoundingClientRect().toJSON()""")
            assert box["top"] >= 44 and box["bottom"] <= size[1], (size, box)
            assert box["right"] <= size[0] and box["left"] >= 0, (size, box)
            if os.getenv("TAILPLAN_BAR_SHOTS"):
                folder.mkdir(parents=True, exist_ok=True)
                page.screenshot(path=str(folder / f"bar-popover-{size[0]}x{size[1]}.png"))
        finally:
            context.close()
    # Also force actual clamping in a very short viewport so max-height and scroll are proven.
    context, page = touch_page(browser, bar, "plain", (382, 130), cookie=bar.viewer)
    try:
        click_bar(page, "Copy link")
        page.wait_for_timeout(200)
        pop = page.evaluate("""() => {
            const el = document.querySelector('tailplan-bar').shadowRoot.getElementById('tp-bar-link');
            const rect = el.getBoundingClientRect();
            return {
                height: rect.height,
                bottom: rect.bottom,
                scrollHeight: el.scrollHeight,
                clientHeight: el.clientHeight,
                overflowY: getComputedStyle(el).overflowY,
            };
        }""")
        assert pop["scrollHeight"] > pop["clientHeight"], pop
        assert pop["height"] <= 130 - 64 + 0.5, pop
        assert pop["bottom"] <= 130 + 0.5, pop
        assert pop["overflowY"] == "auto", pop
    finally:
        context.close()
