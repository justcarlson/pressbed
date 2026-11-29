/**
 * Sharing: per-draft grants, general access, the people and group directory, and the owner-only
 * "Seen by" list.
 *
 * Grant reads and writes touch only the `draft_grants` rows involved. The directory is built from
 * the RBAC policy and the verified sign-in principals, and it is filtered by workspace here, so a
 * caller never receives a person outside the workspaces they may see.
 */
import { Effect } from "effect";
import { EMAIL_RE, TAILSCALE_LOGIN_RE } from "@pressbed/core/schemas";
import type { Db, Param } from "./db.ts";
import { NotFoundError, StorageError } from "./errors.ts";
import { accountName, accountPrincipal, draftViewers, listPrincipals } from "./accounts.ts";
import { decodeDraft, saveDraftRow } from "./drafts.ts";
import type { AuthConfig, Identity } from "./rbac.ts";
import {
  draftWorkspace,
  effectiveVisibility,
  normalizePrincipalValue,
  workspaceAllowed,
} from "./rbac.ts";
import type { Doc } from "./util.ts";
import { asString, cleanText, compareText, nowIso, truthy } from "./util.ts";

// --- Grants -------------------------------------------------------------------------------------

interface GrantRow {
  readonly draft_id: string;
  readonly principal_type: string;
  readonly principal_value: string;
  readonly role: string;
  readonly granted_by: string | null;
  readonly created_at: string | null;
}

/** Grants of one draft, in type and value order (`list_grants`). */
export const listGrants = (db: Db, draftId: string): Effect.Effect<Array<Doc>, StorageError> =>
  Effect.map(
    db.all<GrantRow>(
      "SELECT * FROM draft_grants WHERE draft_id = ? ORDER BY principal_type, principal_value",
      [draftId],
    ),
    (rows) =>
      rows.map((row): Doc => ({
        type: row.principal_type,
        value: row.principal_value,
        role: row.role,
        grantedBy: row.granted_by,
        createdAt: row.created_at,
      })),
  );

/** People and groups this account shared with, newest first. Workspaces are skipped. */
export const recentGrantPrincipals = (
  db: Db,
  accountId: string,
  limit = 50,
): Effect.Effect<Array<readonly [string, string]>, StorageError> =>
  Effect.map(
    db.all<{ readonly principal_type: string; readonly principal_value: string }>(
      "SELECT principal_type, principal_value FROM draft_grants" +
        " WHERE granted_by = ? AND principal_type != 'workspace'" +
        " GROUP BY principal_type, principal_value ORDER BY MAX(created_at) DESC, principal_value LIMIT ?",
      [accountId, limit],
    ),
    (rows) => rows.map((row) => [row.principal_type, row.principal_value] as const),
  );

export const addGrant = (
  db: Db,
  draftId: string,
  principalType: string,
  value: string,
  role: string,
  grantedBy: string,
): Effect.Effect<void, StorageError> =>
  Effect.gen(function* () {
    const stamp = yield* nowIso;
    yield* db.tx(
      db.run(
        "INSERT INTO draft_grants (draft_id, principal_type, principal_value, role, granted_by," +
          " created_at) VALUES (?, ?, ?, ?, ?, ?)" +
          " ON CONFLICT (draft_id, principal_type, principal_value)" +
          " DO UPDATE SET role = excluded.role, granted_by = excluded.granted_by",
        [draftId, principalType, value.toLowerCase(), role, grantedBy, stamp],
      ),
    );
  });

export const removeGrant = (
  db: Db,
  draftId: string,
  principalType: string,
  value: string,
): Effect.Effect<boolean, StorageError> =>
  Effect.map(
    db.tx(
      db.run(
        "DELETE FROM draft_grants WHERE draft_id = ? AND principal_type = ? AND principal_value = ?",
        [draftId, principalType, value.toLowerCase()],
      ),
    ),
    (result) => result.changes > 0,
  );

/** Grants for any `(type, value)` pair, keyed by draft ID (`grants_matching`). */
export const grantsMatching = (
  db: Db,
  pairs: ReadonlyArray<readonly [string, string]>,
): Effect.Effect<Map<string, Array<Doc>>, StorageError> =>
  Effect.gen(function* () {
    const result = new Map<string, Array<Doc>>();
    if (pairs.length === 0) {
      return result;
    }
    const clause = pairs.map(() => "(principal_type = ? AND principal_value = ?)").join(" OR ");
    const params: Array<Param> = pairs.flatMap(([kind, value]) => [kind, value]);
    const rows = yield* db.all<GrantRow>(`SELECT * FROM draft_grants WHERE ${clause}`, params);
    for (const row of rows) {
      const list = result.get(row.draft_id) ?? [];
      list.push({ type: row.principal_type, value: row.principal_value, role: row.role });
      result.set(row.draft_id, list);
    }
    return result;
  });

