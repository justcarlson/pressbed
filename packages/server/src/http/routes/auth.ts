/**
 * Sign-in, sessions and sign-out of the web pages.
 *
 * Port of `start_session`, `sign_in_page`, the `/auth/sign-in` branches of `management_web`,
 * `rate_allowed` and `web_theme` in `tailplan_server.py`.
 */
import { Brand, Schemas } from "@pressbed/core";
import { Effect } from "effect";
import { randomBytes } from "node:crypto";
import type { StoreError } from "../../store/errors.ts";
import type { Doc } from "../../store/util.ts";
import { asString, truthy } from "../../store/util.ts";
import { scopeMaySignIn } from "../scope.ts";
import { renderSignIn } from "../../ui/document.ts";
import { pageReply } from "../../ui/reply.ts";
import { themeOf } from "../../ui/session.ts";
import { stop } from "../context.ts";
import type { Ctx, Early, Reply } from "../context.ts";
import { jsonError, rateLimited, redirect, unauthorized } from "../reply.ts";
import { DASHBOARD_THEMES, readSigned, safeNextPath, signedValue } from "../security.ts";
import {
  auditEvent,
  cookieHeader,
  cookieValue,
  expiredSessionCookies,
  hostCookieApplies,
  loginAllowed,
  nowSeconds,
  sessionCookieName,
  tailscaleIdentity,
  tailscaleLogin,
  validForm,
  viewCookieHeader,
  withRoles,
} from "../session.ts";
import { readControlBody } from "../body.ts";

const { TAILSCALE_LOGIN_RE } = Schemas;

/** Python's `tailplan_login` and `tailplan_theme` cookie names are not renamed. */
export const LOGIN_COOKIE = "tailplan_login";
export const THEME_COOKIE = "tailplan_theme";

const LOGIN_TTL = 600;

/** `secrets.token_hex(bytes)`. */
const tokenHex = (size: number): string => randomBytes(size).toString("hex");

/** The dashboard theme from the theme cookie, or `system` (`web_theme`). */
/** The operator's site title and accent palette, for the page head and the shell. */
export const brandOf = (ctx: Ctx): { readonly siteTitle: string; readonly palette: string } => ({
  siteTitle: ctx.shared.config.siteTitle,
  palette: ctx.shared.config.accentPalette,
});

export const webTheme = (ctx: Ctx): string => {
  const theme = cookieValue(ctx, THEME_COOKIE);
  return (DASHBOARD_THEMES as ReadonlyArray<string>).includes(theme) ? theme : "system";
};

/** `rate_allowed`: count one request. Stops the route with a 429 when the source waits. */
export const rateAllowed = (
  ctx: Ctx,
  key: string,
  maximum: number,
  window = 60,
): Effect.Effect<void, Early> =>
  Effect.gen(function* () {
    const wait = yield* ctx.shared.rateLimiter.allow(key, maximum, window);
    if (wait > 0) {
      return yield* stop(rateLimited(wait));
    }
  });

export interface SessionOptions {
  readonly extraCookies?: ReadonlyArray<string>;
  readonly issuer?: string | null;
  readonly subject?: string | null;
  readonly idpSessionId?: string | null;
  readonly epoch?: number;
}

/** Store a revocable session, set its cookie, and send the browser to `nextPath` (`start_session`). */
export const startSession = (
  ctx: Ctx,
  identity: Doc,
  method: string,
  nextPath: unknown,
  options: SessionOptions = {},
): Effect.Effect<Reply, StoreError> =>
  Effect.gen(function* () {
    const { store, config } = ctx.shared;
    const ttl = config.auth.sessionTtl;
    const csrf = tokenHex(24);
    const epoch = options.epoch ?? 0;
    const apiKeyId = method === "api_key" ? identity["apiKeyId"] : undefined;
    const sessionId = yield* store.createSession({
      accountId: String(identity["accountId"]),
      authMethod: method,
      csrf,
      ttl,
      issuer: options.issuer ?? null,
      subject: options.subject ?? null,
      idpSessionId: options.idpSessionId ?? null,
      apiKeyId: typeof apiKeyId === "string" ? apiKeyId : null,
      epoch,
    });
    const cookieFields: Doc = {};
    for (const key of ["accountId", "apiKeyId", "login"] as const) {
      if (key in identity) {
        cookieFields[key] = identity[key];
      }
    }
    const value: Doc = {
      ...cookieFields,
      csrf,
      sid: sessionId,
      epoch,
      expires: nowSeconds() + ttl,
    };
    const roles = yield* withRoles(ctx, identity);
    yield* auditEvent(ctx, "auth.login", roles, "account", String(identity["accountId"]), {
      detail: { method },
    });
    return redirect(ctx, safeNextPath(nextPath), [
      cookieHeader(ctx, sessionCookieName(ctx), signedValue(value, ctx.shared.sessionSecret), ttl),
      ...expiredSessionCookies(ctx, sessionCookieName(ctx)),
      ...(options.extraCookies ?? []),
    ]);
  });

