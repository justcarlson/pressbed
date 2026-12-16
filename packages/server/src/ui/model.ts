/**
 * The data the management pages share: schemas for props and state, the normalizers that turn the
 * store's loose JSON into them, and the pure helpers (time buckets, grouping, fuzzy match, URL
 * building). Nothing here touches Node, so the browser bundle can import it.
 */
import { Schema } from "effect";
import { UiSchema } from "effect/ui";

export const Theme = Schema.Literals(["system", "light", "dark"]);
export type Theme = typeof Theme.Type;

export const ShareOutcome = Schema.Literals(["ok", "cancelled", "failed"]);
export type ShareOutcome = typeof ShareOutcome.Type;

export const ViewName = Schema.Literals([
  "active",
  "docs",
  "files",
  "media",
  "sites",
  "favorites",
  "living",
  "shared",
  "deleted",
  "archived",
]);
export type ViewName = typeof ViewName.Type;
export const VIEWS: ReadonlyArray<ViewName> = ViewName.literals;
export const VIEW_LABELS: Readonly<Record<ViewName, string>> = {
  active: "All",
  docs: "Docs",
  files: "Files",
  media: "Media",
  sites: "Sites",
  favorites: "Favorites",
  living: "Living",
  shared: "Shared",
  deleted: "Deleted",
  archived: "Archived",
};
/** The category tabs, in order. Living stays reachable by link and by `is:` filter. */
export const TAB_VIEWS: ReadonlyArray<ViewName> = [
  "active",
  "favorites",
  "docs",
  "files",
  "media",
  "sites",
  "shared",
  "deleted",
  "archived",
];

export const SortName = Schema.Literals([
  "relevance",
  "updated",
  "created",
  "title",
  "versions",
  "size",
]);
export type SortName = typeof SortName.Type;
/** Every sort. `relevance` ranks search results, so it applies only while `q` is set. */
export const SORTS: ReadonlyArray<SortName> = SortName.literals;
export const SORT_LABELS: Readonly<Record<SortName, string>> = {
  relevance: "Relevance",
  updated: "Updated",
  created: "Created",
  title: "Title",
  versions: "Versions",
  size: "Size",
};
/** The sort names the store understands. `versions` is the store's `living`. */
export const SORT_PARAM: Readonly<Record<SortName, string>> = {
  relevance: "relevance",
  updated: "updated",
  created: "created",
  title: "title",
  versions: "living",
  size: "size",
};

export const Layout = Schema.Literals(["grid", "list"]);
export type Layout = typeof Layout.Type;
export const LAYOUT_LABELS: Readonly<Record<Layout, string>> = { grid: "Grid", list: "List" };

export const GroupName = Schema.Literals(["time", "repo", "none"]);
export type GroupName = typeof GroupName.Type;
export const GROUPS: ReadonlyArray<GroupName> = GroupName.literals;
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
  /** `doc`, `file`, `media` or `site`. */
  kind: Schema.String,
  mimeType: Schema.String,
  sizeBytes: Schema.Number,
  /** `agent@host`, or "" when the sender is not known. */
  provenance: Schema.String,
  pipelineStatus: Schema.String,
  pipelineDone: Schema.Number,
  pipelineTotal: Schema.Number,
  /** Pixels and seconds from the probe. 0 means not known. */
  width: Schema.Number,
  height: Schema.Number,
  durationSeconds: Schema.Number,
  /** The first names inside a ZIP and its entry count. */
  zipNames: Schema.Array(Schema.String),
  zipTotal: Schema.Number,
  /** The card image URL and its kind (`poster`, `thumb`, `site_shot`, `zip_card`), or "". */
  imageUrl: Schema.String,
  imageKind: Schema.String,
  /** The card image size in pixels, or `null` when the server does not know it. */
  imageWidth: Schema.NullOr(Schema.Finite),
  imageHeight: Schema.NullOr(Schema.Finite),
  trashedAt: Schema.String,
  /** The slug, or the id: the `<ref>` of `/f/<ref>`. */
  ref: Schema.String,
});
export type Draft = typeof Draft.Type;

/** A draft with every field empty. Fixtures and the palette matcher start from it. */
export const BLANK_DRAFT: Draft = {
  draftId: "",
  title: "",
  description: "",
  tags: [],
  favorite: false,
  archived: false,
  versionCount: 0,
  updatedAt: "",
  visibility: "",
  workspace: "",
  repo: "",
  disabled: false,
  shareUrl: "",
  snippet: "",
  kind: "doc",
  mimeType: "",
  sizeBytes: 0,
  provenance: "",
  pipelineStatus: "none",
  pipelineDone: 0,
  pipelineTotal: 0,
  width: 0,
  height: 0,
  durationSeconds: 0,
  zipNames: [],
  zipTotal: 0,
  imageUrl: "",
  imageKind: "",
  imageWidth: null,
  imageHeight: null,
  trashedAt: "",
  ref: "",
};

