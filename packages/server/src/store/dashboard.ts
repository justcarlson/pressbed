/**
 * The dashboard query: operator parsing, safe FTS5 search with BM25 ranking and snippets, view
 * filters, sorting, facets and suggested tags.
 *
 * Search runs in SQLite (`draft_search` with `bm25(draft_search, 0.0, 10.0, 8.0, 4.0, 6.0, 1.0)`).
 * Free text always becomes quoted FTS5 terms, so no input can break the `MATCH` syntax.
 */
import { Clock, Effect } from "effect";
import { TAG_RE, VISIBILITIES, WORKSPACE_RE } from "@pressbed/core/schemas";
import { PY_SPACE, pyStrip } from "@pressbed/ui/py";
import type { Param } from "./db.ts";
import type { DraftsCtx } from "./drafts.ts";
import { grantedDraftIds, listDrafts } from "./drafts.ts";
import { StorageError } from "./errors.ts";
import { MAX_FTS_TERMS, MAX_QUERY_CHARS, SEARCH_ID_CHUNK } from "./limits.ts";
import type { AuthConfig } from "./rbac.ts";
import { draftWorkspace, effectiveVisibility } from "./rbac.ts";
import type { Doc } from "./util.ts";
import { asInt, asString, compareText, parseIsoMillis, pySlice, truthy } from "./util.ts";

export const DASHBOARD_VIEWS: ReadonlyArray<string> = [
  "active",
  "favorites",
  "living",
  "shared",
  "archived",
  "all",
];
export const DASHBOARD_SORTS: ReadonlyArray<string> = [
  "updated",
  "living",
  "favorited",
  "created",
  "title",
  "relevance",
];
export const DASHBOARD_GROUPS: ReadonlyArray<string> = ["time", "tag", "repo", "none"];

const IS_FLAGS = new Map<string, string>([
  ["fav", "favorite"],
  ["favorite", "favorite"],
  ["starred", "favorite"],
  ["living", "living"],
  ["archived", "archived"],
  ["disabled", "disabled"],
  ["shared", "shared"],
  ["untagged", "untagged"],
]);

const TOKEN_RE = new RegExp(`(?:([A-Za-z]+):)?(?:"([^"]*)"|([^${PY_SPACE}"]+))`, "gu");
const WORD_RE = /[\p{L}\p{N}]+/gu;
const VERSION_RE = /^(>=|<=|>|<)?([0-9]{1,9})$/u;
const AGE_RE = /^([<>])([0-9]{1,5})d$/u;
const DATE_RE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/u;
const STEM_SUFFIX_RE = /(?:-(?:v?[0-9]+|draft|final|copy|wip|old|new|rev[0-9]*))+$/u;

/** The parsed form of a dashboard search string. */
export interface ParsedQuery {
  readonly is: Set<string>;
  readonly versions: Array<readonly [string, number]>;
  readonly tags: Array<string>;
  readonly repos: Array<string>;
  readonly vis: Array<string>;
  readonly ws: Array<string>;
  after: string | null;
  before: string | null;
  readonly ages: Array<readonly [string, number]>;
  readonly text: Array<string>;
  fts: string;
  readonly repoFacets: Array<string>;
  blank: boolean;
}

const validDate = (year: number, month: number, day: number): boolean => {
  if (year < 1) {
    return false;
  }
  const stamp = new Date(0);
  stamp.setUTCFullYear(year, month - 1, day);
  return (
    stamp.getUTCFullYear() === year &&
    stamp.getUTCMonth() === month - 1 &&
    stamp.getUTCDate() === day
  );
};

/** Record one `key:value` operator. `false` when the pair is not an operator (`_query_operator`). */
const applyOperator = (parsed: ParsedQuery, key: string, rawValue: string): boolean => {
  const value = pyStrip(rawValue);
  const lower = value.toLowerCase();
  const flag = key === "is" ? IS_FLAGS.get(lower) : undefined;
  if (flag !== undefined) {
    parsed.is.add(flag);
    return true;
  }
  const version = key === "v" ? VERSION_RE.exec(value) : null;
  if (version !== null) {
    parsed.versions.push([version[1] ?? "=", Number(version[2])]);
    return true;
  }
  if (key === "tag" && TAG_RE.test(lower)) {
    parsed.tags.push(lower);
    return true;
  }
  const size = Array.from(value).length;
  if (key === "repo" && size > 0 && size <= 100) {
    parsed.repos.push(lower);
    return true;
  }
  if (key === "vis" && VISIBILITIES.some((name) => name === lower)) {
    parsed.vis.push(lower);
    return true;
  }
  if (key === "ws" && WORKSPACE_RE.test(lower)) {
    parsed.ws.push(lower);
    return true;
  }
  if (key === "after" || key === "before") {
    const date = DATE_RE.exec(value);
    if (date === null || !validDate(Number(date[1]), Number(date[2]), Number(date[3]))) {
      return false;
    }
    if (key === "after") {
      parsed.after = value;
    } else {
      parsed.before = value;
    }
    return true;
  }
  const age = key === "age" ? AGE_RE.exec(lower) : null;
  if (age !== null) {
    parsed.ages.push([age[1] ?? "<", Number(age[2])]);
    return true;
  }
  return false;
};

