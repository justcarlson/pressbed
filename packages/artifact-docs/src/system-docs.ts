/** Shape and history rules for the `_comments/*` and `_chats/*` system documents. Pure. */

export interface Judge {
  readonly principal: string;
  readonly thread?: string | undefined;
  /** The caller may edit the artifact. */
  readonly edit: boolean;
  readonly now: string;
}

export interface Problem {
  /** A role problem (403) rather than a shape problem (400). */
  readonly forbidden: boolean;
  readonly message: string;
}

export type Verdict =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly problem: Problem };

const shape = (message: string): Verdict => ({ ok: false, problem: { forbidden: false, message } });
const role = (message: string): Verdict => ({ ok: false, problem: { forbidden: true, message } });

const AGENT_STATES: ReadonlyArray<string> = ["", "requested", "delivered", "failed"];
const COMMENT_KEYS: ReadonlyArray<string> = ["anchor", "msgs", "resolved", "agent"];
const CHAT_KEYS: ReadonlyArray<string> = [
  "host",
  "owner",
  "agent",
  "title",
  "msgs",
  "thread",
  "error",
];
const MSG_KEYS: ReadonlyArray<string> = ["by", "text", "time", "agent"];
const MAX_CHAT_MESSAGES = 500;
const MAX_CHAT_TEXT = 100_000;
const MAX_CHAT_TITLE = 160;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const textOf = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

const extraKey = (value: Record<string, unknown>, allowed: ReadonlyArray<string>) =>
  Object.keys(value).find((key) => !allowed.includes(key));

const msgsOf = (value: unknown): ReadonlyArray<unknown> =>
  Array.isArray(value) ? (value as ReadonlyArray<unknown>) : [];

const sameMsg = (left: unknown, right: unknown): boolean =>
  isRecord(left) &&
  isRecord(right) &&
  MSG_KEYS.every((key) => left[key] === right[key]) &&
  Object.keys(left).length === Object.keys(right).length;

/** The old messages stay as they were; the new ones come after them. */
const grows = (next: ReadonlyArray<unknown>, prev: ReadonlyArray<unknown>): boolean =>
  next.length >= prev.length && prev.every((old, index) => sameMsg(old, next[index]));

const agentState = (value: Record<string, unknown>): string => textOf(value["agent"]) ?? "";

/** A comment thread. Only the author of a new message may add it; old messages never change. */
export const checkComment = (
  next: unknown,
  prev: Record<string, unknown> | undefined,
  judge: Judge,
): Verdict => {
  if (!isRecord(next)) {
    return shape("A comment is a JSON object.");
  }
  const extra = extraKey(next, COMMENT_KEYS);
  if (extra !== undefined) {
    return shape(`A comment has no "${extra}" field.`);
  }
  const msgs = msgsOf(next["msgs"]);
  if (!Array.isArray(next["msgs"]) || msgs.length === 0) {
    return shape("A comment needs a non-empty msgs list.");
  }
  if (next["resolved"] !== undefined && typeof next["resolved"] !== "boolean") {
    return shape("A comment's resolved flag is true or false.");
  }
  const agent = agentState(next);
  if (!AGENT_STATES.includes(agent)) {
    return shape("A comment's agent state is one of requested, delivered or failed.");
  }
  if (!judge.edit && agent !== (prev === undefined ? "" : agentState(prev))) {
    return role("Only an editor changes a comment's agent state.");
  }
  const old = msgsOf(prev?.["msgs"]);
  if (!grows(msgs, old)) {
    return shape("Comment messages are append-only.");
  }
  const added: Array<Record<string, unknown>> = [];
  for (const msg of msgs.slice(old.length)) {
    if (!isRecord(msg) || extraKey(msg, MSG_KEYS) !== undefined) {
      return shape("A comment message has by, text, time and agent only.");
    }
    const text = textOf(msg["text"]);
    if (text === undefined || text.trim() === "") {
      return shape("A comment message needs text.");
    }
    if (msg["by"] !== judge.principal) {
      return role("A comment message is signed by its writer.");
    }
    if (msg["agent"] !== undefined && msg["agent"] !== true) {
      return shape("A comment message's agent flag is true or absent.");
    }
    added.push({
      by: judge.principal,
      text,
      time: judge.now,
      ...(msg["agent"] === true ? { agent: true } : {}),
    });
  }
  return { ok: true, value: { ...next, msgs: [...msgs.slice(0, old.length), ...added] } };
};

