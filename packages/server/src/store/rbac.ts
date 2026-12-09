/**
 * Role-based access: `RBACPolicy`, `AuthConfig` and the role helpers of `tailplan_server.py`
 * (`effective_visibility`, `draft_workspace`, `shared_role`, `draft_role`, `publish_workspaces`,
 * `can_publish`, `audience_summary`).
 *
 * The policy file is checked by the `@pressbed/core` schema, so an unknown field or a bad rule
 * fails with the same text as Python. Everything here is pure except `RBACPolicy.load`.
 */
import { Effect, Predicate, Schema } from "effect";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import {
  EMAIL_RE,
  RbacPolicyJson,
  VISIBILITIES,
  WORKSPACE_ROLES,
  normalizeRule,
} from "@pressbed/core/schemas";
import type { NormalizedRbacRule } from "@pressbed/core/schemas";
import { PolicyLoadError } from "./errors.ts";
import { DEFAULT_SESSION_TTL } from "./limits.ts";
import type { Doc } from "./util.ts";
import { asDoc, asString } from "./util.ts";

export const VISIBILITY_RANK: Readonly<Record<string, number>> = Object.fromEntries(
  VISIBILITIES.map((name, rank) => [name, rank]),
);

/**
 * The level of a workspace by name, from the record's own keys only. A name such as `constructor`
 * or `toString` is user data and must never reach `Object.prototype`.
 */
const ownLevel = (workspaces: Readonly<Record<string, string>>, name: string): string | undefined =>
  Object.hasOwn(workspaces, name) ? workspaces[name] : undefined;

export const ROLE_RANK: Readonly<Record<string, number>> = {
  viewer: 1,
  editor: 2,
  admin: 3,
  owner: 4,
};

/** Lowercase, strip, and drop leading slashes: `_normalize_principal_value`. */
export const normalizePrincipalValue = (value: string): string =>
  value.trim().replace(/^\/+/u, "").toLowerCase();

/** Roles for a signed-in user, from the policy or the open default. */
export interface ResolvedRoles {
  readonly instanceRole: "admin" | "auditor" | null;
  readonly workspaces: Readonly<Record<string, string>>;
  readonly defaultWorkspace: string;
}

export interface ResolveClaims {
  readonly email?: string | null | undefined;
  readonly emailVerified: boolean;
  readonly groups: ReadonlyArray<string>;
  readonly tailscaleLogin?: string | null | undefined;
}

// Python rejects any field it does not know, so an excess property is an error here too.
const decodePolicy = Schema.decodeUnknownEffect(RbacPolicyJson, { onExcessProperty: "error" });

export class RBACPolicy {
  readonly configured: boolean;
  readonly legacyWorkspace: string;
  readonly defaultWorkspace: string;
  readonly rules: ReadonlyArray<NormalizedRbacRule>;

  constructor(
    data: {
      readonly legacy_workspace?: string | undefined;
      readonly default_workspace?: string | undefined;
      readonly rules?: ReadonlyArray<Parameters<typeof normalizeRule>[0]> | undefined;
    } | null,
  ) {
    this.configured = data !== null;
    this.legacyWorkspace = data?.legacy_workspace ?? "owner";
    this.defaultWorkspace = data?.default_workspace ?? this.legacyWorkspace;
    this.rules = (data?.rules ?? []).map(normalizeRule);
  }

  /** The policy of a data folder that has no `rbac-policy.json`. */
  static readonly open: RBACPolicy = new RBACPolicy(null);

  /**
   * A small-team policy from two email lists (`PRESSBED_ADMIN_EMAILS`, `PRESSBED_VIEWER_EMAILS`).
   *
   * The policy is `configured` and deny by default: a user with no listed email gets no roles. An
   * email rule matches only a verified, well-formed address (see `resolve`). An admin gets the
   * instance `admin` role and `admin` on the default workspace; a viewer gets `viewer` there. An
   * address on both lists keeps the higher role. Each address must be a valid email.
   */
  static fromEmails(lists: {
    readonly admins: ReadonlyArray<string>;
    readonly viewers: ReadonlyArray<string>;
  }): RBACPolicy {
    const workspace = "owner";
    const clean = (emails: ReadonlyArray<string>) => [
      ...new Set(emails.map((email) => email.trim().toLowerCase()).filter((email) => email !== "")),
    ];
    return new RBACPolicy({
      legacy_workspace: workspace,
      default_workspace: workspace,
      rules: [
        ...clean(lists.admins).map((email) => ({
          match: { email },
          instance_role: "admin" as const,
          workspaces: { [workspace]: "admin" as const },
          default_workspace: workspace,
        })),
        ...clean(lists.viewers).map((email) => ({
          match: { email },
          workspaces: { [workspace]: "viewer" as const },
          default_workspace: workspace,
        })),
      ],
    });
  }

