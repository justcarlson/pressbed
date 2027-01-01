/**
 * Sharing routes: the sharing JSON, grant and revoke changes, the drafts shared with a caller and
 * the Quick-Share page. Port of `sharing_target` to `share_json` in `tailplan_server.py`.
 *
 * The roster, directory and seen-by logic lives in `store/sharing.ts`. This file wires it to a
 * request: it adds the caller's policy, the audit trail and the reply.
 */
import { Schemas } from "@pressbed/core";
import { Effect } from "effect";
import { InvalidInput, NotFoundError, PermissionDenied, PolicyLimit } from "../../store/errors.ts";
import type { StorageError, StoreError } from "../../store/errors.ts";
import {
  canEdit,
  canPublish,
  VISIBILITY_RANK,
  audienceSummary,
  draftRole,
  draftWorkspace,
  effectiveVisibility,
  normalizePrincipalValue,
  sharedRole,
  workspaceAllowed,
} from "../../store/rbac.ts";
import type { Identity } from "../../store/rbac.ts";
import { draftKind } from "../../store/drafts.ts";
import type { CountedDraft } from "../../store/drafts.ts";
import * as Sharing from "../../store/sharing.ts";
import { asDoc, asString, compareText, truthy } from "../../store/util.ts";
import type { Doc } from "../../store/util.ts";
import { managementReply } from "../../ui/reply.ts";
import { chromeOf, shareProps } from "../../ui/session.ts";
import type { Ctx, Early, Reply } from "../context.ts";
import { json, jsonError, prefixOf, queryValues, redirect } from "../reply.ts";
import { WORKSPACE_RE, safeNextPath } from "../security.ts";
import { asGrant, auditEvent, authorizedDraft, notFoundReply, wantsJson } from "../session.ts";
import { webTheme } from "./auth.ts";
import { mayExternalShare, publicSharingOf } from "./public-shares.ts";

const { EMAIL_RE, GRANT_ROLES, TAILSCALE_LOGIN_RE, normalizeGrant, revokeValue } = Schemas;

const trimSlash = (text: string): string => text.replace(/\/+$/, "");

/** The slug of a draft, else its id: the last part of its public URL. */
const draftSlug = (draft: Doc): string =>
  asString(draft["slug"]) || asString(draft["draftId"]) || "";

/** `copy_note`: the audience part of the copy toast, such as `only you can open it`. */
const copyNote = (summary: string): string => {
  const cut = summary.indexOf("; ");
  let first = cut === -1 ? summary : summary.slice(0, cut);
  if (first.endsWith(" this")) {
    first = `${first.slice(0, -5)} it`;
  }
  const word = first.split(" ", 1)[0] ?? "";
  if (["Only", "Anyone", "Everyone", "Members", "You", "The"].includes(word)) {
    first = first.slice(0, 1).toLowerCase() + first.slice(1);
  }
  return first;
};

// --- Roles -------------------------------------------------------------------------------------

/**
 * `dashboard_role`: the live draft and the session role. A disabled draft stays open to the owner
 * and admin only. A missing draft gives `[undefined, null]`.
 */
export const dashboardRole = (
  ctx: Ctx,
  session: Identity,
  ref: string,
): Effect.Effect<readonly [Doc | undefined, string | null], StoreError> =>
  Effect.gen(function* () {
    const { store, config } = ctx.shared;
    const draft = yield* store.resolveDraft(ref, config.auth.policy.personal ? "access" : "full");
    if (draft === undefined) {
      return [undefined, null] as const;
    }
    const grants = config.auth.policy.privateWorkspace(draftWorkspace(draft, config.auth))
      ? []
      : yield* store.listGrants(asString(draft["draftId"]) ?? "");
    const role = draftRole(session, draft, grants.map(asGrant), config.auth);
    const hidden = role !== "owner" && role !== "admin" && truthy(draft["disabledAt"]);
    if (config.auth.policy.personal && (hidden || role === null)) return [undefined, null] as const;
    const full = yield* authorizedDraft(ctx, draft);
    return [full, hidden || !full ? null : role] as const;
  });

/**
 * `sharing_target`: a draft and the caller role. Sharing changes need editor or higher. A disabled
 * draft is gone for everyone but the owner and admin.
 */
