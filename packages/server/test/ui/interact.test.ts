// @vitest-environment happy-dom
/** What a person does on the dashboard: menus, popovers, the palette, favorites and the keyboard. */
import { assert, layer } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { ManagementApp } from "../../src/ui/app.ts";
import type { AppProps } from "../../src/ui/model.ts";
import { type Calls, dashboard, draft, makeCalls, recordingBrowser } from "./support.ts";

const mount = (props: AppProps, calls: Calls, json?: (path: string) => unknown) =>
  HtmlPlay.make(ManagementApp, props).pipe(Effect.provide(recordingBrowser(calls, json)));

const three = () =>
  dashboard([
    draft("alpha", { favorite: true, tags: ["plans"] }),
    draft("beta", { tags: ["ops"] }),
    draft("gamma"),
  ]);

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
      const toggle = HtmlLocator.role("button", { name: /Favorites · 1/u });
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
});
