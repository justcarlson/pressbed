import { assert, describe, it } from "@effect/vitest";
import { createEffectActor, send, waitFor } from "@xstate/effect";
import { Effect } from "effect";
import { TestClock } from "effect/testing";

import {
  APPROVAL_REQUIRED,
  deliveryMachine,
  DeliveryPorts,
  PortFailure,
  type DeliveryContext,
  type DeliveryInput,
  type DeliveryPortsShape,
  type DeliveryStatus,
} from "../src/delivery.ts";

const SECRET = "turn-secret-value-never-in-context";

const input = (over: Partial<DeliveryInput> = {}): DeliveryInput => ({
  deliveryId: "dl1",
  ref: "d1",
  draftId: "d1",
  itemId: "c1",
  kind: "comment",
  role: 4,
  minRole: 4,
  owner: false,
  maxRenewals: 2,
  ...over,
});

interface Rig {
  readonly calls: Array<string>;
  readonly seen: Array<DeliveryContext>;
  readonly ports: DeliveryPortsShape;
  readonly finish: (status: DeliveryStatus) => void;
}

interface RigOptions {
  readonly sendFailures?: number;
  readonly runtimeMode?: string;
  readonly deleteFails?: boolean;
  readonly claimWins?: boolean;
  readonly renewFatal?: boolean;
  /** The draft id the minted token claims to bind to. */
  readonly mintDraft?: string;
}

const rig = (options: RigOptions = {}): Rig => {
  const calls: Array<string> = [];
  const seen: Array<DeliveryContext> = [];
  let sendFailures = options.sendFailures ?? 0;
  let release: (status: DeliveryStatus) => void = () => undefined;
  const finished = new Promise<DeliveryStatus>((resolve) => {
    release = resolve;
  });
  const note = (name: string, context: DeliveryContext): void => {
    calls.push(name);
    seen.push(context);
  };
  const ports: DeliveryPortsShape = {
    launchThread: (context) =>
      Effect.sync(() => {
        note("launch", context);
        return { threadId: "th1", runtimeMode: options.runtimeMode ?? APPROVAL_REQUIRED };
      }),
    mintToken: (context) =>
      Effect.sync(() => {
        note("mint", context);
        return { draftId: options.mintDraft ?? context.draftId, threadId: context.threadId };
      }),
    writeToken: (context) =>
      Effect.sync(() => {
        note("write", context);
        return { mode: "0600" as const };
      }),
    recordLedger: (context) => Effect.sync(() => note("ledger", context)),
    claim: (context) =>
      Effect.sync(() => {
        note("claim", context);
        return options.claimWins ?? true;
      }),
    sendPrompt: (context) =>
      Effect.suspend(() => {
        note("send", context);
        if (sendFailures > 0) {
          sendFailures -= 1;
          return Effect.fail(new PortFailure({ message: "t3 unreachable" }));
        }
        return Effect.void;
      }),
    renewToken: (context) =>
      Effect.suspend(() => {
        note("renew", context);
        return options.renewFatal
          ? Effect.fail(new PortFailure({ message: "token chain over", fatal: true }))
          : Effect.void;
      }),
    awaitFinish: (context) =>
      Effect.promise(() => {
        note("watch", context);
        return finished;
      }),
    settle: (context) => Effect.sync(() => note(`settle:${context.terminalStatus}`, context)),
    deleteToken: (context) =>
      Effect.suspend(() => {
        note("delete", context);
        return options.deleteFails
          ? Effect.fail(new PortFailure({ message: "locked" }))
          : Effect.void;
      }),
  };
  return { calls, seen, ports, finish: release };
};

const run = <A>(
  r: Rig,
  machineInput: DeliveryInput,
  body: (
    actor: Effect.Success<ReturnType<typeof createEffectActor<typeof deliveryMachine>>>,
  ) => Effect.Effect<A, unknown>,
) =>
  Effect.gen(function* running() {
    const actor = yield* createEffectActor(deliveryMachine, { input: machineInput });
    return yield* body(actor);
  }).pipe(Effect.provideService(DeliveryPorts, r.ports), Effect.scoped);

/** Let queued fibers run: the test clock never moves on its own. */
const quiet = Effect.forEach(Array.from({ length: 30 }), () => Effect.yieldNow, {
  discard: true,
});

