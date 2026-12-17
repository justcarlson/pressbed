/**
 * The two ways a node talks to T3 Code share one shape. Both launch an idle thread in
 * `approval-required` mode, check that mode again before every send, and never carry the node key.
 */
import { Data, type Effect } from "effect";

import { isRecord, str } from "./guards.ts";

export const RUNTIME_MODE = "approval-required" as const;

export class T3Error extends Data.TaggedError("T3Error")<{
  readonly kind:
    | "config"
    | "unsupported"
    | "unauthorized"
    | "session"
    | "http"
    | "tool"
    | "timeout"
    | "runtime_mode_rejected";
  readonly message: string;
}> {}

export interface T3Thread {
  readonly threadId: string;
  readonly runtimeMode: string;
  /** What T3 says the thread is doing, for example `running` or `idle`. */
  readonly status: string;
  /** Approvals or questions the thread waits on. A thread with any is still at work. */
  readonly pendingRequestCount: number;
}

export interface T3Adapter {
  /** Make an empty thread, so a token can be minted for its id before any prompt. */
  readonly launchIdle: (input: {
    readonly title: string;
    readonly clientRequestId: string;
  }) => Effect.Effect<{ readonly threadId: string; readonly runtimeMode: string }, T3Error>;
  readonly readThread: (threadId: string) => Effect.Effect<T3Thread, T3Error>;
  /** Refuses unless the thread reads back as `approval-required`. */
  readonly send: (input: {
    readonly threadId: string;
    readonly prompt: string;
    readonly clientRequestId: string;
  }) => Effect.Effect<void, T3Error>;
}

/** A thread in one of these states is still at work. */
const ACTIVE_STATUS = new Set([
  "running",
  "starting",
  "preparing",
  "queued",
  "working",
  "in_progress",
]);

export const isActiveStatus = (status: string): boolean => ACTIVE_STATUS.has(status.toLowerCase());

/** True while the thread runs, or waits on a person to answer an approval or a question. */
export const isThreadActive = (thread: Pick<T3Thread, "status" | "pendingRequestCount">): boolean =>
  isActiveStatus(thread.status) || thread.pendingRequestCount > 0;

/** A non-negative whole count from a wire value; anything else is 0. */
export const countOf = (value: unknown): number =>
  typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;

/** Read a thread from a wire record, unwrapping a `thread` field when present. */
export const threadFromRecord = (data: unknown, fallbackId: string): T3Thread => {
  const source = isRecord(data) ? data : {};
  const nested = isRecord(source["thread"]) ? source["thread"] : source;
  return {
    threadId: str(nested["threadId"]) ?? str(nested["id"]) ?? fallbackId,
    runtimeMode: str(nested["runtimeMode"]) ?? "",
    status: str(nested["status"]) ?? "",
    pendingRequestCount: countOf(nested["pendingRequestCount"]),
  };
};
