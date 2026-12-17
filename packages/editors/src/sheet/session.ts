/// <reference lib="dom" />
/**
 * One running `sheet` editor. The session owns the save queue, the history and the grid, and it
 * reports a short status to the page bar. Every change to the sheet goes through `dispatch`, and
 * `dispatch` writes nothing unless the person can edit, the sheet has loaded, and the sheet is
 * live. A page with no store reads its `#csv` data block and is read-only.
 */
import { Effect, Result, type Scope } from "effect";
import { type DocBridge } from "../doc/bridge.ts";
import { POLL } from "../session-core.ts";
import { type SheetBridge } from "./bridge.ts";
import { parseCsv, readStaticCsv, toCsv, writeStaticCsv } from "./csv.ts";
import { evaluateSheet } from "./formula.ts";
import { makeGrid, type GridHooks } from "./grid.ts";
import {
  EMPTY_HISTORY,
  META_PATH,
  ROWS_PREFIX,
  addColumn,
  addRow,
  applyPatch,
  deleteColumn,
  deleteRow,
  editCells,
  fillDown,
  importRows,
  isEmptyPatch,
  metaData,
  recorded,
  redone,
  refit,
  rowData,
  seedState,
  stateFromDocs,
  stateOfTable,
  tableOf,
  undone,
  writesOf,
  type History,
  type Patch,
  type SheetState,
} from "./model.ts";
import { makeSaveQueue } from "./queue.ts";

export type Phase = "loading" | "readonly" | "saved" | "saving" | "error" | "conflict";

export interface SheetFact {
  readonly kind: "status";
  readonly phase: Phase;
  readonly text: string;
  readonly canEdit: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly title: string;
}

export type SheetCommand =
  | "undo"
  | "redo"
  | "row+"
  | "row-"
  | "col+"
  | "col-"
  | "import"
  | "export"
  | "checkpoint";

export interface SheetSession {
  readonly command: (name: SheetCommand) => void;
  readonly rename: (title: string) => void;
  readonly resolve: (choice: "mine" | "theirs") => void;
  /** Replace the sheet with a CSV. Nothing happens when the sheet cannot be edited. */
  readonly importText: (text: string) => void;
  /** Read the store once and save what waits. The session runs this on a timer. */
  readonly refresh: Effect.Effect<void>;
}

export interface Bridges {
  readonly sheet: SheetBridge;
  readonly artifact: DocBridge;
}

export interface SessionOptions {
  /** An id for a new row. */
  readonly ids?: () => string;
}

const PAGE = "index.html";

const TEXT: Readonly<Record<Phase, string>> = {
  loading: "Loading…",
  readonly: "View only",
  saved: "Saved",
  saving: "Saving…",
  error: "Not saved. Trying again.",
  conflict: "Someone else changed the same cells.",
};

const freshId = (): string => `r${crypto.randomUUID().slice(0, 8)}`;

