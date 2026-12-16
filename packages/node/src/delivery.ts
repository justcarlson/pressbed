/* oxlint-disable executor/no-unknown-error-message -- PortFailure is a typed failure whose message is built here; the rule cannot see the type through the port record */
/**
 * AgentDeliveryMachine: one comment or chat request on its way to a T3 agent.
 *
 * The states mirror the phases of `AgentDelivery.tla`. The machine is pure:
 * every step that touches the world is an Effect action that calls the
 * `DeliveryPorts` service and reports back with an event. The turn token value
 * never enters the context or an event; the ports keep it out of sight.
 */
import { setupEffect } from "@xstate/effect";
import { Context, Data, Effect, Schedule } from "effect";
import { types } from "xstate";

export const APPROVAL_REQUIRED = "approval-required";
export const TOKEN_MODE = "0600";
export const MAX_RETRIES = 3;
/** A turn token chain lasts 24 hours; one renewal per 10 minutes. */
export const MAX_RENEWALS = 144;
export const RENEW_INTERVAL_MS = 600_000;
export const RETRY_DELAYS_MS: ReadonlyArray<number> = [1000, 2000, 4000];
/** Token removals the cleanup tries before it gives the row to the next start. */
export const CLEANUP_ATTEMPTS = 4;
export const CLEANUP_PAUSE_MS = 500;

export type DeliveryKind = "comment" | "chat";
export type DeliveryStatus = "done" | "failed";
export type KvStatus = "none" | "delivering" | "done" | "failed";
export type TerminalStatus = "none" | DeliveryStatus;
export type TokenFile = "absent" | typeof TOKEN_MODE | "loose";

/** The facts the machine keeps. Nothing here is a secret. */
export interface DeliveryContext {
  readonly deliveryId: string;
  /** The draft reference the request came by. It names URLs only. */
  readonly ref: string;
  /** The canonical draft id. The turn token binds to this one. */
  readonly draftId: string;
  /** The bound T3 thread of a chat follow-up, or an empty string. */
  readonly existingThread: string;
  /** The comment id or the chat session id. */
  readonly itemId: string;
  readonly kind: DeliveryKind;
  readonly role: number;
  readonly minRole: number;
  readonly owner: boolean;
  readonly threadId: string;
  readonly runtimeMode: string;
  readonly tokenMinted: boolean;
  readonly tokenDraft: string;
  readonly tokenThread: string;
  readonly tokenFile: TokenFile;
  readonly ledgerWritten: boolean;
  readonly kvStatus: KvStatus;
  readonly retries: number;
  readonly renewals: number;
  readonly activeCount: number;
  readonly terminalStatus: TerminalStatus;
  readonly crashCount: number;
  readonly duplicateRejected: boolean;
  readonly maxRetries: number;
  readonly maxRenewals: number;
  /** True when another delivery already owns the item: nothing to report. */
  readonly silent: boolean;
  readonly error: string;
}

export interface DeliveryInput {
  readonly deliveryId: string;
  readonly ref: string;
  /** The canonical draft id; `ref` may be a slug. */
  readonly draftId: string;
  /** The T3 thread a chat already has: a follow-up reuses it. */
  readonly existingThread?: string;
  readonly itemId: string;
  readonly kind: DeliveryKind;
  readonly role: number;
  readonly minRole: number;
  readonly owner: boolean;
  readonly maxRetries?: number;
  readonly maxRenewals?: number;
}

/** What survives a crash: the ledger row and the token file. */
export interface RecoveryRow {
  readonly threadId: string;
  readonly runtimeMode: string;
  readonly tokenMinted: boolean;
  readonly tokenFile: TokenFile;
  readonly ledgerWritten: boolean;
  readonly kvStatus: KvStatus;
  readonly terminalStatus: TerminalStatus;
}

export class PortFailure extends Data.TaggedError("PortFailure")<{
  readonly message: string;
  /** A failure that no retry can fix. */
  readonly fatal?: boolean;
}> {}

