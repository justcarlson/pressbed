/**
 * The agent-chat capabilities. A chat is one `_chats/<sid>` document. It is the owner's alone: the
 * artifact's owner (an admin is not the owner) who also owns the chat, and the agent thread that
 * the chat is bound to, are the only callers. Every write passes `checkChat`, which holds the
 * chat's invariants: fixed host, owner and title, append-only messages, a thread bound once.
 */
import { randomUUID } from "node:crypto";
import { Effect, Option, Schema } from "effect";

import {
  ArtifactConflict,
  ArtifactForbidden,
  ArtifactHost,
  ArtifactNotFound,
  checkChat,
  invalid,
  MAX_CHAT_TEXT,
  MAX_CHAT_TITLE,
  mutateDoc,
  readDoc,
  readDocs,
  requireView,
} from "@pressbed/artifact-docs";
import type { Access, Judge, Problem, StoredDoc } from "@pressbed/artifact-docs";

import { CHAT_AGENT_STATES } from "./contracts.ts";

export const CHAT_PREFIX = "_chats/";
const SID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_HOST_CHARS = 200;

const Message = Schema.Struct({
  by: Schema.String,
  text: Schema.String,
  time: Schema.String,
  agent: Schema.optionalKey(Schema.Literal(true)),
});

const Stored = Schema.Struct({
  host: Schema.String,
  owner: Schema.String,
  agent: Schema.Literals(CHAT_AGENT_STATES),
  title: Schema.String,
  msgs: Schema.Array(Message),
  thread: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.String),
});

type Chat = typeof Stored.Type;

const decodeStored = Schema.decodeUnknownOption(Stored);

const pathOf = (sid: string): string => `${CHAT_PREFIX}${sid}`;

const viewOf = (sid: string, rev: number, chat: Chat) => ({
  sid,
  rev,
  host: chat.host,
  owner: chat.owner,
  title: chat.title,
  agent: chat.agent,
  thread: chat.thread ?? "",
  error: chat.error ?? "",
  msgs: chat.msgs,
});

const cleanSid = (sid: string) =>
  SID_RE.test(sid)
    ? Effect.succeed(sid)
    : Effect.fail(new ArtifactNotFound({ message: "Chat not found." }));

const denied = (message = "Chats belong to the artifact's owner.") =>
  new ArtifactForbidden({ message });

/** The artifact's owner. An admin and every other role stay out. */
const requireOwner = Effect.fn("chat.requireOwner")(function* requireOwner(ref: string) {
  const access = yield* requireView(ref);
  if (!access.owner) {
    return yield* denied();
  }
  return access;
});

const refuseScope = (scope: string | undefined, ...refused: ReadonlyArray<string>) =>
  scope !== undefined && refused.includes(scope)
    ? Effect.fail(denied("This key cannot do that to a chat."))
    : Effect.void;

const problemOf = (problem: Problem) =>
  problem.forbidden ? denied(problem.message) : invalid(problem.message);

const decodeChat = (doc: StoredDoc) => {
  const decoded = decodeStored(doc.value);
  return Option.isNone(decoded)
    ? Effect.fail(new ArtifactConflict({ message: "The chat is damaged.", rev: doc.rev }))
    : Effect.succeed(decoded.value);
};

/** Who may touch this chat: its owner on an owned artifact, or the agent thread it is bound to. */
const mayTouch = (
  access: Access,
  caller: {
    readonly principal: string;
    readonly thread?: string | undefined;
    readonly scope?: string | undefined;
  },
  chat: Chat,
): "owner" | "agent" | undefined => {
  if (caller.thread !== undefined || caller.scope === "turn") {
    return chat.thread !== undefined && chat.thread !== "" && chat.thread === caller.thread
      ? "agent"
      : undefined;
  }
  return access.owner && chat.owner === caller.principal ? "owner" : undefined;
};

