/* oxlint-disable executor/no-double-cast -- node:sqlite rows are typed loosely at this test boundary */
/** The event log, the machine rows, the stream pool and the doc filter, against a real SQLite. */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { DatabaseSync } from "node:sqlite";

import {
  EVENT_MAX_AGE_MS,
  HOST_RE,
  MACHINE_FRESH_MS,
  MAX_EVENTS_PER_ARTIFACT,
  MAX_EVENTS_TOTAL,
  appendEvent,
  canReadDoc,
  headSeq,
  listMachines,
  makeSsePool,
  makeTrimClock,
  readSince,
  recordHeartbeat,
  trim,
  trimFloor,
} from "../src/index.ts";
import type { Param, SqlPort } from "../src/index.ts";

const makeDb = (): { readonly sql: SqlPort<never>; readonly raw: DatabaseSync } => {
  const raw = new DatabaseSync(":memory:");
  raw.exec(`
    CREATE TABLE artifact_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, draft_id TEXT NOT NULL, kind TEXT NOT NULL,
      path TEXT, actor TEXT, payload_json TEXT, created_at INTEGER NOT NULL);
    CREATE TABLE artifact_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE agent_machines (
      machine_id TEXT PRIMARY KEY, account_id TEXT NOT NULL, name TEXT NOT NULL,
      caps_json TEXT NOT NULL DEFAULT '{}', token_expires_at TEXT,
      last_seen_at INTEGER NOT NULL, created_at TEXT NOT NULL);
  `);
  const bind = (params: ReadonlyArray<Param> | undefined) =>
    (params ?? []).map((p) => (typeof p === "bigint" ? Number(p) : p));
  const sql: SqlPort<never> = {
    all: <Row extends object>(text: string, params?: ReadonlyArray<Param>) =>
      Effect.sync(() => raw.prepare(text).all(...bind(params)) as unknown as ReadonlyArray<Row>),
    get: <Row extends object>(text: string, params?: ReadonlyArray<Param>) =>
      Effect.sync(() => raw.prepare(text).get(...bind(params)) as unknown as Row | undefined),
    run: (text, params) => Effect.sync(() => raw.prepare(text).run(...bind(params))),
  };
  return { sql, raw };
};

const NOW = 1_800_000_000_000;

const event = (draftId: string, nowMs: number) => ({
  draftId,
  kind: "meta",
  path: null,
  actor: "local",
  payload: '{"head":1,"title":"t"}',
  nowMs,
});

const countOf = (raw: DatabaseSync, where = "1 = 1"): number =>
  Number(
    (raw.prepare(`SELECT count(*) AS n FROM artifact_events WHERE ${where}`).get() as { n: number })
      .n,
  );

describe("event log", () => {
  it.effect("reads by cursor in sequence order", () =>
    Effect.gen(function* () {
      const { sql } = makeDb();
      for (const draft of ["a", "b", "a"]) {
        yield* appendEvent(sql, event(draft, NOW));
      }
      const all = yield* readSince(sql, 0, 10);
      assert.deepEqual(
        all.map((row) => [Number(row.seq), row.draft_id]),
        [
          [1, "a"],
          [2, "b"],
          [3, "a"],
        ],
      );
      assert.deepEqual(
        (yield* readSince(sql, 2, 10)).map((row) => Number(row.seq)),
        [3],
      );
      assert.deepEqual(
        (yield* readSince(sql, 0, 2)).map((row) => Number(row.seq)),
        [1, 2],
      );
    }),
  );

  it.effect("reads one artifact's rows past a cursor without scanning the others", () =>
    Effect.gen(function* () {
      const { sql } = makeDb();
      for (const draft of ["a", "b", "b", "a", "b"]) {
        yield* appendEvent(sql, event(draft, NOW));
      }
      assert.deepEqual(
        (yield* readSince(sql, 0, 10, "a")).map((row) => Number(row.seq)),
        [1, 4],
      );
      assert.deepEqual(
        (yield* readSince(sql, 1, 10, "a")).map((row) => Number(row.seq)),
        [4],
      );
      assert.deepEqual(
        (yield* readSince(sql, 0, 1, "b")).map((row) => Number(row.seq)),
        [2],
      );
    }),
  );

  it.effect("remembers the newest row a trim removed as the floor", () =>
    Effect.gen(function* () {
      const { sql, raw } = makeDb();
      assert.strictEqual(yield* trimFloor(sql), 0);
      yield* appendEvent(sql, event("a", NOW - EVENT_MAX_AGE_MS - 1));
      yield* appendEvent(sql, event("a", NOW - EVENT_MAX_AGE_MS - 1));
      yield* appendEvent(sql, event("a", NOW));
      yield* trim(sql, NOW);
      assert.strictEqual(countOf(raw), 1);
      assert.strictEqual(yield* trimFloor(sql), 2);
      // A later trim that removes nothing never lowers it.
      yield* trim(sql, NOW);
      assert.strictEqual(yield* trimFloor(sql), 2);
    }),
  );

  it.effect("trims rows older than seven days", () =>
    Effect.gen(function* () {
      const { sql, raw } = makeDb();
      yield* appendEvent(sql, event("a", NOW - EVENT_MAX_AGE_MS - 1));
      yield* appendEvent(sql, event("a", NOW - EVENT_MAX_AGE_MS + 1_000));
      yield* trim(sql, NOW);
      assert.strictEqual(countOf(raw), 1);
    }),
  );

  it.effect("keeps the newest 5000 rows of one artifact and leaves the others alone", () =>
    Effect.gen(function* () {
      const { sql, raw } = makeDb();
      raw.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5100)
        INSERT INTO artifact_events (draft_id, kind, created_at) SELECT 'busy', 'meta', ${NOW} FROM n`);
      raw.exec(
        `INSERT INTO artifact_events (draft_id, kind, created_at) VALUES ('calm', 'meta', ${NOW})`,
      );
      yield* trim(sql, NOW);
      assert.strictEqual(countOf(raw, "draft_id = 'busy'"), MAX_EVENTS_PER_ARTIFACT);
      assert.strictEqual(countOf(raw, "draft_id = 'calm'"), 1);
      const oldest = raw
        .prepare("SELECT MIN(seq) AS seq FROM artifact_events WHERE draft_id = 'busy'")
        .get() as { seq: number };
      assert.strictEqual(Number(oldest.seq), 5100 - MAX_EVENTS_PER_ARTIFACT + 1);
    }),
  );

  it.effect("caps the whole log at 500k rows and never moves the head back", () =>
    Effect.gen(function* () {
      const { sql, raw } = makeDb();
      // 101 artifacts of 5000 rows each: none is over its own cap, the total is.
      raw.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 505000)
        INSERT INTO artifact_events (draft_id, kind, created_at)
        SELECT 'd' || (i % 101), 'meta', ${NOW} FROM n`);
      const before = yield* headSeq(sql);
      yield* trim(sql, NOW);
      assert.strictEqual(countOf(raw), MAX_EVENTS_TOTAL);
      assert.strictEqual(yield* headSeq(sql), before);
    }),
  );

  it("asks for a trim once per batch of writes, however they arrive", () => {
    const clock = makeTrimClock(10);
    assert.isFalse(clock.note(4));
    assert.isFalse(clock.note(5));
    assert.isTrue(clock.note(1));
    assert.isFalse(clock.note(9));
    assert.isTrue(clock.note(30));
  });
});

