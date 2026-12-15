// @vitest-environment happy-dom
/** The Wave 4 dashboard: category tabs, 16:9 cards for each kind, layout and the upload dialog. */
import { assert, layer } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlPlay, ssr } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { ManagementApp } from "../../src/ui/app.ts";
import { FILE_ROUTE_RE } from "../../src/http/file-serve.ts";
import { Browser } from "../../src/ui/browser.ts";
import { type AppProps, type Draft, Page } from "../../src/ui/model.ts";
import { dashboardProps } from "../../src/ui/session.ts";
import { chrome, dashboard, draft, makeCalls, recordingBrowser } from "./support.ts";

const render = (props: AppProps) =>
  ssr(ManagementApp, props).pipe(Effect.provide(Browser.layerServer), Effect.scoped);

const video: Draft = draft("vid", {
  kind: "media",
  title: "Demo clip",
  mimeType: "video/mp4",
  sizeBytes: 5_000_000,
  width: 1920,
  height: 1080,
  durationSeconds: 172,
  imageUrl: "/f/vid/derivatives/poster",
  imageKind: "poster",
  provenance: "agent@host.example.com",
  ref: "vid",
});
const archive: Draft = draft("zip", {
  kind: "file",
  title: "bundle.zip",
  mimeType: "application/zip",
  sizeBytes: 2_048,
  zipNames: ["src/index.ts", "src/app.ts", "README.md"],
  zipTotal: 12,
  ref: "zip",
});
const pending: Draft = draft("work", {
  kind: "media",
  title: "Processing clip",
  mimeType: "video/mp4",
  sizeBytes: 1_000,
  pipelineStatus: "running",
  pipelineDone: 1,
  pipelineTotal: 4,
  ref: "work",
});
const page: Draft = draft("site", {
  kind: "site",
  title: "Landing page",
  imageUrl: "/f/site/derivatives/site_shot",
  imageKind: "site_shot",
  ref: "site",
});

const counts = {
  active: 5,
  docs: 1,
  files: 1,
  media: 2,
  sites: 1,
  favorites: 0,
  living: 0,
  shared: 0,
  deleted: 2,
  archived: 1,
};

/** The dashboard with typed drafts: the helper's JSON path would drop the card fields. */
const withDrafts = (props: AppProps, drafts: ReadonlyArray<Draft>): AppProps => {
  const page = props.page;
  if (!Page.is("Dashboard")(page)) return assert.fail("expected the dashboard page");
  return { ...props, page: { ...page, data: { ...page.data, drafts } } };
};

const mixed = (view = "active", layout: "grid" | "list" = "grid"): AppProps =>
  withDrafts(
    dashboardProps(chrome({ layout }), {
      view,
      counts,
      tags: [],
      repos: [],
      favorites: [],
      drafts: [],
      processing: 1,
    }),
    [draft("note"), video, archive, pending, page],
  );

layer(TestHost.layer(), { buildPerTest: true })("dashboard cards", (it) => {
  it.effect("draws a card for each kind with its thumbnail, pill, tree and spinner", () =>
    Effect.gen(function* () {
      const html = (yield* render(mixed())).html;
      assert.include(html, 'data-layout="grid"');
      assert.include(html, "pb-card-img");
      assert.include(html, 'src="/f/vid/derivatives/poster"');
      assert.include(html, "1080p 2:52");
      assert.include(html, "agent@host.example.com");
      assert.include(html, "src/index.ts");
      assert.include(html, "pb-card-tree");
      assert.include(html, "pb-card-processing");
      assert.include(html, 'src="/f/site/derivatives/site_shot"');
      assert.include(html, "1 processing");
      // A media card opens the viewer; a page opens its detail.
      assert.include(html, 'href="/f/vid"');
      assert.include(html, 'href="/dashboard/drafts/note"');
    }),
  );

  it.effect("shows the category tabs with live counts and a reachable Archived tab", () =>
    Effect.gen(function* () {
      const html = (yield* render(mixed())).html;
      for (const label of [
        "All",
        "Docs",
        "Files",
        "Media",
        "Sites",
        "Shared",
        "Deleted",
        "Archived",
      ]) {
        assert.include(html, `>${label}`);
      }
      assert.include(html, "pb-view-tabs");
    }),
  );

  it.effect("keeps the deleted view as cards even in the list layout", () =>
    Effect.gen(function* () {
      const base = dashboardProps(chrome({ layout: "list" }), {
        view: "deleted",
        counts,
        tags: [],
        repos: [],
        favorites: [],
        drafts: [],
      });
      const html = (yield* render(
        withDrafts(base, [
          draft("gone", { kind: "file", title: "gone.bin", trashedAt: "2026-12-04T08:00:00Z" }),
        ]),
      )).html;
      assert.include(html, "pb-grid");
      assert.include(html, "Restore");
      assert.include(html, "Delete forever");
    }),
  );

  it.effect("links a shared file to the viewer route, which exists, not to /f/<ref>/share", () =>
    Effect.gen(function* () {
      const base = dashboardProps(chrome({ baseUrl: "/docs" }), {
        view: "shared",
        counts,
        tags: [],
        repos: [],
        favorites: [],
        drafts: [],
      });
      const html = (yield* render(
        withDrafts(base, [
          draft("pdf", {
            kind: "file",
            title: "plan.pdf",
            ref: "plan-pdf",
            shareUrl: "https://pods.example.com/f/plan-pdf/share",
          }),
        ]),
      )).html;
      assert.notInclude(html, "/f/plan-pdf/share");
      const hrefs = [...html.matchAll(/href="([^"]*\/f\/[^"]*)"/gu)].map((match) => match[1] ?? "");
      assert.isAbove(hrefs.length, 0);
      for (const href of hrefs) {
        assert.isTrue(FILE_ROUTE_RE.test(href.replace(/^\/docs/u, "")), href);
      }
    }),
  );

  it.effect("explains an empty media tab and offers an upload", () =>
    Effect.gen(function* () {
      const html = (yield* render(
        dashboardProps(chrome(), {
          view: "media",
          counts,
          tags: [],
          repos: [],
          favorites: [],
          drafts: [],
        }),
      )).html;
      assert.include(html, "Upload");
    }),
  );

  it.effect("hides Upload from a reader", () =>
    Effect.gen(function* () {
      const html = (yield* render(dashboard([draft("a")], { chrome: { canPublish: false } }))).html;
      assert.notInclude(html, 'data-action="upload"');
    }),
  );
});

