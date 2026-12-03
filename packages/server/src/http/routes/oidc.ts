/**
 * Single sign-on routes: start, callback and back-channel logout.
 *
 * Port of `oidc_request`, `oidc_redirect_uri`, `oidc_start`, `oidc_denied`, `oidc_callback` and
 * `oidc_backchannel_logout` in `tailplan_server.py`.
 */
import { Brand, Oidc, Schemas } from "@pressbed/core";
import { Effect, Result } from "effect";
import { StorageError } from "../../store/errors.ts";
import type { StoreError } from "../../store/errors.ts";
import { cleanText, tokenUrlsafe, truthy } from "../../store/util.ts";
import type { Doc } from "../../store/util.ts";
import { esc, rstripSlash } from "../../web/pyx.ts";
import { webPage } from "../../web/page.ts";
import { readControlBody } from "../body.ts";
import { empty } from "../context.ts";
import type { Ctx, Early, Reply } from "../context.ts";
import { parseQs } from "../pyurl.ts";
import { html, json } from "../reply.ts";
import {
  OIDC_FLOW_TTL,
  constantTimeEqual,
  readSigned,
  safeNextPath,
  signedValue,
} from "../security.ts";
import {
  auditEvent,
  clearOidcCookies,
  cookieValue,
  notFoundReply,
  nowSeconds,
  oidcCookieHeader,
  purposeKey,
} from "../session.ts";
import { rateAllowed, startSession, webTheme } from "./auth.ts";

const { EMAIL_RE } = Schemas;

/** `claim_path`: a claim by dotted path, such as `realm_access.roles`. */
export const claimPath = (claims: Doc, path: string): unknown => {
  let value: unknown = claims;
  for (const part of path.split(".")) {
    if (typeof value !== "object" || value === null || Array.isArray(value) || !(part in value)) {
      return undefined;
    }
    value = (value as Doc)[part];
  }
  return value;
};

export const oidcRedirectUri = (ctx: Ctx): string =>
  `${rstripSlash(ctx.baseUrl)}/auth/oidc/callback`;

/** The first value of a query field, like `(query.get(key) or [""])[0]`. */
const firstValue = (query: Record<string, Array<string>>, key: string): string =>
  query[key]?.[0] ?? "";

/** The last value of every query field. */
const lastValues = (query: Record<string, Array<string>>): Record<string, string> =>
  Object.fromEntries(
    Object.entries(query).map(([key, values]) => [key, values[values.length - 1] ?? ""]),
  );

/** `oidc_denied`: a generic 403 that clears the flow cookies and audits the reason. */
export const oidcDenied = (
  ctx: Ctx,
  reason: string,
  options: { readonly email?: string | null; readonly subject?: string | null } = {},
): Effect.Effect<Reply> =>
  Effect.gen(function* () {
    yield* auditEvent(
      ctx,
      "auth.denied",
      { email: options.email ?? null },
      "principal",
      options.subject ?? null,
      { outcome: "denied", detail: { method: "oidc", reason } },
    );
    const body =
      "<h1>Sign-in failed</h1><p>Pressbed cannot sign you in with this account.</p>" +
      `<p><a href="${esc(rstripSlash(ctx.baseUrl))}/auth/sign-in">Back to sign-in</a></p>`;
    return html(
      403,
      webPage("Sign-in failed", body, ctx.baseUrl, undefined, { theme: webTheme(ctx) }),
      {
        web: true,
        cookie: clearOidcCookies(ctx),
      },
    );
  });

