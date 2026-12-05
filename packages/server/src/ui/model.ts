/**
 * The data the management pages share: schemas for props and state, the normalizers that turn the
 * store's loose JSON into them, and the pure helpers (time buckets, grouping, fuzzy match, URL
 * building). Nothing here touches Node, so the browser bundle can import it.
 */
import { Schema } from "effect";
import { UiSchema } from "effect/ui";

export const Theme = Schema.Literals(["system", "light", "dark"]);
export type Theme = typeof Theme.Type;

export const ViewName = Schema.Literals(["active", "favorites", "living", "shared", "archived"]);
export type ViewName = typeof ViewName.Type;
export const VIEWS: ReadonlyArray<ViewName> = [
  "active",
  "favorites",
  "living",
  "shared",
  "archived",
];
export const VIEW_LABELS: Readonly<Record<ViewName, string>> = {
  active: "Active",
  favorites: "Favorites",
  living: "Living",
  shared: "Shared",
  archived: "Archived",
};

export const SortName = Schema.Literals(["relevance", "updated", "created", "title", "versions"]);
export type SortName = typeof SortName.Type;
/** Every sort. `relevance` ranks search results, so it applies only while `q` is set. */
export const SORTS: ReadonlyArray<SortName> = [
  "relevance",
  "updated",
  "created",
  "title",
  "versions",
];
export const SORT_LABELS: Readonly<Record<SortName, string>> = {
  relevance: "Relevance",
  updated: "Updated",
  created: "Created",
  title: "Title",
  versions: "Versions",
};
/** The sort names the store understands. `versions` is the store's `living`. */
export const SORT_PARAM: Readonly<Record<SortName, string>> = {
  relevance: "relevance",
  updated: "updated",
  created: "created",
  title: "title",
  versions: "living",
};

export const GroupName = Schema.Literals(["time", "repo", "none"]);
export type GroupName = typeof GroupName.Type;
export const GROUPS: ReadonlyArray<GroupName> = ["time", "repo", "none"];
export const GROUP_LABELS: Readonly<Record<GroupName, string>> = {
  time: "Time",
  repo: "Repo",
  none: "None",
};

export const Direction = Schema.Literals(["asc", "desc"]);
export type Direction = typeof Direction.Type;

export const Draft = Schema.Struct({
  draftId: Schema.String,
  title: Schema.String,
  description: Schema.String,
  tags: Schema.Array(Schema.String),
  favorite: Schema.Boolean,
  archived: Schema.Boolean,
  versionCount: Schema.Number,
  updatedAt: Schema.String,
  visibility: Schema.String,
  workspace: Schema.String,
  repo: Schema.String,
  disabled: Schema.Boolean,
  shareUrl: Schema.String,
  snippet: Schema.String,
});
export type Draft = typeof Draft.Type;

export const Facet = Schema.Struct({ name: Schema.String, count: Schema.Number });
export type Facet = typeof Facet.Type;

export const Counts = Schema.Struct({
  active: Schema.Number,
  favorites: Schema.Number,
  living: Schema.Number,
  shared: Schema.Number,
  archived: Schema.Number,
});
export type Counts = typeof Counts.Type;

export const DashboardData = Schema.Struct({
  view: ViewName,
  q: Schema.String,
  sort: SortName,
  direction: Direction,
  group: GroupName,
  tag: Schema.String,
  repo: Schema.String,
  counts: Counts,
  tags: Schema.Array(Facet),
  repos: Schema.Array(Facet),
  favorites: Schema.Array(Draft),
  drafts: Schema.Array(Draft),
});
export type DashboardData = typeof DashboardData.Type;

export const KeyRow = Schema.Struct({
  keyId: Schema.String,
  name: Schema.String,
  createdAt: Schema.String,
  lastUsedAt: Schema.String,
});
export type KeyRow = typeof KeyRow.Type;

export const Nav = Schema.Literals(["drafts", "connect", "keys"]);
export type Nav = typeof Nav.Type;

export const Chrome = Schema.Struct({
  baseUrl: Schema.String,
  csrf: Schema.String,
  account: Schema.String,
  role: Schema.String,
  workspaces: Schema.Array(Schema.String),
  theme: Theme,
  canPublish: Schema.Boolean,
  now: Schema.Number,
  nav: Nav,
});
export type Chrome = typeof Chrome.Type;

