/** The dashboard page: tabs, toolbar, facets, favorites shelf, rows and groups. */
import { urlencode } from "@pressbed/themes/pyurl";
import { Predicate } from "effect";
import { compareText, truthy } from "../store/util.ts";
import { ICON } from "./css.ts";
import { csrfField, descAttr, externalLink, httpUrl, sharingBadges, webPage } from "./page.ts";
import {
  dictOf,
  esc,
  get,
  has,
  intValue,
  type Json,
  listOf,
  type NowInput,
  nowMillis,
  orStr,
  pyInt,
  pyOr,
  pyStr,
  quote,
  rstripSlash,
  timeBucket,
  timeTag,
} from "./pyx.ts";

const CURRENT_TRUE = ' aria-current="true"';

const DEFAULTS: Readonly<Record<string, string>> = {
  view: "active",
  sort: "updated",
  group: "time",
};

// Shown only with a fine pointer on wide screens. Touch screens have no keyboard shortcuts.
const SHORTCUT_HINTS: ReadonlyArray<readonly [string, string]> = [
  ["jk", "move"],
  ["f", "star"],
  ["e", "archive"],
  ["x", "select"],
  ["?", "shortcuts"],
];

export const repoLabel = (draft: Json): string => {
  const org = get(draft, "repoOrg");
  const name = get(draft, "repoName");
  return truthy(org) && truthy(name) ? `${pyStr(org)}/${pyStr(name)}` : orStr(pyOr(name, org), "");
};

const facetCounts = (
  drafts: ReadonlyArray<Json>,
  key: (draft: Json) => ReadonlyArray<string>,
): ReadonlyArray<readonly [string, number]> => {
  const counts = new Map<string, number>();
  for (const draft of drafts) {
    for (const value of key(draft)) counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || compareText(a[0], b[0]));
};

/** Build a dashboard state from plain draft lists, for callers without a query state. */
export const defaultState = (drafts: ReadonlyArray<Json>, shared: ReadonlyArray<Json>): Json => {
  const live = drafts.filter((draft) => !truthy(get(draft, "archived")));
  return {
    view: "active",
    q: "",
    sort: "updated",
    direction: "desc",
    group: "time",
    tag: "",
    repo: "",
    counts: {
      active: live.length,
      favorites: live.filter((draft) => truthy(get(draft, "favorite"))).length,
      living: live.filter((draft) => intValue(pyOr(get(draft, "versionCount"), 0)) > 1).length,
      shared: shared.length,
      archived: drafts.length - live.length,
    },
    tags: facetCounts(live, (draft) => listOf(get(draft, "tags")).map(pyStr)).map(
      ([tag, count]) => ({ tag, count }),
    ),
    repos: facetCounts(live, (draft) => {
      const label = repoLabel(draft);
      return label === "" ? [] : [label];
    }).map(([repo, count]) => ({ repo, count })),
    suggestedTags: {},
    favorites: live.filter((draft) => truthy(get(draft, "favorite"))),
    drafts: live,
  };
};

const defaultDir = (sort: string): string => (sort === "title" ? "asc" : "desc");

/** The query fields of the current dashboard state, with `changes` applied. */
const params = (
  state: Json,
  changes: Readonly<Record<string, string>>,
): ReadonlyArray<readonly [string, string]> => {
  const current = new Map<string, string>([
    ["view", orStr(get(state, "view"), "active")],
    ["q", orStr(get(state, "q"), "")],
    ["tag", orStr(get(state, "tag"), "")],
    ["repo", orStr(get(state, "repo"), "")],
    ["sort", orStr(get(state, "sort"), "updated")],
    ["dir", orStr(get(state, "direction"), "")],
    ["group", orStr(get(state, "group"), "time")],
  ]);
  for (const [key, value] of Object.entries(changes)) current.set(key, value);
  if (current.get("dir") === defaultDir(current.get("sort") ?? "")) current.set("dir", "");
  if (current.get("sort") === "relevance" && !current.get("q")) current.set("sort", "");
  return [...current.entries()].filter(([key, value]) => value !== "" && DEFAULTS[key] !== value);
};

export const dashPath = (state: Json, changes: Readonly<Record<string, string>> = {}): string => {
  const query = urlencode(params(state, changes));
  return `/dashboard${query === "" ? "" : `?${query}`}`;
};

