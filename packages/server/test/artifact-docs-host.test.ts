/**
 * The artifact cartridge over a real store, run in this process: roles, system documents,
 * per-user documents, search, checkpoints and restores. Other accounts exist only here: the
 * black-box server knows the local account alone.
 */
/* oxlint-disable typescript/no-explicit-any -- capability results are read loosely in a test */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { join } from "node:path";
import { failureReply, runCapability, servedCapabilities } from "../src/cartridges.ts";
import type { HostCaller, HostEnv } from "../src/cartridges.ts";
import { AuthConfig } from "../src/store/rbac.ts";
import { Store } from "../src/store/store.ts";
import { auditCapture, FIXED_NOW, storeLayer, tempDir } from "./support/harness.ts";

const CAPABILITIES = servedCapabilities();

const limits = {
  maxBlobBytes: 1024 * 1024,
  storageQuotaBytes: 0,
  blobGcGraceSeconds: 172_800,
  trashRetentionDays: 30,
};

interface Outcome {
  readonly ok: boolean;
  readonly value?: any;
  readonly status?: number;
  readonly body?: any;
}

interface Rig {
  readonly env: HostEnv;
  readonly owner: HostCaller;
  readonly editor: HostCaller;
  readonly viewer: HostCaller;
  readonly stranger: HostCaller;
  readonly admin: HostCaller;
  readonly run: (caller: HostCaller, name: string, input: unknown) => Effect.Effect<Outcome>;
  readonly ok: (caller: HostCaller, name: string, input: unknown) => Effect.Effect<any>;
  readonly create: () => Effect.Effect<string>;
  readonly rows: (
    text: string,
    params?: ReadonlyArray<string>,
  ) => Effect.Effect<ReadonlyArray<any>>;
}

const caller = (accountId: string, extra: Record<string, unknown> = {}): HostCaller => ({
  identity: { accountId, email: `${accountId}@example.test`, emailVerified: true, ...extra },
});

const withRig = <A, E>(dir: string, body: (rig: Rig) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const capture = auditCapture();
    return yield* Effect.gen(function* () {
      const store = yield* Store;
      const env: HostEnv = { store, auth: new AuthConfig(), limits };
      const owner = caller("local");
      const run = (who: HostCaller, name: string, input: unknown): Effect.Effect<Outcome> => {
        const capability = CAPABILITIES.find((c) => c.contract.name === name);
        if (capability === undefined) {
          return Effect.die(`no capability ${name}`);
        }
        return runCapability(env, who, capability, input as never).pipe(
          Effect.match({
            onSuccess: (value): Outcome => ({ ok: true, value }),
            onFailure: (error): Outcome => {
              const reply = failureReply(error);
              return { ok: false, status: reply.status, body: reply.body };
            },
          }),
        );
      };
      const ok = (who: HostCaller, name: string, input: unknown) =>
        run(who, name, input).pipe(
          Effect.map((outcome) => {
            assert.isTrue(outcome.ok, `${name}: ${JSON.stringify(outcome.body)}`);
            return outcome.value;
          }),
        );
      const create = () =>
        Effect.gen(function* () {
          const made = yield* ok(owner, "artifact_create", { title: "Notes" });
          const id = String(made.artifact.id);
          yield* store.addGrant(id, "email", "editor@example.test", "editor", "local");
          yield* store.addGrant(id, "email", "viewer@example.test", "viewer", "local");
          return id;
        }).pipe(Effect.orDie);
      return yield* body({
        env,
        owner,
        editor: caller("editor"),
        viewer: caller("viewer"),
        stranger: caller("stranger"),
        admin: caller("boss", { instanceRole: "admin" }),
        run,
        ok,
        create,
        rows: (text, params = []) => store.db.all(text, params as never).pipe(Effect.orDie),
      });
    }).pipe(Effect.provide(storeLayer(join(dir, "data"), capture)));
  });

const inRig = <A, E>(body: (rig: Rig) => Effect.Effect<A, E>) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* TestClock.setTime(FIXED_NOW);
      const dir = yield* tempDir;
      return yield* withRig(dir, body);
    }),
  );

const comment = (by: string, text: string) => ({ msgs: [{ by, text }] });