/**
 * Split a dashboard search into operators and a safe FTS5 query (`parse_dashboard_query`). An
 * unknown operator is plain text.
 */
export const parseDashboardQuery = (q: string): ParsedQuery => {
  const parsed: ParsedQuery = {
    is: new Set(),
    versions: [],
    tags: [],
    repos: [],
    vis: [],
    ws: [],
    after: null,
    before: null,
    ages: [],
    text: [],
    fts: "",
    repoFacets: [],
    blank: false,
  };
  const terms: Array<string> = [];
  for (const match of pySlice(q, MAX_QUERY_CHARS).matchAll(TOKEN_RE)) {
    const key = match[1];
    const quoted = match[2];
    const value = quoted ?? match[3] ?? "";
    if (key !== undefined && key !== "" && applyOperator(parsed, key.toLowerCase(), value)) {
      continue;
    }
    const phrase = key === undefined && quoted !== undefined;
    const words = (key === undefined ? value : match[0]).match(WORD_RE) ?? [];
    if (words.length === 0) {
      // The token held no letters or digits, so it can match nothing.
      parsed.blank = true;
      continue;
    }
    if (terms.length >= MAX_FTS_TERMS) {
      continue;
    }
    parsed.text.push(words.join(" "));
    terms.push(`"${words.join(" ")}${phrase ? '"' : '"*'}`);
  }
  parsed.fts = terms.join(" ");
  return parsed;
};

// --- Suggested tags -----------------------------------------------------------------------------

const draftStem = (draft: Doc): string | undefined => {
  const slug = truthy(draft["slug"]) ? draft["slug"] : draft["title"];
  const source = typeof slug === "string" ? slug : "";
  const base = source
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  const stem = base
    .replace(STEM_SUFFIX_RE, "")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 32)
    .replace(/[._-]+$/u, "");
  // "Tailplan Draft" is the title of an untitled draft, so it names no stream.
  return stem.length >= 3 && stem !== "tailplan" && TAG_RE.test(stem) ? stem : undefined;
};

/**
 * Suggest one tag per untagged draft from a name stem that two or more drafts share
 * (`infer_suggested_tags`). The server never applies a suggestion.
 */
export const inferSuggestedTags = (drafts: ReadonlyArray<Doc>): Doc => {
  const groups = new Map<string, Array<Doc>>();
  for (const draft of drafts) {
    const stem = draftStem(draft);
    if (stem !== undefined) {
      groups.set(stem, [...(groups.get(stem) ?? []), draft]);
    }
  }
  const result: Doc = {};
  for (const [stem, members] of groups) {
    if (members.length >= 2) {
      for (const draft of members) {
        if (!truthy(draft["tags"])) {
          result[asString(draft["draftId"]) ?? ""] = stem;
        }
      }
    }
  }
  return result;
};

// --- Search -------------------------------------------------------------------------------------

export interface SearchHit {
  readonly rank: number;
  readonly snippet: string;
}

interface HitRow {
  readonly draft_id: string;
  readonly rank: number;
  readonly s0: string | null;
  readonly s1?: string | null;
  readonly s2?: string | null;
  readonly s3?: string | null;
}

const MARK = "char(1), char(2), '...', 16";

/** Escape a snippet, then turn the match markers into `<mark>` tags (`safe_snippet`). */
export const safeSnippet = (raw: string): string =>
  raw
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;")
    .replaceAll("\u0001", "<mark>")
    .replaceAll("\u0002", "</mark>");

/**
 * Run a safe FTS5 query and return `draft_id -> {rank, snippet}`, best rank first (`search_fts`).
 * Without `draftIds` it searches the live drafts of the account. With `draftIds` the caller has
 * already checked read access, and SQL reads only those rows. `excludeTags` is for a reader who is
 * not the owner: tags never match and never show in a snippet.
 */