/** `GET /auth/sign-in`: the login page, with a signed CSRF cookie (`sign_in_page`). */
export const signInPage = (ctx: Ctx, nextPath: unknown = "/dashboard"): Effect.Effect<Reply> =>
  Effect.gen(function* () {
    const { auth } = ctx.shared.config;
    const state = { csrf: tokenHex(24), expires: nowSeconds() + LOGIN_TTL };
    const cookie = cookieHeader(
      ctx,
      LOGIN_COOKIE,
      signedValue(state, ctx.shared.sessionSecret),
      LOGIN_TTL,
    );
    const identity = tailscaleLogin(ctx);
    const offerTailscale =
      identity !== undefined &&
      TAILSCALE_LOGIN_RE.test(identity.login.trim().toLowerCase()) &&
      loginAllowed(ctx, identity.login) &&
      auth.modes.includes("tailscale");
    // Static markup only: no script, no state, so the page keeps `script-src 'none'`.
    const page = yield* renderSignIn(
      ctx.baseUrl,
      themeOf(webTheme(ctx)),
      {
        csrf: state.csrf,
        next: safeNextPath(nextPath),
        tailscale: offerTailscale,
        apiKey: auth.modes.includes("api_key"),
        oidc: auth.modes.includes("oidc") && ctx.shared.oidc !== undefined,
      },
      brandOf(ctx),
    );
    return pageReply(200, page, { web: true, cookie });
  });

const forbidden = (error: string): Effect.Effect<never, Early> => stop(jsonError(403, error));

/** `POST /auth/sign-in`: an API key or the Tailscale login starts a session. */
export const signIn = (ctx: Ctx): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const { store, config } = ctx.shared;
    const { auth } = config;
    yield* rateAllowed(ctx, `login:${ctx.sourceIp}`, 20);
    const payload = yield* readControlBody(ctx);
    const state = readSigned(cookieValue(ctx, LOGIN_COOKIE), ctx.shared.sessionSecret);
    if (!validForm(ctx, payload, state)) {
      return yield* forbidden("Sign-in expired. Reload and retry.");
    }
    const login = payload["method"] === "tailscale" ? tailscaleLogin(ctx) : undefined;
    let identity: Doc | undefined;
    let methodName: string;
    if (login !== undefined) {
      if (!loginAllowed(ctx, login.login) || !auth.modes.includes("tailscale")) {
        return yield* forbidden("Forbidden");
      }
      identity = yield* tailscaleIdentity(ctx, login.login, login.name);
      if (identity === undefined) {
        return yield* forbidden("Forbidden");
      }
      methodName = "tailscale";
    } else {
      if (!auth.modes.includes("api_key")) {
        return yield* forbidden("API key sign-in is off.");
      }
      const token = payload["token"];
      identity =
        typeof token === "string"
          ? yield* store.authenticate(
              token,
              ctx.shared.token,
              !(yield* ctx.shared.writeFence.isReadOnly),
            )
          : undefined;
      methodName =
        identity !== undefined && identity["apiKeyId"] === "bootstrap" ? "bootstrap" : "api_key";
      if (identity !== undefined && !scopeMaySignIn(asString(identity["apiKeyScope"]))) {
        yield* auditEvent(ctx, "auth.denied", null, null, null, {
          outcome: "denied",
          detail: { method: "api_key", reason: "key_scope" },
        });
        return yield* forbidden("This API key cannot sign in to the web.");
      }
      if (identity !== undefined && truthy(identity["apiKeyExpiresAt"])) {
        yield* auditEvent(ctx, "auth.denied", null, null, null, {
          outcome: "denied",
          detail: { method: "api_key" },
        });
        return yield* forbidden(
          "Expiring CLI keys cannot sign in to the web. " +
            "Sign in with single sign-on, Tailscale, or a named API key.",
        );
      }
    }
    if (identity === undefined || (auth.policy.personal && !(yield* withRoles(ctx, identity)))) {
      yield* auditEvent(ctx, "auth.denied", null, null, null, {
        outcome: "denied",
        detail: { method: "api_key" },
      });
      return yield* stop(unauthorized());
    }
    return yield* startSession(ctx, identity, methodName, payload["next"]);
  });

/** `POST /auth/sign-out`: revoke the session and clear every browser cookie. */
export const signOut = (ctx: Ctx, session: Doc): Effect.Effect<Reply, StoreError> =>
  Effect.gen(function* () {
    const sid = session["sid"];
    if (truthy(sid) && typeof sid === "string") {
      yield* ctx.shared.store.revokeSession(sid);
    }
    const accountId = String(session["accountId"]);
    yield* auditEvent(ctx, "auth.logout", session, "account", accountId, {
      detail: { method: "sign-out" },
    });
    return redirect(ctx, "/", [
      cookieHeader(ctx, Brand.SESSION_COOKIE, "", 0),
      cookieHeader(ctx, Brand.LEGACY_SESSION_COOKIE, "", 0),
      ...(hostCookieApplies(ctx) ? [cookieHeader(ctx, Brand.HOST_SESSION_COOKIE, "", 0)] : []),
      viewCookieHeader(ctx, "", 0),
      viewCookieHeader(ctx, "", 0, true),
    ]);
  });
