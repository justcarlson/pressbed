/**
 * Frame leases: the cookie-less capability behind `<site>/c/<leaseToken>/<path>`.
 *
 * An artifact page runs in a sandboxed frame on the site origin and holds no cookie. Its URL
 * carries a signed token (purpose `artifact-frame`, never `site`). The token alone is not enough:
 * a lease in server memory must exist, and every request re-checks the draft and the reader.
 *
 * A grant removed, a sign-out, a trashed draft or a revoked key gives `404` on the next request.
 * A lease lost in a restart gives `404` too; the shell mints a new one on the next page load.
 */
import { Effect, Predicate } from "effect";
import { draftKind } from "../store/drafts.ts";
import type { StoreError } from "../store/errors.ts";
import { ROLE_RANK, draftRole } from "../store/rbac.ts";
import { asString } from "../store/util.ts";
import type { Doc } from "../store/util.ts";
import type { Ctx, Who } from "./context.ts";
import { urlOrigin } from "./reply.ts";
import { readSigned, signedValue } from "./security.ts";
import {
  asGrant,
  asIdentity,
  methodEnabled,
  nowSeconds,
  passiveTailscaleIdentity,
  purposeKey,
  str,
  withRoles,
} from "./session.ts";

/** A full frame lives 15 minutes and is renewed in place; a preview frame lives 2 minutes. */
export const FRAME_TOKEN_TTL_SECONDS = 900;
export const FRAME_PREVIEW_TTL_SECONDS = 120;
/** A lease that was renewed in the last 90 seconds survives its own expiry, so a swap is gapless. */
export const FRAME_RENEWAL_GRACE_SECONDS = 90;

export type FrameMode = "full" | "preview";

export const frameTtl = (mode: FrameMode): number =>
  mode === "full" ? FRAME_TOKEN_TTL_SECONDS : FRAME_PREVIEW_TTL_SECONDS;

const PURPOSE = "artifact-frame";
const HEX32_RE = /^[0-9a-f]{32}$/u;
const HEX64_RE = /^[0-9a-f]{64}$/u;
const MAX_LEASES = 20_000;

// --- Token --------------------------------------------------------------------------------------

/** The claims of a frame token. `pin` is a version number, or `0` for the latest. */
export interface FrameClaims {
  readonly jti: string;
  readonly d: string;
  readonly ep: number;
  readonly ge: number;
  readonly sid?: string;
  readonly se?: number;
  readonly pin: number;
  readonly m: FrameMode;
  readonly exp: number;
}

const isCount = (value: unknown): value is number =>
  Predicate.isNumber(value) && Number.isInteger(value) && value >= 0;

/** Sign the claims. `expires` repeats `exp`, because every signed value carries `expires`. */
export const mintFrameToken = (ctx: Ctx, claims: FrameClaims): string =>
  signedValue(
    {
      t: "cf",
      jti: claims.jti,
      d: claims.d,
      ep: claims.ep,
      ge: claims.ge,
      ...(claims.sid === undefined ? {} : { sid: claims.sid, se: claims.se }),
      pin: claims.pin,
      m: claims.m,
      exp: claims.exp,
      expires: claims.exp,
    },
    purposeKey(ctx, PURPOSE),
  );

/**
 * The claims of a token whose MAC holds, or `undefined`. The signature check skips the expiry test
 * (`-Infinity`): the lease decides whether a token past `exp` still lives, because of the grace.
 */
export const readFrameToken = (ctx: Ctx, token: string): FrameClaims | undefined => {
  const payload = readSigned(token, purposeKey(ctx, PURPOSE), Number.NEGATIVE_INFINITY);
  if (payload === undefined) {
    return undefined;
  }
  const { t, jti, d, ep, ge, sid, se, pin, m, exp, expires } = payload;
  if (
    t !== "cf" ||
    !Predicate.isString(jti) ||
    !HEX32_RE.test(jti) ||
    !Predicate.isString(d) ||
    d === "" ||
    !isCount(ep) ||
    !isCount(ge) ||
    !isCount(pin) ||
    (m !== "full" && m !== "preview") ||
    !isCount(exp) ||
    exp !== expires
  ) {
    return undefined;
  }
  if (sid === undefined) {
    return se === undefined ? { jti, d, ep, ge, pin, m, exp } : undefined;
  }
  if (!Predicate.isString(sid) || !HEX64_RE.test(sid) || !isCount(se)) {
    return undefined;
  }
  return { jti, d, ep, ge, sid, se, pin, m, exp };
};