const chatAndAccess = Effect.fn("chat.load")(function* chatAndAccess(ref: string, rawSid: string) {
  const host = yield* ArtifactHost;
  const access = yield* requireView(ref);
  const sid = yield* cleanSid(rawSid);
  const doc = yield* readDoc(access.artifact.id, pathOf(sid));
  if (doc === undefined) {
    return yield* access.owner || host.caller.thread !== undefined
      ? new ArtifactNotFound({ message: "Chat not found." })
      : denied();
  }
  const chat = yield* decodeChat(doc);
  const who = mayTouch(access, host.caller, chat);
  if (who === undefined) {
    return yield* denied();
  }
  return { access, sid, doc, chat, who };
});

export const chatList = Effect.fn("chat.list")(function* chatList(input: { readonly ref: string }) {
  const host = yield* ArtifactHost;
  const access = yield* requireOwner(input.ref);
  const docs = yield* readDocs(access.artifact.id, CHAT_PREFIX);
  const chats = docs.flatMap((doc) => {
    const decoded = decodeStored(doc.value);
    return Option.isSome(decoded) && mayTouch(access, host.caller, decoded.value) !== undefined
      ? [
          {
            sid: doc.path.slice(CHAT_PREFIX.length),
            rev: doc.rev,
            host: decoded.value.host,
            title: decoded.value.title,
            agent: decoded.value.agent,
            thread: decoded.value.thread ?? "",
            messages: decoded.value.msgs.length,
            time: doc.time,
          },
        ]
      : [];
  });
  return { chats };
});

export const chatGet = Effect.fn("chat.get")(function* chatGet(input: {
  readonly ref: string;
  readonly sid: string;
}) {
  const { sid, doc, chat } = yield* chatAndAccess(input.ref, input.sid);
  return { chat: viewOf(sid, doc.rev, chat) };
});

export const chatCreate = Effect.fn("chat.create")(function* chatCreate(input: {
  readonly ref: string;
  readonly host: string;
  readonly title: string;
  readonly text: string;
}) {
  const host = yield* ArtifactHost;
  const access = yield* requireOwner(input.ref);
  yield* refuseScope(host.caller.scope, "ro", "node", "turn");
  if (host.caller.thread !== undefined) {
    return yield* denied("An agent thread does not start a chat.");
  }
  const title = input.title.trim();
  if (title.length < 1 || title.length > MAX_CHAT_TITLE) {
    return yield* invalid(`A chat title has 1 to ${MAX_CHAT_TITLE} characters.`);
  }
  if (input.host.trim() === "" || input.host.length > MAX_HOST_CHARS) {
    return yield* invalid(`A chat host has 1 to ${MAX_HOST_CHARS} characters.`);
  }
  if (input.text === "" || input.text.length > MAX_CHAT_TEXT) {
    return yield* invalid(`A chat message has 1 to ${MAX_CHAT_TEXT} characters of text.`);
  }
  const sid = randomUUID().replaceAll("-", "");
  const written = yield* mutateDoc(access.artifact.id, pathOf(sid), (_prev, now) =>
    Effect.gen(function* step() {
      const judge: Judge = { principal: host.caller.principal, edit: access.edit, now };
      const verdict = checkChat(
        {
          host: input.host,
          owner: host.caller.principal,
          agent: "requested",
          title,
          msgs: [{ by: host.caller.principal, text: input.text }],
          error: "",
        },
        undefined,
        judge,
      );
      if (!verdict.ok) {
        return yield* problemOf(verdict.problem);
      }
      return { value: verdict.value, result: undefined };
    }),
  );
  const created = yield* readDoc(access.artifact.id, pathOf(sid));
  const chat = created === undefined ? undefined : yield* decodeChat(created);
  return chat === undefined
    ? yield* new ArtifactNotFound({ message: "Chat not found." })
    : { chat: viewOf(sid, written.rev, chat) };
});

interface ReplyInput {
  readonly ref: string;
  readonly sid: string;
  readonly text?: string | undefined;
  readonly thread?: string | undefined;
  readonly state?: "delivered" | "failed" | undefined;
  readonly error?: string | undefined;
}

