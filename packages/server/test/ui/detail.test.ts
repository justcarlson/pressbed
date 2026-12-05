// @vitest-environment happy-dom
/** The draft page, the share panel and connect: server markup and what a person does on them. */
import { assert, describe, it, layer } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { BrowserHost } from "effect/ui/html";
import { HtmlLocator, HtmlPlay, ssr } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { ManagementApp } from "../../src/ui/app.ts";
import { Browser } from "../../src/ui/browser.ts";
import { middleTruncate } from "../../src/ui/detail.ts";
import { Msg } from "../../src/ui/messages.ts";
import { type AppProps, normalizeSharing } from "../../src/ui/model.ts";
import { connectProps, detailProps, shareProps } from "../../src/ui/session.ts";
import { draftLink } from "../../src/ui/share.ts";
import {
  type Calls,
  chrome,
  detailRaw,
  makeCalls,
  recordingBrowser,
  type RecordingBrowserOptions,
  sharingRaw,
} from "./support.ts";

const render = (props: AppProps) =>
  ssr(ManagementApp, props).pipe(Effect.provide(Browser.layerServer), Effect.scoped);

const mount = (
  props: AppProps,
  calls: Calls,
  answer?: (path: string, body: unknown) => unknown,
  options?: RecordingBrowserOptions,
) =>
  HtmlPlay.make(ManagementApp, props).pipe(
    Effect.provide(recordingBrowser(calls, undefined, answer, options)),
  );

const detail = (role = "owner", patch: Readonly<Record<string, unknown>> = {}) =>
  detailProps(chrome(), detailRaw(patch), sharingRaw(), role);

const COMMANDS = {
  npxBrowser: "npx pressbed connect https://pb.example",
  selfHostNpx: "npx pressbed serve",
  selfHostUvx: "uvx pressbed serve",
  selfHostAgent: "Install Pressbed on this machine.",
};

const shareButton = HtmlLocator.role("button", { name: "Share" }).pipe(
  Locator.inside(Locator.className("pb-detail-actions")),
);

const connect = (publishTo: ReadonlyArray<string>, readable: ReadonlyArray<string> = []) =>
  connectProps(chrome({ nav: "connect" }), { publishTo, readable, commands: COMMANDS });