export const searchFts = (
  ctx: DraftsCtx,
  accountId: string,
  ftsQuery: string,
  options: {
    readonly draftIds?: ReadonlySet<string> | undefined;
    readonly excludeTags?: boolean;
  } = {},
): Effect.Effect<Map<string, SearchHit>> =>
  Effect.gen(function* () {
    const { draftIds, excludeTags = false } = options;
    const found = new Map<string, SearchHit>();
    if (ftsQuery === "" || (draftIds !== undefined && draftIds.size === 0)) {
      return found;
    }
    const match = excludeTags ? `{title slug description body} : (${ftsQuery})` : ftsQuery;
    const snippets = excludeTags
      ? [5, 3, 1, 2]
          .map((column, index) => `snippet(draft_search, ${column}, ${MARK}) AS s${index}`)
          .join(", ")
      : `snippet(draft_search, -1, ${MARK}) AS s0`;
    const base =
      "SELECT draft_search.draft_id AS draft_id," +
      " bm25(draft_search, 0.0, 10.0, 8.0, 4.0, 6.0, 1.0) AS rank, " +
      snippets +
      " FROM draft_search JOIN drafts AS d ON d.draft_id = draft_search.draft_id" +
      " WHERE draft_search MATCH ? AND d.deleted_at IS NULL";
    const queries: Array<{ readonly sql: string; readonly params: Array<Param> }> = [];
    if (draftIds === undefined) {
      queries.push({
        sql: `${base} AND COALESCE(d.account_id, 'local') = ?`,
        params: [match, accountId],
      });
    } else {
      const ids = [...draftIds].sort(compareText);
      for (let start = 0; start < ids.length; start += SEARCH_ID_CHUNK) {
        const chunk = ids.slice(start, start + SEARCH_ID_CHUNK);
        queries.push({
          sql: `${base} AND d.draft_id IN (${chunk.map(() => "?").join(",")})`,
          params: [match, ...chunk],
        });
      }
    }
    const rows: Array<HitRow> = [];
    const searched = yield* Effect.gen(function* () {
      for (const query of queries) {
        rows.push(...(yield* ctx.db.all<HitRow>(query.sql, query.params)));
      }
      return true;
    }).pipe(Effect.orElseSucceed(() => false));
    if (!searched) {
      return found;
    }
    rows.sort((a, b) => a.rank - b.rank);
    for (const row of rows) {
      const texts = [row.s0, row.s1, row.s2, row.s3];
      // A snippet from the first column that holds a marked match.
      const snippet =
        texts.find((text) => typeof text === "string" && text !== "" && text.includes("\u0001")) ??
        texts[0] ??
        "";
      found.set(row.draft_id, { rank: row.rank, snippet: safeSnippet(snippet ?? "") });
    }
    return found;
  });

// --- Matching and sorting -----------------------------------------------------------------------

const repoLabel = (draft: Doc): string | undefined => {
  const org = draft["repoOrg"];
  const name = draft["repoName"];
  if (truthy(org) && truthy(name)) {
    return `${String(org)}/${String(name)}`;
  }
  if (truthy(name)) {
    return String(name);
  }
  return truthy(org) ? String(org) : undefined;
};

const numberOf = (value: unknown): number => asInt(value) ?? 0;

const compareVersion = (op: string, count: number, number: number): boolean => {
  if (op === ">") {
    return count > number;
  }
  if (op === ">=") {
    return count >= number;
  }
  if (op === "<") {
    return count < number;
  }
  if (op === "<=") {
    return count <= number;
  }
  return count === number;
};

