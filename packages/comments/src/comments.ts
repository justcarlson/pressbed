/**
 * The comment capabilities. A thread is one `_comments/<id>` document in `artifact_docs`; the
 * generic document capabilities never write it. Every change to a thread verifies its whole
 * chain first, so a tampered thread stops taking replies, resolves and agent updates.
 */
import { randomUUID } from "node:crypto";
import { Effect, Option, Schema } from "effect";

import {
  ArtifactConflict,
  ArtifactForbidden,
  ArtifactHost,
  ArtifactNotFound,
  invalid,
  mutateDoc,
  readDocs,
  removeDoc,
  requireRole,
  requireView,
  utf8Size,
} from "@pressbed/artifact-docs";
import type { Access, StoredDoc } from "@pressbed/artifact-docs";

import { appendMessage, verifyCommentChain } from "./chain.ts";
import type { ChainMessage } from "./chain.ts";
import { AGENT_STATES } from "./contracts.ts";

/** The KDF purpose of the chain key. */
export const CHAIN_PURPOSE = "comment-chain";

export const COMMENT_PREFIX = "_comments/";
const MAX_MESSAGES = 500;
const MAX_TEXT_CHARS = 10_000;
const MAX_ANCHOR_BYTES = 4096;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

type AgentState = (typeof AGENT_STATES)[number];

const Stored = Schema.Struct({
  anchor: Schema.optionalKey(Schema.Unknown),
  resolved: Schema.Boolean,
  agent: Schema.Literals(AGENT_STATES),
  msgs: Schema.Array(Schema.Unknown),
});

type StoredComment = typeof Stored.Type;

const decodeStored = Schema.decodeUnknownOption(Stored);

interface Thread {
  readonly body: StoredComment;
  readonly messages: ReadonlyArray<ChainMessage>;
}

interface View {
  readonly id: string;
  readonly rev: number;
  readonly anchor: unknown;
  readonly resolved: boolean;
  readonly agent: AgentState;
  readonly verified: boolean;
  readonly msgs: ReadonlyArray<{
    readonly by: string;
    readonly text: string;
    readonly time: string;
    readonly agent?: boolean;
  }>;
}

const pathOf = (id: string): string => `${COMMENT_PREFIX}${id}`;

const viewOf = (
  id: string,
  rev: number,
  body: StoredComment,
  messages: ReadonlyArray<ChainMessage> | undefined,
): View => ({
  id,
  rev,
  anchor: body.anchor ?? null,
  resolved: body.resolved,
  agent: body.agent,
  verified: messages !== undefined,
  msgs: (messages ?? []).map((m) => ({
    by: m.by,
    text: m.text,
    time: m.time,
    ...(m.agent === true ? { agent: true } : {}),
  })),
});

const cleanText = (text: string) => {
  if (text.trim() === "") {
    return Effect.fail(invalid("A comment message needs text."));
  }
  return text.length > MAX_TEXT_CHARS
    ? Effect.fail(invalid(`A comment message has at most ${MAX_TEXT_CHARS} characters.`))
    : Effect.succeed(text);
};

const cleanId = (id: string) =>
  ID_RE.test(id)
    ? Effect.succeed(id)
    : Effect.fail(new ArtifactNotFound({ message: "Comment not found." }));

/** A key that may only read, or only report on a request, never writes a thread's messages. */
const refuseScope = (scope: string | undefined, ...refused: ReadonlyArray<string>) =>
  scope !== undefined && refused.includes(scope)
    ? Effect.fail(new ArtifactForbidden({ message: "This key cannot do that to a comment." }))
    : Effect.void;

/** The comment as the caller sees it after a write. */
const commentAfterWrite = (
  id: string,
  written: {
    readonly rev: number;
    readonly result: {
      readonly body: StoredComment;
      readonly messages: ReadonlyArray<ChainMessage>;
    };
  },
) => ({ comment: viewOf(id, written.rev, written.result.body, written.result.messages) });

