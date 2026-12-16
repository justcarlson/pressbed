/* oxlint-disable executor/no-json-parse,executor/no-promise-catch,executor/no-try-catch-or-throw -- stream boundary: SSE and long-poll bodies are untrusted text; a failed read turns into a reconnect */
/**
 * The node's ears: the Pressbed event stream (server-sent events, with a long-poll fallback) and
 * the reading of its `doc` events. A comment or a chat arrives as a `doc` event on
 * `_comments/<id>` or `_chats/<sid>` with the whole body. A request is a body whose `agent` is
 * `requested`.
 */
import { TURN_THREAD_RE } from "@pressbed/core/schemas";

import type { DeliveryKind } from "./delivery.ts";

export interface PromptLine {
  readonly by: string;
  readonly text: string;
  readonly time?: string;
}

export interface Trigger {
  readonly kind: DeliveryKind;
  /** The draft id from the event. */
  readonly ref: string;
  readonly itemId: string;
  /** The revision of the document that asked. */
  readonly rev: number;
  /** Who asked: the last author of a comment thread, the owner of a chat. */
  readonly principal: string;
  readonly anchor?: string;
  /** The T3 thread a chat is already bound to: a follow-up reuses it. */
  readonly existingThread?: string;
  readonly messages: ReadonlyArray<PromptLine>;
}

export type Signal =
  | { readonly tag: "trigger"; readonly trigger: Trigger }
  /** A document or a whole draft is gone. `itemId` is empty for the draft. */
  | {
      readonly tag: "cancel";
      readonly ref: string;
      readonly kind?: DeliveryKind;
      readonly itemId: string;
    }
  | { readonly tag: "resync" };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/u;

const linesOf = (value: unknown): ReadonlyArray<PromptLine> =>
  Array.isArray(value)
    ? value.flatMap((item) =>
        isRecord(item) && typeof item["by"] === "string" && typeof item["text"] === "string"
          ? [
              {
                by: item["by"],
                text: item["text"],
                ...(typeof item["time"] === "string" ? { time: item["time"] } : {}),
              },
            ]
          : [],
      )
    : [];

const anchorText = (anchor: unknown): string | undefined => {
  if (anchor === undefined || anchor === null) return undefined;
  try {
    return typeof anchor === "string" ? anchor : JSON.stringify(anchor);
  } catch {
    return undefined;
  }
};

/** Turn a comment or chat body into a trigger, or nothing when it asks for no agent. */
export const triggerOfBody = (
  ref: string,
  path: string,
  rev: number,
  body: unknown,
  host: string,
): Trigger | undefined => {
  if (!isRecord(body) || body["agent"] !== "requested") return undefined;
  const messages = linesOf(body["msgs"]);
  if (path.startsWith("_comments/")) {
    const itemId = path.slice("_comments/".length);
    if (!ID_RE.test(itemId)) return undefined;
    const anchor = anchorText(body["anchor"]);
    return {
      kind: "comment",
      ref,
      itemId,
      rev,
      principal: messages.at(-1)?.by ?? "unknown",
      ...(anchor === undefined ? {} : { anchor }),
      messages,
    };
  }
  if (path.startsWith("_chats/")) {
    const itemId = path.slice("_chats/".length);
    // A chat names the machine whose agent answers. Another machine's chat is not ours.
    if (!ID_RE.test(itemId) || body["host"] !== host) return undefined;
    const bound = body["thread"];
    return {
      kind: "chat",
      ref,
      itemId,
      rev,
      principal: typeof body["owner"] === "string" ? body["owner"] : "unknown",
      ...(typeof bound === "string" && TURN_THREAD_RE.test(bound) ? { existingThread: bound } : {}),
      messages,
    };
  }
  return undefined;
};

/** Read one wire event: `{seq,time,a,type,by,data}`. */
export const signalsOf = (event: unknown, host: string): ReadonlyArray<Signal> => {
  if (!isRecord(event) || typeof event["a"] !== "string") return [];
  const ref = event["a"];
  const type = event["type"];
  if (type === "resync") return [{ tag: "resync" }];
  if (type === "delete") return [{ tag: "cancel", ref, itemId: "" }];
  if (type !== "doc" || !isRecord(event["data"])) return [];
  const data = event["data"];
  const path = typeof data["path"] === "string" ? data["path"] : "";
  const rev = typeof data["v"] === "number" ? data["v"] : 0;
  const kind: DeliveryKind | undefined = path.startsWith("_comments/")
    ? "comment"
    : path.startsWith("_chats/")
      ? "chat"
      : undefined;
  if (kind === undefined) return [];
  if (data["deleted"] === true) {
    const itemId = path.slice(path.indexOf("/") + 1);
    return [{ tag: "cancel", ref, kind, itemId }];
  }
  const trigger = triggerOfBody(ref, path, rev, data["data"], host);
  return trigger === undefined ? [] : [{ tag: "trigger", trigger }];
};

export interface Frame {
  readonly id: string | undefined;
  readonly event: string;
  readonly data: string;
}