layer(TestHost.layer(), { buildPerTest: true })("dashboard interactions", (it) => {
  it.effect("saves the layout and re-draws the list", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* HtmlPlay.make(ManagementApp, mixed()).pipe(
        Effect.provide(recordingBrowser(calls)),
      );
      yield* play.click(HtmlLocator.role("button", { name: "List" }));
      yield* TestHost.settle;
      assert.deepStrictEqual(
        calls.posts.map((post) => post.path),
        ["/dashboard/prefs"],
      );
      assert.deepStrictEqual(calls.posts[0]?.body, { layout: "list" });
      yield* play.expect(Locator.attr("data-layout", "list")).toExist();
    }),
  );

  it.effect("opens the upload dialog from the toolbar and closes it with Done", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* HtmlPlay.make(ManagementApp, mixed()).pipe(
        Effect.provide(recordingBrowser(calls)),
      );
      yield* play.click(HtmlLocator.role("button", { name: "Upload" }));
      yield* play.expect(HtmlLocator.role("dialog")).toExist();
      yield* play.expect(Locator.text("Choose files")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Done" }));
      yield* play.expect(HtmlLocator.role("dialog")).toBeAbsent();
    }),
  );

  it.effect("purges a deleted file by its draft id, not by a slug a live draft may now own", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const base = dashboardProps(chrome(), {
        view: "deleted",
        counts,
        tags: [],
        repos: [],
        favorites: [],
        drafts: [],
      });
      const play = yield* HtmlPlay.make(
        ManagementApp,
        withDrafts(base, [
          draft("old-id", {
            kind: "file",
            title: "old.bin",
            ref: "reused-slug",
            trashedAt: "2026-12-04T08:00:00Z",
          }),
        ]),
      ).pipe(
        Effect.provide(
          recordingBrowser(calls, undefined, undefined, {
            detailed: () => ({ ok: true, status: 200, data: { ok: true } }),
          }),
        ),
      );
      yield* play.click(HtmlLocator.role("button", { name: /Delete forever/u }));
      yield* play.click(HtmlLocator.role("button", { name: /Delete forever|Confirm|Yes/u }));
      yield* TestHost.settle;
      assert.deepStrictEqual(calls.apis, ["DELETE /api/drafts/old-id/purge"]);
    }),
  );

  it.effect("one layout button names the layout a press opens", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(ManagementApp, mixed()).pipe(
        Effect.provide(recordingBrowser(makeCalls())),
      );
      yield* play.expect(HtmlLocator.role("button", { name: "Grid" })).toBeAbsent();
      yield* play.click(HtmlLocator.role("button", { name: "List" }));
      yield* TestHost.settle;
      yield* play.expect(HtmlLocator.role("button", { name: "List" })).toBeAbsent();
      yield* play.expect(HtmlLocator.role("button", { name: "Grid" })).toExist();
    }),
  );

  it.effect("sorts by Size through the Display panel", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* HtmlPlay.make(ManagementApp, mixed()).pipe(
        Effect.provide(recordingBrowser(calls, () => undefined)),
      );
      yield* play.click(HtmlLocator.role("button", { name: "Display" }));
      yield* play.click(HtmlLocator.role("button", { name: "Size" }));
      yield* TestHost.settle;
      assert.isTrue(calls.fetched.some((path) => path.includes("sort=size")));
    }),
  );
});
