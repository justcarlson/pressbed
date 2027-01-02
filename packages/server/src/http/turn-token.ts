/**
 * The turn token: a short-lived, signed credential that one agent turn carries instead of any key.
 *
 * A node (an agent machine) holds a `node` key. For each turn it asks `POST /api/a/<ref>/turn-token`
 * for a token that is bound to one draft and one agent thread, and hands only that token to the
 * thread. The token lives at most 15 minutes. A node renews it for as long as the turn runs, but
 * the chain of renewals ends at a hard cap of 24 hours after the first one.
 *
 * Nothing is stored: the token is an HMAC-signed value under the `turn-token` purpose key, so a
 * restart or a replica verifies it without a table. The signature proves a node minted it, the
 * claims prove what it may do, and `scope.ts` plus the cartridge host judge the rest.
 */
import { Schemas } from "@pressbed/core";
import { DRAFT_ID_RE, readSigned, signedValue } from "./security.ts";

/** The purpose key that signs turn tokens. */
export const TURN_PURPOSE = "turn-token";
/** A turn token lives 15 minutes. */
export const TURN_TTL_SECONDS = 900;
/** A chain of renewals ends 24 hours after its first token. */
export const TURN_HARD_CAP_SECONDS = 86_400;
/** The label that `t` carries, so no other signed value passes for a turn token. */
const TURN_KIND = "turn";

export interface TurnClaims {
  readonly grantId?: string | undefined;
  readonly accountId: string;
  readonly draftId: string;
  readonly threadId: string;
  /** Seconds since the epoch when this token stops working. */
  readonly exp: number;
  /** Seconds since the epoch when the whole renewal chain stops. */
  readonly cap: number;
}

export interface MintedTurnToken {
  readonly token: string;
  readonly expiresAt: number;
}

export interface MintInput {
  readonly grantId?: string | undefined;
  readonly accountId: string;
  readonly draftId: string;
  readonly threadId: string;
  /** When the first token of this chain was minted. A first token passes `now`. */
  readonly chainStart: number;
}

/** Why a mint was refused. */
export type MintRefusal = "expired" | "future" | "thread" | "draft";

/** True for an agent thread id that a token may bind. */
export const isTurnThread = (value: unknown): value is string =>
  typeof value === "string" && Schemas.TURN_THREAD_RE.test(value);

/**
 * Whether the caller may ask for a turn token on this artifact view (the `artifact` of
 * `artifact_get`). A token lets an agent write on the draft, so only the draft's owner or an
 * editor may ask. A viewer, commenter or interactor may not.
 */
export const mayMintTurn = (view: Readonly<Record<string, unknown>>): boolean =>
  view["role"] === "owner" || view["role"] === "editor";

/** Check what a mint may carry. The chain start must be in the last 24 hours and not ahead of now. */
export const refuseMint = (input: MintInput, now: number): MintRefusal | undefined => {
  if (!isTurnThread(input.threadId)) {
    return "thread";
  }
  if (!DRAFT_ID_RE.test(input.draftId)) {
    return "draft";
  }
  if (!Number.isInteger(input.chainStart) || input.chainStart > now) {
    return "future";
  }
  return now >= input.chainStart + TURN_HARD_CAP_SECONDS ? "expired" : undefined;
};

/** Sign a token. `refuseMint` has already passed. The token never outlives the chain's cap. */
export const mintTurnToken = (key: string, input: MintInput, now: number): MintedTurnToken => {
  const cap = input.chainStart + TURN_HARD_CAP_SECONDS;
  const exp = Math.min(now + TURN_TTL_SECONDS, cap);
  const token = signedValue(
    {
      t: TURN_KIND,
      grantId: input.grantId,
      accountId: input.accountId,
      draftId: input.draftId,
      threadId: input.threadId,
      cap,
      exp,
      expires: exp,
    },
    key,
  );
  return { token, expiresAt: exp };
};

/**
 * The claims of a valid token, or `undefined`. A token passes when the signature holds, the kind is
 * `turn`, every claim has its shape, `exp` equals `expires`, and neither `exp` nor `cap` is past.
 */
export const readTurnToken = (token: string, key: string, now: number): TurnClaims | undefined => {
  const claims = readSigned(token, key, now);
  if (claims === undefined || claims["t"] !== TURN_KIND) {
    return undefined;
  }
  const { accountId, draftId, threadId, exp, cap } = claims;
  if (
    typeof accountId !== "string" ||
    accountId === "" ||
    typeof draftId !== "string" ||
    !DRAFT_ID_RE.test(draftId) ||
    !isTurnThread(threadId) ||
    typeof exp !== "number" ||
    !Number.isInteger(exp) ||
    exp !== claims["expires"] ||
    typeof cap !== "number" ||
    !Number.isInteger(cap)
  ) {
    return undefined;
  }
  return now < exp && now < cap && exp <= cap
    ? {
        accountId,
        draftId,
        threadId,
        exp,
        cap,
        ...(typeof claims["grantId"] === "string" ? { grantId: claims["grantId"] } : {}),
      }
    : undefined;
};
