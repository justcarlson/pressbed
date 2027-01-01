/**
 * Who is asking: sessions, view cookies and tokens, Bearer keys and the Tailscale headers.
 *
 * Port of `Handler.session`, `with_roles`, `view_identity`, `draft_viewer`, `gate_draft`,
 * `passive_tailscale_identity` and the cookie helpers of `tailplan_server.py`.
 */
import { Brand, Schemas } from "@pressbed/core";
import { Clock, Effect, Option } from "effect";
import { draftRole, draftWorkspace, effectiveVisibility } from "../store/rbac.ts";
import { tailscaleAccountId } from "../store/accounts.ts";
import type { Grant, Identity } from "../store/rbac.ts";
import { PermissionDenied } from "../store/errors.ts";
import type { StoreError } from "../store/errors.ts";
import { asString, asStringArray, cleanText } from "../store/util.ts";
import { scopeAllows } from "./scope.ts";
import type { Doc } from "../store/util.ts";
import { notFound } from "../web/home.ts";
import { stop } from "./context.ts";
import type { Ctx, Early, Who } from "./context.ts";
import { parseQs, unquote, unquotePlus } from "@pressbed/themes/pyurl";
import { html, jsonError, prefixOf, signInRedirect, urlOrigin, urlScheme } from "./reply.ts";
import {
  VIEW_TOKEN_TTL,
  constantTimeEqual,
  parseCookieValues,
  parseCookies,
  purposeSecret,
  readSigned,
  signedValue,
} from "./security.ts";
import { TURN_PURPOSE, readTurnToken } from "./turn-token.ts";

const { EMAIL_RE, TAILSCALE_LOGIN_RE } = Schemas;

// --- Small accessors ---------------------------------------------------------------------------

export const str = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

export const nowSeconds = (): number => Math.floor(Date.now() / 1000);

export const asIdentity = (who: Who | undefined): Identity | null =>
  who === undefined ? null : (who as Identity);

const asDoc = (value: unknown): Doc =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Doc) : {};

// --- Cookies and keys --------------------------------------------------------------------------

/** All `Cookie` header lines joined per RFC 9110, or `undefined` when absent. */
const allCookieHeaders = (ctx: Ctx): string | undefined => {
  const all = ctx.headerAll("Cookie");
  return all.length === 0 ? undefined : all.join("; ");
};

/** The cookie `name`, else the non-empty legacy cookie `legacy`, else `""`. */
export const cookieValue = (ctx: Ctx, name: string, legacy?: string): string => {
  const cookies = parseCookies(allCookieHeaders(ctx));
  if (legacy === undefined) {
    return cookies[name] ?? "";
  }
  return Option.getOrElse(Brand.resolveCookie(cookies, name, legacy), () => "");
};

/** True when the session cookie can carry the `__Host-` prefix: HTTPS, and no path prefix. */
export const hostCookieApplies = (ctx: Pick<Ctx, "baseUrl">): boolean =>
  urlScheme(ctx.baseUrl) === "https" && prefixOf(ctx.baseUrl) === "";

/** The name that a new session cookie gets. */
export const sessionCookieName = (ctx: Pick<Ctx, "baseUrl">): string =>
  hostCookieApplies(ctx) ? Brand.HOST_SESSION_COOKIE : Brand.SESSION_COOKIE;

/** Every session cookie name, newest first. */
const SESSION_COOKIE_NAMES = [
  Brand.HOST_SESSION_COOKIE,
  Brand.SESSION_COOKIE,
  Brand.LEGACY_SESSION_COOKIE,
] as const;

/** The non-empty values of every occurrence of every session cookie name. */
const sessionCookieValues = (ctx: Ctx): ReadonlyArray<string> => {
  const all = parseCookieValues(allCookieHeaders(ctx));
  return SESSION_COOKIE_NAMES.flatMap((name) => all[name] ?? []).filter((value) => value !== "");
};

/** True when the request carries any session cookie, valid or not. */
export const hasSessionCookie = (ctx: Ctx): boolean => sessionCookieValues(ctx).length > 0;

/**
 * The verified session cookie payload, or `undefined`. A browser sends every cookie that matches,
 * so a sibling host can plant a second one (cookie tossing). Any occurrence that is forged,
 * expired or different from the others rejects the session. The legacy names work only while
 * every occurrence is valid and equal.
 */
const verifiedSessionCookie = (ctx: Ctx, secret: string): Doc | undefined => {
  const values = sessionCookieValues(ctx);
  const first = values[0];
  if (first === undefined || values.some((value) => value !== first)) {
    return undefined;
  }
  return readSigned(first, secret);
};

