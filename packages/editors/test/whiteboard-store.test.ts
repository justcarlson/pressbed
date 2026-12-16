import { assert, describe, it } from "@effect/vitest";
import { Effect, Predicate } from "effect";
import { boardDbFrom } from "../src/whiteboard/bridge.ts";
import {
  UNDO_CAP,
  addCommand,
  deleteCommand,
  patchCommand,
  record,
  stepBack,
  stepForward,
  EMPTY_HISTORY,
} from "../src/whiteboard/commands.ts";
import { type BoardStore, makeBoardStore } from "../src/whiteboard/store.ts";
import type { Shape } from "../src/whiteboard/shapes.ts";
import { makeFakeBoard } from "./support/board-db.ts";

const SEED = {
  api: { kind: "box", x: 0, y: 0, text: "API", extra: "keep me" },
  db: { kind: "box", x: 320, y: 0, text: "DB" },
  link: { kind: "arrow", from: "db", to: "api" },
  other: { kind: "arrow", from: "api", to: "db" },
  lone: { kind: "note", x: 0, y: 400, text: "Lone" },
};

/** The `text` of a node shape's data, or an empty string. */
const textOf = (data: unknown): string =>
  Predicate.hasProperty(data, "text") && typeof data.text === "string" ? data.text : "";

/** A field of a document's data, or an empty string. */
const fieldOf = (data: unknown, name: string): string => {
  const value: unknown = Predicate.hasProperty(data, name) ? Reflect.get(data, name) : undefined;
  return typeof value === "string" ? value : "";
};

const tick = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

/** Wait until every write has landed. */
const settle = (store: BoardStore) =>
  Effect.gen(function* () {
    for (let index = 0; index < 200 && store.pending() > 0; index += 1) {
      yield* tick;
    }
    assert.strictEqual(store.pending(), 0);
  });

const open = (seed: Readonly<Record<string, object>> = SEED, canEdit = true) =>
  Effect.gen(function* () {
    const board = makeFakeBoard(seed, canEdit);
    const store = makeBoardStore(boardDbFrom(board.db, board.user), {
      canEdit,
      run: (effect) => void Effect.runFork(effect),
    });
    assert.isTrue(yield* store.refresh);
    return { board, store };
  });

const at = (store: BoardStore, id: string): Shape | undefined => store.shapes().get(id);
const xOf = (store: BoardStore, id: string): unknown => {
  const data = at(store, id)?.data;
  return data !== undefined && "x" in data ? data.x : undefined;
};

describe("board store: a person's write stays on screen", () => {
  it.effect(
    "keeps a moved shape where it is while the write is in flight and the list is older",
    () =>
      Effect.gen(function* () {
        const { board, store } = yield* open();
        const older = board.snapshot();
        const release = board.hold();
        const command = patchCommand(store.shapes(), "lone", { x: 500, y: 450 });
        assert.isTrue(store.dispatch(command ?? { forward: [], inverse: [] }));
        assert.strictEqual(xOf(store, "lone"), 500);
        // The poll answers with the copy from before the move, twice, in flight and after.
        board.serveOlder(older);
        yield* store.refresh;
        assert.strictEqual(xOf(store, "lone"), 500);
        release();
        yield* settle(store);
        assert.strictEqual(xOf(store, "lone"), 500);
        yield* store.refresh;
        assert.strictEqual(xOf(store, "lone"), 500);
        board.fresh();
        yield* store.refresh;
        assert.strictEqual(xOf(store, "lone"), 500);
        assert.deepStrictEqual(board.doc("lone")?.data, {
          kind: "note",
          x: 500,
          y: 450,
          text: "Lone",
        });
      }),
  );

  it.effect("writes with the revision it read, then the revision the last write gave", () =>
    Effect.gen(function* () {
      const { board, store } = yield* open();
      const first = patchCommand(store.shapes(), "lone", { x: 10 });
      store.dispatch(first ?? { forward: [], inverse: [] });
      const second = patchCommand(store.shapes(), "lone", { x: 20 });
      store.dispatch(second ?? { forward: [], inverse: [] });
      yield* settle(store);
      const updates = board.log.filter((entry) => entry.op === "update");
      assert.deepStrictEqual(
        updates.map((entry) => entry.ifMatch),
        [1, 2],
      );
      assert.strictEqual(xOf(store, "lone"), 20);
    }),
  );

  it.effect("sends writes to different documents without waiting for each other", () =>
    Effect.gen(function* () {
      const { board, store } = yield* open();
      const release = board.hold();
      store.dispatch(
        patchCommand(store.shapes(), "lone", { x: 1 }) ?? { forward: [], inverse: [] },
      );
      store.dispatch(patchCommand(store.shapes(), "api", { x: 2 }) ?? { forward: [], inverse: [] });
      assert.strictEqual(store.pending(), 2);
      release();
      yield* settle(store);
      assert.deepStrictEqual(
        board.log
          .filter((entry) => entry.op === "update")
          .map((entry) => entry.ifMatch)
          .sort(),
        [1, 1],
      );
    }),
  );

  it.effect("rebases a write on the revision another person made, keeping their other fields", () =>
    Effect.gen(function* () {
      const { board, store } = yield* open();
      // Somebody renames the note after this page read it.
      board.remote("lone", { text: "Renamed" });
      store.dispatch(
        patchCommand(store.shapes(), "lone", { x: 70 }) ?? { forward: [], inverse: [] },
      );
      yield* settle(store);
      assert.deepStrictEqual(board.doc("lone")?.data, {
        kind: "note",
        x: 70,
        y: 400,
        text: "Renamed",
      });
      assert.deepStrictEqual(
        board.log.filter((entry) => entry.op === "update").map((entry) => entry.ifMatch),
        [1, 2],
      );
      assert.strictEqual(textOf(at(store, "lone")?.data), "Renamed");
    }),
  );

  it.effect(
    "shows another person's edit of a field this page did not touch, under a pending move",
    () =>
      Effect.gen(function* () {
        const { board, store } = yield* open();
        const release = board.hold();
        store.dispatch(
          patchCommand(store.shapes(), "lone", { x: 900 }) ?? { forward: [], inverse: [] },
        );
        board.remote("lone", { text: "Theirs" });
        yield* store.refresh;
        const data = at(store, "lone")?.data;
        assert.deepStrictEqual(data && "text" in data ? [data.x, data.text] : [], [900, "Theirs"]);
        release();
        yield* settle(store);
      }),
  );

  it.effect("drops a shape that another person deleted", () =>
    Effect.gen(function* () {
      const { board, store } = yield* open();
      board.erase("lone");
      yield* store.refresh;
      assert.isUndefined(at(store, "lone"));
    }),
  );
});