  /** Load a policy file. An unreadable file or an invalid policy is a `PolicyLoadError`. */
  static load(path: string | null | undefined): Effect.Effect<RBACPolicy, PolicyLoadError> {
    if (path === null || path === undefined || path === "") {
      return Effect.succeed(RBACPolicy.open);
    }
    const expanded = path.startsWith("~") ? `${homedir()}${path.slice(1)}` : path;
    return Effect.try({
      try: () => readFileSync(expanded, "utf8"),
      catch: () => new PolicyLoadError({ message: "cannot read RBAC policy file." }),
    }).pipe(
      Effect.flatMap((text) =>
        decodePolicy(text).pipe(
          Effect.mapError(() => new PolicyLoadError({ message: "invalid RBAC policy file." })),
        ),
      ),
      Effect.map((data) => new RBACPolicy(data)),
    );
  }

  /** Roles for the claims, or `null` when no rule matches. */
  resolve(claims: ResolveClaims): ResolvedRoles | null {
    let emailKey: string | null =
      claims.email && claims.emailVerified ? claims.email.trim().toLowerCase() : null;
    if (emailKey !== null && !EMAIL_RE.test(emailKey)) {
      emailKey = null;
    }
    const loginKey = claims.tailscaleLogin ? claims.tailscaleLogin.trim().toLowerCase() : null;
    const groupKeys = new Set(claims.groups.map(normalizePrincipalValue));
    const matched = this.rules.filter(
      (rule) =>
        (rule.group === null || groupKeys.has(rule.group)) &&
        (rule.email === null || rule.email === emailKey) &&
        (rule.tailscaleLogin === null || rule.tailscaleLogin === loginKey),
    );
    if (matched.length === 0) {
      return null;
    }
    let instanceRole: "admin" | "auditor" | null = null;
    const workspaces: Record<string, string> = {};
    let preferred: string | null = null;
    for (const rule of matched) {
      if (
        rule.instanceRole === "admin" ||
        (rule.instanceRole === "auditor" && instanceRole === null)
      ) {
        instanceRole = rule.instanceRole;
      }
      for (const [name, level] of Object.entries(rule.workspaces)) {
        if ((ROLE_RANK[level] ?? 0) > (ROLE_RANK[ownLevel(workspaces, name) ?? ""] ?? 0)) {
          // `defineProperty`, so a workspace named `__proto__` stays a plain own key.
          Object.defineProperty(workspaces, name, {
            value: level,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }
      preferred = preferred ?? rule.defaultWorkspace;
    }
    return {
      instanceRole,
      workspaces,
      defaultWorkspace: preferred ?? this.defaultWorkspace,
    };
  }

  /** Roles for a signed-in user when no policy file is set. */
  openRoles(): ResolvedRoles {
    return {
      instanceRole: null,
      workspaces: { [this.defaultWorkspace]: "viewer" },
      defaultWorkspace: this.defaultWorkspace,
    };
  }
}

export const WORKSPACE_ROLE_NAMES: ReadonlyArray<string> = WORKSPACE_ROLES;

export interface AuthConfigInit {
  readonly modes?: ReadonlyArray<string>;
  readonly policy?: RBACPolicy;
  readonly viewerMode?: string;
  readonly maxVisibility?: string;
  readonly sessionTtl?: number;
  readonly linkEmails?: Iterable<string>;
}

/** The sign-in, role and sharing settings that both listeners share. */
export class AuthConfig {
  readonly modes: ReadonlyArray<string>;
  readonly policy: RBACPolicy;
  readonly viewerMode: string;
  readonly maxVisibility: string;
  readonly sessionTtl: number;
  readonly linkEmails: ReadonlySet<string>;

  constructor(init: AuthConfigInit = {}) {
    this.modes = init.modes ?? ["api_key", "tailscale"];
    this.policy = init.policy ?? RBACPolicy.open;
    this.viewerMode = init.viewerMode ?? "network";
    this.maxVisibility = init.maxVisibility ?? "link";
    this.sessionTtl = init.sessionTtl ?? DEFAULT_SESSION_TTL;
    this.linkEmails = new Set([...(init.linkEmails ?? [])].map((email) => email.toLowerCase()));
  }

  get defaultVisibility(): string {
    return this.viewerMode === "network" ? "link" : "workspace";
  }

  allowedVisibilities(): ReadonlyArray<string> {
    const cap = VISIBILITY_RANK[this.maxVisibility] ?? 0;
    return VISIBILITIES.filter((name) => (VISIBILITY_RANK[name] ?? 0) <= cap);
  }
}

/** A signed-in or passive caller, as the sharing helpers read it. */
export interface Identity {
  readonly accountId?: string | null;
  readonly email?: string | null;
  readonly emailVerified?: boolean;
  readonly tailscaleLogin?: string | null;
  readonly groups?: ReadonlyArray<string>;
  readonly workspaces?: Readonly<Record<string, string>>;
  readonly defaultWorkspace?: string | null;
  readonly instanceRole?: string | null;
  readonly policyMatched?: boolean;
  readonly passive?: boolean;
  readonly ownerLogin?: string | null;
}

export interface Grant {
  readonly type: string;
  readonly value: string;
  readonly role: string;
  readonly displayName?: string | null;
}

/** The draft visibility, capped by the server maximum. */
export const effectiveVisibility = (draft: Doc, auth: AuthConfig): string => {
  const raw = asString(draft["visibility"]);
  let value = raw !== undefined && raw !== "" ? raw : auth.defaultVisibility;
  if (!Object.hasOwn(VISIBILITY_RANK, value)) {
    value = "private";
  }
  return (VISIBILITY_RANK[value] ?? 0) <= (VISIBILITY_RANK[auth.maxVisibility] ?? 0)
    ? value
    : auth.maxVisibility;
};

export const draftWorkspace = (draft: Doc, auth: AuthConfig): string => {
  const value = asString(draft["workspace"]);
  return value !== undefined && value !== "" ? value : auth.policy.legacyWorkspace;
};

const bestRole = (...roles: ReadonlyArray<string | null | undefined>): string | null => {
  const ranked = roles.filter(Predicate.isString).filter((role) => role !== "");
  let best: string | null = null;
  for (const role of ranked) {
    if (best === null || (ROLE_RANK[role] ?? 0) > (ROLE_RANK[best] ?? 0)) {
      best = role;
    }
  }
  return best;
};

/** The role from grants and workspace membership only. */
export const sharedRole = (
  identity: Identity,
  draft: Doc,
  grants: ReadonlyArray<Grant>,
  auth: AuthConfig,
): string | null => {
  let email: string | null = identity.emailVerified === true ? (identity.email ?? null) : null;
  if (email === null || !EMAIL_RE.test(email.trim().toLowerCase())) {
    email = null;
  }
  const login = (identity.tailscaleLogin ?? "").trim().toLowerCase() || null;
  const groups = new Set((identity.groups ?? []).map(normalizePrincipalValue));
  const workspaces = identity.workspaces ?? {};
  const roles: Array<string | null> = [];
  for (const grant of grants) {
    if (
      (grant.type === "email" && email !== null && grant.value === email.toLowerCase()) ||
      (grant.type === "tailscale_login" && login !== null && grant.value === login) ||
      (grant.type === "group" && groups.has(grant.value)) ||
      (grant.type === "workspace" && ownLevel(workspaces, grant.value) !== undefined)
    ) {
      roles.push(grant.role);
    }
  }
  const member = ownLevel(workspaces, draftWorkspace(draft, auth));
  if (member === "admin") {
    roles.push("editor");
  } else if (
    member !== undefined &&
    (VISIBILITY_RANK[effectiveVisibility(draft, auth)] ?? 0) >= (VISIBILITY_RANK["workspace"] ?? 0)
  ) {
    roles.push(member);
  }
  return bestRole(...roles);
};

const ownerOf = (draft: Doc): string => asString(draft["accountId"]) ?? "local";

const passiveRole = (
  identity: Identity,
  draft: Doc,
  grants: ReadonlyArray<Grant>,
  auth: AuthConfig,
  visibility: string,
): string | null => {
  if (identity.ownerLogin && ownerOf(draft) === "local") {
    return "viewer";
  }
  let open: string | null =
    (VISIBILITY_RANK[visibility] ?? 0) >= (VISIBILITY_RANK["authenticated"] ?? 0) ? "viewer" : null;
  if (identity.policyMatched !== true) {
    open = visibility === "link" ? "viewer" : null;
  }
  return bestRole(sharedRole(identity, draft, grants, auth), open) === null ? null : "viewer";
};

/** `viewer`, `editor`, `admin` or `owner` for the identity, or `null` for no access. */
export const draftRole = (
  identity: Identity | null,
  draft: Doc,
  grants: ReadonlyArray<Grant>,
  auth: AuthConfig,
): string | null => {
  const visibility = effectiveVisibility(draft, auth);
  if (identity === null) {
    return visibility === "link" && auth.viewerMode !== "session" ? "viewer" : null;
  }
  if (identity.passive === true) {
    return passiveRole(identity, draft, grants, auth, visibility);
  }
  const accountId = identity.accountId;
  if (
    accountId !== null &&
    accountId !== undefined &&
    accountId !== "anonymous" &&
    ownerOf(draft) === accountId
  ) {
    return "owner";
  }
  if (identity.instanceRole === "admin") {
    return "admin";
  }
  let open: string | null =
    (VISIBILITY_RANK[visibility] ?? 0) >= (VISIBILITY_RANK["authenticated"] ?? 0) ? "viewer" : null;
  if (identity.policyMatched === false) {
    // A login that no RBAC rule names is a tailnet guest. It reads only drafts shared with it by
    // name or by link, never every `authenticated` draft.
    open = visibility === "link" ? "viewer" : null;
  }
  return bestRole(sharedRole(identity, draft, grants, auth), open);
};

/** True when the identity may place drafts in the workspace by name. */
export const workspaceAllowed = (identity: Identity, workspace: string): boolean =>
  identity.instanceRole === "admin" ||
  (ROLE_RANK[ownLevel(identity.workspaces ?? {}, workspace) ?? ""] ?? 0) >=
    (ROLE_RANK["editor"] ?? 0);

/** The workspaces the identity may publish to. The default workspace comes first. */
export const publishWorkspaces = (
  identity: Identity | null,
  auth: AuthConfig,
): ReadonlyArray<string> => {
  if (identity === null) {
    return [];
  }
  const policy = auth.policy;
  const preferred = identity.defaultWorkspace || policy.defaultWorkspace;
  const roles = identity.workspaces ?? {};
  const names = new Set(
    Object.entries(roles)
      .filter(([, level]) => (ROLE_RANK[level] ?? 0) >= (ROLE_RANK["editor"] ?? 0))
      .map(([name]) => name),
  );
  if (!policy.configured) {
    names.add(preferred);
  } else if (identity.instanceRole === "admin") {
    for (const name of Object.keys(roles)) {
      names.add(name);
    }
    names.add(preferred);
    names.add(policy.defaultWorkspace);
    names.add(policy.legacyWorkspace);
    for (const rule of policy.rules) {
      for (const name of Object.keys(rule.workspaces)) {
        names.add(name);
      }
    }
  }
  if (names.size === 0) {
    return [];
  }
  const sorted = [...names].sort();
  const first = names.has(preferred) ? preferred : (sorted[0] ?? preferred);
  return [first, ...sorted.filter((name) => name !== first)];
};

/** True when the identity may publish drafts here. */
export const canPublish = (identity: Identity | null, auth: AuthConfig): boolean => {
  if (identity === null) {
    return false;
  }
  if (!auth.policy.configured || identity.instanceRole === "admin") {
    return true;
  }
  return Object.values(identity.workspaces ?? {}).some(
    (level) => (ROLE_RANK[level] ?? 0) >= (ROLE_RANK["editor"] ?? 0),
  );
};

const joinNames = (names: ReadonlyArray<string>): string =>
  names.length === 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

const capitalize = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** One plain line that says who can open the draft. */
export const audienceSummary = (
  role: string | null,
  visibility: string,
  workspace: string,
  grants: ReadonlyArray<Grant>,
): string => {
  const owner = role === "owner" ? "You" : "The owner";
  const sentences: Array<string> = [];
  let ownerListed = false;
  const openTo: Record<string, string> = {
    link: "Anyone with the link",
    authenticated: "Everyone signed in",
    workspace: `Members of the ${workspace} workspace`,
  };
  const opener = openTo[visibility];
  if (opener !== undefined) {
    sentences.push(`${opener} can open this`);
  }
  for (const [level, verb] of [
    ["editor", "edit"],
    ["viewer", "view"],
  ] as const) {
    const wanted = grants.filter((grant) => grant.role === level);
    let named = wanted
      .filter((grant) => grant.type === "workspace")
      .map((grant) => `${capitalize(grant.value)} workspace`);
    named = [
      ...named,
      ...wanted.filter((grant) => grant.type === "group").map((grant) => `${grant.value} group`),
    ];
    const humans = wanted.filter(
      (grant) => grant.type === "email" || grant.type === "tailscale_login",
    );
    if (humans.length > 0) {
      const names = humans.map((grant) => grant.displayName ?? "");
      const label =
        humans.length <= 2 &&
        humans.every((grant, index) => names[index] && names[index] !== grant.value)
          ? names
          : [humans.length === 1 ? "1 person" : `${humans.length} people`];
      if (named.length > 0 || ownerListed) {
        named = [...named, ...label];
      } else {
        named = [owner, ...label];
        ownerListed = true;
      }
    }
    if (named.length > 0) {
      sentences.push(`${joinNames(named)} can ${verb}`);
    }
  }
  if (sentences.length === 0) {
    return `Only ${owner.toLowerCase()} can open this`;
  }
  return sentences.map(capitalize).join("; ");
};

/** Read a draft doc field as a record for the helpers above. */
export const draftDoc = (value: unknown): Doc => asDoc(value) ?? {};
