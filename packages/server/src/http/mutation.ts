/**
 * The gate of a state-changing browser-origin route (`POST`, `PUT`, `PATCH`, `DELETE`).
 *
 * A Bearer key passes through `apiIdentity`: the key's scope is enforced there, a passive identity
 * is refused, and no CSRF header is needed because a cross-site page cannot set `Authorization`.
 *
 * A browser session needs every one of these, so a stolen cookie or a cross-site form never
 * writes:
 *
 * - a `Host` that names this server (`421` when it does not, if a base URL is configured);
 * - `X-Pressbed: 1`, a header a plain HTML form cannot send;
 * - `Sec-Fetch-Site: same-origin`;
 * - an `Origin` that equals the request origin (a missing or foreign one is refused);
 * - an `X-CSRF-Token` that matches the signed session;
 * - `Content-Type: application/json` when the request has a body (`415` otherwise).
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
 * The hosts this server answers to. With no configured base URL there is nothing to compare, so
 * the check is off (`undefined`); a deployment that sets one gets the `421` guard.
 */
const expectedHosts = (ctx: Ctx): ReadonlySet<string> | undefined => {
  const { config } = ctx.shared;
  const hosts = new Set<string>();
  if (config.baseUrl !== "") {
    const configured = authorityOf(config.baseUrl);
    if (configured !== undefined) {
      hosts.add(configured);
    }
  }
  if (config.autoBaseUrl) {
    const derived = authorityOf(ctx.baseUrl);
    if (derived !== undefined) {
      hosts.add(derived);
    }
  }
  if (hosts.size === 0) {
    return undefined;
  }
  // The bound address stays reachable for a direct caller and the local health check.
  const bound = authorityOf(ctx.listener.baseUrl ?? "");
  if (bound !== undefined) {
    hosts.add(bound);
  }
  return hosts;
};

/** The host the client asked for. A loopback proxy may carry it in `X-Forwarded-Host`. */
const requestedHost = (ctx: Ctx): string | undefined => {
  const forwarded = ctx.fromLoopback ? ctx.header("X-Forwarded-Host") : undefined;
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
    const hosts = expectedHosts(ctx);
    if (hosts !== undefined) {
      const host = requestedHost(ctx);
      if (host === undefined || !hosts.has(host)) {
        return yield* failJson(421, "This request names a host that this server does not serve.");
      }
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
    if (hasBody(ctx) && !JSON_TYPE_RE.test(ctx.header("Content-Type") ?? "")) {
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
