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
        yield* waitFor(actor, (state) => state.matches("cleaned"));
      }).pipe(
        Effect.provideService(DeliveryPorts, ports),
        Effect.scoped,
        Effect.catch(() => Effect.void),
      ),
      { signal: hard.signal },
    ).catch((error: unknown) => {
      if (!hard.signal.aborted) log(`delivery failed: ${message(error)}`);
    });

  const track = (key: string, run: Promise<void>): void => {
    const done = run.finally(() => {
      inFlight.delete(key);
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

  const handleTrigger = async (trigger: Trigger): Promise<void> => {
    const key = ledgerKey(trigger.ref, trigger.itemId, trigger.kind);
    if (inFlight.has(key) || signal.aborted) return;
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
      const info = await Effect.runPromise(client.artifact(trigger.ref));
      const role = roleRank(info.role);
      const input: DeliveryInput = {
        deliveryId: `${key}:${trigger.rev}`.replace(/[^A-Za-z0-9:_.-]/gu, "_"),
        ref: trigger.ref,
        itemId: trigger.itemId,
        kind: trigger.kind,
        role,
        minRole: options.minRole,
        owner: info.role === "owner",
      };
      if (!mayTrigger(initialContext(input))) {
        log(`ignored ${trigger.kind} ${trigger.itemId}: role below the minimum`);
        release();
        inFlight.delete(key);
        return;
      }
      if (!withinRate()) {
        log(`rate limit: ${trigger.kind} ${trigger.itemId} waits for a later scan`);
        release();
        inFlight.delete(key);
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
      inFlight.delete(key);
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
