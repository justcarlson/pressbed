/**
 * The gate of a state-changing browser-origin route (`POST`, `PUT`, `PATCH`, `DELETE`).
 *
 * A Bearer key passes through `apiIdentity`: the key's scope is enforced there, a passive identity
 * is refused, and no CSRF header is needed because a cross-site page cannot set `Authorization`.
 *
 * A browser session needs every one of these, so a stolen cookie or a cross-site form never
 * writes:
 *
 * - a `Host` that names this server (`421` when it does not; `X-Forwarded-Host` counts only from
 *   a trusted loopback proxy);
 * - `X-Pressbed: 1`, a header a plain HTML form cannot send;
 * - `Sec-Fetch-Site: same-origin`;
 * - an `Origin` that equals the request origin (a missing or foreign one is refused);
 * - an `X-CSRF-Token` that matches the signed session;
 * - `Content-Type: application/json` when the request has a body or names a type (`415` otherwise).
 *
 * A passive Tailscale identity is a read-only header identity and never mutates.
 */
import { Effect } from "effect";
import type { StoreError } from "../store/errors.ts";
import type { Doc } from "../store/util.ts";
import type { Ctx, Early } from "./context.ts";
import { failJson, urlOrigin } from "./reply.ts";
import { apiIdentity, session } from "./session.ts";

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** True for a method that changes state. */
export const isMutation = (method: string): boolean => MUTATING.has(method);

const BEARER_RE = /^Bearer\s+\S+$/i;
const JSON_TYPE_RE = /^application\/json\s*(?:;.*)?$/i;

/** `host[:port]` of an origin or URL, lower case, or `undefined`. */
const authorityOf = (url: string): string | undefined => {
  const match = /^[A-Za-z][A-Za-z0-9+.-]*:\/\/([^/?#]*)/.exec(url);
  const value = match?.[1]?.trim().toLowerCase();
  return value === undefined || value === "" ? undefined : value;
};

/**
 * The hosts this server answers to: the configured base URL, the origin of this request's own base
 * URL (derived on a trusted proxy, else the bound address) and the bound address. The set is never
 * empty, so a browser write always meets the `421` guard, with or without `--base-url`.
 */
const expectedHosts = (ctx: Ctx): ReadonlySet<string> => {
  const { config } = ctx.shared;
  const hosts = new Set<string>();
  for (const url of [config.baseUrl, ctx.baseUrl, ctx.listener.baseUrl ?? ""]) {
    const authority = authorityOf(url);
    if (authority !== undefined) {
      hosts.add(authority);
    }
  }
  return hosts;
};

/**
 * The host the client asked for. Only a loopback proxy that is trusted to forward may carry it in
 * `X-Forwarded-Host`; a direct caller cannot pick its own host that way.
 */
const requestedHost = (ctx: Ctx): string | undefined => {
  const forwarded =
    ctx.fromLoopback && ctx.listener.trustTailscale ? ctx.header("X-Forwarded-Host") : undefined;
  const value = (forwarded ?? ctx.header("Host"))?.trim().toLowerCase();
  return value === undefined || value === "" ? undefined : value;
};

const hasBody = (ctx: Ctx): boolean => {
  const length = ctx.header("Content-Length");
  return (
    (length !== undefined && length.trim() !== "" && length.trim() !== "0") ||
    ctx.header("Transfer-Encoding") !== undefined
  );
};

const browserGate = (ctx: Ctx): Effect.Effect<void, Early> =>
  Effect.gen(function* () {
    const host = requestedHost(ctx);
    if (host === undefined || !expectedHosts(ctx).has(host)) {
      return yield* failJson(421, "This request names a host that this server does not serve.");
    }
    if (ctx.header("X-Pressbed") !== "1") {
      return yield* failJson(403, "A browser write needs the X-Pressbed: 1 header.");
    }
    if (ctx.header("Sec-Fetch-Site") !== "same-origin") {
      return yield* failJson(403, "A browser write must come from the same origin.");
    }
    const origin = ctx.header("Origin");
    if (origin === undefined || origin === "" || origin !== urlOrigin(ctx.baseUrl)) {
      return yield* failJson(403, "A browser write needs an Origin that matches this server.");
    }
    // A body needs a JSON type, and so does any request that names a type: a form or text type is
    // refused even when the body is empty, because a plain form can send it cross-site.
    const contentType = ctx.header("Content-Type");
    if (contentType === undefined ? hasBody(ctx) : !JSON_TYPE_RE.test(contentType)) {
      return yield* failJson(415, "A browser write must send Content-Type: application/json.");
    }
  });

/**
 * The identity that may change state on this request, or an early reply. The identity has no
 * roles yet; the caller adds them with `withRoles`, as it does for a read.
 */
export const requireMutation = (ctx: Ctx): Effect.Effect<Doc, Early | StoreError> =>
  Effect.gen(function* () {
    const bearer = BEARER_RE.test((ctx.header("Authorization") ?? "").trim());
    if (!bearer) {
      // No signed session (a passive Tailscale header is not one) is a missing sign-in.
      if ((yield* session(ctx)) === undefined) {
        return yield* failJson(401, "Missing or invalid API token.");
      }
      yield* browserGate(ctx);
    }
    const identity = yield* apiIdentity(ctx);
    if (identity === undefined) {
      // A live session that fails here has no matching CSRF token. A bad Bearer key is a 401.
      return bearer
        ? yield* failJson(401, "Missing or invalid API token.")
        : yield* failJson(403, "A browser write needs a valid CSRF token.");
    }
    if (identity["passive"] === true || identity["authMethod"] === "tailscale_header") {
      return yield* failJson(403, "A passive Tailscale identity cannot change anything.");
    }
    return identity;
  });
