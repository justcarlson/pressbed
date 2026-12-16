/* oxlint-disable eslint/no-control-regex,executor/no-error-constructor,executor/no-try-catch-or-throw,executor/no-unknown-error-message -- adapter boundary: the ports wrap fetch, the filesystem and the T3 adapter and turn their failures into PortFailure; the regex strips control characters on purpose */
/**
 * The real `DeliveryPorts`: the machine's steps done against Pressbed, the T3 adapter and the disk.
 * The turn token lives in this module's memory and in its token file. It is in no event, no
 * context, no ledger row and no log.
 */
import { Effect } from "effect";
import { PortFailure, type DeliveryContext, type DeliveryPortsShape } from "./delivery.ts";
import { ledgerKey, type Ledger, type LedgerRow } from "./ledger.ts";
import { PressbedError, type PressbedClient } from "./pressbed-client.ts";
import { renderAgentPrompt } from "./prompt.ts";
import type { Trigger } from "./realtime-client.ts";
import { isThreadActive, type T3Adapter } from "./t3-adapter.ts";
import { deleteTokenFile, inspectTokenFile, writeTokenFile } from "./turn-files.ts";

/** What the node knows about one request while it is in hand. */
export interface DeliveryInfo {
  readonly trigger: Trigger;
  readonly title: string;
}

export interface PortsConfig {
  readonly client: PressbedClient;
  readonly adapter: T3Adapter;
  readonly stateDir: string;
  readonly ledger: Ledger;
  readonly now?: () => number;
  /** How often to look at the thread while it works. */
  readonly pollMs?: number;
  /** The shortest time a send may count as finished. */
  readonly minRunMs?: number;
  /** Polls in a row that must show the thread at rest. */
  readonly quietPolls?: number;
}

export interface Ports {
  readonly ports: DeliveryPortsShape;
  readonly register: (deliveryId: string, info: DeliveryInfo) => void;
  readonly forget: (deliveryId: string) => void;
}

const failed = (error: { readonly message: string }): PortFailure =>
  new PortFailure({ message: error.message });

/** A refusal that no retry changes: the chain is over, or the access is gone. */
const fatalStatus = (error: PressbedError): boolean =>
  [400, 401, 403, 404, 410].includes(error.status);

const shortTitle = (kind: string, title: string): string =>
  `Pressbed ${kind}: ${title}`.replace(/[\u0000-\u001f\u007f]/gu, " ").slice(0, 80);