/** Split the received text into whole frames. The rest is kept for the next chunk. */
export const parseFrames = (
  buffer: string,
): { readonly frames: ReadonlyArray<Frame>; readonly rest: string } => {
  const normal = buffer.replace(/\r\n/gu, "\n");
  const parts = normal.split("\n\n");
  const rest = parts.pop() ?? "";
  const frames: Frame[] = [];
  for (const part of parts) {
    let id: string | undefined;
    let event = "message";
    const data: string[] = [];
    for (const line of part.split("\n")) {
      if (line.startsWith(":")) continue;
      const cut = line.indexOf(":");
      const field = cut === -1 ? line : line.slice(0, cut);
      const value = cut === -1 ? "" : line.slice(cut + 1).replace(/^ /u, "");
      if (field === "id") id = value;
      else if (field === "event") event = value;
      else if (field === "data") data.push(value);
    }
    if (id !== undefined || data.length > 0 || event !== "message") {
      frames.push({ id, event, data: data.join("\n") });
    }
  }
  return { frames, rest };
};

export interface FollowOptions {
  readonly open: (
    pathAndQuery: string,
    headers?: Record<string, string>,
    signal?: AbortSignal,
  ) => Promise<Response>;
  readonly host: string;
  readonly cursor: number | undefined;
  readonly onSignal: (signal: Signal) => void;
  readonly onCursor: (seq: number) => void;
  /** A refused key ends the loop. */
  readonly onFatal: (message: string) => void;
  readonly signal: AbortSignal;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Failures in a row before the loop uses the poll. */
  readonly sseFailures?: number;
}

const pause = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });

const handleEvent = (options: FollowOptions, event: unknown): number | undefined => {
  for (const found of signalsOf(event, options.host)) options.onSignal(found);
  return isRecord(event) && typeof event["seq"] === "number" && event["type"] !== "resync"
    ? event["seq"]
    : undefined;
};

/** Read one SSE connection to its end. Returns true when it ran as a stream. */
const readStream = async (
  options: FollowOptions,
  cursor: { value: number | undefined },
): Promise<"stream" | "fatal" | "refused"> => {
  const headers: Record<string, string> = { accept: "text/event-stream" };
  if (cursor.value !== undefined) headers["last-event-id"] = String(cursor.value);
  const response = await options.open("/api/events", headers, options.signal);
  if (response.status === 401 || response.status === 403) {
    options.onFatal(`Pressbed refused the node key (${response.status}).`);
    return "fatal";
  }
  const type = response.headers.get("content-type") ?? "";
  if (!response.ok || response.body === null || !type.includes("text/event-stream")) {
    return "refused";
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let rest = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    const parsed = parseFrames(rest + decoder.decode(chunk.value, { stream: true }));
    rest = parsed.rest;
    for (const frame of parsed.frames) {
      if (frame.event === "revoked") return "refused";
      if (frame.event === "resync") options.onSignal({ tag: "resync" });
      let seq: number | undefined;
      if (frame.data !== "" && frame.event !== "resync") {
        try {
          seq = handleEvent(options, JSON.parse(frame.data));
        } catch {
          // A frame that is not JSON is not an event.
        }
      }
      const idSeq = frame.id !== undefined && /^[0-9]+$/u.test(frame.id) ? Number(frame.id) : seq;
      if (idSeq !== undefined) {
        cursor.value = idSeq;
        options.onCursor(idSeq);
      }
    }
  }
  return "stream";
};

const pollOnce = async (
  options: FollowOptions,
  cursor: { value: number | undefined },
): Promise<"ok" | "fatal" | "retry"> => {
  const query = cursor.value === undefined ? "" : `since=${cursor.value}&`;
  const response = await options.open(`/api/events/poll?${query}timeout=25`, {}, options.signal);
  if (response.status === 401 || response.status === 403) {
    options.onFatal(`Pressbed refused the node key (${response.status}).`);
    return "fatal";
  }
  // A 503 keeps the old cursor: the same request is tried again.
  if (!response.ok) return "retry";
  const body: unknown = await response.json().catch(() => undefined);
  if (!isRecord(body)) return "retry";
  if (Array.isArray(body["events"])) {
    for (const event of body["events"]) handleEvent(options, event);
  }
  if (typeof body["nextSeq"] === "number") {
    cursor.value = body["nextSeq"];
    options.onCursor(body["nextSeq"]);
  }
  return "ok";
};

/**
 * Follow the stream until the signal aborts or the key is refused. It reconnects with the last
 * cursor. After a few failed streams it uses the long poll for a while, then tries the stream again.
 */
export const followEvents = async (options: FollowOptions): Promise<void> => {
  const cursor = { value: options.cursor };
  const wait = options.sleep ?? ((ms: number) => pause(ms, options.signal));
  const limit = options.sseFailures ?? 3;
  let failures = 0;
  let delay = 1000;
  while (!options.signal.aborted) {
    try {
      if (failures < limit) {
        const result = await readStream(options, cursor);
        if (result === "fatal") return;
        // A stream that ran, then ended, starts over at once; a refused one counts.
        failures = result === "stream" ? 0 : failures + 1;
        if (result === "stream") delay = 1000;
      } else {
        for (let round = 0; round < 20 && !options.signal.aborted; round += 1) {
          const result = await pollOnce(options, cursor);
          if (result === "fatal") return;
          if (result === "retry") await wait(delay);
        }
        failures = 0;
        continue;
      }
    } catch {
      if (options.signal.aborted) return;
      failures += 1;
    }
    if (failures > 0) {
      await wait(delay);
      delay = Math.min(delay * 2, 30_000);
    }
  }
};
