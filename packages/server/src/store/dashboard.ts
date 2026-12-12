/**
 * The dashboard query: operator parsing, safe FTS5 search with BM25 ranking and snippets, view
 * filters, sorting, facets and suggested tags.
 *
 * Search runs in SQLite (`draft_search` with `bm25(draft_search, 0.0, 10.0, 8.0, 4.0, 6.0, 1.0)`).
 * Free text always becomes quoted FTS5 terms, so no input can break the `MATCH` syntax.
 */
import { Clock, Effect } from "effect";
import { TAG_RE, VISIBILITIES, WORKSPACE_RE } from "@pressbed/core/schemas";
import { PY_SPACE, htmlEscape, pyStrip } from "@pressbed/ui/py";
import type { Param } from "./db.ts";
import type { DraftsCtx } from "./drafts.ts";
import { grantedDraftIds, listDrafts, listTrashed } from "./drafts.ts";
import { withCards } from "./cards.ts";
import { StorageError } from "./errors.ts";
import type { AuthConfig } from "./rbac.ts";
import { draftWorkspace, effectiveVisibility } from "./rbac.ts";
import type { Doc } from "./util.ts";
import {
  asArray,
  asInt,
  asStringArray,
  asText,
  casefold,
  compareText,
  orElse,
  parseIsoMillis,
  pySlice,
  truthy,
} from "./util.ts";

const MAX_QUERY_CHARS = 500;
const MAX_FTS_TERMS = 12;
const SEARCH_ID_CHUNK = 500;

export const DASHBOARD_VIEWS: ReadonlyArray<string> = [
  "active",
  "favorites",
  "living",
  "shared",
  "archived",
  "docs",
  "files",
  "media",
  "sites",
  "deleted",
  "all",
];

