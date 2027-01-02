/**
 * Accounts, API keys, sign-in principals, sessions, device login and audit rows.
 *
 * Each function reads and writes only the rows it needs. Python loads and rewrites the whole
 * `apiKeys` and `accounts` tables for one key check; here a key check is one indexed lookup.
 */
import { Clock, Effect, Predicate } from "effect";
import {
  API_KEY_PREFIX,
  CONNECT_CODE_PREFIX,
  LEGACY_CONNECT_CODE_PREFIX,
} from "@pressbed/core/brand";
import { SHA256_RE, USER_CODE_ALPHABET, normalizeUserCode } from "@pressbed/core/schemas";
import { pyStrip } from "@pressbed/ui/py";
import { randomInt } from "node:crypto";
import type { Db, Param } from "./db.ts";
import { InvalidInput, NotFoundError, StorageError } from "./errors.ts";
import type { Doc } from "./util.ts";
import {
  asDoc,
  asInt,
  asString,
  asText,
  cleanText,
  compareText,
  docJson,
  expiredIso,
  isoFromMillis,
  newId,
  nowIso,
  parseDoc,
  parseJsonOr,
  safeEqual,
  sha256Text,
  sortedUnique,
  textOrNull,
  tokenUrlsafe,
  truthy,
} from "./util.ts";

export const DEFAULT_SESSION_TTL = 7 * 86400;
const DRAFT_VIEW_SCAN = 2000;
const DEVICE_CODE_TTL = 600;
const DEVICE_KEY_TTL = 90 * 86400;
const CONNECT_CLIENT_NAME = "Dashboard connect";

const malformed = (): StorageError =>
  new StorageError({ message: "Metadata is unreadable or malformed." });

/** Read one JSON column; any decode failure is the `malformed` error. */
const readDoc = (text: string, what: string): Effect.Effect<Doc, StorageError> =>
  parseDoc(text, what).pipe(Effect.mapError(malformed));

const readJson = (
  text: string | null,
  empty: unknown,
  what: string,
): Effect.Effect<unknown, StorageError> =>
  parseJsonOr(text, empty, what).pipe(Effect.mapError(malformed));

/** The decoded `doc` of one row, or `undefined` when no row matches. */
const docRow = (
  db: Db,
  sql: string,
  id: string,
  what: string,
): Effect.Effect<Doc | undefined, StorageError> =>
  Effect.flatMap(db.get<{ readonly doc: string }>(sql, [id]), (row) =>
    row === undefined ? Effect.succeed(undefined) : readDoc(row.doc, what),
  );

const ACCOUNT_SQL = "SELECT doc FROM accounts WHERE account_id = ?";
const KEY_SQL = "SELECT doc FROM api_keys WHERE key_id = ?";

/** The named fields of `doc`, with `null` for a missing one. */
const nullable = (doc: Doc, fields: ReadonlyArray<string>): Doc =>
  Object.fromEntries(fields.map((field) => [field, doc[field] ?? null]));

const nowSeconds = Effect.map(Clock.currentTimeMillis, (ms) => Math.floor(ms / 1000));

// --- Accounts -----------------------------------------------------------------------------------

const LOCAL_ACCOUNT: Doc = { accountId: "local", accountName: "Pressbed local" };
const BUILT_IN_ACCOUNTS = new Map<string, Doc>([
  ["local", LOCAL_ACCOUNT],
  ["anonymous", { accountId: "anonymous", accountName: "Anonymous" }],
]);

/** `Store.account`: the built-in accounts, or a stored one; `undefined` when unknown. */
export const accountRecord = (
  db: Db,
  accountId: string,
): Effect.Effect<Doc | undefined, StorageError> =>
  Effect.gen(function* () {
    const builtIn = BUILT_IN_ACCOUNTS.get(accountId);
    if (builtIn !== undefined) {
      return { ...builtIn };
    }
    const doc = yield* docRow(db, ACCOUNT_SQL, accountId, "account record");
    return truthy(doc) ? { accountId, accountName: doc?.["name"] } : undefined;
  });

/** The stored name of one account, or `undefined` (`account_name`). */
export const accountName = (
  db: Db,
  accountId: string,
): Effect.Effect<string | undefined, StorageError> =>
  Effect.map(
    db.get<{ readonly name: string | null }>("SELECT name FROM accounts WHERE account_id = ?", [
      accountId,
    ]),
    (row) => row?.name ?? undefined,
  );

const writeAccount = (db: Db, accountId: string, doc: Doc): Effect.Effect<void, StorageError> =>
  db
    .run(
      "INSERT INTO accounts (account_id, name, doc) VALUES (?, ?, ?)" +
        " ON CONFLICT (account_id) DO UPDATE SET name = excluded.name, doc = excluded.doc",
      [accountId, textOrNull(doc["name"]), docJson(doc)],
    )
    .pipe(Effect.asVoid);

export const tailscaleAccountId = (login: string): string =>
  sha256Text(`tailscale:${pyStrip(login).toLowerCase()}`).slice(0, 32);

