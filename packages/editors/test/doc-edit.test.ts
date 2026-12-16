import { assert, describe, it } from "@effect/vitest";

import { applyTextEdit, diffEdit, invertEdit, rebaseEdit, rebaseStack } from "../src/doc-edit.ts";

describe("diffEdit", () => {
  it("finds the smallest span that differs", () => {
    assert.deepStrictEqual(diffEdit("hello world", "hello brave world"), {
      pos: 6,
      before: "",
      after: "brave ",
    });
    assert.deepStrictEqual(diffEdit("abc", "aXc"), { pos: 1, before: "b", after: "X" });
    assert.deepStrictEqual(diffEdit("abc", "abc"), { pos: 3, before: "", after: "" });
    assert.deepStrictEqual(diffEdit("", "x"), { pos: 0, before: "", after: "x" });
  });

  it("round-trips through apply and invert", () => {
    for (const [prev, next] of [
      ["", "abc"],
      ["abc", ""],
      ["aaa", "aa"],
      ["one two", "one 2 two"],
      ["a<p>x</p>", "a<p>xy</p>"],
    ] as const) {
      const edit = diffEdit(prev, next);
      assert.strictEqual(applyTextEdit(prev, edit), next);
      assert.strictEqual(applyTextEdit(next, invertEdit(edit)), prev);
    }
  });
});

describe("applyTextEdit", () => {
  it("refuses when the text under the edit changed", () => {
    assert.isUndefined(applyTextEdit("xyz", { pos: 1, before: "q", after: "w" }));
    assert.isUndefined(applyTextEdit("x", { pos: 5, before: "q", after: "w" }));
  });
});

describe("rebaseEdit", () => {
  const remote = { pos: 5, before: "ab", after: "abcd" };

  it("leaves an edit in front of the remote change alone", () => {
    const edit = { pos: 1, before: "", after: "xy" };
    assert.deepStrictEqual(rebaseEdit(edit, remote, true), edit);
  });

  it("shifts an edit behind the remote change by its length delta", () => {
    assert.deepStrictEqual(rebaseEdit({ pos: 9, before: "", after: "z" }, remote, true), {
      pos: 11,
      before: "",
      after: "z",
    });
  });

  it("drops an edit that overlaps the remote change", () => {
    assert.isUndefined(rebaseEdit({ pos: 4, before: "", after: "xyz" }, remote, true));
    assert.isUndefined(rebaseEdit({ pos: 6, before: "q", after: "r" }, remote, true));
  });

  it("uses the side the document holds for the span", () => {
    const edit = { pos: 3, before: "wxyz", after: "" };
    assert.isUndefined(rebaseEdit(edit, remote, false));
    assert.deepStrictEqual(rebaseEdit(edit, remote, true), edit);
  });
});

describe("rebaseStack", () => {
  it("keeps the order and drops only the conflicting entries", () => {
    const stack = [
      { pos: 0, before: "", after: "a" },
      { pos: 5, before: "", after: "b" },
      { pos: 12, before: "", after: "c" },
    ];
    const moved = rebaseStack(stack, { pos: 4, before: "", after: "ZZ" }, true);
    assert.deepStrictEqual(moved, [
      { pos: 0, before: "", after: "a" },
      { pos: 7, before: "", after: "b" },
      { pos: 14, before: "", after: "c" },
    ]);
    assert.deepStrictEqual(rebaseStack(stack, { pos: 5, before: "q", after: "" }, true), [
      { pos: 0, before: "", after: "a" },
      { pos: 11, before: "", after: "c" },
    ]);
  });
});