/** The `Set-Cookie` values that expire the session cookie names other than `keep`. */
export const expiredSessionCookies = (ctx: Ctx, keep: string): ReadonlyArray<string> =>
  SESSION_COOKIE_NAMES.filter(
    (name) => name !== keep && (name !== Brand.HOST_SESSION_COOKIE || hostCookieApplies(ctx)),
  ).map((name) => cookieHeader(ctx, name, "", 0));

export const purposeKey = (ctx: Ctx, purpose: string): string =>
  purposeSecret(ctx.shared.sessionSecret, purpose);

/** `cookie_header`: a signed session cookie. Attribute order follows Python's `SimpleCookie`. */
export const cookieHeader = (ctx: Ctx, name: string, value: string, age: number): string =>
  `${name}=${value}; HttpOnly; Max-Age=${age}; Path=${prefixOf(ctx.baseUrl)}/; SameSite=Lax` +
  (urlScheme(ctx.baseUrl) === "https" ? "; Secure" : "");

export const viewCookieHeader = (ctx: Ctx, value: string, age: number, legacy = false): string =>
  `${legacy ? Brand.LEGACY_VIEW_COOKIE : Brand.VIEW_COOKIE}=${value}; Path=${prefixOf(ctx.baseUrl)}/d/; ` +
  `Max-Age=${age}; HttpOnly; Secure; SameSite=None`;

export const oidcCookieHeader = (
  ctx: Ctx,
  value: string,
  age: number,
  name: string = Brand.OIDC_COOKIE,
): string =>
  `${name}=${value}; Path=${prefixOf(ctx.baseUrl)}/auth/oidc/; Max-Age=${age}; HttpOnly; SameSite=Lax` +
  (urlScheme(ctx.baseUrl) === "https" ? "; Secure" : "");

export const clearOidcCookies = (ctx: Ctx): ReadonlyArray<string> => [
  oidcCookieHeader(ctx, "", 0, Brand.OIDC_COOKIE),
  oidcCookieHeader(ctx, "", 0, Brand.LEGACY_OIDC_COOKIE),
];

export const methodEnabled = (ctx: Ctx, method: string | undefined): boolean => {
  const modes: Readonly<Record<string, string>> = {
    bootstrap: "api_key",
    api_key: "api_key",
    tailscale: "tailscale",
    oidc: "oidc",
  };
  return ctx.shared.config.auth.modes.includes(modes[method ?? ""] ?? "api_key");
};

export const wantsHtml = (ctx: Ctx): boolean => (ctx.header("Accept") ?? "").includes("text/html");

export const wantsJson = (ctx: Ctx): boolean =>
  contentType(ctx) === "application/json" ||
  (ctx.header("Accept") ?? "").includes("application/json");

/** `headers.get_content_type()`: lowercase media type, `text/plain` when absent or malformed. */
export const contentType = (ctx: Ctx): string => {
  const raw = ctx.header("Content-Type");
  if (raw === undefined) {
    return "text/plain";
  }
  const type = (raw.split(";")[0] ?? "").trim().toLowerCase();
  return type.includes("/") ? type : "text/plain";
};

/** This request path and query, without a view token, for a sign-in return. */
export const relativeTarget = (ctx: Ctx): string => {
  const query = ctx.query
    .split("&")
    .filter((part) => part !== "" && unquotePlus(part.split("=")[0] ?? "") !== "tv")
    .join("&");
  return ctx.routePath + (query === "" ? "" : `?${query}`);
};

/** The 404 page, with a sign-in link for a reader who is not signed in. */
export const notFoundReply = (ctx: Ctx) => {
  const signedIn = hasSessionCookie(ctx);
  return html(
    404,
    notFound(signedIn ? undefined : `${ctx.baseUrl.replace(/\/+$/, "")}/auth/sign-in`),
  );
};

// --- Audit -------------------------------------------------------------------------------------

/** Record an audit event with the source IP. A storage error is dropped, as in Python. */
export const auditEvent = (
  ctx: Ctx,
  event: string,
  actor: Who | Doc | null | undefined,
  targetType?: string | null,
  targetId?: string | null,
  options: { readonly outcome?: string; readonly detail?: Doc } = {},
): Effect.Effect<void> =>
  Effect.flatMap(ctx.shared.writeFence.isReadOnly, (fenced) =>
    ctx.shared.store
      .audit({
        event,
        actor: actor as never,
        targetType: targetType ?? null,
        targetId: targetId ?? null,
        outcome: options.outcome ?? "success",
        detail: { sourceIp: ctx.sourceIp, ...options.detail },
        persist: !fenced,
      })
      .pipe(
        Effect.asVoid,
        Effect.catch(() => Effect.void),
      ),
  );