/** Map a sign-in to an account (`identity_account`). The owner login is the local account. */
export const identityAccount = (
  db: Db,
  login: string,
  name: string,
  ownerLogin: string,
): Effect.Effect<Doc, StorageError> =>
  Effect.gen(function* () {
    const normalized = pyStrip(login).toLowerCase();
    if (ownerLogin !== "" && normalized === pyStrip(ownerLogin).toLowerCase()) {
      return { ...LOCAL_ACCOUNT };
    }
    const accountId = tailscaleAccountId(normalized);
    const wanted: Doc = { name: cleanText(name) ?? login };
    const existing = yield* db.get<{ readonly doc: string }>(ACCOUNT_SQL, [accountId]);
    if (existing === undefined || existing.doc !== docJson(wanted)) {
      yield* writeAccount(db, accountId, wanted);
    }
    return { accountId, accountName: wanted["name"] };
  });

/** Create or rename a non-local account record (`ensure_account`). */
export const ensureAccount = (
  db: Db,
  accountId: string,
  name: string,
): Effect.Effect<Doc | undefined, StorageError> =>
  Effect.gen(function* () {
    if (BUILT_IN_ACCOUNTS.has(accountId)) {
      return yield* accountRecord(db, accountId);
    }
    yield* db.tx(
      Effect.gen(function* () {
        const current = (yield* docRow(db, ACCOUNT_SQL, accountId, "account record")) ?? {};
        if (current["name"] !== name) {
          yield* writeAccount(db, accountId, { ...current, name });
        }
      }),
    );
    return yield* accountRecord(db, accountId);
  });

// --- API keys -----------------------------------------------------------------------------------

interface KeyRow {
  readonly key_id: string;
  readonly scope: string;
  readonly doc: string;
}

/**
 * What a key may do: read drafts (`ro`), use the owner API (`rw`), feed the ingest queue (`worker`)
 * or act as an agent machine (`node`).
 */
export const KEY_SCOPES = ["ro", "rw", "worker", "node"] as const;
export type KeyScope = (typeof KEY_SCOPES)[number];

export const isKeyScope = (value: unknown): value is KeyScope =>
  KEY_SCOPES.some((scope) => scope === value);

/** Check a bearer token. The bootstrap token is the local account (`authenticate`). */
export const authenticate = (
  db: Db,
  token: string,
  bootstrap: string,
  touch = true,
): Effect.Effect<Doc | undefined, StorageError> =>
  Effect.gen(function* () {
    if (token !== "" && safeEqual(token, bootstrap)) {
      return {
        ...LOCAL_ACCOUNT,
        apiKeyId: "bootstrap",
        apiKeyName: "Bootstrap",
        apiKeyScope: "rw",
      };
    }
    if (token === "" || token.length > 512) {
      return undefined;
    }
    const rows = yield* db.all<KeyRow>(
      "SELECT key_id, scope, doc FROM api_keys WHERE key_hash = ? ORDER BY rowid",
      [sha256Text(token)],
    );
    const nowMs = yield* Clock.currentTimeMillis;
    for (const row of rows) {
      const key = yield* readDoc(row.doc, "API key record");
      if (truthy(key["revokedAt"])) {
        continue;
      }
      if (expiredIso(key["expiresAt"], nowMs)) {
        return undefined;
      }
      const stamp = yield* nowIso;
      const last = asString(key["lastUsedAt"]);
      if (touch && last?.slice(0, 16) !== stamp.slice(0, 16)) {
        yield* touchKey(db, row.key_id, stamp);
      }
      const account = yield* accountRecord(db, asText(key["accountId"]));
      if (account === undefined) {
        return undefined;
      }
      return {
        ...account,
        apiKeyId: row.key_id,
        apiKeyName: key["name"],
        apiKeyExpiresAt: key["expiresAt"] ?? null,
        // An unknown stored scope stays as it is, and `scopeAllows` refuses it.
        apiKeyScope: row.scope,
      };
    }
    return undefined;
  });

/** Record the last use of a key, unless a revoke came first. */
const touchKey = (db: Db, keyId: string, stamp: string): Effect.Effect<void, StorageError> =>
  db.tx(
    Effect.gen(function* () {
      const key = yield* docRow(db, KEY_SQL, keyId, "API key record");
      if (key === undefined || truthy(key["revokedAt"])) {
        return;
      }
      yield* db.run("UPDATE api_keys SET last_used_at = ?, doc = ? WHERE key_id = ?", [
        stamp,
        docJson({ ...key, lastUsedAt: stamp }),
        keyId,
      ]);
    }),
  );

const createKeyRow = (
  db: Db,
  accountId: string,
  name: string | null | undefined,
  ttlSeconds: number | null | undefined,
  scope: KeyScope,
): Effect.Effect<Doc, StorageError | NotFoundError> =>
  Effect.gen(function* () {
    if (accountId === "anonymous" || (yield* accountRecord(db, accountId)) === undefined) {
      return yield* new NotFoundError({ message: "Account not found." });
    }
    const token = API_KEY_PREFIX + tokenUrlsafe(32);
    const keyId = newId();
    const nowMs = yield* Clock.currentTimeMillis;
    const keyName = cleanText(name) ?? "CLI API key";
    const keyHash = sha256Text(token);
    const createdAt = isoFromMillis(nowMs);
    const key: Doc = { accountId, name: keyName, keyHash, createdAt, lastUsedAt: null, scope };
    if (ttlSeconds) {
      key["expiresAt"] = isoFromMillis(nowMs + ttlSeconds * 1000);
    }
    yield* db.run(
      "INSERT INTO api_keys (key_id, account_id, name, key_hash, created_at, last_used_at," +
        " revoked_at, doc, scope) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?)",
      [keyId, accountId, keyName, keyHash, createdAt, docJson(key), scope],
    );
    return {
      ok: true,
      apiKey: { id: keyId, name: key["name"], expiresAt: key["expiresAt"] ?? null, scope },
      token,
    };
  });

