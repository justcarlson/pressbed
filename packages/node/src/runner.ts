/* oxlint-disable executor/no-instanceof-error,executor/no-json-parse,executor/no-promise-catch,executor/no-try-catch-or-throw,executor/no-unknown-error-message -- process boundary: the main loop owns timers, signals and in-flight deliveries; no failure may escape it */
/**
 * The node's main loop: follow the event stream, turn each request into one delivery, keep the
 * heartbeat, and drain on a stop. Each request runs one `AgentDeliveryMachine`.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createEffectActor, send, waitFor } from "@xstate/effect";
import { Effect } from "effect";

import {
  deliveryMachine,
  DeliveryPorts,
  initialContext,
  mayTrigger,
  type DeliveryInput,
  type RecoveryRow,
} from "./delivery.ts";
import { ledgerKey, openLedger, type Ledger, type LedgerRow } from "./ledger.ts";
import { makePorts } from "./ports.ts";
import type { PressbedClient } from "./pressbed-client.ts";
import { followEvents, triggerOfBody, type Signal, type Trigger } from "./realtime-client.ts";
import { roleRank } from "./roles.ts";
import type { T3Adapter } from "./t3-adapter.ts";
import { deleteTokenFile, ensurePrivateDir, inspectTokenFile } from "./turn-files.ts";

export interface RunnerOptions {
  readonly client: PressbedClient;
  readonly adapter: T3Adapter;
  readonly stateDir: string;
  /** The machine name chats name as their host. */
  readonly host: string;
  /** The minimum role rank that may start a comment turn. */
  readonly minRole: number;
  readonly signal: AbortSignal;
  readonly log: (line: string) => void;
  readonly heartbeatMs?: number;
  /** New turns the node starts in one minute at most. */
  readonly maxPerMinute?: number;
  /** How long a stop waits for turns in hand before it leaves them to the next start. */
  readonly drainMs?: number;
  readonly now?: () => number;
  readonly pollMs?: number;
  readonly minRunMs?: number;
  readonly quietPolls?: number;
  /** The wait before the scan that finds requests the rate limit held back. */
  readonly rescanMs?: number;
}

export interface RunnerExit {
  readonly reason: "stopped" | "refused";
  readonly message: string;
}

type DeliveryActor = Effect.Success<ReturnType<typeof createEffectActor<typeof deliveryMachine>>>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const cursorFile = (stateDir: string): string => join(stateDir, "node", "cursor.json");

const readCursor = (stateDir: string): number | undefined => {
  try {
    const parsed: unknown = JSON.parse(readFileSync(cursorFile(stateDir), "utf8"));
    return isRecord(parsed) && typeof parsed["seq"] === "number" && parsed["seq"] >= 0
      ? Math.floor(parsed["seq"])
      : undefined;
  } catch {
    return undefined;
  }
};

const writeCursor = (stateDir: string, seq: number): void => {
  try {
    ensurePrivateDir(join(stateDir, "node"));
    const file = cursorFile(stateDir);
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify({ seq }), { mode: 0o600 });
    renameSync(temp, file);
  } catch {
    // A lost cursor only means a catch-up scan on the next start.
  }
};

