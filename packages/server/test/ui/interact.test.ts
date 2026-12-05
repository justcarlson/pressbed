// @vitest-environment happy-dom
/** What a person does on the dashboard: menus, popovers, the palette, favorites and the keyboard. */
import { assert, describe, it, layer } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { ManagementApp } from "../../src/ui/app.ts";
import type { AppProps } from "../../src/ui/model.ts";
import { dashboardProps } from "../../src/ui/session.ts";
import { plainClick } from "../../src/ui/views.ts";
import { type Calls, chrome, dashboard, draft, makeCalls, recordingBrowser } from "./support.ts";

const mount = (props: AppProps, calls: Calls, json?: (path: string) => unknown) =>
  HtmlPlay.make(ManagementApp, props).pipe(Effect.provide(recordingBrowser(calls, json)));

const three = () =>
  dashboard([
    draft("alpha", { favorite: true, tags: ["plans"] }),
    draft("beta", { tags: ["ops"] }),
    draft("gamma"),
  ]);

describe("plainClick", () => {
  const plain = { button: 0, meta: false, ctrl: false, shift: false, alt: false };
  const answer = plainClick("go");

  it("answers a plain primary click", () => {
    assert.strictEqual(answer(plain), "go");
  });

  // Each of these keeps the browser's own behavior, so the link opens in a new tab or window.
  for (const [name, click] of [
    ["Ctrl+click", { ...plain, ctrl: true }],
    ["Cmd+click", { ...plain, meta: true }],
    ["Shift+click", { ...plain, shift: true }],
    ["Alt+click", { ...plain, alt: true }],
    ["middle click", { ...plain, button: 1 }],
  ] as const) {
    it(`leaves ${name} to the browser`, () => {
      assert.isUndefined(answer(click));
    });
  }
});

