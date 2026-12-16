/** The hub and the stream, over an in-memory log. */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";

import { REVOKED_FRAME, frameOf, makeHub, openStream, toWire } from "../src/index.ts";
import type {
  ArtifactHub,
  DocState,
  HubSource,
  LogRow,
  RealtimeEvent,
  Subscriber,
  WireEvent,
} from "../src/index.ts";

const NOW = 1_800_000_000_000;

interface World {
  readonly rows: Array<LogRow>;
  readonly docs: Map<string, DocState>;
  epochs: string;
  /** The newest sequence a trim removed. */
  floor: number;
  /** While true every read of the log fails. */
  failing: boolean;
  /** The `draftId` argument of every `since` call, in order. */
  readonly asked: Array<string | undefined>;
  readonly source: HubSource<string>;
}

const world = (): World => {
  const rows: Array<LogRow> = [];
  const docs = new Map<string, DocState>();
  const asked: Array<string | undefined> = [];
  const state: World = {
    rows,
    docs,
    epochs: "0",
    floor: 0,
    failing: false,
    asked,
    source: {
      head: Effect.sync(() => Number(rows.at(-1)?.seq ?? 0)),
      since: (seq, limit, draftId) =>
        Effect.suspend(() => {
          asked.push(draftId);
          return state.failing
            ? Effect.fail("log unavailable")
            : Effect.succeed(
                rows
                  .filter((r) => r.seq > seq && (draftId === undefined || r.draft_id === draftId))
                  .slice(0, limit),
              );
        }),
      floor: Effect.sync(() => state.floor),
      doc: (draftId, path) => Effect.sync(() => docs.get(`${draftId}/${path}`)),
      trim: Effect.void,
      epochs: Effect.sync(() => state.epochs),
    },
  };
  return state;
};

const addPut = (w: World, draft: string, path: string, body: unknown, rev: number): void => {
  w.docs.set(`${draft}/${path}`, { rev, body: JSON.stringify(body) });
  w.rows.push({
    seq: w.rows.length + 1,
    draft_id: draft,
    kind: "doc.put",
    path,
    actor: "local",
    payload_json: JSON.stringify({ rev }),
    created_at: NOW,
  });
};

const addMeta = (w: World, draft: string, title: string): void => {
  w.rows.push({
    seq: w.rows.length + 1,
    draft_id: draft,
    kind: "meta",
    path: null,
    actor: "local",
    payload_json: JSON.stringify({ head: 1, title }),
    created_at: NOW,
  });
};

const addDelete = (w: World, draft: string): void => {
  w.rows.push({
    seq: w.rows.length + 1,
    draft_id: draft,
    kind: "delete",
    path: null,
    actor: "local",
    payload_json: JSON.stringify({ head: 1, title: "gone", was: { owner: "alice" } }),
    created_at: NOW,
  });
};

const allow = (): Effect.Effect<boolean> => Effect.succeed(true);

const listener = (seen: Array<WireEvent>, extra: Partial<Subscriber> = {}): Subscriber => ({
  artifact: undefined,
  login: undefined,
  authorize: allow,
  send: (event) => {
    seen.push(event);
  },
  revoke: () => undefined,
  close: Effect.void,
  ...extra,
});

const withHub = <A>(body: (w: World, hub: ArtifactHub) => Effect.Effect<A>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const w = world();
      const hub = yield* makeHub(w.source, Effect.succeed(NOW));
      return yield* body(w, hub);
    }),
  );

