/**
 * The sheet as data, and the changes a person makes to it. A sheet lives in documents:
 * `meta/sheet` holds `{cols}` (the column names, `A` to `Z`) and `rows/<id>` holds one row,
 * `{pos, a, b, …}`, a cell per lowercase letter. A cell that starts with `=` is a formula.
 *
 * Every change is a `Patch`: the rows and columns as they were and as they become. A patch is
 * applied, written and undone alike: its inverse swaps the two sides, so undo is a command too.
 */
import { Option, Predicate, Schema } from "effect";
import {
  MAX_COLS,
  colName,
  isFormula,
  reshapeFormula,
  fillFormula,
  type Reshape,
} from "./formula.ts";

export const META_PATH = "meta/sheet";
export const ROWS_PREFIX = "rows";
export const rowPath = (id: string): string => `${ROWS_PREFIX}/${id}`;

/** A document body as the store keeps it. */
export type Data = Readonly<Record<string, unknown>>;

export const DEFAULT_COLS = 3;
export const MIN_ROWS = 20;
const MAX_ROWS = 5000;

export interface Row {
  readonly id: string;
  readonly pos: number;
  /** One text per column. */
  readonly cells: ReadonlyArray<string>;
  /** Formatting this editor does not edit: it comes back as it went. */
  readonly fmt?: Data;
}

export interface SheetState {
  readonly cols: number;
  /** In order: by `pos`, then by id. */
  readonly rows: ReadonlyArray<Row>;
}

const byPlace = (a: Row, b: Row): number =>
  a.pos - b.pos || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export const sorted = (rows: ReadonlyArray<Row>): ReadonlyArray<Row> => [...rows].sort(byPlace);

export const seedId = (index: number): string => `r${String(index + 1).padStart(4, "0")}`;

/** The rows of a sheet nobody has written: they exist on the page until the first edit. */
export const seedState = (cols = DEFAULT_COLS): SheetState => ({
  cols,
  rows: Array.from({ length: MIN_ROWS }, (_, index) => ({
    id: seedId(index),
    pos: index + 1,
    cells: Array.from({ length: cols }, () => ""),
  })),
});

// ---- documents

const letter = (index: number): string => String.fromCharCode(97 + index);

const Fmt = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Number, Schema.Boolean]),
);
const decodeFmt = Schema.decodeUnknownOption(Fmt);
const Cols = Schema.Struct({ cols: Schema.Array(Schema.String) });
const decodeCols = Schema.decodeUnknownOption(Cols);
const Cell = Schema.Union([Schema.String, Schema.Number]);
const decodeCell = Schema.decodeUnknownOption(Cell);

/** Colours in a format are `#rrggbb` only: anything else is dropped. */
const COLOR = /^#[0-9a-f]{6}$/iu;
const safeFmt = (value: unknown): Data | undefined => {
  const decoded = decodeFmt(value);
  if (Option.isNone(decoded)) {
    return undefined;
  }
  const clean = Object.fromEntries(
    Object.entries(decoded.value).filter(
      ([key, item]) =>
        !(key === "color" || key === "bg") || (typeof item === "string" && COLOR.test(item)),
    ),
  );
  return clean;
};

/** The number of columns that `meta/sheet` names. A wrong shape is the default. */
export const colsOf = (data: unknown): number => {
  const decoded = decodeCols(data);
  return Option.isNone(decoded)
    ? DEFAULT_COLS
    : Math.max(1, Math.min(MAX_COLS, decoded.value.cols.length));
};

/** One row of a document body. A body without a position is not a row. */
export const rowOf = (id: string, data: unknown, cols: number): Row | undefined => {
  if (!Predicate.isObject(data) || !Predicate.isNumber(Reflect.get(data, "pos"))) {
    return undefined;
  }
  const fmt = safeFmt(Reflect.get(data, "_fmt"));
  const cells = Array.from({ length: cols }, (_, index) => {
    const cell = decodeCell(Reflect.get(data, letter(index)));
    return Option.isNone(cell) ? "" : String(cell.value);
  });
  return {
    id,
    pos: Number(Reflect.get(data, "pos")),
    cells,
    ...(fmt === undefined || Object.keys(fmt).length === 0 ? {} : { fmt }),
  };
};

/** The body of a row. Every column has its key, and a cleared cell is `""`, never a missing key. */
export const rowData = (row: Row, cols: number): Data => ({
  pos: row.pos,
  ...Object.fromEntries(
    Array.from({ length: cols }, (_, index) => [letter(index), row.cells[index] ?? ""]),
  ),
  ...(row.fmt === undefined ? {} : { _fmt: row.fmt }),
});

