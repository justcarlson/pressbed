// @vitest-environment happy-dom
/** The draft page, the share panel and connect: server markup and what a person does on them. */
import { assert, layer } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { HtmlLocator, HtmlPlay, ssr } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { ManagementApp } from "../../src/ui/app.ts";
import { Browser } from "../../src/ui/browser.ts";
import { middleTruncate } from "../../src/ui/detail.ts";
import type { AppProps } from "../../src/ui/model.ts";
import { connectProps, detailProps, shareProps } from "../../src/ui/session.ts";
import {
  type Calls,
  chrome,
  detailRaw,
  makeCalls,
  recordingBrowser,
  sharingRaw,
} from "./support.ts";

const render = (props: AppProps) =>
  ssr(ManagementApp, props).pipe(Effect.provide(Browser.layerServer), Effect.scoped);

const mount = (props: AppProps, calls: Calls, answer?: (path: string, body: unknown) => unknown) =>
  HtmlPlay.make(ManagementApp, props).pipe(
    Effect.provide(recordingBrowser(calls, undefined, answer)),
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

  it.effect("Copy link shows Copied for 1.5 seconds", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(detail(), calls);
      const copy = Locator.attr("data-copy", "summary");
      yield* play.click(copy);
      yield* play.expect(Locator.text("Copied ✓")).toExist();
      yield* TestClock.adjust("1600 millis");
      yield* TestHost.settle;
      yield* play.expect(Locator.text("Copied ✓")).toBeAbsent();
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

  it.effect("Audit opens a drawer with the version's fields", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(detail(), calls);
      yield* play.click(HtmlLocator.role("button", { name: "Audit v2" }));
      yield* play.expect(Locator.text("Audit · v2")).toExist();
      yield* play.expect(Locator.text("10.9.8.7")).toExist();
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
      assert.include(html, 'href="/dashboard"');
      assert.deepStrictEqual(result.misses, []);
    }),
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