/** Create an API key. The token is shown once; only its hash is stored (`create_key`). */
export const createKey = (
  db: Db,
  accountId: string,
  name: string | null | undefined,
  ttlSeconds?: number | null,
  scope: string = "rw",
): Effect.Effect<Doc, StorageError | NotFoundError | InvalidInput> =>
  isKeyScope(scope)
    ? db.tx(createKeyRow(db, accountId, name, ttlSeconds, scope))
    : Effect.fail(new InvalidInput({ message: "Key scope must be ro, rw, worker or node." }));

/** Live keys of one account, newest first (`list_keys`). */
export const listKeys = (db: Db, accountId: string): Effect.Effect<Array<Doc>, StorageError> =>
  Effect.gen(function* () {
    const rows = yield* db.all<KeyRow>(
      "SELECT key_id, scope, doc FROM api_keys WHERE account_id = ? ORDER BY rowid",
      [accountId],
    );
    const nowMs = yield* Clock.currentTimeMillis;
    const keys = (yield* Effect.forEach(rows, (row) =>
      Effect.map(readDoc(row.doc, "API key record"), (key) =>
        truthy(key["revokedAt"]) || expiredIso(key["expiresAt"], nowMs)
          ? []
          : [
              {
                id: row.key_id,
                scope: row.scope,
                ...nullable(key, ["name", "createdAt", "lastUsedAt", "expiresAt"]),
              },
            ],
      ),
    )).flat();
    const created = (key: Doc): string => asText(key["createdAt"]);
    return keys.sort((a, b) => compareText(created(b), created(a)));
  });

/** Revoke a key and the sessions made from it (`revoke_key`). */
export const revokeKey = (
  db: Db,
  accountId: string,
  keyId: string,
): Effect.Effect<void, StorageError | NotFoundError> =>
  db.tx(
    Effect.gen(function* () {
      const key = yield* docRow(db, KEY_SQL, keyId, "API key record");
      if (key === undefined || key["accountId"] !== accountId || truthy(key["revokedAt"])) {
        return yield* new NotFoundError({ message: "API key not found." });
      }
      const stamp = yield* nowIso;
      yield* db.run("UPDATE api_keys SET revoked_at = ?, doc = ? WHERE key_id = ?", [
        stamp,
        docJson({ ...key, revokedAt: stamp }),
        keyId,
      ]);
      yield* db.run(
        "UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND api_key_id = ? AND revoked_at IS NULL",
        [stamp, accountId, keyId],
      );
    }),
  );

// --- Principals ---------------------------------------------------------------------------------

interface PrincipalRow {
  readonly issuer: string;
  readonly subject: string;
  readonly account_id: string;
  readonly email: string | null;
  readonly email_verified: number | bigint;
  readonly display_name: string | null;
  readonly groups_json: string | null;
  readonly instance_role: string | null;
  readonly workspaces_json: string | null;
  readonly session_epoch: number | bigint;
  readonly last_login_at: string | null;
}

const principalFromRow = (row: PrincipalRow): Effect.Effect<Doc, StorageError> =>
  Effect.gen(function* () {
    const workspaces = asDoc(yield* readJson(row.workspaces_json, {}, "principal workspaces"));
    const groups = yield* readJson(row.groups_json, [], "principal groups");
    return {
      issuer: row.issuer,
      subject: row.subject,
      accountId: row.account_id,
      email: row.email,
      emailVerified: Number(row.email_verified) !== 0,
      displayName: row.display_name,
      groups: Array.isArray(groups) ? groups : [],
      instanceRole: row.instance_role,
      workspaces: asDoc(workspaces?.["roles"]) ?? {},
      defaultWorkspace: workspaces?.["default"] ?? null,
      ...(workspaces?.["grantId"] === undefined ? {} : { grantId: workspaces["grantId"] }),
      ...(workspaces?.["delegatedGrant"] === undefined
        ? {}
        : { delegatedGrant: workspaces["delegatedGrant"] }),
      ...(workspaces?.["grantSince"] === undefined ? {} : { grantSince: workspaces["grantSince"] }),
      sessionEpoch: Number(row.session_epoch),
      lastLoginAt: row.last_login_at,
    };
  });