export const ActivateData = Schema.Struct({
  code: Schema.String,
  found: Schema.Boolean,
  client: Schema.String,
  from: Schema.String,
  expires: Schema.String,
  publishTo: Schema.Array(Schema.String),
  isAdmin: Schema.Boolean,
  confirmError: Schema.Boolean,
  result: Schema.Literals(["", "approved", "denied", "missing"]),
});
export type ActivateData = typeof ActivateData.Type;

/** What the page body shows. */
export const Page = UiSchema.TaggedEnum({
  Dashboard: { data: DashboardData },
  Keys: { keys: Schema.Array(KeyRow) },
  Activate: { activate: ActivateData },
});
export type Page = typeof Page.Type;

export const AppProps = Schema.Struct({ chrome: Chrome, page: Page });
export type AppProps = typeof AppProps.Type;

// ---------------------------------------------------------------------------------------------
// Normalizers: store JSON -> schema values.
// ---------------------------------------------------------------------------------------------

type Loose = Readonly<Record<string, unknown>>;

const isLoose = (value: unknown): value is Loose =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown, fallback = ""): string =>
  typeof value === "string" ? value : typeof value === "number" ? String(value) : fallback;

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;

const flag = (value: unknown): boolean => value === true || value === 1;

const list = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

const oneOf = <A extends string>(value: unknown, allowed: ReadonlyArray<A>, fallback: A): A =>
  allowed.find((item) => item === value) ?? fallback;

/** `org/name`, or whichever half exists. */
export const repoLabel = (org: unknown, name: unknown): string => {
  const left = text(org);
  const right = text(name);
  return left !== "" && right !== "" ? `${left}/${right}` : right !== "" ? right : left;
};

export const normalizeDraft = (raw: unknown): Draft | undefined => {
  if (!isLoose(raw)) return undefined;
  const draftId = text(raw["draftId"]);
  if (draftId === "") return undefined;
  const workspace = raw["workspace"];
  return {
    draftId,
    title: text(raw["title"], draftId),
    description: text(raw["description"]),
    tags: list(raw["tags"]).filter((tag): tag is string => typeof tag === "string" && tag !== ""),
    favorite: flag(raw["favorite"]),
    archived: flag(raw["archived"]),
    versionCount: Math.max(
      count(raw["versionCount"]),
      count(raw["latestVersionNumber"]) > 0 ? 1 : 0,
    ),
    updatedAt: text(raw["updatedAt"]),
    visibility: text(raw["visibility"]),
    workspace: isLoose(workspace) ? text(workspace["name"] ?? workspace["id"]) : text(workspace),
    repo: repoLabel(raw["repoOrg"], raw["repoName"]),
    disabled: flag(raw["disabled"]),
    shareUrl: text(raw["shareUrl"]),
    snippet: text(raw["snippet"]),
  };
};

const drafts = (value: unknown): ReadonlyArray<Draft> =>
  list(value).flatMap((item) => {
    const draft = normalizeDraft(item);
    return draft === undefined ? [] : [draft];
  });

const facets = (value: unknown, nameKey: string): ReadonlyArray<Facet> =>
  list(value).flatMap((item) =>
    isLoose(item) && text(item[nameKey]) !== ""
      ? [{ name: text(item[nameKey]), count: count(item["count"]) }]
      : [],
  );

/** The store's dashboard state (or the `?format=json` body) as `DashboardData`. */
export const normalizeDashboard = (raw: unknown): DashboardData => {
  const state: Loose = isLoose(raw) ? raw : {};
  const counts: Loose = isLoose(state["counts"]) ? state["counts"] : {};
  const sort = text(state["sort"]);
  const q = text(state["q"]);
  const named =
    sort === "living" ? "versions" : oneOf(sort, SORTS, q === "" ? "updated" : "relevance");
  return {
    view: oneOf(state["view"], VIEWS, "active"),
    q,
    sort: named === "relevance" && q === "" ? "updated" : named,
    direction: oneOf(state["direction"], ["asc", "desc"] as const, "desc"),
    group: oneOf(state["group"], GROUPS, "time"),
    tag: text(state["tag"]),
    repo: text(state["repo"]),
    counts: {
      active: count(counts["active"]),
      favorites: count(counts["favorites"]),
      living: count(counts["living"]),
      shared: count(counts["shared"]),
      archived: count(counts["archived"]),
    },
    tags: facets(state["tags"], "tag"),
    repos: facets(state["repos"], "repo"),
    favorites: drafts(state["favorites"]),
    drafts: drafts(state["drafts"]),
  };
};