describe("board store: who may edit", () => {
  it.effect("refuses every write, undo and redo when the person may not edit", () =>
    Effect.gen(function* () {
      const { board, store } = yield* open(SEED, false);
      assert.isFalse(store.canEdit());
      const move = patchCommand(store.shapes(), "lone", { x: 5 }) ?? { forward: [], inverse: [] };
      assert.isFalse(store.dispatch(move));
      assert.isFalse(store.dispatch(addCommand("new1", { kind: "note", x: 0, y: 0, text: "" })));
      assert.isFalse(store.dispatch(deleteCommand(store.shapes(), "lone") ?? move));
      assert.isFalse(store.undo());
      assert.isFalse(store.redo());
      yield* tick;
      assert.strictEqual(store.pending(), 0);
      assert.deepStrictEqual(
        board.log.filter((entry) => entry.op !== "list" && entry.op !== "get"),
        [],
      );
      assert.strictEqual(xOf(store, "lone"), 0);
    }),
  );
});

describe("board commands", () => {
  it.effect(
    "deletes a shape with every arrow that starts or ends at it, and undo brings all back exactly",
    () =>
      Effect.gen(function* () {
        const { board, store } = yield* open();
        const before = board.snapshot();
        const command = deleteCommand(store.shapes(), "api", store.raws());
        assert.isDefined(command);
        store.dispatch(command ?? { forward: [], inverse: [] });
        yield* settle(store);
        assert.deepStrictEqual([...store.shapes().keys()], ["db", "lone"]);
        assert.isUndefined(board.doc("api"));
        assert.isUndefined(board.doc("link"));
        assert.isUndefined(board.doc("other"));
        assert.isDefined(board.doc("lone"));
        assert.isTrue(store.undo());
        yield* settle(store);
        const after = board.snapshot();
        assert.deepStrictEqual(
          after.map((row) => [row.path, row.data]).sort(),
          before.map((row) => [row.path, row.data]).sort(),
        );
        // The field this editor does not know came back with its shape.
        assert.strictEqual(fieldOf(board.doc("api")?.data, "extra"), "keep me");
      }),
  );

  it.effect("undoing a delete brings back an edit whose write had not landed yet", () =>
    Effect.gen(function* () {
      const { board, store } = yield* open();
      const release = board.hold();
      const edit = patchCommand(store.shapes(), "api", { text: "Edited" });
      assert.isDefined(edit);
      store.dispatch(edit ?? { forward: [], inverse: [] });
      // The stored document still says "API"; the board already shows "Edited".
      assert.strictEqual(fieldOf(board.doc("api")?.data, "text"), "API");
      const command = deleteCommand(store.shapes(), "api", store.raws());
      const create = command?.inverse.find(
        (change) => change.op === "create" && change.id === "api",
      );
      assert.strictEqual(
        fieldOf(create && "raw" in create ? create.raw : undefined, "text"),
        "Edited",
      );
      assert.strictEqual(
        fieldOf(create && "raw" in create ? create.raw : undefined, "extra"),
        "keep me",
      );
      store.dispatch(command ?? { forward: [], inverse: [] });
      release();
      yield* settle(store);
      assert.isUndefined(board.doc("api"));
      assert.isTrue(store.undo());
      yield* settle(store);
      assert.strictEqual(fieldOf(board.doc("api")?.data, "text"), "Edited");
      assert.strictEqual(fieldOf(board.doc("api")?.data, "extra"), "keep me");
    }),
  );

  it.effect("removes arrows before the shapes and makes shapes before the arrows", () =>
    Effect.gen(function* () {
      const { store } = yield* open();
      const command = deleteCommand(store.shapes(), "db");
      assert.deepStrictEqual(
        command?.forward.map((change) => change.id),
        ["link", "other", "db"],
      );
      assert.deepStrictEqual(
        command?.inverse.map((change) => change.id),
        ["db", "link", "other"],
      );
    }),
  );

  it.effect("leaves an unrelated arrow and every other shape alone", () =>
    Effect.gen(function* () {
      const { store } = yield* open({
        a: { kind: "box", x: 0, y: 0, text: "a" },
        b: { kind: "box", x: 300, y: 0, text: "b" },
        c: { kind: "box", x: 600, y: 0, text: "c" },
        ab: { kind: "arrow", from: "a", to: "b" },
        bc: { kind: "arrow", from: "b", to: "c" },
      });
      store.dispatch(deleteCommand(store.shapes(), "a") ?? { forward: [], inverse: [] });
      assert.deepStrictEqual([...store.shapes().keys()], ["b", "bc", "c"]);
      yield* settle(store);
    }),
  );

  it("undoes and redoes a recolour of a shape that had no fill, back to its default", () => {
    const shapes = new Map<string, Shape>([
      ["n", { id: "n", data: { kind: "note", x: 0, y: 0, text: "" } }],
    ]);
    const command = patchCommand(shapes, "n", { fill: "green" });
    assert.deepStrictEqual(command?.inverse, [{ op: "patch", id: "n", patch: { fill: "yellow" } }]);
    assert.isUndefined(patchCommand(shapes, "n", { fill: "yellow" }));
    assert.isUndefined(patchCommand(shapes, "missing", { x: 1 }));
  });

  it("keeps the last 50 commands and clears redo on a new one", () => {
    let history = EMPTY_HISTORY;
    for (let index = 0; index < UNDO_CAP + 10; index += 1) {
      history = record(history, {
        forward: [{ op: "remove", id: `f${index}` }],
        inverse: [{ op: "remove", id: `i${index}` }],
      });
    }
    assert.strictEqual(history.undo.length, UNDO_CAP);
    assert.deepStrictEqual(history.undo[0]?.inverse, [{ op: "remove", id: "i10" }]);
    const back = stepBack(history);
    assert.deepStrictEqual(back?.run, [{ op: "remove", id: `i${UNDO_CAP + 9}` }]);
    assert.strictEqual(back?.history.redo.length, 1);
    const again = stepForward(back?.history ?? EMPTY_HISTORY);
    assert.deepStrictEqual(again?.run, [{ op: "remove", id: `f${UNDO_CAP + 9}` }]);
    const fresh = record(back?.history ?? EMPTY_HISTORY, { forward: [], inverse: [] });
    assert.strictEqual(fresh.redo.length, 0);
    assert.isUndefined(stepBack(EMPTY_HISTORY));
    assert.isUndefined(stepForward(EMPTY_HISTORY));
  });

  it.effect("restores a moved, resized, recoloured and edited shape step by step", () =>
    Effect.gen(function* () {
      const { board, store } = yield* open();
      const steps = [{ x: 40 }, { w: 220, h: 90 }, { fill: "pink" as const }, { text: "Changed" }];
      for (const patch of steps) {
        store.dispatch(patchCommand(store.shapes(), "lone", patch) ?? { forward: [], inverse: [] });
      }
      yield* settle(store);
      for (let index = 0; index < steps.length; index += 1) {
        assert.isTrue(store.undo());
      }
      yield* settle(store);
      const data = board.doc("lone")?.data as Record<string, unknown>;
      assert.deepStrictEqual([data.x, data.text], [0, "Lone"]);
      assert.isFalse(store.undo());
      for (let index = 0; index < steps.length; index += 1) {
        assert.isTrue(store.redo());
      }
      yield* settle(store);
      assert.strictEqual(textOf(board.doc("lone")?.data), "Changed");
    }),
  );
});