export interface PrincipalInput {
  readonly issuer: string;
  readonly subject: string;
  readonly accountId: string;
  readonly email: string | null;
  readonly emailVerified: boolean;
  readonly displayName: string | null;
  readonly groups: ReadonlyArray<string>;
  readonly instanceRole: string | null;
  readonly workspaces: Readonly<Record<string, string>>;
  readonly defaultWorkspace?: string | null | undefined;
  readonly grantId?: string | undefined;
  readonly delegatedGrant?: string | undefined;
  /**
   * Move an existing principal to `accountId`. Off by default: a login refreshes the profile but
   * keeps the account the principal is already linked to (`link-principal` relies on that).
   */
  readonly relinkAccount?: boolean | undefined;
}

/** The first principal row of a query, decoded. */
const principalWhere = (
  db: Db,
  sql: string,
  params: ReadonlyArray<Param>,
): Effect.Effect<Doc | undefined, StorageError> =>
  Effect.flatMap(db.get<PrincipalRow>(sql, params), (row) =>
    row === undefined ? Effect.succeed(undefined) : principalFromRow(row),
  );

export const principal = (
  db: Db,
  issuer: string,
  subject: string,
): Effect.Effect<Doc | undefined, StorageError> =>
  principalWhere(db, "SELECT * FROM principals WHERE issuer = ? AND subject = ?", [
    issuer,
    subject,
  ]);

/**
 * Create or refresh a sign-in principal; the session epoch stays (`upsert_principal`). An existing
 * row keeps its `account_id` unless `relinkAccount` is set.
 */
export const upsertPrincipal = (
  db: Db,
  input: PrincipalInput,
): Effect.Effect<Doc | undefined, StorageError> =>
  Effect.gen(function* () {
    const stamp = yield* nowIso;
    const seconds = yield* nowSeconds;
    return yield* db.tx(
      Effect.gen(function* () {
        const old = yield* principal(db, input.issuer, input.subject);
        const rotation =
          input.grantId !== undefined && old !== undefined && old["grantId"] !== input.grantId;
        if (rotation) {
          yield* db.run(
            "UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL",
            [stamp, input.accountId],
          );
          yield* db.run(
            "UPDATE api_keys SET revoked_at = ?, doc = json_set(doc, '$.revokedAt', ?) WHERE account_id = ? AND revoked_at IS NULL",
            [stamp, stamp, input.accountId],
          );
          yield* db.run(
            "UPDATE device_codes SET status = 'denied' WHERE account_id = ? AND status = 'approved'",
            [input.accountId],
          );
        }
        const roles = {
          roles: input.workspaces,
          default: input.defaultWorkspace ?? null,
          grantId: input.grantId,
          delegatedGrant: input.delegatedGrant,
          grantSince:
            input.delegatedGrant === undefined || old?.["delegatedGrant"] === input.delegatedGrant
              ? old?.["grantSince"]
              : old?.["grantSince"] === undefined
                ? seconds
                : seconds + 1,
        };
        yield* db.run(
          "INSERT INTO principals (issuer, subject, account_id, email, email_verified, display_name," +
            " groups_json, instance_role, workspaces_json, session_epoch, last_login_at, created_at," +
            " updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)" +
            " ON CONFLICT (issuer, subject) DO UPDATE SET" +
            " account_id = CASE WHEN ? = 1 THEN excluded.account_id ELSE principals.account_id END," +
            " email = excluded.email, email_verified = excluded.email_verified," +
            " display_name = excluded.display_name, groups_json = excluded.groups_json," +
            " instance_role = excluded.instance_role, workspaces_json = excluded.workspaces_json," +
            " last_login_at = excluded.last_login_at, updated_at = excluded.updated_at",
          [
            input.issuer,
            input.subject,
            input.accountId,
            input.email,
            input.emailVerified ? 1 : 0,
            input.displayName,
            docJson(sortedUnique(input.groups)),
            input.instanceRole,
            docJson(roles),
            stamp,
            stamp,
            stamp,
            input.relinkAccount === true ? 1 : 0,
          ],
        );
        return yield* principal(db, input.issuer, input.subject);
      }),
    );
  });

export interface LinkPrincipalInput {
  readonly issuer: string;
  readonly subject: string;
  readonly accountId: string;
  readonly email?: string | null | undefined;
  readonly dryRun?: boolean | undefined;
}

export interface LinkPrincipalResult {
  /** `linked`: a new row (or, in a dry run, one that would be added). `unchanged`: already linked. */
  readonly status: "linked" | "unchanged" | "conflict";
  /** The account the principal is linked to after this call; on a conflict, the other account. */
  readonly accountId: string;
  readonly applied: boolean;
}

/**
 * Link a sign-in principal to an existing account without touching any other principal row. A
 * principal that already points at the same account is left as it is; one that points at another
 * account is a conflict and stays unchanged.
 */