export const starForm = (base: string, draft: Json, csrf: unknown, nextPath: string): string => {
  const isFav = truthy(get(draft, "favorite"));
  const action = isFav ? "unfavorite" : "favorite";
  const label = isFav ? "Remove from favorites" : "Add to favorites";
  const draftId = esc(get(draft, "draftId"));
  return (
    `<form class="star-form" data-draft-id="${draftId}" method="post" ` +
    `action="${base}/dashboard/drafts/${draftId}/${action}">` +
    `${csrfField(csrf)}<input type="hidden" name="next" value="${esc(nextPath)}">` +
    `<button class="star${isFav ? " on" : ""}" type="submit" aria-label="${label}" ` +
    `aria-pressed="${isFav ? "true" : "false"}" title="${label}">${isFav ? "★" : "☆"}</button></form>`
  );
};

/** The server snippet when it holds only text and `<mark>` tags. Otherwise escaped. */
const snippetHtml = (snippet: unknown): string => {
  const text = pyStr(snippet);
  return /[<>]/u.test(text.replace(/<\/?mark>/gu, "")) ? esc(text) : text;
};

export const versionChip = (draft: Json): string => {
  const count = pyOr(get(draft, "versionCount"), 1);
  const number = pyOr(get(draft, "latestVersionNumber"), count);
  const size = intValue(count);
  const noun = size === 1 ? "version" : "versions";
  return `<span class="ver${size > 1 ? " multi" : ""}" title="${pyStr(count)} ${noun}">v${esc(number)}</span>`;
};

const searchText = (draft: Json, includeTags: boolean): string =>
  [
    get(draft, "title"),
    get(draft, "description"),
    get(draft, "slug"),
    repoLabel(draft),
    includeTags ? listOf(get(draft, "tags")).map(pyStr).join(" ") : "",
  ]
    .filter((part) => truthy(part))
    .map(pyStr)
    .join(" ")
    .toLowerCase();

const titleOrUntitled = (draft: Json): string => orStr(get(draft, "title"), "Untitled");

const snippetOrDescription = (draft: Json): string => {
  if (truthy(get(draft, "snippet"))) {
    return `<p class="row-desc">${snippetHtml(get(draft, "snippet"))}</p>`;
  }
  if (truthy(get(draft, "description"))) {
    return `<p class="row-desc">${esc(get(draft, "description"))}</p>`;
  }
  return "";
};

export interface DashboardRowOptions {
  readonly showRepo?: boolean;
  readonly state?: Json | null;
  readonly now?: NowInput;
  readonly nextPath?: string;
  readonly suggestion?: unknown;
}

