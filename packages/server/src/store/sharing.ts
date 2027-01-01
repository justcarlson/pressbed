/**
 * Sharing: per-draft grants, general access, the people and group directory, and the owner-only
 * "Seen by" list.
 *
 * Grant reads and writes touch only the `draft_grants` rows involved. The directory is built from
 * the RBAC policy and the verified sign-in principals, and it is filtered by workspace here, so a
 * caller never receives a person outside the workspaces they may see.
 */
import { Effect, Predicate } from "effect";
import { EMAIL_RE, TAILSCALE_LOGIN_RE } from "@pressbed/core/schemas";
import type { Db, Param } from "./db.ts";
import { NotFoundError, StorageError } from "./errors.ts";
import { accountName, accountPrincipal, draftViewers, listPrincipals } from "./accounts.ts";
import { decodeDraft, saveDraftRow } from "./drafts.ts";
import type { AuthConfig, Identity } from "./rbac.ts";
import {
  adminWorkspaces,
  draftWorkspace,
  effectiveVisibility,
  normalizePrincipalValue,
  workspaceAllowed,
} from "./rbac.ts";
import type { Doc } from "./util.ts";
import {
  asString,
  asStringArray,
  asText,
  casefold,
  cleanText,
  compareText,
  nowIso,
  truthy,
} from "./util.ts";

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
        "SELECT doc FROM drafts WHERE draft_id = ? AND trashed_at IS NULL",
        [draftId],
      );
      const draft = row === undefined ? undefined : yield* decodeDraft(row.doc);
      if (draft === undefined || truthy(draft["deletedAt"])) {
        return yield* new NotFoundError({ message: "Draft not found." });
      }
      const updated: Doc = { ...draft };
      for (const field of ["workspace", "visibility"] as const) {
        const value = change[field];
        if (value !== null && value !== undefined) {
          updated[field] = value;
        }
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

const addEntry = (
  table: Map<string, RosterEntry>,
  key: string,
  type: string,
  value: string,
  name: string | null,
  workspaces: Iterable<string>,
  memberOf: Iterable<string> = [],
): void => {
  const entry = table.get(key) ?? {
    displayName: null,
    workspaces: new Set<string>(),
    memberOf: new Set<string>(),
    type,
    value,
  };
  table.set(key, entry);
  entry.displayName ||= name;
  [...workspaces].forEach((space) => entry.workspaces.add(space));
  [...memberOf].forEach((group) => entry.memberOf.add(group));
};

/**
 * The lowercased sign-in names of a principal: its email (verified only, unless `anyEmail`), then
 * its Tailscale login.
 */
const principalLogins = (principal: Doc, anyEmail = false): Array<readonly [string, string]> => {
  const logins: Array<readonly [string, string]> = [];
  const email = principal["email"];
  if (typeof email === "string" && (anyEmail || truthy(principal["emailVerified"]))) {
    logins.push(["email", email.trim().toLowerCase()]);
  }
  const subject = principal["subject"];
  if (principal["issuer"] === "tailscale" && typeof subject === "string") {
    logins.push(["tailscale_login", subject.trim().toLowerCase()]);
  }
  return logins;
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
      if (rule.group) {
        addEntry(groups, rule.group, "group", rule.group, rule.displayName, spaces);
      }
      for (const [type, value] of [
        ["email", rule.email],
        ["tailscale_login", rule.tailscaleLogin],
      ] as const) {
        if (value) {
          addEntry(people, personKey(type, value), type, value, rule.displayName, spaces);
        }
      }
    }
    for (const principal of yield* listPrincipals(db)) {
      const logins = principalLogins(principal).filter(([type, value]) =>
        (type === "email" ? EMAIL_RE : TAILSCALE_LOGIN_RE).test(value),
      );
      if (logins.length === 0) {
        continue;
      }
      const email = logins.find(([type]) => type === "email")?.[1] ?? null;
      const login = logins.find(([type]) => type === "tailscale_login")?.[1] ?? null;
      const principalGroups = asStringArray(principal["groups"]);
      const own = principal["workspaces"];
      const roles = policy.configured
        ? policy.resolve({
            email,
            emailVerified: email !== null,
            groups: principalGroups,
            tailscaleLogin: login,
          })?.workspaces
        : Predicate.isObject(own)
          ? own
          : undefined;
      const spaces = Object.keys(roles ?? {});
      const name = cleanText(principal["displayName"], 80) ?? null;
      const memberOf = principalGroups.map(normalizePrincipalValue);
      for (const [type, value] of logins) {
        if (type === "email" || value !== email) {
          addEntry(people, personKey(type, value), type, value, name, spaces, memberOf);
        }
      }
    }
    return { people, groups };
  });

