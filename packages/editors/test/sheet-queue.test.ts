import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { type Data } from "../src/sheet/model.ts";
import { type Fetched, type Outcome, makeSaveQueue } from "../src/sheet/queue.ts";

/** A store with revisions. A write that does not carry the current revision is refused, as a 409 is. */
const store = () => {
  const docs = new Map<string, { rev: number; data: Data }>();
  const sent: Array<{
    readonly op: "put" | "remove";
    readonly path: string;
    readonly ifMatch: number;
  }> = [];
  const knobs = {
    failPuts: false,
    failFetch: false,
    beforePut: undefined as (() => void) | undefined,
  };
  const revOf = (path: string): number => docs.get(path)?.rev ?? 0;
  const env = {
    put: (path: string, data: Data, ifMatch: number): Effect.Effect<Outcome> =>
      Effect.sync(() => {
        sent.push({ op: "put", path, ifMatch });
        knobs.beforePut?.();
        knobs.beforePut = undefined;
        if (knobs.failPuts) {
          return { kind: "failed" };
        }
        if (ifMatch !== revOf(path)) {
          return { kind: "stale" };
        }
        const rev = revOf(path) + 1;
        docs.set(path, { rev, data });
        return { kind: "saved", rev };
      }),
    remove: (path: string, ifMatch: number): Effect.Effect<Outcome> =>
      Effect.sync(() => {
        sent.push({ op: "remove", path, ifMatch });
        if (ifMatch !== revOf(path)) {
          return { kind: "stale" };
        }
        docs.delete(path);
        return { kind: "saved", rev: 0 };
      }),
    fetch: (path: string): Effect.Effect<Fetched> =>
      Effect.sync(() => {
        const doc = docs.get(path);
        if (knobs.failFetch) {
          return { kind: "unknown" };
        }
        return doc === undefined
          ? { kind: "missing" }
          : { kind: "doc", rev: doc.rev, data: doc.data };
      }),
    notify: () => undefined,
  };
  /** Someone else writes the document. */
  const elsewhere = (path: string, data: Data): void => {
    docs.set(path, { rev: revOf(path) + 1, data });
  };
  return { docs, sent, knobs, env, elsewhere };
};

const ROW = "rows/r1";

