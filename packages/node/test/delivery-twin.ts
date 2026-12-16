/* oxlint-disable executor/no-switch-statement -- the twin mirrors the phases of AgentDelivery.tla one for one */
/**
 * A pure reference model of `AgentDelivery.tla`, written without XState.
 *
 * The model follows the spec action by action. It refines the spec in four
 * places that the machine makes visible:
 *  - `sending` splits into the attempt and a backoff wait (`backoff`);
 *  - `open` splits into the wait and a renewal in flight (`renewing`);
 *  - a failure before the claim ends in `terminal`, or in `settling` when no
 *    thread exists yet;
 *  - the recovery sweep of a terminal row first removes the token, then
 *    reaches `cleaned`;
 *  - a token that will not go ends in `abandoned`, and the ledger row keeps it for the next start.
 */
import type { DeliveryContext, DeliveryStatus, Phase, TokenFile } from "../src/delivery.ts";

export interface Abstract {
  readonly phase: Phase;
  readonly backoff: boolean;
  readonly renewing: boolean;
  readonly runtimeMode: string;
  readonly tokenMinted: boolean;
  readonly tokenFile: TokenFile;
  readonly ledgerWritten: boolean;
  readonly kvStatus: DeliveryContext["kvStatus"];
  readonly retries: number;
  readonly renewals: number;
  readonly activeCount: number;
  readonly terminalStatus: DeliveryContext["terminalStatus"];
  readonly crashCount: number;
  readonly duplicateRejected: boolean;
}

export interface Params {
  readonly eligible: boolean;
  readonly maxRetries: number;
  readonly maxRenewals: number;
}

export interface Step {
  readonly event: Readonly<Record<string, unknown>>;
  readonly to: Abstract;
}

export const INITIAL: Abstract = {
  phase: "idle",
  backoff: false,
  renewing: false,
  runtimeMode: "none",
  tokenMinted: false,
  tokenFile: "absent",
  ledgerWritten: false,
  kvStatus: "none",
  retries: 0,
  renewals: 0,
  activeCount: 0,
  terminalStatus: "none",
  crashCount: 0,
  duplicateRejected: false,
};

export const keyOf = (state: Abstract): string => JSON.stringify(state);
export const eventKey = (event: Readonly<Record<string, unknown>>): string => JSON.stringify(event);

const APPROVAL = "approval-required";

const endWith = (state: Abstract, status: DeliveryStatus, settled: boolean): Abstract => ({
  ...state,
  phase: "terminal",
  backoff: false,
  renewing: false,
  terminalStatus: status,
  kvStatus: settled ? status : state.kvStatus,
  activeCount: settled ? Math.max(0, state.activeCount - 1) : state.activeCount,
});

const failEarly = (state: Abstract, phase: "terminal" | "settling"): Abstract => ({
  ...state,
  phase,
  terminalStatus: "failed",
});

