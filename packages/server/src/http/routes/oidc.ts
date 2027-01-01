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
import { renderNotice } from "../../ui/document.ts";
import { pageReply } from "../../ui/reply.ts";
import { themeOf } from "../../ui/session.ts";
import { readControlBody } from "../body.ts";
import { empty } from "../context.ts";
import type { Ctx, Early, Reply } from "../context.ts";
import { parseQs } from "@pressbed/themes/pyurl";
import { json, queryValues } from "../reply.ts";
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
import { brandOf, rateAllowed, startSession, webTheme } from "./auth.ts";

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
  `${ctx.baseUrl.replace(/\/+$/u, "")}/auth/oidc/callback`;

/** The first value of a query field, like `(query.get(key) or [""])[0]`. */
const firstValue = (query: Record<string, Array<string>>, key: string): string =>
  query[key]?.[0] ?? "";

/** The last value of every query field. */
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
    const page = yield* renderNotice(
      ctx.baseUrl,
      themeOf(webTheme(ctx)),
      {
        title: "Sign-in failed",
        body: "Pressbed cannot sign you in with this account.",
        backLabel: "Back to sign-in",
      },
      brandOf(ctx),
    );
    return pageReply(403, page, { web: true, cookie: clearOidcCookies(ctx) });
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
      const page = yield* renderNotice(
        ctx.baseUrl,
        themeOf(webTheme(ctx)),
        {
          title: "Sign-in is unavailable",
          body: "Pressbed cannot reach the identity provider. Try again later.",
          backLabel: "Back to sign-in",
        },
        brandOf(ctx),
      );
      return pageReply(502, page, { web: true });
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
    const query = queryValues(ctx.query);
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
    const policy = config.auth.policy;
    const source = policy.personal ? ("email" in claims ? claims : info) : merged;
    const verified = email !== null && source["email_verified"] === true;
    const subject = String(claims["sub"]);
    const linked =
      !policy.personal && verified && email !== null && config.auth.linkEmails.has(email);
    const known = linked ? undefined : yield* store.principal(client.issuer, subject);
    const facts = { issuer: client.issuer, subject, email, emailVerified: verified, groups };
    const access =
      policy.personal === undefined
        ? undefined
        : yield* policy.subjectAccess(facts, known?.["grantId"] !== undefined);
    const resolved = policy.personal === undefined ? policy.resolve(facts) : (access ?? null);
    if (access !== undefined && known !== undefined && known["accountId"] !== access.accountId) {
      return yield* oidcDenied(ctx, "account_mismatch", { subject });
    }
    if (resolved === null && !linked) {
      if (known?.["grantId"] !== undefined) {
        yield* store.revokePrincipalSessions(client.issuer, { subject, revokeDelegation: true });
      }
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
    const rawKnownAccountId =
      typeof known?.["accountId"] === "string" ? known["accountId"] : undefined;
    const revokedLocalLink = !linked && rawKnownAccountId === "local";
    const knownAccountId = revokedLocalLink ? undefined : rawKnownAccountId;
    const account = linked
      ? yield* store.account("local")
      : yield* store.ensureAccount(
          access?.accountId ?? knownAccountId ?? Oidc.oidcAccountId(client.issuer, subject),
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
      grantId: access?.grantId,
      delegatedGrant: access?.delegatedGrant,
    });
    if (principal?.["accountId"] !== account["accountId"]) {
      return yield* oidcDenied(ctx, "account_mismatch", { subject });
    }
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
      revokeDelegation: ctx.shared.config.auth.policy.personal !== undefined,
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
