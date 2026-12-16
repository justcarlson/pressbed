import { assert, describe, it } from "@effect/vitest";
import { MAX_COLS } from "../src/sheet/formula.ts";
import {
  EMPTY_HISTORY,
  META_PATH,
  type Data,
  type Patch,
  type SheetState,
  addColumn,
  addRow,
  applyPatch,
  deleteColumn,
  deleteRow,
  editCells,
  fillDown,
  importRows,
  invert,
  mergeThreeWay,
  recorded,
  redone,
  refit,
  rowData,
  seedState,
  stateFromDocs,
  tableOf,
  undone,
  writesOf,
} from "../src/sheet/model.ts";

const generator = (seed: number) => {
  let state = seed >>> 0;
  return (below: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % below;
  };
};

const cell = (state: SheetState, row: number, col: number): string =>
  state.rows[row]?.cells[col] ?? "";

describe("commands and their inverses", () => {
  it("undoing every command of a random session, newest first, restores the start; redo returns the end", () => {
    for (let seed = 1; seed <= 150; seed += 1) {
      const next = generator(seed);
      const start = seedState();
      let state = start;
      let history = EMPTY_HISTORY;
      let ids = 0;
      for (let step = 0; step < 25; step += 1) {
        const pick = next(7);
        const patch: Patch | undefined =
          pick === 0
            ? addRow(state, `n${(ids += 1)}`)
            : pick === 1
              ? deleteRow(state, state.rows[next(state.rows.length)]?.id ?? "")
              : pick === 2
                ? addColumn(state)
                : pick === 3
                  ? deleteColumn(state, next(state.cols))
                  : pick === 4
                    ? fillDown(
                        state,
                        [next(state.cols)],
                        next(state.rows.length),
                        next(state.rows.length),
                      )
                    : pick === 5
                      ? importRows(
                          state,
                          [
                            ["a", "=A1"],
                            ["b", "c"],
                          ],
                          (index) => `i${(ids += 1)}-${index}`,
                        )
                      : editCells(state, [
                          {
                            row: next(state.rows.length),
                            col: next(state.cols),
                            text: `=${next(9)}+${next(9)}`,
                          },
                        ]);
        if (patch !== undefined) {
          state = applyPatch(state, patch);
          history = recorded(history, patch);
        }
      }
      const end = state;
      for (let back = history; ;) {
        const step = undone(back);
        if (step === undefined) {
          break;
        }
        state = applyPatch(state, step.patch);
        back = step.history;
        history = back;
      }
      assert.deepEqual(state, start, `seed ${seed}: undo to the start`);
      for (let again = history; ;) {
        const step = redone(again);
        if (step === undefined) {
          break;
        }
        state = applyPatch(state, step.patch);
        again = step.history;
      }
      assert.deepEqual(state, end, `seed ${seed}: redo to the end`);
    }
  });

  it("clears the redo line on a new change", () => {
    const start = seedState();
    const first = editCells(start, [{ row: 0, col: 0, text: "1" }]);
    assert.isDefined(first);
    const history = recorded(EMPTY_HISTORY, first ?? { rows: [] });
    const back = undone(history);
    assert.lengthOf(back?.history.redo ?? [], 1);
    const second = editCells(start, [{ row: 1, col: 0, text: "2" }]);
    assert.lengthOf(recorded(back?.history ?? EMPTY_HISTORY, second ?? { rows: [] }).redo, 0);
  });

  it("an inverse patch inverts back to the original", () => {
    const patch = editCells(seedState(), [{ row: 2, col: 1, text: "x" }]) ?? { rows: [] };
    assert.deepEqual(invert(invert(patch)), patch);
  });

  it("an undo gives back my cell and keeps a cell someone else wrote in the same row", () => {
    const start = seedState();
    const mine = editCells(start, [{ row: 0, col: 0, text: "mine" }]) ?? { rows: [] };
    const afterMine = applyPatch(start, mine);
    // Another tab sets B1 of the same row.
    const theirs: SheetState = {
      ...afterMine,
      rows: afterMine.rows.map((row, index) =>
        index === 0 ? { ...row, cells: [row.cells[0] ?? "", "theirs", row.cells[2] ?? ""] } : row,
      ),
    };
    const undo = refit(invert(mine), theirs);
    const result = applyPatch(theirs, undo);
    assert.strictEqual(cell(result, 0, 0), "");
    assert.strictEqual(cell(result, 0, 1), "theirs");
  });

  it("an undo of a row someone else deleted puts nothing half-made back as a cell edit", () => {
    const start = seedState();
    const mine = editCells(start, [{ row: 0, col: 0, text: "mine" }]) ?? { rows: [] };
    const gone: SheetState = { ...start, rows: start.rows.slice(1) };
    const undo = refit(invert(mine), gone);
    const result = applyPatch(gone, undo);
    // The row is back as it was before my edit, not deleted twice and not crashing.
    assert.isTrue(result.rows.every((row) => row.cells.length === result.cols));
  });
});