export const chatReply = Effect.fn("chat.reply")(function* chatReply(input: ReplyInput) {
  const host = yield* ArtifactHost;
  const { access, sid, who } = yield* chatAndAccess(input.ref, input.sid);
  yield* refuseScope(host.caller.scope, "ro");
  if (host.caller.scope === "node" && input.text !== undefined) {
    return yield* denied("A node key binds a thread and reports a state. It sends no text.");
  }
  if (input.text === undefined && input.thread === undefined && input.state === undefined) {
    return yield* invalid("A chat reply needs text, a thread or a state.");
  }
  if (input.thread !== undefined && input.thread.trim() === "") {
    return yield* invalid("A chat's thread cannot be empty.");
  }
  if (who === "agent" && input.thread !== undefined) {
    return yield* denied("An agent thread cannot bind a chat to a thread.");
  }
  if (who === "owner" && input.text !== undefined && input.state !== undefined) {
    return yield* invalid("Send text or report a state, not both.");
  }
  if (input.text !== undefined && (input.text === "" || input.text.length > MAX_CHAT_TEXT)) {
    return yield* invalid(`A chat message has 1 to ${MAX_CHAT_TEXT} characters of text.`);
  }
  const written = yield* mutateDoc(access.artifact.id, pathOf(sid), (prevDoc, now) =>
    Effect.gen(function* step() {
      if (prevDoc === undefined) {
        return yield* new ArtifactNotFound({ message: "Chat not found." });
      }
      const prev = yield* decodeChat(prevDoc);
      if (mayTouch(access, host.caller, prev) !== who) {
        return yield* denied();
      }
      const reported = input.state ?? (who === "agent" ? "delivered" : undefined);
      const next: Record<string, unknown> = {
        ...prev,
        msgs: [
          ...prev.msgs,
          ...(input.text === undefined
            ? []
            : [
                who === "agent"
                  ? { by: "agent", text: input.text, agent: true }
                  : { by: host.caller.principal, text: input.text },
              ]),
        ],
        ...(input.thread === undefined ? {} : { thread: input.thread }),
        ...(who === "owner" && input.text !== undefined ? { agent: "requested", error: "" } : {}),
        ...(reported === undefined
          ? {}
          : { agent: reported, error: reported === "failed" ? (input.error ?? "") : "" }),
      };
      const judge: Judge = {
        principal: host.caller.principal,
        thread: host.caller.thread,
        edit: access.edit,
        now,
      };
      const verdict = checkChat(next, { ...prev }, judge);
      if (!verdict.ok) {
        return yield* problemOf(verdict.problem);
      }
      return { value: verdict.value, result: undefined };
    }),
  );
  const after = yield* readDoc(access.artifact.id, pathOf(sid));
  const chat = after === undefined ? undefined : yield* decodeChat(after);
  return chat === undefined
    ? yield* new ArtifactNotFound({ message: "Chat not found." })
    : { chat: viewOf(sid, written.rev, chat) };
});

export const chatRetry = Effect.fn("chat.retry")(function* chatRetry(input: {
  readonly ref: string;
  readonly sid: string;
}) {
  const host = yield* ArtifactHost;
  const { access, sid, who } = yield* chatAndAccess(input.ref, input.sid);
  yield* refuseScope(host.caller.scope, "ro", "turn", "node");
  if (who !== "owner") {
    return yield* denied("Only the chat's owner retries it.");
  }
  const written = yield* mutateDoc(access.artifact.id, pathOf(sid), (prevDoc, now) =>
    Effect.gen(function* step() {
      if (prevDoc === undefined) {
        return yield* new ArtifactNotFound({ message: "Chat not found." });
      }
      const prev = yield* decodeChat(prevDoc);
      if (prev.agent !== "failed") {
        return yield* new ArtifactConflict({
          message: "Only a failed chat is retried.",
          rev: prevDoc.rev,
        });
      }
      const judge: Judge = { principal: host.caller.principal, edit: access.edit, now };
      const verdict = checkChat({ ...prev, agent: "requested", error: "" }, { ...prev }, judge);
      if (!verdict.ok) {
        return yield* problemOf(verdict.problem);
      }
      return { value: verdict.value, result: undefined };
    }),
  );
  const after = yield* readDoc(access.artifact.id, pathOf(sid));
  const chat = after === undefined ? undefined : yield* decodeChat(after);
  return chat === undefined
    ? yield* new ArtifactNotFound({ message: "Chat not found." })
    : { chat: viewOf(sid, written.rev, chat) };
});