/** Set the workspace or general access of one live draft (`set_sharing`). */
export const setSharing = (
  db: Db,
  draftId: string,
  change: { readonly workspace?: string | null; readonly visibility?: string | null },
): Effect.Effect<Doc, StorageError | NotFoundError> =>
  db.tx(
    Effect.gen(function* () {
      const row = yield* db.get<{ readonly doc: string }>(
        "SELECT doc FROM drafts WHERE draft_id = ?",
        [draftId],
      );
      const draft = row === undefined ? undefined : yield* decodeDraft(row.doc);
      if (draft === undefined || truthy(draft["deletedAt"])) {
        return yield* new NotFoundError({ message: "Draft not found." });
      }
      let updated: Doc = draft;
      if (change.workspace !== null && change.workspace !== undefined) {
        updated = { ...updated, workspace: change.workspace };
      }
      if (change.visibility !== null && change.visibility !== undefined) {
        updated = { ...updated, visibility: change.visibility };
      }
      yield* saveDraftRow(db, updated);
      return updated;
    }),
  );

// --- Roster and directory -----------------------------------------------------------------------

interface RosterEntry {
  displayName: string | null;
  readonly workspaces: Set<string>;
  readonly memberOf: Set<string>;
  readonly type: string;
  readonly value: string;
}

/** Every known person and group. People are keyed by `type` and `value`. */
export interface Roster {
  readonly people: Map<string, RosterEntry>;
  readonly groups: Map<string, RosterEntry>;
}

const personKey = (kind: string, value: string): string => `${kind}\u0000${value}`;

const casefold = (text: string): string => text.toLowerCase().replaceAll("ß", "ss");

const addEntry = (
  table: Map<string, RosterEntry>,
  key: string,
  type: string,
  value: string,
  name: string | null,
  workspaces: Iterable<string>,
  memberOf: Iterable<string> = [],
): void => {
  let entry = table.get(key);
  if (entry === undefined) {
    entry = { displayName: null, workspaces: new Set(), memberOf: new Set(), type, value };
    table.set(key, entry);
  }
  entry.displayName = truthy(entry.displayName) ? entry.displayName : name;
  for (const space of workspaces) {
    entry.workspaces.add(space);
  }
  for (const group of memberOf) {
    entry.memberOf.add(group);
  }
};

/** True when a rule matches on one predicate. A compound rule needs all of its predicates. */
export const singlePredicate = (rule: {
  readonly group: string | null;
  readonly email: string | null;
  readonly tailscaleLogin: string | null;
}): boolean =>
  [rule.group, rule.email, rule.tailscaleLogin].filter((value) => truthy(value)).length === 1;

/**
 * The full roster of people and groups, from the RBAC policy and from verified sign-in
 * principals (`sharing_roster`). The caller must filter it by workspace.
 */
