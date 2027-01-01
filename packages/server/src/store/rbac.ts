import { Clock, Effect, FileSystem, Option, Schema } from "effect";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import {
  EMAIL_RE,
  PersonalGrantsJson,
  RbacPolicyJson,
  VISIBILITIES,
  normalizeRule,
} from "@pressbed/core/schemas";
import type { NormalizedRbacRule, RbacPolicy } from "@pressbed/core/schemas";
import { oidcAccountId } from "@pressbed/core/oidc";
import { PolicyLoadError } from "./errors.ts";
import { DEFAULT_SESSION_TTL } from "./accounts.ts";
import type { Doc } from "./util.ts";
import { asString } from "./util.ts";

export const VISIBILITY_RANK: Readonly<Record<string, number>> = Object.fromEntries(
  VISIBILITIES.map((name, rank) => [name, rank]),
);

/**
 * The level of a workspace by name, from the record's own keys only. A name such as `constructor`
 * or `toString` is user data and must never reach `Object.prototype`.
 */
const ownLevel = (workspaces: Readonly<Record<string, string>>, name: string): string | undefined =>
  Object.hasOwn(workspaces, name) ? workspaces[name] : undefined;

/**
 * The role ladder. The first four rungs are the Canvi tiers 1 to 4 and are also the grant roles;
 * `admin` and `owner` sit above them (both are Canvi tier 5, see `canviTierOf`).
 */
export const ROLE_RANK: Readonly<Record<string, number>> = {
  viewer: 1,
  commenter: 2,
  interactor: 3,
  editor: 4,
  admin: 5,
  owner: 6,
};

type RoleLevel = string | null | undefined;

const roleRank = (role: RoleLevel): number =>
  role !== null && role !== undefined && Object.hasOwn(ROLE_RANK, role)
    ? (ROLE_RANK[role] ?? 0)
    : 0;

const visibilityRank = (visibility: string): number => VISIBILITY_RANK[visibility] ?? 0;

/** True for any known role: `viewer` and above. */
export const canView = (role: RoleLevel): boolean => roleRank(role) >= roleRank("viewer");

/** True for `commenter` and above. */
export const canComment = (role: RoleLevel): boolean => roleRank(role) >= roleRank("commenter");

/** True for `interactor` and above. */
export const canInteract = (role: RoleLevel): boolean => roleRank(role) >= roleRank("interactor");

/** True for `editor` and above. Every editor-only route and view gates on this, never on `viewer`. */
export const canEdit = (role: RoleLevel): boolean => roleRank(role) >= roleRank("editor");

/** True for the draft owner only. */
export const isOwner = (role: RoleLevel): boolean => role === "owner";

/** The Canvi tier (1 to 5) of a role. `admin` and `owner` are both 5; no access is 0. */
export const canviTierOf = (role: RoleLevel): number => Math.min(roleRank(role), 5);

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
const decodeGrants = Schema.decodeUnknownEffect(PersonalGrantsJson, { onExcessProperty: "error" });

export interface SubjectAccess extends ResolvedRoles {
  readonly accountId: string;
  readonly grantId?: string;
  readonly delegatedGrant?: string | undefined;
}

interface SubjectClaims extends ResolveClaims {
  readonly issuer: string;
  readonly subject: string;
}

export class RBACPolicy {
  readonly configured: boolean;
  readonly legacyWorkspace: string;
  readonly defaultWorkspace: string;
  readonly rules: ReadonlyArray<NormalizedRbacRule>;
  readonly personal: RbacPolicy["personal_workspaces"];
  private readonly files: FileSystem.FileSystem | undefined;

  constructor(
    data: {
      readonly legacy_workspace?: string | undefined;
      readonly default_workspace?: string | undefined;
      readonly personal_workspaces?: RbacPolicy["personal_workspaces"];
      readonly rules?: ReadonlyArray<Parameters<typeof normalizeRule>[0]> | undefined;
    } | null,
    files?: FileSystem.FileSystem,
  ) {
    this.files = files;
    this.configured = data !== null;
    this.personal = data?.personal_workspaces;
    this.legacyWorkspace = data?.legacy_workspace ?? "owner";
    this.defaultWorkspace = data?.default_workspace ?? this.legacyWorkspace;
    this.rules = (data?.rules ?? []).map(normalizeRule);
  }

  privateWorkspace(name: string): boolean {
    return (
      this.personal !== undefined &&
      (name.startsWith("personal-") || this.personal.bindings.some((row) => row.workspace === name))
    );
  }