/** One owned draft as a dense list row with owner actions. */
export const renderDashboardRow = (
  baseUrl: string,
  session: Json,
  draft: Json,
  options: DashboardRowOptions = {},
): string => {
  const { showRepo = true, nextPath = "/dashboard", suggestion } = options;
  const state = dictOf(options.state);
  const nowMs = nowMillis(options.now);
  const base = esc(rstripSlash(baseUrl));
  const draftId = esc(get(draft, "draftId"));
  const detailUrl = `${base}/dashboard/drafts/${draftId}`;
  const csrf = get(session, "csrf");
  const tags = listOf(get(draft, "tags"));
  const archived = truthy(get(draft, "archived"));
  const classes = `draft-row${truthy(get(draft, "favorite")) ? " fav" : ""}${archived ? " archived" : ""}`;
  let row =
    `<article class="${classes}" id="d-${draftId}" data-draft-id="${draftId}" data-title="${esc(get(draft, "title"))}"` +
    ` data-tags="${esc(tags.map(pyStr).join(" "))}" data-favorite="${truthy(get(draft, "favorite")) ? "1" : "0"}"` +
    ` data-archived="${archived ? "1" : "0"}" data-versions="${pyInt(pyOr(get(draft, "versionCount"), 1))}"` +
    ` data-share-url="${esc(httpUrl(get(draft, "shareUrl")))}"${descAttr(draft)}` +
    ` data-detail-url="${detailUrl}" data-s="${esc(searchText(draft, true))}">`;
  row +=
    `<input type="checkbox" class="row-select" name="ids" value="${draftId}" hidden ` +
    `aria-label="Select ${esc(get(draft, "title"))}">`;
  row += starForm(base, draft, csrf, nextPath);
  row += `<div class="row-main"><h3 class="row-title">${externalLink(get(draft, "shareUrl"), titleOrUntitled(draft))}</h3>`;
  row += snippetOrDescription(draft);
  row += '</div><div class="row-meta">';
  for (const tag of tags.slice(0, 3)) {
    row += `<a class="pill" href="${base}${esc(dashPath(state, { tag: pyStr(tag) }))}">${esc(tag)}</a>`;
  }
  if (tags.length > 3) row += `<span class="pill num">+${tags.length - 3}</span>`;
  if (tags.length === 0 && truthy(suggestion) && !archived) {
    row +=
      `<form class="suggest-form" method="post" action="${detailUrl}/tags">${csrfField(csrf)}` +
      `<input type="hidden" name="next" value="${esc(nextPath)}">` +
      `<input type="hidden" name="add_tag" value="${esc(suggestion)}">` +
      `<button class="pill dashed" type="submit" title="Add the suggested tag ${esc(suggestion)}">` +
      `+ ${esc(suggestion)}</button></form>`;
  }
  const repo = repoLabel(draft);
  if (showRepo && repo !== "") {
    row += `<a class="pill" href="${base}${esc(dashPath(state, { repo }))}">${esc(repo)}</a>`;
  }
  if (truthy(get(draft, "slug"))) {
    row += `<span class="pill slug mono">${esc(get(draft, "slug"))}</span>`;
  }
  if (truthy(get(draft, "disabled"))) row += '<span class="badge warn">disabled</span>';
  const visibility = orStr(get(draft, "visibility"), "");
  if (visibility !== "" || truthy(get(draft, "workspace"))) {
    row +=
      `<span class="vis"><span class="dot vis-${esc(visibility)}" aria-hidden="true"></span>` +
      `${sharingBadges(draft)}</span>`;
  }
  row += versionChip(draft) + timeTag(get(draft, "updatedAt"), nowMs);
  const [action, label] = archived
    ? (["unarchive", "Unarchive"] as const)
    : (["archive", "Archive"] as const);
  row +=
    `<form class="archive archive-form" method="post" action="${detailUrl}/${action}">${csrfField(csrf)}` +
    `<input type="hidden" name="next" value="${esc(nextPath)}">` +
    `<button class="ghost sm" type="submit">${label}</button></form>`;
  const sharePage = `${detailUrl}/share?return=${esc(quote(nextPath, "/"))}`;
  row +=
    `<a class="share-link" href="${sharePage}" data-draft-id="${draftId}"` +
    ` aria-label="Share ${esc(titleOrUntitled(draft))}">` +
    `<span class="dot vis-${esc(visibility)}" aria-hidden="true"></span>Share</a>`;
  row += `<a class="details" href="${detailUrl}">Details</a></div></article>`;
  return row;
};

/** One draft that another account shared. It has no owner actions. */
export const renderSharedRow = (draft: Json, options: { readonly now?: NowInput } = {}): string => {
  const nowMs = nowMillis(options.now);
  let row =
    `<article class="draft-row shared" data-draft-id="${esc(get(draft, "draftId"))}"` +
    ` data-title="${esc(get(draft, "title"))}" data-share-url="${esc(httpUrl(get(draft, "shareUrl")))}"` +
    `${descAttr(draft)} data-s="${esc(searchText(draft, false))}">`;
  row += `<div class="row-main"><h3 class="row-title">${externalLink(get(draft, "shareUrl"), titleOrUntitled(draft))}</h3>`;
  row += snippetOrDescription(draft);
  const visibility = orStr(get(draft, "visibility"), "");
  row += '</div><div class="row-meta">';
  if (visibility !== "" || truthy(get(draft, "workspace"))) {
    row +=
      `<span class="vis"><span class="dot vis-${esc(visibility)}" aria-hidden="true"></span>` +
      `${sharingBadges(draft)}</span>`;
  }
  row += `${versionChip(draft)}${timeTag(get(draft, "updatedAt"), nowMs)}</div></article>`;
  return row;
};