// --- Lease --------------------------------------------------------------------------------------

export interface FrameLease {
  readonly jti: string;
  readonly draftId: string;
  /** `oidc:<account>`, `ts:<login>`, `bootstrap:<account>` or `api:<account>`. */
  readonly principalKey: string;
  readonly sid?: string;
  readonly se?: number;
  /** The control origin that opened the lease: the one origin `frame-ancestors` names. */
  readonly shell: string;
  readonly mode: FrameMode;
  readonly pin: number;
  exp: number;
  renewedAt: number;
  ep: number;
  ge: number;
  readonly createdAt: number;
}

/** True while the lease is inside its term, or was renewed in the last grace window. */
export const leaseAlive = (lease: FrameLease, now: number): boolean =>
  now < lease.exp || now - lease.renewedAt <= FRAME_RENEWAL_GRACE_SECONDS;

export interface FrameLeaseStore {
  readonly mint: (input: {
    readonly jti: string;
    readonly draftId: string;
    readonly principalKey: string;
    readonly sid: string | undefined;
    readonly se: number | undefined;
    readonly shell: string;
    readonly mode: FrameMode;
    readonly pin: number;
    readonly exp: number;
    readonly ep: number;
    readonly ge: number;
    readonly now: number;
  }) => FrameLease;
  readonly get: (jti: string) => FrameLease | undefined;
  /** Extend a lease in place. Returns the lease, or `undefined` when it is gone. */
  readonly renew: (jti: string, now: number) => FrameLease | undefined;
  readonly revoke: (jti: string) => boolean;
  readonly revokeByDraft: (draftId: string) => number;
  readonly size: () => number;
}

export const makeFrameLeaseStore = (): FrameLeaseStore => {
  const leases = new Map<string, FrameLease>();
  const sweep = (now: number): void => {
    for (const [jti, lease] of leases) {
      if (!leaseAlive(lease, now)) {
        leases.delete(jti);
      }
    }
    // The oldest leases go first when the table is still full.
    for (const jti of leases.keys()) {
      if (leases.size < MAX_LEASES) {
        break;
      }
      leases.delete(jti);
    }
  };
  return {
    mint: (input) => {
      sweep(input.now);
      const lease: FrameLease = {
        jti: input.jti,
        draftId: input.draftId,
        principalKey: input.principalKey,
        ...(input.sid === undefined || input.se === undefined
          ? {}
          : { sid: input.sid, se: input.se }),
        shell: input.shell,
        mode: input.mode,
        pin: input.pin,
        exp: input.exp,
        renewedAt: input.now,
        ep: input.ep,
        ge: input.ge,
        createdAt: input.now,
      };
      leases.set(input.jti, lease);
      return lease;
    },
    get: (jti) => leases.get(jti),
    renew: (jti, now) => {
      const lease = leases.get(jti);
      if (lease === undefined || !leaseAlive(lease, now)) {
        return undefined;
      }
      lease.exp = now + frameTtl(lease.mode);
      lease.renewedAt = now;
      return lease;
    },
    revoke: (jti) => leases.delete(jti),
    revokeByDraft: (draftId) => {
      let removed = 0;
      for (const [jti, lease] of leases) {
        if (lease.draftId === draftId) {
          leases.delete(jti);
          removed += 1;
        }
      }
      return removed;
    },
    size: () => leases.size,
  };
};

/** The one lease table of this process. */
export const frameLeases: FrameLeaseStore = makeFrameLeaseStore();

// --- Draft rows ---------------------------------------------------------------------------------

/** The artifact columns of a draft. The store's document blob does not carry them. */
export interface ArtifactRow {
  readonly kind: string;
  readonly artifactType: string | null;
  readonly revocationEpoch: number;
  readonly trashedAt: number | null;
  readonly deletedAt: string | null;
  readonly disabledAt: string | null;
  readonly expiresAt: number | null;
}