const matchesQuery = (
  draft: Doc,
  parsed: ParsedQuery,
  granted: ReadonlySet<string>,
  sharedView: boolean,
  nowMs: number,
): boolean => {
  const flags = parsed.is;
  const count = numberOf(draft["versionCount"]);
  const tags = Array.isArray(draft["tags"]) ? draft["tags"] : [];
  const visibility = asString(draft["visibility"]) ?? "";
  if (flags.has("archived") && !truthy(draft["archived"])) {
    return false;
  }
  if (flags.has("favorite") && !truthy(draft["favorite"])) {
    return false;
  }
  if (flags.has("living") && count <= 1) {
    return false;
  }
  if (flags.has("disabled") && !truthy(draft["disabled"])) {
    return false;
  }
  if (flags.has("untagged") && tags.length > 0) {
    return false;
  }
  if (
    flags.has("shared") &&
    !sharedView &&
    !(granted.has(asString(draft["draftId"]) ?? "") || visibility !== "private")
  ) {
    return false;
  }
  if (parsed.versions.some(([op, number]) => !compareVersion(op, count, number))) {
    return false;
  }
  if (parsed.tags.some((tag) => !tags.includes(tag))) {
    return false;
  }
  const label = (repoLabel(draft) ?? "").toLowerCase();
  for (const wanted of parsed.repos) {
    if (wanted === "none") {
      if (label !== "") {
        return false;
      }
    } else {
      const host = truthy(draft["repoHost"]) ? String(draft["repoHost"]) : "";
      if (label === "" || !`${host}/${label}`.toLowerCase().includes(wanted)) {
        return false;
      }
    }
  }
  if (parsed.repoFacets.some((facet) => label !== facet)) {
    return false;
  }
  if (parsed.vis.length > 0 && !parsed.vis.includes(visibility)) {
    return false;
  }
  if (parsed.ws.length > 0 && !parsed.ws.includes(String(draft["workspace"]).toLowerCase())) {
    return false;
  }
  const updated = asString(draft["updatedAt"]) ?? "";
  if (parsed.after !== null && compareText(pySlice(updated, 10), parsed.after) < 0) {
    return false;
  }
  if (parsed.before !== null && compareText(pySlice(updated, 10), parsed.before) >= 0) {
    return false;
  }
  if (parsed.ages.length > 0) {
    const stamp = updated === "" ? undefined : parseIsoMillis(updated);
    if (stamp === undefined) {
      return false;
    }
    const days = (nowMs - stamp) / 86_400_000;
    if (parsed.ages.some(([op, number]) => (op === "<" ? days >= number : days <= number))) {
      return false;
    }
  }
  return true;
};

const casefold = (text: string): string => text.toLowerCase().replaceAll("ß", "ss");

const textOf = (value: unknown): string => (typeof value === "string" ? value : "");

const rankOf = (draft: Doc): number => (typeof draft["rank"] === "number" ? draft["rank"] : 0);

export interface DashboardOptions {
  readonly view?: string;
  readonly q?: string;
  readonly sort?: string;
  readonly direction?: string;
  readonly group?: string;
  readonly tag?: string;
  readonly repo?: string;
  /** Public forms of drafts shared with the caller, already filtered for read access. */
  readonly sharedDrafts?: ReadonlyArray<Doc>;
}