layer(TestHost.layer(), { buildPerTest: true })("draft page", (it) => {
  it("middle-truncates a long hash and keeps a short value whole", () => {
    assert.strictEqual(
      middleTruncate("068c7119aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaf13e4f13"),
      "068c7119…f13e4f13",
    );
    assert.strictEqual(middleTruncate("abc123"), "abc123");
  });

  it.effect("renders the header, summary, versions, rail and danger zone", () =>
    Effect.gen(function* () {
      const result = yield* render(detail());
      const html = result.html;
      assert.include(html, "Launch plan");
      assert.include(html, "Open latest draft");
      assert.include(html, "v2 · Current");
      assert.include(html, "62.5\u00a0KB");
      assert.include(html, "64,000 bytes");
      assert.include(html, 'data-action="delete"');
      assert.include(html, 'data-variant="destructive-outline"');
      assert.notInclude(html, "pb-detail-bar");
      assert.include(html, 'aria-label="Properties"');
      // No commit or ref data: no empty columns and no empty code.
      assert.notInclude(html, ">Commit<");
      assert.notInclude(html, ">Ref<");
      assert.notInclude(html, "<code></code>");
      assert.notInclude(html, "<details");
      assert.deepStrictEqual(result.misses, []);
    }),
  );

  it.effect("shows a muted dash for one empty ref cell", () =>
    Effect.gen(function* () {
      const raw = detailRaw();
      const props = detailProps(
        chrome(),
        { ...raw, versions: [{ ...raw.versions[0], gitBranch: "main" }, raw.versions[1]] },
        sharingRaw(),
        "owner",
      );
      const html = (yield* render(props)).html;
      assert.include(html, ">Ref<");
      assert.include(html, 'aria-label="None"');
    }),
  );

  it.effect("a viewer sees no owner controls and no audit data", () =>
    Effect.gen(function* () {
      const html = (yield* render(detail("viewer"))).html;
      assert.include(html, "Open Draft");
      assert.notInclude(html, 'data-action="delete"');
      assert.notInclude(html, "Star draft");
      assert.notInclude(html, "Add tag");
      assert.notInclude(html, "10.9.8.7");
      assert.notInclude(html, "key-secret-id");
      assert.notInclude(html, "Audit v2");
    }),
  );

  it.effect("Share opens the panel and invites a free-text address as auto", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(detail(), calls, () => sharingRaw());
      yield* play.click(shareButton);
      yield* play.expect(HtmlLocator.role("dialog")).toExist();
      yield* play.expect(Locator.text("People with access")).toExist();
      yield* play.expect(Locator.text("Ana")).toExist();
      yield* play
        .expect(HtmlLocator.role("link", { name: "Open draft in new tab" }))
        .toHaveAttribute("target", "_blank");
      yield* play.type(
        HtmlLocator.role("combobox", { name: "Add people or groups" }),
        "cy@example.com",
      );
      yield* play.click(HtmlLocator.role("button", { name: "Invite" }));
      const post = calls.posts.at(-1);
      assert.strictEqual(post?.path, "/dashboard/drafts/alpha/sharing/grants");
      assert.deepInclude(post?.body as object, { type: "auto", value: "cy@example.com" });
      assert.strictEqual(post?.csrf, "csrf-token");
    }),
  );

  it.effect("Remove revokes a grant with the CSRF token", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(detail(), calls, () => sharingRaw({ grants: [] }));
      yield* play.click(shareButton);
      yield* play.click(HtmlLocator.role("button", { name: "Remove Ana" }));
      const post = calls.posts.at(-1);
      assert.strictEqual(post?.path, "/dashboard/drafts/alpha/sharing/revoke");
      assert.deepStrictEqual(post?.body, { type: "email", value: "ana@example.com" });
      yield* play.expect(Locator.text("No one is invited yet.")).toExist();
    }),
  );

  it("draftLink prefers shareUrl over non-empty publicUrl and falls back only when shareUrl is empty", () => {
    const both = normalizeSharing(
      sharingRaw({
        publicUrl: "https://tailplan.example/d/plan-1",
        shareUrl: "https://tailplan.example/d/plan-1/share",
      }),
    );
    assert.strictEqual(draftLink(both), "https://tailplan.example/d/plan-1/share");

    const fallback = normalizeSharing(
      sharingRaw({
        publicUrl: "https://tailplan.example/d/plan-1",
        shareUrl: "",
      }),
    );
    assert.strictEqual(draftLink(fallback), "https://tailplan.example/d/plan-1");
  });

  it.effect("Copy link copies shareUrl, confirms the audience, and resets after 1.5 seconds", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(detail(), calls);
      const copy = Locator.attr("data-copy", "summary");
      yield* play.click(copy);
      assert.deepStrictEqual(calls.copied, ["https://pb.example/d/alpha/share"]);
      yield* play.expect(Locator.text("Copied ✓")).toExist();
      yield* play.expect(Locator.text("Link copied · you and Ana can edit")).toExist();
      yield* TestClock.adjust("1600 millis");
      yield* TestHost.settle;
      yield* play.expect(Locator.text("Copied ✓")).toBeAbsent();
    }),
  );

  it.effect("Share dialog copies shareUrl and updates copyNote after a sharing change", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(detail(), calls, () =>
        sharingRaw({ grants: [], copyNote: "only you can open it" }),
      );
      yield* play.click(shareButton);
      yield* play
        .expect(HtmlLocator.role("link", { name: "Open draft in new tab" }))
        .toHaveAttribute("href", "https://pb.example/d/alpha/share");
      yield* play.click(Locator.attr("data-copy", "share-link"));
      assert.deepStrictEqual(calls.copied, ["https://pb.example/d/alpha/share"]);
      yield* play.expect(Locator.text("Link copied · you and Ana can edit")).toExist();

      yield* play.click(HtmlLocator.role("button", { name: "Remove Ana" }));
      yield* play.click(Locator.attr("data-copy", "share-link"));
      assert.deepStrictEqual(calls.copied, [
        "https://pb.example/d/alpha/share",
        "https://pb.example/d/alpha/share",
      ]);
      yield* play.expect(Locator.text("Link copied · only you can open it")).toExist();
    }),
  );

  it.effect(
    "mobile native Share appears only when supported, shares shareUrl, and ignores cancellation",
    () =>
      Effect.gen(function* () {
        // Desktop: navigator.share absent -> no Share… button.
        const desktopCalls = makeCalls();
        const desktop = yield* mount(detail(), desktopCalls, undefined, { canShare: false });
        yield* desktop.expect(Locator.attr("data-native-share", "summary")).toBeAbsent();

        // Mobile: navigator.share present -> Share… shares shareUrl and title.
        const mobileCalls = makeCalls();
        const mobile = yield* mount(detail(), mobileCalls, undefined, {
          canShare: true,
          shareOutcome: "ok",
        });
        yield* mobile.expect(Locator.attr("data-native-share", "summary")).toExist();
        yield* mobile.click(Locator.attr("data-native-share", "summary"));
        assert.deepStrictEqual(mobileCalls.shared, [
          { title: "Launch plan", url: "https://pb.example/d/alpha/share" },
        ]);
        yield* mobile.expect(Locator.text("Could not share the link")).toBeAbsent();

        // Share dialog on mobile also exposes Share… with shareUrl.
        yield* mobile.click(shareButton);
        yield* mobile.click(Locator.attr("data-native-share", "share-link"));
        assert.deepStrictEqual(mobileCalls.shared, [
          { title: "Launch plan", url: "https://pb.example/d/alpha/share" },
          { title: "Launch plan", url: "https://pb.example/d/alpha/share" },
        ]);

        // Cancelled share sheet (AbortError): no error toast or alert.
        const cancelCalls = makeCalls();
        const cancelled = yield* mount(detail(), cancelCalls, undefined, {
          canShare: true,
          shareOutcome: "cancelled",
        });
        yield* cancelled.click(Locator.attr("data-native-share", "summary"));
        assert.strictEqual(cancelCalls.shared.length, 1);
        yield* cancelled.expect(Locator.text("Could not share the link")).toBeAbsent();

        // Non-abort share error shows a clear toast.
        const failCalls = makeCalls();
        const failed = yield* mount(detail(), failCalls, undefined, {
          canShare: true,
          shareOutcome: "failed",
        });
        yield* failed.click(Locator.attr("data-native-share", "summary"));
        yield* failed.expect(Locator.text("Could not share the link")).toExist();
      }),
  );

  it.effect("Browser.live maps navigator.share AbortError to cancelled without throwing", () =>
    Effect.suspend(() => {
      const descriptor = Object.getOwnPropertyDescriptor(navigator, "share");
      const seen: Array<ShareData> = [];
      Object.defineProperty(navigator, "share", {
        configurable: true,
        value: (data: ShareData) => {
          seen.push(data);
          // oxlint-disable-next-line executor/no-promise-reject -- browser adapter test: navigator.share rejects with DOMException AbortError
          return Promise.reject(new DOMException("Share canceled", "AbortError"));
        },
      });
      return Effect.gen(function* () {
        const browser = yield* Browser;
        const supported = yield* browser.canShare;
        const outcome = yield* browser.share({
          title: "Launch plan",
          url: "https://pb.example/d/alpha/share",
        });
        assert.deepStrictEqual({ supported, outcome }, { supported: true, outcome: "cancelled" });
        assert.deepStrictEqual(seen, [
          { title: "Launch plan", url: "https://pb.example/d/alpha/share" },
        ]);
      }).pipe(
        Effect.provide(Browser.live("")),
        Effect.ensuring(
          Effect.sync(() => {
            if (descriptor === undefined) Reflect.deleteProperty(navigator, "share");
            else Object.defineProperty(navigator, "share", descriptor);
          }),
        ),
      );
    }),
  );

  it.effect("Delete needs the typed word, then posts and goes to the dashboard", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(detail(), calls);
      yield* play.click(Locator.attr("data-action", "delete"));
      yield* play.expect(HtmlLocator.role("alertdialog")).toExist();
      yield* play.expect(Locator.text("https://pb.example/d/alpha")).toExist();
      const confirm = HtmlLocator.role("button", { name: "Delete draft" }).pipe(
        Locator.inside(HtmlLocator.role("alertdialog")),
      );
      yield* play.expect(confirm).toHaveAttribute("disabled", "");
      yield* play.type(HtmlLocator.role("textbox", { name: "Type delete to confirm" }), "delete");
      yield* play.click(confirm);
      assert.deepStrictEqual(
        calls.posts.map((post) => post.path),
        ["/dashboard/drafts/alpha/delete"],
      );
      assert.deepStrictEqual(calls.navigations, ["/dashboard"]);
    }),
  );

  describe("overlays stack without trapping each other", () => {
    const palette = HtmlLocator.role("dialog", { name: "Command palette" });
    const shareDialog = HtmlLocator.role("dialog", { name: /^Share/u });

    it.effect("Escape in the invite list closes only the list, and Share stays open", () =>
      Effect.gen(function* () {
        const calls = makeCalls();
        const play = yield* mount(detail(), calls, () => sharingRaw());
        yield* play.click(shareButton);
        yield* play.click(HtmlLocator.role("combobox", { name: "Add people or groups" }));
        yield* play.expect(HtmlLocator.role("listbox")).toExist();
        yield* play.press("Escape");
        yield* play.expect(HtmlLocator.role("listbox")).toBeAbsent();
        yield* play.expect(shareDialog).toExist();
      }),
    );

    it.effect("Escape in an open Access select closes only the select, and Share stays open", () =>
      Effect.gen(function* () {
        const calls = makeCalls();
        const play = yield* mount(detail(), calls, () => sharingRaw());
        yield* play.click(shareButton);
        yield* play.click(HtmlLocator.role("combobox", { name: /Who can open this draft/u }));
        yield* play.expect(HtmlLocator.role("listbox")).toExist();
        yield* play.press("Escape");
        yield* play.expect(HtmlLocator.role("listbox")).toBeAbsent();
        yield* play.expect(shareDialog).toExist();
      }),
    );

    it.effect("Cmd+K over Share swaps in the palette, and a second Cmd+K closes it", () =>
      Effect.gen(function* () {
        const calls = makeCalls();
        const play = yield* mount(detail(), calls, () => sharingRaw());
        yield* play.click(shareButton);
        yield* play.expect(shareDialog).toExist();
        yield* play.press("k", { ctrl: true });
        yield* play.expect(palette).toExist();
        yield* play.expect(shareDialog).toBeAbsent();
        yield* play.press("k", { ctrl: true });
        yield* play.expect(palette).toBeAbsent();
      }),
    );

    it.effect("Cmd+K does nothing while the Delete confirm is open", () =>
      Effect.gen(function* () {
        const calls = makeCalls();
        const play = yield* mount(detail(), calls);
        yield* play.click(Locator.attr("data-action", "delete"));
        yield* play.expect(HtmlLocator.role("alertdialog")).toExist();
        yield* play.press("k", { ctrl: true });
        // No Cmd+K binding is active, so the press makes no message.
        yield* play.expectIgnored();
        yield* play.expect(palette).toBeAbsent();
        yield* play.expect(HtmlLocator.role("alertdialog")).toExist();
        yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
        yield* play.expect(HtmlLocator.role("alertdialog")).toBeAbsent();
      }),
    );

    it.effect("the palette has a Close button for a phone, and it closes the palette", () =>
      Effect.gen(function* () {
        const calls = makeCalls();
        const play = yield* mount(detail(), calls);
        yield* play.press("k", { ctrl: true });
        yield* play.expect(palette).toExist();
        yield* play.click(HtmlLocator.role("button", { name: "Close command palette" }));
        yield* play.expect(palette).toBeAbsent();
      }),
    );
  });

  it.effect("Audit opens a drawer with the version's fields", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(detail(), calls);
      yield* play.click(HtmlLocator.role("button", { name: "Audit v2" }));
      yield* play.expect(Locator.text("Audit · v2")).toExist();
      yield* play.expect(Locator.text("10.9.8.7")).toExist();
      // The phone sheet has a grab bar and a Close button, and Close dismisses it.
      yield* play
        .expect(Locator.className("pb-drawer-handle"))
        .toHaveAttribute("aria-hidden", "true");
      yield* play.click(
        HtmlLocator.role("button", { name: "Close" }).pipe(
          Locator.inside(Locator.className("pb-drawer")),
        ),
      );
      yield* TestHost.settle;
      yield* play.expect(Locator.text("10.9.8.7")).toBeAbsent();
    }),
  );

  it.effect("adds a tag through the row action", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(detail(), calls);
      yield* play.type(HtmlLocator.role("textbox", { name: "Add tag" }), "ops");
      yield* play.click(HtmlLocator.role("button", { name: "Add" }));
      const post = calls.posts.at(-1);
      assert.strictEqual(post?.path, "/dashboard/drafts/alpha/tags");
      assert.deepStrictEqual(post?.body, { add_tag: "ops" });
      yield* play.expect(HtmlLocator.role("button", { name: "Remove tag ops" })).toExist();
    }),
  );
});

