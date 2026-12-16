/**
 * The comments cartridge over a real store, run in this process: the hash chain, roles, agent
 * requests and a turn token bound to one draft.
 */
/* oxlint-disable typescript/no-explicit-any -- capability results are read loosely in a test */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import type { HostCaller } from "../src/cartridges.ts";
import { caller, inRig } from "./support/host-rig.ts";
import type { Rig } from "./support/host-rig.ts";

const decodeBody = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Any));
const encodeBody = Schema.encodeSync(Schema.fromJsonString(Schema.Any));

/** Rewrite a stored comment the way someone with write access to the database would. */
const tamper = (rig: Rig, id: string, commentId: string, edit: (body: any) => void) =>
  Effect.gen(function* () {
    const rows = yield* rig.rows("SELECT body FROM artifact_docs WHERE draft_id = ? AND path = ?", [
      id,
      `_comments/${commentId}`,
    ]);
    const body = decodeBody(String(rows[0]?.body));
    edit(body);
    yield* rig.exec("UPDATE artifact_docs SET body = ? WHERE draft_id = ? AND path = ?", [
      encodeBody(body),
      id,
      `_comments/${commentId}`,
    ]);
  });

const node = (who: HostCaller): HostCaller => ({ ...who, scope: "node" });
const turn = (who: HostCaller, id: string): HostCaller => ({
  ...who,
  scope: "turn",
  boundDraftId: id,
  thread: "thread-1",
});