// --- Tailscale ---------------------------------------------------------------------------------

/** The trusted `Tailscale-User-Login` and `Tailscale-User-Name`, from a loopback proxy only. */
export const tailscaleLogin = (
  ctx: Ctx,
): { readonly login: string; readonly name: string } | undefined => {
  // A repeated header reads as its first value, like Python `headers.get`.
  if (!ctx.listener.trustTailscale || !ctx.fromLoopback) {
    return undefined;
  }
  const login = cleanText(ctx.header("Tailscale-User-Login"));
  if (login === undefined) {
    return undefined;
  }
  const name = cleanText(unquote(ctx.header("Tailscale-User-Name") ?? "")) ?? login;
  return { login, name };
};

export const loginAllowed = (ctx: Ctx, login: string): boolean => {
  const allowed = ctx.listener.allowedLogins;
  return allowed.size === 0 || allowed.has(login.trim().toLowerCase());
};

/** A stateless read-only identity from the Tailscale Serve header. It writes nothing. */
export const passiveTailscaleIdentity = (ctx: Ctx): Who | undefined => {
  const { listener } = ctx;
  if (!(listener.trustTailscale && listener.tailscaleViewer)) {
    return undefined;
  }
  if (!ctx.fromLoopback || (ctx.method !== "GET" && ctx.method !== "HEAD")) {
    return undefined;
  }
  const found = tailscaleLogin(ctx);
  if (found === undefined) {
    return undefined;
  }
  const { login, name } = found;
  const loginKey = login.trim().toLowerCase();
  if (!TAILSCALE_LOGIN_RE.test(loginKey) || !loginAllowed(ctx, loginKey)) {
    return undefined;
  }
  const email = EMAIL_RE.test(loginKey) ? loginKey : null;
  const owner = ctx.shared.config.auth.policy.personal ? undefined : listener.ownerLogin;
  const isOwner = owner !== undefined && owner !== "" && loginKey === owner.trim().toLowerCase();
  const policy = ctx.shared.config.auth.policy;
  let roles: {
    instanceRole: string | null;
    workspaces: Readonly<Record<string, string>>;
    defaultWorkspace: string;
  } | null = policy.resolve({
    email,
    emailVerified: email !== null,
    groups: [],
    tailscaleLogin: loginKey,
  });
  let matched = roles !== null || isOwner;
  if (roles === null && !policy.configured) {
    roles = policy.openRoles();
    matched = true;
  }
  const effective = roles ?? {
    instanceRole: null,
    workspaces: {},
    defaultWorkspace: policy.defaultWorkspace,
  };
  return {
    accountId: null,
    accountName: name,
    apiKeyId: "tailscale_header",
    authMethod: "tailscale_header",
    passive: true,
    login,
    tailscaleLogin: loginKey,
    email,
    emailVerified: email !== null,
    groups: [],
    instanceRole: null,
    workspaces: { ...effective.workspaces },
    defaultWorkspace: effective.defaultWorkspace,
    ownerLogin: isOwner,
    policyMatched: matched,
  };
};

/** True when the request carries a Bearer token, valid or not. */
export const hasBearer = (ctx: Ctx): boolean =>
  /^Bearer\s+\S/i.test(ctx.header("Authorization") ?? "");

export const maintenanceAccess = (ctx: Ctx, who: Who): boolean =>
  !ctx.shared.config.auth.policy.personal || (who["apiKeyId"] === "bootstrap" && hasBearer(ctx));

/**
 * The passive Tailscale reader behind the read bridge: the shell page on the control origin reads
 * `/api/a/*` and `/api/events*` with no session. It holds only for a same-origin call that came
 * through the trusted proxy listener from loopback. A direct, cross-site or header-less call, and
 * any call that is not a GET or HEAD, gets nothing (`passiveTailscaleIdentity` checks the method).
 */
export const passiveBridgeIdentity = (ctx: Ctx): Who | undefined =>
  ctx.listener.name === "proxy" &&
  ctx.fromLoopback &&
  ctx.header("Sec-Fetch-Site") === "same-origin"
    ? passiveTailscaleIdentity(ctx)
    : undefined;