  readGrants() {
    const file = this.personal?.grants_file;
    if (file === undefined) return Effect.succeed([]);
    const unreadable = () => new PolicyLoadError({ message: "Cannot read the grants file." });
    if (!this.files) return Effect.fail(unreadable());
    return this.files.readFileString(file).pipe(
      Effect.mapError(unreadable),
      Effect.flatMap((text) =>
        decodeGrants(text).pipe(
          Effect.mapError(() => new PolicyLoadError({ message: "Invalid grants file." })),
        ),
      ),
      Effect.map(({ grants }) => grants),
    );
  }

  subjectAccess(
    claims: SubjectClaims,
    enrolled: boolean,
  ): Effect.Effect<SubjectAccess | undefined> {
    const { issuer, subject, groups } = claims;
    const personal = this.personal;
    const matches = (row: { issuer: string; subject: string }) =>
      row.issuer === issuer && row.subject === subject;
    const binding = personal?.bindings.find(matches);
    const accountId = binding?.account_id ?? oidcAccountId(issuer, subject);
    const shared = this.resolve(claims);
    if (
      !personal ||
      personal.bindings.some((row) => row.account_id === accountId && !matches(row))
    ) {
      return Effect.succeed(undefined);
    }
    const group = binding === undefined ? personal.group : binding.group;
    const grantId =
      group !== undefined &&
      claims.emailVerified &&
      groups.includes(group) &&
      (binding?.required_groups ?? []).every((name) => groups.includes(name))
        ? Effect.gen({ self: this }, function* () {
            const grants = yield* this.readGrants().pipe(Effect.orElseSucceed(() => []));
            const grant = grants.find(matches);
            const now = (yield* Clock.currentTimeMillis) / 1000;
            return grant !== undefined && grant.group === group && grant.expires_at > now
              ? grant.grant_id
              : undefined;
          })
        : Effect.succeed(undefined);
    if (binding !== undefined) {
      return Effect.map(grantId, (delegatedGrant) =>
        claims.emailVerified
          ? {
              accountId,
              delegatedGrant,
              instanceRole: accountId === "local" ? "admin" : (shared?.instanceRole ?? null),
              workspaces: { ...shared?.workspaces, [binding.workspace]: "editor" },
              defaultWorkspace: binding.workspace,
            }
          : undefined,
      );
    }
    if (group === undefined || !groups.includes(group)) {
      return Effect.succeed(!enrolled && shared !== null ? { ...shared, accountId } : undefined);
    }
    if (!claims.emailVerified) return Effect.succeed(undefined);
    const workspace = "personal-" + accountId;
    const collaboration = this.collaboration(groups);
    return Effect.map(grantId, (id) =>
      id === undefined
        ? undefined
        : {
            accountId,
            grantId: id,
            delegatedGrant: shared?.instanceRole ? undefined : id,
            instanceRole: null,
            workspaces: { ...collaboration, [workspace]: "editor" },
            defaultWorkspace: workspace,
          },
    );
  }

