import { assert, describe, it } from "@effect/vitest";
import {
  type CellValue,
  displayValue,
  evaluateSheet,
  fillFormula,
  isCellError,
  reshapeFormula,
} from "../src/sheet/formula.ts";

const calc = (...cells: ReadonlyArray<string>): ReadonlyArray<CellValue> =>
  evaluateSheet([cells])[0] ?? [];

const code = (value: CellValue | undefined): string | undefined =>
  value !== undefined && isCellError(value) ? value.error : undefined;

/** A small seeded generator, so a failing case can be replayed. */
const generator = (seed: number) => {
  let state = seed >>> 0;
  return (below: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % below;
  };
};

describe("formulas", () => {
  it("does the arithmetic with the usual order and a right-leaning power", () => {
    assert.deepEqual(
      calc("=1+2*3", "=(1+2)*3", "=2^3^2", "=-2^2", "=10/4-1"),
      [7, 9, 512, -4, 1.5],
    );
  });

  it("compares and chooses with IF", () => {
    assert.deepEqual(calc("=1<2", "=2<=1", '=IF(3>2,"yes","no")', "=1=1", "=1<>1"), [
      true,
      false,
      "yes",
      true,
      false,
    ]);
  });

  it("sums, averages and counts over ranges and plain arguments", () => {
    const sheet = evaluateSheet([
      ["1", "2", "x"],
      ["4", "", "=SUM(A1:B2)"],
      ["=AVG(A1:B2)", "=COUNT(A1:C2)", "=COUNTA(A1:C2)"],
    ]);
    assert.strictEqual(sheet[1]?.[2], 7);
    assert.strictEqual(displayValue(sheet[2]?.[0] ?? ""), "2.33333333333");
    assert.strictEqual(sheet[2]?.[1], 4);
    assert.strictEqual(sheet[2]?.[2], 5);
    assert.deepEqual(
      calc("=MIN(4,2,8)", "=MAX(4,2,8)", "=ABS(-3)", "=ROUND(2.567,2)", "=AVERAGE(2,4)"),
      [2, 8, 3, 2.57, 3],
    );
  });

  it("shows float noise as the clean number and still compares it equal", () => {
    const [sum, same] = calc("=0.1+0.2", "=0.1+0.2=0.3");
    assert.strictEqual(displayValue(sum ?? ""), "0.3");
    assert.strictEqual(same, true);
  });

  it("keeps full precision between cells, so a tiny number survives a later multiply", () => {
    const out = calc("=1e-10", "=A1*1e10");
    assert.strictEqual(out[0], 1e-10);
    assert.strictEqual(displayValue(out[0] ?? ""), "1e-10");
    assert.strictEqual(out[1], 1);
  });

  it("joins text with CONCAT, over arguments and ranges", () => {
    const sheet = evaluateSheet([
      ["x", "7", "=CONCAT(A1:B1)", '=CONCAT("a","b",1)', "=CONCAT(A1,#)", "=CONCAT(1/0,A1)"],
    ]);
    assert.strictEqual(sheet[0]?.[2], "x7");
    assert.strictEqual(sheet[0]?.[3], "ab1");
    assert.isTrue(isCellError(sheet[0]?.[4] ?? ""));
    assert.strictEqual(code(sheet[0]?.[5]), "#DIV/0!");
  });

  it("gives a named error, never a throw, for broken input", () => {
    const out = calc("=1/0", "=1+", "=NOPE(1)", "=A", "=SUM(", "=AA1");
    assert.strictEqual(code(out[0]), "#DIV/0!");
    assert.strictEqual(code(out[1]), "#ERR!");
    assert.strictEqual(code(out[2]), "#NAME?");
    assert.isTrue(out.slice(3).every(isCellError));
  });

  it("marks a cell that reads itself, and every reader of it, #CYCLE!", () => {
    const sheet = evaluateSheet([["=A1"], ["=B1"], ["=C1+1"]]);
    assert.strictEqual(code(sheet[0]?.[0]), "#CYCLE!");
    const loop = evaluateSheet([["=B1", "=C1", "=A1", "=A1+1", "5"]]);
    assert.deepEqual((loop[0] ?? []).slice(0, 4).map(code), [
      "#CYCLE!",
      "#CYCLE!",
      "#CYCLE!",
      "#CYCLE!",
    ]);
    assert.strictEqual(loop[0]?.[4], 5);
  });

  it("stops a very long chain instead of overflowing the stack", () => {
    const chain = Array.from({ length: 2000 }, (_, row) => [row === 0 ? "1" : `=A${row}+1`]);
    const out = evaluateSheet(chain);
    assert.strictEqual(out.length, 2000);
    // Either it settles or it says why it could not: never an exception.
    assert.isTrue(out.every((row) => row.length === 1));
  });

  it("answers #ERR!, never a stack overflow, for deeply nested input", () => {
    const depth = 20_000;
    const cases = [
      `=${"(".repeat(depth)}1${")".repeat(depth)}`,
      `=${"IF(1,".repeat(depth)}1${",0)".repeat(depth)}`,
      `=${"-".repeat(depth)}1`,
      `=${"2^".repeat(depth)}1`,
      `=${"ABS(".repeat(depth)}1${")".repeat(depth)}`,
      `=1${"+1".repeat(depth)}`,
    ];
    const out = calc(...cases);
    assert.strictEqual(out.length, cases.length);
    assert.isTrue(out.slice(0, 5).every((value) => code(value) === "#ERR!"));
    // A sensible nesting still works.
    assert.deepEqual(calc(`=${"(".repeat(40)}1${")".repeat(40)}`, `=${"-".repeat(6)}2`), [1, 2]);
  });

  it("answers #ERR!, not a stack overflow, for aggregates nested across many cells", () => {
    // Each cell nests 120 SUMs and reads the next one: 1 320 levels of calls in all.
    const raw = Array.from({ length: 11 }, (_, i) => [
      `=${"SUM(".repeat(120)}A${i + 2}${")".repeat(120)}`,
    ]);
    raw.push(["1"]);
    const out = evaluateSheet(raw);
    assert.strictEqual(out.length, 12);
    assert.strictEqual(code(out[0]?.[0]), "#ERR!");
    assert.strictEqual(out[11]?.[0], 1);
  });

  it("finds the least and greatest of a very large range without spreading it", () => {
    const rows = 150_000;
    const raw = Array.from({ length: rows }, (_, row) => [String(row), ""]);
    raw[0] = ["0", "=MIN(A1:A150000)"];
    raw[1] = ["1", "=MAX(A1:A150000)"];
    const out = evaluateSheet(raw);
    assert.strictEqual(out[0]?.[1], 0);
    assert.strictEqual(out[1]?.[1], rows - 1);
  });

  it("clamps a range to the rows the sheet has, so a huge range costs nothing", () => {
    const started = Date.now();
    const out = evaluateSheet([
      ["1", "=SUM(A1:A9999999)"],
      ["2", "=COUNT(A1:A9999999)"],
    ]);
    assert.strictEqual(out[0]?.[1], 3);
    assert.strictEqual(out[1]?.[1], 2);
    assert.isBelow(Date.now() - started, 1000);
  });

  it("reads text that holds a formula-looking prefix as text", () => {
    assert.deepEqual(calc("=", "'=1+1", "hello"), ["=", "'=1+1", "hello"]);
  });

  it("evaluates random expression sheets without throwing", () => {
    for (let seed = 1; seed <= 200; seed += 1) {
      const next = generator(seed);
      const pieces = [
        "A1",
        "B2",
        "$C$3",
        "1",
        "2.5",
        "SUM(",
        ")",
        "+",
        "-",
        "*",
        "/",
        "^",
        ",",
        ":",
        '"s"',
        "IF(",
        "<",
        ">=",
        "(",
        "Z1",
      ];
      const cell = (): string =>
        `=${Array.from({ length: next(8) + 1 }, () => pieces[next(pieces.length)] ?? "").join("")}`;
      const raw = Array.from({ length: 4 }, () => Array.from({ length: 4 }, cell));
      const out = evaluateSheet(raw);
      assert.strictEqual(out.length, 4, `seed ${seed}`);
    }
  });
});