describe("AgentDeliveryMachine with ports", () => {
  it.effect("delivers a comment in order and cleans the token up", () => {
    const r = rig();
    return run(r, input(), (actor) =>
      Effect.gen(function* happy() {
        yield* send(actor, { type: "TRIGGER" });
        yield* waitFor(actor, (state) => state.matches("open"), { timeout: "2 seconds" });
        r.finish("done");
        const end = yield* waitFor(actor, (state) => state.matches("cleaned"), {
          timeout: "2 seconds",
        });
        assert.deepStrictEqual(r.calls, [
          "launch",
          "mint",
          "write",
          "ledger",
          "claim",
          "send",
          "watch",
          "settle:done",
          "delete",
        ]);
        assert.strictEqual(end.context.kvStatus, "done");
        assert.strictEqual(end.context.activeCount, 0);
        assert.strictEqual(end.context.tokenFile, "absent");
        assert.strictEqual(end.context.runtimeMode, APPROVAL_REQUIRED);
        assert.notInclude(JSON.stringify(r.seen), SECRET);
      }),
    );
  });

  it.effect("asks for no thread when the account is below the minimum role", () => {
    const r = rig();
    return run(r, input({ role: 3 }), (actor) =>
      Effect.gen(function* ignored() {
        yield* send(actor, { type: "TRIGGER" });
        yield* quiet;
        assert.deepStrictEqual(r.calls, []);
        assert.isTrue(actor.getSnapshot().matches("idle"));
      }).pipe(Effect.provideService(DeliveryPorts, r.ports)),
    );
  });

  it.effect("retries a failing send with 1, 2 and 4 second waits, then gives up", () => {
    const r = rig({ sendFailures: 9 });
    return run(r, input(), (actor) =>
      Effect.gen(function* backoff() {
        yield* send(actor, { type: "TRIGGER" });
        yield* waitFor(actor, (state) => state.matches("send_backoff"), { timeout: "2 seconds" });
        assert.strictEqual(r.calls.filter((name) => name === "send").length, 1);
        yield* TestClock.adjust("999 millis");
        assert.strictEqual(r.calls.filter((name) => name === "send").length, 1);
        yield* TestClock.adjust("1 millis");
        yield* waitFor(actor, (state) => state.context.retries === 2, { timeout: "2 seconds" });
        yield* TestClock.adjust("1999 millis");
        assert.strictEqual(r.calls.filter((name) => name === "send").length, 2);
        yield* TestClock.adjust("1 millis");
        yield* waitFor(actor, (state) => state.context.retries === 3, { timeout: "2 seconds" });
        yield* TestClock.adjust("4000 millis");
        const end = yield* waitFor(actor, (state) => state.matches("cleaned"), {
          timeout: "2 seconds",
        });
        assert.strictEqual(r.calls.filter((name) => name === "send").length, 4);
        assert.strictEqual(end.context.terminalStatus, "failed");
        assert.strictEqual(end.context.kvStatus, "failed");
        assert.strictEqual(end.context.activeCount, 0);
        assert.include(r.calls, "settle:failed");
        assert.include(r.calls, "delete");
      }).pipe(Effect.provideService(DeliveryPorts, r.ports)),
    );
  });

  it.effect("recovers from one failed send", () => {
    const r = rig({ sendFailures: 1 });
    return run(r, input(), (actor) =>
      Effect.gen(function* recover() {
        yield* send(actor, { type: "TRIGGER" });
        yield* waitFor(actor, (state) => state.matches("send_backoff"), { timeout: "2 seconds" });
        yield* TestClock.adjust("1 second");
        yield* waitFor(actor, (state) => state.matches("open"), { timeout: "2 seconds" });
        r.finish("done");
        yield* waitFor(actor, (state) => state.matches("cleaned"), { timeout: "2 seconds" });
      }).pipe(Effect.provideService(DeliveryPorts, r.ports)),
    );
  });

  it.effect("fails and cleans up when the thread comes back without approval-required", () => {
    const r = rig({ runtimeMode: "full-access" });
    return run(r, input(), (actor) =>
      Effect.gen(function* refused() {
        yield* send(actor, { type: "TRIGGER" });
        const end = yield* waitFor(actor, (state) => state.matches("cleaned"), {
          timeout: "2 seconds",
        });
        assert.deepStrictEqual(r.calls, ["launch", "settle:failed", "delete"]);
        assert.strictEqual(end.context.error, "runtime_mode_not_approval_required");
        assert.strictEqual(end.context.tokenMinted, false);
      }),
    );
  });

  it.effect("reports nothing twice when another delivery owns the item", () => {
    const r = rig({ claimWins: false });
    return run(r, input(), (actor) =>
      Effect.gen(function* lost() {
        yield* send(actor, { type: "TRIGGER" });
        const end = yield* waitFor(actor, (state) => state.matches("cleaned"), {
          timeout: "2 seconds",
        });
        assert.isTrue(end.context.silent);
        assert.strictEqual(end.context.activeCount, 0);
        assert.notInclude(r.calls, "send");
      }),
    );
  });

  it.effect("renews the token every interval and stops at the chain cap", () => {
    const r = rig();
    return run(r, input({ maxRenewals: 2 }), (actor) =>
      Effect.gen(function* renew() {
        yield* send(actor, { type: "TRIGGER" });
        yield* waitFor(actor, (state) => state.matches("open"), { timeout: "2 seconds" });
        for (const count of [1, 2]) {
          yield* TestClock.adjust("10 minutes");
          yield* waitFor(actor, (state) => state.context.renewals === count, {
            timeout: "2 seconds",
          });
        }
        yield* TestClock.adjust("10 minutes");
        const end = yield* waitFor(actor, (state) => state.matches("cleaned"), {
          timeout: "2 seconds",
        });
        assert.strictEqual(r.calls.filter((name) => name === "renew").length, 2);
        assert.strictEqual(end.context.error, "token_chain_expired");
        assert.strictEqual(end.context.terminalStatus, "failed");
      }),
    );
  });

  it.effect("ends the delivery when a renewal fails for good", () => {
    const r = rig({ renewFatal: true });
    return run(r, input(), (actor) =>
      Effect.gen(function* fatal() {
        yield* send(actor, { type: "TRIGGER" });
        yield* waitFor(actor, (state) => state.matches("open"), { timeout: "2 seconds" });
        yield* TestClock.adjust("10 minutes");
        const end = yield* waitFor(actor, (state) => state.matches("cleaned"), {
          timeout: "2 seconds",
        });
        assert.strictEqual(end.context.error, "token chain over");
      }),
    );
  });

  it.effect("retries the token removal, then abandons the row instead of hanging", () => {
    const r = rig({ deleteFails: true });
    return run(r, input(), (actor) =>
      Effect.gen(function* stuck() {
        yield* send(actor, { type: "TRIGGER" });
        yield* waitFor(actor, (state) => state.matches("open"), { timeout: "2 seconds" });
        r.finish("failed");
        yield* waitFor(actor, (state) => state.matches("terminal"), { timeout: "2 seconds" });
        yield* quiet;
        // Still trying: the pauses run on the test clock.
        assert.isTrue(actor.getSnapshot().matches("terminal"));
        yield* TestClock.adjust("500 millis");
        yield* TestClock.adjust("500 millis");
        yield* TestClock.adjust("500 millis");
        const end = yield* waitFor(actor, (state) => state.matches("abandoned"), {
          timeout: "2 seconds",
        });
        assert.strictEqual(r.calls.filter((name) => name === "delete").length, 4);
        assert.strictEqual(end.context.tokenFile, "0600");
        assert.strictEqual(end.context.error, "locked");
        assert.strictEqual(end.status, "done");
      }),
    );
  });

  it.effect("binds the token to the canonical draft id, not to the URL reference", () => {
    const r = rig();
    return run(r, input({ ref: "my-slug", draftId: "d-canonical" }), (actor) =>
      Effect.gen(function* slug() {
        yield* send(actor, { type: "TRIGGER" });
        yield* waitFor(actor, (state) => state.matches("open"), { timeout: "2 seconds" });
        const end = actor.getSnapshot();
        assert.strictEqual(end.context.tokenDraft, "d-canonical");
        assert.strictEqual(end.context.ref, "my-slug");
        r.finish("done");
        yield* waitFor(actor, (state) => state.matches("cleaned"), { timeout: "2 seconds" });
      }),
    );
  });

  it.effect("fails a token that binds to another draft than the canonical one", () => {
    const r = rig({ mintDraft: "other-draft" });
    return run(r, input({ ref: "my-slug", draftId: "d-canonical" }), (actor) =>
      Effect.gen(function* mismatch() {
        yield* send(actor, { type: "TRIGGER" });
        const end = yield* waitFor(actor, (state) => state.matches("cleaned"), {
          timeout: "2 seconds",
        });
        assert.strictEqual(end.context.error, "token_binding_mismatch");
        assert.notInclude(r.calls, "send");
      }),
    );
  });

  it.effect("rejects recovered open rows that lack a fact of a live turn", () => {
    const bad = [
      { runtimeMode: "full-access" },
      { tokenMinted: false },
      { tokenFile: "loose" as const },
      { threadId: "" },
    ];
    return Effect.forEach(
      bad,
      (change) => {
        const r = rig();
        return run(r, input(), (actor) =>
          Effect.gen(function* invalid() {
            yield* send(actor, {
              type: "RECOVER",
              row: {
                threadId: "th1",
                runtimeMode: APPROVAL_REQUIRED,
                tokenMinted: true,
                tokenFile: "0600",
                ledgerWritten: true,
                kvStatus: "delivering",
                terminalStatus: "none",
                ...change,
              },
            });
            yield* send(actor, { type: "SWEEP" });
            const end = yield* waitFor(actor, (state) => state.matches("cleaned"), {
              timeout: "2 seconds",
            });
            assert.strictEqual(end.context.error, "recovery_row_invalid");
            assert.strictEqual(end.context.terminalStatus, "failed");
            assert.strictEqual(end.context.activeCount, 0);
            assert.deepStrictEqual(r.calls, ["settle:failed", "delete"]);
          }),
        );
      },
      { discard: true },
    );
  });

  it.effect("restores the token binding and the active count of a resumed row", () => {
    const r = rig();
    return run(r, input({ ref: "my-slug", draftId: "d-canonical" }), (actor) =>
      Effect.gen(function* restored() {
        yield* send(actor, {
          type: "RECOVER",
          row: {
            threadId: "th1",
            runtimeMode: APPROVAL_REQUIRED,
            tokenMinted: true,
            tokenFile: "0600",
            ledgerWritten: true,
            kvStatus: "delivering",
            terminalStatus: "none",
          },
        });
        yield* send(actor, { type: "SWEEP" });
        const open = yield* waitFor(actor, (state) => state.matches("open"), {
          timeout: "2 seconds",
        });
        assert.strictEqual(open.context.tokenDraft, "d-canonical");
        assert.strictEqual(open.context.tokenThread, "th1");
        assert.strictEqual(open.context.activeCount, 1);
        r.finish("done");
        const end = yield* waitFor(actor, (state) => state.matches("cleaned"), {
          timeout: "2 seconds",
        });
        assert.strictEqual(end.context.activeCount, 0);
      }),
    );
  });

  it.effect("resumes an open row after a restart and cleans a finished one", () => {
    const resume = rig();
    const clean = rig();
    return Effect.gen(function* restart() {
      yield* run(resume, input(), (actor) =>
        Effect.gen(function* resuming() {
          yield* send(actor, {
            type: "RECOVER",
            row: {
              threadId: "th1",
              runtimeMode: APPROVAL_REQUIRED,
              tokenMinted: true,
              tokenFile: "0600",
              ledgerWritten: true,
              kvStatus: "delivering",
              terminalStatus: "none",
            },
          });
          yield* send(actor, { type: "SWEEP" });
          yield* waitFor(actor, (state) => state.matches("open"), { timeout: "2 seconds" });
          assert.deepStrictEqual(resume.calls, ["watch"]);
          resume.finish("done");
          yield* waitFor(actor, (state) => state.matches("cleaned"), { timeout: "2 seconds" });
        }),
      );
      yield* run(clean, input(), (actor) =>
        Effect.gen(function* cleaning() {
          yield* send(actor, {
            type: "RECOVER",
            row: {
              threadId: "th1",
              runtimeMode: APPROVAL_REQUIRED,
              tokenMinted: true,
              tokenFile: "0600",
              ledgerWritten: true,
              kvStatus: "done",
              terminalStatus: "done",
            },
          });
          yield* send(actor, { type: "SWEEP" });
          const end = yield* waitFor(actor, (state) => state.matches("cleaned"), {
            timeout: "2 seconds",
          });
          assert.deepStrictEqual(clean.calls, ["delete"]);
          assert.strictEqual(end.context.tokenFile, "absent");
        }),
      );
    });
  });

  it.effect("rolls an unfinished row back to idle and deletes its token", () => {
    const r = rig();
    return run(r, input(), (actor) =>
      Effect.gen(function* rollback() {
        yield* send(actor, {
          type: "RECOVER",
          row: {
            threadId: "th1",
            runtimeMode: APPROVAL_REQUIRED,
            tokenMinted: true,
            tokenFile: "0600",
            ledgerWritten: true,
            kvStatus: "none",
            terminalStatus: "none",
          },
        });
        yield* send(actor, { type: "SWEEP" });
        yield* quiet;
        const snapshot = actor.getSnapshot();
        assert.isTrue(snapshot.matches("idle"));
        assert.strictEqual(snapshot.context.runtimeMode, "none");
        assert.strictEqual(snapshot.context.tokenMinted, false);
        assert.deepStrictEqual(r.calls, ["delete"]);
      }),
    );
  });
});
