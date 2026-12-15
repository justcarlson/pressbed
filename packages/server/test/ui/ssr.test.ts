// @vitest-environment happy-dom
/** The server markup of every management page hydrates with no mismatch (`ssr` fails on SsrError). */
import { assert, describe, it, layer } from "@effect/vitest";
import { Effect } from "effect";
import { ssr } from "effect/ui/html/testing";
import { TestHost } from "effect/ui/testing";
import { ManagementApp } from "../../src/ui/app.ts";
import { Browser } from "../../src/ui/browser.ts";
import { renderSignIn } from "../../src/ui/document.ts";
import { type AppProps, Page } from "../../src/ui/model.ts";
import { pageReply } from "../../src/ui/reply.ts";
import { activateProps, keysProps } from "../../src/ui/session.ts";
import { chrome, dashboard, draft } from "./support.ts";

const render = (props: AppProps) =>
  ssr(ManagementApp, props).pipe(Effect.provide(Browser.layerServer), Effect.scoped);

layer(TestHost.layer(), { buildPerTest: true })("management SSR", (it) => {
  it.effect("renders the dashboard shell, toolbar and rows", () =>
    Effect.gen(function* () {
      const fav = draft("alpha", { favorite: true, tags: ["plans", "q4", "ops"] });
      const result = yield* render(dashboard([fav, draft("beta"), draft("gamma")]));
      const html = result.html;
      assert.include(html, "Drafts");
      assert.include(html, "Draft alpha");
      assert.include(html, 'aria-label="Search drafts"');
      // The toolbar uses popovers: no native select or details element.
      assert.notInclude(html, "<select");
      assert.notInclude(html, "<details");
      assert.notInclude(html, "<noscript");
      assert.include(html, 'aria-label="Views"');
      // One group header, with a count.
      assert.include(html, "Today");
      assert.deepStrictEqual(result.misses, []);
    }),
  );

  it.effect("the controls row holds one Upload, one layout cycle and no tag or order control", () =>
    Effect.gen(function* () {
      const html = (yield* render(dashboard([draft("a"), draft("b")]))).html;
      const count = (needle: string) => html.split(needle).length - 1;
      assert.strictEqual(count('data-action="upload"'), 1);
      assert.strictEqual(count('aria-label="List"'), 1);
      assert.strictEqual(count('aria-label="Grid"'), 0);
      assert.notInclude(html, "Largest");
      assert.notInclude(html, "pb-tag-trigger");
      // The heading stays in the page for screen readers.
      assert.include(html, "<h1>Drafts</h1>");
    }),
  );

  it.effect("a new account has its one Upload in the empty state", () =>
    Effect.gen(function* () {
      const html = (yield* render(dashboard([]))).html;
      assert.strictEqual(html.split('data-action="upload"').length - 1, 1);
      assert.notInclude(html, 'aria-label="Search drafts"');
    }),
  );

  it.effect("lists Favorites as the second view tab, with its count and no inline section", () =>
    Effect.gen(function* () {
      const result = yield* render(dashboard([draft("a", { favorite: true }), draft("b")]));
      const nav = result.html.slice(result.html.indexOf('aria-label="Views"'));
      const tabs = [...nav.slice(0, nav.indexOf("</nav>")).matchAll(/<a [^>]*>(.*?)<\/a>/gu)].map(
        (match) => match[1]?.replace(/<[^>]*>/gu, "") ?? "",
      );
      assert.deepStrictEqual(tabs, [
        "All2",
        "Favorites1",
        "Docs0",
        "Files0",
        "Media0",
        "Sites0",
        "Shared0",
        "Deleted0",
        "Archived0",
      ]);
      // The favorite is starred in its row only: no second Unstar button in a strip of cards.
      assert.strictEqual(result.html.split('aria-label="Unstar Draft a"').length - 1, 1);
    }),
  );

  it.effect("marks the Favorites tab as the open view", () =>
    Effect.gen(function* () {
      const props = dashboard([draft("a", { favorite: true })]);
      const page = props.page;
      if (!Page.is("Dashboard")(page)) return assert.fail("expected the dashboard page");
      const result = yield* render({
        ...props,
        page: { ...page, data: { ...page.data, view: "favorites" } },
      });
      assert.match(result.html, /<a [^>]*aria-current="page"[^>]*>(?:<[^>]*>)*Favorites/u);
    }),
  );

  it.effect("shows the onboarding empty state with no drafts", () =>
    Effect.gen(function* () {
      const result = yield* render(dashboard([]));
      assert.include(result.html, 'href="/connect"');
      assert.notInclude(result.html, "Clear filters");
    }),
  );

  it.effect("shows the no-results empty state with a search", () =>
    Effect.gen(function* () {
      const props = dashboard([]);
      const page = props.page;
      if (!Page.is("Dashboard")(page)) return assert.fail("expected the dashboard page");
      const searched: AppProps = {
        ...props,
        page: { ...page, data: { ...page.data, q: "nothing" } },
      };
      const result = yield* render(searched);
      assert.include(result.html, "Clear filters");
    }),
  );

  it.effect("renders the key list page", () =>
    Effect.gen(function* () {
      const result = yield* render(
        keysProps(chrome({ nav: "keys" }), [
          { id: "k1", name: "laptop", createdAt: "2026-12-01T00:00:00Z", lastUsedAt: "" },
        ]),
      );
      assert.include(result.html, "laptop");
      assert.include(result.html, 'action="/cli/auth/keys"');
      assert.include(result.html, 'method="post"');
    }),
  );

  it.effect("renders the activate page with a code and real POST forms", () =>
    Effect.gen(function* () {
      const result = yield* render(
        activateProps(chrome({ nav: "connect" }), {
          code: "ABCD-EFGH",
          info: { userCode: "ABCD-EFGH", clientName: "tailplan CLI", expiresAt: "" },
          sourceIp: "10.0.0.2",
          workspaces: ["main"],
          isAdmin: false,
        }),
      );
      assert.include(result.html, "ABCD-EFGH");
      assert.include(result.html, 'action="/cli/activate"');
      assert.include(result.html, 'name="confirm"');
      assert.include(result.html, 'value="1"');
    }),
  );
  it.effect(
    "marks rows and columns for the layout audit and links Share back to the dashboard",
    () =>
      Effect.gen(function* () {
        const result = yield* render(
          dashboard([draft("beta", { disabled: true })], { chrome: { layout: "list" } }),
        );
        const html = result.html;
        assert.include(html, "data-draft-row");
        assert.include(html, 'data-draft-id="beta"');
        for (const col of ["title", "version", "age"]) assert.include(html, `data-col="${col}"`);
        assert.include(html, 'data-row-action="share"');
        assert.include(html, 'data-row-action="more"');
        assert.include(html, 'href="/dashboard/drafts/beta/share?return=%2Fdashboard"');
        assert.include(html, "data-theme-toggle");
        assert.include(html, 'aria-label="Toggle theme"');
        assert.deepStrictEqual(result.misses, []);
      }),
  );

  it.effect("tells the person when the activate code is not found", () =>
    Effect.gen(function* () {
      const result = yield* render(
        activateProps(chrome({ nav: "connect" }), {
          code: "WXYZ-0000",
          info: undefined,
          sourceIp: "10.0.0.2",
          workspaces: ["main"],
          isAdmin: false,
        }),
      );
      assert.include(result.html, "Pressbed cannot find that code");
    }),
  );

  it.effect("emits dual theme icons and focusable main landmark", () =>
    Effect.gen(function* () {
      const result = yield* render(dashboard([draft("alpha")]));
      assert.include(result.html, "pb-theme-icon-sun");
      assert.include(result.html, "pb-theme-icon-moon");
      assert.include(result.html, 'id="main" tabindex="-1"');
    }),
  );
});

describe("document chrome standards", () => {
  it.effect("emits forced color-scheme, media-paired theme-color, and safe 500 fallback", () =>
    Effect.gen(function* () {
      const darkDoc = yield* renderSignIn("https://pb.example", "dark", {
        csrf: "tok",
        next: "/dashboard",
        tailscale: true,
        apiKey: true,
        oidc: false,
      });
      assert.isDefined(darkDoc);
      assert.include(darkDoc!, '<meta name="color-scheme" content="dark">');
      assert.include(
        darkDoc!,
        '<meta name="theme-color" media="(prefers-color-scheme: light)" content="#09090b">',
      );
      assert.include(
        darkDoc!,
        '<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#09090b">',
      );

      const errReply = pageReply(200, undefined);
      const errHtml =
        typeof errReply.body === "string" ? errReply.body : new TextDecoder().decode(errReply.body);
      assert.strictEqual(errReply.status, 500);
      assert.include(errHtml, "viewport-fit=cover");
      assert.include(errHtml, '<meta name="color-scheme" content="light dark">');
      assert.include(errHtml, 'name="theme-color"');
      assert.include(errHtml, "safe-area-inset-bottom");
    }),
  );
});
