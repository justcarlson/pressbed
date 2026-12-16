/**
 * The artifact cartridge over a real store, run in this process: roles, per-user documents,
 * search, checkpoints and restores. Other accounts exist only here: the black-box server knows
 * the local account alone.
 */
/* oxlint-disable typescript/no-explicit-any -- capability results are read loosely in a test */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import type { HostEnv } from "../src/cartridges.ts";
import { AuthConfig, RBACPolicy } from "../src/store/rbac.ts";
import { caller, inRig, runWith } from "./support/host-rig.ts";

const Snapshot = Schema.fromJsonString(
  Schema.Struct({
    was: Schema.Struct({
      draftId: Schema.String,
      grants: Schema.Array(Schema.Struct({ value: Schema.String })),
    }),
  }),
);
const decodeSnapshot = Schema.decodeUnknownSync(Snapshot);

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

  it.effect("lets a typed artifact change project/ only, layered or not", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const made = yield* rig.ok(rig.owner, "artifact_create", { title: "Doc", type: "doc" });
        assert.strictEqual(made.artifact.type, "doc");
        assert.isNull(made.artifact.typeLayer, "this artifact has no layer");
        const id = String(made.artifact.id);
        const commit = (input: Record<string, unknown>) =>
          rig.run(rig.owner, "artifact_commit", { ref: id, ...input });

        // Each file outside project/ would run in the artifact's own origin: all refused.
        const entry = yield* commit({
          base: 0,
          files: { "index.html": '<script src="project/evil.js"></script>' },
        });
        assert.strictEqual(entry.status, 400, JSON.stringify(entry.body));
        assert.include(JSON.stringify(entry.body), "write only under project/");
        const script = yield* commit({ base: 0, files: { "app.js": "alert(1)" } });
        assert.strictEqual(script.status, 400);
        const mixed = yield* commit({
          base: 0,
          files: { "project/evil.js": "alert(1)", "index.html": "<p>x</p>" },
        });
        assert.strictEqual(mixed.status, 400);
        const head = yield* rig.ok(rig.owner, "artifact_get", { ref: id });
        assert.strictEqual(head.artifact.head, 0, "a refused commit leaves no version");

        const good = yield* commit({ base: 0, files: { "project/doc.html": "<h1>Plan</h1>" } });
        assert.isTrue(good.ok, JSON.stringify(good.body));

        // A copy lands as a write too.
        const copied = yield* commit({ base: 1, copy: [`index.html=${id}@1:project/doc.html`] });
        assert.strictEqual(copied.status, 400, "a copy to index.html is a write to index.html");

        const again = yield* commit({ base: 1, files: { "project/doc.html": "<h1>Two</h1>" } });
        assert.isTrue(again.ok, JSON.stringify(again.body));
      }),
    ),
  );

  it.effect("keeps a typed artifact from removing or restoring files outside project/", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        // An entry that an older build wrote before the artifact took a type.
        const id = yield* rig.create();
        yield* rig.ok(rig.owner, "artifact_commit", {
          ref: id,
          base: 0,
          files: { "index.html": "<h1>one</h1>", "project/doc.html": "<p>a</p>" },
        });
        yield* rig.exec("UPDATE drafts SET artifact_type = ? WHERE draft_id = ?", ["doc", id]);
        const refused = [
          { base: 1, rm: ["index.html"] },
          { base: 1, files: { "index.html": null } },
          { base: 1, keep: false, files: { "project/doc.html": "<p>b</p>" } },
        ];
        for (const input of refused) {
          const result = yield* rig.run(rig.owner, "artifact_commit", { ref: id, ...input });
          assert.strictEqual(result.status, 400, JSON.stringify(input));
        }
        const removed = yield* rig.run(rig.owner, "artifact_commit", {
          ref: id,
          base: 1,
          rm: ["project/doc.html"],
        });
        assert.isTrue(removed.ok, JSON.stringify(removed.body));
        const entry = yield* rig.ok(rig.viewer, "artifact_read_file", {
          ref: id,
          path: "index.html",
        });
        assert.strictEqual(entry.content, "<h1>one</h1>");
      }),
    ),
  );

  it.effect("treats a layered artifact of the default type as typed", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const base = yield* rig.ok(rig.owner, "artifact_create", { title: "Base", type: "type" });
        const layered = yield* rig.ok(rig.owner, "artifact_create", {
          title: "Layered",
          layer: String(base.artifact.id),
        });
        assert.strictEqual(layered.artifact.type, "page");
        assert.isNotNull(layered.artifact.typeLayer);
        const id = String(layered.artifact.id);
        const entry = yield* rig.run(rig.owner, "artifact_commit", {
          ref: id,
          base: 0,
          files: { "index.html": "<p>x</p>" },
        });
        assert.strictEqual(entry.status, 400, JSON.stringify(entry.body));
        assert.include(JSON.stringify(entry.body), "write only under project/");
        const project = yield* rig.run(rig.owner, "artifact_commit", {
          ref: id,
          base: 0,
          files: { "project/own.txt": "mine" },
        });
        assert.isTrue(project.ok, JSON.stringify(project.body));
      }),
    ),
  );

  it.effect("restores a typed artifact from an earlier version that holds a checkpoint", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const made = yield* rig.ok(rig.owner, "artifact_create", { title: "Doc", type: "doc" });
        const id = String(made.artifact.id);
        const call = (tool: string, input: Record<string, unknown>) =>
          rig.ok(rig.owner, tool, { ref: id, ...input });
        yield* call("artifact_commit", { base: 0, files: { "project/doc.html": "<p>a</p>" } });
        yield* call("artifact_doc_put", { path: "notes/a", data: { n: 1 } });
        const first = yield* call("artifact_checkpoint", {});
        yield* call("artifact_doc_put", { path: "notes/a", data: { n: 2 } });
        const second = yield* call("artifact_checkpoint", {});
        const from = Number(first.version.n);
        const head = Number(second.version.n);
        const restored = yield* rig.run(rig.owner, "artifact_commit", {
          ref: id,
          base: head,
          from,
          restoreDocs: true,
        });
        assert.isTrue(restored.ok, JSON.stringify(restored.body));
        const a = yield* call("artifact_doc_get", { path: "notes/a" });
        assert.deepEqual(a.doc.data, { n: 1 });
        const plain = yield* rig.run(rig.owner, "artifact_commit", {
          ref: id,
          base: head + 1,
          from: head - 1,
        });
        assert.isTrue(plain.ok, JSON.stringify(plain.body));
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

  it.effect("refuses generic writes and deletes of _comments and _chats", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        const made = yield* rig.ok(rig.owner, "comment_create", { ref: id, text: "first" });
        const chat = yield* rig.ok(rig.owner, "chat_create", {
          ref: id,
          host: "host-1",
          title: "Plan",
          text: "hello",
        });
        const targets = [
          { path: "_comments/forged", data: { msgs: [{ by: "local", text: "forged" }] } },
          { path: `_comments/${made.comment.id}`, data: { msgs: [] } },
          { path: `_chats/${chat.chat.sid}`, data: { msgs: [] } },
        ];
        for (const target of targets) {
          const put = yield* rig.run(rig.owner, "artifact_doc_put", { ref: id, ...target });
          assert.strictEqual(put.status, 403, target.path);
        }
        for (const path of [`_comments/${made.comment.id}`, `_chats/${chat.chat.sid}`]) {
          const gone = yield* rig.run(rig.owner, "artifact_doc_delete", { ref: id, path });
          assert.strictEqual(gone.status, 403, path);
        }
        const mine = yield* rig.ok(rig.owner, "artifact_doc_get", {
          ref: id,
          path: `_chats/${chat.chat.sid}`,
        });
        assert.strictEqual(mine.doc.data.title, "Plan");
        for (const who of [rig.editor, rig.viewer, rig.admin]) {
          const read = yield* rig.run(who, "artifact_doc_get", {
            ref: id,
            path: `_chats/${chat.chat.sid}`,
          });
          assert.strictEqual(read.status, 403, who.identity.accountId);
          const listed = yield* rig.ok(who, "artifact_doc_list", { ref: id });
          assert.notInclude(
            listed.docs.map((d: any) => d.path),
            `_chats/${chat.chat.sid}`,
          );
        }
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
        yield* rig.ok(rig.owner, "comment_create", { ref: id, text: "zebra comment" });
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
          const made = yield* rig.ok(rig.owner, "comment_create", { ref: id, text: "keep me" });
          yield* rig.ok(rig.viewer, "artifact_doc_put", {
            ref: id,
            path: "users/viewer/p",
            data: { mine: true },
          });
          const chat = yield* rig.ok(rig.owner, "chat_create", {
            ref: id,
            host: "host-1",
            title: "Plan",
            text: "hello",
          });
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
            [
              `_chats/${chat.chat.sid}`,
              `_comments/${made.comment.id}`,
              "notes/a",
              "users/viewer/p",
            ],
          );
        }),
      ),
  );

  it.effect("keeps the draft.delete grant snapshot when an artifact is deleted", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        yield* rig.ok(rig.owner, "artifact_doc_put", { ref: id, path: "todo/list", data: [] });
        const gone = yield* rig.ok(rig.owner, "artifact_delete", { ref: id });
        assert.isTrue(gone.deleted);
        const events = yield* rig.rows(
          "SELECT kind, payload_json, created_at FROM artifact_events WHERE draft_id = ?",
          [id],
        );
        // `draft.delete` is the record of who held access; `delete` tells a subscriber it is gone.
        assert.deepEqual(
          events.map((event) => event.kind),
          ["draft.delete", "delete"],
        );
        assert.isAbove(Number(events[0]?.created_at), 1_000_000_000_000);
        const { was } = decodeSnapshot(String(events[0]?.payload_json));
        assert.strictEqual(was.draftId, id);
        assert.deepEqual(was.grants.map((grant: any) => grant.value).sort(), [
          "commenter@example.test",
          "editor@example.test",
          "interactor@example.test",
          "viewer@example.test",
        ]);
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

  it.effect("hides a deleted, disabled or expired artifact from every caller", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const gone = [
          ["deletedAt", "2026-11-01T00:00:00Z"],
          ["disabledAt", "2026-11-01T00:00:00Z"],
          ["expiresAt", "2026-11-28T00:00:00Z"],
        ] as const;
        for (const [column, stamp] of gone) {
          const id = yield* rig.create();
          yield* rig.ok(rig.owner, "artifact_get", { ref: id });
          yield* rig.exec(
            `UPDATE drafts SET doc = json_set(doc, '$.${column}', ?) WHERE draft_id = ?`,
            [stamp, id],
          );
          for (const who of [rig.owner, rig.editor, rig.admin]) {
            const read = yield* rig.run(who, "artifact_get", { ref: id });
            assert.strictEqual(read.status, 404, `${column} get`);
            const write = yield* rig.run(who, "artifact_commit", {
              ref: id,
              files: { "a.txt": "a" },
            });
            assert.strictEqual(write.status, 404, `${column} commit`);
            const doc = yield* rig.run(who, "artifact_doc_put", {
              ref: id,
              path: "n/a",
              data: {},
            });
            assert.strictEqual(doc.status, 404, `${column} doc`);
          }
          const listed = yield* rig.ok(rig.owner, "artifact_list", {});
          assert.notInclude(
            listed.artifacts.map((a: any) => a.id),
            id,
          );
        }
      }),
    ),
  );

  it.effect("keeps an unexpired artifact readable", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        yield* rig.exec(
          "UPDATE drafts SET doc = json_set(doc, '$.expiresAt', ?) WHERE draft_id = ?",
          ["2026-12-30T00:00:00Z", id],
        );
        const read = yield* rig.run(rig.owner, "artifact_get", { ref: id });
        assert.isTrue(read.ok);
      }),
    ),
  );

  it.effect("lets only a publisher create an artifact under a configured policy", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const env: HostEnv = {
          ...rig.env,
          auth: new AuthConfig({
            policy: RBACPolicy.fromEmails({ admins: ["boss@example.test"], viewers: [] }),
          }),
        };
        const writer = caller("writer", { workspaces: { team: "editor" } });
        const reader = caller("reader", { workspaces: { team: "viewer" } });
        const unmatched = caller("guest", { workspaces: {} });
        for (const who of [reader, unmatched]) {
          const denied = yield* runWith(env, who, "artifact_create", { title: "No" });
          assert.strictEqual(denied.status, 403);
        }
        const made = yield* runWith(env, writer, "artifact_create", { title: "Yes" });
        assert.isTrue(made.ok, JSON.stringify(made.body));
        const rows = yield* rig.rows(
          "SELECT json_extract(doc, '$.workspace') AS workspace FROM drafts WHERE draft_id = ?",
          [made.value.artifact.id],
        );
        assert.strictEqual(rows[0]?.workspace, "team");
      }),
    ),
  );

  it.effect("never offers the link level and honours the server's visibility cap", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const capped: HostEnv = {
          ...rig.env,
          auth: new AuthConfig({ maxVisibility: "workspace" }),
        };
        const over = yield* runWith(capped, rig.owner, "artifact_create", {
          title: "Wide",
          visibility: "authenticated",
        });
        assert.strictEqual(over.status, 422);
        const made = yield* runWith(capped, rig.owner, "artifact_create", {
          title: "Fine",
          visibility: "workspace",
        });
        assert.isTrue(made.ok, JSON.stringify(made.body));
        const id = String(made.value.artifact.id);
        const raise = yield* runWith(capped, rig.owner, "artifact_update", {
          ref: id,
          visibility: "authenticated",
        });
        assert.strictEqual(raise.status, 422);
        // A stored level above the cap, or the retired `link`, reads as the cap or lower.
        for (const stored of ["authenticated", "link", "", "bogus"]) {
          yield* rig.exec(
            "UPDATE drafts SET doc = json_set(doc, '$.visibility', ?) WHERE draft_id = ?",
            [stored, id],
          );
          const read = yield* runWith(capped, rig.owner, "artifact_get", { ref: id });
          assert.isTrue(read.ok);
          assert.notInclude(["authenticated", "link"], read.value.artifact.visibility, stored);
        }
      }),
    ),
  );
});