// ---------------------------------------------------------------------------------------------
// Time.
// ---------------------------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

export const stampOf = (value: string): number | undefined => {
  if (value === "") return undefined;
  const millis = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/u.test(value) ? value : `${value}Z`);
  return Number.isNaN(millis) ? undefined : millis;
};

export type Bucket = "Today" | "This week" | "This month" | "Earlier";
export const BUCKETS: ReadonlyArray<Bucket> = ["Today", "This week", "This month", "Earlier"];

export const timeBucket = (updatedAt: string, nowMs: number): Bucket => {
  const moment = stampOf(updatedAt);
  if (moment === undefined) return "Earlier";
  if (Math.floor(moment / DAY_MS) >= Math.floor(nowMs / DAY_MS)) return "Today";
  if (nowMs - moment < 7 * DAY_MS) return "This week";
  if (nowMs - moment < 30 * DAY_MS) return "This month";
  return "Earlier";
};

/** `now`, `5m`, `3h`, `2d`, or a short date. */
export const relativeAge = (updatedAt: string, nowMs: number): string => {
  const moment = stampOf(updatedAt);
  if (moment === undefined) return "";
  const seconds = (nowMs - moment) / 1000;
  if (seconds < 60) return "now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  if (seconds < 7 * 86_400) return `${Math.floor(seconds / 86_400)}d`;
  const date = new Date(moment);
  const label = `${MONTHS[date.getUTCMonth()] ?? ""} ${date.getUTCDate()}`;
  return date.getUTCFullYear() === new Date(nowMs).getUTCFullYear()
    ? label
    : `${label}, ${date.getUTCFullYear()}`;
};

export const exactTime = (updatedAt: string): string =>
  updatedAt === "" ? "" : `${updatedAt.slice(0, 16).replace("T", " ")} UTC`;

// ---------------------------------------------------------------------------------------------
// Grouping.
// ---------------------------------------------------------------------------------------------

export interface DraftGroup {
  readonly key: string;
  readonly label: string;
  readonly drafts: ReadonlyArray<Draft>;
}

export const groupDrafts = (
  list: ReadonlyArray<Draft>,
  group: GroupName,
  nowMs: number,
): ReadonlyArray<DraftGroup> => {
  if (group === "none") {
    return list.length === 0 ? [] : [{ key: "all", label: "", drafts: list }];
  }
  if (group === "repo") {
    const byRepo = new Map<string, Array<Draft>>();
    for (const draft of list) {
      const label = draft.repo === "" ? "No repository" : draft.repo;
      byRepo.set(label, [...(byRepo.get(label) ?? []), draft]);
    }
    return [...byRepo.entries()].map(([label, items]) => ({
      key: `repo:${label}`,
      label,
      drafts: items,
    }));
  }
  const byBucket = new Map<Bucket, Array<Draft>>();
  for (const draft of list) {
    const bucket = timeBucket(draft.updatedAt, nowMs);
    byBucket.set(bucket, [...(byBucket.get(bucket) ?? []), draft]);
  }
  return BUCKETS.flatMap((bucket) => {
    const items = byBucket.get(bucket);
    return items === undefined ? [] : [{ key: `time:${bucket}`, label: bucket, drafts: items }];
  });
};

// ---------------------------------------------------------------------------------------------
// URLs.
// ---------------------------------------------------------------------------------------------

export interface DashQuery {
  readonly view: ViewName;
  readonly q: string;
  readonly sort: SortName;
  readonly direction: Direction;
  readonly group: GroupName;
  readonly tag: string;
  readonly repo: string;
}

export const queryOf = (data: DashboardData): DashQuery => ({
  view: data.view,
  q: data.q,
  sort: data.sort,
  direction: data.direction,
  group: data.group,
  tag: data.tag,
  repo: data.repo,
});

export const defaultDirection = (sort: SortName): Direction => (sort === "title" ? "asc" : "desc");

