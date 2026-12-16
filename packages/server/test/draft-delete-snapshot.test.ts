/**
 * Deleting an artifact draft records the access it held. `removeDraft` reads the grants into a
 * `draft.delete` event BEFORE it empties `draft_grants`, on every deletion path: the owner's purge
 * and the sweep of an old trash. A plain file draft records nothing.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { TestClock } from "effect/testing";
import { Store } from "../src/store/store.ts";
import { BASE, FIXED_NOW, page as htmlPage, storeLayer, tempDir } from "./support/harness.ts";

const LIMITS = {
  maxBlobBytes: 1_000_000,
  storageQuotaBytes: 0,
  blobGcGraceSeconds: 60,
  trashRetentionDays: 30,
} as const;

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

const run = (dir: string, text: string, params: ReadonlyArray<string | number> = []) =>
  Effect.sync(() => {
    const db = new DatabaseSync(join(dir, "data", "pressbed.db"));
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(text).run(...params);
    db.close();
  });

interface EventRow {
  readonly kind: string;
  readonly payload_json: string | null;
  readonly created_at: number;
}

const events = (dir: string, draftId: string) =>
  Effect.sync(() => {
    const db = new DatabaseSync(join(dir, "data", "pressbed.db"));
    const rows: ReadonlyArray<EventRow> = db
      .prepare(
        "SELECT kind, payload_json, created_at FROM artifact_events WHERE draft_id = ? ORDER BY seq",
      )
      .all(draftId)
      .map((row) => ({
        kind: String(row["kind"]),
        created_at: Number(row["created_at"]),
        payload_json: row["payload_json"] === null ? null : String(row["payload_json"]),
      }));
    const left = Number(
      db.prepare("SELECT COUNT(*) AS n FROM draft_grants WHERE draft_id = ?").get(draftId)?.["n"],
    );
    db.close();
    return { rows, grantsLeft: left };
  });

const ONE_FILE = new TextEncoder().encode(htmlPage("Doc", "<p>hello</p>"));

/** Commit a one-file site, mark it as an artifact when `type` is set, and grant two principals. */
const seed = (dir: string, type: string | null) =>
  Effect.gen(function* () {
    const store = yield* Store;
    const hash = sha256(ONE_FILE);
    yield* store.putBlob(
      LIMITS,
      hash,
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(ONE_FILE);
          controller.close();
        },
      }),
      "text/html",
    );
    const committed = yield* store.commitSite({
      accountId: "local",
      entries: [{ path: "index.html", sha256: hash }],
      baseUrl: BASE,
    });
    const id = String(committed.draft?.["draftId"]);
    if (type !== null) {
      yield* run(dir, "UPDATE drafts SET artifact_type = ? WHERE draft_id = ?", [type, id]);
    }
    yield* store.addGrant(id, "email", "Bob@Example.com", "editor", "local");
    yield* store.addGrant(id, "workspace", "team", "viewer", "local");
    return { store, id };
  });

const GRANTS = [
  { type: "email", value: "bob@example.com", role: "editor", grantedBy: "local" },
  { type: "workspace", value: "team", role: "viewer", grantedBy: "local" },
];

const Snapshot = Schema.Struct({
  was: Schema.Struct({
    draftId: Schema.String,
    accountId: Schema.String,
    artifactType: Schema.String,
    grants: Schema.Array(
      Schema.Struct({
        type: Schema.String,
        value: Schema.String,
        role: Schema.String,
        grantedBy: Schema.String,
      }),
    ),
  }),
});
const decodeSnapshot = Schema.decodeUnknownSync(Schema.fromJsonString(Snapshot));

const checkSnapshot = (row: EventRow | undefined, id: string) => {
  assert.strictEqual(row?.kind, "draft.delete");
  // `logEvent` writes Unix milliseconds; seconds would age out of the retention trim at once.
  assert.isAbove(row?.created_at ?? 0, 1_000_000_000_000);
  const { was } = decodeSnapshot(row?.payload_json ?? "");
  assert.strictEqual(was.draftId, id);
  assert.strictEqual(was.accountId, "local");
  assert.strictEqual(was.artifactType, "page");
  assert.deepStrictEqual(was.grants, GRANTS);
};

describe("draft deletion snapshots its grants", () => {
  it.effect("purgeDraft records a non-empty grant snapshot before draft_grants is emptied", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* Effect.gen(function* () {
          const { store, id } = yield* seed(dir, "page");
          assert.strictEqual((yield* events(dir, id)).grantsLeft, 2);
          yield* store.purgeDraft(LIMITS, "local", id);
          const after = yield* events(dir, id);
          assert.strictEqual(after.grantsLeft, 0);
          const deletes = after.rows.filter((row) => row.kind === "draft.delete");
          assert.strictEqual(deletes.length, 1);
          checkSnapshot(deletes[0], id);
        }).pipe(Effect.provide(storeLayer(join(dir, "data"))));
      }),
    ),
  );

  it.effect("the sweep of an old trash records the same snapshot", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* Effect.gen(function* () {
          const { store, id } = yield* seed(dir, "page");
          yield* store.trashDraft("local", id);
          // A trash newer than the retention stays; one past it is purged by the sweep.
          yield* store.sweepExpiredAndBlobs(LIMITS, () => Effect.void);
          assert.strictEqual((yield* events(dir, id)).grantsLeft, 2);
          yield* run(dir, "UPDATE drafts SET trashed_at = 1 WHERE draft_id = ?", [id]);
          const swept = yield* store.sweepExpiredAndBlobs(LIMITS, () => Effect.void);
          assert.strictEqual(swept.purged, 1);
          const after = yield* events(dir, id);
          assert.strictEqual(after.grantsLeft, 0);
          const deletes = after.rows.filter((row) => row.kind === "draft.delete");
          assert.strictEqual(deletes.length, 1);
          checkSnapshot(deletes[0], id);
        }).pipe(Effect.provide(storeLayer(join(dir, "data"))));
      }),
    ),
  );

  it.effect("a plain site records no deletion event", () =>
    Effect.scoped(
      Effect.gen(function* () {
        yield* TestClock.setTime(FIXED_NOW);
        const dir = yield* tempDir;
        yield* Effect.gen(function* () {
          const { store, id } = yield* seed(dir, null);
          yield* store.purgeDraft(LIMITS, "local", id);
          const after = yield* events(dir, id);
          assert.strictEqual(after.grantsLeft, 0);
          assert.deepStrictEqual(after.rows, []);
        }).pipe(Effect.provide(storeLayer(join(dir, "data"))));
      }),
    ),
  );
});