/** Split drafts into labeled sections. Empty sections are left out. */
const groupDrafts = (
  drafts: ReadonlyArray<Json>,
  group: string,
  nowMs: number,
): ReadonlyArray<readonly [string, ReadonlyArray<Json>]> => {
  if (group === "none") return [["", drafts]];
  const sections = new Map<string, Array<Json>>();
  const put = (key: string, draft: Json): void => {
    const bucket = sections.get(key);
    if (bucket === undefined) sections.set(key, [draft]);
    else bucket.push(draft);
  };
  const size = (key: string): number => sections.get(key)?.length ?? 0;
  const labeled = (
    keys: ReadonlyArray<string>,
  ): ReadonlyArray<readonly [string, ReadonlyArray<Json>]> =>
    keys.map((key) => [key, sections.get(key) ?? []] as const);
  if (group === "tag") {
    for (const draft of drafts) {
      const first = listOf(get(draft, "tags"))[0];
      put(truthy(first) ? pyStr(first) : "", draft);
    }
    const newest = (key: string): string =>
      (sections.get(key) ?? []).reduce((best, draft) => {
        const stamp = orStr(get(draft, "updatedAt"), "");
        return compareText(stamp, best) > 0 ? stamp : best;
      }, "");
    const order = [...sections.keys()]
      .filter((key) => key !== "")
      .sort((a, b) => compareText(newest(b), newest(a)))
      .sort((a, b) => size(b) - size(a));
    return [
      ...labeled(order),
      ...(sections.has("") ? ([["Untagged", sections.get("") ?? []]] as const) : []),
    ];
  }
  if (group === "repo") {
    for (const draft of drafts) put(repoLabel(draft), draft);
    const order = [...sections.keys()]
      .filter((key) => key !== "")
      .sort((a, b) => size(b) - size(a) || compareText(a, b));
    return [
      ...labeled(order),
      ...(sections.has("") ? ([["No repository", sections.get("") ?? []]] as const) : []),
    ];
  }
  for (const draft of drafts) put(timeBucket(get(draft, "updatedAt"), nowMs), draft);
  return labeled(
    ["Today", "This week", "This month", "Earlier"].filter((label) => sections.has(label)),
  );
};

const tabs = (raw: string, state: Json): string => {
  const counts = dictOf(get(state, "counts"));
  const current = orStr(get(state, "view"), "active");
  const views = [
    ["active", "Active"],
    ["favorites", "Favorites"],
    ["living", "Living"],
    ["shared", "Shared"],
    ["archived", "Archived"],
  ] as const;
  // Compact screens show three tabs. The current view always takes the third slot.
  const primary = new Set([
    "active",
    "favorites",
    current === "shared" || current === "archived" ? current : "living",
  ]);
  let htmlTabs = '<nav class="tabs" aria-label="Views">';
  let more = "";
  const carry: Json = {
    sort: get(state, "sort"),
    direction: get(state, "direction"),
    group: get(state, "group"),
  };
  for (const [view, label] of views) {
    const href = esc(raw + dashPath(carry, { view }));
    const aria = view === current ? ' aria-current="page"' : "";
    const num = pyInt(pyOr(get(counts, view), 0));
    const extra = primary.has(view) ? "" : " data-more";
    htmlTabs +=
      `<a class="tab" data-view="${view}" href="${href}"${aria}${extra}>${label}` +
      `<span class="num">${num}</span></a>`;
    if (extra !== "") {
      more += `<a class="more-view" data-more-view="${view}" href="${href}">${label}<span class="num">${num}</span></a>`;
    }
  }
  htmlTabs +=
    '<details class="views-more"><summary aria-label="More views" title="More views">•••</summary>' +
    `<div class="views-sheet">${more}</div></details>`;
  return `${htmlTabs}</nav>`;
};

/** `state.get("ranked", bool(state.get("q")))` keeps a present `ranked` key, even when false. */
const isRanked = (state: Json): boolean =>
  has(state, "ranked") ? truthy(get(state, "ranked")) : truthy(get(state, "q"));

/** Count the filters that differ from the defaults. The filters badge shows this number. */
const filterCount = (state: Json): number => {
  const ranked = isRanked(state);
  const sort = orStr(get(state, "sort"), "updated");
  const direction = orStr(get(state, "direction"), defaultDir(sort));
  return [
    sort !== "updated" && !(ranked && sort === "relevance"),
    direction !== defaultDir(sort),
    orStr(get(state, "group"), "time") !== "time",
    truthy(get(state, "tag")),
    truthy(get(state, "repo")),
  ].filter(Boolean).length;
};