layer(TestHost.layer(), { buildPerTest: true })("share page", (it) => {
  it.effect("shows the panel inline in the server markup", () =>
    Effect.gen(function* () {
      const props = shareProps(
        chrome(),
        { title: "Launch plan", role: "owner", returnPath: "/dashboard" },
        sharingRaw(),
      );
      const result = yield* render(props);
      const html = result.html;
      assert.include(html, "People with access");
      assert.include(html, "General access");
      assert.include(html, "pb-share-card");
      assert.include(html, 'aria-label="Open draft in new tab"');
      assert.include(html, 'href="https://pb.example/d/alpha/share"');
      assert.include(html, 'href="/dashboard"');
      assert.deepStrictEqual(result.misses, []);
    }),
  );

  it.effect(
    "copies shareUrl with copyNote and supports mobile Share on the standalone share page",
    () =>
      Effect.gen(function* () {
        const calls = makeCalls();
        const props = shareProps(
          chrome(),
          { title: "Launch plan", role: "owner", returnPath: "/dashboard" },
          sharingRaw({
            visibility: "link",
            copyNote: "anyone with the link can open it",
          }),
        );
        const play = yield* mount(props, calls, undefined, { canShare: true });
        yield* play.click(Locator.attr("data-copy", "share-link"));
        assert.deepStrictEqual(calls.copied, ["https://pb.example/d/alpha/share"]);
        yield* play
          .expect(Locator.text("Link copied · anyone with the link can open it"))
          .toExist();

        yield* play.click(Locator.attr("data-native-share", "share-link"));
        assert.deepStrictEqual(calls.shared, [
          { title: "Launch plan", url: "https://pb.example/d/alpha/share" },
        ]);
      }),
  );
});