interface ArtifactRowSql {
  readonly kind: string;
  readonly artifact_type: string | null;
  readonly revocation_epoch: number | bigint;
  readonly trashed_at: number | bigint | null;
  readonly deleted_at: string | null;
  readonly disabled_at: string | null;
  readonly expires_at: number | bigint | null;
}

const numberOrNull = (value: number | bigint | null | undefined): number | null =>
  value === null || value === undefined ? null : Number(value);

export const artifactRowOf = (
  ctx: Ctx,
  draftId: string,
): Effect.Effect<ArtifactRow | undefined, StoreError> =>
  Effect.map(
    ctx.shared.store.db.get<ArtifactRowSql>(
      "SELECT kind, artifact_type, revocation_epoch, trashed_at, deleted_at, disabled_at, expires_at" +
        " FROM drafts WHERE draft_id = ?",
      [draftId],
    ),
    (row) =>
      row === undefined
        ? undefined
        : {
            kind: row.kind,
            artifactType: row.artifact_type,
            revocationEpoch: Number(row.revocation_epoch),
            trashedAt: numberOrNull(row.trashed_at),
            deletedAt: row.deleted_at,
            disabledAt: row.disabled_at,
            expiresAt: numberOrNull(row.expires_at),
          },
  );

/** The global RBAC epoch. A policy or role change bumps it. */
export const rbacEpoch = (ctx: Ctx): Effect.Effect<number, StoreError> =>
  Effect.map(
    ctx.shared.store.db.get<{ readonly epoch: number | bigint }>(
      "SELECT epoch FROM global_epochs WHERE name = 'rbac_epoch'",
      [],
    ),
    (row) => (row === undefined ? 0 : Number(row.epoch)),
  );

/** A site draft with an artifact type, not trashed, deleted, disabled or expired. */
export const artifactLive = (row: ArtifactRow | undefined, now: number): boolean =>
  row !== undefined &&
  row.kind === "site" &&
  row.artifactType !== null &&
  row.deletedAt === null &&
  row.disabledAt === null &&
  row.trashedAt === null &&
  (row.expiresAt === null || row.expiresAt > now);

// --- Identity -----------------------------------------------------------------------------------

/** The lease key of a passive Tailscale reader, or `undefined` for any other reader. */
export const passiveKeyOf = (identity: Who): string | undefined => {
  if (identity["passive"] !== true) {
    return undefined;
  }
  const login = str(identity["tailscaleLogin"]);
  return login === undefined || login === "" ? undefined : `ts:${login.trim().toLowerCase()}`;
};

const METHOD_PREFIX: Readonly<Record<string, string>> = {
  oidc: "oidc",
  bootstrap: "bootstrap",
  tailscale: "ts",
};

/** The lease key that a stored session gives. It depends on the record alone. */
export const principalKeyOfRecord = (record: Doc): string => {
  const method = str(record["authMethod"]) ?? "";
  const prefix = METHOD_PREFIX[method] ?? "api";
  const who =
    prefix === "ts" ? (str(record["subject"]) ?? String(record["accountId"])) : record["accountId"];
  return `${prefix}:${prefix === "ts" ? String(who).trim().toLowerCase() : String(who)}`;
};

/**
 * The reader behind a lease, read fresh. A session reader needs a live session whose epoch has not
 * moved, an enabled method and a live key. A passive Tailscale reader is looked up again against
 * the policy. The site listener never sees the Tailscale header, so the check builds a loopback
 * view of the control settings instead.
 */