describe("artifact cartridge host", () => {
  it.effect("creates, reads, lists and commits with an optimistic base", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        const got = yield* rig.ok(rig.owner, "artifact_get", { ref: id });
        assert.strictEqual(got.artifact.role, "owner");
        assert.strictEqual(got.artifact.head, 0);
        const first = yield* rig.ok(rig.owner, "artifact_commit", {
          ref: id,
          base: 0,
          files: { "index.html": "<h1>one</h1>" },
        });
        assert.strictEqual(first.version.n, 1);
        const stale = yield* rig.run(rig.owner, "artifact_commit", {
          ref: id,
          base: 0,
          files: { "index.html": "<h1>two</h1>" },
        });
        assert.strictEqual(stale.status, 409);
        assert.deepEqual(
          { error: stale.body.error, head: stale.body.head, base: stale.body.base },
          { error: "conflict", head: 1, base: 0 },
        );
        const read = yield* rig.ok(rig.viewer, "artifact_read_file", {
          ref: id,
          path: "index.html",
        });
        assert.strictEqual(read.content, "<h1>one</h1>");
        const listed = yield* rig.ok(rig.viewer, "artifact_list", {});
        assert.deepEqual(
          listed.artifacts.map((a: any) => a.id),
          [id],
        );
        const hidden = yield* rig.ok(rig.stranger, "artifact_list", {});
        assert.deepEqual(hidden.artifacts, []);
        const denied = yield* rig.run(rig.stranger, "artifact_get", { ref: id });
        assert.strictEqual(denied.status, 404);
        const viewerWrite = yield* rig.run(rig.viewer, "artifact_commit", {
          ref: id,
          files: { "x.txt": "x" },
        });
        assert.strictEqual(viewerWrite.status, 403);
      }),
    ),
  );

  it.effect("checks If-Match on documents", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        const put = yield* rig.ok(rig.editor, "artifact_doc_put", {
          ref: id,
          path: "todo/list",
          data: { items: [] },
          ifMatch: 0,
        });
        assert.strictEqual(put.doc.rev, 1);
        const again = yield* rig.run(rig.editor, "artifact_doc_put", {
          ref: id,
          path: "todo/list",
          data: { items: ["a"] },
          ifMatch: 0,
        });
        assert.strictEqual(again.status, 409);
        assert.strictEqual(again.body.rev, 1);
        const next = yield* rig.ok(rig.editor, "artifact_doc_put", {
          ref: id,
          path: "todo/list",
          data: { items: ["a"] },
          ifMatch: 1,
        });
        assert.strictEqual(next.doc.rev, 2);
        const patched = yield* rig.ok(rig.editor, "artifact_doc_patch", {
          ref: id,
          path: "todo/list",
          data: { title: "T" },
        });
        assert.strictEqual(patched.doc.rev, 3);
        const read = yield* rig.ok(rig.viewer, "artifact_doc_get", { ref: id, path: "todo/list" });
        assert.deepEqual(read.doc.data, { items: ["a"], title: "T" });
      }),
    ),
  );

  it.effect("rejects document paths that climb out of the namespace", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        for (const path of ["../x", "a/../../x", "a//b", "/abs", "a/./b", "a\\b", "x\u0000y"]) {
          const out = yield* rig.run(rig.owner, "artifact_doc_put", { ref: id, path, data: 1 });
          assert.strictEqual(out.status, 400, path);
        }
        const file = yield* rig.run(rig.owner, "artifact_read_file", {
          ref: id,
          path: "../etc/passwd",
        });
        assert.isFalse(file.ok);
        assert.include([400, 404], file.status);
      }),
    ),
  );

  it.effect("keeps users/<principal> documents to their principal", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        yield* rig.ok(rig.viewer, "artifact_doc_put", {
          ref: id,
          path: "users/viewer/prefs",
          data: { dark: true },
        });
        const own = yield* rig.ok(rig.viewer, "artifact_doc_get", {
          ref: id,
          path: "users/viewer/prefs",
        });
        assert.deepEqual(own.doc.data, { dark: true });
        for (const who of [rig.editor, rig.owner, rig.admin]) {
          const read = yield* rig.run(who, "artifact_doc_get", {
            ref: id,
            path: "users/viewer/prefs",
          });
          assert.strictEqual(read.status, 403, who.identity.accountId);
          const write = yield* rig.run(who, "artifact_doc_put", {
            ref: id,
            path: "users/viewer/prefs",
            data: { dark: false },
          });
          assert.strictEqual(write.status, 403, who.identity.accountId);
        }
        const spoof = yield* rig.run(rig.viewer, "artifact_doc_put", {
          ref: id,
          path: "users/editor/prefs",
          data: 1,
        });
        assert.strictEqual(spoof.status, 403);
        const listed = yield* rig.ok(rig.editor, "artifact_doc_list", { ref: id });
        assert.notInclude(
          listed.docs.map((d: any) => d.path),
          "users/viewer/prefs",
        );
      }),
    ),
  );

  it.effect("lets a commenter write _comments and keeps their history append-only", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        yield* rig.ok(rig.owner, "artifact_doc_put", {
          ref: id,
          path: "_comments/c1",
          data: comment("local", "first"),
        });
        const viewer = yield* rig.run(rig.viewer, "artifact_doc_put", {
          ref: id,
          path: "_comments/c2",
          data: comment("viewer", "hi"),
        });
        assert.strictEqual(viewer.status, 403);
        const signed = yield* rig.run(rig.editor, "artifact_doc_put", {
          ref: id,
          path: "_comments/c3",
          data: comment("local", "forged"),
        });
        assert.strictEqual(signed.status, 403);
        const rewrite = yield* rig.run(rig.owner, "artifact_doc_put", {
          ref: id,
          path: "_comments/c1",
          data: comment("local", "rewritten"),
        });
        assert.strictEqual(rewrite.status, 400);
      }),
    ),
  );

  it.effect("keeps _chats to their owner, admin included", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        const chat = {
          host: "host-1",
          owner: "local",
          agent: "requested",
          title: "Plan",
          msgs: [{ by: "local", text: "hello" }],
        };
        yield* rig.ok(rig.owner, "artifact_doc_put", { ref: id, path: "_chats/a", data: chat });
        for (const who of [rig.editor, rig.viewer, rig.admin]) {
          const read = yield* rig.run(who, "artifact_doc_get", { ref: id, path: "_chats/a" });
          assert.strictEqual(read.status, 403, who.identity.accountId);
          const write = yield* rig.run(who, "artifact_doc_put", {
            ref: id,
            path: "_chats/b",
            data: { ...chat, owner: who.identity.accountId },
          });
          assert.strictEqual(write.status, 403, who.identity.accountId);
          const listed = yield* rig.ok(who, "artifact_doc_list", { ref: id });
          assert.notInclude(
            listed.docs.map((d: any) => d.path),
            "_chats/a",
          );
        }
        const mine = yield* rig.ok(rig.owner, "artifact_doc_get", { ref: id, path: "_chats/a" });
        assert.strictEqual(mine.doc.data.title, "Plan");
      }),
    ),
  );

  it.effect("indexes shared documents for search and never _* or users/*", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        yield* rig.ok(rig.editor, "artifact_doc_put", {
          ref: id,
          path: "notes/a",
          data: { text: "zebra crossing" },
        });
        yield* rig.ok(rig.owner, "artifact_doc_put", {
          ref: id,
          path: "_comments/c1",
          data: comment("local", "zebra comment"),
        });
        yield* rig.ok(rig.viewer, "artifact_doc_put", {
          ref: id,
          path: "users/viewer/n",
          data: { text: "zebra private" },
        });
        const found = yield* rig.rows("SELECT path FROM artifact_search WHERE draft_id = ?", [id]);
        assert.deepEqual(
          found.map((row) => row.path),
          ["notes/a"],
        );
        yield* rig.ok(rig.editor, "artifact_doc_delete", { ref: id, path: "notes/a" });
        const gone = yield* rig.rows("SELECT path FROM artifact_search WHERE draft_id = ?", [id]);
        assert.deepEqual(gone, []);
      }),
    ),
  );

  it.effect(
    "checkpoints shared documents and restores them without touching system documents",
    () =>
      inRig((rig) =>
        Effect.gen(function* () {
          const id = yield* rig.create();
          yield* rig.ok(rig.editor, "artifact_doc_put", {
            ref: id,
            path: "notes/a",
            data: { n: 1 },
          });
          yield* rig.ok(rig.owner, "artifact_doc_put", {
            ref: id,
            path: "_comments/c1",
            data: comment("local", "keep me"),
          });
          yield* rig.ok(rig.viewer, "artifact_doc_put", {
            ref: id,
            path: "users/viewer/p",
            data: { mine: true },
          });
          const chat = {
            host: "host-1",
            owner: "local",
            agent: "requested",
            title: "Plan",
            msgs: [{ by: "local", text: "hello" }],
          };
          yield* rig.ok(rig.owner, "artifact_doc_put", { ref: id, path: "_chats/a", data: chat });
          const viewerCheckpoint = yield* rig.run(rig.viewer, "artifact_checkpoint", { ref: id });
          assert.strictEqual(viewerCheckpoint.status, 403);
          const cp = yield* rig.ok(rig.editor, "artifact_checkpoint", { ref: id, msg: "snap" });
          assert.strictEqual(cp.docs, 1);
          const checkpointed = Number(cp.version.n);
          yield* rig.ok(rig.editor, "artifact_doc_put", {
            ref: id,
            path: "notes/a",
            data: { n: 2 },
          });
          yield* rig.ok(rig.editor, "artifact_doc_put", {
            ref: id,
            path: "notes/b",
            data: { n: 3 },
          });
          yield* rig.ok(rig.editor, "artifact_commit", {
            ref: id,
            base: checkpointed,
            from: checkpointed,
            restoreDocs: true,
          });
          const a = yield* rig.ok(rig.editor, "artifact_doc_get", { ref: id, path: "notes/a" });
          assert.deepEqual(a.doc.data, { n: 1 });
          const b = yield* rig.run(rig.editor, "artifact_doc_get", { ref: id, path: "notes/b" });
          assert.strictEqual(b.status, 404);
          const kept = yield* rig.rows(
            "SELECT path FROM artifact_docs WHERE draft_id = ? ORDER BY path",
            [id],
          );
          assert.deepEqual(
            kept.map((row) => row.path),
            ["_chats/a", "_comments/c1", "notes/a", "users/viewer/p"],
          );
        }),
      ),
  );

  it.effect("holds a document to 1 MiB", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        const big = yield* rig.run(rig.owner, "artifact_doc_put", {
          ref: id,
          path: "big",
          data: { text: "x".repeat(1024 * 1024 + 1) },
        });
        assert.strictEqual(big.status, 422);
      }),
    ),
  );
});