/**
 * Mounts the app into a real happy-dom tree with `BrowserHost`, so `onMount` listeners such as
 * `TrackDialog` run. `HtmlPlay` on `TestHost` skips them and would pass on the broken page.
 */
const mountReal = (props: AppProps, calls: Calls) =>
  Effect.gen(function* () {
    const container = document.createElement("div");
    document.body.append(container);
    yield* Effect.addFinalizer(() => Effect.sync(() => container.remove()));
    yield* BrowserHost.mountEffect(ManagementApp, props, container);
    yield* settleDom;
    return container;
  }).pipe(Effect.provide(recordingBrowser(calls)));

const settleDom = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 30)));

const fire = (target: Element, event: Event) =>
  Effect.gen(function* () {
    target.dispatchEvent(event);
    yield* settleDom;
  });

// A real primary-button mouse press. `Dialog` ignores a pointerdown that is not `isPrimary`.
const pointer = (type: string) =>
  new PointerEvent(type, {
    bubbles: true,
    cancelable: true,
    composed: true,
    isPrimary: true,
    button: 0,
    pointerType: "mouse",
  });
const mouse = (type: string) =>
  new MouseEvent(type, { bubbles: true, cancelable: true, composed: true, button: 0, detail: 1 });

// No `TestHost.layer()` here: it injects a paused `Scheduler`, so `BrowserHost` would skip
// `HtmlScheduler.makeDefault()` and the `onMount` streams (`TrackDialog`) would never flush.
describe("standalone share page (real DOM mount)", () => {
  const shareFor = () =>
    shareProps(
      chrome(),
      { title: "Launch plan", role: "owner", returnPath: "/d/alpha" },
      sharingRaw(),
    );

  it.live("stays put on outside clicks, nav clicks and Escape, and links its breadcrumb", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const calls = makeCalls();
        const container = yield* mountReal(shareFor(), calls);
        const card = container.querySelector(".pb-share-card");
        assert.isNotNull(card);

        // A Share card on its own page is not a dialog.
        assert.strictEqual(card?.tagName, "SECTION");
        assert.strictEqual(container.querySelectorAll("[data-dialog-portal]").length, 0);
        assert.strictEqual(container.querySelectorAll("[role='dialog']").length, 0);
        assert.strictEqual("ClosedSharePage" in Msg, false);

        // Click on whitespace outside the card.
        const outside = container.querySelector(".pb-share-page") ?? container;
        yield* fire(outside, pointer("pointerdown"));
        yield* fire(outside, pointer("pointerup"));
        yield* fire(outside, mouse("click"));
        yield* fire(document.body, pointer("pointerdown"));
        yield* fire(document.body, mouse("click"));

        // Top-bar navigation: focus moves out of the card, then a real click goes through.
        const nav = (label: string) =>
          Array.from(container.querySelectorAll("a")).find(
            (link) => link.textContent?.trim() === label,
          );
        for (const [label, href] of [
          ["Connect", "/connect"],
          ["API keys", "/cli/auth"],
        ] as const) {
          const link = nav(label);
          assert.isDefined(link);
          assert.strictEqual(link?.getAttribute("href"), href);
          if (link === undefined) continue;
          yield* fire(link, new FocusEvent("focusin", { bubbles: true, composed: true }));
          yield* fire(link, pointer("pointerdown"));
          const click = mouse("click");
          yield* fire(link, click);
          // The page did not swallow the click: the browser is free to follow the link.
          assert.strictEqual(click.defaultPrevented, false);
        }

        // Escape does nothing on a page that is not a dialog.
        yield* fire(document.body, new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        yield* fire(
          card ?? container,
          new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
        );

        assert.deepStrictEqual(calls.navigations, []);
        assert.isNotNull(container.querySelector(".pb-share-card"));
        assert.strictEqual(container.querySelectorAll("[data-dialog-portal]").length, 0);
        assert.strictEqual(container.querySelectorAll("[role='dialog']").length, 0);

        // The middle crumb links to the draft; Done and Close link back to the return path.
        const crumb = Array.from(container.querySelectorAll("a")).find(
          (link) => link.textContent?.trim() === "Launch plan",
        );
        assert.strictEqual(crumb?.getAttribute("href"), "/dashboard/drafts/alpha");
        const back = Array.from(container.querySelectorAll(".pb-share-card a")).filter(
          (link) => link.getAttribute("href") === "/d/alpha",
        );
        assert.isAtLeast(back.length, 2);
      }),
    ),
  );
});