export const sharingRoster = (db: Db, auth: AuthConfig): Effect.Effect<Roster, StorageError> =>
  Effect.gen(function* () {
    const policy = auth.policy;
    const people = new Map<string, RosterEntry>();
    const groups = new Map<string, RosterEntry>();
    for (const rule of policy.rules) {
      // A compound rule needs all its predicates. It gives no workspace to a lone predicate.
      const spaces = singlePredicate(rule) ? Object.keys(rule.workspaces) : [];
      if (rule.group !== null && rule.group !== "") {
        addEntry(groups, rule.group, "group", rule.group, rule.displayName, spaces);
      }
      if (rule.email !== null && rule.email !== "") {
        addEntry(
          people,
          personKey("email", rule.email),
          "email",
          rule.email,
          rule.displayName,
          spaces,
        );
      }
      if (rule.tailscaleLogin !== null && rule.tailscaleLogin !== "") {
        addEntry(
          people,
          personKey("tailscale_login", rule.tailscaleLogin),
          "tailscale_login",
          rule.tailscaleLogin,
          rule.displayName,
          spaces,
        );
      }
    }
    for (const principal of yield* listPrincipals(db)) {
      const rawEmail = principal["email"];
      let email: string | null =
        typeof rawEmail === "string" ? rawEmail.trim().toLowerCase() : null;
      if (email !== null && (!truthy(principal["emailVerified"]) || !EMAIL_RE.test(email))) {
        email = null;
      }
      const subject = asString(principal["subject"]);
      let login: string | null =
        principal["issuer"] === "tailscale" && subject !== undefined
          ? subject.trim().toLowerCase()
          : null;
      if (login !== null && !TAILSCALE_LOGIN_RE.test(login)) {
        login = null;
      }
      if (email === null && login === null) {
        continue;
      }
      const principalGroups = Array.isArray(principal["groups"])
        ? principal["groups"].filter((group): group is string => typeof group === "string")
        : [];
      let spaces: Array<string>;
      if (policy.configured) {
        const resolved = policy.resolve({
          email,
          emailVerified: email !== null,
          groups: principalGroups,
          tailscaleLogin: login,
        });
        spaces = resolved === null ? [] : Object.keys(resolved.workspaces);
      } else {
        const own = principal["workspaces"];
        spaces =
          typeof own === "object" && own !== null && !Array.isArray(own) ? Object.keys(own) : [];
      }
      const name = cleanText(principal["displayName"], 80) ?? null;
      const memberOf = principalGroups.map(normalizePrincipalValue);
      if (email !== null) {
        addEntry(people, personKey("email", email), "email", email, name, spaces, memberOf);
      }
      if (login !== null && login !== email) {
        addEntry(
          people,
          personKey("tailscale_login", login),
          "tailscale_login",
          login,
          name,
          spaces,
          memberOf,
        );
      }
    }
    return { people, groups };
  });

/** The workspace names the caller may see in the directory (`workspace_names`). */
export const workspaceNames = (identity: Identity, auth: AuthConfig): Set<string> => {
  const mine = new Set(Object.keys(identity.workspaces ?? {}));
  if (identity.instanceRole !== "admin") {
    return mine;
  }
  const policy = auth.policy;
  const names = new Set([...mine, policy.defaultWorkspace, policy.legacyWorkspace]);
  for (const rule of policy.rules) {
    for (const name of Object.keys(rule.workspaces)) {
      names.add(name);
    }
  }
  return names;
};

const intersect = (a: ReadonlySet<string>, b: ReadonlySet<string>): Array<string> =>
  [...a].filter((value) => b.has(value));

const sortedNames = (values: Iterable<string>): Array<string> =>
  Array.from(new Set(values)).sort(compareText);

/** Cards for each workspace, with its member count and groups (`workspace_cards`). */
export const workspaceCards = (names: Iterable<string>, roster: Roster): Array<Doc> =>
  sortedNames(names).map((name): Doc => ({
    name,
    memberCount: [...roster.people.values()].filter((entry) => entry.workspaces.has(name)).length,
    groups: [...roster.groups.entries()]
      .filter(([, entry]) => entry.workspaces.has(name))
      .map(([group]) => group)
      .sort(compareText),
  }));

/** The workspaces the caller may move a draft to. Only an owner or admin may move it. */
export const movableWorkspaces = (
  identity: Identity,
  role: string | null,
  auth: AuthConfig,
  roster: Roster,
): Array<Doc> => {
  if (role !== "owner" && role !== "admin") {
    return [];
  }
  const names = [...workspaceNames(identity, auth)].filter((name) =>
    workspaceAllowed(identity, name),
  );
  return workspaceCards(names, roster);
};

interface DirectoryItem {
  readonly type: string;
  readonly value: string;
  readonly displayName: string;
  readonly workspaces: ReadonlyArray<string>;
  readonly memberCount?: number;
}

const byName = (a: DirectoryItem, b: DirectoryItem): number => {
  const first = compareText(casefold(a.displayName), casefold(b.displayName));
  return first !== 0 ? first : compareText(a.value, b.value);
};