export const startSheetSession = (
  node: HTMLElement,
  bridges: Bridges,
  report: (fact: SheetFact) => void,
  options: SessionOptions = {},
): Effect.Effect<SheetSession, never, Scope.Scope> =>
  Effect.gen(function* () {
    const newId = options.ids ?? freshId;
    let canEdit = false;
    /** Counts every local change, so a read that began before one knows it may be out of date. */
    let changes = 0;
    let loaded = false;
    /** The sheet of a page with no store. */
    let fixed: SheetState | undefined;
    let history: History = EMPTY_HISTORY;
    let note = "";
    let title = "";
    let shown: SheetState = seedState();
    /** What the page's `#csv` holds: the sheet to show, and later to save, when the store is empty. */
    const snapshot = readStaticCsv(document);
    const fallback = snapshot === undefined ? undefined : stateOfTable(snapshot);

    const writable = (): boolean => canEdit && loaded && fixed === undefined;

    const compute = (docs: ReadonlyMap<string, Readonly<Record<string, unknown>>>): SheetState =>
      fixed ?? (loaded ? stateFromDocs(docs, fallback) : seedState());

    const phase = (queued: Phase): Phase => {
      if (!loaded) {
        return "loading";
      }
      return writable() ? queued : "readonly";
    };

    // `queue` and `redraw` need each other: the queue tells the page, the page asks the queue.
    const announce = (): void => {
      const now = phase(queue.status());
      report({
        kind: "status",
        phase: now,
        text: note === "" ? TEXT[now] : note,
        canEdit: writable(),
        canUndo: writable() && history.undo.length > 0,
        canRedo: writable() && history.redo.length > 0,
        title,
      });
    };

    const redraw = (): void => {
      shown = compute(queue.snapshot());
      const raw = tableOf(shown);
      grid.setEditable(writable());
      grid.render({ rows: shown.rows, cols: shown.cols, raw, values: evaluateSheet(raw) });
      if (fixed === undefined && loaded && document.getElementById("csv") !== null) {
        writeStaticCsv(document, raw);
      }
      announce();
    };

    const queue = makeSaveQueue({
      put: bridges.sheet.put,
      remove: bridges.sheet.remove,
      fetch: bridges.sheet.get,
      notify: () => redraw(),
    });

    /** The one place the sheet changes. */
    const dispatch = (patch: Patch | undefined, record: boolean): void => {
      if (!writable() || patch === undefined || isEmptyPatch(patch)) {
        return;
      }
      changes += 1;
      const before = shown;
      const next = applyPatch(before, patch);
      const unsaved = !queue.paths().some((path) => path.startsWith(`${ROWS_PREFIX}/`));
      // A sheet nobody has saved is written whole with its first change.
      const seeds = unsaved
        ? [
            { path: META_PATH, data: metaData(before.cols) },
            ...before.rows.map((row) => ({
              path: `${ROWS_PREFIX}/${row.id}`,
              data: rowData(row, before.cols),
            })),
          ]
        : [];
      note = "";
      if (record) {
        history = recorded(history, patch);
      }
      queue.stage([...seeds, ...writesOf(patch, next.cols)]);
      Effect.runFork(queue.flush);
    };

    const hooks: GridHooks = {
      edit: (edits) => dispatch(editCells(shown, edits), true),
      fill: (cols, from, to) => dispatch(fillDown(shown, cols, from, to), true),
      undo: () => stepBack(),
      redo: () => stepForward(),
      moved: () => undefined,
    };

    const stepBack = (): void => {
      const step = writable() ? undone(history) : undefined;
      if (step !== undefined) {
        history = step.history;
        dispatch(refit(step.patch, shown), false);
        announce();
      }
    };

    const stepForward = (): void => {
      const step = writable() ? redone(history) : undefined;
      if (step !== undefined) {
        history = step.history;
        dispatch(refit(step.patch, shown), false);
        announce();
      }
    };

    const grid = makeGrid(node, hooks);

    const importText = (text: string): void => {
      if (!writable()) {
        return;
      }
      const parsed = parseCsv(text);
      if (!parsed.ok) {
        note = parsed.message;
        announce();
        return;
      }
      dispatch(importRows(shown, parsed.rows, newId), true);
    };

    const picker = document.createElement("input");
    picker.type = "file";
    picker.accept = ".csv,text/csv";
    picker.hidden = true;
    picker.setAttribute("aria-hidden", "true");
    picker.addEventListener("change", () => {
      const file = picker.files?.item(0);
      picker.value = "";
      if (file === null || file === undefined || !writable()) {
        return;
      }
      Effect.runFork(
        Effect.tryPromise({ try: () => file.text(), catch: () => "unreadable" }).pipe(
          Effect.map(importText),
          Effect.orElseSucceed(() => {
            note = "The file could not be read.";
            announce();
          }),
        ),
      );
    });
    node.append(picker);

    const download = (): void => {
      // A file for another program: a text that starts like a formula gets a leading quote mark.
      const blob = new Blob([toCsv(tableOf(shown), { guard: true })], { type: "text/csv" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = "sheet.csv";
      link.click();
      URL.revokeObjectURL(url);
    };

    const checkpoint = Effect.gen(function* () {
      const info = yield* bridges.artifact.info;
      const page = yield* bridges.artifact.read(PAGE);
      if (info === undefined || page === undefined) {
        note = "The checkpoint was not saved.";
        return;
      }
      const copy = new DOMParser().parseFromString(page, "text/html");
      writeStaticCsv(copy, tableOf(shown));
      const result = yield* Effect.result(
        bridges.artifact.write(
          { [PAGE]: `<!doctype html>\n${copy.documentElement.outerHTML}\n` },
          { base: info.version },
        ),
      );
      if (Result.isSuccess(result)) {
        note = "Checkpoint saved.";
      } else {
        note = result.failure.stale
          ? "The page changed. Reload and try again."
          : "The checkpoint was not saved.";
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          announce();
        }),
      ),
    );

    const command = (name: SheetCommand): void => {
      const at = grid.active();
      const rowId = shown.rows[at.row]?.id;
      if (name === "export") {
        download();
      } else if (name === "import") {
        if (writable()) {
          picker.click();
        }
      } else if (name === "checkpoint") {
        if (writable()) {
          Effect.runFork(checkpoint);
        }
      } else if (name === "undo") {
        stepBack();
      } else if (name === "redo") {
        stepForward();
      } else if (name === "row+") {
        dispatch(addRow(shown, newId()), true);
      } else if (name === "row-") {
        dispatch(rowId === undefined ? undefined : deleteRow(shown, rowId), true);
      } else if (name === "col+") {
        dispatch(addColumn(shown), true);
      } else {
        dispatch(deleteColumn(shown, at.col), true);
      }
    };

    // ---- reading the store

    const refresh: Effect.Effect<void> = Effect.gen(function* () {
      const quiet = queue.status() === "saved";
      const changesBefore = changes;
      const listed = yield* bridges.sheet.list(ROWS_PREFIX);
      if (listed === undefined) {
        // The store did not answer. Keep what shows. A page with no store at all reads its data block.
        if (!loaded && fallback !== undefined) {
          fixed = fallback;
          loaded = true;
          redraw();
        }
        return;
      }
      queue.observe(META_PATH, yield* bridges.sheet.get(META_PATH));
      yield* Effect.forEach(
        listed.filter((doc) => queue.revOf(doc.path) !== doc.rev),
        (doc) =>
          bridges.sheet.get(doc.path).pipe(Effect.map((read) => queue.observe(doc.path, read))),
        { concurrency: 8, discard: true },
      );
      // A row this tab made while the list was on its way is not in that list, and is not gone.
      if (quiet && changes === changesBefore && queue.status() === "saved") {
        const here = new Set(listed.map((doc) => doc.path));
        for (const path of queue.paths()) {
          if (path.startsWith(`${ROWS_PREFIX}/`) && !here.has(path)) {
            queue.observe(path, { kind: "missing" });
          }
        }
      }
      yield* queue.flush;
      if (!loaded) {
        loaded = true;
        redraw();
      }
    });

    const me = yield* bridges.sheet.me;
    canEdit = me.canEdit;
    const info = yield* bridges.artifact.info;
    title = info?.title ?? "";
    redraw();
    yield* refresh;
    yield* Effect.sleep(POLL).pipe(Effect.andThen(refresh), Effect.forever, Effect.forkScoped);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        grid.destroy();
        picker.remove();
      }),
    );

    return {
      command,
      rename: (next) => {
        if (writable()) {
          Effect.runFork(
            bridges.artifact.rename(next).pipe(
              Effect.map((version) => {
                if (version !== undefined) {
                  title = next;
                }
                announce();
              }),
            ),
          );
        }
      },
      resolve: (choice) => {
        if (!writable()) {
          return;
        }
        changes += 1;
        if (choice === "theirs") {
          history = EMPTY_HISTORY;
        }
        Effect.runFork(queue.resolve(choice));
      },
      importText,
      refresh,
    };
  });