layer(TestHost.layer(), { buildPerTest: true })("connect page", (it) => {
  it.effect("a publisher gets the stepper, the code form and one code block for deploy", () =>
    Effect.gen(function* () {
      const result = yield* render(connect(["main", "ops"]));
      const html = result.html;
      assert.include(html, "Generate one-time command");
      assert.notInclude(html, "1. Generate");
      assert.include(html, "Approve in Pressbed");
      assert.include(html, "Generate 10-min connect command");
      assert.include(html, 'action="/connect/code"');
      assert.include(html, 'name="csrf"');
      assert.include(html, "npx pressbed serve");
      assert.notInclude(html, "uvx pressbed serve");
      assert.include(html, "Manage API keys");
      assert.include(html, 'href="/cli/auth"');
      assert.include(html, "Default");
      assert.deepStrictEqual(result.misses, []);
    }),
  );

  it.effect("a reader is told how to get publish access", () =>
    Effect.gen(function* () {
      const html = (yield* render(connect([], ["main"]))).html;
      assert.include(html, "Read-only access in main.");
      assert.include(html, "Ask your Pressbed admin for editor access to publish here.");
      assert.notInclude(html, 'action="/connect/code"');
      const none = (yield* render(connect([]))).html;
      assert.include(none, "You cannot publish here yet.");
    }),
  );

  it.effect("the deploy tabs switch the one code block", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(connect(["main"]), calls);
      yield* play.click(HtmlLocator.role("tab", { name: "uvx" }));
      yield* play.expect(Locator.text("uvx pressbed serve")).toExist();
      yield* play.expect(Locator.text("npx pressbed serve")).toBeAbsent();
    }),
  );
});