/** Grant picks in suggestion order: earlier shares first, then uncovered, then people, then groups. */
const rankDirectory = (
  recent: ReadonlyArray<readonly [string, string]>,
  draft: Doc,
  auth: AuthConfig,
  people: ReadonlyArray<DirectoryItem>,
  groups: ReadonlyArray<DirectoryItem>,
): Array<Doc> => {
  const recentIndex = new Map(
    recent.map(([kind, value], index) => [personKey(kind, value), index]),
  );
  const space = draftWorkspace(draft, auth);
  const visibility = effectiveVisibility(draft, auth);
  const covered = (workspaces: ReadonlyArray<string>): boolean => {
    if (visibility === "authenticated" || visibility === "link") {
      return true;
    }
    return visibility === "workspace" && workspaces.includes(space);
  };
  interface Pick {
    readonly kind: string;
    readonly value: string;
    readonly name: string;
    readonly count: number | null;
    readonly covered: boolean;
    readonly group: number;
  }
  const picks: Array<Pick> = [
    ...people.map((item): Pick => ({
      kind: item.type,
      value: item.value,
      name: item.displayName,
      count: null,
      covered: covered(item.workspaces),
      group: 0,
    })),
    ...groups.map((item): Pick => ({
      kind: "group",
      value: item.value,
      name: item.displayName,
      count: item.memberCount ?? 0,
      covered: covered(item.workspaces),
      group: 1,
    })),
  ];
  const rank = (pick: Pick): number =>
    recentIndex.get(personKey(pick.kind, pick.value)) ?? recent.length;
  picks.sort((a, b) => {
    if (rank(a) !== rank(b)) {
      return rank(a) - rank(b);
    }
    if (a.covered !== b.covered) {
      return a.covered ? 1 : -1;
    }
    if (a.group !== b.group) {
      return a.group - b.group;
    }
    const named = compareText(casefold(a.name), casefold(b.name));
    return named !== 0 ? named : compareText(a.value, b.value);
  });
  return picks.slice(0, 300).map((pick): Doc => {
    const row: Doc = { type: pick.kind, value: pick.value, displayName: pick.name };
    if (pick.count !== null) {
      row["memberCount"] = pick.count;
    }
    return row;
  });
};

/**
 * The people, groups and workspaces the caller may pick for a grant (`sharing_directory`). An
 * instance admin sees all of them. Anyone else sees only entries that share a workspace with the
 * caller. A passive or anonymous caller sees none.
 */
export const sharingDirectory = (
  db: Db,
  auth: AuthConfig,
  identity: Identity | null,
  draft?: Doc,
  knownRoster?: Roster,
): Effect.Effect<Doc, StorageError> =>
  Effect.gen(function* () {
    const empty: Doc = { people: [], groups: [], workspaces: [], ranked: [] };
    if (
      identity === null ||
      truthy(identity.passive) ||
      identity.accountId === null ||
      identity.accountId === undefined ||
      identity.accountId === "anonymous"
    ) {
      return empty;
    }
    const admin = identity.instanceRole === "admin";
    const visible = workspaceNames(identity, auth);
    const roster = knownRoster ?? (yield* sharingRoster(db, auth));
    const skip = new Set<string>();
    if (truthy(identity.emailVerified) && typeof identity.email === "string") {
      skip.add(personKey("email", identity.email.trim().toLowerCase()));
    }
    if (truthy(identity.tailscaleLogin) && typeof identity.tailscaleLogin === "string") {
      skip.add(personKey("tailscale_login", identity.tailscaleLogin.trim().toLowerCase()));
    }
    const draftId = draft === undefined ? undefined : asString(draft["draftId"]);
    if (draft !== undefined && draftId !== undefined) {
      for (const grant of yield* listGrants(db, draftId)) {
        skip.add(personKey(asString(grant["type"]) ?? "", asString(grant["value"]) ?? ""));
      }
      const ownerId = asString(draft["accountId"]);
      const owner =
        truthy(ownerId) && ownerId !== undefined ? yield* accountPrincipal(db, ownerId) : undefined;
      if (owner !== undefined) {
        if (truthy(owner["emailVerified"]) && typeof owner["email"] === "string") {
          skip.add(personKey("email", owner["email"].trim().toLowerCase()));
        }
        if (owner["issuer"] === "tailscale" && typeof owner["subject"] === "string") {
          skip.add(personKey("tailscale_login", owner["subject"].trim().toLowerCase()));
        }
      }
    }
    const people: Array<DirectoryItem> = [];
    for (const [key, entry] of roster.people) {
      const shared = admin ? [...entry.workspaces] : intersect(entry.workspaces, visible);
      if (skip.has(key) || (shared.length === 0 && !admin)) {
        continue;
      }
      people.push({
        type: entry.type,
        value: entry.value,
        displayName:
          truthy(entry.displayName) && entry.displayName !== null ? entry.displayName : entry.value,
        workspaces: sortedNames(shared),
      });
    }
    const groups: Array<DirectoryItem> = [];
    for (const [value, entry] of roster.groups) {
      const shared = admin ? [...entry.workspaces] : intersect(entry.workspaces, visible);
      if (skip.has(personKey("group", value)) || (shared.length === 0 && !admin)) {
        continue;
      }
      const key = normalizePrincipalValue(value);
      // Count only actual group members that the caller may see in the directory.
      const members = [...roster.people.values()].filter(
        (person) =>
          (admin || intersect(person.workspaces, visible).length > 0) && person.memberOf.has(key),
      ).length;
      groups.push({
        type: "group",
        value,
        displayName:
          truthy(entry.displayName) && entry.displayName !== null ? entry.displayName : value,
        workspaces: sortedNames(shared),
        memberCount: members,
      });
    }
    people.sort(byName);
    groups.sort(byName);
    let ranked: Array<Doc> = [];
    if (draft !== undefined) {
      const recent = yield* recentGrantPrincipals(db, identity.accountId);
      ranked = rankDirectory(recent, draft, auth, people, groups);
    }
    return {
      people: people.slice(0, 200).map((item): Doc => ({
        type: item.type,
        value: item.value,
        displayName: item.displayName,
        workspaces: item.workspaces,
      })),
      groups: groups.slice(0, 100).map((item): Doc => ({
        value: item.value,
        displayName: item.displayName,
        workspaces: item.workspaces,
        memberCount: item.memberCount ?? 0,
      })),
      workspaces: workspaceCards(visible, roster),
      ranked,
    };
  });

