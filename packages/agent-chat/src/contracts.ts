/**
 * The agent-chat capability contracts. A chat belongs to the artifact's owner alone: no admin,
 * editor, interactor, commenter or viewer reads or writes one. Nothing here touches a host.
 */
import { Schema } from "effect";
import { defineContract } from "@pressbed/capability";
import { ArtifactFailure, invoke, ref } from "@pressbed/artifact-docs/contracts";

export const CHAT_AGENT_STATES = ["", "requested", "delivered", "failed"] as const;

const sid = Schema.String.annotate({ description: "Chat id" });

const Message = Schema.Struct({
  by: Schema.String,
  text: Schema.String,
  time: Schema.String,
  agent: Schema.optionalKey(Schema.Boolean),
});

const ChatView = Schema.Struct({
  sid: Schema.String,
  rev: Schema.Int,
  host: Schema.String,
  owner: Schema.String,
  title: Schema.String,
  agent: Schema.Literals(CHAT_AGENT_STATES),
  /** The agent thread bound to this chat; empty until one is. */
  thread: Schema.String,
  error: Schema.String,
  msgs: Schema.Array(Message),
});

const ChatSummary = Schema.Struct({
  sid: Schema.String,
  rev: Schema.Int,
  host: Schema.String,
  title: Schema.String,
  agent: Schema.Literals(CHAT_AGENT_STATES),
  thread: Schema.String,
  messages: Schema.Int,
  time: Schema.String,
});

export const chatList = defineContract("chat_list", {
  description: "List your agent chats on an artifact. Only the artifact's owner has any.",
  annotations: { readOnly: true, idempotent: true, title: "List chats" },
  authorization: invoke("chat.list"),
  failure: ArtifactFailure,
  http: { method: "GET", path: "/a/:ref/chat" },
  input: Schema.Struct({ ref }),
  output: Schema.Struct({ chats: Schema.Array(ChatSummary) }),
});

export const chatGet = defineContract("chat_get", {
  description: "Read one agent chat with all its messages.",
  annotations: { readOnly: true, idempotent: true, title: "Get chat" },
  authorization: invoke("chat.get"),
  failure: ArtifactFailure,
  http: { method: "GET", path: "/a/:ref/chat/:sid" },
  input: Schema.Struct({ ref, sid }),
  output: Schema.Struct({ chat: ChatView }),
});

export const chatCreate = defineContract("chat_create", {
  description:
    "Start an agent chat with a first message. The chat is requested at once; `host` names the machine whose agent answers.",
  annotations: { title: "Create chat" },
  authorization: invoke("chat.create"),
  failure: ArtifactFailure,
  http: { method: "POST", path: "/a/:ref/chat" },
  input: Schema.Struct({
    ref,
    host: Schema.String,
    title: Schema.String,
    text: Schema.String,
  }),
  output: Schema.Struct({ chat: ChatView }),
});

export const chatReply = defineContract("chat_reply", {
  description:
    "Add to a chat. The owner sends `text` (the chat is requested again). The machine that runs the agent may bind `thread` once and report `state` (`delivered` or `failed` with `error`). " +
    "The bound agent thread sends `text` as an agent message.",
  annotations: { title: "Reply to chat" },
  authorization: invoke("chat.reply"),
  failure: ArtifactFailure,
  http: { method: "POST", path: "/a/:ref/chat/:sid/reply" },
  input: Schema.Struct({
    ref,
    sid,
    text: Schema.optionalKey(Schema.String),
    thread: Schema.optionalKey(Schema.String),
    state: Schema.optionalKey(Schema.Literals(["delivered", "failed"])),
    error: Schema.optionalKey(Schema.String),
  }),
  output: Schema.Struct({ chat: ChatView }),
});

export const chatRetry = defineContract("chat_retry", {
  description:
    "Ask the agent again after a failure: a failed chat becomes requested and its error clears.",
  annotations: { title: "Retry chat" },
  authorization: invoke("chat.retry"),
  failure: ArtifactFailure,
  http: { method: "POST", path: "/a/:ref/chat/:sid/retry" },
  input: Schema.Struct({ ref, sid }),
  output: Schema.Struct({ chat: ChatView }),
});