const liveIdentity = (ctx: Ctx, lease: FrameLease): Effect.Effect<Who | undefined, StoreError> =>
  Effect.gen(function* () {
    const { store, config } = ctx.shared;
    if (lease.sid === undefined) {
      if (!lease.principalKey.startsWith("ts:")) {
        return undefined;
      }
      const login = lease.principalKey.slice(3);
      const view: Ctx = {
        ...ctx,
        method: "GET",
        fromLoopback: true,
        listener: {
          ...ctx.listener,
          trustTailscale: config.trustTailscale,
          tailscaleViewer: config.tailscaleViewer,
          ownerLogin: config.ownerLogin,
          allowedLogins: config.allowedLogins,
        },
        header: (name) => (name.toLowerCase() === "tailscale-user-login" ? login : undefined),
        headerAll: (name) => (name.toLowerCase() === "tailscale-user-login" ? [login] : []),
      };
      const passive = passiveTailscaleIdentity(view);
      return passive !== undefined && passiveKeyOf(passive) === lease.principalKey
        ? passive
        : undefined;
    }
    const record = yield* store.sessionByHash(lease.sid);
    if (record === undefined || record["epoch"] !== lease.se) {
      return undefined;
    }
    const method = str(record["authMethod"]);
    if (!methodEnabled(ctx, method)) {
      return undefined;
    }
    const accountId = String(record["accountId"]);
    if (method === "api_key") {
      const keyId = record["apiKeyId"];
      const keys = yield* store.listKeys(accountId);
      if (!keyId || !keys.some((item) => item["id"] === keyId && !item["expiresAt"])) {
        return undefined;
      }
    } else if (method === "bootstrap" && accountId !== "local") {
      return undefined;
    } else if (method === "tailscale" && !config.trustTailscale) {
      return undefined;
    }
    const account = yield* store.account(accountId);
    if (account === undefined) {
      return undefined;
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
    return identity !== undefined && principalKeyOfRecord(record) === lease.principalKey
      ? identity
      : undefined;
  });

// --- Mint and authorize -------------------------------------------------------------------------

const randomHex = (bytes: number): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

export const newFrameId = (): string => randomHex(16);

export interface IssuedFrame {
  readonly token: string;
  readonly lease: FrameLease;
}

/** Mint a token and its lease for an artifact draft. The caller has already checked the reader. */
export const issueFrame = (
  ctx: Ctx,
  input: {
    readonly draftId: string;
    readonly identity: Who;
    readonly mode: FrameMode;
    readonly pin: number;
  },
): Effect.Effect<IssuedFrame | undefined, StoreError> =>
  Effect.gen(function* () {
    const passiveKey = passiveKeyOf(input.identity);
    const sid = passiveKey === undefined ? str(input.identity["sessionHash"]) : undefined;
    if (passiveKey === undefined && (sid === undefined || sid === "")) {
      // No live session and no passive login: there is nothing to re-check, so there is no lease.
      return undefined;
    }
    const row = yield* artifactRowOf(ctx, input.draftId);
    if (row === undefined) {
      return undefined;
    }
    const record = sid === undefined ? undefined : yield* ctx.shared.store.sessionByHash(sid);
    if (sid !== undefined && record === undefined) {
      return undefined;
    }
    const principalKey =
      passiveKey ?? (record === undefined ? undefined : principalKeyOfRecord(record));
    if (principalKey === undefined) {
      return undefined;
    }
    const se = record === undefined ? undefined : Number(record["epoch"]);
    const ge = yield* rbacEpoch(ctx);
    const now = nowSeconds();
    const jti = newFrameId();
    const exp = now + frameTtl(input.mode);
    const base = {
      jti,
      d: input.draftId,
      ep: row.revocationEpoch,
      ge,
      pin: input.pin,
      m: input.mode,
      exp,
    };
    const claims: FrameClaims = sid === undefined || se === undefined ? base : { ...base, sid, se };
    const lease = frameLeases.mint({
      jti,
      draftId: input.draftId,
      principalKey,
      sid,
      se,
      shell: urlOrigin(ctx.baseUrl),
      mode: input.mode,
      pin: input.pin,
      exp,
      ep: row.revocationEpoch,
      ge,
      now,
    });
    return { token: mintFrameToken(ctx, claims), lease };
  });

/**
 * Renew the lease that `jti` names, for the reader who holds it. The shell page asks for this on a
 * timer. A lease of another reader or another draft is never renewed. The URL of the frame stays
 * the same: the lease moves, not the token.
 */
export const renewFrame = (
  jti: string,
  draftId: string,
  identity: Who,
  now: number,
): FrameLease | undefined =>
  heldFrame(jti, draftId, identity, now) === undefined ? undefined : frameLeases.renew(jti, now);

/**
 * The lease, when it exists, is alive, belongs to this draft and was issued to this reader. It
 * renews nothing: a caller that only needs to know whether the reader holds the lease asks this.
 */
export const heldFrame = (
  jti: string,
  draftId: string,
  identity: Who,
  now: number,
): FrameLease | undefined => {
  const lease = frameLeases.get(jti);
  if (lease === undefined || lease.draftId !== draftId) {
    return undefined;
  }
  const passiveKey = passiveKeyOf(identity);
  const same =
    passiveKey === undefined
      ? lease.sid !== undefined && lease.sid === str(identity["sessionHash"])
      : lease.sid === undefined && lease.principalKey === passiveKey;
  return same && leaseAlive(lease, now) ? lease : undefined;
};

/**
 * Renew a lease after the same live role check that every frame request makes. A reader who lost
 * access (a revoked grant, a narrowed draft) gets no renewal, and the lease is removed at once.
 * A passing renewal also brings the lease's epochs up to date.
 */
export const renewLiveFrame = (
  ctx: Ctx,
  jti: string,
  draft: Doc,
  identity: Who,
  row: ArtifactRow,
  now: number,
): Effect.Effect<FrameLease | undefined, StoreError> =>
  Effect.gen(function* () {
    const draftId = String(draft["draftId"]);
    const lease = renewFrame(jti, draftId, identity, now);
    if (lease === undefined) {
      return undefined;
    }
    const grants = (yield* ctx.shared.store.listGrants(draftId)).map(asGrant);
    const role = draftRole(asIdentity(identity), draft, grants, ctx.shared.config.auth);
    if (role === null || (ROLE_RANK[role] ?? 0) < 1) {
      frameLeases.revoke(lease.jti);
      return undefined;
    }
    lease.ep = row.revocationEpoch;
    lease.ge = yield* rbacEpoch(ctx);
    return lease;
  });

export interface FrameAuth {
  readonly claims: FrameClaims;
  readonly lease: FrameLease;
  readonly draft: Doc;
  readonly row: ArtifactRow;
  /** The version to serve: the pinned one, or the latest. */
  readonly version: number;
  readonly role: string;
}

const latestVersionOf = (draft: Doc): number => {
  const value = draft["latestVersionNumber"];
  return isCount(value) && value >= 1 ? value : 1;
};

/**
 * Every check of one request. Any failure answers `undefined` (a uniform `404`). A failure after
 * the lease exists also removes the lease, so a revoked reader cannot come back with the same URL.
 */
export const authorizeFrame = (
  ctx: Ctx,
  token: string,
): Effect.Effect<FrameAuth | undefined, StoreError> =>
  Effect.gen(function* () {
    const claims = readFrameToken(ctx, token);
    if (claims === undefined) {
      return undefined;
    }
    const lease = frameLeases.get(claims.jti);
    const now = nowSeconds();
    if (
      lease === undefined ||
      lease.draftId !== claims.d ||
      lease.mode !== claims.m ||
      lease.pin !== claims.pin ||
      lease.sid !== claims.sid ||
      lease.se !== claims.se ||
      !leaseAlive(lease, now)
    ) {
      return undefined;
    }
    const drop = (): undefined => {
      frameLeases.revoke(lease.jti);
      return undefined;
    };
    const row = yield* artifactRowOf(ctx, claims.d);
    if (row === undefined || !artifactLive(row, now)) {
      return drop();
    }
    const draft = yield* ctx.shared.store.resolveDraft(claims.d);
    if (
      draft === undefined ||
      draftKind(draft) !== "site" ||
      asString(draft["draftId"]) !== claims.d
    ) {
      return drop();
    }
    const identity = yield* liveIdentity(ctx, lease);
    if (identity === undefined) {
      return drop();
    }
    const grants = (yield* ctx.shared.store.listGrants(claims.d)).map(asGrant);
    const role = draftRole(asIdentity(identity), draft, grants, ctx.shared.config.auth);
    if (role === null || (ROLE_RANK[role] ?? 0) < 1) {
      return drop();
    }
    // A change that the checks above passed is not a revocation: keep the epochs current.
    lease.ep = row.revocationEpoch;
    lease.ge = yield* rbacEpoch(ctx);
    const version = claims.pin === 0 ? latestVersionOf(draft) : claims.pin;
    return { claims, lease, draft, row, version, role };
  });