describe("hub", () => {
  it.effect("fans out new events to a follower and not to a stranger's filter", () =>
    withHub((w, hub) =>
      Effect.gen(function* () {
        const mine: Array<WireEvent> = [];
        const other: Array<WireEvent> = [];
        yield* hub.subscribe(listener(mine, { artifact: "a" }), undefined);
        yield* hub.subscribe(listener(other, { artifact: "b" }), undefined);
        addMeta(w, "a", "one");
        yield* hub.notify;
        assert.deepEqual(
          mine.map((e) => [e.seq, e.type, e.a]),
          [[1, "meta", "a"]],
        );
        assert.deepEqual(other, []);
      }),
    ),
  );

  it.effect("starts at the live head without a cursor and replays from one", () =>
    withHub((w, hub) =>
      Effect.gen(function* () {
        addMeta(w, "a", "old");
        yield* hub.notify;
        const live: Array<WireEvent> = [];
        const replayed: Array<WireEvent> = [];
        yield* hub.subscribe(listener(live), undefined);
        yield* hub.subscribe(listener(replayed), 0);
        assert.deepEqual(live, []);
        assert.deepEqual(
          replayed.map((e) => e.seq),
          [1],
        );
      }),
    ),
  );

  it.effect("replays one artifact from its own rows, however busy the rest of the log is", () =>
    withHub((w, hub) =>
      Effect.gen(function* () {
        addMeta(w, "quiet", "first");
        for (let i = 0; i < 5_200; i += 1) {
          addMeta(w, "busy", `n${i}`);
        }
        addMeta(w, "quiet", "second");
        yield* hub.notify;
        const seen: Array<WireEvent> = [];
        yield* hub.subscribe(listener(seen, { artifact: "quiet" }), 0);
        assert.deepEqual(
          seen.map((e) => [e.seq, e.type]),
          [
            [1, "meta"],
            [5_202, "meta"],
          ],
        );
        assert.include(w.asked, "quiet");
      }),
    ),
  );

  it.effect("pages through a long replay up to the head it captured", () =>
    withHub((w, hub) =>
      Effect.gen(function* () {
        for (let i = 0; i < 1_200; i += 1) {
          addMeta(w, "a", `n${i}`);
        }
        yield* hub.notify;
        const seen: Array<WireEvent> = [];
        yield* hub.subscribe(listener(seen), 0);
        assert.strictEqual(seen.length, 1_200);
        assert.strictEqual(seen.at(-1)?.seq, 1_200);
      }),
    ),
  );

  it.effect("sends one resync when the cursor is behind what a trim removed", () =>
    withHub((w, hub) =>
      Effect.gen(function* () {
        for (let i = 0; i < 5; i += 1) {
          addMeta(w, "a", `n${i}`);
        }
        yield* hub.notify;
        w.floor = 3;
        const stale: Array<WireEvent> = [];
        const fresh: Array<WireEvent> = [];
        yield* hub.subscribe(listener(stale, { artifact: "a" }), 1);
        yield* hub.subscribe(listener(fresh, { artifact: "a" }), 3);
        assert.deepEqual(
          stale.map((e) => [e.seq, e.type, e.a, e.data]),
          [[5, "resync", "a", { head: 5 }]],
        );
        assert.deepEqual(
          fresh.map((e) => e.seq),
          [4, 5],
        );
      }),
    ),
  );

  it.effect("sends a resync, not a silent gap, when the log cannot be read or is too long", () =>
    withHub((w, hub) =>
      Effect.gen(function* () {
        for (let i = 0; i < 5_600; i += 1) {
          addMeta(w, "a", `n${i}`);
        }
        yield* hub.notify;
        const long: Array<WireEvent> = [];
        yield* hub.subscribe(listener(long, { artifact: "a" }), 0);
        assert.strictEqual(long.at(-1)?.type, "resync");
        assert.strictEqual(long.at(-1)?.seq, 5_600);
        assert.isBelow(long.length, 5_600);
        w.failing = true;
        const broken: Array<WireEvent> = [];
        yield* hub.subscribe(listener(broken, { artifact: "a" }), 10);
        assert.deepEqual(
          broken.map((e) => e.type),
          ["resync"],
        );
      }),
    ),
  );

  it.effect("a failed read keeps the caller's cursor, and one behind the floor resyncs", () =>
    withHub((w, hub) =>
      Effect.gen(function* () {
        addMeta(w, "a", "one");
        addMeta(w, "b", "two");
        addMeta(w, "a", "three");
        yield* hub.notify;
        const ok = yield* hub.read(0, { artifact: "a", authorize: allow, limit: 10 });
        assert.deepEqual(
          ok.events.map((e) => e.seq),
          [1, 3],
        );
        assert.deepEqual([ok.nextSeq, ok.failed], [3, false]);
        assert.include(w.asked, "a");
        w.failing = true;
        const failed = yield* hub.read(1, { artifact: "a", authorize: allow, limit: 10 });
        assert.deepEqual([failed.events, failed.nextSeq, failed.failed], [[], 1, true]);
        w.failing = false;
        w.floor = 2;
        const behind = yield* hub.read(1, { artifact: "a", authorize: allow, limit: 10 });
        assert.deepEqual(
          behind.events.map((e) => [e.type, e.seq]),
          [["resync", 3]],
        );
        assert.deepEqual([behind.nextSeq, behind.failed], [3, false]);
      }),
    ),
  );

  it.effect("replays only the current state of a document", () =>
    withHub((w, hub) =>
      Effect.gen(function* () {
        addPut(w, "a", "notes/x", "first", 1);
        addPut(w, "a", "notes/x", "second", 2);
        addPut(w, "a", "notes/gone", "x", 1);
        w.docs.delete("a/notes/gone");
        yield* hub.notify;
        const seen: Array<WireEvent> = [];
        yield* hub.subscribe(listener(seen), 0);
        assert.deepEqual(
          seen.map((e) => [e.seq, (e.data as { readonly v: number }).v]),
          [[2, 2]],
        );
      }),
    ),
  );

  it.effect("judges by authorize and never puts `was` on the wire", () =>
    withHub((w, hub) =>
      Effect.gen(function* () {
        addDelete(w, "a");
        yield* hub.notify;
        const judged: Array<RealtimeEvent> = [];
        const seen: Array<WireEvent> = [];
        yield* hub.subscribe(
          listener(seen, {
            authorize: (event) => {
              judged.push(event);
              return Effect.succeed(true);
            },
          }),
          0,
        );
        assert.deepEqual(judged[0]?.was, { owner: "alice" });
        assert.strictEqual(seen.length, 1);
        assert.isFalse("was" in (seen[0] as object));
        assert.isFalse("was" in toWire(judged[0] as RealtimeEvent));
      }),
    ),
  );

  it.effect("hides events the viewer may not read", () =>
    withHub((w, hub) =>
      Effect.gen(function* () {
        addPut(w, "a", "_chats/one", { t: 1 }, 1);
        addPut(w, "a", "notes/one", { t: 1 }, 1);
        yield* hub.notify;
        const page = yield* hub.read(0, {
          artifact: "a",
          limit: 10,
          authorize: (event) => Effect.succeed(event.path !== "_chats/one"),
        });
        assert.deepEqual(
          page.events.map((e) => e.seq),
          [2],
        );
        assert.strictEqual(page.nextSeq, 2);
      }),
    ),
  );

  it.effect("keeps a presence list with seq 0, joins and leaves", () =>
    withHub((_w, hub) =>
      Effect.gen(function* () {
        const mine: Array<WireEvent> = [];
        const first = yield* hub.subscribe(
          listener(mine, { artifact: "a", login: "ann@x" }),
          undefined,
        );
        yield* hub.subscribe(listener([], { artifact: "a", login: "bob@x" }), undefined);
        assert.deepEqual(hub.here("a"), ["ann@x", "bob@x"]);
        const last = mine.at(-1);
        assert.strictEqual(last?.type, "here");
        assert.strictEqual(last?.seq, 0);
        assert.deepEqual(last?.data, ["ann@x", "bob@x"]);
        yield* first?.unsubscribe ?? Effect.void;
        assert.deepEqual(hub.here("a"), ["bob@x"]);
      }),
    ),
  );

  it.effect("revokes only the subscribers whose own check fails", () =>
    withHub((_w, hub) =>
      Effect.gen(function* () {
        const revoked: Array<string> = [];
        yield* hub.subscribe(
          listener([], {
            artifact: "a",
            recheck: Effect.succeed(false),
            revoke: () => {
              revoked.push("lost");
            },
          }),
          undefined,
        );
        yield* hub.subscribe(
          listener([], {
            artifact: "a",
            recheck: Effect.succeed(true),
            revoke: () => {
              revoked.push("kept");
            },
          }),
          undefined,
        );
        yield* hub.recheckAll;
        assert.deepEqual(revoked, ["lost"]);
        assert.strictEqual(hub.size(), 1);
      }),
    ),
  );

  it.effect("re-checks when an access epoch moves, and only then", () =>
    withHub((w, hub) =>
      Effect.gen(function* () {
        let checks = 0;
        yield* hub.subscribe(
          listener([], {
            artifact: "a",
            recheck: Effect.sync(() => {
              checks += 1;
              return true;
            }),
          }),
          undefined,
        );
        yield* TestClock.adjust("3 seconds");
        assert.strictEqual(checks, 0);
        w.epochs = "1";
        yield* TestClock.adjust("2 seconds");
        assert.strictEqual(checks, 1);
      }),
    ),
  );

  it.effect("picks up a write that nobody announced within a second", () =>
    withHub((w, hub) =>
      Effect.gen(function* () {
        const seen: Array<WireEvent> = [];
        yield* hub.subscribe(listener(seen), undefined);
        addMeta(w, "a", "quiet");
        yield* TestClock.adjust("2 seconds");
        assert.strictEqual(seen.length, 1);
      }),
    ),
  );

  it.effect("drain closes the streams, refuses new ones and frees a waiting poll", () =>
    withHub((w, hub) =>
      Effect.gen(function* () {
        let closed = 0;
        yield* hub.subscribe(
          listener([], {
            close: Effect.sync(() => {
              closed += 1;
            }),
          }),
          undefined,
        );
        assert.isFalse(hub.draining());
        yield* hub.drain(1_500);
        assert.strictEqual(closed, 1);
        assert.isTrue(hub.draining());
        assert.strictEqual(hub.size(), 0);
        assert.isUndefined(yield* hub.subscribe(listener([]), undefined));
        // A poll that waits now answers at once, however long it asked to wait.
        yield* hub.wait(Number(w.rows.length), 60_000);
      }),
    ),
  );

  it.effect("wait resolves when the log moves past the cursor", () =>
    withHub((w, hub) =>
      Effect.gen(function* () {
        let woke = false;
        yield* Effect.forkChild(
          Effect.map(hub.wait(0, 60_000), () => {
            woke = true;
          }),
        );
        yield* Effect.yieldNow;
        assert.isFalse(woke);
        addMeta(w, "a", "x");
        yield* hub.notify;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.isTrue(woke);
      }),
    ),
  );
});