/** `GET /auth/oidc/start`: send the browser to the identity provider. */
const oidcStart = (
  ctx: Ctx,
  client: Oidc.OidcClientApi,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    yield* rateAllowed(ctx, `login:${ctx.sourceIp}`, 20);
    const query = parseQs(ctx.query);
    const flow = {
      state: tokenUrlsafe(24),
      nonce: tokenUrlsafe(24),
      verifier: tokenUrlsafe(48),
      next: safeNextPath(firstValue(query, "next")),
      expires: nowSeconds() + OIDC_FLOW_TTL,
    };
    const located = yield* Effect.result(
      client.authorizationUrl({
        state: flow.state,
        nonce: flow.nonce,
        challenge: Oidc.pkceChallenge(flow.verifier),
        redirectUri: oidcRedirectUri(ctx),
      }),
    );
    if (Result.isFailure(located)) {
      yield* Effect.logWarning(`oidc discovery error: ${located.failure.message}`);
      return html(
        502,
        webPage(
          "Sign-in unavailable",
          "<h1>Sign-in is unavailable</h1>" +
            "<p>Pressbed cannot reach the identity provider. Try again later.</p>",
          ctx.baseUrl,
          undefined,
          { theme: webTheme(ctx) },
        ),
        { web: true },
      );
    }
    return empty(302, [
      ["Location", located.success],
      ["Cache-Control", "no-store"],
      [
        "Set-Cookie",
        oidcCookieHeader(ctx, signedValue(flow, purposeKey(ctx, "oidc-flow")), OIDC_FLOW_TTL),
      ],
      ["Content-Length", "0"],
    ]);
  });

const textClaim = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** `GET /auth/oidc/callback`: check the flow, read the claims, resolve roles and start a session. */
const oidcCallback = (
  ctx: Ctx,
  client: Oidc.OidcClientApi,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const { store, config } = ctx.shared;
    yield* rateAllowed(ctx, `login:${ctx.sourceIp}`, 20);
    const query = lastValues(parseQs(ctx.query));
    const flow = readSigned(
      cookieValue(ctx, Brand.OIDC_COOKIE, Brand.LEGACY_OIDC_COOKIE),
      purposeKey(ctx, "oidc-flow"),
    );
    const state = query["state"] ?? "";
    if (
      flow === undefined ||
      !(["state", "nonce", "verifier", "next"] as const).every(
        (key) => typeof flow[key] === "string",
      ) ||
      !constantTimeEqual(state, String(flow["state"]))
    ) {
      return yield* oidcDenied(ctx, "state");
    }
    const code = query["code"] ?? "";
    if ("error" in query || code === "" || code.length > 4096) {
      return yield* oidcDenied(ctx, "provider_error");
    }
    const exchanged = yield* Effect.result(
      Effect.gen(function* () {
        const tokens = yield* client.exchange(code, String(flow["verifier"]), oidcRedirectUri(ctx));
        const claims: Doc = yield* client.verifyIdToken(tokens["id_token"], String(flow["nonce"]));
        let info: Doc = {};
        const accessToken = tokens["access_token"];
        if (
          // `null` counts as missing, like Python `claim_path(...) is None`.
          ((claimPath(claims, client.groupsClaim) ?? undefined) === undefined ||
            !("email" in claims)) &&
          typeof accessToken === "string"
        ) {
          info = yield* client.userinfo(accessToken, String(claims["sub"]));
        }
        return { claims, info };
      }),
    );
    if (Result.isFailure(exchanged)) {
      yield* Effect.logWarning(`oidc callback error: ${exchanged.failure.message}`);
      return yield* oidcDenied(ctx, "token");
    }
    const { claims, info } = exchanged.success;
    const groups =
      Oidc.groupsFromClaim(claimPath(claims, client.groupsClaim)) ??
      Oidc.groupsFromClaim(claimPath(info, client.groupsClaim)) ??
      [];
    const merged: Doc = { ...info, ...claims };
    const rawEmail = textClaim(merged["email"]);
    const stripped = rawEmail?.trim();
    const email =
      stripped !== undefined && stripped !== "" && EMAIL_RE.test(stripped)
        ? stripped.toLowerCase()
        : null;
    const verified = email !== null && merged["email_verified"] === true;
    const subject = String(claims["sub"]);
    const policy = config.auth.policy;
    const resolved = policy.resolve({ email, emailVerified: verified, groups });
    const linked = verified && email !== null && config.auth.linkEmails.has(email);
    if (resolved === null && !linked) {
      return yield* oidcDenied(ctx, "no_matching_rule", { email, subject });
    }
    const roles = resolved ?? {
      instanceRole: null,
      workspaces: {},
      defaultWorkspace: policy.defaultWorkspace,
    };
    const named = [merged["name"], merged["preferred_username"], email, subject].find(truthy);
    const display = cleanText(named) ?? subject;
    // Principal first: a row for this (issuer, subject) names its account, linked by hand or by an
    // earlier login. Never retain implicit "local" owner access when linkEmails no longer matches.
    const known = linked ? undefined : yield* store.principal(client.issuer, subject);
    const rawKnownAccountId =
      typeof known?.["accountId"] === "string" ? known["accountId"] : undefined;
    const revokedLocalLink = !linked && rawKnownAccountId === "local";
    const knownAccountId = revokedLocalLink ? undefined : rawKnownAccountId;
    const account = linked
      ? yield* store.account("local")
      : yield* store.ensureAccount(
          knownAccountId ?? Oidc.oidcAccountId(client.issuer, subject),
          display,
        );
    if (account === undefined) {
      return yield* new StorageError({ message: "Account is unavailable." });
    }
    const principal = yield* store.upsertPrincipal({
      issuer: client.issuer,
      subject,
      accountId: String(account["accountId"]),
      relinkAccount: linked || revokedLocalLink,
      email,
      emailVerified: verified,
      displayName: display,
      groups,
      instanceRole: linked ? "admin" : roles.instanceRole,
      workspaces: roles.workspaces,
      defaultWorkspace: roles.defaultWorkspace,
    });
    const idpSession = textClaim(claims["sid"]) ?? null;
    return yield* startSession(ctx, { ...account, apiKeyId: "oidc" }, "oidc", flow["next"], {
      extraCookies: clearOidcCookies(ctx),
      issuer: client.issuer,
      subject,
      idpSessionId: idpSession,
      epoch: Number(principal?.["sessionEpoch"] ?? 0),
    });
  });

