/**
 * Internet links of a draft: the routes the dashboard (session + CSRF) and the API (bearer key)
 * share, plus the admin sweep.
 *
 * Only an instance admin or the bootstrap key, never a passive identity, may manage them, and
 * only on a draft where their role is owner or admin. A Worker host has no service: every route
 * answers as disabled.
 */
import { Effect, Match } from "effect";
import { draftKind } from "../../store/drafts.ts";
import type { StoreError } from "../../store/errors.ts";
import type { Identity } from "../../store/rbac.ts";
import { draftWorkspace } from "../../store/rbac.ts";
import { asString, truthy } from "../../store/util.ts";
import type { Doc } from "../../store/util.ts";
import type { Ctx, Early, Reply, Who } from "../context.ts";
import type {
  PublicShareItem,
  PublicShareShape,
  ShareHostKey,
  ShareMode,
} from "../public-share-contract.ts";
import {
  EXTERNAL_SHARE_ROLES,
  JOB_ID_RE,
  PUBLIC_SHARE_RATE_LIMIT,
  PUBLIC_SHARE_RATE_WINDOW,
  SHARE_ID_PATH_RE,
  canExternalShare,
} from "../public-share-contract.ts";
import { json, jsonError } from "../reply.ts";
import { auditEvent } from "../session.ts";
import { rateAllowed } from "./auth.ts";
import { dashboardRole } from "./sharing.ts";

const TTLS = new Set(["7d", "14d", "30d", "90d", "none"]);
const DEFAULT_TTL = "14d";

const disabledReply = (): Reply =>
  json(404, {
    ok: false,
    code: "public_share_disabled",
    error: "Internet links are not set up on this server.",
  });

const draftNotFound = (): Reply => jsonError(404, "Draft not found.");

const forbidden = (): Reply =>
  json(403, {
    ok: false,
    code: "forbidden",
    error: "Only an instance admin who owns or administers this draft can manage internet links.",
  });

const asInt = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) ? value : null;

/** The `publicSharing` block of the sharing payload. */
export const publicSharingOf = (ctx: Ctx, draft: Doc): Effect.Effect<Doc> =>
  Effect.gen(function* () {
    const service = ctx.shared.publicShare;
    const base: Doc = {
      enabled: service !== undefined,
      latestVersion: asInt(draft["latestVersionNumber"]),
      disabled: truthy(draft["disabledAt"]),
      shares: [] as ReadonlyArray<PublicShareItem>,
    };
    if (service === undefined) {
      return base;
    }
    return {
      ...base,
      hosts: service.hosts,
      shares: yield* service.listForDraft(asString(draft["draftId"]) ?? ""),
    };
  });

/** May `who` with draft role `role` manage this draft's internet links? */
export const mayExternalShare = (who: object, role: string | null): boolean =>
  role !== null &&
  EXTERNAL_SHARE_ROLES.has(role) &&
  canExternalShare(who as Readonly<Record<string, unknown>>);

interface Target {
  readonly service: PublicShareShape;
  readonly draft: Doc;
  readonly draftId: string;
}

/** The service and the draft, or the reply that refuses the caller. */
const target = (ctx: Ctx, who: Who | Doc, ref: string): Effect.Effect<Target | Reply, StoreError> =>
  Effect.gen(function* () {
    const service = ctx.shared.publicShare;
    if (service === undefined) {
      return disabledReply();
    }
    const [draft, role] = yield* dashboardRole(ctx, who as Identity, ref);
    if (draft === undefined || role === null) {
      return draftNotFound();
    }
    if (!mayExternalShare(who, role)) {
      return forbidden();
    }
    return { service, draft, draftId: asString(draft["draftId"]) ?? "" };
  });

const isReply = (value: Target | Reply): value is Reply => "status" in value;

const auditDetail = (share: PublicShareItem): Doc => ({
  shareMode: share.mode,
  shareHost: share.hostKey,
  passphraseProtected: share.hasPassphrase,
  ...(share.draftVersion === null ? {} : { version: share.draftVersion }),
});

const flag = (value: unknown): boolean =>
  value === true || value === "1" || value === "true" || value === "on";

const optionalText = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

/** `allowedFindings`: a JSON array, or one comma-separated form field. */
const tokensOf = (value: unknown): ReadonlyArray<string> | undefined => {
  if (value === undefined || value === null || value === "") return [];
  if (typeof value === "string") {
    return value
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item !== "");
  }
  if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
    return value as ReadonlyArray<string>;
  }
  return undefined;
};

const invalid = (error: string): Reply => json(400, { ok: false, code: "invalid_request", error });

