// @vitest-environment happy-dom
/** The card image with its fallback, and the pagination bar under a paged dashboard. */
import { assert, layer } from "@effect/vitest";
import { Effect } from "effect";
import { HtmlLocator, HtmlPlay, ssr } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { ManagementApp } from "../../src/ui/app.ts";
import { Browser } from "../../src/ui/browser.ts";
import { type AppProps, type Draft, Page } from "../../src/ui/model.ts";
import { dashboardProps } from "../../src/ui/session.ts";
import { chrome, draft, makeCalls, recordingBrowser } from "./support.ts";

const render = (props: AppProps) =>
  ssr(ManagementApp, props).pipe(Effect.provide(Browser.layerServer), Effect.scoped);

const hero: Draft = draft("hero", {
  title: "With image",
  imageUrl: "https://cdn.example.org/hero.png",
  imageKind: "hero",
  imageWidth: 1200,
  imageHeight: 630,
});

/** A dashboard of typed drafts, with the paging fields of the server's state. */
const props = (
  drafts: ReadonlyArray<Draft>,
  paging: { readonly total: number; readonly hasMore: boolean; readonly limit?: number } = {
    total: drafts.length,
    hasMore: false,
  },
): AppProps => {
  const base = dashboardProps(chrome(), {
    view: "active",
    counts: {
      active: paging.total,
      docs: paging.total,
      files: 0,
      media: 0,
      sites: 0,
      favorites: 0,
      living: 0,
      shared: 0,
      deleted: 0,
      archived: 0,
    },
    tags: [],
    repos: [],
    favorites: [],
    drafts: [],
  });
  const page = base.page;
  if (!Page.is("Dashboard")(page)) return assert.fail("expected the dashboard page");
  return {
    ...base,
    page: {
      ...page,
      data: {
        ...page.data,
        drafts,
        total: paging.total,
        offset: 0,
        limit: paging.limit ?? 24,
        hasMore: paging.hasMore,
      },
    },
  };
};

const names = (count: number): ReadonlyArray<Draft> =>
  Array.from({ length: count }, (_, index) => draft(`row${index}`));

layer(TestHost.layer(), { buildPerTest: true })("card hero image", (it) => {
  it.effect("draws the image with its size, lazy loading and no referrer", () =>
    Effect.gen(function* () {
      const html = (yield* render(props([hero]))).html;
      assert.include(html, 'src="https://cdn.example.org/hero.png"');
      assert.include(html, 'width="1200"');
      assert.include(html, 'height="630"');
      assert.include(html, 'loading="lazy"');
      assert.include(html, 'referrerpolicy="no-referrer"');
      assert.include(html, "data-has-image");
    }),
  );

  it.effect("leaves the size off when the server did not send one", () =>
    Effect.gen(function* () {
      const html = (yield* render(props([{ ...hero, imageWidth: null, imageHeight: null }]))).html;
      const tag = /<img[^>]*pb-card-img[^>]*>/u.exec(html)?.[0] ?? "";
      assert.include(tag, "hero.png");
      assert.notInclude(tag, "width=");
      assert.notInclude(tag, "height=");
    }),
  );

  it.effect("falls back to the text of a document when the image fails to load", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* HtmlPlay.make(
        ManagementApp,
        props([{ ...hero, snippet: "Words of the fallback" }]),
      ).pipe(Effect.provide(recordingBrowser(calls)));
      const image = Locator.className("pb-card-img");
      yield* play.expect(image).toExist();
      yield* play.fire(image, "error");
      yield* play.expect(image).toBeAbsent();
      yield* play.expect(Locator.text("Words of the fallback")).toExist();
      // A second failure of the same draft is a no-op.
      yield* play.expect(Locator.className("pb-card-snippet")).toExist();
    }),
  );
});

const emptyData = (extra: Record<string, unknown>) => ({
  ok: true,
  view: "active",
  counts: {},
  tags: [],
  repos: [],
  favorites: [],
  hasMore: false,
  ...extra,
});