describe("comments cartridge host", () => {
  it.effect("stamps who and when, and lets a commenter start and reply", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        const made = yield* rig.ok(rig.commenter, "comment_create", {
          ref: id,
          text: "first",
          anchor: { line: 3 },
        });
        assert.strictEqual(made.comment.verified, true);
        assert.deepEqual(made.comment.anchor, { line: 3 });
        assert.strictEqual(made.comment.msgs[0].by, "commenter");
        assert.isUndefined(made.comment.msgs[0].agent);
        const reply = yield* rig.ok(rig.interactor, "comment_reply", {
          ref: id,
          id: made.comment.id,
          text: "second",
        });
        assert.deepEqual(
          reply.comment.msgs.map((m: any) => m.by),
          ["commenter", "interactor"],
        );
        const listed = yield* rig.ok(rig.viewer, "comment_list", { ref: id });
        assert.strictEqual(listed.comments.length, 1);
        assert.strictEqual(listed.comments[0].verified, true);
        const resolved = yield* rig.ok(rig.commenter, "comment_resolve", {
          ref: id,
          id: made.comment.id,
        });
        assert.strictEqual(resolved.comment.resolved, true);
      }),
    ),
  );

  it.effect("keeps a viewer read-only and a stranger out", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        const made = yield* rig.ok(rig.owner, "comment_create", { ref: id, text: "hi" });
        const body = { ref: id, id: made.comment.id };
        const writes = [
          ["comment_create", { ref: id, text: "no" }],
          ["comment_reply", { ...body, text: "no" }],
          ["comment_resolve", body],
          ["comment_send_agent", body],
          ["comment_delete", body],
        ] as const;
        for (const [name, input] of writes) {
          const viewer = yield* rig.run(rig.viewer, name, input);
          assert.strictEqual(viewer.status, 403, name);
          const stranger = yield* rig.run(rig.stranger, name, input);
          assert.strictEqual(stranger.status, 404, name);
        }
        const read = yield* rig.ok(rig.viewer, "comment_list", { ref: id });
        assert.strictEqual(read.comments.length, 1);
        const outsider = yield* rig.run(rig.stranger, "comment_list", { ref: id });
        assert.strictEqual(outsider.status, 404);
      }),
    ),
  );

  it.effect("rejects a tampered text, by, time, agent flag, prevHash or hmac", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        const edits: ReadonlyArray<readonly [string, (body: any) => void]> = [
          ["text", (body) => (body.msgs[1].text = "edited")],
          ["by", (body) => (body.msgs[0].by = "local")],
          ["time", (body) => (body.msgs[1].time = "2020-01-01T00:00:00.000Z")],
          ["agent", (body) => (body.msgs[1].agent = true)],
          ["prevHash", (body) => (body.msgs[1].prevHash = "genesis")],
          ["hmac", (body) => (body.msgs[0].hmac = "0".repeat(64))],
          ["reorder", (body) => body.msgs.reverse()],
          ["drop", (body) => body.msgs.shift()],
        ];
        for (const [label, edit] of edits) {
          const made = yield* rig.ok(rig.commenter, "comment_create", { ref: id, text: "one" });
          yield* rig.ok(rig.editor, "comment_reply", {
            ref: id,
            id: made.comment.id,
            text: "two",
          });
          yield* tamper(rig, id, made.comment.id, edit);
          const listed = yield* rig.ok(rig.viewer, "comment_list", { ref: id });
          const row = listed.comments.find((c: any) => c.id === made.comment.id);
          assert.strictEqual(row.verified, false, label);
          assert.deepEqual(row.msgs, [], label);
          for (const [name, extra] of [
            ["comment_reply", { text: "after" }],
            ["comment_resolve", {}],
          ] as const) {
            const blocked = yield* rig.run(rig.commenter, name, {
              ref: id,
              id: made.comment.id,
              ...extra,
            });
            assert.strictEqual(blocked.status, 409, `${label} ${name}`);
          }
          const agent = yield* rig.run(rig.editor, "comment_send_agent", {
            ref: id,
            id: made.comment.id,
          });
          assert.strictEqual(agent.status, 409, `${label} send_agent`);
        }
      }),
    ),
  );

  it.effect("limits the agent state to an editor, and a node key may only report", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        const made = yield* rig.ok(rig.commenter, "comment_create", { ref: id, text: "ask" });
        const base = { ref: id, id: made.comment.id };
        for (const who of [rig.viewer, rig.commenter, rig.interactor]) {
          const refused = yield* rig.run(who, "comment_send_agent", base);
          assert.strictEqual(refused.status, 403, who.identity.accountId);
        }
        const reported = yield* rig.run(node(rig.editor), "comment_send_agent", {
          ...base,
          state: "delivered",
        });
        assert.strictEqual(reported.status, 409, "nothing requested yet");
        const asked = yield* rig.ok(rig.editor, "comment_send_agent", base);
        assert.strictEqual(asked.comment.agent, "requested");
        // A thread that waits on the agent is locked below editor.
        for (const who of [rig.commenter, rig.interactor]) {
          for (const name of ["comment_reply", "comment_resolve"] as const) {
            const locked = yield* rig.run(who, name, { ...base, text: "more" });
            assert.strictEqual(locked.status, 403, `${who.identity.accountId} ${name}`);
          }
        }
        const editorReply = yield* rig.run(rig.editor, "comment_reply", { ...base, text: "ok" });
        assert.isTrue(editorReply.ok);
        const nodeAsks = yield* rig.run(node(rig.editor), "comment_send_agent", base);
        assert.strictEqual(nodeAsks.status, 403);
        const nodeWrites = yield* rig.run(node(rig.editor), "comment_reply", {
          ...base,
          text: "x",
        });
        assert.strictEqual(nodeWrites.status, 403);
        const delivered = yield* rig.ok(node(rig.editor), "comment_send_agent", {
          ...base,
          state: "delivered",
        });
        assert.strictEqual(delivered.comment.agent, "delivered");
        const editorFails = yield* rig.run(rig.editor, "comment_send_agent", {
          ...base,
          state: "failed",
        });
        assert.strictEqual(editorFails.status, 403);
        const admin = yield* rig.ok(rig.admin, "comment_send_agent", base);
        assert.strictEqual(admin.comment.agent, "requested");
        const failed = yield* rig.ok(node(rig.owner), "comment_send_agent", {
          ...base,
          state: "failed",
        });
        assert.strictEqual(failed.comment.agent, "failed");
      }),
    ),
  );

  it.effect("lets only an editor delete", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        const made = yield* rig.ok(rig.commenter, "comment_create", { ref: id, text: "bye" });
        const base = { ref: id, id: made.comment.id };
        for (const who of [rig.viewer, rig.commenter, rig.interactor]) {
          const refused = yield* rig.run(who, "comment_delete", base);
          assert.strictEqual(refused.status, 403, who.identity.accountId);
        }
        for (const who of [node(rig.editor), turn(rig.owner, id)]) {
          const refused = yield* rig.run(who, "comment_delete", base);
          assert.strictEqual(refused.status, 403, who.scope);
        }
        const gone = yield* rig.ok(rig.editor, "comment_delete", base);
        assert.isTrue(gone.deleted);
        const again = yield* rig.ok(rig.admin, "comment_delete", base);
        assert.isFalse(again.deleted);
      }),
    ),
  );

  it.effect("lets a turn token reply and resolve on its bound draft only", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        const other = yield* rig.create();
        const made = yield* rig.ok(rig.commenter, "comment_create", { ref: id, text: "q" });
        const elsewhere = yield* rig.ok(rig.owner, "comment_create", { ref: other, text: "q" });
        const agent = turn(rig.owner, id);
        const reply = yield* rig.ok(agent, "comment_reply", {
          ref: id,
          id: made.comment.id,
          text: "answer",
        });
        assert.strictEqual(reply.comment.msgs[1].agent, true);
        assert.strictEqual(reply.comment.verified, true);
        const resolved = yield* rig.ok(agent, "comment_resolve", { ref: id, id: made.comment.id });
        assert.strictEqual(resolved.comment.resolved, true);
        const listed = yield* rig.ok(agent, "comment_list", { ref: id });
        assert.strictEqual(listed.comments.length, 1);
        const strayReply = yield* rig.run(agent, "comment_reply", {
          ref: other,
          id: elsewhere.comment.id,
          text: "x",
        });
        assert.strictEqual(strayReply.status, 404);
        const strayList = yield* rig.run(agent, "comment_list", { ref: other });
        assert.strictEqual(strayList.status, 404);
        for (const [name, input] of [
          ["comment_create", { ref: id, text: "new" }],
          ["comment_send_agent", { ref: id, id: made.comment.id }],
          ["comment_delete", { ref: id, id: made.comment.id }],
        ] as const) {
          const refused = yield* rig.run(agent, name, input);
          assert.strictEqual(refused.status, 403, name);
        }
      }),
    ),
  );

  it.effect("keeps a read-only key from writing", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        const made = yield* rig.ok(rig.owner, "comment_create", { ref: id, text: "hi" });
        const readOnly: HostCaller = { ...rig.owner, scope: "ro" };
        const listed = yield* rig.ok(readOnly, "comment_list", { ref: id });
        assert.strictEqual(listed.comments.length, 1);
        for (const [name, input] of [
          ["comment_create", { ref: id, text: "x" }],
          ["comment_reply", { ref: id, id: made.comment.id, text: "x" }],
          ["comment_resolve", { ref: id, id: made.comment.id }],
          ["comment_send_agent", { ref: id, id: made.comment.id }],
          ["comment_delete", { ref: id, id: made.comment.id }],
        ] as const) {
          const refused = yield* rig.run(readOnly, name, input);
          assert.strictEqual(refused.status, 403, name);
        }
        assert.strictEqual(caller("x").identity.accountId, "x");
      }),
    ),
  );
});