export const linkPrincipal = (
  db: Db,
  input: LinkPrincipalInput,
): Effect.Effect<LinkPrincipalResult, StorageError> =>
  db.tx(
    Effect.gen(function* () {
      const row = yield* db.get<{ readonly account_id: string }>(
        "SELECT account_id FROM principals WHERE issuer = ? AND subject = ?",
        [input.issuer, input.subject],
      );
      if (row !== undefined) {
        const status = row.account_id === input.accountId ? "unchanged" : "conflict";
        return { status, accountId: row.account_id, applied: false } as const;
      }
      if (input.dryRun === true) {
        return { status: "linked", accountId: input.accountId, applied: false } as const;
      }
      const stamp = yield* nowIso;
      yield* db.run(
        "INSERT INTO principals (issuer, subject, account_id, email, email_verified, groups_json," +
          " workspaces_json, session_epoch, created_at, updated_at)" +
          " VALUES (?, ?, ?, ?, 0, '[]', '{}', 0, ?, ?)",
        [input.issuer, input.subject, input.accountId, input.email ?? null, stamp, stamp],
      );
      return { status: "linked", accountId: input.accountId, applied: true } as const;
    }),
  );

/** The principal that signed in to the account most recently (`account_principal`). */
export const accountPrincipal = (
  db: Db,
  accountId: string,
): Effect.Effect<Doc | undefined, StorageError> =>
  principalWhere(
    db,
    "SELECT * FROM principals WHERE account_id = ? ORDER BY last_login_at DESC LIMIT 1",
    [accountId],
  );

/** Known sign-in principals, most recent first (`list_principals`). */
export const listPrincipals = (db: Db, limit = 2000): Effect.Effect<Array<Doc>, StorageError> =>
  Effect.gen(function* () {
    const rows = yield* db.all<PrincipalRow>(
      "SELECT * FROM principals ORDER BY last_login_at DESC LIMIT ?",
      [limit],
    );
    return yield* Effect.forEach(rows, principalFromRow);
  });

// --- Sessions -----------------------------------------------------------------------------------

/** A session ID or device code is 16 to 128 code points long. */
const secretSized = (secret: string): boolean => {
  const length = Array.from(secret).length;
  return length >= 16 && length <= 128;
};

export interface SessionInput {
  readonly accountId: string;
  readonly authMethod: string;
  readonly csrf: string;
  readonly ttl: number;
  readonly issuer?: string | null | undefined;
  readonly subject?: string | null | undefined;
  readonly idpSessionId?: string | null | undefined;
  readonly apiKeyId?: string | null | undefined;
  readonly epoch?: number | undefined;
}

/** Store a revocable session and return its secret ID. Only the hash is stored (`create_session`). */
export const createSession = (db: Db, input: SessionInput): Effect.Effect<string, StorageError> =>
  Effect.gen(function* () {
    const sessionId = tokenUrlsafe(32);
    const seconds = yield* nowSeconds;
    const stamp = yield* nowIso;
    yield* db.tx(
      db.run(
        "INSERT INTO sessions (session_id, account_id, principal_issuer, principal_subject," +
          " idp_session_id, api_key_id, csrf, auth_method, epoch, expires_at, created_at)" +
          " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
          sha256Text(sessionId),
          input.accountId,
          input.issuer ?? null,
          input.subject ?? null,
          input.idpSessionId ?? null,
          input.apiKeyId ?? null,
          input.csrf,
          input.authMethod,
          input.epoch ?? 0,
          seconds + input.ttl,
          stamp,
        ],
      ),
    );
    return sessionId;
  });

interface SessionRow {
  readonly session_id: string;
  readonly account_id: string;
  readonly principal_issuer: string | null;
  readonly principal_subject: string | null;
  readonly api_key_id: string | null;
  readonly csrf: string;
  readonly auth_method: string;
  readonly epoch: number | bigint;
  readonly expires_at: number | bigint;
  readonly revoked_at: string | null;
  readonly principal_epoch: number | bigint | null;
}

/** A live session by the stored hash of its ID (`session_by_hash`). */
export const sessionByHash = (
  db: Db,
  sessionHash: string,
): Effect.Effect<Doc | undefined, StorageError> =>
  Effect.gen(function* () {
    if (!SHA256_RE.test(sessionHash)) {
      return undefined;
    }
    const row = yield* db.get<SessionRow>(
      "SELECT s.*, p.session_epoch AS principal_epoch FROM sessions s" +
        " LEFT JOIN principals p ON p.issuer = s.principal_issuer AND p.subject = s.principal_subject AND p.account_id = s.account_id" +
        " WHERE s.session_id = ?",
      [sessionHash],
    );
    const nowMs = yield* Clock.currentTimeMillis;
    // A principal's session dies when its epoch moves on (`revokePrincipalSessions`).
    const live =
      row !== undefined &&
      !truthy(row.revoked_at) &&
      Number(row.expires_at) > nowMs / 1000 &&
      (row.principal_issuer === null ||
        (row.principal_epoch !== null && Number(row.principal_epoch) === Number(row.epoch)));
    if (!live) {
      return undefined;
    }
    return {
      sessionHash: row.session_id,
      accountId: row.account_id,
      csrf: row.csrf,
      authMethod: row.auth_method,
      apiKeyId: row.api_key_id,
      issuer: row.principal_issuer,
      subject: row.principal_subject,
      epoch: Number(row.epoch),
      expiresAt: Number(row.expires_at),
    };
  });

/** A live session by its secret ID (`session_record`). */
export const sessionRecord = (
  db: Db,
  sessionId: string,
): Effect.Effect<Doc | undefined, StorageError> =>
  secretSized(sessionId) ? sessionByHash(db, sha256Text(sessionId)) : Effect.succeed(undefined);