const facetStrips = (raw: string, state: Json, css: string): string => {
  if (orStr(get(state, "view"), "active") === "shared") return "";
  let strips = "";
  for (const [key, label, items] of [
    ["tag", "Tags", listOf(get(state, "tags"))],
    ["repo", "Repos", listOf(get(state, "repos"))],
  ] as const) {
    if (items.length === 0) continue;
    strips += `<span class="label">${label}</span>`;
    const selected = orStr(get(state, key), "");
    for (const item of items.slice(0, 12)) {
      const value = orStr(get(item, key), "");
      const on = value.toLowerCase() === selected.toLowerCase();
      const href = raw + dashPath(state, { [key]: on ? "" : value });
      strips +=
        `<a class="pill${on ? " on" : ""}" data-facet="${key}" href="${esc(href)}"` +
        `${on ? CURRENT_TRUE : ""}>${esc(value)}` +
        `<span class="num">${pyInt(pyOr(get(item, "count"), 0))}</span></a>`;
    }
  }
  return strips === "" ? "" : `<div class="${css}">${strips}</div>`;
};

const toolbar = (raw: string, state: Json): string => {
  const base = esc(raw);
  const q = orStr(get(state, "q"), "");
  const ranked = isRanked(state);
  const sort = orStr(get(state, "sort"), "updated");
  const direction = orStr(get(state, "direction"), defaultDir(sort));
  const group = orStr(get(state, "group"), "time");
  let form = `<form class="toolbar" method="get" action="${base}/dashboard" role="search">`;
  for (const key of ["view", "tag", "repo"]) {
    if (truthy(get(state, key)) && DEFAULTS[key] !== get(state, key)) {
      form += `<input type="hidden" name="${key}" value="${esc(get(state, key))}">`;
    }
  }
  form +=
    `<div class="search">${ICON["search"] ?? ""}<label class="sr-only" for="dash-q">Search drafts</label>` +
    `<input id="dash-q" type="search" name="q" value="${esc(q)}" autocomplete="off" maxlength="500"` +
    ' placeholder="Search drafts or try is:living, tag:dawn…"><kbd aria-hidden="true">⌘K</kbd></div>';
  // Compact screens fold the controls into a sheet. Desktop shows the sheet inline (display:contents).
  const active = filterCount(state);
  const badge = active > 0 ? `<span class="filters-count">${active}</span>` : "";
  const name = active > 0 ? `Filters, ${active} active` : "Filters";
  form +=
    `<details class="filters-menu"><summary aria-label="${name}" title="Filters"` +
    ` aria-controls="dash-filters">${ICON["filters"] ?? ""}${badge}</summary></details>` +
    '<div class="filters-sheet" id="dash-filters">';
  const sorts: Array<readonly [string, string]> = [
    ["updated", "Updated"],
    ["living", "Living"],
    ["favorited", "Favorited"],
    ["created", "Created"],
    ["title", "Title"],
  ];
  if (ranked) sorts.unshift(["relevance", "Relevance"]);
  form += '<label class="field" for="dash-sort">Sort<select id="dash-sort" name="sort">';
  for (const [value, label] of sorts) {
    // Without a ranked query, Updated sends an empty sort, so a new search ranks by relevance.
    const sent = value === "updated" && !ranked ? "" : value;
    form += `<option value="${sent}"${value === sort ? " selected" : ""}>${label}</option>`;
  }
  form += "</select></label>";
  if (direction !== defaultDir(sort)) {
    form += `<input type="hidden" name="dir" value="${esc(direction)}">`;
  }
  const flipped = direction === "desc" ? "asc" : "desc";
  const [arrow, word] =
    direction === "desc" ? (["↓", "descending"] as const) : (["↑", "ascending"] as const);
  // A link, not a submit button: Enter in the search box must not reverse the order.
  form +=
    `<a class="button secondary dir" href="${esc(raw + dashPath(state, { dir: flipped }))}" ` +
    `title="Sorted ${word}. Select to reverse." aria-label="Sorted ${word}. Reverse order">${arrow}</a>`;
  form += '<label class="field" for="dash-group">Group<select id="dash-group" name="group">';
  form += (
    [
      ["time", "Time"],
      ["tag", "Tag"],
      ["repo", "Repo"],
      ["none", "Flat"],
    ] as const
  )
    .map(
      ([value, label]) =>
        `<option value="${value}"${value === group ? " selected" : ""}>${label}</option>`,
    )
    .join("");
  form += '</select></label><button class="apply" type="submit">Apply</button>';
  if (truthy(q) || truthy(get(state, "tag")) || truthy(get(state, "repo"))) {
    form += `<a class="clear" href="${esc(raw + dashPath(state, { q: "", tag: "", repo: "" }))}">Clear</a>`;
  }
  return `${form}${facetStrips(raw, state, "sheet-facets")}</div></form>`;
};