/** The account for a Tailscale login, or `undefined` when the RBAC policy denies it. */
export const tailscaleIdentity = (
  ctx: Ctx,
  login: string,
  name: string,
): Effect.Effect<Who | undefined, StoreError> =>
  Effect.gen(function* () {
    const { store, config } = ctx.shared;
    const policy = config.auth.policy;
    const owner = policy.personal ? "" : (ctx.listener.ownerLogin ?? "");
    const email = login.trim().toLowerCase();
    if (!TAILSCALE_LOGIN_RE.test(email)) {
      yield* auditEvent(ctx, "auth.denied", { email }, "principal", email, {
        outcome: "denied",
        detail: { method: "tailscale", reason: "invalid_login" },
      });
      return undefined;
    }
    const isOwner = owner !== "" && email === owner.trim().toLowerCase();
    const verified = EMAIL_RE.test(email);
    let roles = policy.resolve({
      email: verified ? email : null,
      emailVerified: verified,
      groups: [],
      tailscaleLogin: email,
    });
    if (roles === null && policy.configured && !isOwner) {
      yield* auditEvent(ctx, "auth.denied", { email }, "principal", email, {
        outcome: "denied",
        detail: { method: "tailscale", reason: "no_matching_rule" },
      });
      return undefined;
    }
    if (policy.personal?.bindings.some((row) => row.account_id === tailscaleAccountId(email)))
      return undefined;
    const account = yield* store.identityAccount(login, name, owner);
    // The passive Tailscale login writes a principal row on a GET: the READ_ONLY fence skips it.
    if (!isOwner && !(yield* ctx.shared.writeFence.isReadOnly)) {
      roles = roles ?? policy.openRoles();
      yield* store.upsertPrincipal({
        issuer: "tailscale",
        subject: email,
        accountId: String(account["accountId"]),
        email: verified ? email : null,
        emailVerified: verified,
        displayName: name,
        groups: [],
        instanceRole: roles.instanceRole,
        workspaces: roles.workspaces,
        defaultWorkspace: roles.defaultWorkspace,
      });
    }
    return { ...account, apiKeyId: "tailscale", login };
  });

// --- Identity ----------------------------------------------------------------------------------

/** A grant row of the store as a typed `Grant`. */
export const asGrant = (doc: Doc): Grant => ({
  type: asString(doc["type"]) ?? "",
  value: asString(doc["value"]) ?? "",
  role: asString(doc["role"]) ?? "",
  ...(typeof doc["displayName"] === "string" ? { displayName: doc["displayName"] } : {}),
});

/**
 * The signed-in browser session as an API caller. The dashboard's own scripts send the session's
 * CSRF token in `X-CSRF-Token`; a request without it, or with a wrong one, is not a session call.
 * A page on another site cannot read the token, so a cookie alone never authorizes an API call.
 */
const webIdentity = (ctx: Ctx): Effect.Effect<Doc | undefined, StoreError> => {
  const token = ctx.header("X-CSRF-Token");
  if (token === undefined || token === "") {
    return Effect.succeed(undefined);
  }
  return Effect.map(session(ctx), (found) =>
    found !== undefined && validForm(ctx, { csrf: token }, found) ? found : undefined,
  );
};

/** The Bearer key's identity, or the signed-in browser's, or `undefined`. */
export const apiIdentity = (ctx: Ctx): Effect.Effect<Doc | undefined, StoreError> => {
  if (ctx.mcpAccess !== undefined) {
    return scopeAllows(String(ctx.mcpAccess["apiKeyScope"]), ctx.method, ctx.routePath)
      ? withRoles(ctx, ctx.mcpAccess)
      : Effect.fail(new PermissionDenied({ message: "Insufficient OAuth scope." }));
  }
  if (ctx.headerAll("Authorization").length > 1) return Effect.succeed(undefined);
  const match = /^Bearer\s+(\S+)$/i.exec(ctx.header("Authorization") ?? "");
  if (match === null) {
    return webIdentity(ctx);
  }
  const [, token = ""] = match;
  // A fenced server must not write, so it skips the "last used" stamp.
  return Effect.flatMap(ctx.shared.writeFence.isReadOnly, (fenced) =>
    Effect.flatMap(ctx.shared.store.authenticate(token, ctx.shared.token, !fenced), (stored) =>
      Effect.flatMap(
        stored === undefined ? turnIdentity(ctx, token) : Effect.succeed(stored),
        (identity) =>
          identity !== undefined &&
          // `turn` is a scope of a signed token alone: a stored key that names it gets nothing.
          (!scopeAllows(str(identity["apiKeyScope"]) ?? "rw", ctx.method, ctx.routePath) ||
            (identity["apiKeyScope"] === "turn" && identity["apiKeyId"] !== "turn"))
            ? Effect.fail(
                new PermissionDenied({
                  message: "This API key's scope does not allow that request.",
                }),
              )
            : ctx.shared.config.auth.policy.personal === undefined
              ? Effect.succeed(identity)
              : withRoles(ctx, identity),
      ),
    ),
  );
};