export const metaData = (cols: number): Data => ({
  cols: Array.from({ length: cols }, (_, index) => colName(index)),
});

/** A sheet from a table of text, as a CSV gives it. Its rows get the ids a fresh sheet has. */
export const stateOfTable = (table: ReadonlyArray<ReadonlyArray<string>>): SheetState => {
  const cols = Math.max(1, Math.min(MAX_COLS, ...table.map((line) => line.length)));
  return {
    cols,
    rows: table.map((line, index) => ({
      id: seedId(index),
      pos: index + 1,
      cells: Array.from({ length: cols }, (_, at) => line[at] ?? ""),
    })),
  };
};

/** The sheet as a table of text. */
export const tableOf = (state: SheetState): ReadonlyArray<ReadonlyArray<string>> =>
  state.rows.map((row) => Array.from({ length: state.cols }, (_, index) => row.cells[index] ?? ""));

/**
 * Build the sheet from the documents the store holds, keyed by path. A store with no row shows
 * `fallback` (empty rows when there is none) until the first edit writes it.
 */
export const stateFromDocs = (
  docs: ReadonlyMap<string, Data>,
  fallback?: SheetState,
): SheetState => {
  const cols = colsOf(docs.get(META_PATH));
  const rows: Array<Row> = [];
  for (const [path, data] of docs) {
    if (path.startsWith(`${ROWS_PREFIX}/`)) {
      const row = rowOf(path.slice(ROWS_PREFIX.length + 1), data, cols);
      if (row !== undefined) {
        rows.push(row);
      }
    }
  }
  return rows.length === 0 ? (fallback ?? seedState(cols)) : { cols, rows: sorted(rows) };
};

// ---- patches

export interface RowChange {
  readonly id: string;
  readonly before: Row | undefined;
  readonly after: Row | undefined;
}

export interface Patch {
  readonly cols?: { readonly before: number; readonly after: number };
  readonly rows: ReadonlyArray<RowChange>;
}

export const invert = (patch: Patch): Patch => ({
  ...(patch.cols === undefined
    ? {}
    : { cols: { before: patch.cols.after, after: patch.cols.before } }),
  rows: patch.rows.map((change) => ({ id: change.id, before: change.after, after: change.before })),
});

/**
 * Put a patch on the sheet as it is now. A change to a row keeps what others wrote to the cells
 * the patch did not touch, so an undo gives back my cells and no one else's.
 */
export const refit = (patch: Patch, state: SheetState): Patch => {
  if (patch.cols !== undefined) {
    // A change of width moves cells between columns: it is given back whole.
    return patch;
  }
  const now = new Map(state.rows.map((row) => [row.id, row]));
  return {
    rows: patch.rows.map((change): RowChange => {
      const here = now.get(change.id);
      const { before, after } = change;
      if (before === undefined || after === undefined || here === undefined) {
        return { id: change.id, before: here, after: change.after };
      }
      const cells = here.cells.map((cell, index) =>
        (before.cells[index] ?? "") === (after.cells[index] ?? "")
          ? cell
          : (after.cells[index] ?? ""),
      );
      return { id: change.id, before: here, after: { ...here, cells } };
    }),
  };
};

export const isEmptyPatch = (patch: Patch): boolean =>
  patch.cols === undefined && patch.rows.length === 0;

export const applyPatch = (state: SheetState, patch: Patch): SheetState => {
  const rows = new Map(state.rows.map((row) => [row.id, row]));
  for (const change of patch.rows) {
    if (change.after === undefined) {
      rows.delete(change.id);
    } else {
      rows.set(change.id, change.after);
    }
  }
  return { cols: patch.cols?.after ?? state.cols, rows: sorted([...rows.values()]) };
};

export interface Write {
  readonly path: string;
  /** The body, or `undefined` to delete the document. */
  readonly data: Data | undefined;
}

/** The documents a patch changes, as they become. Rows go at the width the sheet has after it. */
export const writesOf = (patch: Patch, cols: number): ReadonlyArray<Write> => [
  ...(patch.cols === undefined ? [] : [{ path: META_PATH, data: metaData(patch.cols.after) }]),
  ...patch.rows.map((change) => ({
    path: rowPath(change.id),
    data: change.after === undefined ? undefined : rowData(change.after, cols),
  })),
];

