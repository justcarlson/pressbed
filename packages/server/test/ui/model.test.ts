/** Pure dashboard helpers: snippet decoding, the relevance sort and dashboard links. */
import { assert, describe, it } from "@effect/vitest";
import {
  dashPath,
  groupDrafts,
  humanSize,
  mediaPill,
  normalizeDashboard,
  queryOf,
  relativeAge,
  snippetParts,
} from "../../src/ui/model.ts";
import { withQuery } from "../../src/ui/state.ts";

const base = normalizeDashboard({ view: "active" });

describe("snippetParts", () => {
  it("decodes entities once, with &amp; last", () => {
    assert.deepStrictEqual(snippetParts("a &lt;b&gt; &quot;c&quot; &#x27;d&#x27; &amp;lt;"), [
      { text: `a <b> "c" 'd' &lt;`, mark: false },
    ]);
  });

  it("keeps marks and decodes their text", () => {
    assert.deepStrictEqual(snippetParts("x <mark>R&amp;D</mark> y"), [
      { text: "x ", mark: false },
      { text: "R&D", mark: true },
      { text: " y", mark: false },
    ]);
  });

  it("shows raw markup as plain text and does not decode it", () => {
    assert.deepStrictEqual(snippetParts("<b>&lt;</b>"), [{ text: "<b>&lt;</b>", mark: false }]);
  });
});

describe("relevance sort", () => {
  it("a new search ranks by relevance after the default sort", () => {
    const next = withQuery(base, { q: "plan" });
    assert.strictEqual(next.sort, "relevance");
    assert.strictEqual(dashPath(queryOf(next)), "/dashboard?q=plan");
  });

  it("a new search keeps a sort the person chose", () => {
    const titled = withQuery(base, { sort: "title", direction: "asc" });
    assert.strictEqual(withQuery(titled, { q: "plan" }).sort, "title");
  });

  it("a cleared search falls back to updated", () => {
    const searched = withQuery(base, { q: "plan" });
    const cleared = withQuery(searched, { q: "" });
    assert.strictEqual(cleared.sort, "updated");
    assert.strictEqual(dashPath(queryOf(cleared)), "/dashboard");
  });

  it("dashPath sends sort=updated with a search", () => {
    const next = withQuery(withQuery(base, { q: "plan" }), { sort: "updated" });
    assert.strictEqual(dashPath(queryOf(next)), "/dashboard?q=plan&sort=updated");
  });

  it("relevance without a search reads as updated", () => {
    assert.strictEqual(normalizeDashboard({ view: "active", sort: "relevance" }).sort, "updated");
    assert.strictEqual(normalizeDashboard({ view: "active", q: "plan" }).sort, "relevance");
  });
});

describe("card helpers", () => {
  it("humanSize keeps bytes, KB and MB apart", () => {
    assert.strictEqual(humanSize(80), "80 B");
    assert.strictEqual(humanSize(2048), "2.0 KB");
    assert.strictEqual(humanSize(3 * 1024 * 1024), "3.0 MB");
  });

  it("relativeAge counts minutes, hours and days, then falls back to a date", () => {
    const now = Date.parse("2026-12-12T12:00:00Z");
    assert.strictEqual(relativeAge("2026-12-12T11:59:40Z", now), "now");
    assert.strictEqual(relativeAge("2026-12-12T11:57:00Z", now), "3m");
    assert.strictEqual(relativeAge("2026-12-12T09:00:00Z", now), "3h");
    assert.strictEqual(relativeAge("2026-12-10T12:00:00Z", now), "2d");
    assert.strictEqual(relativeAge("not a date", now), "");
  });

  it("mediaPill joins the resolution and the length", () => {
    assert.strictEqual(
      mediaPill({ width: 1920, height: 1080, durationSeconds: 172 }),
      "1080p 2:52",
    );
    assert.strictEqual(mediaPill({ width: 1600, height: 900, durationSeconds: 0 }), "900p");
    assert.strictEqual(mediaPill({ width: 0, height: 0, durationSeconds: 3725 }), "1:02:05");
    assert.strictEqual(mediaPill({ width: 0, height: 0, durationSeconds: 0 }), "");
  });
});

describe("groupDrafts", () => {
  const now = Date.parse("2026-12-12T12:00:00Z");
  const at = (id: string, updatedAt: string) => ({
    ...normalizeDashboard({ view: "active", drafts: [{ draftId: id, updatedAt }] }).drafts[0]!,
  });

  it("keeps the requested order across date groups for Oldest and Largest", () => {
    const oldestFirst = [
      at("old", "2026-01-01T00:00:00Z"),
      at("mid", "2026-12-01T00:00:00Z"),
      at("new", "2026-12-12T08:00:00Z"),
    ];
    const order = (list: typeof oldestFirst) =>
      groupDrafts(list, "time", now).flatMap((group) => group.drafts.map((d) => d.draftId));
    assert.deepStrictEqual(order(oldestFirst), ["old", "mid", "new"]);
    // A size order shuffles the dates: the order stays, and the keys stay unique.
    const bySize = [
      oldestFirst[2]!,
      oldestFirst[0]!,
      oldestFirst[1]!,
      at("again", "2026-12-12T09:00:00Z"),
    ];
    assert.deepStrictEqual(order(bySize), ["new", "old", "mid", "again"]);
    const keys = groupDrafts(bySize, "time", now).map((group) => group.key);
    assert.strictEqual(new Set(keys).size, keys.length);
  });
});
