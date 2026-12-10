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
  ROLE_RANK,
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
import type { Grant, Identity } from "../../store/rbac.ts";
import * as Sharing from "../../store/sharing.ts";
import type { Roster } from "../../store/sharing.ts";
import { asDoc, asString, compareText, truthy } from "../../store/util.ts";
import type { Doc } from "../../store/util.ts";
import { renderManagement } from "../../ui/document.ts";
import { pageReply } from "../../ui/reply.ts";
import { chromeOf, shareProps } from "../../ui/session.ts";
import type { Ctx, Early, Reply } from "../context.ts";
import { parseQs } from "@pressbed/themes/pyurl";
import { json, prefixOf, redirect } from "../reply.ts";
import { DASHBOARD_THEMES, WORKSPACE_RE, safeNextPath } from "../security.ts";
import { auditEvent, cookieValue, notFoundReply, wantsJson } from "../session.ts";
import { mayExternalShare, publicSharingOf } from "./public-shares.ts";

const { EMAIL_RE, GRANT_ROLES, TAILSCALE_LOGIN_RE, normalizeGrant, revokeValue } = Schemas;

/** `{key: values[-1]}` of a parsed query string. */
const lastValues = (query: string): Record<string, string> => {
  const result: Record<string, string> = {};
  for (const [key, values] of Object.entries(parseQs(query))) {
    result[key] = values.at(-1) ?? "";
  }
  return result;
};

const trimSlash = (text: string): string => text.replace(/\/+$/, "");

/** The slug of a draft, else its id: the last part of its public URL. */
const draftSlug = (draft: Doc): string =>
  asString(draft["slug"]) || asString(draft["draftId"]) || "";

const asGrant = (doc: Doc): Grant => ({
  type: asString(doc["type"]) ?? "",
  value: asString(doc["value"]) ?? "",
  role: asString(doc["role"]) ?? "",
  ...(typeof doc["displayName"] === "string" ? { displayName: doc["displayName"] } : {}),
});

/** `Handler.web_theme`: the theme cookie when it is a known theme, else `system`. */
const webTheme = (ctx: Ctx): string => {
  const theme = cookieValue(ctx, "tailplan_theme");
  return (DASHBOARD_THEMES as ReadonlyArray<string>).includes(theme) ? theme : "system";
};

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
 * `sharing_target`: a draft and the caller role. Sharing changes need editor or higher. A disabled
 * draft is gone for everyone but the owner and admin.
 */
export const sharingTarget = (
  ctx: Ctx,
  identity: Identity,
  ref: string,
): Effect.Effect<readonly [Doc, string], StoreError> =>
  Effect.gen(function* () {
    const { store, config } = ctx.shared;
    const draft = yield* store.resolveDraft(ref);
    let role: string | null = null;
    if (draft !== undefined) {
      const grants = yield* store.listGrants(asString(draft["draftId"]) ?? "");
      role = draftRole(identity, draft, grants.map(asGrant), config.auth);
      if (role !== "owner" && role !== "admin" && truthy(draft["disabledAt"])) {
        role = null;
      }
    }
    if (draft === undefined || role === null) {
      return yield* new NotFoundError({ message: "Draft not found." });
    }
    if ((ROLE_RANK[role] ?? 0) < (ROLE_RANK["editor"] ?? 0)) {
      return yield* new PermissionDenied({ message: "Editor role required." });
    }
    return [draft, role] as const;
  });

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
    const draft = yield* store.resolveDraft(ref);
    if (draft === undefined) {
      return [undefined, null] as const;
    }
    const grants = yield* store.listGrants(asString(draft["draftId"]) ?? "");
    let role = draftRole(session, draft, grants.map(asGrant), config.auth);
    if (role !== "owner" && role !== "admin" && truthy(draft["disabledAt"])) {
      role = null;
    }
    return [draft, role] as const;
  });

// --- Roster and directory ----------------------------------------------------------------------

/** `sharing_roster`: every known person and group. The caller must filter it by workspace. */
export const sharingRoster = (ctx: Ctx): Effect.Effect<Roster, StorageError> =>
  ctx.shared.store.sharingRoster(ctx.shared.config.auth);

/** `workspace_names`: the workspace names the caller may see in the directory. */
export const workspaceNames = (ctx: Ctx, identity: Identity): Set<string> =>
  Sharing.workspaceNames(identity, ctx.shared.config.auth);

/** `sharing_directory`: the people, groups and workspaces the caller may pick for a grant. */
export const sharingDirectory = (
  ctx: Ctx,
  identity: Identity | null,
  draft?: Doc,
  roster?: Roster,
): Effect.Effect<Doc, StorageError> =>
  ctx.shared.store.sharingDirectory(ctx.shared.config.auth, identity, draft, roster);

/**
 * `rank_directory`: the grant picks in suggestion order. The ranking is private to the store, so
 * this runs the directory for `draft` and returns its `ranked` list.
 */
export const rankDirectory = (
  ctx: Ctx,
  identity: Identity,
  draft: Doc,
  roster?: Roster,
): Effect.Effect<Array<Doc>, StorageError> =>
  Effect.map(sharingDirectory(ctx, identity, draft, roster), (directory) => {
    const ranked = directory["ranked"];
    return Array.isArray(ranked) ? ranked.map((item) => asDoc(item) ?? {}) : [];
  });

/** `workspace_cards`: a card for each workspace name, with its member count and groups. */
export const workspaceCards = (names: Iterable<string>, roster: Roster): Array<Doc> =>
  Sharing.workspaceCards(names, roster);