/** The world the machine acts on. Every method is safe to retry. */
export interface DeliveryPortsShape {
  readonly launchThread: (
    context: DeliveryContext,
  ) => Effect.Effect<{ readonly threadId: string; readonly runtimeMode: string }, PortFailure>;
  readonly mintToken: (
    context: DeliveryContext,
  ) => Effect.Effect<{ readonly draftId: string; readonly threadId: string }, PortFailure>;
  readonly writeToken: (
    context: DeliveryContext,
  ) => Effect.Effect<{ readonly mode: TokenFile }, PortFailure>;
  readonly recordLedger: (context: DeliveryContext) => Effect.Effect<void, PortFailure>;
  /** True when this delivery now owns the item; false when another does. */
  readonly claim: (context: DeliveryContext) => Effect.Effect<boolean, PortFailure>;
  readonly sendPrompt: (context: DeliveryContext) => Effect.Effect<void, PortFailure>;
  readonly renewToken: (context: DeliveryContext) => Effect.Effect<void, PortFailure>;
  readonly awaitFinish: (context: DeliveryContext) => Effect.Effect<DeliveryStatus, PortFailure>;
  /** Tell Pressbed how it ended. Best effort: it never fails. */
  readonly settle: (context: DeliveryContext) => Effect.Effect<void>;
  readonly deleteToken: (context: DeliveryContext) => Effect.Effect<void, PortFailure>;
}

export class DeliveryPorts extends Context.Service<DeliveryPorts, DeliveryPortsShape>()(
  "pressbed/node/DeliveryPorts",
) {}

/** The phases of the TLA spec, for the machine states that map onto them. */
export type Phase =
  | "idle"
  | "launching"
  | "minting"
  | "writing_token"
  | "ledger_write"
  | "kv_write"
  | "sending"
  | "open"
  | "settling"
  | "terminal"
  | "cleaned"
  | "abandoned"
  | "recovering";

export const PHASE_OF_STATE: Readonly<Record<string, Phase>> = {
  idle: "idle",
  launching: "launching",
  minting: "minting",
  writing_token: "writing_token",
  ledger_write: "ledger_write",
  kv_write: "kv_write",
  sending: "sending",
  send_backoff: "sending",
  open: "open",
  renewing: "open",
  settling: "settling",
  terminal: "terminal",
  cleaned: "cleaned",
  abandoned: "abandoned",
  recovering: "recovering",
};

export const initialContext = (input: DeliveryInput): DeliveryContext => ({
  deliveryId: input.deliveryId,
  ref: input.ref,
  draftId: input.draftId,
  existingThread: input.existingThread ?? "",
  itemId: input.itemId,
  kind: input.kind,
  role: input.role,
  minRole: input.minRole,
  owner: input.owner,
  threadId: "",
  runtimeMode: "none",
  tokenMinted: false,
  tokenDraft: "",
  tokenThread: "",
  tokenFile: "absent",
  ledgerWritten: false,
  kvStatus: "none",
  retries: 0,
  renewals: 0,
  activeCount: 0,
  terminalStatus: "none",
  crashCount: 0,
  duplicateRejected: false,
  maxRetries: input.maxRetries ?? MAX_RETRIES,
  maxRenewals: input.maxRenewals ?? MAX_RENEWALS,
  silent: false,
  error: "",
});

/** The guard of `ReceiveTrigger`: a comment needs the role, a chat the owner. */
export const mayTrigger = (context: DeliveryContext): boolean =>
  context.kind === "comment" ? context.role >= context.minRole : context.owner;

const fail = (context: DeliveryContext, error: string): DeliveryContext => ({
  ...context,
  terminalStatus: "failed",
  error,
});

const finish = (
  context: DeliveryContext,
  status: DeliveryStatus,
  error: string,
): DeliveryContext => ({
  ...context,
  terminalStatus: status,
  kvStatus: status,
  activeCount: Math.max(0, context.activeCount - 1),
  error,
});

/** Run a port call and turn its result into one event. The Effect never fails. */
const outcome = <A>(
  effect: Effect.Effect<A, PortFailure>,
  onOk: (value: A) => void,
  onBad: (error: PortFailure) => void,
): Effect.Effect<void> => Effect.match(effect, { onSuccess: onOk, onFailure: onBad });