/**
 * A turn token as an identity: the minting node's account, bound to one draft and one agent
 * thread. It reads and writes no store row, so a fenced server accepts it for reads. It is no
 * stored key: the signature, the claims and the live account are the whole check.
 */
const turnIdentity = (ctx: Ctx, token: string): Effect.Effect<Doc | undefined, StoreError> => {
  const claims = readTurnToken(token, purposeKey(ctx, TURN_PURPOSE), nowSeconds());
  if (claims === undefined) {
    return Effect.succeed(undefined);
  }
  return Effect.map(ctx.shared.store.account(claims.accountId), (account) =>
    account === undefined
      ? undefined
      : {
          ...account,
          apiKeyId: "turn",
          apiKeyName: "Turn token",
          apiKeyScope: "turn",
          draftId: claims.draftId,
          threadId: claims.threadId,
          turnGrant: claims.grantId,
        },
  );
};

/** Add the instance role, workspace roles and verified email to an identity. */
export const withRoles = (
  ctx: Ctx,
  identity: Who | undefined,
): Effect.Effect<Who | undefined, StoreError> =>
  Effect.gen(function* () {
    if (identity === undefined) {
      return undefined;
    }
    const { store, config } = ctx.shared;
    const policy = config.auth.policy;
    const accountId = identity["accountId"];
    const roles: Doc = {
      instanceRole: null,
      workspaces: {},
      defaultWorkspace: policy.defaultWorkspace,
      email: null,
      emailVerified: false,
      groups: [],
    };
    const binding = policy.personal?.bindings.find((row) => row.account_id === accountId);
    const issuer = str(identity["issuer"]);
    const subject = str(identity["subject"]);
    const principal =
      policy.personal && issuer && subject
        ? yield* store.principal(issuer, subject)
        : binding
          ? yield* store.principal(binding.issuer, binding.subject)
          : accountId !== "anonymous"
            ? yield* store.accountPrincipal(String(accountId))
            : undefined;
    if (policy.personal) {
      if (
        (binding || accountId === "local") &&
        (identity["apiKeyId"] === "tailscale" || identity["authMethod"] === "tailscale")
      )
        return undefined;
      if (identity["apiKeyScope"] === "worker" && accountId !== "local") return undefined;
      if (issuer !== undefined && (!principal || principal["accountId"] !== accountId))
        return undefined;
      if (binding && issuer === undefined && !principal?.["emailVerified"]) {
        return {
          ...identity,
          ...roles,
          instanceRole: accountId === "local" ? "admin" : null,
          workspaces: { [binding.workspace]: "editor" },
          defaultWorkspace: binding.workspace,
          policyMatched: true,
        };
      }
      if (principal && principal["issuer"] !== "tailscale") {
        const client = ctx.shared.oidc;
        if (
          !client ||
          principal["issuer"] !== client.issuer ||
          principal["accountId"] !== accountId
        )
          return undefined;
        const facts = {
          issuer: client.issuer,
          subject: String(principal["subject"]),
          email: str(principal["email"]),
          emailVerified: principal["emailVerified"] === true,
          groups: asStringArray(principal["groups"]),
        };
        const access = yield* policy.subjectAccess(facts, principal["grantId"] !== undefined);
        if (
          access === undefined ||
          access.accountId !== accountId ||
          access.grantId !== principal["grantId"] ||
          (identity["apiKeyId"] === "turn" && identity["turnGrant"] !== access.grantId)
        )
          return undefined;
        if (
          identity["apiKeyId"] === "oauth" &&
          (access.delegatedGrant === undefined ||
            access.delegatedGrant !== principal["delegatedGrant"] ||
            access.instanceRole !== null ||
            typeof principal["grantSince"] !== "number" ||
            Number(identity["issuedAt"]) < principal["grantSince"])
        )
          return undefined;
        return { ...identity, ...facts, ...access, policyMatched: true };
      }
      if (accountId !== "local" && !principal) return undefined;
    }
    let tsLogin: string | undefined;
    const login = str(identity["login"]);
    if (identity["apiKeyId"] === "tailscale" && login !== undefined) {
      tsLogin = login.trim().toLowerCase();
    } else if (principal !== undefined && principal["issuer"] === "tailscale") {
      tsLogin = String(principal["subject"]).trim().toLowerCase();
    }
    if (tsLogin !== undefined && tsLogin !== "") {
      roles["tailscaleLogin"] = tsLogin;
    }
    // A stored email counts only when it is a real address: older Tailscale principals stored
    // dot-free logins such as `bob@passkey`.
    const storedEmail = principal === undefined ? undefined : str(principal["email"]);
    const validEmail =
      storedEmail !== undefined && EMAIL_RE.test(storedEmail.trim().toLowerCase())
        ? storedEmail.trim().toLowerCase()
        : null;
    const verified = validEmail !== null && principal?.["emailVerified"] === true;
    if (principal !== undefined) {
      Object.assign(roles, {
        instanceRole: principal["instanceRole"] ?? null,
        workspaces: principal["workspaces"] ?? {},
        defaultWorkspace: principal["defaultWorkspace"] || policy.defaultWorkspace,
        email: validEmail,
        emailVerified: verified,
        groups: principal["groups"] ?? [],
      });
    } else if (accountId !== "local" && accountId !== "anonymous" && !policy.configured) {
      Object.assign(roles, policy.openRoles());
    }
    if (accountId === "anonymous") {
      roles["policyMatched"] = false;
    } else if (accountId === "local" || !policy.configured) {
      roles["policyMatched"] = true;
    } else {
      // Check the live policy on every request: a rule removed from the file takes roles away.
      const resolved = policy.resolve({
        email: validEmail,
        emailVerified: verified,
        groups: (principal?.["groups"] as ReadonlyArray<string> | undefined) ?? [],
        tailscaleLogin: tsLogin ?? null,
      });
      roles["policyMatched"] = resolved !== null;
      if (resolved === null) {
        Object.assign(roles, {
          instanceRole: null,
          workspaces: {},
          defaultWorkspace: policy.defaultWorkspace,
        });
      } else {
        Object.assign(roles, {
          instanceRole: resolved.instanceRole,
          workspaces: { ...resolved.workspaces },
          defaultWorkspace: resolved.defaultWorkspace,
        });
      }
    }
    const merged: Doc = { ...identity, ...roles };
    if (accountId === "local") {
      merged["instanceRole"] = "admin";
      merged["workspaces"] = { ...asDoc(merged["workspaces"]), [policy.legacyWorkspace]: "admin" };
    }
    return merged;
  });

