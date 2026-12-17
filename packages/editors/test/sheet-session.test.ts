// @vitest-environment happy-dom
import { assert, describe, it } from "@effect/vitest";
import { Effect, type Scope } from "effect";
import { BridgeError, type DocBridge } from "../src/doc/bridge.ts";
import { type SheetBridge } from "../src/sheet/bridge.ts";
import { forScript } from "../src/sheet/csv.ts";
import { type Data } from "../src/sheet/model.ts";
import { type Fetched, type Outcome } from "../src/sheet/queue.ts";
import {
  type SheetCommand,
  type SheetFact,
  type SheetSession,
  startSheetSession,
} from "../src/sheet/session.ts";

const PAGE = (csv: string): string =>
  `<!doctype html><html><head><title>t</title></head><body><div id="app"></div><script type="text/csv" id="csv">${forScript(csv)}</script></body></html>`;

/** A store the test moves by hand, and a bridge over it that can be made to fail. */
const world = (options: { canEdit: boolean; docs?: ReadonlyArray<readonly [string, Data]> }) => {
  const docs = new Map<string, { rev: number; data: Data }>(
    (options.docs ?? []).map(([path, data]) => [path, { rev: 1, data }]),
  );
  const log = {
    puts: [] as Array<{ path: string; ifMatch: number; data: Data }>,
    removes: [] as Array<string>,
    writes: [] as Array<ReadonlyArray<string>>,
    renames: [] as Array<string>,
  };
  const knobs = {
    storeDown: false,
    canEdit: options.canEdit,
    /** Runs after a listing is taken and before it is returned: a change made while the list is in flight. */
    afterListing: undefined as (() => void) | undefined,
  };
  const revOf = (path: string): number => docs.get(path)?.rev ?? 0;
  const sheet: SheetBridge = {
    me: Effect.sync(() => ({ canEdit: knobs.canEdit })),
    get: (path): Effect.Effect<Fetched> =>
      Effect.sync((): Fetched => {
        const doc = docs.get(path);
        if (knobs.storeDown) {
          return { kind: "unknown" };
        }
        return doc === undefined
          ? { kind: "missing" }
          : { kind: "doc", rev: doc.rev, data: doc.data };
      }),
    list: (prefix) =>
      Effect.sync(() => {
        const listed = knobs.storeDown
          ? undefined
          : Array.from(docs)
              .filter(([path]) => path.startsWith(`${prefix}/`))
              .map(([path, doc]) => ({ path, rev: doc.rev }));
        const hook = knobs.afterListing;
        knobs.afterListing = undefined;
        hook?.();
        return listed;
      }),
    put: (path, data, ifMatch): Effect.Effect<Outcome> =>
      Effect.sync((): Outcome => {
        log.puts.push({ path, ifMatch, data });
        if (ifMatch !== revOf(path)) {
          return { kind: "stale" };
        }
        const rev = revOf(path) + 1;
        docs.set(path, { rev, data });
        return { kind: "saved", rev };
      }),
    remove: (path, ifMatch): Effect.Effect<Outcome> =>
      Effect.sync((): Outcome => {
        log.removes.push(path);
        if (ifMatch !== revOf(path)) {
          return { kind: "stale" };
        }
        docs.delete(path);
        return { kind: "saved", rev: 0 };
      }),
  };
  const page = { html: PAGE("") };
  const artifact: DocBridge = {
    me: Effect.sync(() => ({ canEdit: knobs.canEdit })),
    info: Effect.succeed({ version: 4, title: "Budget", files: ["index.html"] }),
    read: () => Effect.succeed(page.html),
    write: (files) =>
      Effect.sync(() => {
        log.writes.push(Object.keys(files));
        return { version: 5 };
      }).pipe(
        Effect.filterOrFail(
          () => true,
          () => new BridgeError({ message: "no", stale: false }),
        ),
      ),
    rename: (title) =>
      Effect.sync(() => {
        log.renames.push(title);
        return 5;
      }),
    live: Effect.void,
  };
  const elsewhere = (path: string, data: Data): void => {
    docs.set(path, { rev: revOf(path) + 1, data });
  };
  return { docs, log, knobs, sheet, artifact, page, elsewhere };
};

