// @vitest-environment happy-dom
/** The Share panel's Internet tab: Story tests on `update`, Play tests on the view, SSR on the page. */
import { assert, it, layer } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlPlay, ssr } from "effect/ui/html/testing";
import { Locator, Story, TestHost } from "effect/ui/testing";
import {
  LoadPublicShares,
  ManagementApp,
  RevealElement,
  SetBeforeUnload,
} from "../../src/ui/app.ts";
import { Browser, type DetailedJson } from "../../src/ui/browser.ts";
import { Msg } from "../../src/ui/messages.ts";
import type { AppProps } from "../../src/ui/model.ts";
import { detailProps, shareProps } from "../../src/ui/session.ts";
import {
  type Calls,
  chrome,
  detailRaw,
  makeCalls,
  recordingBrowser,
  type RecordingBrowserOptions,
  sharingRaw,
} from "./support.ts";

const KEY_URL = "https://s.example.com/s/abc123#k=SECRETKEYMATERIAL";

const row = (patch: Readonly<Record<string, unknown>> = {}) => ({
  shareId: "sh-e2ee",
  mode: "e2ee",
  hostKey: "s",
  host: "s.example.com",
  path: "s/abc123",
  url: "https://s.example.com/s/abc123",
  slug: "",
  status: "active",
  draftVersion: 2,
  publishedAt: "2026-12-05T10:00:00Z",
  expiresAt: "2026-12-19T10:00:00Z",
  hasPassphrase: false,
  ...patch,
});

const publicRow = (patch: Readonly<Record<string, unknown>> = {}) =>
  row({
    shareId: "sh-public",
    mode: "public",
    hostKey: "share",
    host: "share.example.com",
    path: "p/launch-plan",
    url: "https://share.example.com/p/launch-plan",
    slug: "launch-plan",
    draftVersion: 1,
    expiresAt: "",
    ...patch,
  });

const block = (
  shares: ReadonlyArray<unknown> = [],
  patch: Readonly<Record<string, unknown>> = {},
) => ({
  enabled: true,
  latestVersion: 2,
  disabled: false,
  hosts: { s: "s.example.com", share: "share.example.com" },
  shares,
  ...patch,
});

const detailWith = (
  shares: ReadonlyArray<unknown> = [],
  options: { readonly role?: string; readonly disabled?: boolean } = {},
) =>
  detailProps(
    chrome(),
    detailRaw(options.disabled ? { disabled: true } : {}),
    sharingRaw({ publicSharing: block(shares, options.disabled ? { disabled: true } : {}) }),
    options.role ?? "owner",
  );

const render = (props: AppProps) =>
  ssr(ManagementApp, props).pipe(Effect.provide(Browser.layerServer), Effect.scoped);

const mount = (props: AppProps, calls: Calls, options?: RecordingBrowserOptions) =>
  HtmlPlay.make(ManagementApp, props).pipe(
    Effect.provide(recordingBrowser(calls, undefined, undefined, options)),
  );

const reply = (status: number, data: unknown): DetailedJson => ({
  ok: status >= 200 && status < 300,
  status,
  data,
});

const shareButton = HtmlLocator.role("button", { name: "Share" }).pipe(
  Locator.inside(Locator.className("pb-detail-actions")),
);
const internetTab = (count: number) => HtmlLocator.role("tab", { name: `Internet · ${count}` });

/** A fake server: create answers a job, the job succeeds and the list then holds the new row. */
const fakeServer = (created: Record<string, unknown>, oneTimeUrl = "") => {
  let shares: ReadonlyArray<unknown> = [];
  return (method: "GET" | "POST", path: string): DetailedJson => {
    if (method === "POST" && path === "/dashboard/drafts/alpha/public-shares") {
      return reply(202, { ok: true, jobId: "job-1" });
    }
    if (method === "GET" && path === "/dashboard/drafts/alpha/public-shares/jobs/job-1") {
      shares = [created];
      return reply(200, { status: "succeeded", share: created, oneTimeUrl });
    }
    if (method === "GET" && path === "/dashboard/drafts/alpha/public-shares") {
      return reply(200, block(shares));
    }
    if (method === "POST" && path.endsWith("/revoke")) {
      return reply(202, { ok: true, jobId: "job-2" });
    }
    if (method === "GET" && path.endsWith("/jobs/job-2")) {
      shares = [];
      return reply(200, { status: "succeeded", share: { ...created, status: "revoked" } });
    }
    return reply(404, { ok: false, error: "Not found." });
  };
};

