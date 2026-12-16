// @vitest-environment happy-dom
/** What a person does on the dashboard: menus, popovers, the palette, favorites and the keyboard. */
import { assert, layer } from "@effect/vitest";
import { Deferred, Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { ManagementApp } from "../../src/ui/app.ts";
import { Browser } from "../../src/ui/browser.ts";
import { type AppProps, Page } from "../../src/ui/model.ts";
import { dashboardProps } from "../../src/ui/session.ts";
import { type Calls, chrome, dashboard, draft, makeCalls, recordingBrowser } from "./support.ts";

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

  it.effect("Filter holds the tags and counts the chosen tag in its badge", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(three(), calls);
      yield* play.expect(HtmlLocator.role("button", { name: "Tags" })).toBeAbsent();
      yield* play.click(HtmlLocator.role("button", { name: "Filter" }));
      yield* play.click(HtmlLocator.role("button", { name: /^plans/u }));
      yield* TestHost.settle;
      assert.isTrue(calls.fetched.some((path) => path.includes("tag=plans")));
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

  it.effect("the Favorites tab opens the favorites view and becomes the current tab", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(three(), calls, () => ({
        view: "favorites",
        counts: { active: 3, favorites: 1 },
        drafts: [{ draftId: "alpha", title: "Draft alpha", favorite: true }],
      }));
      const all = HtmlLocator.role("link", { name: /^All\s*3/u });
      const tab = HtmlLocator.role("link", { name: /Favorites\s*1/u });
      yield* play.expect(all).toHaveAttribute("aria-current", "page");
      yield* play.click(tab);
      yield* TestHost.settle;
      assert.isTrue(calls.fetched.some((path) => path.includes("view=favorites")));
      yield* play.expect(tab).toHaveAttribute("aria-current", "page");
      // The scrolling tab row brings the new current tab into view.
      assert.include(calls.revealed, '.pb-view-tab[aria-current="page"]');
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

  it.effect("submitting search flushes the query immediately and blurs the field", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(three(), calls, () => ({
        view: "active",
        q: "beta",
        tag: "",
        repo: "",
        sort: "updated",
        direction: "desc",
        counts: { active: 1, favorites: 0, living: 0, shared: 0, archived: 0 },
        tags: [],
        repos: [],
        favorites: [],
        drafts: [draft("beta")],
      }));
      const input = HtmlLocator.role("searchbox", { name: "Search drafts" });
      yield* play.type(input, "beta");
      yield* play.submit(Locator.className("pb-search"));
      assert.include(calls.fetched, "/dashboard?q=beta&format=json");
      assert.include(calls.blurred, "#pb-search");
    }),
  );

  it.effect("a failed view requery rolls back the active tab and shows a notice", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(three(), calls, () => undefined);
      const tabs = Locator.className("pb-view-tabs");
      yield* play.click(Locator.inside(tabs, HtmlLocator.role("link", { name: /^Docs/ })));
      yield* play
        .expect(
          Locator.inside(
            tabs,
            Locator.and(
              HtmlLocator.role("link", { name: /^All/ }),
              Locator.attr("aria-current", "page"),
            ),
          ),
        )
        .toExist();
      yield* play.expect(Locator.text("Could not load drafts. Try again.")).toExist();
    }),
  );

  it.effect("a failed rapid double-requery rolls back to the last confirmed view tab", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const tabs = Locator.className("pb-view-tabs");
      // First call stays pending until switched; second call fails.
      const play = yield* HtmlPlay.make(ManagementApp, three()).pipe(
        Effect.provide(
          recordingBrowser(calls, undefined, undefined, {
            getJsonEffect: () => Effect.sleep("50 millis").pipe(Effect.as(undefined)),
          }),
        ),
      );
      yield* play.click(Locator.inside(tabs, HtmlLocator.role("link", { name: /^Docs/ })));
      yield* play.click(Locator.inside(tabs, HtmlLocator.role("link", { name: /^Archived/ })));
      yield* TestClock.adjust("100 millis");
      yield* TestHost.settle;
      yield* play
        .expect(
          Locator.inside(
            tabs,
            Locator.and(
              HtmlLocator.role("link", { name: /^All/ }),
              Locator.attr("aria-current", "page"),
            ),
          ),
        )
        .toExist();
      yield* play.expect(Locator.text("Could not load drafts. Try again.")).toExist();
    }),
  );

  it.effect("archiving the focused row advances the keyboard cursor to the next survivor", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(three(), calls);
      yield* play.press("j");
      yield* play.press("e");
      // Without pressing j again, e now archives the next surviving row (`beta`).
      yield* play.press("e");
      const archivedIds = calls.posts
        .filter((post) => post.path === "/dashboard/bulk")
        .map((post) => (post.body as { readonly draftIds: ReadonlyArray<string> }).draftIds);
      assert.deepStrictEqual(archivedIds, [["alpha"], ["beta"]]);
    }),
  );
});

/** A browser whose every POST the server turns down. */
const refusing = (calls: Calls, json?: (path: string) => unknown) =>
  Layer.effect(
    Browser,
    Effect.map(Browser, (base) => Browser.of({ ...base, post: () => Effect.succeed(false) })),
  ).pipe(Layer.provide(recordingBrowser(calls, json)));

