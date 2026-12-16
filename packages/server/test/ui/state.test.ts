/** The local edits that make a button instant, and the answer cache that makes a tab instant. */
import { afterEach, assert, beforeEach, describe, it, vi } from "@effect/vitest";
import {
  CACHE_SIZE,
  STALE_MS,
  cacheGet,
  cachePut,
  claim,
  currentEpoch,
  evictAll,
  isFresh,
  isStale,
  mutate,
  release,
  resetCache,
} from "../../src/ui/cache.ts";
import {
  type DashboardData,
  type DashQuery,
  dashPath,
  normalizeDashboard,
  pageCountOf,
  pageOf,
  queryOf,
  queryOfPath,
} from "../../src/ui/model.ts";
import {
  removeLocal,
  removedOf,
  restoreLocal,
  setDisabledLocal,
  starCached,
  toggleStarLocal,
  withPage,
  withQuery,
} from "../../src/ui/state.ts";
import { draft } from "./support.ts";

const page = (
  ids: ReadonlyArray<string>,
  patch: Partial<DashboardData> = {},
  total = ids.length,
): DashboardData => {
  const base = normalizeDashboard({ view: "active" });
  return {
    ...base,
    drafts: ids.map((id) => draft(id)),
    counts: { ...base.counts, active: total, docs: total },
    total,
    offset: 0,
    limit: 24,
    hasMore: ids.length < total,
    ...patch,
  };
};

describe("removeLocal", () => {
  it("takes rows off the page, the total and the open tab's count", () => {
    const next = removeLocal(page(["a", "b", "c"], {}, 50), ["b"], "archive");
    assert.deepStrictEqual(
      next.drafts.map((entry) => entry.draftId),
      ["a", "c"],
    );
    assert.strictEqual(next.total, 49);
    assert.strictEqual(next.counts.active, 49);
    assert.strictEqual(next.counts.docs, 49);
    assert.strictEqual(next.counts.archived, 1);
    assert.isTrue(next.hasMore);
  });

  it("ends the paging when the last row of the last page leaves", () => {
    const next = removeLocal(page(["a"], { offset: 24, hasMore: false }, 25), ["a"], "trash");
    assert.strictEqual(next.total, 24);
    assert.strictEqual(next.drafts.length, 0);
    assert.isFalse(next.hasMore);
    assert.strictEqual(next.counts.deleted, 1);
  });

  it("restoreLocal puts the row back where it was and undoes the counts", () => {
    const before = page(["a", "b", "c"], {}, 3);
    const gone = removeLocal(before, ["b"], "archive");
    const back = restoreLocal(gone, removedOf(before, ["b"]), "archive");
    assert.deepStrictEqual(
      back.drafts.map((entry) => entry.draftId),
      ["a", "b", "c"],
    );
    assert.deepStrictEqual(back.counts, before.counts);
    assert.strictEqual(back.total, 3);
  });
});

describe("star and disable", () => {
  it("toggleStarLocal flips the row and the favorites count", () => {
    const next = toggleStarLocal(page(["a"]), "a");
    assert.isTrue(next.drafts[0]?.favorite);
    assert.strictEqual(next.counts.favorites, 1);
    assert.strictEqual(toggleStarLocal(next, "a").counts.favorites, 0);
  });

  it("un-starring in Favorites takes the row off the list and the total", () => {
    const starred = page(["a", "b"], { view: "favorites" });
    const data = {
      ...starred,
      drafts: starred.drafts.map((entry) => ({ ...entry, favorite: true })),
    };
    const next = toggleStarLocal({ ...data, counts: { ...data.counts, favorites: 2 } }, "a");
    assert.strictEqual(next.total, 1);
    assert.deepStrictEqual(
      next.drafts.map((entry) => entry.draftId),
      ["b"],
    );
  });

  it("starCached leaves a copy that already shows the change alone", () => {
    const fresh = toggleStarLocal(page(["a"]), "a");
    // `draft` is the row as it was before the click: not a favorite.
    assert.strictEqual(starCached(fresh, draft("a")), fresh);
    assert.isTrue(starCached(page(["a"]), draft("a"))?.drafts[0]?.favorite);
  });

  it("starCached drops a Favorites page that cannot take the new row", () => {
    assert.isUndefined(starCached(page(["x"], { view: "favorites" }), draft("a")));
  });

  it("setDisabledLocal flips only the named row", () => {
    const next = setDisabledLocal(page(["a", "b"]), "b", true);
    assert.deepStrictEqual(
      next.drafts.map((entry) => entry.disabled),
      [false, true],
    );
  });
});

