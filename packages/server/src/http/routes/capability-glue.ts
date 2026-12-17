/**
 * Shared glue between the HTTP artifact projection (`artifacts.ts`) and the MCP tool surface
 * (`mcp.ts`): one rate-limit key, audit event name, caller assembly and failure mapping, plus the
 * typed message reader that `cartridges.ts` uses when it narrows a failure.
 */
import { Effect } from "effect";
import type { HostCaller } from "../../cartridges.ts";
import type { Ctx } from "../context.ts";

/** The audit event name of a capability: `artifact_put` becomes `artifact.put`. */
export const artifactEventName = (name: string): string =>
  `artifact.${name.replace(/^artifact_/, "")}`;

/** The rate-limit key shared by artifact writes and MCP cartridge tool calls. */
export const artifactRateLimitKey = (accountId: string): string => `artifact:${accountId}`;

/** One rate-limit check for an artifact write. `0` means allowed; else the seconds to wait. */
export const artifactRateLimit = (ctx: Ctx, accountId: string): Effect.Effect<number> =>
  ctx.shared.rateLimiter.allow(
    artifactRateLimitKey(accountId),
    ctx.shared.config.uploadKeyLimit * 20,
    60,
  );

/** The caller a cartridge sees, assembled from an authenticated identity and its key scope. */
export const hostCallerOf = (caller: {
  readonly identity: HostCaller["identity"];
  readonly thread: string | undefined;
  readonly scope: HostCaller["scope"];
  readonly boundDraftId: string | undefined;
  readonly passive?: boolean | undefined;
}): HostCaller => ({
  identity: caller.identity,
  thread: caller.thread,
  scope: caller.scope,
  boundDraftId: caller.boundDraftId,
  ...(caller.passive === undefined ? {} : { passive: caller.passive }),
});

/** Read a typed failure's message without treating the failure value as unknown. */
export const messageOf = (failure: { readonly message: string }): string => failure.message;

export interface FailureDetails {
  readonly status: number;
  readonly body: Readonly<Record<string, unknown>>;
  readonly message: string;
}

/** A failure reply as status, body and message, with the MCP fallback for a missing message. */
export const failureDetailsOf = (failure: {
  readonly status: number;
  readonly body: Readonly<Record<string, unknown>>;
}): FailureDetails => {
  const value = failure.body["error"];
  return {
    status: failure.status,
    body: failure.body,
    message: typeof value === "string" ? value : "Request failed.",
  };
};