const crashed = (context: DeliveryContext) =>
  context.crashCount === 0
    ? { target: "recovering" as const, context: { ...context, crashCount: 1 } }
    : undefined;

/** A second trigger for the same item never starts a second delivery. */
const duplicated = (context: DeliveryContext) => ({
  context: { ...context, duplicateRejected: true },
});

const retryDelay = (retries: number): number =>
  RETRY_DELAYS_MS[Math.min(Math.max(retries, 1), RETRY_DELAYS_MS.length) - 1] ?? 4000;

/**
 * Remove the token file, trying a few times. A failure that stays is reported once, so the
 * machine ends in `abandoned` and never hangs; the ledger row keeps the token for the next start.
 */
const removeToken = (
  ports: DeliveryPortsShape,
  context: DeliveryContext,
  send: (event: { type: "CLEANED" } | { type: "CLEANUP_FAILED"; error: string }) => void,
): Effect.Effect<void> =>
  outcome(
    Effect.retry(ports.deleteToken(context), {
      schedule: Schedule.spaced(CLEANUP_PAUSE_MS),
      times: CLEANUP_ATTEMPTS - 1,
    }),
    () => send({ type: "CLEANED" }),
    (error) => send({ type: "CLEANUP_FAILED", error: error.message }),
  );

/** A recovered open row may resume only when every fact of a live turn is on record. */
export const resumable = (context: DeliveryContext): boolean =>
  context.runtimeMode === APPROVAL_REQUIRED &&
  context.tokenMinted &&
  context.tokenFile === TOKEN_MODE &&
  context.threadId !== "";