describe("fill and reshape", () => {
  it("moves a relative reference and keeps a $ anchor", () => {
    assert.strictEqual(fillFormula("=A1*$B$1", 1, 0), "=A2*$B$1");
    assert.strictEqual(fillFormula("=$A1+A$1", 2, 3), "=$A3+D$1");
    assert.strictEqual(fillFormula("=SUM(A1:B2)", 1, 1), "=SUM(B2:C3)");
    assert.strictEqual(fillFormula("=SUM($A$1:B2)", 3, 0), "=SUM($A$1:B5)");
  });

  it("leaves quoted text alone and a reference pushed off the sheet is #REF!", () => {
    assert.strictEqual(fillFormula('=IF(A1>1,"A1",A1)', 1, 0), '=IF(A2>1,"A1",A2)');
    assert.strictEqual(fillFormula("=A1", -1, 0), "=#REF!");
    assert.strictEqual(fillFormula("=Z1", 0, 1), "=#REF!");
  });

  it("is the identity at zero distance, and a fill there and back returns the formula", () => {
    for (let seed = 1; seed <= 100; seed += 1) {
      const next = generator(seed);
      const ref = (): string =>
        `${next(2) === 0 ? "$" : ""}${String.fromCharCode(65 + next(10))}${next(2) === 0 ? "$" : ""}${next(20) + 11}`;
      const formula = `=${ref()}+${ref()}*SUM(${ref()}:${ref()})`;
      assert.strictEqual(fillFormula(formula, 0, 0), formula);
      const d = next(5) + 1;
      assert.strictEqual(fillFormula(fillFormula(formula, d, 0), -d, 0), formula, formula);
    }
  });

  it("follows an inserted row or column, anchors included", () => {
    assert.strictEqual(reshapeFormula("=A2+$A$3", { kind: "insertRow", at: 1 }), "=A3+$A$4");
    assert.strictEqual(reshapeFormula("=B1", { kind: "insertCol", at: 0 }), "=C1");
    assert.strictEqual(reshapeFormula("=A1", { kind: "insertRow", at: 5 }), "=A1");
  });

  it("makes a deleted cell #REF! and shrinks a range", () => {
    assert.strictEqual(reshapeFormula("=A2", { kind: "deleteRow", at: 1 }), "=#REF!");
    assert.strictEqual(reshapeFormula("=A3", { kind: "deleteRow", at: 1 }), "=A2");
    assert.strictEqual(reshapeFormula("=SUM(A1:A4)", { kind: "deleteRow", at: 1 }), "=SUM(A1:A3)");
    assert.strictEqual(reshapeFormula("=C1", { kind: "deleteCol", at: 1 }), "=B1");
  });
});