/** An agent chat. Its owner writes it; the agent's own thread may add replies. */
export const checkChat = (
  next: unknown,
  prev: Record<string, unknown> | undefined,
  judge: Judge,
): Verdict => {
  if (!isRecord(next)) {
    return shape("A chat is a JSON object.");
  }
  const extra = extraKey(next, CHAT_KEYS);
  if (extra !== undefined) {
    return shape(`A chat has no "${extra}" field.`);
  }
  const host = textOf(next["host"]);
  const owner = textOf(next["owner"]);
  const title = textOf(next["title"]);
  if (host === undefined || host === "" || owner === undefined || title === undefined) {
    return shape("A chat needs host, owner, agent, title and msgs.");
  }
  if (!AGENT_STATES.includes(agentState(next)) || next["agent"] === undefined) {
    return shape("A chat's agent state is one of requested, delivered or failed.");
  }
  if (owner !== judge.principal) {
    return role("A chat belongs to the account that writes it.");
  }
  if (title.length < 1 || title.length > MAX_CHAT_TITLE) {
    return shape(`A chat title has 1 to ${MAX_CHAT_TITLE} characters.`);
  }
  const thread = textOf(next["thread"]);
  if (next["thread"] !== undefined && thread === undefined) {
    return shape("A chat's thread is text.");
  }
  if (next["error"] !== undefined && textOf(next["error"]) === undefined) {
    return shape("A chat's error is text.");
  }
  const msgs = msgsOf(next["msgs"]);
  if (!Array.isArray(next["msgs"]) || msgs.length < 1 || msgs.length > MAX_CHAT_MESSAGES) {
    return shape(`A chat has 1 to ${MAX_CHAT_MESSAGES} messages.`);
  }
  if (prev === undefined) {
    if (thread !== undefined || agentState(next) !== "requested") {
      return shape("A new chat has no thread and the agent state requested.");
    }
  } else if (prev["host"] !== host || prev["owner"] !== owner || prev["title"] !== title) {
    return shape("A chat's host, owner and title do not change.");
  }
  const boundThread = textOf(prev?.["thread"]);
  if (boundThread !== undefined && thread !== boundThread) {
    return role("A chat's thread is bound once and does not change.");
  }
  if (boundThread === undefined && thread !== undefined && judge.thread !== undefined) {
    return role("An agent thread cannot bind a chat to a thread.");
  }
  const old = msgsOf(prev?.["msgs"]);
  if (!grows(msgs, old)) {
    return shape("Chat messages are append-only.");
  }
  const added: Array<Record<string, unknown>> = [];
  for (const msg of msgs.slice(old.length)) {
    if (!isRecord(msg) || extraKey(msg, MSG_KEYS) !== undefined) {
      return shape("A chat message has by, text, time and agent only.");
    }
    const text = textOf(msg["text"]);
    if (text === undefined || text === "" || text.length > MAX_CHAT_TEXT) {
      return shape(`A chat message has 1 to ${MAX_CHAT_TEXT} characters of text.`);
    }
    if (msg["agent"] === true) {
      // The thread that counts is the one stored before this write, never the one it sends.
      if (judge.thread === undefined || judge.thread !== boundThread) {
        return role("Only the chat's own agent thread writes agent messages.");
      }
      added.push({ by: textOf(msg["by"]) ?? "agent", text, time: judge.now, agent: true });
    } else if (msg["by"] === judge.principal) {
      added.push({ by: judge.principal, text, time: judge.now });
    } else {
      return role("A chat message is signed by its writer.");
    }
  }
  return { ok: true, value: { ...next, msgs: [...msgs.slice(0, old.length), ...added] } };
};

/** Who may delete a system document: an editor deletes a comment; nobody deletes a chat. */
export const deleteProblem = (kind: "comment" | "chat", judge: Judge): Problem | undefined => {
  if (kind === "chat") {
    return { forbidden: true, message: "A chat is never deleted." };
  }
  return judge.edit ? undefined : { forbidden: true, message: "Only an editor deletes a comment." };
};