/** The signed-in browser session, or `undefined`. */
export const session = (ctx: Ctx): Effect.Effect<Who | undefined, StoreError> =>
  Effect.gen(function* () {
    const { store, sessionSecret } = ctx.shared;
    const raw = verifiedSessionCookie(ctx, sessionSecret);
    if (
      raw === undefined ||
      !(["accountId", "apiKeyId", "csrf"] as const).every((field) => typeof raw[field] === "string")
    ) {
      return undefined;
    }
    let value: Doc = raw;
    const accountId = String(value["accountId"]);
    const account = yield* store.account(accountId);
    if (account === undefined) {
      return undefined;
    }
    const keyId = String(value["apiKeyId"]);
    if ("sid" in value || keyId === "oidc") {
      const sid = str(value["sid"]);
      const record = sid === undefined ? undefined : yield* store.sessionRecord(sid);
      if (
        record === undefined ||
        record["accountId"] !== accountId ||
        record["epoch"] !== value["epoch"] ||
        !constantTimeEqual(String(record["csrf"]), String(value["csrf"]))
      ) {
        return undefined;
      }
      value = {
        ...value,
        sessionHash: record["sessionHash"],
        issuer: record["issuer"],
        subject: record["subject"],
      };
    }
    const method =
      keyId === "bootstrap" || keyId === "tailscale" || keyId === "oidc" ? keyId : "api_key";
    if (!methodEnabled(ctx, method)) {
      return undefined;
    }
    if (keyId === "oidc") {
      return yield* withRoles(ctx, { ...value, ...account });
    }
    if (keyId === "bootstrap" && accountId !== "local") {
      return undefined;
    }
    if (keyId === "tailscale") {
      if (!ctx.listener.trustTailscale) {
        return undefined;
      }
      const login = str(value["login"]) ?? "";
      if (
        accountId === "local" &&
        login.toLowerCase() !== (ctx.listener.ownerLogin ?? "").toLowerCase()
      ) {
        return undefined;
      }
      if (!loginAllowed(ctx, login)) {
        return undefined;
      }
    } else if (keyId !== "bootstrap") {
      const keys = yield* store.listKeys(accountId);
      // An expiring CLI key never holds a web session.
      if (!keys.some((key) => key["id"] === keyId && !key["expiresAt"])) {
        return undefined;
      }
    }
    return yield* withRoles(ctx, { ...value, ...account });
  });