/** GET: the draft's internet links. */
export const listPublicShares = (
  ctx: Ctx,
  who: Who | Doc,
  ref: string,
): Effect.Effect<Reply, StoreError> =>
  Effect.gen(function* () {
    const found = yield* target(ctx, who, ref);
    if (isReply(found)) return found;
    return json(200, { ok: true, ...(yield* publicSharingOf(ctx, found.draft)) });
  });

/** POST: pre-scan, then queue a new internet link. 202 with a job, or the reason it never ran. */
export const createPublicShare = (
  ctx: Ctx,
  who: Who | Doc,
  ref: string,
  payload: Doc,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const found = yield* target(ctx, who, ref);
    if (isReply(found)) return found;
    const { service, draft, draftId } = found;
    const auth = ctx.shared.config.auth;
    if (auth.policy.privateWorkspace(draftWorkspace(draft, auth)))
      return jsonError(403, "Personal workspaces are private.");
    const accountId = String(who["accountId"] ?? "");
    yield* rateAllowed(
      ctx,
      `public-share:${accountId}`,
      PUBLIC_SHARE_RATE_LIMIT,
      PUBLIC_SHARE_RATE_WINDOW,
    );
    if (truthy(draft["disabledAt"])) {
      return json(409, {
        ok: false,
        code: "draft_disabled",
        error: "Enable this draft to create new internet links.",
      });
    }
    if (draftKind(draft) !== "doc") {
      return json(422, {
        ok: false,
        code: "not_a_page",
        error: "Only pages can have internet links. Files stay private.",
      });
    }
    const mode = payload["mode"];
    if (mode !== "e2ee" && mode !== "public") {
      return invalid("mode must be e2ee or public.");
    }
    const hostRaw = payload["host"] ?? payload["hostKey"];
    const sameHost = service.hosts.s === service.hosts.share;
    const hostKey: ShareHostKey | undefined =
      hostRaw === undefined || hostRaw === null || hostRaw === ""
        ? sameHost || mode === "public"
          ? "share"
          : "s"
        : hostRaw === "s" || hostRaw === "share"
          ? sameHost
            ? "share"
            : hostRaw
          : undefined;
    if (hostKey === undefined) {
      return invalid("host must be s or share.");
    }
    const ttl = optionalText(payload["ttl"]) ?? DEFAULT_TTL;
    if (!TTLS.has(ttl)) {
      return invalid("ttl must be 7d, 14d, 30d, 90d or none.");
    }
    const tokens = tokensOf(payload["allowedFindings"]);
    if (tokens === undefined) {
      return invalid("allowedFindings must be a list of <rule>:<hash8> tokens.");
    }
    const passphrase = payload["passphrase"];
    if (passphrase !== undefined && passphrase !== null && typeof passphrase !== "string") {
      return invalid("passphrase must be text.");
    }
    if (mode === "public" && optionalText(passphrase) !== undefined) {
      return invalid("A public page has no passphrase.");
    }
    const source = yield* ctx.shared.store.getSource(ref, accountId);
    if (source === undefined) {
      return draftNotFound();
    }
    const pages = (Array.isArray(source["pages"]) ? source["pages"] : []).flatMap((item) => {
      const page = item as Doc;
      const path = asString(page["path"]);
      const html = asString(page["html"]);
      return path === undefined || html === undefined ? [] : [{ path, content: html }];
    });
    const version = asInt(source["versionNumber"]) ?? asInt(draft["latestVersionNumber"]) ?? 1;
    const title = asString(source["title"]) ?? asString(draft["title"]) ?? "";
    const shareMode: ShareMode = mode;
    const outcome = yield* service.create({
      draftId,
      draftVersion: version,
      title,
      pages,
      mode: shareMode,
      hostKey,
      ttl,
      passphrase: shareMode === "e2ee" ? optionalText(passphrase) : undefined,
      slug: shareMode === "public" ? optionalText(payload["slug"]) : undefined,
      replace: shareMode === "public" && flag(payload["replace"]),
      allowedFindings: tokens,
      accountId,
      onCreated: (share) =>
        auditEvent(ctx, "draft.public_share.create", who, "draft", draftId, {
          detail: { ...auditDetail(share), shareId: share.shareId },
        }),
    });
    return yield* Match.valueTags(outcome, {
      Blocked: (blocked) =>
        auditEvent(ctx, "draft.public_share.blocked", who, "draft", draftId, {
          outcome: "failure",
          detail: { reason: "scan_blocked", shareMode, shareHost: hostKey },
        }).pipe(
          Effect.as(
            json(422, {
              ok: false,
              code: "scan_blocked",
              error:
                shareMode === "public"
                  ? "The scanner found text that must not go on a public page."
                  : "The scanner found text that must not leave the tailnet.",
              findings: blocked.findings,
            }),
          ),
        ),
      Refused: (refused) =>
        Effect.succeed(
          json(refused.status, { ok: false, code: refused.code, error: refused.error }),
        ),
      Started: (started) =>
        Effect.succeed(json(202, { ok: true, jobId: started.jobId, status: "pending" })),
    });
  });