describe("paging helpers", () => {
  const query = (patch: Partial<DashQuery> = {}): DashQuery => ({ ...queryOf(page([])), ...patch });

  it("withPage moves the offset, and withQuery starts over", () => {
    assert.strictEqual(withPage(page(["a"], {}, 100), 3).offset, 48);
    assert.strictEqual(withQuery(withPage(page(["a"], {}, 100), 3), { view: "docs" }).offset, 0);
  });

  it("pageOf and pageCountOf read the window", () => {
    const data = page(["a"], { offset: 48 }, 50_000);
    assert.strictEqual(pageOf(data), 3);
    assert.strictEqual(pageCountOf(data), 2084);
  });

  it("dashPath names a page only past the first, and queryOfPath reads it back", () => {
    assert.strictEqual(dashPath(query()), "/dashboard");
    assert.strictEqual(dashPath(query({ page: 1 })), "/dashboard");
    assert.strictEqual(dashPath(query({ page: 3 })), "/dashboard?page=3");
    assert.strictEqual(dashPath(query({ page: 2 }), "json"), "/dashboard?page=2&format=json");
    assert.strictEqual(queryOfPath("/dashboard?view=docs&page=4").page, 4);
    assert.strictEqual(queryOfPath("/dashboard?page=0").page, 1);
    assert.strictEqual(queryOfPath("/dashboard?page=nope").page, 1);
  });

  it("dashPath keeps a non-default limit, and queryOfPath reads it back within bounds", () => {
    assert.strictEqual(dashPath(query({ limit: 24 })), "/dashboard");
    assert.strictEqual(dashPath(query({ limit: 10, page: 2 })), "/dashboard?limit=10&page=2");
    assert.strictEqual(queryOfPath("/dashboard?limit=10&page=2").limit, 10);
    assert.strictEqual(queryOfPath("/dashboard").limit, 24);
    assert.strictEqual(queryOfPath("/dashboard?limit=nope").limit, 24);
    assert.strictEqual(queryOfPath("/dashboard?limit=0").limit, 1);
    assert.strictEqual(queryOfPath("/dashboard?limit=9999").limit, 200);
  });
});

describe("answer cache", () => {
  beforeEach(() => {
    resetCache();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps the most recent answers and drops the least recently used", () => {
    for (let index = 0; index < CACHE_SIZE; index += 1) cachePut(`/q${index}`, page([]));
    cacheGet("/q0");
    cachePut("/extra", page([]));
    assert.isDefined(cacheGet("/q0"));
    assert.isUndefined(cacheGet("/q1"));
  });

  it("calls an answer stale after the window, or after a change", () => {
    vi.useFakeTimers();
    cachePut("/a", page([]));
    assert.isTrue(isFresh("/a"));
    vi.advanceTimersByTime(STALE_MS + 1);
    assert.isTrue(isStale(cacheGet("/a")!));
    cachePut("/b", page([]));
    evictAll();
    assert.isUndefined(cacheGet("/b"));
  });

  it("mutate patches entries and keeps them current; undefined drops them", () => {
    cachePut("/a", page(["a"]));
    cachePut("/b", page(["b"]));
    const before = currentEpoch();
    mutate((data) => (data.drafts[0]?.draftId === "a" ? { ...data, total: 9 } : undefined));
    assert.isAbove(currentEpoch(), before);
    assert.strictEqual(cacheGet("/a")?.data.total, 9);
    assert.isTrue(isFresh("/a"));
    assert.isUndefined(cacheGet("/b"));
  });

  it("claims a prefetch once until it is released", () => {
    assert.isTrue(claim("/a"));
    assert.isFalse(claim("/a"));
    release("/a");
    assert.isTrue(claim("/a"));
  });
});
