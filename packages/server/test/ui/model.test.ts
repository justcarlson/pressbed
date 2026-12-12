/** Pure dashboard helpers: snippet decoding, the relevance sort and dashboard links. */
import { assert, describe, it } from "@effect/vitest";
import { dashPath, normalizeDashboard, queryOf, snippetParts } from "../../src/ui/model.ts";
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