export const revokeSession = (db: Db, sessionId: string): Effect.Effect<void, StorageError> =>
  Effect.gen(function* () {
    const stamp = yield* nowIso;
    yield* db.tx(
      db.run("UPDATE sessions SET revoked_at = ? WHERE session_id = ? AND revoked_at IS NULL", [
        stamp,
        sha256Text(sessionId),
      ]),
    );
  });

/** Revoke sessions of an IdP subject or IdP session. Returns the count (`revoke_principal_sessions`). */
export const revokePrincipalSessions = (
  db: Db,
  issuer: string,
  options: {
    readonly subject?: string | null;
    readonly idpSessionId?: string | null;
    readonly revokeDelegation?: boolean;
  },
): Effect.Effect<number, StorageError> =>
  Effect.gen(function* () {
    const stamp = yield* nowIso;
    return yield* db.tx(
      Effect.gen(function* () {
        const revoke = (column: string, value: string) =>
          db.run(
            `UPDATE sessions SET revoked_at = ? WHERE principal_issuer = ? AND ${column} = ?` +
              " AND revoked_at IS NULL",
            [stamp, issuer, value],
          );
        let count = 0;
        if (options.revokeDelegation) {
          yield* db.run(
            "UPDATE principals SET workspaces_json = json_remove(CASE WHEN json_extract(workspaces_json, '$.grantId') IS NULL" +
              " THEN workspaces_json ELSE json_set(workspaces_json, '$.grantId', '') END, '$.delegatedGrant')" +
              " WHERE issuer = ? AND (subject = ? OR subject IN (SELECT principal_subject FROM sessions WHERE principal_issuer = ? AND idp_session_id = ?))",
            [issuer, options.subject ?? null, issuer, options.idpSessionId ?? null],
          );
        }
        if (options.subject !== null && options.subject !== undefined) {
          yield* db.run(
            "UPDATE principals SET session_epoch = session_epoch + 1, updated_at = ?" +
              " WHERE issuer = ? AND subject = ?",
            [stamp, issuer, options.subject],
          );
          count += (yield* revoke("principal_subject", options.subject)).changes;
        }
        if (options.idpSessionId !== null && options.idpSessionId !== undefined) {
          count += (yield* revoke("idp_session_id", options.idpSessionId)).changes;
        }
        return count;
      }),
    );
  });

// --- Device login -------------------------------------------------------------------------------

const userCode = (): string => {
  const pick = () => USER_CODE_ALPHABET.charAt(randomInt(USER_CODE_ALPHABET.length));
  const raw = Array.from({ length: 8 }, pick).join("");
  return `${raw.slice(0, 4)}-${raw.slice(4)}`;
};

const isConnectCode = (code: string): boolean =>
  code.startsWith(CONNECT_CODE_PREFIX) || code.startsWith(LEGACY_CONNECT_CODE_PREFIX);

const DEVICE_ATTEMPTS = 8;

/**
 * Insert a code row under a fresh user code, retrying when the user code is taken. `params` gets
 * the user code and returns the row's values; the result is the user code that was stored.
 */
const insertDeviceCode = (
  db: Db,
  sql: string,
  params: (userCode: string) => ReadonlyArray<Param>,
  what: string,
): Effect.Effect<string, StorageError> =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < DEVICE_ATTEMPTS; attempt += 1) {
      const code = userCode();
      const seconds = yield* nowSeconds;
      const inserted = yield* db.tx(
        Effect.gen(function* () {
          yield* db.run("DELETE FROM device_codes WHERE expires_at < ?", [seconds - 3600]);
          return (yield* db.run(sql, params(code))).changes > 0;
        }),
      );
      if (inserted) {
        return code;
      }
    }
    return yield* new StorageError({ message: `Could not allocate a ${what}.` });
  });

/** Begin the device flow: a secret device code and a short user code (`start_device_login`). */
export const startDeviceLogin = (
  db: Db,
  clientName: string | null | undefined,
  ttl = DEVICE_CODE_TTL,
): Effect.Effect<Doc, StorageError> =>
  Effect.gen(function* () {
    let deviceCode = tokenUrlsafe(32);
    while (isConnectCode(deviceCode)) {
      deviceCode = tokenUrlsafe(32);
    }
    const stamp = yield* nowIso;
    const seconds = yield* nowSeconds;
    const code = yield* insertDeviceCode(
      db,
      "INSERT OR IGNORE INTO device_codes (device_code_hash, user_code, client_name, status," +
        " expires_at, created_at) VALUES (?, ?, ?, 'pending', ?, ?)",
      (code) => [
        sha256Text(deviceCode),
        code,
        cleanText(clientName, 80) ?? null,
        seconds + ttl,
        stamp,
      ],
      "device code",
    );
    return { deviceCode, userCode: code, expiresIn: ttl };
  });