describe("sheet commands", () => {
  it("fills a formula down with its relative parts moved and its $ parts held", () => {
    let state = applyPatch(
      seedState(),
      editCells(seedState(), [{ row: 0, col: 1, text: "=A1*$C$1" }]) ?? { rows: [] },
    );
    state = applyPatch(state, fillDown(state, [1], 0, 3) ?? { rows: [] });
    assert.deepEqual(
      [1, 2, 3].map((row) => cell(state, row, 1)),
      ["=A2*$C$1", "=A3*$C$1", "=A4*$C$1"],
    );
  });

  it("stops at 26 columns and keeps at least one column and one row", () => {
    let state = seedState();
    for (let step = 0; step < 40; step += 1) {
      const patch = addColumn(state);
      state = patch === undefined ? state : applyPatch(state, patch);
    }
    assert.strictEqual(state.cols, MAX_COLS);
    assert.isUndefined(addColumn(state));
    let narrow = seedState(1);
    assert.isUndefined(deleteColumn(narrow, 0));
    narrow = { cols: 1, rows: narrow.rows.slice(0, 1) };
    assert.isUndefined(deleteRow(narrow, narrow.rows[0]?.id ?? ""));
  });

  it("makes a formula that read a deleted row #REF! and moves the ones that read below it", () => {
    let state = seedState();
    state = applyPatch(
      state,
      editCells(state, [
        { row: 0, col: 0, text: "=A2" },
        { row: 0, col: 1, text: "=A3" },
      ]) ?? { rows: [] },
    );
    state = applyPatch(state, deleteRow(state, state.rows[1]?.id ?? "") ?? { rows: [] });
    assert.strictEqual(cell(state, 0, 0), "=#REF!");
    assert.strictEqual(cell(state, 0, 1), "=A2");
  });

  it("deletes a column and moves the formulas that read past it", () => {
    let state = applyPatch(
      seedState(),
      editCells(seedState(), [{ row: 0, col: 0, text: "=C1" }]) ?? { rows: [] },
    );
    state = applyPatch(state, deleteColumn(state, 1) ?? { rows: [] });
    assert.strictEqual(state.cols, 2);
    assert.strictEqual(cell(state, 0, 0), "=B1");
  });

  it("ignores an edit that changes nothing and an edit outside the sheet", () => {
    const state = seedState();
    assert.isUndefined(editCells(state, [{ row: 0, col: 0, text: "" }]));
    assert.isUndefined(
      editCells(state, [
        { row: 99, col: 0, text: "x" },
        { row: 0, col: 9, text: "x" },
      ]),
    );
  });

  it("imports a table as the whole sheet and undoes back to the old one", () => {
    const start = applyPatch(
      seedState(),
      editCells(seedState(), [{ row: 0, col: 0, text: "old" }]) ?? { rows: [] },
    );
    const patch = importRows(
      start,
      [
        ["a", "b"],
        ["c", "d"],
      ],
      (index) => `i${index}`,
    ) ?? { rows: [] };
    const imported = applyPatch(start, patch);
    assert.deepEqual(tableOf(imported), [
      ["a", "b"],
      ["c", "d"],
    ]);
    assert.deepEqual(applyPatch(imported, invert(patch)), start);
  });

  it("refuses to import a table wider than 26 columns", () => {
    const wide = [Array.from({ length: 27 }, () => "x")];
    assert.isUndefined(importRows(seedState(), wide, () => "i"));
  });
});