// ---- commands

const withCell = (row: Row, col: number, text: string, cols: number): Row => ({
  ...row,
  cells: Array.from({ length: cols }, (_, index) =>
    index === col ? text : (row.cells[index] ?? ""),
  ),
});

const patchRows = (rows: ReadonlyArray<RowChange>): Patch | undefined =>
  rows.length === 0 ? undefined : { rows };

export interface CellEdit {
  /** The place of the row in the sheet, from the top. */
  readonly row: number;
  readonly col: number;
  readonly text: string;
}

/** Set cells. A cell outside the sheet or already at that text is left out, and all of it is one patch. */
export const editCells = (state: SheetState, edits: ReadonlyArray<CellEdit>): Patch | undefined => {
  const next = new Map<string, RowChange>();
  for (const { row: index, col, text } of edits) {
    const base = state.rows[index];
    if (base === undefined || col < 0 || col >= state.cols) {
      continue;
    }
    const seen = next.get(base.id);
    const row = seen?.after ?? base;
    if ((row.cells[col] ?? "") !== text) {
      next.set(base.id, { id: base.id, before: base, after: withCell(row, col, text, state.cols) });
    }
  }
  return patchRows([...next.values()]);
};

/**
 * Copy the cell at `from` down to the rows after it, up to `to`. A formula moves with its row, but
 * a `$` part stays: `=A1*$B$1` filled one row down is `=A2*$B$1`.
 */
export const fillDown = (
  state: SheetState,
  cols: ReadonlyArray<number>,
  from: number,
  to: number,
): Patch | undefined => {
  const source = state.rows[from];
  if (source === undefined || to <= from) {
    return undefined;
  }
  const edits: Array<CellEdit> = [];
  for (const col of cols) {
    const text = source.cells[col] ?? "";
    for (let index = from + 1; index <= Math.min(to, state.rows.length - 1); index += 1) {
      edits.push({
        row: index,
        col,
        text: isFormula(text) ? fillFormula(text, index - from, 0) : text,
      });
    }
  }
  return editCells(state, edits);
};

/** A new empty row at the end. */
export const addRow = (state: SheetState, id: string): Patch | undefined => {
  if (state.rows.length >= MAX_ROWS) {
    return undefined;
  }
  const last = state.rows[state.rows.length - 1];
  const row: Row = {
    id,
    pos: (last?.pos ?? 0) + 1,
    cells: Array.from({ length: state.cols }, () => ""),
  };
  return { rows: [{ id, before: undefined, after: row }] };
};

/** Every formula of the sheet follows a row or column that goes. */
const reshaped = (
  state: SheetState,
  op: Reshape,
  edit: (row: Row) => Row | undefined,
): ReadonlyArray<RowChange> =>
  state.rows.flatMap((row) => {
    const moved = edit(row);
    const next: Row | undefined =
      moved === undefined
        ? undefined
        : { ...moved, cells: moved.cells.map((cell) => reshapeFormula(cell, op)) };
    return next === undefined || next === row ? [] : [{ id: row.id, before: row, after: next }];
  });

/** Delete the row, as long as one is left. */
export const deleteRow = (state: SheetState, rowId: string): Patch | undefined => {
  const index = state.rows.findIndex((row) => row.id === rowId);
  if (index < 0 || state.rows.length <= 1) {
    return undefined;
  }
  const op: Reshape = { kind: "deleteRow", at: index };
  const changes = state.rows.flatMap((row): ReadonlyArray<RowChange> => {
    if (row.id === rowId) {
      return [{ id: row.id, before: row, after: undefined }];
    }
    const cells = row.cells.map((cell) => reshapeFormula(cell, op));
    return cells.some((cell, at) => cell !== row.cells[at])
      ? [{ id: row.id, before: row, after: { ...row, cells } }]
      : [];
  });
  return patchRows(changes);
};

/** A new empty column at the end, up to 26. */
export const addColumn = (state: SheetState): Patch | undefined =>
  state.cols >= MAX_COLS
    ? undefined
    : { cols: { before: state.cols, after: state.cols + 1 }, rows: [] };

/** Delete a column, as long as one is left. The columns after it move left. */
export const deleteColumn = (state: SheetState, col: number): Patch | undefined => {
  if (col < 0 || col >= state.cols || state.cols <= 1) {
    return undefined;
  }
  const op: Reshape = { kind: "deleteCol", at: col };
  const changes = reshaped(state, op, (row) => ({
    ...row,
    cells: row.cells.filter((_, index) => index !== col),
  }));
  return { cols: { before: state.cols, after: state.cols - 1 }, rows: changes };
};