// --- stream -------------------------------------------------------------------------------------

const decoder = new TextDecoder();

/** Read what a stream holds until `done` says so, or until `ms` real milliseconds pass. */
const readUntil = async (
  stream: ReadableStream<Uint8Array>,
  done: (text: string) => boolean,
  ms = 2_000,
): Promise<string> => {
  const reader = stream.getReader();
  let text = "";
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && !done(text)) {
    const next = await Promise.race([
      reader.read(),
      new Promise<undefined>((r) => setTimeout(() => r(undefined), 50)),
    ]);
    if (next === undefined) {
      continue;
    }
    if (next.done) {
      break;
    }
    text += decoder.decode(next.value);
  }
  reader.releaseLock();
  return text;
};

const open = (
  hub: ArtifactHub,
  extra: Partial<Parameters<typeof openStream>[0]> = {},
  released: Array<string> = [],
) =>
  openStream({
    hub,
    artifact: undefined,
    login: undefined,
    since: undefined,
    authorize: allow,
    recheck: Effect.succeed(true),
    release: () => {
      released.push("released");
    },
    ...extra,
  });

describe("event stream", () => {
  it.live("opens with a ready comment, frames events, and gives presence no id", () =>
    withHub((w, hub) =>
      Effect.gen(function* () {
        const stream = yield* open(hub, { artifact: "a", login: "ann@x" });
        assert.isDefined(stream);
        addMeta(w, "a", "hello");
        yield* hub.notify;
        const text = yield* Effect.promise(() =>
          readUntil(stream as ReadableStream<Uint8Array>, (t) => t.includes("event: meta")),
        );
        assert.isTrue(text.startsWith(": ready\n\n"));
        assert.include(text, "event: here\ndata:");
        assert.notInclude(text, "id: 0");
        assert.include(text, "id: 1\nevent: meta\n");
      }),
    ),
  );

  it("frames an event with an id only when it has a sequence", () => {
    const base = { time: "t", a: "a", by: "u", data: 1 };
    assert.isTrue(frameOf({ ...base, seq: 7, type: "meta" }).startsWith("id: 7\n"));
    assert.isTrue(frameOf({ ...base, seq: 0, type: "here" }).startsWith("event: here\n"));
  });

  it.live("pings on schedule and rotates after its maximum age", () =>
    withHub((_w, hub) =>
      Effect.gen(function* () {
        const released: Array<string> = [];
        const stream = yield* open(hub, { pingEvery: 40, maxAge: 250 }, released);
        const text = yield* Effect.promise(() =>
          readUntil(stream as ReadableStream<Uint8Array>, (t) => t.includes(": rotate")),
        );
        assert.include(text, ": ping\n\n");
        assert.include(text, ": rotate\n\n");
        assert.deepEqual(released, ["released"]);
      }),
    ),
  );

  it.live("sends `revoked` and ends when a ping finds the access gone", () =>
    withHub((_w, hub) =>
      Effect.gen(function* () {
        const released: Array<string> = [];
        const stream = yield* open(
          hub,
          { pingEvery: 30, recheck: Effect.succeed(false) },
          released,
        );
        const text = yield* Effect.promise(() =>
          readUntil(stream as ReadableStream<Uint8Array>, (t) => t.includes("event: revoked")),
        );
        assert.include(text, REVOKED_FRAME);
        assert.deepEqual(released, ["released"]);
        assert.strictEqual(hub.size(), 0);
      }),
    ),
  );

  it.live("a cancelled stream frees its slot and leaves the hub", () =>
    withHub((_w, hub) =>
      Effect.gen(function* () {
        const released: Array<string> = [];
        const stream = yield* open(hub, {}, released);
        assert.strictEqual(hub.size(), 1);
        yield* Effect.promise(() => (stream as ReadableStream<Uint8Array>).cancel());
        assert.deepEqual(released, ["released"]);
        assert.strictEqual(hub.size(), 0);
      }),
    ),
  );

  it.live("a draining hub refuses the stream and still frees its slot", () =>
    withHub((_w, hub) =>
      Effect.gen(function* () {
        yield* hub.drain(10);
        const released: Array<string> = [];
        const stream = yield* open(hub, {}, released);
        assert.isUndefined(stream);
        assert.deepEqual(released, ["released"]);
      }),
    ),
  );

  it.live("a drain ends an open stream with a goodbye", () =>
    withHub((_w, hub) =>
      Effect.gen(function* () {
        const stream = yield* open(hub);
        const reading = readUntil(stream as ReadableStream<Uint8Array>, (t) => t.includes(": bye"));
        yield* hub.drain(1_500);
        const text = yield* Effect.promise(() => reading);
        assert.include(text, ": bye\n\n");
      }),
    ),
  );
});