/** `movable_workspaces`: where the caller may move the draft. Only an owner or admin may move it. */
export const movableWorkspaces = (
  ctx: Ctx,
  identity: Identity,
  role: string | null,
  roster?: Roster,
): Effect.Effect<Array<Doc>, StorageError> =>
  Effect.gen(function* () {
    if (role !== "owner" && role !== "admin") {
      return [];
    }
    const known = roster ?? (yield* sharingRoster(ctx));
    return Sharing.movableWorkspaces(identity, role, ctx.shared.config.auth, known);
  });

/** `seen_by`: who opened the draft, newest first. Only the owner may read it. */
export const seenBy = (ctx: Ctx, draft: Doc): Effect.Effect<Array<Doc>, StorageError> =>
  ctx.shared.store.seenBy(draft, ctx.listener.ownerLogin ?? null);

/** `visible_groups`: the policy groups the caller may see. An admin sees all. */
export const visibleGroups = (ctx: Ctx, identity: Identity): Set<string> =>
  Sharing.visibleGroups(identity, ctx.shared.config.auth);

/** `single_predicate`: true when a rule matches on one predicate. */
export const singlePredicate = Sharing.singlePredicate;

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
    if (visibleGroups(ctx, identity).has(normalizePrincipalValue(text))) {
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
    const publicUrl = `${trimSlash(ctx.baseUrl)}/d/${draftSlug(draft)}`;
    const stored = yield* store.listGrants(draftId);
    const workspace = draftWorkspace(draft, auth);
    const visibility = effectiveVisibility(draft, auth);
    const roster = truthy(identity.passive) ? undefined : yield* sharingRoster(ctx);
    const movable = yield* movableWorkspaces(ctx, identity, role, roster);
    // Name each grant only from the entries that the caller may see in the directory.
    const known =
      roster === undefined
        ? { people: [], groups: [] }
        : yield* sharingDirectory(ctx, identity, undefined, roster);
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
    const summary = audienceSummary(role, visibility, workspace, grants.map(asGrant));
    const payload: Doc = {
      ok: true,
      draftId,
      workspace,
      visibility,
      maxVisibility: auth.maxVisibility,
      allowedVisibilities: auth.allowedVisibilities(),
      viewerAuthMode: auth.viewerMode,
      shareUrl: `${publicUrl}/share`,
      publicUrl,
      grants,
      canMoveWorkspace: movable.some((item) => item["name"] !== workspace),
      movableWorkspaces: movable,
      directory: yield* sharingDirectory(ctx, identity, draft, roster),
      audienceSummary: summary,
      copyNote: copyNote(summary),
    };
    if (role === "owner") {
      payload["seenBy"] = yield* seenBy(ctx, draft);
    }
    if (!truthy(identity.passive) && mayExternalShare(identity, role)) {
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
      }
      if (workspace !== null) {
        if (typeof workspace !== "string" || !WORKSPACE_RE.test(workspace)) {
          return yield* new InvalidInput({ message: "workspace is invalid." });
        }
        if (workspace === draftWorkspace(draft, auth)) {
          workspace = null;
        } else if (
          (role !== "owner" && role !== "admin") ||
          !workspaceAllowed(identity, workspace)
        ) {
          return yield* new PermissionDenied({
            message: "You cannot move this draft to that workspace.",
          });
        }
      }
      draft = yield* store.setSharing(draftId, {
        workspace: typeof workspace === "string" ? workspace : null,
        visibility: typeof visibility === "string" ? visibility : null,
      });
      yield* auditEvent(ctx, "sharing.update", identity as Doc, "draft", draftId, {
        detail: { visibility, workspace },
      });
    } else if (action === "grant") {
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
        return yield* new InvalidInput({ message: "role must be viewer or editor." });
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

/** `shared_drafts`: the drafts that other accounts shared with this session. */
export const sharedDrafts = (
  ctx: Ctx,
  session: Identity,
): Effect.Effect<Array<Doc>, StorageError> =>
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
    const shared: Array<Doc> = [];
    for (const { draft, count } of yield* store.foreignLiveDrafts(String(session.accountId))) {
      const draftGrants = (grants.get(asString(draft["draftId"]) ?? "") ?? []).map(asGrant);
      if (sharedRole(session, draft, draftGrants, config.auth) !== null) {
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
    if (bare === "/dashboard" || bare.startsWith("/dashboard/") || bare.startsWith("/d/")) {
      return path;
    }
  }
  return fallback;
};

/** `share_json`: the sharing JSON. The page app draws the panel from it. */
export const shareJson = (sharing: Doc): Doc => ({ ...sharing });

/** `share_page`: the Quick-Share page, or its sharing JSON for the dashboard sheet. */
export const sharePage = (
  ctx: Ctx,
  session: Identity,
  ref: string,
  nonce: string,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const [draft, role] = yield* dashboardRole(ctx, session, ref);
    const query = lastValues(ctx.query);
    const asJson = query["format"] === "json" || wantsJson(ctx);
    if (draft === undefined || role === null) {
      // One 404 for a missing, disabled or unshared draft. The caller counts it as a viewer miss.
      return asJson ? json(404, { ok: false, error: "Draft not found." }) : notFoundReply(ctx);
    }
    if (role === "viewer") {
      return redirect(ctx, `/d/${draftSlug(draft)}/share`);
    }
    const sharing = yield* sharingPayload(ctx, draft, session, role);
    const returnPath = shareReturnPath(
      ctx,
      query["return"],
      `/dashboard/drafts/${asString(draft["draftId"]) ?? ""}`,
    );
    if (asJson) {
      return json(200, shareJson(sharing));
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
    const rendered = yield* renderManagement(
      shareProps(
        chrome,
        { title: title === "" ? "Draft" : title, role, returnPath, tab: query["tab"] },
        sharing,
      ),
      nonce,
      "Share",
    );
    return pageReply(200, rendered, { web: true, scriptNonce: nonce });
  });