export const deliveryMachine = setupEffect({
  schemas: {
    input: types<DeliveryInput>(),
    context: types<DeliveryContext>(),
    events: {
      TRIGGER: types<{ type: "TRIGGER" }>(),
      THREAD_LAUNCHED: types<{
        type: "THREAD_LAUNCHED";
        threadId: string;
        runtimeMode: string;
      }>(),
      LAUNCH_FAILED: types<{ type: "LAUNCH_FAILED"; error: string }>(),
      TOKEN_MINTED: types<{ type: "TOKEN_MINTED"; draftId: string; threadId: string }>(),
      MINT_FAILED: types<{ type: "MINT_FAILED"; error: string }>(),
      TOKEN_WRITTEN: types<{ type: "TOKEN_WRITTEN"; mode: TokenFile }>(),
      WRITE_FAILED: types<{ type: "WRITE_FAILED"; error: string }>(),
      LEDGER_RECORDED: types<{ type: "LEDGER_RECORDED" }>(),
      LEDGER_FAILED: types<{ type: "LEDGER_FAILED"; error: string }>(),
      CLAIMED: types<{ type: "CLAIMED" }>(),
      CLAIM_LOST: types<{ type: "CLAIM_LOST" }>(),
      PROMPT_SENT: types<{ type: "PROMPT_SENT" }>(),
      SEND_FAILED: types<{ type: "SEND_FAILED"; error: string }>(),
      DUPLICATE: types<{ type: "DUPLICATE" }>(),
      RENEWED: types<{ type: "RENEWED" }>(),
      RENEW_FAILED: types<{ type: "RENEW_FAILED"; fatal: boolean; error: string }>(),
      RENEW_LIMIT: types<{ type: "RENEW_LIMIT" }>(),
      FINISH: types<{ type: "FINISH"; status: DeliveryStatus; error: string }>(),
      RETRY_DUE: types<{ type: "RETRY_DUE" }>(),
      RENEW_DUE: types<{ type: "RENEW_DUE" }>(),
      CLEANED: types<{ type: "CLEANED" }>(),
      CLEANUP_FAILED: types<{ type: "CLEANUP_FAILED"; error: string }>(),
      CRASH: types<{ type: "CRASH" }>(),
      RECOVER: types<{ type: "RECOVER"; row: RecoveryRow }>(),
      SWEEP: types<{ type: "SWEEP" }>(),
    },
    actions: {
      launch: { params: types<{ context: DeliveryContext }>() },
      mint: { params: types<{ context: DeliveryContext }>() },
      writeToken: { params: types<{ context: DeliveryContext }>() },
      recordLedger: { params: types<{ context: DeliveryContext }>() },
      claim: { params: types<{ context: DeliveryContext }>() },
      sendPrompt: { params: types<{ context: DeliveryContext }>() },
      renew: { params: types<{ context: DeliveryContext }>() },
      watch: { params: types<{ context: DeliveryContext }>() },
      settle: { params: types<{ context: DeliveryContext }>() },
      cleanup: { params: types<{ context: DeliveryContext }>() },
    },
  },
  actions: {
    launch: ({ context, self }) =>
      DeliveryPorts.use((ports) =>
        outcome(
          ports.launchThread(context),
          (ok) => self.send({ type: "THREAD_LAUNCHED", ...ok }),
          (error) => self.send({ type: "LAUNCH_FAILED", error: error.message }),
        ),
      ),
    mint: ({ context, self }) =>
      DeliveryPorts.use((ports) =>
        outcome(
          ports.mintToken(context),
          (ok) => self.send({ type: "TOKEN_MINTED", ...ok }),
          (error) => self.send({ type: "MINT_FAILED", error: error.message }),
        ),
      ),
    writeToken: ({ context, self }) =>
      DeliveryPorts.use((ports) =>
        outcome(
          ports.writeToken(context),
          (ok) => self.send({ type: "TOKEN_WRITTEN", mode: ok.mode }),
          (error) => self.send({ type: "WRITE_FAILED", error: error.message }),
        ),
      ),
    recordLedger: ({ context, self }) =>
      DeliveryPorts.use((ports) =>
        outcome(
          ports.recordLedger(context),
          () => self.send({ type: "LEDGER_RECORDED" }),
          (error) => self.send({ type: "LEDGER_FAILED", error: error.message }),
        ),
      ),
    claim: ({ context, self }) =>
      DeliveryPorts.use((ports) =>
        outcome(
          ports.claim(context),
          (won) => self.send({ type: won ? "CLAIMED" : "CLAIM_LOST" }),
          (error) => self.send({ type: "LEDGER_FAILED", error: error.message }),
        ),
      ),
    sendPrompt: ({ context, self }) =>
      DeliveryPorts.use((ports) =>
        outcome(
          ports.sendPrompt(context),
          () => self.send({ type: "PROMPT_SENT" }),
          (error) => self.send({ type: "SEND_FAILED", error: error.message }),
        ),
      ),
    renew: ({ context, self }) =>
      DeliveryPorts.use((ports) =>
        outcome(
          ports.renewToken(context),
          () => self.send({ type: "RENEWED" }),
          (error) =>
            self.send({ type: "RENEW_FAILED", fatal: error.fatal === true, error: error.message }),
        ),
      ),
    watch: ({ context, self }) =>
      DeliveryPorts.use((ports) =>
        outcome(
          ports.awaitFinish(context),
          (status) => self.send({ type: "FINISH", status, error: "" }),
          (error) => self.send({ type: "FINISH", status: "failed", error: error.message }),
        ),
      ),
    settle: ({ context, self }) =>
      DeliveryPorts.use((ports) =>
        Effect.andThen(
          ports.settle(context),
          removeToken(ports, context, (event) => self.send(event)),
        ),
      ),
    cleanup: ({ context, self }) =>
      DeliveryPorts.use((ports) => removeToken(ports, context, (event) => self.send(event))),
  },
}).createMachine({
  context: ({ input }) => initialContext(input),
  initial: "idle",
  states: {
    idle: {
      on: {
        TRIGGER: ({ context, actions, self }, enq) => {
          if (!mayTrigger(context)) {
            return undefined;
          }
          enq(actions.launch, { context, self });
          return { target: "launching", context };
        },
        RECOVER: ({ context, event }) => ({
          target: "recovering",
          context: {
            ...context,
            ...event.row,
            tokenDraft: event.row.tokenMinted ? context.draftId : "",
            tokenThread: event.row.tokenMinted ? event.row.threadId : "",
            activeCount:
              event.row.kvStatus === "delivering" && event.row.terminalStatus === "none" ? 1 : 0,
          },
        }),
      },
    },
    launching: {
      on: {
        THREAD_LAUNCHED: ({ context, event, actions, self }, enq) => {
          if (event.runtimeMode !== APPROVAL_REQUIRED) {
            const failed = fail(context, "runtime_mode_not_approval_required");
            enq(actions.settle, { context: failed, self });
            return { target: "settling", context: failed };
          }
          const next = { ...context, threadId: event.threadId, runtimeMode: event.runtimeMode };
          enq(actions.mint, { context: next, self });
          return { target: "minting", context: next };
        },
        LAUNCH_FAILED: ({ context, event, actions, self }, enq) => {
          const failed = fail(context, event.error);
          enq(actions.settle, { context: failed, self });
          return { target: "settling", context: failed };
        },
        CRASH: ({ context }) => crashed(context),
      },
    },
    minting: {
      on: {
        TOKEN_MINTED: ({ context, event, actions, self }, enq) => {
          if (event.draftId !== context.draftId || event.threadId !== context.threadId) {
            const failed = fail(context, "token_binding_mismatch");
            enq(actions.settle, { context: failed, self });
            return { target: "terminal", context: failed };
          }
          const next = {
            ...context,
            tokenMinted: true,
            tokenDraft: event.draftId,
            tokenThread: event.threadId,
          };
          enq(actions.writeToken, { context: next, self });
          return { target: "writing_token", context: next };
        },
        MINT_FAILED: ({ context, event, actions, self }, enq) => {
          const failed = fail(context, event.error);
          enq(actions.settle, { context: failed, self });
          return { target: "terminal", context: failed };
        },
        CRASH: ({ context }) => crashed(context),
      },
    },
    writing_token: {
      on: {
        TOKEN_WRITTEN: ({ context, event, actions, self }, enq) => {
          if (event.mode !== TOKEN_MODE) {
            const failed = { ...fail(context, "token_file_mode"), tokenFile: event.mode };
            enq(actions.settle, { context: failed, self });
            return { target: "terminal", context: failed };
          }
          const next = { ...context, tokenFile: event.mode };
          enq(actions.recordLedger, { context: next, self });
          return { target: "ledger_write", context: next };
        },
        WRITE_FAILED: ({ context, event, actions, self }, enq) => {
          const failed = fail(context, event.error);
          enq(actions.settle, { context: failed, self });
          return { target: "terminal", context: failed };
        },
        CRASH: ({ context }) => crashed(context),
      },
    },
    ledger_write: {
      on: {
        LEDGER_RECORDED: ({ context, actions, self }, enq) => {
          const next = { ...context, ledgerWritten: true };
          enq(actions.claim, { context: next, self });
          return { target: "kv_write", context: next };
        },
        LEDGER_FAILED: ({ context, event, actions, self }, enq) => {
          const failed = fail(context, event.error);
          enq(actions.settle, { context: failed, self });
          return { target: "terminal", context: failed };
        },
        CRASH: ({ context }) => crashed(context),
      },
    },
    kv_write: {
      on: {
        CLAIMED: ({ context, actions, self }, enq) => {
          const next = { ...context, kvStatus: "delivering" as const, activeCount: 1 };
          enq(actions.sendPrompt, { context: next, self });
          return { target: "sending", context: next };
        },
        CLAIM_LOST: ({ context, actions, self }, enq) => {
          const failed = { ...fail(context, "already_delivering"), silent: true };
          enq(actions.settle, { context: failed, self });
          return { target: "terminal", context: failed };
        },
        LEDGER_FAILED: ({ context, event, actions, self }, enq) => {
          const failed = fail(context, event.error);
          enq(actions.settle, { context: failed, self });
          return { target: "terminal", context: failed };
        },
        CRASH: ({ context }) => crashed(context),
      },
    },
    sending: {
      on: {
        PROMPT_SENT: ({ context, actions, self }, enq) => {
          enq(actions.watch, { context, self });
          return { target: "open", context };
        },
        SEND_FAILED: ({ context, event, actions, self }, enq) => {
          if (context.retries < context.maxRetries) {
            return {
              target: "send_backoff",
              context: { ...context, retries: context.retries + 1, error: event.error },
            };
          }
          const failed = finish(context, "failed", event.error);
          enq(actions.settle, { context: failed, self });
          return { target: "terminal", context: failed };
        },
        DUPLICATE: ({ context }) => duplicated(context),
        CRASH: ({ context }) => crashed(context),
      },
    },
    send_backoff: {
      entry: ({ context }, enq) => {
        enq.raise({ type: "RETRY_DUE" }, { delay: retryDelay(context.retries) });
      },
      on: {
        RETRY_DUE: ({ context, actions, self }, enq) => {
          enq(actions.sendPrompt, { context, self });
          return { target: "sending", context };
        },
        DUPLICATE: ({ context }) => duplicated(context),
        CRASH: ({ context }) => crashed(context),
      },
    },
    open: {
      entry: (_args, enq) => {
        enq.raise({ type: "RENEW_DUE" }, { delay: RENEW_INTERVAL_MS });
      },
      on: {
        RENEW_DUE: ({ context }) => ({ target: "renewing", context }),
        FINISH: ({ context, event, actions, self }, enq) => {
          const ended = finish(context, event.status, event.error);
          enq(actions.settle, { context: ended, self });
          return { target: "terminal", context: ended };
        },
        DUPLICATE: ({ context }) => duplicated(context),
        CRASH: ({ context }) => crashed(context),
      },
    },
    renewing: {
      entry: ({ context, actions, self }, enq) => {
        if (context.renewals >= context.maxRenewals) {
          enq.raise({ type: "RENEW_LIMIT" });
        } else {
          enq(actions.renew, { context, self });
        }
      },
      on: {
        RENEWED: ({ context }) => ({
          target: "open",
          context: { ...context, renewals: context.renewals + 1 },
        }),
        RENEW_FAILED: ({ context, event, actions, self }, enq) => {
          if (!event.fatal) {
            return { target: "open", context };
          }
          const failed = finish(context, "failed", event.error);
          enq(actions.settle, { context: failed, self });
          return { target: "terminal", context: failed };
        },
        RENEW_LIMIT: ({ context, actions, self }, enq) => {
          const failed = finish(context, "failed", "token_chain_expired");
          enq(actions.settle, { context: failed, self });
          return { target: "terminal", context: failed };
        },
        FINISH: ({ context, event, actions, self }, enq) => {
          const ended = finish(context, event.status, event.error);
          enq(actions.settle, { context: ended, self });
          return { target: "terminal", context: ended };
        },
        DUPLICATE: ({ context }) => duplicated(context),
        CRASH: ({ context }) => crashed(context),
      },
    },
    settling: {
      on: {
        CLEANED: ({ context }) => ({ target: "cleaned", context }),
        CLEANUP_FAILED: ({ context, event }) => ({
          target: "abandoned",
          context: { ...context, error: event.error },
        }),
      },
    },
    terminal: {
      on: {
        CRASH: ({ context }) => crashed(context),
        CLEANUP_FAILED: ({ context, event }) => ({
          target: "abandoned",
          context: { ...context, error: event.error },
        }),
        CLEANED: ({ context }) => ({
          target: "cleaned",
          context: { ...context, tokenFile: "absent" as const },
        }),
      },
    },
    cleaned: { type: "final" },
    /** The token file would not go: the ledger row keeps it for the next start. */
    abandoned: { type: "final" },
    recovering: {
      on: {
        SWEEP: ({ context, actions, self }, enq) => {
          if (context.terminalStatus !== "none") {
            enq(actions.cleanup, { context, self });
            return { target: "terminal", context };
          }
          if (context.kvStatus === "delivering") {
            if (!resumable(context)) {
              const bad = finish(context, "failed", "recovery_row_invalid");
              enq(actions.settle, { context: bad, self });
              return { target: "terminal", context: bad };
            }
            enq(actions.watch, { context, self });
            return { target: "open", context };
          }
          const reset: DeliveryContext = {
            ...context,
            runtimeMode: "none",
            tokenMinted: false,
            tokenDraft: "",
            tokenThread: "",
            ledgerWritten: false,
            retries: 0,
            renewals: 0,
            threadId: "",
          };
          enq(actions.cleanup, { context: reset, self });
          return { target: "idle", context: { ...reset, tokenFile: "absent" } };
        },
      },
    },
  },
});