/** The stored thread, with its chain verified. A thread that fails the check is refused. */
const verifiedThread = Effect.fn("comment.verify")(function* verifiedThread(
  key: string,
  draftId: string,
  id: string,
  prev: StoredDoc | undefined,
) {
  if (prev === undefined) {
    return yield* new ArtifactNotFound({ message: "Comment not found." });
  }
  const decoded = decodeStored(prev.value);
  if (Option.isNone(decoded)) {
    return yield* new ArtifactConflict({
      message: "The comment thread is damaged.",
      rev: prev.rev,
    });
  }
  const verdict = verifyCommentChain(key, { draftId, path: pathOf(id) }, decoded.value.msgs);
  if (!verdict.ok) {
    return yield* new ArtifactConflict({
      message: `The comment thread fails its integrity check at message ${verdict.index}.`,
      rev: prev.rev,
    });
  }
  const thread: Thread = { body: decoded.value, messages: verdict.messages };
  return thread;
});

/** A thread that waits on the agent is locked for everyone below editor. */
const refuseLocked = (access: Access, body: StoredComment) =>
  body.agent === "requested" && !access.edit
    ? Effect.fail(
        new ArtifactForbidden({ message: "The agent is working on this thread. Wait for it." }),
      )
    : Effect.void;

export const commentList = Effect.fn("comment.list")(function* commentList(input: {
  readonly ref: string;
}) {
  const host = yield* ArtifactHost;
  const access = yield* requireView(input.ref);
  const draftId = access.artifact.id;
  const docs = yield* readDocs(draftId, COMMENT_PREFIX);
  const key = host.kdf(CHAIN_PURPOSE);
  const comments = docs.flatMap((doc) => {
    const id = doc.path.slice(COMMENT_PREFIX.length);
    const decoded = decodeStored(doc.value);
    if (Option.isNone(decoded)) {
      return [];
    }
    const verdict = verifyCommentChain(key, { draftId, path: doc.path }, decoded.value.msgs);
    return [viewOf(id, doc.rev, decoded.value, verdict.ok ? verdict.messages : undefined)];
  });
  return { comments };
});

export const commentCreate = Effect.fn("comment.create")(function* commentCreate(input: {
  readonly ref: string;
  readonly text: string;
  readonly anchor?: unknown;
}) {
  const host = yield* ArtifactHost;
  const access = yield* requireRole(input.ref, "comment");
  yield* refuseScope(host.caller.scope, "ro", "node");
  const text = yield* cleanText(input.text);
  if (
    input.anchor !== undefined &&
    utf8Size(JSON.stringify(input.anchor) ?? "") > MAX_ANCHOR_BYTES
  ) {
    return yield* invalid(`A comment anchor holds at most ${MAX_ANCHOR_BYTES} bytes.`);
  }
  const draftId = access.artifact.id;
  const id = randomUUID().replaceAll("-", "");
  const path = pathOf(id);
  const written = yield* mutateDoc(draftId, path, (_prev, now) =>
    Effect.sync(() => {
      const first = appendMessage(host.kdf(CHAIN_PURPOSE), { draftId, path }, [], {
        by: host.caller.principal,
        text,
        time: now,
        ...(host.caller.thread === undefined ? {} : { agent: true as const }),
      });
      const body: StoredComment = {
        ...(input.anchor === undefined ? {} : { anchor: input.anchor }),
        resolved: false,
        agent: "",
        msgs: [first],
      };
      return { value: body, result: { body, messages: [first] } };
    }),
  );
  return commentAfterWrite(id, written);
});