/** The identity from the view cookie or the `tv` view token, with where it came from. */
export const viewIdentity = (
  ctx: Ctx,
  draftId: string,
): Effect.Effect<{ readonly identity: Who | undefined; readonly source: string }, StoreError> =>
  Effect.gen(function* () {
    const { store } = ctx.shared;
    const key = purposeKey(ctx, "view");
    const candidates: Array<readonly [string, Doc]> = [];
    const cookie = readSigned(cookieValue(ctx, Brand.VIEW_COOKIE, Brand.LEGACY_VIEW_COOKIE), key);
    if (cookie !== undefined && cookie["t"] === "cookie") {
      candidates.push(["cookie", cookie]);
    }
    if (ctx.method === "GET" || ctx.method === "HEAD") {
      const tokens = parseQs(ctx.query)["tv"] ?? [];
      const token = tokens.length === 1 ? readSigned(String(tokens[0]), key) : undefined;
      if (token !== undefined && token["t"] === "tv" && token["d"] === draftId) {
        candidates.push(["token", token]);
      }
    }
    for (const [source, payload] of candidates) {
      const hash = str(payload["h"]);
      const record = hash === undefined ? undefined : yield* store.sessionByHash(hash);
      if (record === undefined || !methodEnabled(ctx, str(record["authMethod"]))) {
        continue;
      }
      const accountId = String(record["accountId"]);
      if (record["authMethod"] === "api_key") {
        const keyId = record["apiKeyId"];
        const keys = yield* store.listKeys(accountId);
        if (!keyId || !keys.some((item) => item["id"] === keyId && !item["expiresAt"])) {
          continue;
        }
      } else if (record["authMethod"] === "bootstrap" && accountId !== "local") {
        continue;
      } else if (record["authMethod"] === "tailscale" && !ctx.listener.trustTailscale) {
        continue;
      }
      const account = yield* store.account(accountId);
      if (account === undefined) {
        continue;
      }
      const identity = yield* withRoles(ctx, {
        ...account,
        issuer: record["issuer"],
        subject: record["subject"],
        authMethod: record["authMethod"],
        apiKeyId: "view",
        csrf: "",
        sessionHash: record["sessionHash"],
      });
      return { identity, source };
    }
    return { identity: undefined, source: "" };
  });

/** The reader: session, view cookie or token, Bearer key, then (page reads only) the header. */
export const draftViewer = (
  ctx: Ctx,
  draft: Doc,
  allowTailscaleHeader = false,
): Effect.Effect<{ readonly identity: Who | undefined; readonly source: string }, StoreError> =>
  Effect.gen(function* () {
    const current = yield* session(ctx);
    if (current !== undefined) {
      return { identity: current, source: "session" };
    }
    const viewed = yield* viewIdentity(ctx, String(draft["draftId"]));
    if (viewed.identity !== undefined) {
      return viewed;
    }
    if (ctx.mcpAccess || ctx.header("Authorization")) {
      // A Bearer key always wins over the passive header.
      const api = yield* withRoles(ctx, yield* apiIdentity(ctx));
      return api === undefined
        ? { identity: undefined, source: "" }
        : { identity: api, source: "bearer" };
    }
    if (allowTailscaleHeader) {
      const passive = passiveTailscaleIdentity(ctx);
      if (passive !== undefined) {
        return { identity: passive, source: "tailscale_header" };
      }
    }
    return { identity: undefined, source: "" };
  });

export interface Gate {
  readonly draft: Doc;
  readonly identity: Who | undefined;
  readonly source: string;
}

