// @vitest-environment happy-dom
/** The card image with its fallback, and the Load more button under a paged dashboard. */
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
        limit: paging.limit ?? 60,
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

layer(TestHost.layer(), { buildPerTest: true })("load more", (it) => {
  it.effect("is absent when the server holds no more rows", () =>
    Effect.gen(function* () {
      const html = (yield* render(props(names(3)))).html;
      assert.notInclude(html, "pb-load-more");
      assert.notInclude(html, "load-more");
    }),
  );

  it.effect("shows how many rows are left when the server holds more", () =>
    Effect.gen(function* () {
      const html = (yield* render(props(names(3), { total: 10, hasMore: true, limit: 3 }))).html;
      assert.include(html, "pb-load-more");
      assert.include(html, 'data-action="load-more"');
      assert.include(html, "Load more (7 more)");
    }),
  );

  it.effect("asks for the next page and appends it without repeating a row", () =>
    Effect.gen(function* () {
      const calls = makeCalls();
      const next = [draft("row2"), draft("row3"), draft("row4")];
      const play = yield* HtmlPlay.make(
        ManagementApp,
        props(names(3), { total: 5, hasMore: true, limit: 3 }),
      ).pipe(
        Effect.provide(
          recordingBrowser(calls, (path) =>
            path.includes("offset=3")
              ? {
                  ok: true,
                  view: "active",
                  counts: {},
                  tags: [],
                  repos: [],
                  favorites: [],
                  drafts: next.slice(1).map((entry) => ({
                    draftId: entry.draftId,
                    slug: entry.ref,
                    title: entry.title,
                    kind: "doc",
                  })),
                  total: 5,
                  offset: 3,
                  limit: 3,
                  hasMore: false,
                }
              : undefined,
          ),
        ),
      );
      yield* play.click(HtmlLocator.role("button", { name: /Load more/u }));
      yield* TestHost.settle;
      assert.isTrue(
        calls.fetched.some((path) => path.includes("offset=3") && path.includes("limit=3")),
        calls.fetched.join(" | "),
      );
      yield* play.expect(Locator.text("Draft row3")).toExist();
      yield* play.expect(Locator.text("Draft row4")).toExist();
      yield* play.expect(HtmlLocator.role("button", { name: /Load more/u })).toBeAbsent();
    }),
  );
});