const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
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

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export const runNode = async (options: RunnerOptions): Promise<RunnerExit> => {
  const { client, adapter, stateDir, host, signal, log } = options;
  const now = options.now ?? Date.now;
  ensurePrivateDir(stateDir);
  mkdirSync(join(stateDir, "node"), { recursive: true, mode: 0o700 });
  const ledger: Ledger = openLedger(stateDir);
  const { ports, register, forget } = makePorts({
    client,
    adapter,
    stateDir,
    ledger,
    now,
    ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
    ...(options.minRunMs === undefined ? {} : { minRunMs: options.minRunMs }),
    ...(options.quietPolls === undefined ? {} : { quietPolls: options.quietPolls }),
  });

  const hard = new AbortController();
  const inFlight = new Map<string, Promise<void>>();
  const starts: Array<number> = [];
  const perMinute = options.maxPerMinute ?? 6;
  let refused: string | undefined;

  /** Run one machine to its end. The token file is gone when this settles. */
  const execute = (
    input: DeliveryInput,
    start: (actor: DeliveryActor) => Effect.Effect<void>,
  ): Promise<void> =>
    Effect.runPromise(
      Effect.gen(function* running() {
        const actor = yield* createEffectActor(deliveryMachine, { input });
        yield* start(actor);
        const end = yield* waitFor(
          actor,
          (state) => state.matches("cleaned") || state.matches("abandoned"),
        );
        if (end.matches("abandoned")) {
          log(`token of ${input.itemId} not removed: it stays on record for the next start`);
        }
      }).pipe(
        Effect.provideService(DeliveryPorts, ports),
        Effect.scoped,
        Effect.catch(() => Effect.void),
      ),
      { signal: hard.signal },
    ).catch((error: unknown) => {
      if (!hard.signal.aborted) log(`delivery failed: ${message(error)}`);
    });

  /** The newest request that arrived for a key while its turn was in hand. */
  const pending = new Map<string, Trigger>();

  /** Free a key, then run the request that waited for it. */
  const freeKey = (key: string): void => {
    inFlight.delete(key);
    const next = pending.get(key);
    pending.delete(key);
    if (next !== undefined && !signal.aborted) void handleTrigger(next, true);
  };

  const track = (key: string, run: Promise<void>): void => {
    const done = run.finally(() => {
      freeKey(key);
    });
    inFlight.set(key, done);
  };

  const withinRate = (): boolean => {
    const cutoff = now() - 60_000;
    while (starts.length > 0 && (starts[0] ?? 0) <= cutoff) starts.shift();
    if (starts.length >= perMinute) return false;
    starts.push(now());
    return true;
  };

  let rescan: ReturnType<typeof setTimeout> | undefined;
  /** A request the rate limit held back is found again by one scan, when a start slot frees. */
  const rescanLater = (): void => {
    if (rescan !== undefined || signal.aborted) return;
    const wait =
      options.rescanMs ??
      Math.min(60_000, Math.max(1000, (starts[0] ?? now()) + 60_000 - now() + 250));
    rescan = setTimeout(() => {
      rescan = undefined;
      if (!signal.aborted) void catchUp();
    }, wait);
    rescan.unref();
    signal.addEventListener(
      "abort",
      () => {
        if (rescan !== undefined) clearTimeout(rescan);
        rescan = undefined;
      },
      { once: true },
    );
  };

  /**
   * The request as it stands now. An event that waited for a turn may be stale: the node's own
   * reports and the agent's replies are events too, and carry the request flag they were made with.
   */
  const refresh = async (waited: Trigger): Promise<Trigger | undefined> => {
    const path =
      waited.kind === "comment"
        ? `/api/a/${waited.ref}/comments`
        : `/api/a/${waited.ref}/chat/${waited.itemId}`;
    const found = await Effect.runPromise(client.getJson(path)).catch(() => undefined);
    let body: unknown;
    if (waited.kind === "comment") {
      const list = isRecord(found) && Array.isArray(found["comments"]) ? found["comments"] : [];
      body = list.find((item) => isRecord(item) && item["id"] === waited.itemId);
    } else {
      body = isRecord(found) ? found["chat"] : undefined;
    }
    if (!isRecord(body)) return undefined;
    return triggerOfBody(
      waited.ref,
      waited.kind === "comment" ? `_comments/${waited.itemId}` : `_chats/${waited.itemId}`,
      typeof body["rev"] === "number" ? body["rev"] : waited.rev,
      body,
      host,
    );
  };

  const handleTrigger = async (first: Trigger, recheck = false): Promise<void> => {
    const key = ledgerKey(first.ref, first.itemId, first.kind);
    let trigger = first;
    if (signal.aborted) return;
    if (inFlight.has(key)) {
      // A newer revision for a turn in hand waits for it; the newest one wins.
      const waiting = pending.get(key);
      if (waiting === undefined || trigger.rev > waiting.rev) pending.set(key, trigger);
      return;
    }
    const old = ledger.get(key);
    // An old revision, or one this node already finished, is not a new request.
    if (old !== undefined && trigger.rev <= old.rev) return;
    // Hold the key before the first await, so a second event for it cannot start another turn.
    let release: () => void = () => undefined;
    inFlight.set(
      key,
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    try {
      if (recheck) {
        const fresh = await refresh(trigger);
        if (fresh === undefined || (old !== undefined && fresh.rev <= old.rev)) {
          release();
          freeKey(key);
          return;
        }
        trigger = fresh;
      }
      const info = await Effect.runPromise(client.artifact(trigger.ref));
      const role = roleRank(info.role);
      const input: DeliveryInput = {
        deliveryId: `${key}:${trigger.rev}`.replace(/[^A-Za-z0-9:_.-]/gu, "_"),
        ref: trigger.ref,
        draftId: info.id,
        ...(trigger.existingThread === undefined ? {} : { existingThread: trigger.existingThread }),
        itemId: trigger.itemId,
        kind: trigger.kind,
        role,
        minRole: options.minRole,
        owner: info.role === "owner",
      };
      if (!mayTrigger(initialContext(input))) {
        log(`ignored ${trigger.kind} ${trigger.itemId}: role below the minimum`);
        release();
        freeKey(key);
        return;
      }
      if (!withinRate()) {
        log(`rate limit: ${trigger.kind} ${trigger.itemId} waits for a later scan`);
        release();
        freeKey(key);
        rescanLater();
        return;
      }
      register(input.deliveryId, { trigger, title: info.title });
      const run = execute(input, (actor) => send(actor, { type: "TRIGGER" })).finally(() => {
        forget(input.deliveryId);
        release();
      });
      track(key, run);
    } catch (error) {
      log(`could not start ${trigger.kind} ${trigger.itemId}: ${message(error)}`);
      release();
      freeKey(key);
    }
  };

  const onSignal = (found: Signal): void => {
    if (found.tag === "trigger") {
      void handleTrigger(found.trigger);
    } else if (found.tag === "resync") {
      void catchUp();
    }
    // A cancel needs no action: a turn in hand ends on its own and the report is best effort.
  };

  /** Find requests the stream did not bring: after a start, or a resync. */
  const catchUp = async (): Promise<void> => {
    try {
      const list = await Effect.runPromise(client.getJson("/api/a"));
      const artifacts = isRecord(list) && Array.isArray(list["artifacts"]) ? list["artifacts"] : [];
      for (const artifact of artifacts) {
        if (signal.aborted) return;
        if (!isRecord(artifact) || typeof artifact["id"] !== "string") continue;
        const ref = artifact["id"];
        const comments = await Effect.runPromise(client.getJson(`/api/a/${ref}/comments`)).catch(
          () => undefined,
        );
        if (isRecord(comments) && Array.isArray(comments["comments"])) {
          for (const item of comments["comments"]) {
            if (!isRecord(item) || typeof item["id"] !== "string") continue;
            const trigger = triggerOfBody(
              ref,
              `_comments/${item["id"]}`,
              typeof item["rev"] === "number" ? item["rev"] : 0,
              item,
              host,
            );
            if (trigger !== undefined) await handleTrigger(trigger);
          }
        }
        const chats = await Effect.runPromise(client.getJson(`/api/a/${ref}/chat`)).catch(
          () => undefined,
        );
        if (isRecord(chats) && Array.isArray(chats["chats"])) {
          for (const item of chats["chats"]) {
            if (!isRecord(item) || typeof item["sid"] !== "string") continue;
            const full = await Effect.runPromise(
              client.getJson(`/api/a/${ref}/chat/${item["sid"]}`),
            ).catch(() => undefined);
            const chat = isRecord(full) && isRecord(full["chat"]) ? full["chat"] : undefined;
            if (chat === undefined) continue;
            const trigger = triggerOfBody(
              ref,
              `_chats/${item["sid"]}`,
              typeof chat["rev"] === "number" ? chat["rev"] : 0,
              chat,
              host,
            );
            if (trigger !== undefined) await handleTrigger(trigger);
          }
        }
      }
    } catch (error) {
      log(`catch-up scan failed: ${message(error)}`);
    }
  };

  /** Ledger rows that were still open when the node last stopped. */
  const recover = (): void => {
    for (const row of ledger.rows()) {
      if (inFlight.has(row.key) || row.threadId === "") continue;
      let tokenFile: "absent" | "0600" | "loose" = "absent";
      try {
        tokenFile = inspectTokenFile(stateDir, row.threadId);
      } catch {
        continue;
      }
      const open = row.kvStatus === "delivering" && row.terminalStatus === "none";
      if (!open && row.terminalStatus === "none") {
        // The node stopped before it reached the thread. Nothing was sent: drop the leftover.
        try {
          deleteTokenFile(stateDir, row.threadId);
          ledger.remove(row.key);
        } catch {
          log(`could not clear the token of ${row.itemId}`);
        }
        continue;
      }
      if (!open && tokenFile === "absent") continue;
      const input: DeliveryInput = {
        deliveryId: row.deliveryId,
        ref: row.ref,
        draftId: row.ref,
        itemId: row.itemId,
        kind: row.kind,
        role: 0,
        minRole: options.minRole,
        owner: false,
      };
      const recovery = recoveryOf(row, tokenFile);
      track(
        row.key,
        execute(input, (actor) =>
          send(actor, { type: "RECOVER", row: recovery }).pipe(
            Effect.andThen(send(actor, { type: "SWEEP" })),
          ),
        ).finally(() => forget(input.deliveryId)),
      );
    }
  };

  const heartbeat = async (): Promise<void> => {
    const every = options.heartbeatMs ?? 25_000;
    while (!signal.aborted) {
      await Effect.runPromise(client.heartbeat(host)).catch((error: unknown) => {
        if (typeof error === "object" && error !== null && "status" in error) {
          const status = (error as { status: unknown }).status;
          if (status === 401 || status === 403) refused = "Pressbed refused the node key.";
        }
        log(`heartbeat failed: ${message(error)}`);
      });
      if (refused !== undefined) return;
      await sleep(every, signal);
    }
  };

  recover();
  const beat = heartbeat();
  const stop = new AbortController();
  signal.addEventListener("abort", () => stop.abort(), { once: true });
  const follow = followEvents({
    open: client.open,
    host,
    cursor: readCursor(stateDir),
    onSignal,
    onCursor: (seq) => writeCursor(stateDir, seq),
    onFatal: (reason) => {
      refused = reason;
      stop.abort();
    },
    signal: stop.signal,
  });
  await catchUp();
  // Either the key is refused, or the caller stops the node.
  await Promise.race([
    follow,
    beat.then(() => (refused === undefined ? new Promise<void>(() => undefined) : undefined)),
  ]);
  stop.abort();
  await follow.catch(() => undefined);

  // Drain: let turns in hand end. What is left stays in the ledger for the next start.
  const drain = options.drainMs ?? 20_000;
  await Promise.race([
    Promise.allSettled(inFlight.values()),
    new Promise<void>((resolve) => setTimeout(resolve, drain).unref()),
  ]);
  hard.abort();
  await Promise.allSettled(inFlight.values());
  await beat.catch(() => undefined);
  return refused === undefined
    ? { reason: "stopped", message: "stopped" }
    : { reason: "refused", message: refused };
};

const recoveryOf = (row: LedgerRow, tokenFile: "absent" | "0600" | "loose"): RecoveryRow => ({
  threadId: row.threadId,
  runtimeMode: row.runtimeMode,
  tokenMinted: row.tokenMinted,
  tokenFile,
  ledgerWritten: true,
  kvStatus: row.kvStatus,
  terminalStatus: row.terminalStatus,
});