export const authorizedDraft = (ctx: Ctx, checked: Doc) =>
  Effect.gen(function* () {
    const {
      store,
      config: { auth },
    } = ctx.shared;
    if (!auth.policy.personal) return checked;
    const draft = yield* store.resolveDraft(String(checked["draftId"]));
    if (
      !draft ||
      draft["draftId"] !== checked["draftId"] ||
      (draft["accountId"] ?? "local") !== (checked["accountId"] ?? "local") ||
      (draft["disabledAt"] ?? null) !== (checked["disabledAt"] ?? null) ||
      (draft["expiresAt"] ?? null) !== (checked["expiresAt"] ?? null) ||
      draftWorkspace(draft, auth) !== draftWorkspace(checked, auth) ||
      effectiveVisibility(draft, auth) !== effectiveVisibility(checked, auth)
    )
      return undefined;
    return draft;
  });

/**
 * Check read access to a draft. A refusal ends the route with `Early`: a signed-out browser goes to
 * sign-in, a signed-out API call gets 401, and a signed-in reader without access gets 404.
 */
export const gateDraft = (
  ctx: Ctx,
  ref: string,
  api: boolean,
  /** The draft the caller already resolved for `ref`: skips a second lookup. */
  known?: Doc,
): Effect.Effect<Gate, StoreError | Early> =>
  Effect.gen(function* () {
    const { store, config } = ctx.shared;
    const auth = config.auth;
    const draft =
      known ?? (yield* store.resolveDraft(ref, auth.policy.personal ? "access" : "full"));
    const expires = typeof draft?.["expiresAt"] === "string" ? Date.parse(draft["expiresAt"]) : NaN;
    if (
      draft === undefined ||
      draft["disabledAt"] ||
      (!Number.isNaN(expires) && expires <= (yield* Clock.currentTimeMillis))
    ) {
      return yield* stop(api ? jsonError(404, "Draft not found.") : notFoundReply(ctx));
    }
    const allowed = (identity: Who | undefined, source: string) =>
      Effect.gen(function* () {
        const full = known ?? (yield* authorizedDraft(ctx, draft));
        if (!full)
          return yield* stop(api ? jsonError(404, "Draft not found.") : notFoundReply(ctx));
        return { draft: full, identity, source };
      });
    const isPublic = draftRole(null, draft, [], auth) !== null;
    if (isPublic && !api) {
      return yield* allowed(undefined, "");
    }
    // Only a page read (api=false) may use the passive Tailscale header.
    const { identity, source } = yield* draftViewer(ctx, draft, !api);
    if (isPublic) {
      return yield* allowed(identity, source);
    }
    const grants: ReadonlyArray<Grant> =
      identity === undefined || auth.policy.privateWorkspace(draftWorkspace(draft, auth))
        ? []
        : (yield* store.listGrants(String(draft["draftId"]))).map(asGrant);
    if (draftRole(asIdentity(identity), draft, grants, auth) !== null) {
      return yield* allowed(identity, source);
    }
    if (identity === undefined) {
      return yield* stop(
        wantsHtml(ctx) && !ctx.header("Authorization")
          ? signInRedirect(ctx, relativeTarget(ctx))
          : jsonError(401, "Sign in to read this draft."),
      );
    }
    return yield* stop(api ? jsonError(404, "Draft not found.") : notFoundReply(ctx));
  });

/** The view cookie and the link token for a signed-in reader. */
export const viewCredentials = (
  ctx: Ctx,
  identity: Who | undefined,
  source: string,
  draftId: string,
  multiPage: boolean,
): { readonly cookies: ReadonlyArray<string>; readonly viewToken: string | undefined } => {
  const sessionHash = str(identity?.["sessionHash"]);
  if (sessionHash === undefined || sessionHash === "") {
    return { cookies: [], viewToken: undefined };
  }
  const key = purposeKey(ctx, "view");
  const expires = nowSeconds() + VIEW_TOKEN_TTL;
  const cookies: Array<string> = [];
  if (source !== "cookie") {
    cookies.push(
      viewCookieHeader(
        ctx,
        signedValue({ t: "cookie", h: sessionHash, expires }, key),
        VIEW_TOKEN_TTL,
      ),
    );
  }
  const token = signedValue({ t: "tv", d: draftId, h: sessionHash, expires }, key);
  return { cookies, viewToken: multiPage ? token : undefined };
};

/** `valid_form`: the Origin matches this server and the CSRF token matches the signed state. */
export const validForm = (ctx: Ctx, payload: Doc, state: Doc | undefined): boolean => {
  const origin = ctx.header("Origin");
  if (origin !== undefined && origin !== "" && origin !== urlOrigin(ctx.baseUrl)) {
    return false;
  }
  const supplied = payload["csrf"];
  return (
    state !== undefined &&
    typeof supplied === "string" &&
    constantTimeEqual(supplied, String(state["csrf"] ?? ""))
  );
};