export const makePorts = (config: PortsConfig): Ports => {
  const { client, adapter, stateDir, ledger } = config;
  const now = config.now ?? Date.now;
  const pollMs = config.pollMs ?? 5000;
  const minRunMs = config.minRunMs ?? 10_000;
  const quietNeeded = config.quietPolls ?? 2;
  const infos = new Map<string, DeliveryInfo>();
  const tokens = new Map<string, string>();
  const chains = new Map<string, number>();
  const nowSeconds = (): number => Math.floor(now() / 1000);
  const keyOf = (context: DeliveryContext): string =>
    ledgerKey(context.ref, context.itemId, context.kind);

  const chainOf = (context: DeliveryContext): number | undefined =>
    chains.get(context.deliveryId) ?? ledger.get(keyOf(context))?.chainStart;

  const row = (context: DeliveryContext): LedgerRow => {
    const old = ledger.get(keyOf(context));
    return {
      key: keyOf(context),
      deliveryId: context.deliveryId,
      ref: context.ref,
      itemId: context.itemId,
      kind: context.kind,
      rev: infos.get(context.deliveryId)?.trigger.rev ?? old?.rev ?? 0,
      chainStart: chainOf(context) ?? nowSeconds(),
      threadId: context.threadId,
      runtimeMode: context.runtimeMode,
      tokenMinted: context.tokenMinted,
      tokenFile: context.tokenFile,
      kvStatus: context.kvStatus,
      terminalStatus: context.terminalStatus,
      updatedAt: now(),
    };
  };

  const ports: DeliveryPortsShape = {
    launchThread: (context) =>
      context.existingThread !== ""
        ? // A chat follow-up goes to the thread the chat is bound to: read it, never launch.
          adapter.readThread(context.existingThread).pipe(
            Effect.map((thread) => ({
              threadId: context.existingThread,
              runtimeMode: thread.runtimeMode,
            })),
            Effect.mapError(failed),
          )
        : adapter
            .launchIdle({
              title: shortTitle(context.kind, infos.get(context.deliveryId)?.title ?? context.ref),
              clientRequestId: context.deliveryId,
            })
            .pipe(Effect.mapError(failed)),

    mintToken: (context) =>
      Effect.gen(function* () {
        const chainStart = nowSeconds();
        const minted = yield* client
          .mintTurnToken(context.ref, context.threadId)
          .pipe(Effect.mapError(failed));
        tokens.set(context.deliveryId, minted.token);
        chains.set(context.deliveryId, chainStart);
        return { draftId: minted.draftId, threadId: minted.threadId };
      }),

    writeToken: (context) =>
      Effect.try({
        try: () => {
          const token = tokens.get(context.deliveryId);
          if (token === undefined) throw new Error("no token to write");
          return { mode: writeTokenFile(stateDir, context.threadId, token) };
        },
        catch: () => new PortFailure({ message: "the token file could not be written" }),
      }),

    recordLedger: (context) =>
      Effect.try({
        try: () => ledger.put(row(context)),
        catch: () => new PortFailure({ message: "the ledger could not be written" }),
      }),

    claim: (context) =>
      Effect.gen(function* () {
        // The ledger row is the claim: another delivery for this item owns it, or this one does.
        if (ledger.get(keyOf(context))?.deliveryId !== context.deliveryId) return false;
        if (context.kind === "chat" && context.existingThread === "") {
          // The agent may only answer a chat once its thread is bound, so bind before the prompt.
          // A follow-up keeps its first binding: a second bind is refused.
          yield* client
            .chatReport(context.ref, context.itemId, { thread: context.threadId })
            .pipe(Effect.mapError(failed));
        }
        // From here the turn is live: a restart must find it open, keep its token and not launch again.
        const old = ledger.get(keyOf(context));
        if (old === undefined) return false;
        yield* Effect.try({
          try: () => ledger.put({ ...old, kvStatus: "delivering", updatedAt: now() }),
          catch: () => new PortFailure({ message: "the ledger could not be written" }),
        });
        return true;
      }),

    sendPrompt: (context) =>
      Effect.gen(function* () {
        const info = infos.get(context.deliveryId);
        if (info === undefined) {
          return yield* Effect.fail(new PortFailure({ message: "the request is not in hand" }));
        }
        const prompt = renderAgentPrompt({
          kind: context.kind,
          artifact: {
            ref: context.ref,
            draftId: context.draftId,
            title: info.title,
            url: `${client.baseUrl}/a/${encodeURIComponent(context.ref)}`,
          },
          principal: info.trigger.principal,
          itemId: context.itemId,
          ...(info.trigger.anchor === undefined ? {} : { anchor: info.trigger.anchor }),
          messages: info.trigger.messages,
        });
        yield* adapter
          .send({ threadId: context.threadId, prompt, clientRequestId: context.deliveryId })
          .pipe(Effect.mapError(failed));
      }),

    renewToken: (context) =>
      Effect.gen(function* () {
        const chainStart = chainOf(context);
        if (chainStart === undefined) {
          return yield* Effect.fail(
            new PortFailure({ message: "the token chain is unknown", fatal: true }),
          );
        }
        const minted = yield* client
          .mintTurnToken(context.ref, context.threadId, chainStart)
          .pipe(
            Effect.mapError(
              (error) => new PortFailure({ message: error.message, fatal: fatalStatus(error) }),
            ),
          );
        yield* Effect.try({
          try: () => writeTokenFile(stateDir, context.threadId, minted.token),
          catch: () => new PortFailure({ message: "the token file could not be written" }),
        });
        tokens.set(context.deliveryId, minted.token);
      }),

    awaitFinish: (context) =>
      Effect.gen(function* () {
        const started = now();
        let quiet = 0;
        let broken = 0;
        for (;;) {
          yield* Effect.sleep(pollMs);
          const seen = yield* Effect.match(adapter.readThread(context.threadId), {
            onSuccess: (thread) => ({ ok: true as const, active: isThreadActive(thread) }),
            onFailure: () => ({ ok: false as const, active: false }),
          });
          if (!seen.ok) {
            broken += 1;
            if (broken >= 5) {
              return yield* Effect.fail(
                new PortFailure({ message: "the T3 thread is unreadable" }),
              );
            }
            continue;
          }
          broken = 0;
          quiet = seen.active ? 0 : quiet + 1;
          if (quiet >= quietNeeded && now() - started >= minRunMs) return "done" as const;
        }
      }),

    settle: (context) =>
      Effect.gen(function* () {
        const status = context.terminalStatus === "done" ? "done" : "failed";
        if (!context.silent) {
          const state = status === "done" ? "delivered" : "failed";
          if (context.kind === "comment") {
            yield* client.commentState(context.ref, context.itemId, state);
          } else {
            yield* client.chatReport(context.ref, context.itemId, {
              state,
              ...(state === "failed" ? { error: context.error.slice(0, 500) } : {}),
            });
          }
        }
      }).pipe(
        // Reporting is best effort: a refused report must not keep a token on disk.
        Effect.catch(() => Effect.void),
        Effect.andThen(
          Effect.sync(() => {
            const old = ledger.get(keyOf(context));
            if (old?.deliveryId === context.deliveryId) {
              try {
                ledger.put({
                  ...old,
                  kvStatus: context.kvStatus,
                  terminalStatus: context.terminalStatus,
                  updatedAt: now(),
                });
              } catch {
                // The ledger only speeds up a restart.
              }
            }
          }),
        ),
      ),

    deleteToken: (context) =>
      Effect.try({
        try: () => {
          if (context.threadId !== "") {
            deleteTokenFile(stateDir, context.threadId);
            if (inspectTokenFile(stateDir, context.threadId) !== "absent") {
              throw new Error("token file remains");
            }
          }
          tokens.delete(context.deliveryId);
        },
        catch: () => new PortFailure({ message: "the token file could not be removed" }),
      }),
  };

  return {
    ports,
    register: (deliveryId, info) => {
      infos.set(deliveryId, info);
    },
    forget: (deliveryId) => {
      infos.delete(deliveryId);
      tokens.delete(deliveryId);
      chains.delete(deliveryId);
    },
  };
};