const favoritesShelf = (raw: string, session: Json, state: Json, nextPath: string): string => {
  const base = esc(raw);
  const favorites = listOf(get(state, "favorites"));
  if (
    orStr(get(state, "view"), "active") !== "active" ||
    favorites.length === 0 ||
    truthy(get(state, "q")) ||
    truthy(get(state, "tag")) ||
    truthy(get(state, "repo"))
  ) {
    return "";
  }
  const count = pyOr(get(dictOf(get(state, "counts")), "favorites"), favorites.length);
  let shelf =
    '<section class="shelf" aria-label="Favorites"><div class="section-head"><h2>Favorites</h2>' +
    `<a href="${esc(raw + dashPath(state, { view: "favorites" }))}">View all <span class="num">${pyInt(count)}</span></a>` +
    '</div><div class="shelf-grid">';
  for (const entry of favorites.slice(0, 8)) {
    const draft = dictOf(entry);
    const label = pyOr(listOf(get(draft, "tags"))[0], repoLabel(draft));
    const draftId = esc(get(draft, "draftId"));
    const detailUrl = `${base}/dashboard/drafts/${draftId}`;
    shelf +=
      `<article class="pin" data-draft-id="${draftId}" data-favorite="1"` +
      ` data-title="${esc(get(draft, "title"))}" data-share-url="${esc(httpUrl(get(draft, "shareUrl")))}"` +
      ` data-detail-url="${detailUrl}">` +
      `${starForm(base, draft, get(session, "csrf"), nextPath)}<div class="pin-body">` +
      `<div class="pin-title">${externalLink(get(draft, "shareUrl"), titleOrUntitled(draft))}</div>` +
      `<div class="pin-meta">${versionChip(draft)}${truthy(label) ? `<span>${esc(label)}</span>` : ""}</div></div>` +
      `<a class="details" href="${detailUrl}">Details</a></article>`;
  }
  return `${shelf}</div></section>`;
};

const section = (
  label: string,
  rows: string,
  count: number,
  link?: readonly [string, string],
): string => {
  if (label === "") {
    return `<section class="group"><h2 class="sr-only">Drafts</h2><div class="list">${rows}</div></section>`;
  }
  const extra = link === undefined ? "" : `<a href="${esc(link[0])}">${esc(link[1])}</a>`;
  return (
    `<section class="group"><div class="section-head"><h2>${esc(label)}<span class="num">${count}</span></h2>` +
    `${extra}</div><div class="list">${rows}</div></section>`
  );
};

export interface DashboardOptions {
  readonly shared?: ReadonlyArray<Json> | null;
  readonly state?: Json | null;
  readonly theme?: string;
  readonly scriptNonce?: string | null;
  readonly canPublish?: boolean;
  readonly readable?: ReadonlyArray<string> | null;
  readonly now?: NowInput;
}

/**
 * Render the dashboard from the query state. Without a state, show the active drafts. A read-only
 * user sees a banner that names their workspaces and links to self-hosting.
 */