export const sharingTarget = (
  ctx: Ctx,
  identity: Identity,
  ref: string,
): Effect.Effect<readonly [Doc, string], StoreError> =>
  Effect.gen(function* () {
    const [draft, role] = yield* dashboardRole(ctx, identity, ref);
    if (draft === undefined || role === null) {
      return yield* new NotFoundError({ message: "Draft not found." });
    }
    if (!canEdit(role)) {
      return yield* new PermissionDenied({ message: "Editor role required." });
    }
    return [draft, role] as const;
  });

// --- Grant types -------------------------------------------------------------------------------

/** `infer_grant_type`: the grant type of a bare value: an email, a visible group or a login. */
export const inferGrantType = (
  ctx: Ctx,
  identity: Identity,
  value: unknown,
): Effect.Effect<string, InvalidInput> =>
  Effect.gen(function* () {
    if (typeof value !== "string" || value.trim() === "") {
      return yield* new InvalidInput({ message: "Grant value is required." });
    }
    const text = value.trim().toLowerCase();
    if (EMAIL_RE.test(text)) {
      return "email";
    }
    if (
      Sharing.visibleGroups(identity, ctx.shared.config.auth).has(normalizePrincipalValue(text))
    ) {
      return "group";
    }
    if (TAILSCALE_LOGIN_RE.test(text)) {
      return "tailscale_login";
    }
    return yield* new InvalidInput({
      message: "Use an email, a known group, or a Tailscale login.",
    });
  });

// --- Sharing JSON ------------------------------------------------------------------------------

/** An interactive artifact never reaches `link`: its documents and chats are not for anonymous readers. */
const isArtifact = (ctx: Ctx, draftId: string) =>
  Effect.map(
    ctx.shared.store.db.get<{ readonly artifact_type: string | null }>(
      "SELECT artifact_type FROM drafts WHERE draft_id = ?",
      [draftId],
    ),
    (row) => typeof row?.artifact_type === "string",
  );

/** `sharing_payload`: the sharing JSON of one draft, as the caller may see it. */
export const sharingPayload = (
  ctx: Ctx,
  draft: Doc,
  identity: Identity,
  role: string | null,
): Effect.Effect<Doc, StorageError> =>
  Effect.gen(function* () {
    const { store, config } = ctx.shared;
    const auth = config.auth;
    const draftId = asString(draft["draftId"]) ?? "";
    const kind = draftKind(draft);
    const route = kind === "doc" ? "d" : "f";
    const publicUrl = `${trimSlash(ctx.baseUrl)}/${route}/${draftSlug(draft)}`;
    const stored = yield* store.listGrants(draftId);
    const workspace = draftWorkspace(draft, auth);
    const personal = auth.policy.privateWorkspace(workspace);
    const visibility = effectiveVisibility(draft, auth);
    const roster = truthy(identity.passive) ? undefined : yield* store.sharingRoster(auth);
    // Only an owner or admin may move the draft.
    const movable =
      role === "owner" || role === "admin"
        ? Sharing.movableWorkspaces(
            identity,
            role,
            auth,
            roster ?? (yield* store.sharingRoster(auth)),
          )
        : [];
    // Name each grant only from the entries that the caller may see in the directory.
    const known =
      roster === undefined
        ? { people: [], groups: [] }
        : yield* store.sharingDirectory(auth, identity, undefined, roster);
    const names = new Map<string, unknown>();
    for (const item of Array.isArray(known["people"]) ? known["people"] : []) {
      const person = asDoc(item) ?? {};
      names.set(`${String(person["type"])}\u0000${String(person["value"])}`, person["displayName"]);
    }
    for (const item of Array.isArray(known["groups"]) ? known["groups"] : []) {
      const group = asDoc(item) ?? {};
      names.set(`group\u0000${String(group["value"])}`, group["displayName"]);
    }
    const grants = stored.map((grant): Doc => ({
      ...grant,
      displayName: names.get(`${String(grant["type"])}\u0000${String(grant["value"])}`) ?? null,
    }));
    const summary = audienceSummary(
      role,
      visibility,
      workspace,
      personal ? [] : grants.map(asGrant),
    );
    const payload: Doc = {
      ok: true,
      draftId,
      workspace,
      visibility,
      maxVisibility: personal ? "private" : auth.maxVisibility,
      allowedVisibilities: personal
        ? ["private"]
        : (yield* isArtifact(ctx, draftId))
          ? auth.allowedVisibilities().filter((name) => name !== "link")
          : auth.allowedVisibilities(),
      viewerAuthMode: auth.viewerMode,
      shareUrl: kind === "doc" ? `${publicUrl}/share` : publicUrl,
      publicUrl,
      grants,
      canMoveWorkspace: movable.some((item) => item["name"] !== workspace),
      movableWorkspaces: movable,
      directory: yield* store.sharingDirectory(auth, identity, draft, roster),
      audienceSummary: summary,
      copyNote: copyNote(summary),
    };
    if (role === "owner") {
      payload["seenBy"] = yield* store.seenBy(draft, ctx.listener.ownerLogin ?? null);
    }
    if (!personal && !truthy(identity.passive) && mayExternalShare(identity, role)) {
      payload["publicSharing"] = yield* publicSharingOf(ctx, draft);
    }
    return payload;
  });