/** Every step the model allows from a state, keyed by the machine event. */
export const steps = (state: Abstract, params: Params): ReadonlyArray<Step> => {
  const out: Array<Step> = [];
  const add = (event: Readonly<Record<string, unknown>>, to: Abstract): void => {
    out.push({ event, to });
  };
  const crashable =
    state.crashCount === 0 &&
    ["launching", "minting", "writing_token", "ledger_write", "kv_write", "sending", "open"]
      .concat(["terminal"])
      .includes(state.phase);
  if (crashable) {
    add(
      { type: "CRASH" },
      { ...state, phase: "recovering", crashCount: 1, backoff: false, renewing: false },
    );
  }
  switch (state.phase) {
    case "idle":
      if (params.eligible) {
        add({ type: "TRIGGER" }, { ...state, phase: "launching" });
      }
      break;
    case "launching":
      add(
        { type: "THREAD_LAUNCHED", threadId: "th1", runtimeMode: APPROVAL },
        { ...state, phase: "minting", runtimeMode: APPROVAL },
      );
      add(
        { type: "THREAD_LAUNCHED", threadId: "th1", runtimeMode: "full-access" },
        failEarly(state, "settling"),
      );
      add({ type: "LAUNCH_FAILED", error: "boom" }, failEarly(state, "settling"));
      break;
    case "minting":
      add(
        { type: "TOKEN_MINTED", draftId: "d1", threadId: "th1" },
        { ...state, phase: "writing_token", tokenMinted: true },
      );
      add({ type: "TOKEN_MINTED", draftId: "d2", threadId: "th1" }, failEarly(state, "terminal"));
      add({ type: "MINT_FAILED", error: "boom" }, failEarly(state, "terminal"));
      break;
    case "writing_token":
      add(
        { type: "TOKEN_WRITTEN", mode: "0600" },
        { ...state, phase: "ledger_write", tokenFile: "0600" },
      );
      add(
        { type: "TOKEN_WRITTEN", mode: "loose" },
        { ...failEarly(state, "terminal"), tokenFile: "loose" },
      );
      add({ type: "WRITE_FAILED", error: "boom" }, failEarly(state, "terminal"));
      break;
    case "ledger_write":
      add({ type: "LEDGER_RECORDED" }, { ...state, phase: "kv_write", ledgerWritten: true });
      add({ type: "LEDGER_FAILED", error: "boom" }, failEarly(state, "terminal"));
      break;
    case "kv_write":
      add(
        { type: "CLAIMED" },
        { ...state, phase: "sending", kvStatus: "delivering", activeCount: 1 },
      );
      add({ type: "CLAIM_LOST" }, failEarly(state, "terminal"));
      add({ type: "LEDGER_FAILED", error: "boom" }, failEarly(state, "terminal"));
      break;
    case "sending":
      add({ type: "DUPLICATE" }, { ...state, duplicateRejected: true });
      if (state.backoff) {
        add({ type: "RETRY_DUE" }, { ...state, backoff: false });
      } else {
        add({ type: "PROMPT_SENT" }, { ...state, phase: "open" });
        if (state.retries < params.maxRetries) {
          add(
            { type: "SEND_FAILED", error: "boom" },
            { ...state, backoff: true, retries: state.retries + 1 },
          );
        } else {
          add({ type: "SEND_FAILED", error: "boom" }, endWith(state, "failed", true));
        }
      }
      break;
    case "open":
      add({ type: "DUPLICATE" }, { ...state, duplicateRejected: true });
      add({ type: "FINISH", status: "done", error: "" }, endWith(state, "done", true));
      add({ type: "FINISH", status: "failed", error: "" }, endWith(state, "failed", true));
      if (state.renewing) {
        add({ type: "RENEWED" }, { ...state, renewing: false, renewals: state.renewals + 1 });
        add({ type: "RENEW_FAILED", fatal: false, error: "boom" }, { ...state, renewing: false });
        add({ type: "RENEW_FAILED", fatal: true, error: "boom" }, endWith(state, "failed", true));
        add({ type: "RENEW_LIMIT" }, endWith(state, "failed", true));
      } else if (state.renewals >= params.maxRenewals) {
        add({ type: "RENEW_DUE" }, endWith(state, "failed", true));
      } else {
        add({ type: "RENEW_DUE" }, { ...state, renewing: true });
      }
      break;
    case "settling":
      add({ type: "CLEANED" }, { ...state, phase: "cleaned" });
      add({ type: "CLEANUP_FAILED", error: "boom" }, { ...state, phase: "abandoned" });
      break;
    case "terminal":
      add({ type: "CLEANED" }, { ...state, phase: "cleaned", tokenFile: "absent" });
      add({ type: "CLEANUP_FAILED", error: "boom" }, { ...state, phase: "abandoned" });
      break;
    case "recovering":
      if (state.terminalStatus !== "none") {
        add({ type: "SWEEP" }, { ...state, phase: "terminal" });
      } else if (state.kvStatus === "delivering") {
        add({ type: "SWEEP" }, { ...state, phase: "open" });
      } else {
        add(
          { type: "SWEEP" },
          {
            ...state,
            phase: "idle",
            runtimeMode: "none",
            tokenMinted: false,
            tokenFile: "absent",
            ledgerWritten: false,
            retries: 0,
            renewals: 0,
          },
        );
      }
      break;
    default:
      break;
  }
  return out;
};

/** The invariants of the spec that read the machine state. */
export const invariantViolations = (state: Abstract, params: Params): ReadonlyArray<string> => {
  const bad: Array<string> = [];
  if (!["none", APPROVAL].includes(state.runtimeMode)) {
    bad.push("runtime mode is not approval-required");
  }
  if (
    [
      "minting",
      "writing_token",
      "ledger_write",
      "kv_write",
      "sending",
      "open",
      "terminal",
    ].includes(state.phase) &&
    state.runtimeMode !== APPROVAL
  ) {
    bad.push("a live phase without approval-required");
  }
  if (state.phase === "cleaned" && state.tokenFile !== "absent") {
    bad.push("token file left after cleanup");
  }
  if (state.activeCount > 1) {
    bad.push("two active deliveries");
  }
  if (state.retries > params.maxRetries || state.renewals > params.maxRenewals) {
    bad.push("a counter passed its bound");
  }
  return bad;
};