layer(TestHost.layer(), { buildPerTest: true })("share panel: internet links", (it) => {
  it.effect("SSR shows Tailnet and Internet · N tabs and honors ?tab=internet", () =>
    Effect.gen(function* () {
      const tailnet = (yield* render(detailWith([row()]))).html;
      assert.notInclude(tailnet, "Internet · 1", "the dialog is closed on the draft page");

      const page = (tab?: string) =>
        shareProps(
          chrome(),
          {
            title: "Launch plan",
            role: "owner",
            returnPath: "/dashboard",
            ...(tab ? { tab } : {}),
          },
          sharingRaw({ publicSharing: block([row(), publicRow()]) }),
        );
      const plain = yield* render(page());
      assert.include(plain.html, "Internet · 2");
      assert.include(plain.html, "People with access");
      assert.include(plain.html, "pb-share-card-tabs");
      assert.deepStrictEqual(plain.misses, []);

      const internet = (yield* render(page("internet"))).html;
      assert.include(internet, "Internet links");
      assert.include(internet, "s.example.com/s/abc123");
      assert.include(internet, "share.example.com/p/launch-plan");
      assert.include(internet, "Key not stored — revoke and create a new link if lost");
      assert.include(internet, "Outdated");
      assert.include(internet, "Never expires");
      assert.include(internet, "Expires Dec 19");
      assert.notInclude(internet, "People with access");
      assert.notInclude(internet, "SECRETKEYMATERIAL");
    }),
  );

  it.effect("a caller without internet sharing sees no tabs", () =>
    Effect.gen(function* () {
      const html = (yield* render(
        shareProps(
          chrome(),
          { title: "Launch plan", role: "owner", returnPath: "/dashboard", tab: "internet" },
          sharingRaw(),
        ),
      )).html;
      assert.notInclude(html, "Internet ·");
      assert.include(html, "People with access");
    }),
  );

  it.effect("a viewer sees the tailnet panel read-only", () =>
    Effect.gen(function* () {
      const html = (yield* render(
        shareProps(
          chrome(),
          { title: "Launch plan", role: "viewer", returnPath: "/dashboard" },
          sharingRaw(),
        ),
      )).html;
      assert.notInclude(html, ">Invite<");
      assert.notInclude(html, "Remove Ana");
    }),
  );

  it.effect("the empty state and both create buttons", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(detailWith(), calls);
      yield* play.click(shareButton);
      yield* play.click(internetTab(0));
      yield* play
        .expect(
          Locator.text("No internet links yet. Create an encrypted link or a public page below."),
        )
        .toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "New encrypted link" })).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: "New public page" })).toExist();
    }),
  );

  it.effect("a disabled draft keeps its links but may not create new ones", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(detailWith([publicRow()], { disabled: true }), calls);
      yield* play
        .expect(
          Locator.text(
            "This draft is disabled on the tailnet. 1 external internet link remains live until revoked in Share.",
          ),
        )
        .toExist();
      yield* play.click(shareButton);
      yield* play.click(internetTab(1));
      yield* play.expect(Locator.text("Enable this draft to create new internet links.")).toExist();
      yield* play
        .expect(HtmlLocator.role("button", { name: "New encrypted link" }))
        .toHaveAttribute("disabled", "");
    }),
  );

  it.effect("the disabled notice uses the plural for two links", () =>
    Effect.gen(function* () {
      const html = (yield* render(detailWith([row(), publicRow()], { disabled: true }))).html;
      assert.include(
        html,
        "This draft is disabled on the tailnet. 2 external internet links remain live until revoked in Share.",
      );
    }),
  );

  it.effect("e2ee: create, poll, a one-time banner, copy persists and beforeunload clears", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const created = row({ shareId: "sh-new", hasPassphrase: true });
      const play = yield* mount(detailWith(), calls, {
        detailed: fakeServer(created, KEY_URL),
      });
      yield* play.click(shareButton);
      yield* play.click(internetTab(0));
      yield* play.click(HtmlLocator.role("button", { name: "New encrypted link" }));
      yield* play.expect(Locator.text("Publishes v2 as it is now")).toExist();
      yield* play
        .expect(HtmlLocator.role("button", { name: "14 days" }))
        .toHaveAttribute("aria-pressed", "true");
      yield* play.click(HtmlLocator.role("button", { name: "30 days" }));
      yield* play
        .expect(Locator.attr("id", "pb-public-passphrase"))
        .toHaveAttribute("autocomplete", "new-password");
      yield* play.type(Locator.attr("id", "pb-public-passphrase"), "correct horse");
      yield* play.click(HtmlLocator.role("button", { name: "Create encrypted link" }));

      const post = calls.posts.find(
        (item) => item.path === "/dashboard/drafts/alpha/public-shares",
      );
      assert.deepInclude(post?.body as object, {
        mode: "e2ee",
        host: "s",
        ttl: "30d",
        passphrase: "correct horse",
      });
      assert.strictEqual(post?.csrf, "csrf-token");

      yield* play.expect(Locator.text("Encrypted link ready")).toExist();
      yield* play
        .expect(Locator.text("Shown once — this encryption key is not stored. Copy it now."))
        .toExist();
      yield* play.expect(Locator.text("Send the passphrase separately.")).toExist();
      yield* play
        .expect(HtmlLocator.role("textbox", { name: "Encrypted link with its key" }))
        .toExist();
      yield* play.expect(Locator.text(KEY_URL)).toExist();
      yield* play.expect(internetTab(1)).toExist();
      assert.deepStrictEqual(calls.unload, [true]);
      assert.deepStrictEqual(
        calls.revealed,
        [".pb-public-composer", ".pb-public-banner"],
        "the composer, then the new banner, scroll into view",
      );

      yield* play.click(
        Locator.attr("data-copy", "public-banner").pipe(
          Locator.inside(Locator.className("pb-public-banner")),
        ),
      );
      assert.deepStrictEqual(calls.copied, [KEY_URL]);
      assert.deepStrictEqual(calls.unload, [true, false]);
      yield* play
        .expect(
          Locator.text("Copied ✓").pipe(Locator.inside(Locator.className("pb-public-banner"))),
        )
        .toExist();
      // "Copied ✓" stays: the banner does not reset like other copy buttons.
      yield* TestHost.settle;
      yield* play
        .expect(
          Locator.text("Copied ✓").pipe(Locator.inside(Locator.className("pb-public-banner"))),
        )
        .toExist();
    }),
  );

  it.effect("e2ee: a failed copy selects the link for a manual copy", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(detailWith(), calls, {
        detailed: fakeServer(row({ shareId: "sh-new" }), KEY_URL),
        copyOk: false,
      });
      yield* play.click(shareButton);
      yield* play.click(internetTab(0));
      yield* play.click(HtmlLocator.role("button", { name: "New encrypted link" }));
      yield* play.click(HtmlLocator.role("button", { name: "Create encrypted link" }));
      yield* play.click(
        Locator.attr("data-copy", "public-banner").pipe(
          Locator.inside(Locator.className("pb-public-banner")),
        ),
      );
      assert.deepStrictEqual(calls.selected, [".pb-public-url"]);
      assert.deepStrictEqual(calls.unload, [true]);
      yield* play
        .expect(
          Locator.text("Copy link").pipe(Locator.inside(Locator.className("pb-public-banner"))),
        )
        .toExist();
    }),
  );

  it.effect("public: the acknowledgement gates Publish, then the banner offers Open", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const created = publicRow({ shareId: "sh-pub-new", draftVersion: 2 });
      const play = yield* mount(detailWith(), calls, { detailed: fakeServer(created) });
      yield* play.click(shareButton);
      yield* play.click(internetTab(0));
      yield* play.click(HtmlLocator.role("button", { name: "New public page" }));
      const publish = HtmlLocator.role("button", { name: "Publish public page" });
      yield* play.expect(publish).toHaveAttribute("disabled", "");
      yield* play.type(Locator.attr("id", "pb-public-slug"), "launch-plan");
      yield* play.expect(Locator.text("Replace existing /p/launch-plan")).toExist();
      yield* play.click(
        HtmlLocator.role("checkbox", {
          name: "Anyone on the internet with this link can read this snapshot without a key.",
        }),
      );
      yield* play.click(publish);
      const post = calls.posts.find(
        (item) => item.path === "/dashboard/drafts/alpha/public-shares",
      );
      assert.deepInclude(post?.body as object, {
        mode: "public",
        host: "share",
        ttl: "14d",
        slug: "launch-plan",
        replace: false,
      });
      yield* play.expect(Locator.text("Public page is live")).toExist();
      yield* play
        .expect(
          HtmlLocator.role("link", { name: "Open" }).pipe(
            Locator.inside(Locator.className("pb-public-banner")),
          ),
        )
        .toHaveAttribute("href", "https://share.example.com/p/launch-plan");
      assert.deepStrictEqual(calls.unload, [], "a public link needs no beforeunload guard");
      assert.deepStrictEqual(calls.revealed, [".pb-public-composer", ".pb-public-banner"]);
    }),
  );

  it.effect("scan block: findings group by rule, cap at 8 and topology needs an ack", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const findings = [
        ...Array.from({ length: 10 }, (_, index) => ({
          rule: `topology-rule-${index}`,
          kind: "topology",
          line: index + 1,
          page: "index.html",
          token: `tok-${index}`,
        })),
        { rule: "topology-rule-0", kind: "topology", line: 40, page: "index.html", token: "tok-x" },
      ];
      const play = yield* mount(detailWith(), calls, {
        detailed: (method, path) =>
          method === "POST" && path === "/dashboard/drafts/alpha/public-shares"
            ? reply(422, { code: "scan_blocked", error: "Blocked by the scanner.", findings })
            : reply(404, {}),
      });
      yield* play.click(shareButton);
      yield* play.click(internetTab(0));
      yield* play.click(HtmlLocator.role("button", { name: "New encrypted link" }));
      yield* play.click(HtmlLocator.role("button", { name: "Create encrypted link" }));
      yield* play.expect(Locator.text("This draft names internal hosts or addresses.")).toExist();
      yield* play.expect(Locator.text("and 2 more")).toExist();
      yield* play.expect(Locator.text(" · 2 matches · line 1, line 40")).toExist();
      yield* play.click(
        HtmlLocator.role("checkbox", {
          name: "I reviewed these topology references and still want to encrypt and share them",
        }),
      );
      yield* play.click(HtmlLocator.role("button", { name: "Create encrypted link" }));
      const last = calls.posts.at(-1);
      const body = (last?.body ?? { allowedFindings: [] }) as {
        readonly allowedFindings: ReadonlyArray<string>;
      };
      const allowed = body.allowedFindings;
      assert.include(allowed, "tok-0");
      assert.include(allowed, "tok-x");
      assert.lengthOf(allowed, 11);
    }),
  );

  it.effect("scan block on credentials offers no ack", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(detailWith(), calls, {
        detailed: () =>
          reply(422, {
            code: "scan_blocked",
            error: "Blocked.",
            findings: [{ rule: "aws-key", kind: "credential", line: 3, page: "", token: "" }],
          }),
      });
      yield* play.click(shareButton);
      yield* play.click(internetTab(0));
      yield* play.click(HtmlLocator.role("button", { name: "New encrypted link" }));
      yield* play.click(HtmlLocator.role("button", { name: "Create encrypted link" }));
      yield* play
        .expect(
          Locator.text(
            "This draft contains secrets. Remove them, publish a new version and try again.",
          ),
        )
        .toExist();
      yield* play.expect(HtmlLocator.role("checkbox", { name: /topology/ })).toBeAbsent();
    }),
  );

  it.effect("revoke asks twice and a public slug warns it stays locked", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(detailWith([publicRow()]), calls, {
        detailed: fakeServer(publicRow()),
      });
      yield* play.click(shareButton);
      yield* play.click(internetTab(1));
      yield* play.click(Locator.attr("data-revoke", "sh-public"));
      yield* play
        .expect(
          Locator.text(
            "Revoke this link? It stops working for everyone. This slug stays locked for 8 days.",
          ),
        )
        .toExist();
      yield* play.click(
        HtmlLocator.role("button", { name: "Cancel" }).pipe(
          Locator.inside(Locator.className("pb-public-confirm")),
        ),
      );
      assert.isUndefined(calls.posts.find((item) => item.path.endsWith("/revoke")));
      yield* play.click(Locator.attr("data-revoke", "sh-public"));
      yield* play.click(Locator.attr("data-confirm-revoke", "sh-public"));
      const post = calls.posts.find((item) => item.path.endsWith("/revoke"));
      assert.strictEqual(post?.path, "/dashboard/drafts/alpha/public-shares/sh-public/revoke");
      yield* play.expect(internetTab(0)).toExist();
    }),
  );

  it.effect("the delete dialog lists links that stop working", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* mount(detailWith([publicRow()]), calls);
      yield* play.click(Locator.attr("data-action", "delete"));
      yield* play.expect(Locator.text("Links that stop working")).toExist();
      yield* play.expect(Locator.attr("data-share-id", "sh-public")).toExist();
    }),
  );

  it.effect("single canonical host hides the host picker and submits host=share", () =>
    Effect.gen(function* () {
      const unifiedProps = shareProps(
        chrome(),
        { title: "Launch plan", role: "owner", returnPath: "/dashboard", tab: "internet" },
        sharingRaw({
          publicSharing: block([], {
            hosts: { s: "share.example.com", share: "share.example.com" },
          }),
        }),
      );
      const html = (yield* render(unifiedProps)).html;
      assert.notInclude(html, "pb-public-host-label");

      const s = yield* Story.make(ManagementApp, unifiedProps);
      s.send(Msg.OpenedComposer({ mode: "e2ee" }))
        .expectHas(RevealElement.make({ selector: ".pb-public-composer" }))
        .resolve(RevealElement, Msg.Ignored());
      assert.strictEqual(s.model.publicHost, "share");
    }).pipe(Effect.scoped),
  );
});

