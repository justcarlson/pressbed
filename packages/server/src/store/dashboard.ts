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
import { decodeDraft, publicDraft, versionCountOf } from "./drafts.ts";
import { withCards } from "./cards.ts";
import { StorageError } from "./errors.ts";
import type { AuthConfig } from "./rbac.ts";
import {
  cappedVisibility,
  draftWorkspace,
  draftWorkspaceSql,
  effectiveVisibility,
  privateDraftSql,
} from "./rbac.ts";
import type { Doc } from "./util.ts";
import {
  asArray,
  asInt,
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
      const members = groups.get(stem);
      if (members === undefined) {
        groups.set(stem, [draft]);
      } else {
        members.push(draft);
      }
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

/**
 * One file name word as a substring `LIKE` on the trigram index. An `ESCAPE` clause switches the
 * trigram index off and scans every row, so only a word with a wildcard or backslash gets one.
 */
export const nameLike = (word: string): { readonly sql: string; readonly param: string } =>
  /[\\%_]/u.test(word)
    ? {
        sql: "asset_name_trigram.filenames LIKE ? ESCAPE '\\'",
        param: `%${word.replace(/[\\%_]/gu, "\\$&")}%`,
      }
    : { sql: "asset_name_trigram.filenames LIKE ?", param: `%${word}%` };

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
    /** Skip the snippets: the caller only needs the ids and ranks, and asks for snippets of one page. */
    readonly rankOnly?: boolean;
  } = {},
): Effect.Effect<Map<string, SearchHit>> =>
  Effect.gen(function* () {
    const { draftIds, excludeTags = false, includeTrashed = false, rankOnly = false } = options;
    const found = new Map<string, SearchHit>();
    const words = (options.text ?? []).flatMap((group) => group.split(" ")).filter((w) => w !== "");
    if (
      (ftsQuery === "" && words.length === 0) ||
      (draftIds !== undefined && draftIds.size === 0)
    ) {
      return found;
    }
    const match = excludeTags ? `{title slug description body} : (${ftsQuery})` : ftsQuery;
    const snippets = rankOnly
      ? "'' AS s0"
      : excludeTags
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
      ` ${rankOnly ? "''" : `snippet(asset_search, -1, ${MARK})`} AS s0` +
      " FROM asset_search JOIN drafts AS d ON d.draft_id = asset_search.draft_id" +
      ` WHERE asset_search MATCH ?${drafts}`;
    // The shared documents of an artifact. `artifact_search` never holds a private (`_*` or
    // `users/*`) document, and the scope below keeps the drafts to those the reader may see.
    const docBase =
      "SELECT artifact_search.draft_id AS draft_id," +
      " bm25(artifact_search, 0.0, 0.0, 1.0) AS rank," +
      ` ${rankOnly ? "''" : `snippet(artifact_search, 2, ${MARK})`} AS s0` +
      " FROM artifact_search JOIN drafts AS d ON d.draft_id = artifact_search.draft_id" +
      ` WHERE artifact_search MATCH ?${drafts}` +
      (excludeTags
        ? " AND (d.artifact_type IS NOT 'prompt' OR artifact_search.path != 'prompt')"
        : " AND artifact_search.path != 'prompt#shared'");
    const nameBase =
      "SELECT asset_name_trigram.draft_id AS draft_id, 0 AS rank, '' AS s0" +
      " FROM asset_name_trigram JOIN drafts AS d ON d.draft_id = asset_name_trigram.draft_id" +
      ` WHERE ${words.map((word) => nameLike(word).sql).join(" AND ")}${drafts}`;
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
      scope(docBase, [ftsQuery]);
    }
    if (words.length > 0) {
      scope(
        nameBase,
        words.map((word) => nameLike(word).param),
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

// --- Matching (shared view) ---------------------------------------------------------------------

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

/**
 * The filters of a dashboard search, applied in memory. Only the shared view uses it: its drafts come
 * from the caller, not from this account's rows. Every other view filters in SQL (`filterSql`).
 */
const matchesQuery = (draft: Doc, parsed: ParsedQuery, nowMs: number): boolean => {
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
  const days = stamp === undefined ? undefined : (nowMs - stamp) / MS_PER_DAY;
  const tooOld = ([op, number]: readonly [string, number]): boolean =>
    days === undefined || (op === "<" ? days >= number : days <= number);
  const misses = [
    [...parsed.is].some((flag) => FLAG_MISSES.get(flag)?.(draft) === true),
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

// --- SQL translation ----------------------------------------------------------------------------

/** A SQL condition on `drafts AS d`, with its parameters in placeholder order. */
interface Sql {
  readonly where: string;
  readonly params: ReadonlyArray<Param>;
}

const MS_PER_DAY = 86_400_000;
const JULIAN_UNIX_EPOCH = 2_440_587.5;
const TAG_FACET_LIMIT = 50;
const REPO_FACET_LIMIT = 30;
const FAVORITE_LIMIT = 50;
/** Suggested tags look at the newest drafts only: the stems of old drafts have settled. */
const SUGGEST_WINDOW = 200;
const KIND_SQL = "COALESCE(NULLIF(d.kind, ''), 'doc')";
const OWN_SQL = "COALESCE(d.account_id, 'local') = ? AND d.deleted_at IS NULL";
const LIVE_SQL = `${OWN_SQL} AND d.trashed_at IS NULL`;
const ACTIVE_SQL = `d.trashed_at IS NULL AND d.archived_at IS NULL`;
/**
 * Search hits as a table of `id, rank`: one JSON parameter, joined to the drafts. The CTE is
 * materialized once and `HITS_FROM` makes it the outer loop, so each hit is one primary key lookup.
 * Without that, SQLite may scan every draft and re-read the JSON for each (quadratic).
 */
export const HITS_SQL =
  "WITH hits(id, rank) AS MATERIALIZED (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]')" +
  " FROM json_each(?)) ";
export const HITS_FROM = "hits h CROSS JOIN drafts d ON d.draft_id = h.id";

type ArchiveScope = "only" | "any" | "none";

const clause = (where: string, ...params: Array<Param>): Sql => ({ where, params });

const allOf = (parts: ReadonlyArray<Sql>): Sql => ({
  where: parts.length === 0 ? "1" : parts.map((part) => part.where).join(" AND "),
  params: parts.flatMap((part) => part.params),
});

const anyOf = (parts: ReadonlyArray<Sql>): Sql =>
  parts.length === 0
    ? clause("0")
    : {
        where: `(${parts.map((part) => part.where).join(" OR ")})`,
        params: parts.flatMap((part) => part.params),
      };

const marks = (count: number): string => Array.from({ length: count }, () => "?").join(", ");

/** The rows a view shows, before any search filter. Facets count over this pool. */
const poolSql = (accountId: string, view: string, scope: ArchiveScope): Sql => {
  if (view === "deleted") {
    return clause(`${OWN_SQL} AND d.trashed_at IS NOT NULL`, accountId);
  }
  const kind = VIEW_KINDS.get(view);
  return allOf([
    clause(LIVE_SQL, accountId),
    ...(scope === "only"
      ? [clause("d.archived_at IS NOT NULL")]
      : scope === "none"
        ? [clause("d.archived_at IS NULL")]
        : []),
    ...(view === "favorites" ? [clause("d.favorited_at IS NOT NULL")] : []),
    ...(view === "living" ? [clause("d.version_count > 1")] : []),
    ...(kind === undefined ? [] : [clause(`${KIND_SQL} = ?`, kind)]),
  ]);
};

/**
 * The drafts whose effective visibility is one of `wanted`. A personal workspace is always private.
 * Elsewhere the effective value is the stored one (or the default) capped by the server maximum, so
 * it is found by asking `cappedVisibility` for each stored value instead of repeating its rules here.
 */
const visibilitySql = (auth: AuthConfig, wanted: ReadonlyArray<string>): Sql => {
  const secret = privateDraftSql(auth.policy);
  const names = VISIBILITIES.filter((name) => wanted.includes(cappedVisibility(name, auth)));
  const stored = anyOf([
    ...(names.length > 0 ? [clause(`d.visibility IN (${marks(names.length)})`, ...names)] : []),
    ...(wanted.includes(cappedVisibility(undefined, auth))
      ? [clause("(d.visibility IS NULL OR d.visibility = '')")]
      : []),
    ...(wanted.includes(cappedVisibility("\u0000", auth))
      ? [
          clause(
            "(d.visibility IS NOT NULL AND d.visibility <> ''" +
              ` AND d.visibility NOT IN (${marks(VISIBILITIES.length)}))`,
            ...VISIBILITIES,
          ),
        ]
      : []),
  ]);
  return anyOf([
    ...(wanted.includes("private") ? [secret] : []),
    allOf([clause(`NOT ${secret.where}`, ...secret.params), stored]),
  ]);
};

/** Shared: a grant or an open visibility. A personal workspace ignores both. */
const sharedSql = (auth: AuthConfig): Sql => {
  const secret = privateDraftSql(auth.policy);
  return allOf([
    clause(`NOT ${secret.where}`, ...secret.params),
    anyOf([
      clause("EXISTS (SELECT 1 FROM draft_grants g WHERE g.draft_id = d.draft_id)"),
      visibilitySql(
        auth,
        VISIBILITIES.filter((name) => name !== "private"),
      ),
    ]),
  ]);
};

const FLAG_SQL = new Map<string, string>([
  ["archived", "d.archived_at IS NOT NULL"],
  ["favorite", "d.favorited_at IS NOT NULL"],
  ["living", "d.version_count > 1"],
  ["disabled", "d.disabled_at IS NOT NULL"],
  ["untagged", "NOT EXISTS (SELECT 1 FROM draft_tags t WHERE t.draft_id = d.draft_id)"],
]);

const VERSION_OPS = new Set([">", ">=", "<", "<="]);

const workspaceSql = (auth: AuthConfig, wanted: ReadonlyArray<string>): Sql => {
  const workspace = draftWorkspaceSql(auth.policy);
  return clause(
    `lower(${workspace.where}) IN (${marks(wanted.length)})`,
    ...workspace.params,
    ...wanted,
  );
};

/** The search filters as SQL: `matchesQuery`, for rows that live in the database. */
const filterSql = (parsed: ParsedQuery, auth: AuthConfig, nowMs: number): ReadonlyArray<Sql> => {
  const nowJulian = nowMs / MS_PER_DAY + JULIAN_UNIX_EPOCH;
  return [
    ...[...parsed.is].map((flag) =>
      flag === "shared" ? sharedSql(auth) : clause(FLAG_SQL.get(flag) ?? "1"),
    ),
    ...parsed.versions.map(([op, number]) =>
      clause(`d.version_count ${VERSION_OPS.has(op) ? op : "="} ?`, number),
    ),
    ...parsed.tags.map((tag) =>
      clause(
        "EXISTS (SELECT 1 FROM draft_tags t WHERE t.draft_id = d.draft_id AND t.tag = ?)",
        tag,
      ),
    ),
    ...parsed.repos.map((wanted) =>
      wanted === "none"
        ? clause("COALESCE(d.repo_label, '') = ''")
        : clause(
            "(COALESCE(d.repo_label, '') <> '' AND instr(lower(" +
              "COALESCE(json_extract(d.doc, '$.repoHost'), '') || '/' || d.repo_label), ?) > 0)",
            wanted,
          ),
    ),
    ...parsed.repoFacets.map((facet) => clause("lower(COALESCE(d.repo_label, '')) = ?", facet)),
    ...(parsed.vis.length > 0 ? [visibilitySql(auth, parsed.vis)] : []),
    ...(parsed.ws.length > 0 ? [workspaceSql(auth, parsed.ws)] : []),
    ...(parsed.after === null
      ? []
      : [clause("COALESCE(substr(d.updated_at, 1, 10), '') >= ?", parsed.after)]),
    ...(parsed.before === null
      ? []
      : [clause("COALESCE(substr(d.updated_at, 1, 10), '') < ?", parsed.before)]),
    // An unparseable `updated_at` gives NULL, and NULL keeps nothing: the same as a miss.
    ...parsed.ages.map(([op, days]) =>
      clause(`(? - julianday(d.updated_at)) ${op === "<" ? "<" : ">"} ?`, nowJulian, days),
    ),
  ];
};

/** The columns each sort orders by. `title` and `relevance` are handled apart. */
const SORT_COLUMNS = new Map<string, string>([
  ["updated", "d.updated_at"],
  ["living", "d.version_count"],
  ["created", "d.created_at"],
  ["size", "COALESCE(d.size_bytes, 0)"],
]);

/**
 * The tie order of the old in-memory pipeline: the list order (favorites first, then insertion), after
 * a stable sort by `updatedAt`. The trash lists by the time of deletion.
 */
const tieOrder = (view: string): string =>
  view === "deleted" ? "d.trashed_at DESC, d.rowid" : "(d.favorited_at IS NULL), d.rowid";

const orderSql = (view: string, sort: string, direction: string): string => {
  const dir = direction === "desc" ? "DESC" : "ASC";
  const tie = tieOrder(view);
  if (sort === "favorited") {
    return `(d.favorited_at IS NULL), d.favorited_at ${dir}, d.updated_at DESC, ${tie}`;
  }
  if (sort === "relevance") {
    // bm25 ranks the best match lowest.
    return `h.rank ${direction === "desc" ? "ASC" : "DESC"}, d.updated_at DESC, ${tie}`;
  }
  return `${SORT_COLUMNS.get(sort) ?? "d.updated_at"} ${dir}, d.updated_at DESC, ${tie}`;
};

// --- Counts, facets and the lists beside the page -----------------------------------------------

const COUNT_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["active", ACTIVE_SQL],
  ["docs", `${ACTIVE_SQL} AND ${KIND_SQL} = 'doc'`],
  ["files", `${ACTIVE_SQL} AND ${KIND_SQL} = 'file'`],
  ["media", `${ACTIVE_SQL} AND ${KIND_SQL} = 'media'`],
  ["sites", `${ACTIVE_SQL} AND ${KIND_SQL} = 'site'`],
  ["deleted", "d.trashed_at IS NOT NULL"],
  ["favorites", `${ACTIVE_SQL} AND d.favorited_at IS NOT NULL`],
  ["living", `${ACTIVE_SQL} AND d.version_count > 1`],
  ["archived", "d.trashed_at IS NULL AND d.archived_at IS NOT NULL"],
  ["all", "d.trashed_at IS NULL"],
  // Files and sites whose pipeline is still running: the live activity indicator.
  ["processing", "d.trashed_at IS NULL AND d.pipeline_status IN ('queued', 'running')"],
];

/** Every count of the tabs, and the processing count, in one pass over the account's rows. */
const countsOf = (ctx: DraftsCtx, accountId: string) =>
  ctx.catalog.memo(
    `counts:${accountId}`,
    Effect.gen(function* () {
      const columns = COUNT_COLUMNS.map(
        ([name, condition]) =>
          `COALESCE(SUM(CASE WHEN ${condition} THEN 1 ELSE 0 END), 0) AS c_${name}`,
      );
      const row = yield* ctx.db.get<Readonly<Record<string, number | bigint | null>>>(
        `SELECT ${columns.join(", ")} FROM drafts d WHERE ${OWN_SQL}`,
        [accountId],
      );
      const count = (name: string): number => Number(row?.[`c_${name}`] ?? 0);
      return {
        counts: {
          active: count("active"),
          docs: count("docs"),
          files: count("files"),
          media: count("media"),
          sites: count("sites"),
          deleted: count("deleted"),
          favorites: count("favorites"),
          living: count("living"),
          archived: count("archived"),
          all: count("all"),
        },
        processing: count("processing"),
      };
    }),
  );

interface Facets {
  readonly tags: ReadonlyArray<{ readonly tag: string; readonly count: number }>;
  readonly repos: ReadonlyArray<{ readonly repo: string; readonly count: number }>;
}

interface FacetRow {
  readonly name: string;
  readonly n: number | bigint;
}

/** The most used tags and repositories of a view, counted over its unfiltered rows. */
const facetsOf = (
  ctx: DraftsCtx,
  accountId: string,
  view: string,
  scope: ArchiveScope,
): Effect.Effect<Facets, StorageError> =>
  ctx.catalog.memo(
    `facets:${accountId}:${view}:${scope}`,
    Effect.gen(function* () {
      const pool = poolSql(accountId, view, scope);
      const tags = yield* ctx.db.all<FacetRow>(
        "SELECT t.tag AS name, COUNT(*) AS n FROM drafts d JOIN draft_tags t ON t.draft_id = d.draft_id" +
          ` WHERE ${pool.where} GROUP BY t.tag ORDER BY n DESC, t.tag ASC LIMIT ${TAG_FACET_LIMIT}`,
        pool.params,
      );
      const repos = yield* ctx.db.all<FacetRow>(
        "SELECT d.repo_label AS name, COUNT(*) AS n FROM drafts d" +
          ` WHERE ${pool.where} AND COALESCE(d.repo_label, '') <> ''` +
          ` GROUP BY d.repo_label ORDER BY n DESC, d.repo_label ASC LIMIT ${REPO_FACET_LIMIT}`,
        pool.params,
      );
      return {
        tags: tags.map((row) => ({ tag: row.name, count: Number(row.n) })),
        repos: repos.map((row) => ({ repo: row.name, count: Number(row.n) })),
      };
    }),
  );

/** One tag per untagged draft of the newest drafts, from a name stem they share. */
const suggestedTagsOf = (ctx: DraftsCtx, accountId: string): Effect.Effect<Doc, StorageError> =>
  ctx.catalog.memo(
    `suggested:${accountId}`,
    Effect.map(
      ctx.db.all<{
        readonly draft_id: string;
        readonly slug: string | null;
        readonly title: string | null;
        readonly tagged: number | bigint;
      }>(
        "SELECT d.draft_id AS draft_id, d.slug AS slug, d.title AS title," +
          " EXISTS (SELECT 1 FROM draft_tags t WHERE t.draft_id = d.draft_id) AS tagged" +
          ` FROM drafts d WHERE ${LIVE_SQL} AND d.archived_at IS NULL` +
          ` ORDER BY d.updated_at DESC, d.rowid LIMIT ${SUGGEST_WINDOW}`,
        [accountId],
      ),
      (rows) =>
        inferSuggestedTags(
          rows.map((row): Doc => ({
            draftId: row.draft_id,
            slug: row.slug,
            title: row.title,
            tags: Number(row.tagged) > 0 ? ["tagged"] : [],
          })),
        ),
    ),
  );

interface PageRow {
  readonly id: string;
  readonly doc: string;
  readonly versions: number | bigint;
}

/** The public form of a stored row, with its effective workspace and visibility. */
const presentRow = (
  ctx: DraftsCtx,
  auth: AuthConfig,
  baseUrl: string,
  row: PageRow,
): Effect.Effect<Doc, StorageError> =>
  Effect.flatMap(decodeDraft(row.doc), (draft) =>
    Effect.map(versionCountOf(ctx, draft, Number(row.versions)), (count): Doc => {
      const shown = publicDraft(draft, baseUrl, count);
      return {
        ...shown,
        workspace: draftWorkspace(shown, auth),
        visibility: effectiveVisibility(shown, auth),
      };
    }),
  );

/** The starred drafts, newest first: the favorites bar. */
const favoritesOf = (
  ctx: DraftsCtx,
  auth: AuthConfig,
  accountId: string,
  baseUrl: string,
): Effect.Effect<Array<Doc>, StorageError> =>
  ctx.catalog.memo(
    `favorites:${accountId}:${baseUrl}:${auth.defaultVisibility}:${auth.maxVisibility}:${auth.policy.legacyWorkspace}`,
    Effect.gen(function* () {
      const rows = yield* ctx.db.all<PageRow>(
        "SELECT d.draft_id AS id, d.doc AS doc, d.version_count AS versions FROM drafts d" +
          ` WHERE ${LIVE_SQL} AND d.archived_at IS NULL AND d.favorited_at IS NOT NULL` +
          ` ORDER BY d.updated_at DESC, d.rowid LIMIT ${FAVORITE_LIMIT}`,
        [accountId],
      );
      return yield* Effect.forEach(rows, (row) => presentRow(ctx, auth, baseUrl, row));
    }),
  );

/** The stored rows of these ids, in the order of `ids`. */
const rowsById = (
  ctx: DraftsCtx,
  ids: ReadonlyArray<string>,
): Effect.Effect<Array<PageRow>, StorageError> =>
  Effect.gen(function* () {
    if (ids.length === 0) {
      return [];
    }
    const rows = yield* ctx.db.all<PageRow>(
      "SELECT d.draft_id AS id, d.doc AS doc, d.version_count AS versions FROM drafts d" +
        " WHERE d.draft_id IN (SELECT value FROM json_each(?))",
      [JSON.stringify(ids)],
    );
    const byId = new Map(rows.map((row) => [row.id, row]));
    return ids.flatMap((id) => {
      const row = byId.get(id);
      return row === undefined ? [] : [row];
    });
  });

// --- The dashboard ------------------------------------------------------------------------------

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
  /** How many drafts are shared with the caller, when the caller did not load them. */
  readonly sharedCount?: number | undefined;
  /** The most drafts to return. Without it the page holds every match. */
  readonly limit?: number | undefined;
  /** The matches to skip before the page. */
  readonly offset?: number | undefined;
}

interface Page {
  readonly drafts: ReadonlyArray<Doc>;
  readonly total: number;
}

const wholeNumber = (value: number | undefined): number | undefined =>
  value === undefined || !Number.isFinite(value) ? undefined : Math.max(0, Math.trunc(value));

/** The dashboard state: one page of a view, search and sort, plus facets (`query_dashboard`). */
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
    const sharedView = view === "shared";
    const archiveScope: ArchiveScope =
      view === "archived" || parsed.is.has("archived") ? "only" : view === "all" ? "any" : "none";
    const ranked = parsed.fts !== "";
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
    const limit = wholeNumber(options.limit);
    const offset = wholeNumber(options.offset) ?? 0;
    const nowMs = yield* Clock.currentTimeMillis;
    const stats = yield* countsOf(ctx, accountId);
    const sharedCount = options.sharedDrafts?.length ?? wholeNumber(options.sharedCount) ?? 0;

    // The shared view: drafts handed in by the caller, filtered and sorted in memory.
    const sharedPage = Effect.gen(function* () {
      // A reader sees neither the owner's tags nor the owner's archive state.
      const pool = (options.sharedDrafts ?? []).map((draft): Doc => ({
        ...draft,
        tags: [],
        archived: false,
        archivedAt: null,
        favorite: false,
        favoritedAt: null,
      }));
      let matched: Array<Doc> = noMatch
        ? []
        : pool.filter((draft) => matchesQuery(draft, parsed, nowMs));
      if (ranked) {
        const hits = yield* searchFts(ctx, accountId, parsed.fts, {
          draftIds: new Set(pool.map((draft) => asText(draft["draftId"]))),
          excludeTags: true,
          text: parsed.text,
        });
        matched = matched.flatMap((draft) => {
          const hit = hits.get(asText(draft["draftId"]));
          return hit === undefined ? [] : [{ ...draft, rank: hit.rank, snippet: hit.snippet }];
        });
      }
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
      const repoCounts = new Map<string, number>();
      for (const draft of pool) {
        const label = repoLabel(draft);
        if (label !== undefined) {
          repoCounts.set(label, (repoCounts.get(label) ?? 0) + 1);
        }
      }
      const repos = [...repoCounts.entries()]
        .sort((a, b) => b[1] - a[1] || compareText(a[0], b[0]))
        .slice(0, REPO_FACET_LIMIT)
        .map(([name, count]) => ({ repo: name, count }));
      const page: Page = {
        drafts: matched.slice(offset, limit === undefined ? undefined : offset + limit),
        total: matched.length,
      };
      return { page, facets: { tags: [], repos } satisfies Facets };
    });

    // Every other view: SQL filters, orders and pages; only the page rows are decoded.
    const ownPage = Effect.gen(function* () {
      const pool = poolSql(accountId, view, archiveScope);
      const filters = noMatch ? [clause("0")] : filterSql(parsed, auth, nowMs);
      const where = allOf([pool, ...filters]);
      const hits =
        ranked && !noMatch
          ? yield* searchFts(ctx, accountId, parsed.fts, {
              text: parsed.text,
              includeTrashed: view === "deleted",
              rankOnly: true,
            })
          : new Map<string, SearchHit>();
      const facets = yield* facetsOf(ctx, accountId, view, archiveScope);
      if (ranked && hits.size === 0) {
        return { page: { drafts: [], total: 0 } satisfies Page, facets };
      }
      const lead = ranked
        ? {
            sql: HITS_SQL,
            params: [JSON.stringify(Array.from(hits, ([id, hit]) => [id, hit.rank]))],
          }
        : { sql: "", params: [] };
      const from = ranked ? HITS_FROM : "drafts d";
      const params = [...lead.params, ...where.params];
      const countRows = Effect.map(
        ctx.db.get<{ readonly n: number | bigint }>(
          `${lead.sql}SELECT COUNT(*) AS n FROM ${from} WHERE ${where.where}`,
          params,
        ),
        (counted) => Number(counted?.n ?? 0),
      );
      // An unfiltered view is a tab count already in hand. A filtered one is counted once per
      // write generation. A relative age filter moves with the clock, so it is never kept.
      const unfiltered = !ranked && filters.length === 0;
      const tabCount = unfiltered
        ? (stats.counts as Readonly<Record<string, number>>)[view]
        : undefined;
      const total =
        tabCount !== undefined
          ? tabCount
          : parsed.ages.length > 0
            ? yield* countRows
            : yield* ctx.catalog.memo(
                `count:${accountId}:${view}:${archiveScope}:${q}:${tag}:${repo}`,
                countRows,
              );
      let rows: Array<PageRow>;
      if (sort === "title") {
        // Titles order by Unicode case folding, which SQLite does not do: sort the ids in memory.
        const ids = yield* ctx.db.all<{ readonly id: string; readonly title: string | null }>(
          `${lead.sql}SELECT d.draft_id AS id, d.title AS title FROM ${from} WHERE ${where.where}` +
            ` ORDER BY d.updated_at DESC, ${tieOrder(view)}`,
          params,
        );
        const ordered = [...ids].sort((a, b) =>
          orient(compareText(casefold(a.title ?? ""), casefold(b.title ?? ""))),
        );
        rows = yield* rowsById(
          ctx,
          ordered
            .slice(offset, limit === undefined ? undefined : offset + limit)
            .map((row) => row.id),
        );
      } else {
        rows = [
          ...(yield* ctx.db.all<PageRow>(
            `${lead.sql}SELECT d.draft_id AS id, d.doc AS doc, d.version_count AS versions` +
              ` FROM ${from} WHERE ${where.where} ORDER BY ${orderSql(view, sort, direction)}` +
              " LIMIT ? OFFSET ?",
            [...params, limit ?? -1, offset],
          )),
        ];
      }
      const snippets =
        ranked && rows.length > 0
          ? yield* searchFts(ctx, accountId, parsed.fts, {
              draftIds: new Set(rows.map((row) => row.id)),
              text: parsed.text,
              includeTrashed: view === "deleted",
            })
          : new Map<string, SearchHit>();
      const drafts = yield* Effect.forEach(rows, (row) =>
        Effect.map(presentRow(ctx, auth, baseUrl, row), (draft): Doc => {
          const hit = hits.get(row.id);
          return hit === undefined
            ? draft
            : { ...draft, rank: hit.rank, snippet: snippets.get(row.id)?.snippet ?? "" };
        }),
      );
      return { page: { drafts, total } satisfies Page, facets };
    });

    const { page, facets } = sharedView ? yield* sharedPage : yield* ownPage;
    const favorites = yield* favoritesOf(ctx, auth, accountId, baseUrl);
    const suggestedTags = yield* suggestedTagsOf(ctx, accountId);
    const drafts = yield* withCards(ctx.db, page.drafts, baseUrl);
    return {
      view,
      q,
      sort,
      direction,
      ranked,
      group,
      tag: cleanTag,
      repo: pyStrip(repo),
      counts: { ...stats.counts, shared: sharedCount },
      /** Files and sites whose pipeline is still running: the live activity indicator. */
      processing: stats.processing,
      tags: facets.tags,
      repos: facets.repos,
      suggestedTags,
      favorites,
      drafts,
      total: page.total,
      offset,
      limit: limit ?? null,
      hasMore: offset + drafts.length < page.total,
    };
  });