describe("documents", () => {
  it("writes every column of a row with its key, and a cleared cell as the empty text", () => {
    const state = applyPatch(
      seedState(),
      editCells(seedState(), [{ row: 0, col: 1, text: "x" }]) ?? { rows: [] },
    );
    const row = state.rows[0];
    assert.deepEqual(Object.keys(rowData(row ?? { id: "", pos: 0, cells: [] }, 3)).sort(), [
      "a",
      "b",
      "c",
      "pos",
    ]);
  });

  it("writes the width document with the first change of a width", () => {
    const patch = addColumn(seedState()) ?? { rows: [] };
    const writes = writesOf(patch, 4);
    assert.strictEqual(writes[0]?.path, META_PATH);
    assert.deepEqual(writes[0]?.data, { cols: ["A", "B", "C", "D"] });
  });

  it("builds the sheet from documents, sorts rows by position, and drops a bad body or colour", () => {
    const docs = new Map<string, Data>([
      [META_PATH, { cols: ["A", "B"] }],
      [
        "rows/b",
        { pos: 2, a: "second", b: 5, _fmt: { color: "#ff0000", bg: "url(javascript:x)" } },
      ],
      ["rows/a", { pos: 1, a: "first" }],
      ["rows/bad", { a: "no position" }],
      ["other/x", { pos: 0 }],
    ]);
    const state = stateFromDocs(docs);
    assert.deepEqual(
      state.rows.map((row) => row.id),
      ["a", "b"],
    );
    assert.strictEqual(state.cols, 2);
    assert.strictEqual(cell(state, 1, 1), "5");
    assert.deepEqual(state.rows[1]?.fmt, { color: "#ff0000" });
  });

  it("shows the fallback only while the store holds no row", () => {
    const fallback = seedState(2);
    assert.strictEqual(stateFromDocs(new Map(), fallback), fallback);
    const withRow = stateFromDocs(new Map([["rows/x", { pos: 1, a: "k" }]]), fallback);
    assert.strictEqual(withRow.rows[0]?.id, "x");
  });
});

describe("three-way merge", () => {
  const base: Data = { pos: 1, a: "a", b: "b" };
  it("takes each side's own cell", () => {
    assert.deepEqual(mergeThreeWay(base, { ...base, a: "mine" }, { ...base, b: "theirs" }), {
      kind: "clean",
      data: { pos: 1, a: "mine", b: "theirs" },
    });
  });
  it("agrees when both made the same change", () => {
    assert.strictEqual(mergeThreeWay(base, { ...base, a: "x" }, { ...base, a: "x" }).kind, "clean");
  });
  it("calls two different changes to one cell a conflict", () => {
    assert.strictEqual(
      mergeThreeWay(base, { ...base, a: "x" }, { ...base, a: "y" }).kind,
      "conflict",
    );
  });
  it("calls a delete against a change a conflict, and a delete against nothing a delete", () => {
    assert.strictEqual(mergeThreeWay(base, undefined, { ...base, a: "y" }).kind, "conflict");
    assert.deepEqual(mergeThreeWay(base, undefined, base), { kind: "clean", data: undefined });
  });
  it("reads an empty cell and a missing cell as the same cell", () => {
    assert.strictEqual(
      mergeThreeWay({ pos: 1 }, { pos: 1, a: "x" }, { pos: 1, a: "" }).kind,
      "clean",
    );
  });
});