/** Policy groups the caller may see. An admin sees all; others see their workspaces only. */
export const visibleGroups = (identity: Identity, auth: AuthConfig): Set<string> => {
  const admin = identity.instanceRole === "admin";
  const mine = workspaceNames(identity, auth);
  const groups = new Set<string>();
  for (const rule of auth.policy.rules) {
    if (
      rule.group !== null &&
      rule.group !== "" &&
      (admin ||
        (singlePredicate(rule) && Object.keys(rule.workspaces).some((name) => mine.has(name))))
    ) {
      groups.add(normalizePrincipalValue(rule.group));
    }
  }
  return groups;
};

// --- Seen by ------------------------------------------------------------------------------------

/**
 * Who opened a draft, newest first (`seen_by`). Only the owner may read it; the caller checks that.
 * `ownerLogin` is the instance owner's Tailscale login, used for drafts of the local account.
 */
export const seenBy = (
  db: Db,
  draft: Doc,
  ownerLogin: string | null,
): Effect.Effect<Array<Doc>, StorageError> =>
  Effect.gen(function* () {
    const draftAccount = asString(draft["accountId"]);
    const ownerId = truthy(draftAccount) && draftAccount !== undefined ? draftAccount : "local";
    const ownerNames = new Set<string>();
    const principal = yield* accountPrincipal(db, ownerId);
    if (principal !== undefined) {
      if (typeof principal["email"] === "string") {
        ownerNames.add(principal["email"].trim().toLowerCase());
      }
      if (principal["issuer"] === "tailscale" && typeof principal["subject"] === "string") {
        ownerNames.add(principal["subject"].trim().toLowerCase());
      }
    }
    if (ownerId === "local" && ownerLogin !== null && ownerLogin !== "") {
      ownerNames.add(ownerLogin.trim().toLowerCase());
    }
    const rows = yield* draftViewers(db, asString(draft["draftId"]) ?? "", ownerId, 10, ownerNames);
    const result: Array<Doc> = [];
    for (const row of rows) {
      let name: string | undefined;
      const viewerAccount = asString(row["accountId"]);
      if (truthy(viewerAccount) && viewerAccount !== undefined) {
        const viewer = yield* accountPrincipal(db, viewerAccount);
        name = viewer === undefined ? undefined : cleanText(viewer["displayName"], 80);
        name = name ?? cleanText(yield* accountName(db, viewerAccount), 80);
      }
      const viewerLogin = row["viewer"];
      result.push({
        displayName: name ?? (truthy(viewerLogin) ? viewerLogin : "Someone"),
        viewer: viewerLogin,
        version: row["version"],
        viewedAt: row["viewedAt"],
      });
    }
    return result;
  });