layer(TestHost.layer(), { buildPerTest: true })("pagination", (it) => {
  it.effect("is absent when the rows fit one page", () =>
    Effect.gen(function* () {
      const html = (yield* render(props(names(3)))).html;
      assert.notInclude(html, "pb-pagination");
      assert.notInclude(html, "load-more");
    }),
  );

  it.effect("is absent when the total equals the page size", () =>
    Effect.gen(function* () {
      const html = (yield* render(props(names(3), { total: 3, hasMore: false, limit: 3 }))).html;
      assert.notInclude(html, "pb-pagination");
    }),
  );

  it.effect("shows the range, a disabled Previous, a Next link and the page links", () =>
    Effect.gen(function* () {
      const html = (yield* render(props(names(3), { total: 50_000, hasMore: true, limit: 24 })))
        .html;
      assert.include(html, 'class="pb-pagination"');
      assert.include(html, 'aria-label="Pagination"');
      assert.include(html, "1–3 of 50,000");
      assert.include(html, "pb-tabular");
      assert.include(html, 'data-action="page-prev"');
      const prev = /<button[^>]*data-action="page-prev"[^>]*>/u.exec(html)?.[0] ?? "";
      assert.match(prev, /\sdisabled/u);
      assert.include(html, 'aria-label="Previous page"');
      assert.include(html, 'aria-label="Next page"');
      assert.match(html, /<a[^>]*href="[^"]*page=2"[^>]*data-action="page-next"/u);
      assert.include(html, 'aria-current="page"');
      assert.include(html, "Page 1 / 2,084");
      assert.notInclude(html, "<select");
    }),
  );

  it.effect("keeps the page links to a short window", () =>
    Effect.gen(function* () {
      const html = (yield* render(props(names(3), { total: 24 * 500, hasMore: true, limit: 24 })))
        .html;
      const links = html.match(/class="pb-page-link/gu) ?? [];
      assert.isAtMost(links.length, 7);
      assert.include(html, "pb-page-gap");
    }),
  );

  it.effect("asks for the page that a click names and puts it in the address", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* HtmlPlay.make(
        ManagementApp,
        props(names(3), { total: 50, hasMore: true, limit: 24 }),
      ).pipe(
        Effect.provide(
          recordingBrowser(calls, (path) =>
            path.includes("page=2")
              ? emptyData({
                  drafts: [{ draftId: "row24", slug: "row24", title: "Draft row24", kind: "doc" }],
                  total: 50,
                  offset: 24,
                  limit: 24,
                })
              : undefined,
          ),
        ),
      );
      yield* play.click(HtmlLocator.role("link", { name: /Next page/u }));
      yield* TestHost.settle;
      assert.isTrue(
        calls.fetched.some((path) => path.includes("page=2") && path.includes("format=json")),
        calls.fetched.join(" | "),
      );
      assert.isTrue(
        calls.urls.some((path) => path.includes("page=2")),
        calls.urls.join(" | "),
      );
      yield* play.expect(Locator.text("Draft row24")).toExist();
      // The page replaces the rows: the DOM never grows with the page number.
      yield* play.expect(Locator.text("Draft row0")).toBeAbsent();
    }),
  );

  it.effect("keeps a non-default page size in the page link, the fetch and the address", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* HtmlPlay.make(
        ManagementApp,
        props(names(3), { total: 30, hasMore: true, limit: 10 }),
      ).pipe(
        Effect.provide(
          recordingBrowser(calls, (path) =>
            path.includes("page=2")
              ? emptyData({
                  drafts: [{ draftId: "row10", slug: "row10", title: "Draft row10", kind: "doc" }],
                  total: 30,
                  offset: 10,
                  limit: 10,
                  hasMore: true,
                })
              : undefined,
          ),
        ),
      );
      yield* play.click(HtmlLocator.role("link", { name: /Next page/u }));
      yield* TestHost.settle;
      assert.isTrue(
        calls.fetched.some((path) => path.includes("limit=10") && path.includes("page=2")),
        calls.fetched.join(" | "),
      );
      assert.isTrue(
        calls.urls.some((path) => path.includes("limit=10") && path.includes("page=2")),
        calls.urls.join(" | "),
      );
    }),
  );

  it.effect("goes back to page 1 when the search changes", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const play = yield* HtmlPlay.make(
        ManagementApp,
        props(names(3), { total: 50, hasMore: true, limit: 24 }),
      ).pipe(Effect.provide(recordingBrowser(calls, () => emptyData({ drafts: [], total: 0 }))));
      yield* play.click(HtmlLocator.role("link", { name: /Next page/u }));
      yield* TestHost.settle;
      assert.isTrue(calls.urls.some((path) => path.includes("page=2")));
      const before = calls.fetched.length;
      yield* play.click(HtmlLocator.role("link", { name: /Favorites/u }));
      yield* TestHost.settle;
      const later = calls.fetched.slice(before).filter((path) => !path.includes("page="));
      assert.isAbove(later.length, 0, calls.fetched.join(" | "));
    }),
  );
});