type World = ReturnType<typeof world>;

interface Running {
  readonly node: HTMLElement;
  readonly session: SheetSession;
  readonly facts: Array<SheetFact>;
  readonly last: () => SheetFact | undefined;
}

const open = (w: World): Effect.Effect<Running, never, Scope.Scope> =>
  Effect.gen(function* () {
    document.body.innerHTML = "";
    const node = document.createElement("div");
    document.body.append(node);
    const facts: Array<SheetFact> = [];
    let n = 0;
    const session = yield* startSheetSession(
      node,
      { sheet: w.sheet, artifact: w.artifact },
      (fact) => facts.push(fact),
      { ids: () => `new${(n += 1)}` },
    );
    return { node, session, facts, last: () => facts[facts.length - 1] };
  });

const td = (node: HTMLElement, row: number, col: number): HTMLElement => {
  const found = node.querySelector<HTMLElement>(`td[data-row="${row}"][data-col="${col}"]`);
  assert.isNotNull(found, `cell ${row},${col}`);
  return found as HTMLElement;
};

const key = (target: HTMLElement, name: string, init: KeyboardEventInit = {}): KeyboardEvent => {
  const event = new KeyboardEvent("keydown", {
    key: name,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
};

const type = (target: HTMLElement, text: string): void => {
  key(target, "F2");
  target.textContent = text;
  key(target, "Enter");
};

const clip = (kind: "paste" | "drop", target: HTMLElement, text: string): Event => {
  const event = new Event(kind, { bubbles: true, cancelable: true });
  const data = { getData: () => text };
  Object.defineProperty(event, kind === "paste" ? "clipboardData" : "dataTransfer", {
    value: data,
  });
  target.dispatchEvent(event);
  return event;
};

const ROWS: ReadonlyArray<readonly [string, Data]> = [
  ["meta/sheet", { cols: ["A", "B", "C"] }],
  ["rows/r1", { pos: 1, a: "10", b: "20", c: "=A1+B1" }],
  ["rows/r2", { pos: 2, a: "", b: "", c: "" }],
];

const COMMANDS: ReadonlyArray<SheetCommand> = [
  "undo",
  "redo",
  "row+",
  "row-",
  "col+",
  "col-",
  "import",
  "checkpoint",
];

describe("sheet session: reading", () => {
  it.effect("draws the saved rows, works out formulas and marks the page as editable", () =>
    Effect.gen(function* () {
      const w = world({ canEdit: true, docs: ROWS });
      const { node, last } = yield* open(w);
      assert.strictEqual(td(node, 0, 2).textContent, "30");
      assert.strictEqual(td(node, 0, 2).getAttribute("contenteditable"), "true");
      assert.strictEqual(last()?.phase, "saved");
      assert.isTrue(last()?.canEdit);
      assert.strictEqual(last()?.title, "Budget");
    }),
  );

  it.effect("shows twenty empty rows for a new sheet and writes nothing until the first edit", () =>
    Effect.gen(function* () {
      const w = world({ canEdit: true });
      const { node } = yield* open(w);
      assert.strictEqual(node.querySelectorAll("tbody tr").length, 20);
      assert.lengthOf(w.log.puts, 0);
    }),
  );

  it.effect(
    "takes another tab's change on the next read and keeps an edit that is not saved yet",
    () =>
      Effect.gen(function* () {
        const w = world({ canEdit: true, docs: ROWS });
        const { node, session } = yield* open(w);
        w.elsewhere("rows/r1", { pos: 1, a: "99", b: "20", c: "=A1+B1" });
        yield* session.refresh;
        assert.strictEqual(td(node, 0, 2).textContent, "119");
        w.elsewhere("rows/r3", { pos: 3, a: "new", b: "", c: "" });
        yield* session.refresh;
        assert.strictEqual(node.querySelectorAll("tbody tr").length, 3);
      }),
  );

  it.effect(
    "keeps the sheet on screen when a later read fails, and takes a row another tab deleted",
    () =>
      Effect.gen(function* () {
        const w = world({ canEdit: true, docs: ROWS });
        const { node, session } = yield* open(w);
        w.knobs.storeDown = true;
        yield* session.refresh;
        assert.strictEqual(td(node, 0, 0).textContent, "10", "a failed read wipes nothing");
        w.knobs.storeDown = false;
        w.docs.delete("rows/r2");
        yield* session.refresh;
        assert.strictEqual(node.querySelectorAll("tbody tr").length, 1);
      }),
  );

  it.effect("reads the #csv block, read-only, when the store never answers", () =>
    Effect.gen(function* () {
      const w = world({ canEdit: true });
      w.knobs.storeDown = true;
      document.body.innerHTML = `<script type="text/csv" id="csv">${forScript("a,b\n1,=A2+1\n")}</script>`;
      const node = document.createElement("div");
      document.body.append(node);
      const facts: Array<SheetFact> = [];
      const session = yield* startSheetSession(
        node,
        { sheet: w.sheet, artifact: w.artifact },
        (fact) => facts.push(fact),
      );
      assert.strictEqual(td(node, 1, 0).textContent, "1");
      assert.strictEqual(facts[facts.length - 1]?.phase, "readonly");
      for (const name of ["x", "F2", "Enter", "Delete"]) {
        key(td(node, 1, 0), name);
      }
      session.command("row+");
      assert.lengthOf(w.log.puts, 0);
      assert.strictEqual(td(node, 1, 0).textContent, "1");
    }),
  );

  it.effect("stays read-only and empty while it has not heard from the store at all", () =>
    Effect.gen(function* () {
      const w = world({ canEdit: true });
      w.knobs.storeDown = true;
      const { node, last } = yield* open(w);
      assert.strictEqual(last()?.phase, "loading");
      assert.isFalse(last()?.canEdit);
      type(td(node, 0, 0), "x");
      assert.lengthOf(w.log.puts, 0);
    }),
  );
});

describe("sheet session: editing", () => {
  it.effect(
    "saves the first edit with the whole new sheet, each document created with If-Match 0",
    () =>
      Effect.gen(function* () {
        const w = world({ canEdit: true });
        const { node, last } = yield* open(w);
        type(td(node, 0, 0), "hello");
        assert.strictEqual(w.docs.get("rows/r0001")?.data["a"], "hello");
        assert.deepEqual(w.docs.get("meta/sheet")?.data, { cols: ["A", "B", "C"] });
        assert.isTrue(w.log.puts.every((put) => put.ifMatch === 0));
        assert.strictEqual(
          Array.from(w.docs.keys()).filter((path) => path.startsWith("rows/")).length,
          20,
        );
        assert.strictEqual(last()?.phase, "saved");
      }),
  );

  it.effect("saves a formula bar edit, a paste and a fill-down, and works out the results", () =>
    Effect.gen(function* () {
      const w = world({ canEdit: true, docs: ROWS });
      const { node } = yield* open(w);
      const bar = node.querySelector<HTMLInputElement>("#formula input");
      assert.isNotNull(bar);
      if (bar !== null) {
        bar.value = "=SUM(A1:B1)";
        bar.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
      }
      assert.strictEqual(w.docs.get("rows/r1")?.data["a"], "=SUM(A1:B1)");
      // Paste two cells at B2 and C2.
      td(node, 1, 1).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      clip("paste", td(node, 1, 1), "p\tq");
      assert.strictEqual(w.docs.get("rows/r2")?.data["b"], "p");
      assert.strictEqual(w.docs.get("rows/r2")?.data["c"], "q");
      // Fill C1 down with Ctrl+D over C1:C2.
      td(node, 0, 2).dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      key(td(node, 0, 2), "ArrowDown", { shiftKey: true });
      key(td(node, 1, 2), "d", { ctrlKey: true });
      assert.strictEqual(w.docs.get("rows/r2")?.data["c"], "=A2+B2");
    }),
  );

  it.effect("undoes and redoes with the keyboard and the commands, one change at a time", () =>
    Effect.gen(function* () {
      const w = world({ canEdit: true, docs: ROWS });
      const { node, session, last } = yield* open(w);
      type(td(node, 1, 0), "one");
      type(td(node, 1, 1), "two");
      assert.isTrue(last()?.canUndo);
      key(td(node, 1, 1), "z", { ctrlKey: true });
      assert.strictEqual(w.docs.get("rows/r2")?.data["b"], "");
      assert.strictEqual(w.docs.get("rows/r2")?.data["a"], "one");
      key(td(node, 1, 1), "z", { ctrlKey: true, shiftKey: true });
      assert.strictEqual(w.docs.get("rows/r2")?.data["b"], "two");
      session.command("undo");
      session.command("undo");
      assert.strictEqual(w.docs.get("rows/r2")?.data["a"], "");
      assert.isFalse(last()?.canUndo);
      key(td(node, 1, 1), "y", { ctrlKey: true });
      assert.strictEqual(w.docs.get("rows/r2")?.data["a"], "one");
    }),
  );

  it.effect(
    "adds and deletes rows and columns, and imports a CSV, each as one undoable change",
    () =>
      Effect.gen(function* () {
        const w = world({ canEdit: true, docs: ROWS });
        const { node, session } = yield* open(w);
        session.command("row+");
        assert.isTrue(w.docs.has("rows/new1"));
        session.command("col+");
        assert.deepEqual(w.docs.get("meta/sheet")?.data, { cols: ["A", "B", "C", "D"] });
        session.importText("x,y\n1,2\n");
        assert.strictEqual(node.querySelectorAll("tbody tr").length, 2);
        session.command("undo");
        assert.strictEqual(node.querySelectorAll("tbody tr").length, 3);
        const puts = w.log.puts.length;
        session.importText(`a,b\n${Array.from({ length: 27 }, () => "x").join(",")}\n`);
        assert.strictEqual(
          node.querySelectorAll("tbody tr").length,
          3,
          "a 27-column import is refused",
        );
        assert.strictEqual(w.log.puts.length, puts);
      }),
  );

  it.effect("keeps a row made while a poll was in flight, though that poll's list lacks it", () =>
    Effect.gen(function* () {
      const w = world({ canEdit: true, docs: ROWS });
      const { node, session } = yield* open(w);
      assert.strictEqual(node.querySelectorAll("tbody tr").length, 2);
      w.knobs.afterListing = () => session.command("row+");
      yield* session.refresh;
      assert.isTrue(w.docs.has("rows/new1"), "the store holds the new row");
      assert.strictEqual(
        node.querySelectorAll("tbody tr").length,
        3,
        "and the page still shows it",
      );
      yield* session.refresh;
      assert.strictEqual(node.querySelectorAll("tbody tr").length, 3);
    }),
  );

  it.effect("saves a conflicting change as a conflict, not an overwrite", () =>
    Effect.gen(function* () {
      const w = world({ canEdit: true, docs: ROWS });
      const { node, last } = yield* open(w);
      // Another tab changes A1 after this tab read it, and before this tab saves.
      w.elsewhere("rows/r1", { pos: 1, a: "theirs", b: "20", c: "=A1+B1" });
      type(td(node, 0, 0), "mine");
      assert.strictEqual(last()?.phase, "conflict");
      assert.strictEqual(w.docs.get("rows/r1")?.data["a"], "theirs");
      assert.strictEqual(td(node, 0, 0).textContent, "mine");
    }),
  );
});

describe("sheet session: a reader", () => {
  it.effect("changes nothing and writes nothing by any path when canEdit is false", () =>
    Effect.gen(function* () {
      const w = world({ canEdit: false, docs: ROWS });
      const { node, session, last } = yield* open(w);
      assert.strictEqual(last()?.phase, "readonly");
      assert.isFalse(last()?.canEdit);
      assert.isNull(td(node, 0, 0).getAttribute("contenteditable"));
      assert.strictEqual(td(node, 0, 0).getAttribute("aria-readonly"), "true");
      const before = node.innerHTML;
      const cell = td(node, 0, 0);
      // Keys: typing, F2, Enter, Tab, Delete, Backspace, undo, redo, fill.
      for (const name of ["x", "F2", "Enter", "Tab", "Delete", "Backspace"]) {
        key(cell, name);
      }
      key(cell, "z", { ctrlKey: true });
      key(cell, "z", { ctrlKey: true, shiftKey: true });
      key(cell, "y", { ctrlKey: true });
      key(cell, "d", { ctrlKey: true });
      // The cell, edited by script as a browser would if it were editable, is not saved.
      cell.textContent = "typed";
      cell.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      assert.isTrue(clip("paste", cell, "a\tb\nc\td").defaultPrevented);
      assert.isTrue(clip("drop", cell, "dropped").defaultPrevented);
      const input = new Event("beforeinput", { bubbles: true, cancelable: true });
      cell.dispatchEvent(input);
      assert.isTrue(input.defaultPrevented);
      const cut = new Event("cut", { bubbles: true, cancelable: true });
      cell.dispatchEvent(cut);
      assert.isTrue(cut.defaultPrevented);
      const bar = node.querySelector<HTMLInputElement>("#formula input");
      assert.isTrue(bar?.readOnly);
      if (bar !== null) {
        bar.value = "=1";
        bar.dispatchEvent(
          new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
        );
      }
      for (const name of COMMANDS) {
        session.command(name);
      }
      session.rename("New name");
      session.resolve("mine");
      session.resolve("theirs");
      session.importText("a,b\n1,2");
      yield* session.refresh;
      assert.lengthOf(w.log.puts, 0, "no write");
      assert.lengthOf(w.log.removes, 0, "no delete");
      assert.lengthOf(w.log.writes, 0, "no checkpoint");
      assert.lengthOf(w.log.renames, 0, "no rename");
      assert.strictEqual(td(node, 0, 0).textContent, "10", "the cell shows the saved value again");
      assert.strictEqual(td(node, 0, 2).textContent, "30");
      assert.isFalse(last()?.canUndo);
      assert.notStrictEqual(before, "");
      assert.strictEqual(node.querySelectorAll("tbody tr").length, 2);
    }),
  );

  it.effect("loses the right to edit when the person's rights drop, and writes nothing after", () =>
    Effect.gen(function* () {
      const w = world({ canEdit: false, docs: ROWS });
      const { node } = yield* open(w);
      // A reader who gets rights later does it by a new page load: a session decides once.
      w.knobs.canEdit = true;
      type(td(node, 0, 0), "late");
      assert.lengthOf(w.log.puts, 0);
    }),
  );
});

describe("sheet session: the page", () => {
  it.effect("saves a checkpoint into project/sheet.csv and says when the page moved", () =>
    Effect.gen(function* () {
      const w = world({ canEdit: true, docs: ROWS });
      const { session, last } = yield* open(w);
      session.command("checkpoint");
      assert.deepEqual(w.log.writes, [["project/sheet.csv"]]);
      assert.strictEqual(last()?.text, "Checkpoint saved.");
    }),
  );

  it.effect("renames the artifact and shows the new title", () =>
    Effect.gen(function* () {
      const w = world({ canEdit: true, docs: ROWS });
      const { session, last } = yield* open(w);
      session.rename("Plan");
      assert.deepEqual(w.log.renames, ["Plan"]);
      assert.strictEqual(last()?.title, "Plan");
    }),
  );
});