/** POST or DELETE: queue the revoke of one internet link. */
export const revokePublicShare = (
  ctx: Ctx,
  who: Who | Doc,
  ref: string,
  shareId: string,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    if (!SHARE_ID_PATH_RE.test(shareId)) {
      return json(404, {
        ok: false,
        code: "not_found",
        error: "That internet link was not found.",
      });
    }
    const found = yield* target(ctx, who, ref);
    if (isReply(found)) return found;
    const accountId = String(who["accountId"] ?? "");
    yield* rateAllowed(
      ctx,
      `public-share:${accountId}`,
      PUBLIC_SHARE_RATE_LIMIT,
      PUBLIC_SHARE_RATE_WINDOW,
    );
    const outcome = yield* found.service.revoke({
      draftId: found.draftId,
      shareId,
      accountId,
      onRevoked: (share) =>
        auditEvent(ctx, "draft.public_share.revoke", who, "draft", found.draftId, {
          detail: { ...auditDetail(share), shareId: share.shareId },
        }),
    });
    return Match.valueTags(outcome, {
      Started: (started) => json(202, { ok: true, jobId: started.jobId, status: "pending" }),
      Refused: (refused) =>
        json(refused.status, { ok: false, code: refused.code, error: refused.error }),
    });
  });

/** GET: one job of this draft that the caller started. */
export const publicShareJob = (
  ctx: Ctx,
  who: Who | Doc,
  ref: string,
  jobId: string,
): Effect.Effect<Reply, StoreError> =>
  Effect.gen(function* () {
    const missing = json(404, {
      ok: false,
      code: "job_not_found",
      error: "That job was not found.",
    });
    if (!JOB_ID_RE.test(jobId)) return missing;
    const found = yield* target(ctx, who, ref);
    if (isReply(found)) return found;
    const view = yield* found.service.job(jobId, {
      draftId: found.draftId,
      accountId: String(who["accountId"] ?? ""),
    });
    return view === undefined ? missing : json(200, { ok: true, ...view });
  });

const DISABLED_SWEEP = {
  ok: true,
  enabled: false,
  expired: 0,
  dropped: 0,
  pending: 0,
  active: 0,
  tombstones: 0,
  expiredSweptTotal: 0,
} as const;

/** Admin POST: queue a sweep. With no service, the empty metrics. */
export const adminSweep = (ctx: Ctx): Effect.Effect<Reply> =>
  Effect.gen(function* () {
    const service = ctx.shared.publicShare;
    if (service === undefined) {
      return json(200, DISABLED_SWEEP);
    }
    const outcome = yield* service.sweep;
    return Match.valueTags(outcome, {
      Started: (started) => json(202, { ok: true, jobId: started.jobId }),
      Refused: (refused) =>
        json(refused.status, { ok: false, code: refused.code, error: refused.error }),
    });
  });

/** Admin GET: a sweep job, its status and its metrics. */
export const adminJob = (ctx: Ctx, jobId: string): Effect.Effect<Reply> =>
  Effect.gen(function* () {
    const service = ctx.shared.publicShare;
    const missing = json(404, {
      ok: false,
      code: "job_not_found",
      error: "That job was not found.",
    });
    if (service === undefined || !JOB_ID_RE.test(jobId)) return missing;
    const view = yield* service.job(jobId, { admin: true });
    if (view === undefined) return missing;
    const { metrics, ...rest } = view;
    return json(200, { ok: true, ...rest, ...metrics });
  });

/** True while a share is active or revoking: a snapshot would lose the ledger state. */
export const hasLivePublicShares = (ctx: Ctx): Effect.Effect<boolean> =>
  ctx.shared.publicShare === undefined
    ? Effect.succeed(false)
    : ctx.shared.publicShare.hasLiveShares;

/** Queue the revoke of every live link of a draft that is being deleted. */
export const revokeDraftShares = (ctx: Ctx, draftId: string | undefined): Effect.Effect<void> =>
  ctx.shared.publicShare === undefined || draftId === undefined || draftId === ""
    ? Effect.void
    : ctx.shared.publicShare.revokeForDraft(draftId);