  /**
   * The workspaces an enrolled member keeps: those of rules matched by group alone. A group that any
   * rule gives an instance role is an operator group and shares nothing.
   */
  private collaboration(groups: ReadonlyArray<string>) {
    const operators = new Set(
      this.rules.flatMap((rule) => (rule.instanceRole === null ? [] : [rule.group])),
    );
    // With no email or login claim, a rule that names either one cannot match.
    return this.resolve(
      { email: null, emailVerified: false, groups },
      this.rules.filter((rule) => rule.group !== null && !operators.has(rule.group)),
    )?.workspaces;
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
      Effect.flatMap((data) =>
        Effect.map(
          Effect.serviceOption(FileSystem.FileSystem),
          (files) => new RBACPolicy(data, Option.getOrUndefined(files)),
        ),
      ),
    );
  }

  /** Roles for the claims, or `null` when no rule matches. */
  resolve(claims: ResolveClaims, rules = this.rules): ResolvedRoles | null {
    const email = claims.emailVerified ? (claims.email ?? "").trim().toLowerCase() : "";
    const emailKey = EMAIL_RE.test(email) ? email : null;
    const loginKey = claims.tailscaleLogin ? claims.tailscaleLogin.trim().toLowerCase() : null;
    const groupKeys = new Set(claims.groups.map(normalizePrincipalValue));
    const matched = rules.filter(
      (rule) =>
        (rule.group === null || groupKeys.has(rule.group)) &&
        (rule.email === null || rule.email === emailKey) &&
        (rule.tailscaleLogin === null || rule.tailscaleLogin === loginKey),
    );
    if (matched.length === 0) {
      return null;
    }
    const instanceRoles = new Set(matched.map((rule) => rule.instanceRole));
    const instanceRole = (["admin", "auditor"] as const).find((role) => instanceRoles.has(role));
    const workspaces: Record<string, string> = {};
    for (const rule of matched) {
      for (const [name, level] of Object.entries(rule.workspaces)) {
        if (roleRank(level) > roleRank(ownLevel(workspaces, name))) {
          // `defineProperty`, so a workspace named `__proto__` stays a plain own key.
          Object.defineProperty(workspaces, name, {
            value: level,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
      }
    }
    const preferred = matched.find((rule) => rule.defaultWorkspace !== null)?.defaultWorkspace;
    return {
      instanceRole: instanceRole ?? null,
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
    return this.viewerMode === "network" && !this.policy.personal ? "link" : "workspace";
  }

  allowedVisibilities(): ReadonlyArray<string> {
    const cap = visibilityRank(this.maxVisibility);
    return VISIBILITIES.filter((name) => visibilityRank(name) <= cap);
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

/** A stored visibility outside a personal workspace: defaulted, then capped by the server maximum. */
export const cappedVisibility = (stored: unknown, auth: AuthConfig): string => {
  const raw = asString(stored) || auth.defaultVisibility;
  const value = Object.hasOwn(VISIBILITY_RANK, raw) ? raw : "private";
  return visibilityRank(value) <= visibilityRank(auth.maxVisibility) ? value : auth.maxVisibility;
};

/** The draft visibility: private in a personal workspace, else the capped stored value. */
export const effectiveVisibility = (draft: Doc, auth: AuthConfig): string =>
  auth.policy.privateWorkspace(draftWorkspace(draft, auth))
    ? "private"
    : cappedVisibility(draft["visibility"], auth);

export const draftWorkspace = (draft: Doc, auth: AuthConfig): string =>
  asString(draft["workspace"]) ||
  auth.policy.personal?.bindings.find((row) => row.account_id === ownerOf(draft))?.workspace ||
  auth.policy.legacyWorkspace;

/** `draftWorkspace` as SQL over the `drafts` table named `d`. */
export const draftWorkspaceSql = (policy: RBACPolicy) => {
  const bindings = policy.personal?.bindings ?? [];
  const fallback =
    bindings.length === 0
      ? "?"
      : `CASE coalesce(d.account_id, 'local') ${bindings.map(() => "WHEN ? THEN ?").join(" ")} ELSE ? END`;
  return {
    where: `coalesce(nullif(d.workspace, ''), ${fallback})`,
    params: [...bindings.flatMap((row) => [row.account_id, row.workspace]), policy.legacyWorkspace],
  };
};

/** `privateWorkspace(draftWorkspace(d))` as SQL. */
export const privateDraftSql = (policy: RBACPolicy) => {
  if (policy.personal === undefined) return { where: "0", params: [] };
  const workspace = draftWorkspaceSql(policy);
  const bound = policy.personal.bindings.map((row) => row.workspace);
  return {
    where:
      `(substr(${workspace.where}, 1, 9) = 'personal-'` +
      ` OR ${workspace.where} IN (${bound.map(() => "?").join(", ")}))`,
    params: [...workspace.params, ...workspace.params, ...bound],
  };
};

const bestRole = (...roles: ReadonlyArray<string | null | undefined>): string | null =>
  roles.reduce<string | null>(
    (best, role) => (role && (best === null || roleRank(role) > roleRank(best)) ? role : best),
    null,
  );

/** The role from grants and workspace membership only. */
export const sharedRole = (
  identity: Identity,
  draft: Doc,
  grants: ReadonlyArray<Grant>,
  auth: AuthConfig,
): string | null => {
  if (auth.policy.privateWorkspace(draftWorkspace(draft, auth))) return null;
  const rawEmail = identity.emailVerified === true ? (identity.email ?? "") : "";
  const email = EMAIL_RE.test(rawEmail.trim().toLowerCase()) ? rawEmail.toLowerCase() : null;
  const login = (identity.tailscaleLogin ?? "").trim().toLowerCase() || null;
  const groups = new Set((identity.groups ?? []).map(normalizePrincipalValue));
  const workspaces = identity.workspaces ?? {};
  const matches = new Map<string, (value: string) => boolean>([
    ["email", (value) => value === email],
    ["tailscale_login", (value) => value === login],
    ["group", (value) => groups.has(value)],
    ["workspace", (value) => ownLevel(workspaces, value) !== undefined],
  ]);
  const roles: Array<string | undefined> = grants
    .filter((grant) => matches.get(grant.type)?.(grant.value) === true)
    .map((grant) => grant.role);
  const member = ownLevel(workspaces, draftWorkspace(draft, auth));
  if (member === "admin") {
    roles.push("editor");
  } else if (visibilityRank(effectiveVisibility(draft, auth)) >= visibilityRank("workspace")) {
    roles.push(member);
  }
  return bestRole(...roles);
};

const ownerOf = (draft: Doc): string => asString(draft["accountId"]) ?? "local";

/**
 * The role a draft's visibility alone gives. A guest (a login that no RBAC rule names) reads only
 * drafts shared with it by name or by link, never every `authenticated` draft.
 */
const openRole = (visibility: string, guest: boolean): string | null => {
  const open = guest
    ? visibility === "link"
    : visibilityRank(visibility) >= visibilityRank("authenticated");
  return open ? "viewer" : null;
};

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
  const open = openRole(visibility, identity.policyMatched !== true);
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
    if (auth.policy.privateWorkspace(draftWorkspace(draft, auth))) return null;
    return passiveRole(identity, draft, grants, auth, visibility);
  }
  if (identity.accountId !== "anonymous" && ownerOf(draft) === identity.accountId) {
    return "owner";
  }
  if (
    identity.instanceRole === "admin" &&
    !auth.policy.privateWorkspace(draftWorkspace(draft, auth))
  ) {
    return "admin";
  }
  const open = openRole(visibility, identity.policyMatched === false);
  return bestRole(sharedRole(identity, draft, grants, auth), open);
};

/** True when the identity may place drafts in the workspace by name. */
export const workspaceAllowed = (
  identity: Identity,
  workspace: string,
  policy: RBACPolicy = RBACPolicy.open,
): boolean =>
  policy.privateWorkspace(workspace)
    ? policy.personal?.bindings.some(
        (row) => row.workspace === workspace && row.account_id === identity.accountId,
      ) === true ||
      (workspace === "personal-" + identity.accountId &&
        canEdit(ownLevel(identity.workspaces ?? {}, workspace)))
    : canEdit(ownLevel(identity.workspaces ?? {}, workspace)) ||
      (identity.instanceRole === "admin" &&
        (!policy.personal || adminWorkspaces(policy, []).has(workspace)));

/** Every workspace an instance admin may see: `mine`, the policy defaults and each rule's. */
export const adminWorkspaces = (policy: RBACPolicy, mine: Iterable<string>): Set<string> =>
  new Set([
    ...mine,
    ...[policy.defaultWorkspace, policy.legacyWorkspace].filter(
      (name) => !policy.privateWorkspace(name),
    ),
    ...policy.rules.flatMap((rule) => Object.keys(rule.workspaces)),
  ]);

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
  const admin = policy.configured && identity.instanceRole === "admin";
  const names = new Set([
    ...Object.keys(roles).filter((name) => canEdit(roles[name])),
    ...(admin || !policy.configured ? [preferred] : []),
    ...(admin ? adminWorkspaces(policy, Object.keys(roles)) : []),
  ]);
  if (names.size === 0) {
    return [];
  }
  const sorted = [...names]
    .filter((name) => !policy.personal || workspaceAllowed(identity, name, policy))
    .sort();
  if (sorted.length === 0) return [];
  const first = sorted.includes(preferred) ? preferred : (sorted[0] ?? preferred);
  return [first, ...sorted.filter((name) => name !== first)];
};

/** True when the identity may publish drafts here. */
export const canPublish = (identity: Identity | null, auth: AuthConfig): boolean =>
  auth.policy.personal
    ? publishWorkspaces(identity, auth).length > 0
    : identity !== null &&
      (!auth.policy.configured ||
        identity.instanceRole === "admin" ||
        Object.values(identity.workspaces ?? {}).some(canEdit));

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
    ["interactor", "interact"],
    ["commenter", "comment"],
    ["viewer", "view"],
  ] as const) {
    const wanted = grants.filter((grant) => grant.role === level);
    let named = [
      ...wanted
        .filter((grant) => grant.type === "workspace")
        .map((grant) => `${capitalize(grant.value)} workspace`),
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
