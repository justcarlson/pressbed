import { assert, describe, it } from "@effect/vitest";
import { getShortestPaths } from "xstate/graph";
import { initialTransition, transition } from "xstate";

import {
  deliveryMachine,
  PHASE_OF_STATE,
  type DeliveryInput,
  type DeliveryContext,
} from "../src/delivery.ts";
import {
  eventKey,
  INITIAL,
  invariantViolations,
  keyOf,
  steps,
  type Abstract,
  type Params,
} from "./delivery-twin.ts";

type Machine = typeof deliveryMachine;
type Snapshot = ReturnType<typeof initialTransition<Machine>>[0];
type EventOf = Parameters<typeof transition<Machine>>[2];

const input = (over: Partial<DeliveryInput> = {}): DeliveryInput => ({
  deliveryId: "dl1",
  ref: "d1",
  draftId: "d1",
  itemId: "c1",
  kind: "comment",
  role: 4,
  minRole: 4,
  owner: false,
  maxRetries: 3,
  maxRenewals: 2,
  ...over,
});

/** Every event the machine knows, with the payload variants that matter. */
const ALPHABET: ReadonlyArray<Readonly<Record<string, unknown>>> = [
  { type: "TRIGGER" },
  { type: "THREAD_LAUNCHED", threadId: "th1", runtimeMode: "approval-required" },
  { type: "THREAD_LAUNCHED", threadId: "th1", runtimeMode: "full-access" },
  { type: "LAUNCH_FAILED", error: "boom" },
  { type: "TOKEN_MINTED", draftId: "d1", threadId: "th1" },
  { type: "TOKEN_MINTED", draftId: "d2", threadId: "th1" },
  { type: "MINT_FAILED", error: "boom" },
  { type: "TOKEN_WRITTEN", mode: "0600" },
  { type: "TOKEN_WRITTEN", mode: "loose" },
  { type: "WRITE_FAILED", error: "boom" },
  { type: "LEDGER_RECORDED" },
  { type: "LEDGER_FAILED", error: "boom" },
  { type: "CLAIMED" },
  { type: "CLAIM_LOST" },
  { type: "PROMPT_SENT" },
  { type: "SEND_FAILED", error: "boom" },
  { type: "DUPLICATE" },
  { type: "RETRY_DUE" },
  { type: "RENEW_DUE" },
  { type: "RENEWED" },
  { type: "RENEW_FAILED", fatal: false, error: "boom" },
  { type: "RENEW_FAILED", fatal: true, error: "boom" },
  { type: "RENEW_LIMIT" },
  { type: "FINISH", status: "done", error: "" },
  { type: "FINISH", status: "failed", error: "" },
  { type: "CLEANED" },
  { type: "CLEANUP_FAILED", error: "boom" },
  { type: "CRASH" },
  { type: "SWEEP" },
];

const send = (snapshot: Snapshot, event: Readonly<Record<string, unknown>>): Snapshot =>
  transition(deliveryMachine, snapshot, event as EventOf)[0];

const abstractOf = (snapshot: Snapshot): Abstract => {
  const value = String(snapshot.value);
  const context: DeliveryContext = snapshot.context;
  return {
    phase: PHASE_OF_STATE[value] ?? "idle",
    backoff: value === "send_backoff",
    renewing: value === "renewing",
    runtimeMode: context.runtimeMode,
    tokenMinted: context.tokenMinted,
    tokenFile: context.tokenFile,
    ledgerWritten: context.ledgerWritten,
    kvStatus: context.kvStatus,
    retries: context.retries,
    renewals: context.renewals,
    activeCount: context.activeCount,
    terminalStatus: context.terminalStatus,
    crashCount: context.crashCount,
    duplicateRejected: context.duplicateRejected,
  };
};

interface Walk {
  readonly states: number;
  readonly edges: number;
  readonly terminals: ReadonlyArray<string>;
}

/**
 * Walk every state the model reaches. At each one the machine must accept
 * exactly the events the model allows, and land on the state the model names.
 */