layer(TestHost.layer(), { buildPerTest: true })("management interactions", (it) => {
  it.effect("the account menu holds the theme switcher, API keys and a POST sign-out", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(three(), calls);
      yield* play.expect(Locator.text("Sign out")).toBeAbsent();
      yield* play.click(HtmlLocator.role("button", { name: "Account menu" }));
      yield* play.expect(HtmlLocator.role("button", { name: "Dark" })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Light" })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "System" })).toExist();
      yield* play.expect(HtmlLocator.role("link", { name: /API keys/iu })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Sign out" })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Dark" }));
      assert.deepStrictEqual(calls.themes, ["dark"]);
      assert.deepStrictEqual(
        calls.posts.map((post) => post.path),
        ["/dashboard/theme"],
      );
      assert.strictEqual(calls.posts[0]?.csrf, "csrf-token");
    }),
  );

  it.effect("opening Display closes the open Filter popover, so two never stack", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(three(), calls);
      const filterPanel = Locator.className("pb-filter-panel");
      const displayPanel = Locator.className("pb-display-panel");
      yield* play.click(HtmlLocator.role("button", { name: "Filter" }));
      yield* play.expect(filterPanel).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Display" }));
      yield* play.expect(displayPanel).toExist();
      yield* play.expect(filterPanel).toBeAbsent();
    }),
  );

  it.effect("Filter and Display open as popovers and do not claim Apply", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(three(), calls);
      yield* play.expect(HtmlLocator.role("button", { name: "Apply" })).toBeAbsent();
      yield* play.click(HtmlLocator.role("button", { name: "Filter" }));
      yield* play.expect(Locator.text("plans")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Display" }));
      yield* play.expect(Locator.text("Updated")).toExist();
      yield* play.expect(Locator.text("Title")).toExist();
    }),
  );

  it.effect("Cmd/Ctrl+K opens the command palette with grouped results", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(three(), calls);
      yield* play.expect(HtmlLocator.role("dialog")).toBeAbsent();
      yield* play.press("k", { ctrl: true });
      yield* play.expect(HtmlLocator.role("dialog")).toExist();
      yield* play.expect(Locator.text("Navigation")).toExist();
      yield* play.expect(Locator.text("Actions")).toExist();
      yield* play.expect(Locator.text("Toggle theme")).toExist();
      yield* play.expect(Locator.text("Draft beta")).toExist();
    }),
  );

  it.effect("the palette filters drafts by a fuzzy query", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(three(), calls);
      yield* play.press("k", { ctrl: true });
      yield* play.type(HtmlLocator.role("combobox"), "gam");
      yield* play.expect(HtmlLocator.role("option", { name: /Draft gamma/u })).toExist();
      yield* play.expect(HtmlLocator.role("option", { name: /Draft beta/u })).toBeAbsent();
    }),
  );

  it.effect("the star toggle posts the favorite route with the CSRF token", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(three(), calls);
      yield* play.click(HtmlLocator.role("button", { name: "Star Draft beta" }));
      assert.deepStrictEqual(
        calls.posts.map((post) => post.path),
        ["/dashboard/drafts/beta/favorite"],
      );
      assert.strictEqual(calls.posts[0]?.csrf, "csrf-token");
    }),
  );

  it.effect("the favorites section collapses", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(three(), calls);
      const toggle = HtmlLocator.role("button", { name: /Favorites 1/u });
      yield* play.expect(toggle).toHaveAttribute("aria-expanded", "true");
      yield* play.click(toggle);
      yield* play.expect(toggle).toHaveAttribute("aria-expanded", "false");
    }),
  );

  it.effect("x selects a row and shows the bulk bar", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(three(), calls);
      yield* play.expect(HtmlLocator.role("region", { name: "Bulk actions" })).toBeAbsent();
      yield* play.press("j");
      yield* play.press("x");
      yield* play.expect(HtmlLocator.role("region", { name: "Bulk actions" })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Archive" })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "Clear selection" })).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Clear selection" }));
      yield* play.expect(HtmlLocator.role("region", { name: "Bulk actions" })).toBeAbsent();
    }),
  );

  it.effect("e archives the focused row and offers Undo", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(three(), calls);
      yield* play.press("j");
      yield* play.press("e");
      assert.isTrue(calls.posts.some((post) => post.path === "/dashboard/bulk"));
      yield* play.expect(Locator.text("Undo")).toExist();
    }),
  );

  it.effect("the search box syncs the URL and reloads through ?format=json", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(three(), calls, () => ({
        view: "active",
        q: "beta",
        counts: { active: 1 },
        drafts: [{ draftId: "beta", title: "Draft beta" }],
      }));
      yield* play.type(HtmlLocator.role("searchbox", { name: "Search drafts" }), "beta");
      yield* TestClock.adjust("300 millis");
      yield* TestHost.settle;
      assert.isTrue(calls.fetched.some((path) => path.includes("format=json")));
      assert.isTrue(calls.urls.some((path) => path.includes("q=beta")));
    }),
  );
  it.effect("the header theme toggle flips the theme the page shows", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(three(), calls);
      // System mode shows dark in the fake browser, so the toggle picks light.
      yield* play.click(HtmlLocator.role("button", { name: "Toggle theme" }));
      assert.deepStrictEqual(calls.themes, ["light"]);
      yield* play.click(HtmlLocator.role("button", { name: "Toggle theme" }));
      assert.deepStrictEqual(calls.themes, ["light", "dark"]);
    }),
  );

  it.effect("picking a palette item runs it by value", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(three(), calls);
      yield* play.press("k", { ctrl: true });
      yield* play.type(HtmlLocator.role("combobox"), "gam");
      yield* play.click(HtmlLocator.role("option", { name: /Draft gamma/u }));
      assert.deepStrictEqual(calls.navigations, ["/dashboard/drafts/gamma"]);
    }),
  );

  it.effect("each Undo reverses its own archive and closes its toast", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(three(), calls);
      yield* play.press("j");
      yield* play.press("e");
      yield* play.press("j");
      yield* play.press("e");
      const bodies = () =>
        calls.posts.filter((post) => post.path === "/dashboard/bulk").map((post) => post.body);
      assert.strictEqual(bodies().length, 2);
      const undo = HtmlLocator.role("button", { name: "Undo" });
      // Toasts stack newest first. The older toast's Undo must reverse the older archive.
      const olderUndo = Locator.make("the older Undo", (root) => undo.all(root).slice(-1));
      yield* play.click(olderUndo);
      const [archived, , undone] = bodies() as Array<{ draftIds: Array<string>; action: string }>;
      assert.deepStrictEqual(undone, { draftIds: archived?.draftIds, action: "unarchive" });
      yield* TestHost.settle;
      // A closed toast stays for its exit transition, marked `data-ending-style`.
      const open = Locator.and(
        Locator.className("pb-toast"),
        Locator.not(Locator.attr("data-ending-style")),
      );
      yield* play.expect(Locator.inside(open, undo)).toHaveCount(1);
    }),
  );

  it.effect("Escape clears the selection and the cursor", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(three(), calls);
      yield* play.press("j");
      yield* play.press("x");
      yield* play.expect(HtmlLocator.role("region", { name: "Bulk actions" })).toExist();
      yield* play.press("Escape");
      yield* play.expect(HtmlLocator.role("region", { name: "Bulk actions" })).toBeAbsent();
    }),
  );

  it.effect("keys do nothing while a menu is open", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(three(), calls);
      yield* play.click(HtmlLocator.role("button", { name: "Account menu" }));
      yield* play.press("j");
      yield* play.expectIgnored();
      yield* play.press("e");
      yield* play.expectIgnored();
      assert.isFalse(calls.posts.some((post) => post.path === "/dashboard/bulk"));
    }),
  );

  it.effect("in the shared view Enter opens the share link and e does nothing", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const shared = draft("beta", {
        visibility: "shared",
        shareUrl: "https://example.test/s/beta",
      });
      const props = dashboardProps(chrome(), {
        view: "shared",
        counts: { shared: 1 },
        drafts: [shared],
      });
      const play = yield* mount(props, calls);
      yield* play.press("j");
      yield* play.press("e");
      yield* play.press("x");
      yield* play.press("s");
      yield* play.press("Enter");
      assert.deepStrictEqual(calls.posts, []);
      assert.deepStrictEqual(calls.navigations, ["https://example.test/s/beta"]);
    }),
  );
});