/**
 * `change_sharing`: update the visibility or workspace, or grant or revoke one principal. Returns
 * the new sharing JSON.
 */
export const changeSharing = (
  ctx: Ctx,
  identity: Identity,
  ref: string,
  action: string,
  payload: Doc,
): Effect.Effect<Doc, StoreError> =>
  Effect.gen(function* () {
    const { store, config } = ctx.shared;
    const auth = config.auth;
    const [found, role] = yield* sharingTarget(ctx, identity, ref);
    let draft = found;
    const draftId = asString(draft["draftId"]) ?? "";
    const accountId = String(identity.accountId);
    if (action === "update") {
      const visibility = truthy(payload["visibility"]) ? payload["visibility"] : null;
      let workspace = truthy(payload["workspace"]) ? payload["workspace"] : null;
      if (visibility === null && workspace === null) {
        return yield* new InvalidInput({ message: "Send visibility or workspace." });
      }
      if (visibility !== null) {
        if (typeof visibility !== "string" || !Object.hasOwn(VISIBILITY_RANK, visibility)) {
          return yield* new InvalidInput({ message: "visibility is invalid." });
        }
        if ((VISIBILITY_RANK[visibility] ?? 0) > (VISIBILITY_RANK[auth.maxVisibility] ?? 0)) {
          return yield* new PolicyLimit({
            message: `visibility exceeds the server maximum (${auth.maxVisibility}).`,
          });
        }
        if (visibility === "link" && (yield* isArtifact(ctx, draftId))) {
          return yield* new PolicyLimit({
            message: "An interactive artifact cannot be shared by link.",
          });
        }
      }
      if (workspace !== null) {
        if (typeof workspace !== "string" || !WORKSPACE_RE.test(workspace)) {
          return yield* new InvalidInput({ message: "workspace is invalid." });
        }
        if (workspace === draftWorkspace(draft, auth)) {
          workspace = null;
        } else if (
          (role !== "owner" && role !== "admin") ||
          !workspaceAllowed(identity, workspace, auth.policy) ||
          (auth.policy.privateWorkspace(workspace) && role !== "owner")
        ) {
          return yield* new PermissionDenied({
            message: "You cannot move this draft to that workspace.",
          });
        }
      }
      const personal = auth.policy.privateWorkspace(
        typeof workspace === "string" ? workspace : draftWorkspace(draft, auth),
      );
      if (personal && visibility !== null && visibility !== "private") {
        return yield* new PolicyLimit({ message: "Personal workspaces are private." });
      }
      if (
        personal &&
        workspace &&
        ctx.shared.publicShare &&
        (yield* ctx.shared.publicShare.listForDraft(draftId)).length > 0
      ) {
        return yield* new PolicyLimit({
          message: "Revoke internet links before moving this draft.",
        });
      }
      draft = yield* store.setSharing(draftId, {
        workspace: typeof workspace === "string" ? workspace : null,
        visibility: personal ? "private" : typeof visibility === "string" ? visibility : null,
      });
      yield* auditEvent(ctx, "sharing.update", identity as Doc, "draft", draftId, {
        detail: { visibility, workspace },
      });
    } else if (action === "grant") {
      if (auth.policy.privateWorkspace(draftWorkspace(draft, auth))) {
        return yield* new PolicyLimit({
          message: "Move the draft to a shared workspace before granting access.",
        });
      }
      let principalType = payload["type"];
      if (
        principalType === undefined ||
        principalType === null ||
        principalType === "" ||
        principalType === "auto"
      ) {
        principalType = yield* inferGrantType(ctx, identity, payload["value"]);
      }
      const normalized = normalizeGrant(principalType, payload["value"]);
      if (!normalized.ok) {
        return yield* new InvalidInput({ message: normalized.error });
      }
      const grantRole = truthy(payload["role"]) ? payload["role"] : "viewer";
      if (
        typeof grantRole !== "string" ||
        !(GRANT_ROLES as ReadonlyArray<string>).includes(grantRole)
      ) {
        return yield* new InvalidInput({
          message: "role must be viewer, commenter, interactor or editor.",
        });
      }
      const kind = String(principalType);
      yield* store.addGrant(draftId, kind, normalized.value, grantRole, accountId);
      yield* auditEvent(ctx, "sharing.grant", identity as Doc, "draft", draftId, {
        detail: { type: kind, value: normalized.value, role: grantRole },
      });
    } else {
      const principalType = payload["type"];
      const revoked = revokeValue(principalType, payload["value"]);
      if (!revoked.ok) {
        return yield* new InvalidInput({ message: revoked.error });
      }
      const removed = yield* store.removeGrant(draftId, String(principalType), revoked.value);
      if (!removed) {
        return yield* new NotFoundError({ message: "Grant not found." });
      }
      yield* auditEvent(ctx, "sharing.revoke", identity as Doc, "draft", draftId, {
        detail: { type: principalType, value: revoked.value },
      });
    }
    return yield* sharingPayload(ctx, draft, identity, role);
  });