/** The workspace names the caller may see in the directory (`workspace_names`). */
export const workspaceNames = (identity: Identity, auth: AuthConfig): Set<string> => {
  const mine = Object.keys(identity.workspaces ?? {});
  return identity.instanceRole === "admin" ? adminWorkspaces(auth.policy, mine) : new Set(mine);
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
    workspaceAllowed(identity, name, auth.policy),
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

const byName = (a: DirectoryItem, b: DirectoryItem): number =>
  compareText(casefold(a.displayName), casefold(b.displayName)) || compareText(a.value, b.value);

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
  const covered = (item: DirectoryItem): number =>
    Number(
      visibility === "authenticated" ||
        visibility === "link" ||
        (visibility === "workspace" && item.workspaces.includes(space)),
    );
  const rank = (item: DirectoryItem): number =>
    recentIndex.get(personKey(item.type, item.value)) ?? recent.length;
  // People come before groups when the rank and the coverage tie.
  return [...people, ...groups]
    .map((item, index) => ({ item, group: Number(index >= people.length) }))
    .sort(
      (a, b) =>
        rank(a.item) - rank(b.item) ||
        covered(a.item) - covered(b.item) ||
        a.group - b.group ||
        byName(a.item, b.item),
    )
    .slice(0, 300)
    .map(({ item }): Doc => {
      const { type, value, displayName, memberCount } = item;
      return memberCount === undefined
        ? { type, value, displayName }
        : { type, value, displayName, memberCount };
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
    const admin = identity.instanceRole === "admin" && !auth.policy.personal;
    const visible = workspaceNames(identity, auth);
    const roster = knownRoster ?? (yield* sharingRoster(db, auth));
    // The caller, and on a draft its grantees and owner, are never offered.
    const taken = principalLogins({
      email: identity.email,
      emailVerified: identity.emailVerified,
      issuer: "tailscale",
      subject: identity.tailscaleLogin || undefined,
    });
    const draftId = asString(draft?.["draftId"]);
    if (draft !== undefined && draftId !== undefined) {
      for (const grant of yield* listGrants(db, draftId)) {
        taken.push([asText(grant["type"]), asText(grant["value"])]);
      }
      const ownerId = asString(draft["accountId"]);
      const owner = ownerId ? yield* accountPrincipal(db, ownerId) : undefined;
      taken.push(...(owner === undefined ? [] : principalLogins(owner)));
    }
    const skip = new Set(taken.map(([type, value]) => personKey(type, value)));
    // The workspaces of an entry that the caller shares; an admin shares every workspace.
    const sharedOf = (entry: RosterEntry): Array<string> =>
      admin ? [...entry.workspaces] : intersect(entry.workspaces, visible);
    const seen = (entry: RosterEntry): boolean => admin || sharedOf(entry).length > 0;
    const listed = (key: string, entry: RosterEntry): boolean => !skip.has(key) && seen(entry);
    const people: Array<DirectoryItem> = [...roster.people]
      .filter(([key, entry]) => listed(key, entry))
      .map(([, entry]) => ({
        type: entry.type,
        value: entry.value,
        displayName: entry.displayName || entry.value,
        workspaces: sortedNames(sharedOf(entry)),
      }))
      .sort(byName);
    const groups: Array<DirectoryItem> = [...roster.groups]
      .filter(([value, entry]) => listed(personKey("group", value), entry))
      .map(([value, entry]) => {
        const key = normalizePrincipalValue(value);
        // Count only actual group members that the caller may see in the directory.
        const members = [...roster.people.values()].filter(
          (person) => seen(person) && person.memberOf.has(key),
        ).length;
        return {
          type: "group",
          value,
          displayName: entry.displayName || value,
          workspaces: sortedNames(sharedOf(entry)),
          memberCount: members,
        };
      })
      .sort(byName);
    const ranked =
      draft === undefined
        ? []
        : rankDirectory(
            yield* recentGrantPrincipals(db, identity.accountId),
            draft,
            auth,
            people,
            groups,
          );
    return {
      people: people.slice(0, 200),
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
  const shown = (rule: (typeof auth.policy.rules)[number]): boolean =>
    admin || (singlePredicate(rule) && Object.keys(rule.workspaces).some((name) => mine.has(name)));
  return new Set(
    auth.policy.rules.flatMap((rule) =>
      rule.group && shown(rule) ? [normalizePrincipalValue(rule.group)] : [],
    ),
  );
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
    const ownerId = asString(draft["accountId"]) || "local";
    const principal = yield* accountPrincipal(db, ownerId);
    const ownerNames = new Set(
      (principal === undefined ? [] : principalLogins(principal, true)).map(([, value]) => value),
    );
    if (ownerId === "local" && ownerLogin) {
      ownerNames.add(ownerLogin.trim().toLowerCase());
    }
    const rows = yield* draftViewers(db, asText(draft["draftId"]), ownerId, 10, ownerNames);
    return yield* Effect.forEach(rows, (row) =>
      Effect.gen(function* () {
        const viewerAccount = asString(row["accountId"]);
        const viewer = viewerAccount ? yield* accountPrincipal(db, viewerAccount) : undefined;
        const name = viewerAccount
          ? (cleanText(viewer?.["displayName"], 80) ??
            cleanText(yield* accountName(db, viewerAccount), 80))
          : undefined;
        const viewerLogin = row["viewer"];
        return {
          displayName: name ?? (truthy(viewerLogin) ? viewerLogin : "Someone"),
          viewer: viewerLogin,
          version: row["version"],
          viewedAt: row["viewedAt"],
        };
      }),
    );
  });
