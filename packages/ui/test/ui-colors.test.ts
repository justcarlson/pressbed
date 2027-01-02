import { assert, describe, it } from "@effect/vitest";
import { colorsIn, excess } from "../../../scripts/check-ui-colors.ts";

describe("raw color check", () => {
  it("finds hex and rgb literals", () => {
    const source = "a { color: #FFF; border-color: #1d1c19; background: rgba(0, 0, 0, .4) }";
    assert.deepStrictEqual(colorsIn(source), ["#fff", "#1d1c19", "rgba(0,0,0,.4)"]);
  });

  it("ignores comments, entities, anchors, members and computed colors", () => {
    const source = [
      "// see #255",
      "/*",
      " * and #123",
      " */",
      "&#039; url(#fade) href='#add' this.#bad /#cab",
      "`rgb(${r}, ${g}, ${b})` rgb(var(--ink))",
    ].join("\n");
    assert.deepStrictEqual(colorsIn(source), []);
  });

  it("reports only what the baseline does not allow", () => {
    const allowed = { "a.css": { "#fff": 1 } };
    assert.deepStrictEqual(excess(allowed, allowed), []);
    assert.deepStrictEqual(excess({ "a.css": { "#fff": 2, "#000": 1 }, "b.css": {} }, allowed), [
      "a.css: #fff (1)",
      "a.css: #000 (1)",
    ]);
  });
});