/** `POST /auth/oidc/backchannel-logout`: revoke the sessions that the provider names. */
const oidcBackchannelLogout = (
  ctx: Ctx,
  client: Oidc.OidcClientApi,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    yield* rateAllowed(ctx, `backchannel:${ctx.sourceIp}`, 60);
    const verified = yield* Effect.result(
      Effect.gen(function* () {
        const payload = yield* readControlBody(ctx);
        return yield* client.verifyLogoutToken(payload["logout_token"]);
      }),
    );
    if (Result.isFailure(verified)) {
      yield* Effect.logWarning(`back-channel logout rejected: ${verified.failure.message}`);
      return json(400, { error: "invalid_request" });
    }
    const claims = verified.success;
    const subject = textClaim(claims["sub"]) ?? null;
    const idpSession = textClaim(claims["sid"]) ?? null;
    const count = yield* ctx.shared.store.revokePrincipalSessions(client.issuer, {
      subject,
      idpSessionId: idpSession,
    });
    yield* auditEvent(ctx, "auth.logout", null, "principal", subject, {
      detail: { method: "backchannel", sessions: count },
    });
    return json(200, { ok: true });
  });

/** `oidc_request`: route one `/auth/oidc/` request. */
export const oidcRequest = (
  ctx: Ctx,
  method: string,
  path: string,
): Effect.Effect<Reply, Early | StoreError> => {
  const client = ctx.shared.oidc;
  if (client === undefined) {
    return Effect.succeed(notFoundReply(ctx));
  }
  if (method === "POST" && path === "/auth/oidc/backchannel-logout") {
    return oidcBackchannelLogout(ctx, client);
  }
  if (!ctx.shared.config.auth.modes.includes("oidc")) {
    return Effect.succeed(notFoundReply(ctx));
  }
  if (method === "GET" && path === "/auth/oidc/start") {
    return oidcStart(ctx, client);
  }
  if (method === "GET" && path === "/auth/oidc/callback") {
    return oidcCallback(ctx, client);
  }
  return Effect.succeed(notFoundReply(ctx));
};
