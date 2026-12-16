/**
 * The comment hash chain. Each message carries the hash of the message before it and an HMAC the
 * server computes with a key no client holds, so a stored thread cannot be edited, reordered,
 * re-attributed or have an `agent` flag added without `verifyCommentChain` noticing. Pure.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/** The `prevHash` of the first message of a thread. */
export const GENESIS = "genesis";

/** The fields a message signs. `agent` is present only when it is `true`. */
export interface MessageBody {
  readonly by: string;
  readonly text: string;
  readonly time: string;
  readonly agent?: true | undefined;
}

/** A stored message: its body, the hash of the one before and the HMAC over both. */
export interface ChainMessage extends MessageBody {
  readonly prevHash: string;
  readonly hmac: string;
}

/** Where a thread lives. The HMAC binds a message to it, so a thread cannot move to another. */
export interface ChainScope {
  readonly draftId: string;
  readonly path: string;
}

export type ChainVerdict =
  | { readonly ok: true; readonly messages: ReadonlyArray<ChainMessage> }
  | { readonly ok: false; readonly index: number; readonly reason: string };

const HEX_64 = /^[0-9a-f]{64}$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A message body as JSON text with a fixed key order, so a hash never depends on storage. */
const canonicalBody = (body: MessageBody): string =>
  JSON.stringify({
    by: body.by,
    text: body.text,
    time: body.time,
    ...(body.agent === true ? { agent: true } : {}),
  });

const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The hash the next message commits to: SHA-256 of this whole entry, `hmac` included. */
export const entryHash = (message: ChainMessage): string =>
  sha256Hex(`${canonicalBody(message)}\0${message.prevHash}\0${message.hmac}`);

const macOf = (
  key: string,
  scope: ChainScope,
  index: number,
  prevHash: string,
  body: MessageBody,
) =>
  createHmac("sha256", key)
    .update(`${scope.draftId}\0${scope.path}\0${index}\0${prevHash}\0${canonicalBody(body)}`)
    .digest("hex");

const sameHex = (left: string, right: string): boolean =>
  left.length === right.length &&
  HEX_64.test(left) &&
  timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));

/** The message that follows `chain`, with the server's `by`, `time` and `agent` already in `body`. */
export const appendMessage = (
  key: string,
  scope: ChainScope,
  chain: ReadonlyArray<ChainMessage>,
  body: MessageBody,
): ChainMessage => {
  const last = chain.at(-1);
  const prevHash = last === undefined ? GENESIS : entryHash(last);
  const clean: MessageBody = {
    by: body.by,
    text: body.text,
    time: body.time,
    ...(body.agent === true ? { agent: true } : {}),
  };
  return { ...clean, prevHash, hmac: macOf(key, scope, chain.length, prevHash, clean) };
};

const MESSAGE_KEYS = ["by", "text", "time", "agent", "prevHash", "hmac"] as const;

const asMessage = (value: unknown): ChainMessage | undefined => {
  if (
    !isRecord(value) ||
    Object.keys(value).some((k) => !(MESSAGE_KEYS as ReadonlyArray<string>).includes(k))
  ) {
    return undefined;
  }
  const { by, text, time, agent, prevHash, hmac } = value;
  if (
    typeof by !== "string" ||
    typeof text !== "string" ||
    typeof time !== "string" ||
    typeof prevHash !== "string" ||
    typeof hmac !== "string" ||
    (agent !== undefined && agent !== true)
  ) {
    return undefined;
  }
  return { by, text, time, prevHash, hmac, ...(agent === true ? { agent: true as const } : {}) };
};

/**
 * Check a whole stored thread. It fails on the first message that was edited (`by`, `text`, `time`
 * or `agent`), moved, removed from the middle, or given a forged hash or HMAC.
 */
export const verifyCommentChain = (
  key: string,
  scope: ChainScope,
  stored: unknown,
): ChainVerdict => {
  if (!Array.isArray(stored)) {
    return { ok: false, index: 0, reason: "The message list is not a list." };
  }
  const messages: Array<ChainMessage> = [];
  for (const [index, raw] of (stored as ReadonlyArray<unknown>).entries()) {
    const message = asMessage(raw);
    if (message === undefined) {
      return { ok: false, index, reason: "A message has the wrong shape." };
    }
    const previous = messages.at(-1);
    const expected = previous === undefined ? GENESIS : entryHash(previous);
    if (message.prevHash !== expected) {
      return { ok: false, index, reason: "A message does not follow the one before it." };
    }
    if (!sameHex(message.hmac, macOf(key, scope, index, message.prevHash, message))) {
      return { ok: false, index, reason: "A message fails its signature." };
    }
    messages.push(message);
  }
  return { ok: true, messages };
};