export const renderDashboard = (
  baseUrl: string,
  session: Json,
  drafts: ReadonlyArray<Json>,
  options: DashboardOptions = {},
): string => {
  const shared = (options.shared ?? []).map(dictOf);
  const canPublish = options.canPublish ?? true;
  const state = Predicate.isNullish(options.state) ? defaultState(drafts, shared) : options.state;
  const stateTheme = get(state, "theme");
  const requested = options.theme ?? "system";
  const theme =
    requested !== "system" || !truthy(stateTheme)
      ? requested
      : Predicate.isString(stateTheme)
        ? stateTheme
        : "system";
  const raw = rstripSlash(baseUrl);
  const base = esc(raw);
  const view = orStr(get(state, "view"), "active");
  const group = orStr(get(state, "group"), "time");
  const nextPath = dashPath(state);
  const nowMs = nowMillis(options.now);
  const stateDrafts = get(state, "drafts");
  const rowsSource = (Predicate.isNullish(stateDrafts) ? drafts : listOf(stateDrafts)).map(dictOf);
  const suggestions = dictOf(get(state, "suggestedTags"));
  const counts = dictOf(get(state, "counts"));
  const total = ["active", "archived"].reduce(
    (sum, key) => sum + pyInt(pyOr(get(counts, key), 0)),
    0,
  );
  const filtered =
    truthy(get(state, "q")) || truthy(get(state, "tag")) || truthy(get(state, "repo"));

  const connect = canPublish
    ? `<a class="button secondary sm" href="${base}/connect">Connect</a>`
    : "";
  const heading =
    !canPublish && view === "shared"
      ? `Shared with me <span class="count">${pyInt(pyOr(get(counts, "shared"), 0))}</span>`
      : `My drafts <span class="count">${total}</span>`;
  let body = `<div class="page-head"><h1>${heading}</h1>${connect}</div>`;
  if (!canPublish) {
    const spaces = (options.readable ?? [])
      .map((name) => `<strong>${esc(name)}</strong>`)
      .join(", ");
    const access = spaces === "" ? "No publish access" : `Read-only access in ${spaces}`;
    body +=
      `<p class="banner" role="note"><span>${access}</span><span aria-hidden="true">·</span>` +
      `<a href="${base}/connect#self-host">Deploy your own Pressbed</a></p>`;
  }
  body += tabs(raw, state) + toolbar(raw, state) + facetStrips(raw, state, "facets");
  body += favoritesShelf(raw, session, state, nextPath);

  if (rowsSource.length === 0) {
    if (filtered) {
      body +=
        '<div class="empty"><p>No drafts match this search.</p>' +
        `<p><a href="${esc(raw + dashPath(state, { q: "", tag: "", repo: "" }))}">Clear filters</a></p></div>`;
    } else if (view === "shared") {
      body += '<div class="empty"><p>No one has shared a draft with you yet.</p></div>';
    } else if (view === "active" && total === 0 && canPublish) {
      body +=
        '<div class="empty connect-empty"><h2>Connect to publish</h2>' +
        '<p class="after">Connect your terminal or agent, then publish your first draft.</p>' +
        `<p class="actions"><a class="button" href="${base}/connect">Connect</a>` +
        `<a class="button secondary" href="${base}/connect#self-host">Deploy your own</a></p></div>`;
    } else if (view === "active" && total === 0) {
      body +=
        '<div class="empty"><p>You have no drafts of your own.</p>' +
        `<p><a href="${esc(raw + dashPath(state, { view: "shared" }))}">Drafts shared with you</a></p></div>`;
    } else {
      body += `<div class="empty"><p>No ${esc(view)} drafts.</p></div>`;
    }
  } else if (view === "shared") {
    for (const [label, members] of groupDrafts(
      rowsSource,
      group === "tag" ? "none" : group,
      nowMs,
    )) {
      body += section(
        label,
        members.map((draft) => renderSharedRow(draft, { now: nowMs })).join(""),
        members.length,
      );
    }
  } else {
    for (const [label, members] of groupDrafts(rowsSource, group, nowMs)) {
      const rows = members
        .map((draft) => {
          const draftId = get(draft, "draftId");
          return renderDashboardRow(baseUrl, session, draft, {
            state,
            now: nowMs,
            nextPath,
            showRepo: group !== "repo",
            suggestion: Predicate.isString(draftId) ? get(suggestions, draftId) : undefined,
          });
        })
        .join("");
      body += section(label, rows, members.length);
    }
  }

  if (view === "active" && shared.length > 0 && !filtered) {
    body += section(
      "Shared with me",
      shared
        .slice(0, 5)
        .map((draft) => renderSharedRow(draft, { now: nowMs }))
        .join(""),
      shared.length,
      [raw + dashPath(state, { view: "shared" }), "View all"],
    );
  }
  body +=
    '<p class="shortcut-hints" aria-hidden="true">' +
    SHORTCUT_HINTS.map(
      ([keys, action]) =>
        `<span>${Array.from(keys)
          .map((key) => `<kbd>${key}</kbd>`)
          .join("")} ${action}</span>`,
    ).join("") +
    "</p>";

  const mainAttrs =
    ` id="dashboard-root" data-base="${base}" data-csrf="${esc(get(session, "csrf"))}"` +
    ` data-view="${esc(view)}" data-sort="${esc(orStr(get(state, "sort"), "updated"))}"` +
    ` data-group="${esc(group)}" data-dir="${esc(orStr(get(state, "direction"), ""))}"`;
  return webPage("My drafts", body, baseUrl, session, {
    theme,
    nav: "drafts",
    nextPath,
    mainAttrs,
    scriptNonce: options.scriptNonce ?? null,
  });
};