/** The path part of the base URL, without a trailing slash: `""` or `/pressbed`. */
export const pathPrefix = (baseUrl: string): string =>
  (/^[A-Za-z][A-Za-z0-9+.-]*:\/\/[^/?#]*([^?#]*)/.exec(baseUrl)?.[1] ?? "").replace(/\/+$/, "");

/** `/dashboard?...`, leaving out every default. With `prefix`, a root-relative link for the page. */
export const dashPath = (
  query: DashQuery,
  format: "page" | "json" = "page",
  prefix = "",
): string => {
  const params = new URLSearchParams();
  if (query.view !== "active") params.set("view", query.view);
  if (query.q !== "") params.set("q", query.q);
  // With a search, the store ranks by relevance unless it gets a sort, so `updated` is explicit.
  if (
    query.q !== ""
      ? query.sort !== "relevance"
      : query.sort !== "updated" && query.sort !== "relevance"
  ) {
    params.set("sort", SORT_PARAM[query.sort]);
  }
  if (query.direction !== defaultDirection(query.sort)) params.set("dir", query.direction);
  if (query.group !== "time") params.set("group", query.group);
  if (query.tag !== "") params.set("tag", query.tag);
  if (query.repo !== "") params.set("repo", query.repo);
  if (format === "json") params.set("format", "json");
  const encoded = params.toString();
  return encoded === "" ? `${prefix}/dashboard` : `${prefix}/dashboard?${encoded}`;
};

export const draftPath = (draftId: string, prefix = ""): string =>
  `${prefix}/dashboard/drafts/${encodeURIComponent(draftId)}`;

/** The open-the-draft link: its share URL when it has one, else its detail page. */
export const openHref = (draft: Draft): string =>
  draft.shareUrl === "" ? draftPath(draft.draftId) : draft.shareUrl;

// ---------------------------------------------------------------------------------------------
// Fuzzy search for the command palette.
// ---------------------------------------------------------------------------------------------

/** A score above 0 when every character of `needle` appears in order in `haystack`. */
export const fuzzyScore = (needle: string, haystack: string): number => {
  const query = needle.trim().toLowerCase();
  if (query === "") return 1;
  const target = haystack.toLowerCase();
  const direct = target.indexOf(query);
  if (direct >= 0) return 1000 - direct;
  let score = 0;
  let from = 0;
  let streak = 0;
  for (const char of query) {
    if (char === " ") continue;
    const at = target.indexOf(char, from);
    if (at < 0) return 0;
    streak = at === from ? streak + 1 : 0;
    score += 1 + streak * 2 - Math.min(at - from, 8) * 0.1;
    from = at + 1;
  }
  return Math.max(score, 0.01);
};

export const draftScore = (needle: string, draft: Draft): number =>
  Math.max(
    fuzzyScore(needle, draft.title) * 3,
    fuzzyScore(needle, draft.description),
    fuzzyScore(needle, draft.tags.join(" ")) * 2,
    fuzzyScore(needle, draft.repo) * 2,
  );

// ---------------------------------------------------------------------------------------------
// Snippet text: the store wraps matches in `<mark>`. Draw them as marks, never as markup.
// ---------------------------------------------------------------------------------------------

export interface SnippetPart {
  readonly text: string;
  readonly mark: boolean;
}

/** The store escapes snippet text. Decode it once, with `&amp;` last so `&amp;lt;` stays `&lt;`. */
const decodeEntities = (text: string): string =>
  text
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");

export const snippetParts = (snippet: string): ReadonlyArray<SnippetPart> => {
  if (snippet === "") return [];
  const pieces = snippet.split(/(<mark>|<\/mark>)/u);
  const parts: Array<SnippetPart> = [];
  let marked = false;
  for (const piece of pieces) {
    if (piece === "<mark>") marked = true;
    else if (piece === "</mark>") marked = false;
    else if (piece !== "") parts.push({ text: piece, mark: marked });
  }
  // Anything that still looks like markup is shown as plain text.
  if (parts.some((part) => /[<>]/u.test(part.text))) return [{ text: snippet, mark: false }];
  return parts.map((part) => ({ text: decodeEntities(part.text), mark: part.mark }));
};

export const THEME_COLORS: Readonly<Record<"light" | "dark", string>> = {
  light: "#fafafa",
  dark: "#09090b",
};

export const THEME_LABELS: Readonly<Record<Theme, string>> = {
  system: "System",
  light: "Light",
  dark: "Dark",
};