/** The dashboard state: the drafts of one view, search and sort, plus facets (`query_dashboard`). */
export const queryDashboard = (
  ctx: DraftsCtx,
  auth: AuthConfig,
  accountId: string,
  baseUrl: string,
  options: DashboardOptions = {},
): Effect.Effect<Doc, StorageError> =>
  Effect.gen(function* () {
    const q = options.q ?? "";
    const tag = options.tag ?? "";
    const repo = options.repo ?? "";
    const view = DASHBOARD_VIEWS.includes(options.view ?? "")
      ? (options.view ?? "active")
      : "active";
    const flat = options.group === "flat" ? "none" : (options.group ?? "time");
    const group = DASHBOARD_GROUPS.includes(flat) ? flat : "time";
    const parsed = parseDashboardQuery(q);
    // A tag facet that is not a valid tag, or text with no words, can match nothing.
    const cleanTag = pyStrip(tag).toLowerCase();
    const invalidTag = cleanTag !== "" && !TAG_RE.test(cleanTag);
    if (cleanTag !== "" && !invalidTag) {
      parsed.tags.push(cleanTag);
    }
    if (pyStrip(repo) !== "") {
      parsed.repoFacets.push(pySlice(pyStrip(repo).toLowerCase(), 100));
    }
    const noMatch =
      invalidTag ||
      (parsed.blank &&
        parsed.fts === "" &&
        parsed.is.size === 0 &&
        parsed.versions.length === 0 &&
        parsed.tags.length === 0 &&
        parsed.repos.length === 0 &&
        parsed.repoFacets.length === 0 &&
        parsed.vis.length === 0 &&
        parsed.ws.length === 0 &&
        parsed.after === null &&
        parsed.before === null &&
        parsed.ages.length === 0);
    const own = (yield* listDrafts(ctx, accountId, baseUrl, true)).map((draft): Doc => ({
      ...draft,
      workspace: draftWorkspace(draft, auth),
      visibility: effectiveVisibility(draft, auth),
    }));
    // A reader sees neither the owner's tags nor the owner's archive state.
    const shared = (options.sharedDrafts ?? []).map((draft): Doc => ({
      ...draft,
      tags: [],
      archived: false,
      archivedAt: null,
      favorite: false,
      favoritedAt: null,
    }));
    const archived = (draft: Doc): boolean => truthy(draft["archived"]);
    const counts = {
      active: own.filter((draft) => !archived(draft)).length,
      favorites: own.filter((draft) => truthy(draft["favorite"]) && !archived(draft)).length,
      living: own.filter((draft) => numberOf(draft["versionCount"]) > 1 && !archived(draft)).length,
      shared: shared.length,
      archived: own.filter(archived).length,
      all: own.length,
    };
    const archiveScope =
      view === "archived" || parsed.is.has("archived") ? "only" : view === "all" ? "any" : "none";
    const inView = (draft: Doc): boolean =>
      !(
        (archiveScope === "only" && !archived(draft)) ||
        (archiveScope === "none" && archived(draft)) ||
        (view === "favorites" && !truthy(draft["favorite"])) ||
        (view === "living" && numberOf(draft["versionCount"]) <= 1)
      );
    const sharedView = view === "shared";
    const pool = sharedView ? shared : own.filter(inView);
    const granted =
      parsed.is.has("shared") && !sharedView
        ? yield* grantedDraftIds(ctx.db, accountId)
        : new Set<string>();
    const nowMs = yield* Clock.currentTimeMillis;
    let matched: Array<Doc> = noMatch
      ? []
      : pool.filter((draft) => matchesQuery(draft, parsed, granted, sharedView, nowMs));
    const ranked = parsed.fts !== "";
    if (ranked) {
      const hits = yield* searchFts(ctx, accountId, parsed.fts, {
        draftIds: sharedView
          ? new Set(pool.map((draft) => asString(draft["draftId"]) ?? ""))
          : undefined,
        excludeTags: sharedView,
      });
      matched = matched.flatMap((draft) => {
        const id = asString(draft["draftId"]) ?? "";
        const hit = hits.get(id);
        if (hit === undefined) {
          return [];
        }
        return [{ ...draft, rank: hit.rank, snippet: hit.snippet }];
      });
    }
    let sort = DASHBOARD_SORTS.includes(options.sort ?? "") ? (options.sort ?? "") : "";
    if (sort === "relevance" && !ranked) {
      sort = "updated";
    }
    sort = sort !== "" ? sort : ranked ? "relevance" : "updated";
    const direction =
      options.direction === "asc" || options.direction === "desc"
        ? options.direction
        : sort === "title"
          ? "asc"
          : "desc";
    const reverse = direction === "desc";
    const orient = (value: number): number => (reverse ? -value : value);
    matched.sort((a, b) => compareText(textOf(b["updatedAt"]), textOf(a["updatedAt"])));
    if (sort === "favorited") {
      const starred = matched
        .filter((draft) => truthy(draft["favoritedAt"]))
        .sort((a, b) => orient(compareText(textOf(a["favoritedAt"]), textOf(b["favoritedAt"]))));
      matched = [...starred, ...matched.filter((draft) => !truthy(draft["favoritedAt"]))];
    } else if (sort !== "updated" || !reverse) {
      const compare = (a: Doc, b: Doc): number => {
        if (sort === "living") {
          return numberOf(a["versionCount"]) - numberOf(b["versionCount"]);
        }
        if (sort === "created") {
          return compareText(textOf(a["createdAt"]), textOf(b["createdAt"]));
        }
        if (sort === "title") {
          return compareText(casefold(textOf(a["title"])), casefold(textOf(b["title"])));
        }
        if (sort === "relevance") {
          return -rankOf(a) - -rankOf(b);
        }
        return compareText(textOf(a["updatedAt"]), textOf(b["updatedAt"]));
      };
      matched.sort((a, b) => orient(compare(a, b)));
    }
    const tagCounts = new Map<string, number>();
    const repoCounts = new Map<string, number>();
    for (const draft of pool) {
      for (const name of Array.isArray(draft["tags"]) ? draft["tags"] : []) {
        if (typeof name === "string") {
          tagCounts.set(name, (tagCounts.get(name) ?? 0) + 1);
        }
      }
      const label = repoLabel(draft);
      if (label !== undefined) {
        repoCounts.set(label, (repoCounts.get(label) ?? 0) + 1);
      }
    }
    const facet = (table: Map<string, number>): Array<readonly [string, number]> =>
      [...table.entries()].sort((a, b) => b[1] - a[1] || compareText(a[0], b[0]));
    const favorites = own
      .filter((draft) => truthy(draft["favorite"]) && !archived(draft))
      .sort((a, b) => compareText(textOf(b["updatedAt"]), textOf(a["updatedAt"])));
    return {
      view,
      q,
      sort,
      direction,
      ranked,
      group,
      tag: cleanTag,
      repo: pyStrip(repo),
      counts,
      tags: facet(tagCounts).map(([name, count]) => ({ tag: name, count })),
      repos: facet(repoCounts).map(([name, count]) => ({ repo: name, count })),
      suggestedTags: inferSuggestedTags(own.filter((draft) => !archived(draft))),
      favorites,
      drafts: matched,
    };
  });