export const Facet = Schema.Struct({ name: Schema.String, count: Schema.Number });
export type Facet = typeof Facet.Type;

export const Counts = Schema.Struct({
  active: Schema.Number,
  docs: Schema.Number,
  files: Schema.Number,
  media: Schema.Number,
  sites: Schema.Number,
  favorites: Schema.Number,
  living: Schema.Number,
  shared: Schema.Number,
  deleted: Schema.Number,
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
  /** Files and sites whose pipeline has not finished. */
  processing: Schema.Number,
  /** Paging: the matches in all, where this page starts, its size (`null`: not paged) and more. */
  total: Schema.Number,
  offset: Schema.Number,
  limit: Schema.NullOr(Schema.Finite),
  hasMore: Schema.Boolean,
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

/**
 * The sub-nav every page frame shows: its order, labels and paths. The hydrated shell and the
 * static pages read the same table, so a new section appears in both.
 */
export const NAVS = Nav.literals;

export const NAV_LABELS: Readonly<Record<Nav, string>> = {
  drafts: "Drafts",
  connect: "Connect",
  keys: "API keys",
};

export const NAV_HREFS: Readonly<Record<Nav, string>> = {
  drafts: "/dashboard",
  connect: "/connect",
  keys: "/cli/auth",
};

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
  /** `PRESSBED_SITE_TITLE`. */
  siteTitle: Schema.String,
  /** `PRESSBED_ACCENT_PALETTE`, or "" for the default accent. */
  palette: Schema.String,
  /** The saved dashboard layout of this person. */
  layout: Layout,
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

export const Field = Schema.Struct({ name: Schema.String, value: Schema.String });
export type Field = typeof Field.Type;

export const VersionRow = Schema.Struct({
  number: Schema.Number,
  createdAt: Schema.String,
  size: Schema.Number,
  subject: Schema.String,
  dirty: Schema.Boolean,
  branch: Schema.String,
  sha: Schema.String,
  ciRunUrl: Schema.String,
  pages: Schema.Number,
  scripts: Schema.Boolean,
  /** Owner and admin only. A collaborator gets an empty list. */
  audit: Schema.Array(Field),
});
export type VersionRow = typeof VersionRow.Type;

export const Choice = Schema.Struct({ value: Schema.String, label: Schema.String });
export type Choice = typeof Choice.Type;

export const Grantee = Schema.Struct({
  type: Schema.String,
  value: Schema.String,
  role: Schema.String,
  name: Schema.String,
  sub: Schema.String,
});
export type Grantee = typeof Grantee.Type;

export const Candidate = Schema.Struct({
  type: Schema.String,
  value: Schema.String,
  name: Schema.String,
  detail: Schema.String,
});
export type Candidate = typeof Candidate.Type;

export const WorkspaceChoice = Schema.Struct({ name: Schema.String, members: Schema.Number });
export type WorkspaceChoice = typeof WorkspaceChoice.Type;

/**
 * One internet link of a draft, as the Share panel lists it. An encrypted link has no URL: its
 * key is not stored. `expiresAt` is "" for a link that never expires.
 */
export const PublicShareRow = Schema.Struct({
  shareId: Schema.String,
  mode: Schema.Literals(["e2ee", "public"]),
  hostKey: Schema.String,
  host: Schema.String,
  path: Schema.String,
  url: Schema.String,
  slug: Schema.String,
  status: Schema.String,
  draftVersion: Schema.Number,
  publishedAt: Schema.String,
  expiresAt: Schema.String,
  hasPassphrase: Schema.Boolean,
});
export type PublicShareRow = typeof PublicShareRow.Type;

/** The internet links block. Present only for a caller who may manage internet links. */
export const PublicSharing = Schema.Struct({
  enabled: Schema.Boolean,
  latestVersion: Schema.Number,
  disabled: Schema.Boolean,
  hostS: Schema.String,
  hostShare: Schema.String,
  shares: Schema.Array(PublicShareRow),
});
export type PublicSharing = typeof PublicSharing.Type;

/** One pre-scan finding. It never holds the matched text. */
export const ScanFindingRow = Schema.Struct({
  rule: Schema.String,
  kind: Schema.String,
  line: Schema.Number,
  page: Schema.String,
  token: Schema.String,
});
export type ScanFindingRow = typeof ScanFindingRow.Type;

export const SharingData = Schema.Struct({
  draftId: Schema.String,
  workspace: Schema.String,
  visibility: Schema.String,
  access: Schema.Array(Choice),
  grants: Schema.Array(Grantee),
  picks: Schema.Array(Candidate),
  workspaces: Schema.Array(WorkspaceChoice),
  canMove: Schema.Boolean,
  shareUrl: Schema.String,
  publicUrl: Schema.String,
  copyNote: Schema.String,
  publicSharing: Schema.NullOr(PublicSharing),
});
export type SharingData = typeof SharingData.Type;

export const DetailData = Schema.Struct({
  draftId: Schema.String,
  title: Schema.String,
  description: Schema.String,
  tags: Schema.Array(Schema.String),
  favorite: Schema.Boolean,
  archived: Schema.Boolean,
  disabled: Schema.Boolean,
  disabledReason: Schema.String,
  shareUrl: Schema.String,
  rawUrl: Schema.String,
  versionBase: Schema.String,
  updatedAt: Schema.String,
  repo: Schema.String,
  role: Schema.String,
  versions: Schema.Array(VersionRow),
  sharing: SharingData,
});
export type DetailData = typeof DetailData.Type;

export const ShareData = Schema.Struct({
  title: Schema.String,
  role: Schema.String,
  returnPath: Schema.String,
  /** The tab the page opens on: `tailnet` or `internet`. */
  tab: Schema.String,
  sharing: SharingData,
});
export type ShareData = typeof ShareData.Type;

export const ConnectCommands = Schema.Struct({
  npxBrowser: Schema.String,
  agentBrowser: Schema.String,
  selfHostNpx: Schema.String,
  selfHostAgent: Schema.String,
});
export type ConnectCommands = typeof ConnectCommands.Type;

export const ConnectData = Schema.Struct({
  publishTo: Schema.Array(Schema.String),
  readable: Schema.Array(Schema.String),
  commands: ConnectCommands,
});
export type ConnectData = typeof ConnectData.Type;

/** One entry of a file's manifest: a ZIP member or a site file. */
export const ManifestEntry = Schema.Struct({ path: Schema.String, size: Schema.Number });
export type ManifestEntry = typeof ManifestEntry.Type;

/** The first page of a manifest is 64 entries, the most the files API returns for one page. */
export const MANIFEST_PAGE = 64;

/**
 * What the `/f/<ref>` viewer shows. The server builds it from the draft row, its derivatives and
 * its pipeline, and the page then edits the tag list, the pipeline and the manifest page live.
 */
export const ViewerData = Schema.Struct({
  draftId: Schema.String,
  /** The slug, or the draft id when there is no slug: the `<ref>` of `/f/<ref>`. */
  ref: Schema.String,
  title: Schema.String,
  description: Schema.String,
  kind: Schema.String,
  mimeType: Schema.String,
  /** A ZIP by the worker's rule (the `.zip` name or a ZIP type): its entry list is indexed. */
  archive: Schema.Boolean,
  sizeBytes: Schema.Number,
  sha256: Schema.String,
  tags: Schema.Array(Schema.String),
  updatedAt: Schema.String,
  provenance: Schema.String,
  repo: Schema.String,
  /** The page URL people share, and the byte URL the player and the download button use. */
  pageUrl: Schema.String,
  rawUrl: Schema.String,
  downloadUrl: Schema.String,
  /** `pressbed get <url>`. */
  getCommand: Schema.String,
  autoSummary: Schema.String,
  transcript: Schema.String,
  pipelineStatus: Schema.String,
  pipelineDone: Schema.Number,
  pipelineTotal: Schema.Number,
  width: Schema.Number,
  height: Schema.Number,
  durationSeconds: Schema.Number,
  posterUrl: Schema.String,
  /** The static screenshot of a site, and its live URL when the viewer may frame it. */
  shotUrl: Schema.String,
  siteUrl: Schema.String,
  files: Schema.Array(ManifestEntry),
  filesTotal: Schema.Number,
  prevHref: Schema.String,
  prevTitle: Schema.String,
  nextHref: Schema.String,
  nextTitle: Schema.String,
  /** The owner or an admin: tags, reindex and trash are for them. */
  canEdit: Schema.Boolean,
  trashed: Schema.Boolean,
  expiresAt: Schema.String,
});
export type ViewerData = typeof ViewerData.Type;

/** What the page body shows. */
export const Page = UiSchema.TaggedEnum({
  Viewer: { viewer: ViewerData },
  Dashboard: { data: DashboardData },
  Keys: { keys: Schema.Array(KeyRow) },
  Activate: { activate: ActivateData },
  Detail: { detail: DetailData },
  Share: { share: ShareData },
  Connect: { connect: ConnectData },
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

/** The items `normalize` accepts, in order. */
const kept = <A>(value: unknown, normalize: (item: unknown) => A | undefined): ReadonlyArray<A> =>
  list(value).flatMap((item) => {
    const normalized = normalize(item);
    return normalized === undefined ? [] : [normalized];
  });

const tagList = (value: unknown): ReadonlyArray<string> =>
  list(value).filter((tag): tag is string => typeof tag === "string" && tag !== "");

const oneOf = <A extends string>(value: unknown, allowed: ReadonlyArray<A>, fallback: A): A =>
  allowed.find((item) => item === value) ?? fallback;

/** `org/name`, or whichever half exists. */
export const repoLabel = (org: unknown, name: unknown): string => {
  const left = text(org);
  const right = text(name);
  return left !== "" && right !== "" ? `${left}/${right}` : right !== "" ? right : left;
};

/** Who sent it. The CLI already names its agent `user@host`, so the source is only a fallback. */
const provenanceOf = (agent: unknown, source: unknown): string => {
  const who = text(agent);
  return who !== "" ? who : text(source);
};

/** A positive pixel size, or `null` for anything else. */
const pixels = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : null;

export const normalizeDraft = (raw: unknown): Draft | undefined => {
  if (!isLoose(raw)) return undefined;
  const draftId = text(raw["draftId"]);
  if (draftId === "") return undefined;
  const workspace = raw["workspace"];
  const meta: Loose = isLoose(raw["mediaMeta"]) ? raw["mediaMeta"] : {};
  const zip: Loose = isLoose(meta["zip"]) ? meta["zip"] : {};
  const image: Loose = isLoose(raw["cardImage"]) ? raw["cardImage"] : {};
  const kind = oneOf(raw["kind"], ["doc", "file", "media", "site"] as const, "doc");
  return {
    kind,
    mimeType: text(raw["mimeType"]),
    sizeBytes: count(raw["sizeBytes"]),
    provenance: provenanceOf(raw["provenanceAgent"], raw["provenanceSource"]),
    pipelineStatus: text(raw["pipelineStatus"], "none"),
    pipelineDone: count(raw["pipelineDone"]),
    pipelineTotal: count(raw["pipelineTotal"]),
    width: count(meta["width"]),
    height: count(meta["height"]),
    durationSeconds: count(meta["durationSeconds"]),
    zipNames: tagList(zip["names"]),
    zipTotal: count(zip["total"]),
    imageUrl: text(image["url"]),
    imageKind: text(image["kind"]),
    imageWidth: pixels(image["width"]),
    imageHeight: pixels(image["height"]),
    trashedAt: text(raw["trashedAt"]),
    ref: text(raw["slug"]) || draftId,
    draftId,
    title: text(raw["title"], draftId),
    description: text(raw["description"]),
    tags: tagList(raw["tags"]),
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
  const drafts = kept(state["drafts"], normalizeDraft);
  const limit = state["limit"];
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
      docs: count(counts["docs"]),
      files: count(counts["files"]),
      media: count(counts["media"]),
      sites: count(counts["sites"]),
      favorites: count(counts["favorites"]),
      living: count(counts["living"]),
      shared: count(counts["shared"]),
      deleted: count(counts["deleted"]),
      archived: count(counts["archived"]),
    },
    tags: facets(state["tags"], "tag"),
    repos: facets(state["repos"], "repo"),
    favorites: kept(state["favorites"], normalizeDraft),
    drafts,
    processing: count(state["processing"]),
    total: typeof state["total"] === "number" ? count(state["total"]) : drafts.length,
    offset: count(state["offset"]),
    limit: pixels(limit),
    hasMore: state["hasMore"] === true,
  };
};

// ---------------------------------------------------------------------------------------------
// Draft detail and sharing.
// ---------------------------------------------------------------------------------------------

const AUDIT_LABELS: ReadonlyArray<readonly [string, string]> = [
  ["fileSha256", "File SHA-256"],
  ["requestId", "Request"],
  ["apiKeyId", "API key"],
  ["sourceIp", "Source IP"],
  ["cliVersion", "CLI version"],
  ["ciActor", "CI actor"],
  ["hasInlineScript", "Inline script"],
  ["externalImageHosts", "External image hosts"],
];

const fieldText = (value: unknown): string =>
  typeof value === "boolean"
    ? value
      ? "Yes"
      : "No"
    : Array.isArray(value)
      ? value.map((item) => text(item)).join(", ")
      : text(value);

const WEB_URL_RE = /^https?:\/\/(?![^/?#]*@)(?:\[[^\]]+\]|[^/?#:\s]+)(?::\d+)?(?:[/?#]|$)/iu;

/** Only allow safe absolute `http:`/`https:` URLs with a host and no `@` userinfo. */
export const webUrl = (raw: unknown): string => {
  const value = text(raw).trim();
  return WEB_URL_RE.test(value) && URL.canParse(value) ? value : "";
};

/** One store version row. `audit` is false for a collaborator: the audit list stays empty. */
export const normalizeVersion = (raw: unknown, audit: boolean): VersionRow | undefined => {
  if (!isLoose(raw)) return undefined;
  const number = count(raw["versionNumber"]);
  if (number === 0) return undefined;
  return {
    number,
    createdAt: text(raw["createdAt"]),
    size: count(raw["fileSize"]),
    subject: text(raw["gitCommitSubject"]),
    dirty: flag(raw["gitDirty"]),
    branch: text(raw["gitBranch"]),
    sha: text(raw["gitCommitSha"]).slice(0, 12),
    ciRunUrl: webUrl(raw["ciRunUrl"]),
    pages: Math.max(1, count(raw["pageCount"])),
    scripts: flag(raw["allowInlineScript"]),
    audit: audit
      ? AUDIT_LABELS.flatMap(([key, name]) => {
          const value = raw[key];
          return value === undefined || value === null ? [] : [{ name, value: fieldText(value) }];
        })
      : [],
  };
};

const VISIBILITY_ORDER = ["private", "workspace", "authenticated", "link"] as const;

const ROLE_LABELS: Readonly<Record<string, string>> = {
  owner: "Workspace owner",
  admin: "Admin",
  editor: "Editor",
  viewer: "Viewer",
};

/** The signed-in role as people read it, or "" when the role is not known. */
export const roleName = (role: string): string =>
  role === "" ? "" : (ROLE_LABELS[role] ?? `${role.charAt(0).toUpperCase()}${role.slice(1)}`);

/** A workspace slug as people read it: "design-ops" is "Design Ops", "owner" is "Owner". */
export const workspaceLabel = (name: string): string =>
  name
    .split(/[-_\s]+/u)
    .filter((word) => word !== "")
    .map((word) => `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`)
    .join(" ");

const ACCESS_LABELS: Readonly<Record<string, string>> = {
  authenticated: "Anyone signed in",
  link: "Anyone with the link",
};

export const accessLabel = (visibility: string, workspace: string): string =>
  visibility !== "workspace"
    ? (ACCESS_LABELS[visibility] ?? "Only invited people")
    : workspace === ""
      ? "Everyone in this workspace"
      : `Everyone in the ${workspaceLabel(workspace)} workspace`;

const capitalized = (value: string): string =>
  value === "" ? "" : `${value.slice(0, 1).toUpperCase()}${value.slice(1).replaceAll("_", " ")}`;

/** `1 match`, `3 matches`: a count with its noun. */
export const plural = (count: number, one: string, many = `${one}s`): string =>
  `${count} ${count === 1 ? one : many}`;

const members = (count: number): string => plural(count, "member");

const normalizeShareRow = (raw: unknown): ReadonlyArray<PublicShareRow> => {
  if (!isLoose(raw)) return [];
  const shareId = text(raw["shareId"]);
  const status = text(raw["status"]);
  if (shareId === "" || (status !== "active" && status !== "revoking")) return [];
  return [
    {
      shareId,
      mode: oneOf(raw["mode"], ["e2ee", "public"] as const, "e2ee"),
      hostKey: text(raw["hostKey"]),
      host: text(raw["host"]),
      path: text(raw["path"]),
      url: text(raw["url"]),
      slug: text(raw["slug"]),
      status,
      draftVersion: count(raw["draftVersion"]),
      publishedAt: text(raw["publishedAt"]),
      expiresAt: text(raw["expiresAt"]),
      hasPassphrase: flag(raw["hasPassphrase"]),
    },
  ];
};

/** The `publicSharing` block, or `null` when the caller may not manage internet links. */
export const normalizePublicSharing = (raw: unknown): PublicSharing | null => {
  if (!isLoose(raw)) return null;
  const hosts: Loose = isLoose(raw["hosts"]) ? raw["hosts"] : {};
  return {
    enabled: flag(raw["enabled"]),
    latestVersion: count(raw["latestVersion"]),
    disabled: flag(raw["disabled"]),
    hostS: text(hosts["s"]),
    hostShare: text(hosts["share"]),
    shares: list(raw["shares"]).flatMap(normalizeShareRow),
  };
};

/** The findings of a 422 `scan_blocked` answer. */
export const normalizeFindings = (raw: unknown): ReadonlyArray<ScanFindingRow> =>
  list(raw).flatMap((item) =>
    isLoose(item) && text(item["rule"]) !== ""
      ? [
          {
            rule: text(item["rule"]),
            kind: text(item["kind"]) === "topology" ? "topology" : "credential",
            line: count(item["line"]),
            page: text(item["page"]),
            token: text(item["token"]),
          },
        ]
      : [],
  );

/** May the caller create internet links here? The server sends the block only when they may. */
export const canExternalShare = (sharing: SharingData): boolean =>
  sharing.publicSharing !== null && sharing.publicSharing.enabled;

/** The sharing JSON of `sharingPayload` as `SharingData`. */
export const normalizeSharing = (raw: unknown): SharingData => {
  const sharing: Loose = isLoose(raw) ? raw : {};
  const workspace = text(sharing["workspace"]);
  const directory: Loose = isLoose(sharing["directory"]) ? sharing["directory"] : {};
  const counts = new Map<string, number>();
  for (const group of list(directory["groups"])) {
    if (isLoose(group)) counts.set(text(group["value"]), count(group["memberCount"]));
  }
  const allowed = list(sharing["allowedVisibilities"]);
  const top = VISIBILITY_ORDER.indexOf(oneOf(sharing["maxVisibility"], VISIBILITY_ORDER, "link"));
  const visibility = text(sharing["visibility"], "private");
  const access = VISIBILITY_ORDER.slice(0, top + 1)
    .filter((value) => allowed.length === 0 || allowed.includes(value) || value === visibility)
    .map((value) => ({
      value,
      label: accessLabel(value, workspace),
    }));
  const grants = list(sharing["grants"]).flatMap((item): ReadonlyArray<Grantee> => {
    if (!isLoose(item)) return [];
    const type = text(item["type"]);
    const value = text(item["value"]);
    if (value === "") return [];
    const name =
      text(item["displayName"]) !== ""
        ? text(item["displayName"])
        : type === "workspace"
          ? `${workspaceLabel(value)} workspace`
          : value;
    const groupCount = counts.get(value) ?? 0;
    const sub =
      type === "group"
        ? groupCount > 0
          ? `Group · ${members(groupCount)}`
          : "Group"
        : type === "workspace"
          ? "Workspace"
          : (type === "email" || type === "tailscale_login") && name !== value
            ? value
            : capitalized(type);
    return [{ type, value, role: text(item["role"], "viewer"), name, sub }];
  });
  const granted = new Set(grants.map((grant) => `${grant.type}\u0000${grant.value}`));
  const ranked = list(directory["ranked"]);
  const source =
    ranked.length > 0
      ? ranked
      : [
          ...list(directory["people"]),
          ...list(directory["groups"]).map((item) =>
            isLoose(item) ? { ...item, type: "group" } : item,
          ),
        ];
  const picks = source.flatMap((item): ReadonlyArray<Candidate> => {
    if (!isLoose(item)) return [];
    const type = text(item["type"], "email");
    const value = text(item["value"]);
    if (value === "" || granted.has(`${type}\u0000${value}`)) return [];
    const name = text(item["displayName"]) === "" ? value : text(item["displayName"]);
    const detail =
      type === "group"
        ? members(count(item["memberCount"] ?? counts.get(value)))
        : name === value
          ? capitalized(type)
          : value;
    return [{ type, value, name, detail }];
  });
  const workspaces = list(sharing["movableWorkspaces"]).flatMap((item) =>
    isLoose(item) && text(item["name"]) !== ""
      ? [{ name: text(item["name"]), members: count(item["memberCount"]) }]
      : [],
  );
  const rawCopyNote = text(sharing["copyNote"]).trim();
  return {
    draftId: text(sharing["draftId"]),
    workspace,
    visibility,
    access,
    grants,
    picks,
    workspaces,
    canMove: flag(sharing["canMoveWorkspace"]),
    shareUrl: text(sharing["shareUrl"]),
    publicUrl: text(sharing["publicUrl"]),
    copyNote: rawCopyNote || defaultCopyNote(visibility, workspace, grants),
    publicSharing: normalizePublicSharing(sharing["publicSharing"]),
  };
};

/**
 * The store's draft detail JSON as `DetailData`. A collaborator's versions carry no audit fields:
 * only `owner` and `admin` get them.
 */
export const normalizeDetail = (
  raw: unknown,
  sharing: unknown,
  role: string,
  baseUrl: string,
): DetailData => {
  const detail: Loose = isLoose(raw) ? raw : {};
  const draft: Loose = isLoose(detail["draft"]) ? detail["draft"] : {};
  const draftId = text(draft["draftId"]);
  const audit = role === "owner" || role === "admin";
  const base = text(draft["versionBaseUrl"]);
  return {
    draftId,
    title: text(draft["title"], draftId),
    description: text(draft["description"]),
    tags: tagList(draft["tags"]),
    favorite: flag(draft["favorite"]),
    archived: flag(draft["archived"]),
    disabled: flag(draft["disabled"]),
    disabledReason: text(draft["disabledReason"]),
    shareUrl: text(draft["shareUrl"]),
    rawUrl: text(draft["rawUrl"]),
    versionBase:
      base !== "" ? base : `${baseUrl.replace(/\/+$/u, "")}/d/${encodeURIComponent(draftId)}`,
    updatedAt: text(draft["updatedAt"]),
    repo: repoLabel(draft["repoOrg"], draft["repoName"]),
    role,
    versions: kept(detail["versions"], (item) => normalizeVersion(item, audit)),
    sharing: normalizeSharing(sharing),
  };
};

const joinNames = (names: ReadonlyArray<string>): string => {
  if (names.length <= 1) return names[0] ?? "";
  const shown = names.length > 3 ? [...names.slice(0, 2), `${names.length - 2} others`] : names;
  return `${shown.slice(0, -1).join(", ")} and ${shown.at(-1) ?? ""}`;
};

const COPY_AUDIENCE: Readonly<Record<string, string>> = {
  link: "anyone with the link",
  authenticated: "everyone signed in",
};

/** The names of the people who may edit, and of those who may only view. */
const granteeNames = (grants: ReadonlyArray<Grantee>) => ({
  editors: grants.filter((grant) => grant.role === "editor").map((grant) => grant.name),
  viewers: grants.filter((grant) => grant.role !== "editor").map((grant) => grant.name),
});

const defaultCopyNote = (
  visibility: string,
  workspace: string,
  grants: ReadonlyArray<Grantee>,
): string => {
  const audience =
    visibility === "workspace"
      ? `members of ${workspace === "" ? "this" : `the ${workspaceLabel(workspace)}`} workspace`
      : COPY_AUDIENCE[visibility];
  if (audience !== undefined) return `${audience} can open it`;
  const { editors, viewers } = granteeNames(grants);
  if (editors.length > 0) return `you and ${joinNames(editors)} can edit`;
  if (viewers.length > 0) return `you and ${joinNames(viewers)} can view`;
  return "only you can open it";
};

/** The audience part of the copy confirmation toast, such as `only you can open it`. */
export const copyNoteOf = (sharing: SharingData): string =>
  sharing.copyNote.trim() || defaultCopyNote(sharing.visibility, sharing.workspace, sharing.grants);

/** Who can open the draft, as full sentences: `Only invited people can open this. Zach can edit.` */
export const accessSentence = (sharing: SharingData): string => {
  const open =
    sharing.visibility === "private"
      ? "Only you and the people you invite can open this."
      : `${accessLabel(sharing.visibility, sharing.workspace)} can open this.`;
  const { editors, viewers } = granteeNames(sharing.grants);
  const verb = (names: ReadonlyArray<string>, action: string): string =>
    names.length === 0 ? "" : ` ${joinNames(names)} can ${action}.`;
  return `${open}${verb(editors, "edit")}${verb(viewers, "view")}`;
};

/** `accessSentence` for the screen: a hyphen inside a name never breaks the line (`design-ops`). */
export const accessSentenceWhole = (sharing: SharingData): string =>
  accessSentence(sharing).replace(/(\w)-(?=\w)/g, "$1‑");

/** `62.5 KB` with a no-break space: a size for people. The exact byte count goes in a tooltip. */
export const humanSize = (bytes: number): string =>
  bytes < 1024
    ? `${bytes}\u00a0B`
    : bytes < 1024 * 1024
      ? `${(bytes / 1024).toFixed(1)}\u00a0KB`
      : `${(bytes / (1024 * 1024)).toFixed(1)}\u00a0MB`;

export const exactBytes = (bytes: number): string =>
  `${bytes.toLocaleString("en-US")} byte${bytes === 1 ? "" : "s"}`;

// ---------------------------------------------------------------------------------------------
// Time.
// ---------------------------------------------------------------------------------------------

const DAY_MS = 86_400_000;

export const stampOf = (value: string): number | undefined => {
  if (value === "") return undefined;
  const millis = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/u.test(value) ? value : `${value}Z`);
  return Number.isNaN(millis) ? undefined : millis;
};

export type Bucket = "Today" | "This week" | "This month" | "Earlier";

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
  return dayLabel(updatedAt, nowMs);
};

/** `Dec 22`, with the year when it is not this year. "" for an empty or bad stamp. */
export const dayLabel = (stamp: string, nowMs: number): string => {
  const moment = stampOf(stamp);
  if (moment === undefined) return "";
  const date = new Date(moment);
  const label = date.toLocaleString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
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
      const label = draft.repo || "No repository";
      byRepo.set(label, [...(byRepo.get(label) ?? []), draft]);
    }
    // Repos keep the order they first appear in; each keeps its drafts in the order given.
    return [...byRepo.entries()].map(([label, drafts]) => ({
      key: `repo:${label}`,
      label,
      drafts,
    }));
  }
  // A time group is a run of neighbours in one bucket. The list keeps the order the server gave
  // (oldest first, largest first), so a heading may come back: the order matters more.
  const runs: Array<{ label: string; drafts: Array<Draft> }> = [];
  for (const draft of list) {
    const label = timeBucket(draft.updatedAt, nowMs);
    const last = runs.at(-1);
    if (last !== undefined && last.label === label) {
      last.drafts.push(draft);
    } else {
      runs.push({ label, drafts: [draft] });
    }
  }
  return runs.map((run, at) => ({ key: `${group}:${run.label}:${at}`, ...run }));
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
  /** The page of the list, from 1. */
  readonly page: number;
  /** Rows per page. The default size stays out of URLs. */
  readonly limit: number;
}

/** How many drafts one dashboard page holds, and the most a request may ask for. */
export const DASHBOARD_PAGE = 24;
export const MAX_DASHBOARD_PAGE = 200;

/** The rows each page of `data` holds: its own `limit`, else the default. */
export const pageSizeOf = (data: { readonly limit: number | null }): number =>
  data.limit !== null && data.limit > 0 ? data.limit : DASHBOARD_PAGE;

/** The page that `data` shows, from 1. */
export const pageOf = (data: { readonly offset: number; readonly limit: number | null }): number =>
  Math.floor(data.offset / pageSizeOf(data)) + 1;

/** How many pages `data.total` rows make, at least 1. */
export const pageCountOf = (data: {
  readonly total: number;
  readonly limit: number | null;
}): number => Math.max(1, Math.ceil(data.total / pageSizeOf(data)));

export const queryOf = (data: DashboardData): DashQuery => ({
  view: data.view,
  q: data.q,
  sort: data.sort,
  direction: data.direction,
  group: data.group,
  tag: data.tag,
  repo: data.repo,
  page: pageOf(data),
  limit: pageSizeOf(data),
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
  // Size is a "largest first" sort, so the default direction for it is `desc` too.
  if (query.direction !== defaultDirection(query.sort)) params.set("dir", query.direction);
  if (query.group !== "time") params.set("group", query.group);
  if (query.tag !== "") params.set("tag", query.tag);
  if (query.repo !== "") params.set("repo", query.repo);
  if (query.limit !== DASHBOARD_PAGE) params.set("limit", String(query.limit));
  if (query.page > 1) params.set("page", String(query.page));
  if (format === "json") params.set("format", "json");
  const encoded = params.toString();
  return encoded === "" ? `${prefix}/dashboard` : `${prefix}/dashboard?${encoded}`;
};

/** The query that a `/dashboard?...` path names: the inverse of `dashPath`. Unknown values are defaults. */
export const queryOfPath = (path: string): DashQuery => {
  const params = new URLSearchParams(path.includes("?") ? path.slice(path.indexOf("?") + 1) : "");
  const q = params.get("q") ?? "";
  const sortParam = params.get("sort");
  const sort =
    SORTS.find((name) => SORT_PARAM[name] === sortParam) ?? (q === "" ? "updated" : "relevance");
  const page = Number.parseInt(params.get("page") ?? "1", 10);
  const limit = Number.parseInt(params.get("limit") ?? "", 10);
  return {
    view: oneOf(params.get("view"), VIEWS, "active"),
    q,
    sort,
    direction: oneOf(params.get("dir"), ["asc", "desc"] as const, defaultDirection(sort)),
    group: oneOf(params.get("group"), GROUPS, "time"),
    tag: params.get("tag") ?? "",
    repo: params.get("repo") ?? "",
    page: Number.isFinite(page) && page > 1 ? page : 1,
    limit: Number.isFinite(limit)
      ? Math.min(MAX_DASHBOARD_PAGE, Math.max(1, limit))
      : DASHBOARD_PAGE,
  };
};

export const draftPath = (draftId: string, prefix = ""): string =>
  `${prefix}/dashboard/drafts/${encodeURIComponent(draftId)}`;

/** The viewer of a file, a media file or a site. */
export const viewerPath = (ref: string, prefix = ""): string =>
  `${prefix}/f/${encodeURIComponent(ref)}`;

/** Where a card goes: the viewer for a file, the draft page for a page draft. */
export const cardHref = (draft: Draft, prefix = ""): string =>
  draft.kind === "doc" ? draftPath(draft.draftId, prefix) : viewerPath(draft.ref, prefix);

/**
 * Where "open" goes: a page draft's share URL when it has one, else its detail page. A file, media
 * file or site has no `/share` route, so it opens in the viewer (`/f/<ref>`) under `prefix`.
 */
export const openUrlOf = (draft: Draft, prefix = ""): string =>
  draft.kind !== "doc"
    ? viewerPath(draft.ref, prefix)
    : draft.shareUrl === ""
      ? draftPath(draft.draftId, prefix)
      : draft.shareUrl;

/** The open-the-draft link: its share URL when it has one, else its detail page. */
export const openHref = (draft: Draft): string => openUrlOf(draft);

/** `2:52` or `1:02:07`: a length for the card pill. "" when the length is not known. */
export const durationLabel = (seconds: number): string => {
  if (seconds <= 0) return "";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = String(Math.floor(seconds % 60)).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${rest}` : `${minutes}:${rest}`;
};

/** `1080p`, from the shorter side so a portrait video reads the same. "" when not known. */
export const resolutionLabel = (width: number, height: number): string =>
  width > 0 && height > 0 ? `${Math.min(width, height)}p` : "";

/** The card pill of a media file: `1080p 2:52`, either part, or "". */
export const mediaPill = (draft: {
  readonly width: number;
  readonly height: number;
  readonly durationSeconds: number;
}): string =>
  [resolutionLabel(draft.width, draft.height), durationLabel(draft.durationSeconds)]
    .filter((part) => part !== "")
    .join(" ");

/** True while the pipeline of a draft has not finished. */
export const isProcessing = (status: string): boolean =>
  status === "queued" || status === "running";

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