/** Replace the whole sheet with the rows of a CSV. */
export const importRows = (
  state: SheetState,
  table: ReadonlyArray<ReadonlyArray<string>>,
  newId: (index: number) => string,
): Patch | undefined => {
  const width = Math.max(...table.map((row) => row.length));
  if (table.length === 0 || width > MAX_COLS || table.length > MAX_ROWS) {
    return undefined;
  }
  const fresh: ReadonlyArray<RowChange> = table.map((cells, index) => {
    const id = newId(index);
    const after: Row = {
      id,
      pos: index + 1,
      cells: Array.from({ length: width }, (_, at) => cells[at] ?? ""),
    };
    return { id, before: undefined, after };
  });
  const gone: ReadonlyArray<RowChange> = state.rows.map((row) => ({
    id: row.id,
    before: row,
    after: undefined,
  }));
  return { cols: { before: state.cols, after: width }, rows: [...gone, ...fresh] };
};

// ---- history

export interface History {
  readonly undo: ReadonlyArray<Patch>;
  readonly redo: ReadonlyArray<Patch>;
}

export const EMPTY_HISTORY: History = { undo: [], redo: [] };
const HISTORY_LIMIT = 200;

/** A new change: it can be undone, and what was undone can no longer be redone. */
export const recorded = (history: History, patch: Patch): History => ({
  undo: [...history.undo, patch].slice(-HISTORY_LIMIT),
  redo: [],
});

/** The patch that undoes the last change, and the history after it. */
export const undone = (history: History): { patch: Patch; history: History } | undefined => {
  const last = history.undo[history.undo.length - 1];
  return last === undefined
    ? undefined
    : {
        patch: invert(last),
        history: { undo: history.undo.slice(0, -1), redo: [...history.redo, last] },
      };
};

export const redone = (history: History): { patch: Patch; history: History } | undefined => {
  const last = history.redo[history.redo.length - 1];
  return last === undefined
    ? undefined
    : {
        patch: last,
        history: { undo: [...history.undo, last], redo: history.redo.slice(0, -1) },
      };
};

// ---- three-way merge

const sameValue = (a: unknown, b: unknown): boolean => {
  if (Predicate.isObject(a) && Predicate.isObject(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    return [...keys].every((key) => sameValue(Reflect.get(a, key), Reflect.get(b, key)));
  }
  return Object.is(a, b);
};

/** A body with its empty cells left out: a missing cell and `""` are the same cell. */
const canonical = (data: Data | undefined): Data | undefined =>
  data === undefined
    ? undefined
    : Object.fromEntries(Object.entries(data).filter(([, value]) => value !== ""));

export const sameData = (a: Data | undefined, b: Data | undefined): boolean =>
  sameValue(canonical(a), canonical(b));

export type Merge =
  | { readonly kind: "clean"; readonly data: Data | undefined }
  | { readonly kind: "conflict" };

/**
 * Take what someone else wrote into what I changed. `before` is the body I started from, `mine`
 * what I want and `theirs` what is there now. A cell only one side changed takes that side. A cell
 * both changed to different values, or a row one side deleted and the other changed, is a conflict.
 */
export const mergeThreeWay = (
  before: Data | undefined,
  mine: Data | undefined,
  theirs: Data | undefined,
): Merge => {
  if (sameData(mine, theirs) || sameData(before, theirs)) {
    return { kind: "clean", data: mine };
  }
  if (sameData(before, mine)) {
    return { kind: "clean", data: theirs };
  }
  const b = canonical(before);
  const m = canonical(mine);
  const t = canonical(theirs);
  if (b === undefined || m === undefined || t === undefined) {
    return { kind: "conflict" };
  }
  const merged: Record<string, unknown> = {};
  for (const key of new Set([...Object.keys(b), ...Object.keys(m), ...Object.keys(t)])) {
    const [x, y, z] = [b[key], m[key], t[key]];
    const value =
      sameValue(y, z) || sameValue(x, z) ? y : sameValue(x, y) ? z : Symbol.for("conflict");
    if (value === Symbol.for("conflict")) {
      return { kind: "conflict" };
    }
    if (value !== undefined) {
      merged[key] = value;
    }
  }
  return { kind: "clean", data: merged };
};