/** An approved one-time code for a signed-in account (`create_connect_code`). */
export const createConnectCode = (
  db: Db,
  accountId: string,
  ttl = DEVICE_CODE_TTL,
): Effect.Effect<Doc, StorageError> =>
  Effect.gen(function* () {
    const code = CONNECT_CODE_PREFIX + tokenUrlsafe(24);
    const stamp = yield* nowIso;
    const expiresAt = (yield* nowSeconds) + ttl;
    const display = yield* insertDeviceCode(
      db,
      "INSERT OR IGNORE INTO device_codes (device_code_hash, user_code, client_name, status," +
        " account_id, expires_at, created_at) VALUES (?, ?, ?, 'approved', ?, ?, ?)",
      (display) => [sha256Text(code), display, CONNECT_CLIENT_NAME, accountId, expiresAt, stamp],
      "connect code",
    );
    return { code, userCode: display, expiresIn: ttl, expiresAt: isoFromMillis(expiresAt * 1000) };
  });

interface DeviceRow {
  readonly user_code: string;
  readonly client_name: string | null;
  readonly status: string;
  readonly account_id: string | null;
  readonly expires_at: number | bigint;
}

/** A pending device login by the code a person types (`device_login`). */
export const deviceLogin = (
  db: Db,
  rawUserCode: unknown,
): Effect.Effect<Doc | undefined, StorageError> =>
  Effect.gen(function* () {
    const code = normalizeUserCode(rawUserCode);
    if (code === undefined) {
      return undefined;
    }
    const row = yield* db.get<DeviceRow>("SELECT * FROM device_codes WHERE user_code = ?", [code]);
    const nowMs = yield* Clock.currentTimeMillis;
    if (row === undefined || Number(row.expires_at) <= nowMs / 1000 || row.status !== "pending") {
      return undefined;
    }
    return {
      userCode: row.user_code,
      clientName: row.client_name,
      expiresAt: isoFromMillis(Number(row.expires_at) * 1000),
    };
  });

/** Approve or deny a pending device login (`decide_device_login`). */
export const decideDeviceLogin = (
  db: Db,
  rawUserCode: unknown,
  accountId: string,
  approve: boolean,
): Effect.Effect<Doc | undefined, StorageError> =>
  Effect.gen(function* () {
    const code = normalizeUserCode(rawUserCode);
    if (code === undefined) {
      return undefined;
    }
    const status = approve ? "approved" : "denied";
    const seconds = yield* nowSeconds;
    const result = yield* db.tx(
      db.run(
        "UPDATE device_codes SET status = ?, account_id = ? WHERE user_code = ?" +
          " AND status = 'pending' AND expires_at > ?",
        [status, accountId, code, seconds],
      ),
    );
    return result.changes > 0 ? { status } : undefined;
  });

/**
 * The state of a device login. The first approved poll mints the key and consumes the code
 * (`poll_device_login`). One transaction covers the read, the consume and the key.
 */
export const pollDeviceLogin = (
  db: Db,
  deviceCode: unknown,
  clientName?: unknown,
): Effect.Effect<Doc, StorageError | NotFoundError> =>
  Effect.gen(function* () {
    if (typeof deviceCode !== "string" || !secretSized(deviceCode)) {
      return { status: "expired" };
    }
    const codeHash = sha256Text(deviceCode);
    return yield* db.tx(
      Effect.gen(function* () {
        const row = yield* db.get<DeviceRow>(
          "SELECT * FROM device_codes WHERE device_code_hash = ?",
          [codeHash],
        );
        const nowMs = yield* Clock.currentTimeMillis;
        if (
          row === undefined ||
          row.status === "consumed" ||
          Number(row.expires_at) <= nowMs / 1000
        ) {
          return { status: "expired" } as Doc;
        }
        if (row.status !== "approved") {
          return { status: row.status } as Doc;
        }
        const consumed = yield* db.run(
          "UPDATE device_codes SET status = 'consumed' WHERE device_code_hash = ? AND status = 'approved'",
          [codeHash],
        );
        if (consumed.changes === 0) {
          return { status: "expired" } as Doc;
        }
        const name =
          isConnectCode(deviceCode) && row.client_name === CONNECT_CLIENT_NAME
            ? (cleanText(clientName, 80) ?? CONNECT_CLIENT_NAME)
            : `Device login${truthy(row.client_name) ? `: ${row.client_name}` : ""}`;
        const created = yield* createKeyRow(db, row.account_id ?? "", name, DEVICE_KEY_TTL, "rw");
        const apiKey = asDoc(created["apiKey"]) ?? {};
        yield* db.run("UPDATE device_codes SET issued_key = ? WHERE device_code_hash = ?", [
          asString(apiKey["id"]) ?? null,
          codeHash,
        ]);
        return {
          status: "approved",
          accountId: row.account_id,
          apiKey: created["token"],
          keyId: apiKey["id"],
          expiresAt: apiKey["expiresAt"] ?? null,
        } as Doc;
      }),
    );
  });

// --- Audit --------------------------------------------------------------------------------------

export interface AuditRecordInput {
  readonly event: string;
  readonly actor?: { readonly accountId?: unknown; readonly email?: unknown } | null | undefined;
  readonly targetType?: string | null | undefined;
  readonly targetId?: string | null | undefined;
  readonly outcome?: string | undefined;
  readonly detail?: unknown;
}