export const commentReply = Effect.fn("comment.reply")(function* commentReply(input: {
  readonly ref: string;
  readonly id: string;
  readonly text: string;
}) {
  const host = yield* ArtifactHost;
  const access = yield* requireRole(input.ref, "comment");
  yield* refuseScope(host.caller.scope, "ro", "node");
  const id = yield* cleanId(input.id);
  const text = yield* cleanText(input.text);
  const draftId = access.artifact.id;
  const path = pathOf(id);
  const key = host.kdf(CHAIN_PURPOSE);
  const written = yield* mutateDoc(draftId, path, (prev, now) =>
    Effect.gen(function* step() {
      const thread = yield* verifiedThread(key, draftId, id, prev);
      yield* refuseLocked(access, thread.body);
      if (thread.messages.length >= MAX_MESSAGES) {
        return yield* invalid(`A comment thread holds at most ${MAX_MESSAGES} messages.`);
      }
      const next = appendMessage(key, { draftId, path }, thread.messages, {
        by: host.caller.principal,
        text,
        time: now,
        ...(host.caller.thread === undefined ? {} : { agent: true as const }),
      });
      const messages = [...thread.messages, next];
      const body: StoredComment = { ...thread.body, msgs: messages };
      return { value: body, result: { body, messages } };
    }),
  );
  return commentAfterWrite(id, written);
});

export const commentResolve = Effect.fn("comment.resolve")(function* commentResolve(input: {
  readonly ref: string;
  readonly id: string;
  readonly resolved?: boolean | undefined;
}) {
  const host = yield* ArtifactHost;
  const access = yield* requireRole(input.ref, "comment");
  yield* refuseScope(host.caller.scope, "ro", "node");
  const id = yield* cleanId(input.id);
  const draftId = access.artifact.id;
  const key = host.kdf(CHAIN_PURPOSE);
  const written = yield* mutateDoc(draftId, pathOf(id), (prev) =>
    Effect.gen(function* step() {
      const thread = yield* verifiedThread(key, draftId, id, prev);
      yield* refuseLocked(access, thread.body);
      const body: StoredComment = { ...thread.body, resolved: input.resolved ?? true };
      return { value: body, result: { body, messages: thread.messages } };
    }),
  );
  return commentAfterWrite(id, written);
});

export const commentSendAgent = Effect.fn("comment.sendAgent")(function* commentSendAgent(input: {
  readonly ref: string;
  readonly id: string;
  readonly state?: "requested" | "delivered" | "failed" | undefined;
}) {
  const host = yield* ArtifactHost;
  // Only an editor reaches the agent. A node key is the editor's machine: it may report back.
  const access = yield* requireRole(input.ref, "edit");
  yield* refuseScope(host.caller.scope, "ro", "turn");
  const id = yield* cleanId(input.id);
  const state = input.state ?? "requested";
  const reporting = host.caller.scope === "node";
  if (reporting && state === "requested") {
    return yield* new ArtifactForbidden({
      message: "A node key reports delivered or failed only.",
    });
  }
  if (!reporting && state !== "requested") {
    return yield* new ArtifactForbidden({
      message: "Only a node key reports delivered or failed.",
    });
  }
  const draftId = access.artifact.id;
  const key = host.kdf(CHAIN_PURPOSE);
  const written = yield* mutateDoc(draftId, pathOf(id), (prev) =>
    Effect.gen(function* step() {
      const thread = yield* verifiedThread(key, draftId, id, prev);
      if (reporting && thread.body.agent !== "requested") {
        return yield* new ArtifactConflict({
          message: "Only a requested comment takes a delivery report.",
          rev: prev?.rev ?? 0,
        });
      }
      const body: StoredComment = { ...thread.body, agent: state };
      return { value: body, result: { body, messages: thread.messages } };
    }),
  );
  return commentAfterWrite(id, written);
});

export const commentDelete = Effect.fn("comment.delete")(function* commentDelete(input: {
  readonly ref: string;
  readonly id: string;
}) {
  const host = yield* ArtifactHost;
  const access = yield* requireRole(input.ref, "edit");
  yield* refuseScope(host.caller.scope, "ro", "node", "turn");
  const id = yield* cleanId(input.id);
  const deleted = yield* removeDoc(access.artifact.id, pathOf(id), () => Effect.void);
  return { deleted };
});