/** The kind each category view shows. `files` are the downloads that are not media. */
const VIEW_KINDS = new Map<string, string>([
  ["docs", "doc"],
  ["files", "file"],
  ["media", "media"],
  ["sites", "site"],
]);
export const DASHBOARD_SORTS: ReadonlyArray<string> = [
  "updated",
  "living",
  "favorited",
  "created",
  "title",
  "relevance",
  "size",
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

type ListKey = "tags" | "repos" | "vis" | "ws";

/** The list operators: the list each one fills, and the test its value must pass. */
const LIST_OPERATORS = new Map<string, readonly [ListKey, (value: string) => boolean]>([
  ["tag", ["tags", (value) => TAG_RE.test(value.toLowerCase())]],
  ["repo", ["repos", (value) => Array.from(value).length > 0 && Array.from(value).length <= 100]],
  ["vis", ["vis", (value) => VISIBILITIES.some((name) => name === value.toLowerCase())]],
  ["ws", ["ws", (value) => WORKSPACE_RE.test(value.toLowerCase())]],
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
  const list = LIST_OPERATORS.get(key);
  if (list !== undefined && list[1](value)) {
    parsed[list[0]].push(lower);
    return true;
  }
  if (key === "after" || key === "before") {
    const date = DATE_RE.exec(value);
    if (date === null || !validDate(Number(date[1]), Number(date[2]), Number(date[3]))) {
      return false;
    }
    parsed[key] = value;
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
  const base = asText(orElse(draft["slug"], draft["title"]))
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
  return Object.fromEntries(
    [...groups].flatMap(([stem, members]) =>
      members.length < 2
        ? []
        : members
            .filter((draft) => !truthy(draft["tags"]))
            .map((draft) => [asText(draft["draftId"]), stem] as const),
    ),
  );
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
  htmlEscape(raw).replaceAll("\u0001", "<mark>").replaceAll("\u0002", "</mark>");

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
    /** The word groups of the query, for the file name index. */
    readonly text?: ReadonlyArray<string> | undefined;
    /** Match rows in the trash too: the Deleted view searches only them. */
    readonly includeTrashed?: boolean;
  } = {},
): Effect.Effect<Map<string, SearchHit>> =>
  Effect.gen(function* () {
    const { draftIds, excludeTags = false, includeTrashed = false } = options;
    const found = new Map<string, SearchHit>();
    const words = (options.text ?? []).flatMap((group) => group.split(" ")).filter((w) => w !== "");
    if (
      (ftsQuery === "" && words.length === 0) ||
      (draftIds !== undefined && draftIds.size === 0)
    ) {
      return found;
    }
    const match = excludeTags ? `{title slug description body} : (${ftsQuery})` : ftsQuery;
    const snippets = excludeTags
      ? [5, 3, 1, 2]
          .map((column, index) => `snippet(draft_search, ${column}, ${MARK}) AS s${index}`)
          .join(", ")
      : `snippet(draft_search, -1, ${MARK}) AS s0`;
    const drafts = includeTrashed
      ? " AND d.deleted_at IS NULL"
      : " AND d.deleted_at IS NULL AND d.trashed_at IS NULL";
    const pageBase =
      "SELECT draft_search.draft_id AS draft_id," +
      " bm25(draft_search, 0.0, 10.0, 8.0, 4.0, 6.0, 1.0) AS rank, " +
      snippets +
      " FROM draft_search JOIN drafts AS d ON d.draft_id = draft_search.draft_id" +
      ` WHERE draft_search MATCH ?${drafts}`;
    const assetBase =
      "SELECT asset_search.draft_id AS draft_id," +
      " bm25(asset_search, 0.0, 3.0, 2.0, 1.0, 8.0) AS rank," +
      ` snippet(asset_search, -1, ${MARK}) AS s0` +
      " FROM asset_search JOIN drafts AS d ON d.draft_id = asset_search.draft_id" +
      ` WHERE asset_search MATCH ?${drafts}`;
    // A name search is a substring search: LIKE on a trigram index, with the wildcards escaped.
    const nameBase =
      "SELECT asset_name_trigram.draft_id AS draft_id, 0 AS rank, '' AS s0" +
      " FROM asset_name_trigram JOIN drafts AS d ON d.draft_id = asset_name_trigram.draft_id" +
      ` WHERE ${words.map(() => "asset_name_trigram.filenames LIKE ? ESCAPE '\\'").join(" AND ")}${drafts}`;
    const queries: Array<{ readonly sql: string; readonly params: Array<Param> }> = [];
    const scope = (base: string, lead: Array<Param>): void => {
      if (draftIds === undefined) {
        queries.push({
          sql: `${base} AND COALESCE(d.account_id, 'local') = ?`,
          params: [...lead, accountId],
        });
        return;
      }
      const ids = [...draftIds].sort(compareText);
      for (let start = 0; start < ids.length; start += SEARCH_ID_CHUNK) {
        const chunk = ids.slice(start, start + SEARCH_ID_CHUNK);
        queries.push({
          sql: `${base} AND d.draft_id IN (${chunk.map(() => "?").join(",")})`,
          params: [...lead, ...chunk],
        });
      }
    };
    if (ftsQuery !== "") {
      scope(pageBase, [match]);
      scope(assetBase, [ftsQuery]);
    }
    if (words.length > 0) {
      scope(
        nameBase,
        words.map((word) => `%${word.replace(/[\\%_]/gu, "\\$&")}%`),
      );
    }
    const searched = yield* Effect.forEach(queries, (query) =>
      ctx.db.all<HitRow>(query.sql, query.params),
    ).pipe(Effect.orElseSucceed(() => undefined));
    if (searched === undefined) {
      return found;
    }
    const rows = searched.flat().sort((a, b) => a.rank - b.rank);
    for (const row of rows) {
      if (found.has(row.draft_id)) {
        continue;
      }
      const texts = [row.s0, row.s1, row.s2, row.s3];
      // A snippet from the first column that holds a marked match.
      const snippet = texts.find((text) => (text ?? "").includes("\u0001")) ?? texts[0] ?? "";
      found.set(row.draft_id, { rank: row.rank, snippet: safeSnippet(snippet) });
    }
    return found;
  });

// --- Matching and sorting -----------------------------------------------------------------------

/** `org/name`, or whichever of the two the draft has. */
const repoLabel = (draft: Doc): string | undefined => {
  const parts = [draft["repoOrg"], draft["repoName"]].filter(truthy).map(String);
  return parts.length > 0 ? parts.join("/") : undefined;
};

const numberOf = (value: unknown): number => asInt(value) ?? 0;

const VERSION_TESTS = new Map<string, (count: number, number: number) => boolean>([
  [">", (count, number) => count > number],
  [">=", (count, number) => count >= number],
  ["<", (count, number) => count < number],
  ["<=", (count, number) => count <= number],
]);

const compareVersion = (op: string, count: number, number: number): boolean =>
  VERSION_TESTS.get(op)?.(count, number) ?? count === number;

/** The `is:` flags that test the draft alone: each returns true when the draft fails it. */
const FLAG_MISSES = new Map<string, (draft: Doc) => boolean>([
  ["archived", (draft) => !truthy(draft["archived"])],
  ["favorite", (draft) => !truthy(draft["favorite"])],
  ["living", (draft) => numberOf(draft["versionCount"]) <= 1],
  ["disabled", (draft) => !truthy(draft["disabled"])],
  ["untagged", (draft) => asArray(draft["tags"]).length > 0],
]);

const matchesQuery = (
  draft: Doc,
  parsed: ParsedQuery,
  granted: ReadonlySet<string>,
  sharedView: boolean,
  nowMs: number,
): boolean => {
  const flags = parsed.is;
  const count = numberOf(draft["versionCount"]);
  const tags = asArray(draft["tags"]);
  const visibility = asText(draft["visibility"]);
  const label = (repoLabel(draft) ?? "").toLowerCase();
  const host = truthy(draft["repoHost"]) ? String(draft["repoHost"]) : "";
  const repoMiss = (wanted: string): boolean =>
    wanted === "none"
      ? label !== ""
      : label === "" || !`${host}/${label}`.toLowerCase().includes(wanted);
  const updated = asText(draft["updatedAt"]);
  const day = pySlice(updated, 10);
  const stamp = updated === "" ? undefined : parseIsoMillis(updated);
  const days = stamp === undefined ? undefined : (nowMs - stamp) / 86_400_000;
  const tooOld = ([op, number]: readonly [string, number]): boolean =>
    days === undefined || (op === "<" ? days >= number : days <= number);
  const misses = [
    [...flags].some((flag) => FLAG_MISSES.get(flag)?.(draft) === true),
    flags.has("shared") &&
      !sharedView &&
      !(granted.has(asText(draft["draftId"])) || visibility !== "private"),
    parsed.versions.some(([op, number]) => !compareVersion(op, count, number)),
    parsed.tags.some((tag) => !tags.includes(tag)),
    parsed.repos.some(repoMiss) || parsed.repoFacets.some((facet) => label !== facet),
    parsed.vis.length > 0 && !parsed.vis.includes(visibility),
    parsed.ws.length > 0 && !parsed.ws.includes(String(draft["workspace"]).toLowerCase()),
    parsed.after !== null && compareText(day, parsed.after) < 0,
    parsed.before !== null && compareText(day, parsed.before) >= 0,
    parsed.ages.some(tooOld),
  ];
  return !misses.includes(true);
};

const rankOf = (draft: Doc): number => (typeof draft["rank"] === "number" ? draft["rank"] : 0);

const byUpdated = (a: Doc, b: Doc): number =>
  compareText(asText(a["updatedAt"]), asText(b["updatedAt"]));

/** The ascending order of each sort; any other sort orders by `updatedAt`. */
const SORT_ORDERS = new Map<string, (a: Doc, b: Doc) => number>([
  ["living", (a, b) => numberOf(a["versionCount"]) - numberOf(b["versionCount"])],
  ["created", (a, b) => compareText(asText(a["createdAt"]), asText(b["createdAt"]))],
  ["title", (a, b) => compareText(casefold(asText(a["title"])), casefold(asText(b["title"])))],
  ["relevance", (a, b) => -rankOf(a) - -rankOf(b)],
  ["size", (a, b) => numberOf(a["sizeBytes"]) - numberOf(b["sizeBytes"])],
]);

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
    const lists = [
      parsed.versions,
      parsed.tags,
      parsed.repos,
      parsed.repoFacets,
      parsed.vis,
      parsed.ws,
      parsed.ages,
    ];
    const noFilter =
      parsed.is.size === 0 &&
      lists.every((list) => list.length === 0) &&
      parsed.after === null &&
      parsed.before === null;
    const noMatch = invalidTag || (parsed.blank && parsed.fts === "" && noFilter);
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
    const busy = yield* ctx.db.get<{ readonly n: number | bigint }>(
      "SELECT COUNT(*) AS n FROM drafts WHERE COALESCE(account_id, 'local') = ?" +
        " AND deleted_at IS NULL AND trashed_at IS NULL" +
        " AND pipeline_status IN ('queued', 'running')",
      [accountId],
    );
    const kindOf = (draft: Doc): string => asText(draft["kind"]) || "doc";
    const trashed = (yield* listTrashed(ctx, accountId, baseUrl)).map((draft): Doc => ({
      ...draft,
      workspace: draftWorkspace(draft, auth),
      visibility: effectiveVisibility(draft, auth),
    }));
    const live = own.filter((draft) => !archived(draft));
    const kindCount = (kind: string): number =>
      live.filter((draft) => kindOf(draft) === kind).length;
    const counts = {
      active: own.filter((draft) => !archived(draft)).length,
      docs: kindCount("doc"),
      files: kindCount("file"),
      media: kindCount("media"),
      sites: kindCount("site"),
      deleted: trashed.length,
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
        (view === "living" && numberOf(draft["versionCount"]) <= 1) ||
        (VIEW_KINDS.has(view) && kindOf(draft) !== VIEW_KINDS.get(view))
      );
    const sharedView = view === "shared";
    const pool = sharedView ? shared : view === "deleted" ? trashed : own.filter(inView);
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
        draftIds: sharedView ? new Set(pool.map((draft) => asText(draft["draftId"]))) : undefined,
        excludeTags: sharedView,
        text: parsed.text,
        includeTrashed: view === "deleted",
      });
      matched = matched.flatMap((draft) => {
        const hit = hits.get(asText(draft["draftId"]));
        return hit === undefined ? [] : [{ ...draft, rank: hit.rank, snippet: hit.snippet }];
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
    matched.sort((a, b) => byUpdated(b, a));
    if (sort === "favorited") {
      const starred = matched
        .filter((draft) => truthy(draft["favoritedAt"]))
        .sort((a, b) => orient(compareText(asText(a["favoritedAt"]), asText(b["favoritedAt"]))));
      matched = [...starred, ...matched.filter((draft) => !truthy(draft["favoritedAt"]))];
    } else if (sort !== "updated" || !reverse) {
      const compare = SORT_ORDERS.get(sort) ?? byUpdated;
      matched.sort((a, b) => orient(compare(a, b)));
    }
    const tagCounts = new Map<string, number>();
    const repoCounts = new Map<string, number>();
    for (const draft of pool) {
      for (const name of asStringArray(draft["tags"])) {
        tagCounts.set(name, (tagCounts.get(name) ?? 0) + 1);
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
      .sort((a, b) => byUpdated(b, a));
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
      /** Files and sites whose pipeline is still running: the live activity indicator. */
      processing: Number(busy?.n ?? 0),
      tags: facet(tagCounts).map(([name, count]) => ({ tag: name, count })),
      repos: facet(repoCounts).map(([name, count]) => ({ repo: name, count })),
      suggestedTags: inferSuggestedTags(own.filter((draft) => !archived(draft))),
      favorites,
      drafts: yield* withCards(ctx.db, matched, baseUrl),
    };
  });