/** Append one full audit row. It holds the unhashed account, email and detail (`audit`). */
export const insertAuditRow = (db: Db, input: AuditRecordInput): Effect.Effect<Doc, StorageError> =>
  Effect.gen(function* () {
    const ts = yield* nowIso;
    const actor = input.actor ?? {};
    const outcome = input.outcome ?? "success";
    const detail = truthy(input.detail) ? input.detail : {};
    const who: Doc = {
      actor_account_id: actor.accountId ?? null,
      actor_email: actor.email ?? null,
      target_type: input.targetType ?? null,
      target_id: input.targetId ?? null,
    };
    const record: Doc = { ts, service: "tailplan", event: input.event, ...who, outcome, detail };
    yield* db.tx(
      db.run(
        "INSERT INTO audit_events (ts, event_type, actor_account_id, actor_email, target_type," +
          " target_id, outcome, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [ts, input.event, ...Object.values(who).map(textOrNull), outcome, docJson(detail)],
      ),
    );
    return record;
  });

interface AuditRow {
  readonly id: number | bigint;
  readonly ts: string;
  readonly event_type: string;
  readonly actor_account_id: string | null;
  readonly actor_email: string | null;
  readonly target_type: string | null;
  readonly target_id: string | null;
  readonly outcome: string;
  readonly detail_json: string | null;
}

/** Recent audit rows, newest first (`list_audit`). */
export const listAudit = (
  db: Db,
  options: {
    readonly limit?: number;
    readonly before?: number | null;
    readonly event?: string | null;
  } = {},
): Effect.Effect<Array<Doc>, StorageError> =>
  Effect.gen(function* () {
    const filters: ReadonlyArray<readonly [string, Param | null | undefined]> = [
      ["id < ?", options.before],
      ["event_type = ?", options.event || null],
    ];
    const active = filters.filter(
      (filter): filter is readonly [string, Param] => filter[1] !== null && filter[1] !== undefined,
    );
    const clauses = active.map(([clause]) => clause);
    const params = active.map(([, value]) => value);
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = yield* db.all<AuditRow>(
      `SELECT * FROM audit_events ${where} ORDER BY id DESC LIMIT ?`,
      [...params, options.limit ?? 100],
    );
    return yield* Effect.forEach(rows, (row) =>
      Effect.map(readJson(row.detail_json, {}, "audit detail"), (detail): Doc => ({
        id: Number(row.id),
        ts: row.ts,
        event: row.event_type,
        actorAccountId: row.actor_account_id,
        actorEmail: row.actor_email,
        targetType: row.target_type,
        targetId: row.target_id,
        outcome: row.outcome,
        detail,
      })),
    );
  });

interface ViewRow {
  readonly ts: string;
  readonly actor_account_id: string | null;
  readonly actor_email: string | null;
  readonly detail_json: string | null;
}

const lowerStripped = (value: unknown): string | undefined => {
  const text = asString(value);
  return text !== undefined && pyStrip(text) !== "" ? pyStrip(text).toLowerCase() : undefined;
};

/**
 * The newest `draft.view` of each reader other than the owner, newest first (`draft_viewers`).
 * It reads only the newest `DRAFT_VIEW_SCAN` view rows of this draft (`audit_events_target`). A reader counts once, by account, email or
 * Tailscale login.
 */
export const draftViewers = (
  db: Db,
  draftId: string,
  ownerAccountId: string,
  limit = 10,
  ownerNames: ReadonlySet<string> = new Set(),
): Effect.Effect<Array<Doc>, StorageError> =>
  Effect.gen(function* () {
    const rows = yield* db.all<ViewRow>(
      "SELECT ts, actor_account_id, actor_email, detail_json FROM audit_events" +
        " WHERE event_type = 'draft.view' AND target_id = ? ORDER BY id DESC LIMIT ?",
      [draftId, DRAFT_VIEW_SCAN],
    );
    const seen = new Set<string>();
    const result: Array<Doc> = [];
    for (const row of rows) {
      const parsed = yield* parseJsonOr(row.detail_json, {}, "audit detail").pipe(
        Effect.orElseSucceed(() => ({})),
      );
      const detail = asDoc(parsed) ?? {};
      const actorLogin = detail["actorLogin"];
      const login = truthy(row.actor_email) ? row.actor_email : actorLogin;
      const names = new Set(
        [row.actor_email, actorLogin].map(lowerStripped).filter(Predicate.isNotUndefined),
      );
      const account =
        row.actor_account_id ??
        (Predicate.isString(actorLogin)
          ? sha256Text(`tailscale:${pyStrip(actorLogin).toLowerCase()}`).slice(0, 32)
          : null);
      if (account === ownerAccountId || [...names].some((name) => ownerNames.has(name))) {
        continue;
      }
      const keys = [account, ...names].filter((key): key is string => key !== null && key !== "");
      if (keys.length === 0 || keys.some((key) => seen.has(key))) {
        continue;
      }
      for (const key of keys) {
        seen.add(key);
      }
      result.push({
        accountId: row.actor_account_id,
        viewer: login ?? null,
        version: asInt(detail["version"]) ?? null,
        viewedAt: row.ts,
      });
      if (result.length >= limit) {
        break;
      }
    }
    return result;
  });