// --- Drafts shared with the caller -------------------------------------------------------------

/** `annotate_drafts`: add the workspace and visibility to each draft, in place. */
export const annotateDrafts = (ctx: Ctx, drafts: Array<Doc>): Array<Doc> => {
  for (const draft of drafts) {
    draft["workspace"] = draftWorkspace(draft, ctx.shared.config.auth);
    draft["visibility"] = effectiveVisibility(draft, ctx.shared.config.auth);
  }
  return drafts;
};

/**
 * The foreign drafts this session can open, with their version counts. Only the rows a grant, a
 * visibility or a workspace can reach are read, never the whole catalog.
 */
const sharedCandidates = (
  ctx: Ctx,
  session: Identity,
): Effect.Effect<Array<CountedDraft>, StorageError> =>
  Effect.gen(function* () {
    const { store, config } = ctx.shared;
    const pairs: Array<readonly [string, string]> = [];
    if (truthy(session.emailVerified) && truthy(session.email) && session.email !== null) {
      pairs.push(["email", String(session.email).toLowerCase()]);
    }
    if (truthy(session.tailscaleLogin) && session.tailscaleLogin !== null) {
      pairs.push(["tailscale_login", String(session.tailscaleLogin).toLowerCase()]);
    }
    for (const group of session.groups ?? []) {
      pairs.push(["group", normalizePrincipalValue(group)]);
    }
    for (const name of Object.keys(session.workspaces ?? {})) {
      pairs.push(["workspace", name]);
    }
    const grants = yield* store.grantsMatching(pairs.slice(0, 500));
    const workspaces = Object.keys(session.workspaces ?? {}).map((name) => name.toLowerCase());
    const { auth } = config;
    const candidates = yield* store.foreignLiveDrafts(String(session.accountId), {
      grantedIds: [...grants.keys()],
      unsetVisibilityOpen: auth.defaultVisibility.trim().toLowerCase() !== "private",
      workspaces,
      unsetWorkspaceMatches: workspaces.includes(auth.policy.legacyWorkspace.toLowerCase()),
    });
    return candidates.filter(({ draft }) => {
      const draftGrants = (grants.get(asString(draft["draftId"]) ?? "") ?? []).map(asGrant);
      return sharedRole(session, draft, draftGrants, auth) !== null;
    });
  });

/** The identity facts that decide what is shared with a session. */
const sharedKey = (session: Identity): string =>
  JSON.stringify([
    session.accountId,
    session.emailVerified === true ? session.email : null,
    session.tailscaleLogin,
    session.groups,
    session.workspaces,
  ]);