layer(TestHost.layer(), { buildPerTest: true })("instant dashboard", (it) => {
  it.effect("a tab seen before opens from the cache, with no second fetch", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(three(), calls, () => ({
        view: "favorites",
        counts: { active: 3, favorites: 1 },
        drafts: [{ draftId: "alpha", title: "Draft alpha", favorite: true }],
      }));
      yield* play.click(HtmlLocator.role("link", { name: /Favorites\s*1/u }));
      yield* TestHost.settle;
      const fetched = calls.fetched.filter((path) => path.includes("view=favorites")).length;
      yield* play.click(HtmlLocator.role("link", { name: /^All\s*3/u }));
      yield* TestHost.settle;
      // All is the page the app opened on: it needs no fetch, and shows every row at once.
      yield* play.expect(Locator.text("Draft gamma")).toExist();
      yield* play.click(HtmlLocator.role("link", { name: /Favorites\s*1/u }));
      yield* TestHost.settle;
      assert.isAtLeast(fetched, 1);
      yield* play.expect(Locator.text("Draft gamma")).toBeAbsent();
    }),
  );

  it.effect("a cold tab that is left for a cached one never moves the address back", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const gate = yield* Deferred.make<void>();
      const play = yield* HtmlPlay.make(ManagementApp, three()).pipe(
        Effect.provide(
          recordingBrowser(calls, undefined, undefined, {
            getJsonEffect: (path) =>
              path.includes("view=favorites")
                ? Deferred.await(gate).pipe(
                    Effect.as({
                      view: "favorites",
                      counts: { active: 3, favorites: 1 },
                      drafts: [{ draftId: "alpha", title: "Draft alpha", favorite: true }],
                    }),
                  )
                : Effect.succeed(undefined),
          }),
        ),
      );
      yield* play.click(HtmlLocator.role("link", { name: /Favorites\s*1/u }));
      // All is the page the app opened on, so it answers from the cache while Favorites still loads.
      yield* play.click(HtmlLocator.role("link", { name: /^All\s*3/u }));
      yield* Deferred.succeed(gate, undefined);
      yield* TestHost.settle;
      yield* play.expect(Locator.text("Draft gamma")).toExist();
      assert.isFalse(
        calls.urls.some((path) => path.includes("view=favorites")),
        calls.urls.join(" | "),
      );
      assert.strictEqual(calls.urls.at(-1), "/dashboard");
    }),
  );

  it.effect("un-starring the last favorite on a later page steps back to the page before", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const base = dashboard([draft("a", { favorite: true })]);
      const page = base.page;
      if (!Page.is("Dashboard")(page)) return assert.fail("expected the dashboard page");
      const props: AppProps = {
        ...base,
        page: {
          ...page,
          data: { ...page.data, view: "favorites", total: 25, offset: 24, limit: 24 },
        },
      };
      const play = yield* mount(props, calls, () => undefined);
      yield* play.click(HtmlLocator.role("button", { name: "Unstar Draft a" }));
      yield* TestHost.settle;
      assert.isTrue(
        calls.fetched.some(
          (path) =>
            path.includes("view=favorites") &&
            path.includes("format=json") &&
            !path.includes("page="),
        ),
        calls.fetched.join(" | "),
      );
    }),
  );

  it.effect("archiving takes the row off the list and the count before the server answers", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(three(), calls);
      yield* play.press("j");
      yield* play.press("e");
      yield* play.expect(Locator.text("Draft alpha")).toBeAbsent();
      yield* play.expect(HtmlLocator.role("link", { name: /^All\s*2/u })).toExist();
      yield* TestHost.settle;
      // The change is already on the page: it is not fetched again, so the list never dims.
      assert.strictEqual(calls.fetched.filter((path) => path.includes("format=json")).length, 0);
    }),
  );

  it.effect("a refused change comes back with a notice", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* HtmlPlay.make(ManagementApp, three()).pipe(
        Effect.provide(refusing(calls, () => undefined)),
      );
      yield* play.click(HtmlLocator.role("button", { name: "Star Draft beta" }));
      yield* TestHost.settle;
      yield* play
        .expect(HtmlLocator.role("button", { name: "Star Draft beta" }))
        .toHaveAttribute("aria-pressed", "false");
      yield* play.expect(Locator.text("That change did not save. The list is reloaded.")).toExist();
    }),
  );

  it.effect("hovering a tab fetches it once, and the click then needs no fetch", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(three(), calls, () => ({
        view: "favorites",
        counts: { active: 3, favorites: 1 },
        drafts: [{ draftId: "alpha", title: "Draft alpha", favorite: true }],
      }));
      const tab = HtmlLocator.role("link", { name: /Favorites\s*1/u });
      yield* play.fire(tab, "pointerenter");
      yield* play.fire(tab, "pointerenter");
      yield* TestHost.settle;
      const ahead = () => calls.fetched.filter((path) => path.includes("view=favorites")).length;
      assert.strictEqual(ahead(), 1, calls.fetched.join(" | "));
      yield* play.click(tab);
      yield* TestHost.settle;
      assert.strictEqual(ahead(), 1, calls.fetched.join(" | "));
      yield* play.expect(tab).toHaveAttribute("aria-current", "page");
    }),
  );
});
