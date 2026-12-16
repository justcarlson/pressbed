/**
 * The agent-chat cartridge over a real store: a chat is the artifact owner's alone.
 */
/* oxlint-disable typescript/no-explicit-any -- capability results are read loosely in a test */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import type { HostCaller } from "../src/cartridges.ts";
import { inRig } from "./support/host-rig.ts";

const node = (who: HostCaller): HostCaller => ({ ...who, scope: "node" });
const agent = (who: HostCaller, id: string, thread: string): HostCaller => ({
  ...who,
  scope: "turn",
  boundDraftId: id,
  thread,
});

describe("agent-chat cartridge host", () => {
  it.effect("lets the owner create, read, list and reply", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        const made = yield* rig.ok(rig.owner, "chat_create", {
          ref: id,
          host: "box",
          title: "Plan",
          text: "hello",
        });
        assert.strictEqual(made.chat.agent, "requested");
        assert.strictEqual(made.chat.thread, "");
        assert.strictEqual(made.chat.owner, "local");
        assert.strictEqual(made.chat.msgs.length, 1);
        assert.isUndefined(made.chat.msgs[0].agent);
        const sid = made.chat.sid;
        const listed = yield* rig.ok(rig.owner, "chat_list", { ref: id });
        assert.deepEqual(
          listed.chats.map((c: any) => c.sid),
          [sid],
        );
        const got = yield* rig.ok(rig.owner, "chat_get", { ref: id, sid });
        assert.strictEqual(got.chat.title, "Plan");
        const more = yield* rig.ok(rig.owner, "chat_reply", { ref: id, sid, text: "again" });
        assert.strictEqual(more.chat.msgs.length, 2);
        assert.strictEqual(more.chat.agent, "requested");
      }),
    ),
  );

  it.effect("keeps every other role out, admin included", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        const made = yield* rig.ok(rig.owner, "chat_create", {
          ref: id,
          host: "box",
          title: "Private",
          text: "secret",
        });
        const sid = made.chat.sid;
        const reads = [
          ["chat_list", { ref: id }],
          ["chat_get", { ref: id, sid }],
        ] as const;
        const writes = [
          ["chat_create", { ref: id, host: "box", title: "t", text: "x" }],
          ["chat_reply", { ref: id, sid, text: "x" }],
          ["chat_retry", { ref: id, sid }],
        ] as const;
        for (const who of [rig.admin, rig.editor, rig.interactor, rig.commenter, rig.viewer]) {
          for (const [name, input] of [...reads, ...writes]) {
            const out = yield* rig.run(who, name, input);
            const label = `${who.identity.accountId} ${name}`;
            assert.isFalse(out.ok, label);
            assert.isTrue(out.status === 403 || out.status === 404, `${label} ${out.status}`);
            assert.notInclude(JSON.stringify(out.body ?? ""), "secret", label);
          }
        }
        const stranger = yield* rig.run(rig.stranger, "chat_get", { ref: id, sid });
        assert.strictEqual(stranger.status, 404);
        const rows = yield* rig.rows(
          "SELECT path FROM artifact_docs WHERE draft_id = ? AND path LIKE '_chats/%'",
          [id],
        );
        assert.strictEqual(rows.length, 1);
      }),
    ),
  );

  it.effect("never deletes a chat or writes one through the generic document tools", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        const made = yield* rig.ok(rig.owner, "chat_create", {
          ref: id,
          host: "box",
          title: "Keep",
          text: "hi",
        });
        const path = `_chats/${made.chat.sid}`;
        for (const who of [rig.owner, rig.admin, rig.editor]) {
          const del = yield* rig.run(who, "artifact_doc_delete", { ref: id, path });
          assert.isFalse(del.ok, who.identity.accountId);
          assert.strictEqual(del.status, 403, who.identity.accountId);
        }
        const forged = yield* rig.run(rig.owner, "artifact_doc_put", {
          ref: id,
          path: "_chats/forged",
          value: { host: "box", owner: "local", title: "t", agent: "", msgs: [] },
        });
        assert.isFalse(forged.ok);
        const rows = yield* rig.rows(
          "SELECT path FROM artifact_docs WHERE draft_id = ? AND path LIKE '_chats/%'",
          [id],
        );
        assert.deepEqual(
          rows.map((r) => r.path),
          [path],
        );
      }),
    ),
  );

  it.effect("keeps host, owner and title fixed and bounds the text", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        const bad = [
          { host: "box", title: "", text: "x" },
          { host: "box", title: "t".repeat(161), text: "x" },
          { host: "box", title: "ok", text: "" },
          { host: "box", title: "ok", text: "x".repeat(100_001) },
        ];
        for (const input of bad) {
          const out = yield* rig.run(rig.owner, "chat_create", { ref: id, ...input });
          assert.isFalse(out.ok, JSON.stringify(input).slice(0, 40));
        }
        const made = yield* rig.ok(rig.owner, "chat_create", {
          ref: id,
          host: "box",
          title: "Fixed",
          text: "x",
        });
        const sid = made.chat.sid;
        const empty = yield* rig.run(rig.owner, "chat_reply", { ref: id, sid, text: "" });
        assert.isFalse(empty.ok);
        const got = yield* rig.ok(rig.owner, "chat_get", { ref: id, sid });
        assert.strictEqual(got.chat.host, "box");
        assert.strictEqual(got.chat.owner, "local");
        assert.strictEqual(got.chat.title, "Fixed");
        const huge = yield* rig.run(rig.owner, "chat_reply", {
          ref: id,
          sid,
          text: "x".repeat(100_001),
        });
        assert.isFalse(huge.ok);
      }),
    ),
  );

  it.effect("binds a thread once, through a node key, and only then lets the agent speak", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        const made = yield* rig.ok(rig.owner, "chat_create", {
          ref: id,
          host: "box",
          title: "Bind",
          text: "q",
        });
        const sid = made.chat.sid;
        const ghost = agent(rig.owner, id, "thread-1");
        const early = yield* rig.run(ghost, "chat_reply", { ref: id, sid, text: "hi" });
        assert.isFalse(early.ok, "no thread bound yet");
        const textFromNode = yield* rig.run(node(rig.owner), "chat_reply", {
          ref: id,
          sid,
          text: "hi",
        });
        assert.strictEqual(textFromNode.status, 403);
        const agentBinds = yield* rig.run(ghost, "chat_reply", {
          ref: id,
          sid,
          thread: "thread-1",
        });
        assert.isFalse(agentBinds.ok, "the agent never binds its own thread");
        const bound = yield* rig.ok(node(rig.owner), "chat_reply", {
          ref: id,
          sid,
          thread: "thread-1",
          state: "delivered",
        });
        assert.strictEqual(bound.chat.thread, "thread-1");
        assert.strictEqual(bound.chat.agent, "delivered");
        const rebind = yield* rig.run(node(rig.owner), "chat_reply", {
          ref: id,
          sid,
          thread: "thread-2",
        });
        assert.isFalse(rebind.ok, "a thread binds once");
        const wrong = yield* rig.run(agent(rig.owner, id, "thread-2"), "chat_reply", {
          ref: id,
          sid,
          text: "intruder",
        });
        assert.isFalse(wrong.ok, "another thread cannot speak");
        const spoke = yield* rig.ok(ghost, "chat_reply", { ref: id, sid, text: "answer" });
        assert.strictEqual(spoke.chat.msgs[1].agent, true);
        assert.strictEqual(spoke.chat.msgs[1].text, "answer");
        const read = yield* rig.ok(ghost, "chat_get", { ref: id, sid });
        assert.strictEqual(read.chat.msgs.length, 2);
        const owned = yield* rig.ok(rig.owner, "chat_get", { ref: id, sid });
        assert.strictEqual(owned.chat.msgs[1].agent, true);
        const create = yield* rig.run(ghost, "chat_create", {
          ref: id,
          host: "box",
          title: "x",
          text: "x",
        });
        assert.isFalse(create.ok);
      }),
    ),
  );

  it.effect("retries only a failed chat, for the owner", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        const made = yield* rig.ok(rig.owner, "chat_create", {
          ref: id,
          host: "box",
          title: "Retry",
          text: "q",
        });
        const sid = made.chat.sid;
        const early = yield* rig.run(rig.owner, "chat_retry", { ref: id, sid });
        assert.isFalse(early.ok, "a requested chat is not failed");
        const failed = yield* rig.ok(node(rig.owner), "chat_reply", {
          ref: id,
          sid,
          state: "failed",
          error: "no agent",
        });
        assert.strictEqual(failed.chat.agent, "failed");
        assert.strictEqual(failed.chat.error, "no agent");
        for (const who of [node(rig.owner), { ...rig.owner, scope: "ro" as const }, rig.admin]) {
          const out = yield* rig.run(who, "chat_retry", { ref: id, sid });
          assert.isFalse(out.ok, who.scope ?? who.identity.accountId);
        }
        const again = yield* rig.ok(rig.owner, "chat_retry", { ref: id, sid });
        assert.strictEqual(again.chat.agent, "requested");
        assert.strictEqual(again.chat.error, "");
        assert.strictEqual(again.chat.msgs.length, 1);
      }),
    ),
  );

  it.effect("keeps chats out of the generic document reads of a turn token or a thread", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        const first = yield* rig.ok(rig.owner, "chat_create", {
          ref: id,
          host: "box",
          title: "A",
          text: "secret-a",
        });
        const second = yield* rig.ok(rig.owner, "chat_create", {
          ref: id,
          host: "box",
          title: "B",
          text: "secret-b",
        });
        yield* rig.ok(node(rig.owner), "chat_reply", {
          ref: id,
          sid: first.chat.sid,
          thread: "thread-1",
        });
        const turn = agent(rig.owner, id, "thread-1");
        const threadless: HostCaller = { ...rig.owner, scope: "turn", boundDraftId: id };
        for (const who of [turn, threadless]) {
          for (const sid of [first.chat.sid, second.chat.sid]) {
            const got = yield* rig.run(who, "artifact_doc_get", { ref: id, path: `_chats/${sid}` });
            assert.isFalse(got.ok, `${who.thread ?? "no thread"} ${sid}`);
            assert.strictEqual(got.status, 403);
            assert.notInclude(JSON.stringify(got.body ?? ""), "secret");
          }
          for (const prefix of ["_chats/", "_", ""]) {
            const listed = yield* rig.ok(who, "artifact_doc_list", { ref: id, prefix });
            assert.deepEqual(
              listed.docs.filter((doc: any) => doc.path.startsWith("_chats/")),
              [],
              `prefix "${prefix}"`,
            );
          }
        }
        // The owner still reads their own chats this way, and a chat naming another owner stays shut.
        const mine = yield* rig.ok(rig.owner, "artifact_doc_get", {
          ref: id,
          path: `_chats/${first.chat.sid}`,
        });
        assert.strictEqual(mine.doc.data.owner, "local");
        yield* rig.exec(
          "INSERT INTO artifact_docs (draft_id, path, rev, body, size_bytes, updated_by, updated_at)" +
            " VALUES (?, '_chats/foreign', 1, ?, 40, 'someone', '2026-01-01T00:00:00Z')",
          [id, JSON.stringify({ host: "box", owner: "someone", title: "x", agent: "", msgs: [] })],
        );
        const foreign = yield* rig.run(rig.owner, "artifact_doc_get", {
          ref: id,
          path: "_chats/foreign",
        });
        assert.strictEqual(foreign.status, 403);
        const own = yield* rig.ok(rig.owner, "artifact_doc_list", { ref: id, prefix: "_chats/" });
        assert.deepEqual(
          own.docs.map((doc: any) => doc.path).sort(),
          [`_chats/${first.chat.sid}`, `_chats/${second.chat.sid}`].sort(),
        );
      }),
    ),
  );

  it.effect("keeps a read-only key from writing", () =>
    inRig((rig) =>
      Effect.gen(function* () {
        const id = yield* rig.create();
        const readOnly: HostCaller = { ...rig.owner, scope: "ro" };
        const out = yield* rig.run(readOnly, "chat_create", {
          ref: id,
          host: "box",
          title: "t",
          text: "x",
        });
        assert.isFalse(out.ok);
        const listed = yield* rig.ok(readOnly, "chat_list", { ref: id });
        assert.deepEqual(listed.chats, []);
      }),
    ),
  );
});