/**
 * How many drafts other accounts shared with this session. Cheap on a large catalog: it reads
 * only reachable rows and caches the count until the next catalog write.
 */
export const sharedDraftCount = (
  ctx: Ctx,
  session: Identity,
): Effect.Effect<number, StorageError> =>
  ctx.shared.store.catalogMemo(
    `shared-count:${sharedKey(session)}`,
    Effect.map(sharedCandidates(ctx, session), (rows) => rows.length),
  );

/** `shared_drafts`: the drafts that other accounts shared with this session. */
export const sharedDrafts = (
  ctx: Ctx,
  session: Identity,
): Effect.Effect<Array<Doc>, StorageError> =>
  Effect.gen(function* () {
    const { store } = ctx.shared;
    const shared: Array<Doc> = [];
    for (const { draft, count } of yield* sharedCandidates(ctx, session)) {
      const pub = store.publicDraft(draft, ctx.baseUrl, count ?? 0);
      // The owner's tags, archive state and star are private to the owner.
      Object.assign(pub, {
        tags: [],
        archived: false,
        archivedAt: null,
        favorite: false,
        favoritedAt: null,
      });
      shared.push(pub);
    }
    shared.sort((a, b) =>
      compareText(asString(b["updatedAt"]) ?? "", asString(a["updatedAt"]) ?? ""),
    );
    return annotateDrafts(ctx, shared);
  });

// --- The share page ----------------------------------------------------------------------------

/**
 * `share_return_path`: a safe back path for the share page, or `fallback`. Only a dashboard page
 * or a draft page is a back target. A path with the base path prefix also works.
 */
export const shareReturnPath = (ctx: Ctx, value: unknown, fallback: string): string => {
  const base = prefixOf(ctx.baseUrl);
  const candidates: Array<unknown> = [value];
  if (base !== "" && typeof value === "string" && value.startsWith(`${base}/`)) {
    candidates.push(value.slice(base.length));
  }
  for (const candidate of candidates) {
    const path = safeNextPath(candidate, "");
    const bare = path.split("?", 1)[0] ?? "";
    if (
      bare === "/dashboard" ||
      bare.startsWith("/dashboard/") ||
      bare.startsWith("/d/") ||
      bare.startsWith("/f/")
    ) {
      return path;
    }
  }
  return fallback;
};

/** `share_page`: the Quick-Share page, or its sharing JSON for the dashboard sheet. */
export const sharePage = (
  ctx: Ctx,
  session: Identity,
  ref: string,
  nonce: string,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const [draft, role] = yield* dashboardRole(ctx, session, ref);
    const query = queryValues(ctx.query);
    const asJson = query["format"] === "json" || wantsJson(ctx);
    if (draft === undefined || role === null) {
      // One 404 for a missing, disabled or unshared draft. The caller counts it as a viewer miss.
      return asJson ? jsonError(404, "Draft not found.") : notFoundReply(ctx);
    }
    if (!canEdit(role)) {
      return redirect(
        ctx,
        draftKind(draft) === "doc" ? `/d/${draftSlug(draft)}/share` : `/f/${draftSlug(draft)}`,
      );
    }
    const sharing = yield* sharingPayload(ctx, draft, session, role);
    const returnPath = shareReturnPath(
      ctx,
      query["return"],
      `/dashboard/drafts/${asString(draft["draftId"]) ?? ""}`,
    );
    if (asJson) {
      return json(200, sharing);
    }
    const workspaces = session.workspaces;
    const chrome = chromeOf({
      baseUrl: ctx.baseUrl,
      session: session as Doc,
      theme: webTheme(ctx),
      nav: "drafts",
      canPublish: canPublish(session, ctx.shared.config.auth),
      workspaces:
        typeof workspaces === "object" && workspaces !== null ? Object.keys(workspaces).sort() : [],
      now: Date.now(),
    });
    const title = asString(draft["title"]) ?? asString(draft["draftId"]) ?? "Draft";
    return yield* managementReply(
      shareProps(
        chrome,
        { title: title === "" ? "Draft" : title, role, returnPath, tab: query["tab"] },
        sharing,
      ),
      nonce,
      "Share",
    );
  });