it.effect("Story: opening the composer scrolls it into view", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(ManagementApp, detailWith());
    s.send(Msg.SetShare({ open: true }));
    for (const mode of ["e2ee", "public"] as const) {
      s.send(Msg.OpenedComposer({ mode }))
        .expectHas(RevealElement.make({ selector: ".pb-public-composer" }))
        .resolve(RevealElement, Msg.Ignored());
      assert.strictEqual(s.model.composer, mode);
      s.send(Msg.ClosedComposer());
    }
  }).pipe(Effect.scoped),
);

it.effect("Story: an uncopied key blocks an outside press but not Done", () =>
  Effect.gen(function* () {
    const s = yield* Story.make(ManagementApp, detailWith());
    s.send(Msg.SetShare({ open: true }))
      .send(
        Msg.FinishedPublicJob({
          kind: "create",
          ok: true,
          shareId: "",
          share: {
            shareId: "sh-new",
            mode: "e2ee",
            hostKey: "s",
            host: "s.example.com",
            path: "s/abc123",
            url: "https://s.example.com/s/abc123",
            slug: "",
            status: "active",
            draftVersion: 2,
            publishedAt: "",
            expiresAt: "",
            hasPassphrase: false,
          },
          oneTimeUrl: KEY_URL,
          error: "",
        }),
      )
      .expectHas(SetBeforeUnload.make({ active: true }))
      .expectHas(RevealElement.make({ selector: ".pb-public-banner" }))
      .resolve(SetBeforeUnload, Msg.Ignored())
      .resolve(RevealElement, Msg.Ignored())
      .keepPending(LoadPublicShares);
    assert.strictEqual(s.model.banner?.url, KEY_URL);
    s.send(Msg.SetShare({ open: false, reason: "outside-press" }));
    assert.isTrue(s.model.shareOpen, "an outside press may not lose the key");
    s.send(Msg.SetShare({ open: false }));
    assert.isFalse(s.model.shareOpen);
    assert.strictEqual(s.model.banner?.url, KEY_URL, "the banner survives a close");
    s.send(Msg.DismissedBanner())
      .expectHas(SetBeforeUnload.make({ active: false }))
      .resolve(SetBeforeUnload, Msg.Ignored())
      .resolve(LoadPublicShares, Msg.Ignored());
    assert.isNull(s.model.banner);
  }).pipe(Effect.scoped),
);