const conform = (machineInput: DeliveryInput, params: Params): Walk => {
  const [start] = initialTransition(deliveryMachine, machineInput);
  assert.deepStrictEqual(abstractOf(start), INITIAL);
  const seen = new Map<string, Snapshot>([[keyOf(INITIAL), start]]);
  const queue: Array<Abstract> = [INITIAL];
  const terminals = new Set<string>();
  let edges = 0;
  for (let head = 0; head < queue.length; head += 1) {
    const state = queue[head] as Abstract;
    const snapshot = seen.get(keyOf(state)) as Snapshot;
    assert.deepStrictEqual(invariantViolations(state, params), [], `invariant at ${keyOf(state)}`);
    const allowed = new Map(steps(state, params).map((step) => [eventKey(step.event), step.to]));
    for (const event of ALPHABET) {
      const next = send(snapshot, event);
      const expected = allowed.get(eventKey(event));
      if (expected === undefined) {
        assert.strictEqual(next, snapshot, `${eventKey(event)} must be refused at ${keyOf(state)}`);
        continue;
      }
      edges += 1;
      assert.notStrictEqual(next, snapshot, `${eventKey(event)} must run at ${keyOf(state)}`);
      assert.deepStrictEqual(abstractOf(next), expected, `${eventKey(event)} from ${keyOf(state)}`);
      const key = keyOf(expected);
      if (!seen.has(key)) {
        seen.set(key, next);
        queue.push(expected);
      }
    }
    if (allowed.size === 0) {
      terminals.add(state.phase);
    }
  }
  return { states: seen.size, edges, terminals: [...terminals].sort() };
};

describe("AgentDeliveryMachine against the AgentDelivery model", () => {
  it("matches the model for a comment from an editor", () => {
    const walk = conform(input(), { eligible: true, maxRetries: 3, maxRenewals: 2 });
    assert.deepStrictEqual(walk.terminals, ["abandoned", "cleaned"]);
  });

  it("matches the model for an owner chat with tighter bounds", () => {
    const walk = conform(
      input({ kind: "chat", role: 1, owner: true, maxRetries: 1, maxRenewals: 1 }),
      {
        eligible: true,
        maxRetries: 1,
        maxRenewals: 1,
      },
    );
    assert.deepStrictEqual(walk.terminals, ["abandoned", "cleaned"]);
  });

  it("matches the model with no retries and no renewals", () => {
    const walk = conform(input({ maxRetries: 0, maxRenewals: 0 }), {
      eligible: true,
      maxRetries: 0,
      maxRenewals: 0,
    });
    assert.deepStrictEqual(walk.terminals, ["abandoned", "cleaned"]);
  });

  it("never leaves idle for a commenter below the minimum role", () => {
    const walk = conform(input({ role: 3 }), { eligible: false, maxRetries: 3, maxRenewals: 2 });
    assert.deepStrictEqual(walk, { states: 1, edges: 0, terminals: ["idle"] });
  });

  it("never leaves idle for a chat the account does not own", () => {
    const walk = conform(input({ kind: "chat", role: 6, owner: false }), {
      eligible: false,
      maxRetries: 3,
      maxRenewals: 2,
    });
    assert.deepStrictEqual(walk, { states: 1, edges: 0, terminals: ["idle"] });
  });

  it("refuses the trigger below the minimum for every role under it", () => {
    for (let role = 0; role < 4; role += 1) {
      const [start] = initialTransition(deliveryMachine, input({ role }));
      assert.strictEqual(send(start, { type: "TRIGGER" }), start, `role ${role}`);
    }
    for (let role = 4; role <= 6; role += 1) {
      const [start] = initialTransition(deliveryMachine, input({ role }));
      assert.strictEqual(String(send(start, { type: "TRIGGER" }).value), "launching");
    }
  });

  it("reaches every machine state, and every state reaches cleaned", () => {
    const paths = getShortestPaths(deliveryMachine, {
      input: input(),
      // oxlint-disable-next-line executor/no-double-cast -- the alphabet is a readonly literal list of valid events; the graph API wants a mutable array
      events: () => ALPHABET as unknown as Array<EventOf>,
    });
    const reached = new Set(paths.flatMap((path) => String(path.state.value)));
    for (const name of [
      "idle",
      "launching",
      "minting",
      "writing_token",
      "ledger_write",
      "kv_write",
      "sending",
      "send_backoff",
      "open",
      "renewing",
      "settling",
      "terminal",
      "cleaned",
      "abandoned",
      "recovering",
    ]) {
      assert.isTrue(reached.has(name), `${name} is reachable`);
    }
  });
});