describe("save queue", () => {
  it.effect("creates a document with If-Match 0, then updates it with the revision it got", () =>
    Effect.gen(function* () {
      const s = store();
      const queue = makeSaveQueue(s.env);
      queue.stage([{ path: ROW, data: { pos: 1, a: "x" } }]);
      yield* queue.flush;
      queue.stage([{ path: ROW, data: { pos: 1, a: "y" } }]);
      yield* queue.flush;
      assert.deepEqual(
        s.sent.map((call) => call.ifMatch),
        [0, 1],
      );
      assert.deepEqual(s.docs.get(ROW)?.data, { pos: 1, a: "y" });
      assert.strictEqual(queue.status(), "saved");
    }),
  );

  it.effect(
    "merges a stale save over cells the other writer did not touch, without losing either",
    () =>
      Effect.gen(function* () {
        const s = store();
        s.elsewhere(ROW, { pos: 1, a: "", b: "" });
        const queue = makeSaveQueue(s.env);
        queue.observe(ROW, { kind: "doc", rev: 1, data: { pos: 1, a: "", b: "" } });
        // Between my read and my save, another tab sets b.
        s.knobs.beforePut = () => s.elsewhere(ROW, { pos: 1, a: "", b: "theirs" });
        queue.stage([{ path: ROW, data: { pos: 1, a: "mine", b: "" } }]);
        yield* queue.flush;
        assert.deepEqual(s.docs.get(ROW)?.data, { pos: 1, a: "mine", b: "theirs" });
        assert.strictEqual(queue.status(), "saved");
        // The first try carried the old revision; the retry carried the one it merged onto.
        assert.deepEqual(
          s.sent.map((call) => call.ifMatch),
          [1, 2],
        );
      }),
  );

  it.effect(
    "never overwrites a cell both sides changed: it stops, keeps mine and says conflict",
    () =>
      Effect.gen(function* () {
        const s = store();
        s.elsewhere(ROW, { pos: 1, a: "base" });
        const queue = makeSaveQueue(s.env);
        queue.observe(ROW, { kind: "doc", rev: 1, data: { pos: 1, a: "base" } });
        s.knobs.beforePut = () => s.elsewhere(ROW, { pos: 1, a: "theirs" });
        queue.stage([{ path: ROW, data: { pos: 1, a: "mine" } }]);
        yield* queue.flush;
        assert.strictEqual(queue.status(), "conflict");
        assert.deepEqual(
          s.docs.get(ROW)?.data,
          { pos: 1, a: "theirs" },
          "the store keeps their cell",
        );
        assert.deepEqual(queue.snapshot().get(ROW), { pos: 1, a: "mine" }, "the tab keeps mine");
        assert.lengthOf(s.sent, 1, "no second try while the clash is open");
      }),
  );

  it.effect("keeps mine on request, on top of their revision", () =>
    Effect.gen(function* () {
      const s = store();
      s.elsewhere(ROW, { pos: 1, a: "base" });
      const queue = makeSaveQueue(s.env);
      queue.observe(ROW, { kind: "doc", rev: 1, data: { pos: 1, a: "base" } });
      s.knobs.beforePut = () => s.elsewhere(ROW, { pos: 1, a: "theirs" });
      queue.stage([{ path: ROW, data: { pos: 1, a: "mine" } }]);
      yield* queue.flush;
      yield* queue.resolve("mine");
      assert.deepEqual(s.docs.get(ROW)?.data, { pos: 1, a: "mine" });
      assert.strictEqual(
        s.sent[s.sent.length - 1]?.ifMatch,
        2,
        "sent at the revision that was there",
      );
      assert.strictEqual(queue.status(), "saved");
    }),
  );

  it.effect("takes theirs on request and sends nothing", () =>
    Effect.gen(function* () {
      const s = store();
      s.elsewhere(ROW, { pos: 1, a: "base" });
      const queue = makeSaveQueue(s.env);
      queue.observe(ROW, { kind: "doc", rev: 1, data: { pos: 1, a: "base" } });
      s.knobs.beforePut = () => s.elsewhere(ROW, { pos: 1, a: "theirs" });
      queue.stage([{ path: ROW, data: { pos: 1, a: "mine" } }]);
      yield* queue.flush;
      const before = s.sent.length;
      yield* queue.resolve("theirs");
      assert.lengthOf(s.sent, before);
      assert.deepEqual(queue.snapshot().get(ROW), { pos: 1, a: "theirs" });
      assert.strictEqual(queue.status(), "saved");
    }),
  );

  it.effect("treats a row deleted by me and changed by them as a conflict, not a delete", () =>
    Effect.gen(function* () {
      const s = store();
      s.elsewhere(ROW, { pos: 1, a: "base" });
      const queue = makeSaveQueue(s.env);
      queue.observe(ROW, { kind: "doc", rev: 1, data: { pos: 1, a: "base" } });
      s.elsewhere(ROW, { pos: 1, a: "theirs" });
      queue.stage([{ path: ROW, data: undefined }]);
      yield* queue.flush;
      assert.strictEqual(queue.status(), "conflict");
      assert.deepEqual(s.docs.get(ROW)?.data, { pos: 1, a: "theirs" });
    }),
  );

  it.effect("keeps a change after a failed save and sends it on the next flush", () =>
    Effect.gen(function* () {
      const s = store();
      const queue = makeSaveQueue(s.env);
      s.knobs.failPuts = true;
      queue.stage([{ path: ROW, data: { pos: 1, a: "x" } }]);
      yield* queue.flush;
      assert.strictEqual(queue.status(), "error");
      assert.isTrue(queue.pending());
      assert.isFalse(s.docs.has(ROW));
      s.knobs.failPuts = false;
      yield* queue.flush;
      assert.deepEqual(s.docs.get(ROW)?.data, { pos: 1, a: "x" });
      assert.strictEqual(queue.status(), "saved");
    }),
  );

  it.effect("gives up on a stale save it cannot read the winner of, and keeps the change", () =>
    Effect.gen(function* () {
      const s = store();
      s.elsewhere(ROW, { pos: 1, a: "base" });
      const queue = makeSaveQueue(s.env);
      queue.observe(ROW, { kind: "doc", rev: 1, data: { pos: 1, a: "base" } });
      s.elsewhere(ROW, { pos: 1, a: "theirs" });
      s.knobs.failFetch = true;
      queue.stage([{ path: ROW, data: { pos: 1, a: "mine" } }]);
      yield* queue.flush;
      assert.strictEqual(queue.status(), "error");
      assert.deepEqual(s.docs.get(ROW)?.data, { pos: 1, a: "theirs" });
      assert.deepEqual(queue.snapshot().get(ROW), { pos: 1, a: "mine" });
    }),
  );

  it("does not let a read replace a change waiting to be saved, and a failed read is never 'gone'", () => {
    const s = store();
    const queue = makeSaveQueue(s.env);
    queue.observe(ROW, { kind: "doc", rev: 1, data: { pos: 1, a: "base" } });
    queue.stage([{ path: ROW, data: { pos: 1, a: "mine" } }]);
    queue.observe(ROW, { kind: "doc", rev: 2, data: { pos: 1, a: "theirs" } });
    queue.observe(ROW, { kind: "missing" });
    assert.deepEqual(queue.snapshot().get(ROW), { pos: 1, a: "mine" });
    const quiet = makeSaveQueue(s.env);
    quiet.observe(ROW, { kind: "doc", rev: 1, data: { pos: 1, a: "x" } });
    quiet.observe(ROW, { kind: "unknown" });
    assert.deepEqual(quiet.snapshot().get(ROW), { pos: 1, a: "x" });
  });

  it.effect("deletes with the revision it holds", () =>
    Effect.gen(function* () {
      const s = store();
      s.elsewhere(ROW, { pos: 1, a: "x" });
      const queue = makeSaveQueue(s.env);
      queue.observe(ROW, { kind: "doc", rev: 1, data: { pos: 1, a: "x" } });
      queue.stage([{ path: ROW, data: undefined }]);
      yield* queue.flush;
      assert.deepEqual(s.sent, [{ op: "remove", path: ROW, ifMatch: 1 }]);
      assert.isFalse(s.docs.has(ROW));
      assert.isFalse(queue.snapshot().has(ROW));
    }),
  );

  it.effect("saves an edit that was undone while the first save was still in flight", () =>
    Effect.gen(function* () {
      const s = store();
      const queue = makeSaveQueue(s.env);
      queue.stage([{ path: ROW, data: { pos: 1, a: "x" } }]);
      yield* queue.flush;
      queue.stage([{ path: ROW, data: { pos: 1, a: "y" } }]);
      // While "y" is on its way, the user undoes back to "x".
      s.knobs.beforePut = () => queue.stage([{ path: ROW, data: { pos: 1, a: "x" } }]);
      yield* queue.flush;
      assert.deepEqual(s.docs.get(ROW)?.data, { pos: 1, a: "x" }, "the undo reached the store");
      assert.isFalse(queue.pending());
      assert.strictEqual(queue.status(), "saved");
    }),
  );

  it("does not take a read older than the revision it already holds", () => {
    const s = store();
    const queue = makeSaveQueue(s.env);
    queue.observe(ROW, { kind: "doc", rev: 3, data: { pos: 1, a: "new" } });
    queue.observe(ROW, { kind: "doc", rev: 2, data: { pos: 1, a: "old" } });
    assert.strictEqual(queue.revOf(ROW), 3);
    assert.deepEqual(queue.snapshot().get(ROW), { pos: 1, a: "new" });
    queue.observe(ROW, { kind: "doc", rev: 4, data: { pos: 1, a: "newer" } });
    assert.strictEqual(queue.revOf(ROW), 4);
    assert.deepEqual(queue.snapshot().get(ROW), { pos: 1, a: "newer" });
  });

  it.effect(
    "keeps an undo made during a save when a poll reads the saved revision before it lands",
    () =>
      Effect.gen(function* () {
        const s = store();
        const queue = makeSaveQueue(s.env);
        queue.stage([{ path: ROW, data: { pos: 1, a: "x" } }]);
        yield* queue.flush;
        queue.stage([{ path: ROW, data: { pos: 1, a: "y" } }]);
        s.knobs.beforePut = () => {
          // The user undoes to "x" while "y" is on its way, and a poll that saw "y" lands first.
          queue.stage([{ path: ROW, data: { pos: 1, a: "x" } }]);
          queue.observe(ROW, { kind: "doc", rev: 2, data: { pos: 1, a: "y" } });
        };
        yield* queue.flush;
        assert.deepEqual(s.docs.get(ROW)?.data, { pos: 1, a: "x" }, "the undo reached the store");
        assert.deepEqual(queue.snapshot().get(ROW), { pos: 1, a: "x" });
        assert.isFalse(queue.pending());
      }),
  );
});