describe("agent machines", () => {
  it.effect("lists only the caller's machines seen within 90 seconds", () =>
    Effect.gen(function* () {
      const { sql } = makeDb();
      yield* recordHeartbeat(sql, "alice", "box-a", NOW);
      yield* recordHeartbeat(sql, "alice", "box-old", NOW - MACHINE_FRESH_MS - 1);
      yield* recordHeartbeat(sql, "bob", "box-b", NOW);
      assert.deepEqual(
        (yield* listMachines(sql, "alice", NOW)).map((m) => m.host),
        ["box-a"],
      );
      assert.deepEqual(
        (yield* listMachines(sql, "bob", NOW)).map((m) => m.host),
        ["box-b"],
      );
    }),
  );

  it.effect("a repeat heartbeat refreshes one row instead of adding another", () =>
    Effect.gen(function* () {
      const { sql, raw } = makeDb();
      yield* recordHeartbeat(sql, "alice", "box-a", NOW - 60_000);
      yield* recordHeartbeat(sql, "alice", "box-a", NOW);
      assert.strictEqual(
        Number((raw.prepare("SELECT count(*) AS n FROM agent_machines").get() as { n: number }).n),
        1,
      );
      assert.strictEqual((yield* listMachines(sql, "alice", NOW + 80_000)).length, 1);
    }),
  );

  it("accepts a plain host name and nothing else", () => {
    for (const ok of ["box", "box-1", "a.b_c", "A1"]) {
      assert.isTrue(HOST_RE.test(ok), ok);
    }
    for (const bad of ["", "-x", ".x", "a b", "a/b", "a:b", "x".repeat(64)]) {
      assert.isFalse(HOST_RE.test(bad), bad);
    }
  });
});

describe("stream pool", () => {
  it("holds at most 8 streams per principal and 256 overall", () => {
    const pool = makeSsePool();
    const mine = Array.from({ length: 8 }, () => pool.acquire("alice"));
    assert.isTrue(mine.every((release) => release !== undefined));
    assert.isUndefined(pool.acquire("alice"));
    assert.isDefined(pool.acquire("bob"));

    const wide = makeSsePool();
    for (let i = 0; i < 256; i += 1) {
      assert.isDefined(wide.acquire(`user-${i}`), `slot ${i}`);
    }
    assert.isUndefined(wide.acquire("one-more"));
    assert.strictEqual(wide.open(), 256);
  });

  it("frees a slot once and only once", () => {
    const pool = makeSsePool(2, 2);
    const first = pool.acquire("alice");
    pool.acquire("alice");
    assert.isUndefined(pool.acquire("alice"));
    first?.();
    first?.();
    assert.strictEqual(pool.open(), 1);
    assert.isDefined(pool.acquire("alice"));
    assert.isUndefined(pool.acquire("alice"));
  });
});

describe("document filter", () => {
  const owner = { principal: "alice", owner: true };
  const admin = { principal: "root", owner: false };
  it("shows a chat to its owner alone, not to an admin", () => {
    assert.isTrue(canReadDoc("_chats/one", owner, "alice"));
    assert.isFalse(canReadDoc("_chats/one", admin, "alice"));
  });
  it("shows a chat to the artifact owner only when the chat is theirs", () => {
    assert.isFalse(canReadDoc("_chats/one", owner, "bob"));
    assert.isFalse(canReadDoc("_chats/one", owner));
    // A passive reader has the empty principal and never matches, even an empty chat owner.
    assert.isFalse(canReadDoc("_chats/one", { principal: "", owner: true }, ""));
  });
  it("shows a users/<p> path to <p> alone", () => {
    assert.isTrue(canReadDoc("users/alice/prefs", owner));
    assert.isFalse(canReadDoc("users/alice/prefs", admin));
    assert.isFalse(canReadDoc("users/", owner));
    assert.isFalse(canReadDoc("users", owner));
  });
  it("shows every other path to every reader", () => {
    assert.isTrue(canReadDoc("notes/a", admin));
    assert.isTrue(canReadDoc("usersx/alice", admin));
  });
});
