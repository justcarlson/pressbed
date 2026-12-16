/** Pure helpers over the app's data: row order, optimistic patches and palette items. */
import type { IconName } from "../design-system/icons.ts";
import {
  BLANK_DRAFT,
  type Chrome,
  type DashboardData,
  type Draft,
  type DraftGroup,
  draftScore,
  groupDrafts,
  pageSizeOf,
  type Theme,
  THEME_LABELS,
} from "./model.ts";

/** The rows in the order the page draws them. The keyboard cursor walks this list. */
export const rowOrder = (data: DashboardData, now: number): ReadonlyArray<Draft> =>
  groupDrafts(data.drafts, data.group, now).flatMap((group: DraftGroup) => group.drafts);

export const hasActiveFilter = (data: DashboardData): boolean =>
  data.q !== "" || data.tag !== "" || data.repo !== "";

export const findDraft = (data: DashboardData, id: string): Draft | undefined =>
  data.drafts.find((draft) => draft.draftId === id) ??
  data.favorites.find((draft) => draft.draftId === id);

const mapDrafts = (
  data: DashboardData,
  change: (draft: Draft) => Draft,
  ids?: ReadonlyArray<string>,
): DashboardData => {
  const apply = (draft: Draft): Draft =>
    ids === undefined || ids.includes(draft.draftId) ? change(draft) : draft;
  return {
    ...data,
    drafts: data.drafts.map(apply),
    favorites: data.favorites.map(apply),
  };
};

/** `data` with a more or less in its paging: one row left the list or came back. */
const resized = (
  data: DashboardData,
  drafts: ReadonlyArray<Draft>,
  total: number,
): DashboardData => {
  const next = Math.max(0, total);
  return { ...data, drafts, total: next, hasMore: data.offset + drafts.length < next };
};

/** Flip a star on the page now, before the server answers. */
export const toggleStarLocal = (data: DashboardData, id: string): DashboardData => {
  const draft = findDraft(data, id);
  if (draft === undefined) return data;
  const next = !draft.favorite;
  const patched = mapDrafts(data, (item) => ({ ...item, favorite: next }), [id]);
  const favorites = next
    ? patched.favorites.some((item) => item.draftId === id)
      ? patched.favorites
      : [{ ...draft, favorite: true }, ...patched.favorites]
    : patched.favorites.filter((item) => item.draftId !== id);
  const counts = {
    ...data.counts,
    favorites: Math.max(0, data.counts.favorites + (next ? 1 : -1)),
  };
  // Un-starring in Favorites takes the row off the list, and one row off the total.
  const leaves = data.view === "favorites" && !next && patched.drafts.some((i) => i.draftId === id);
  if (!leaves) return { ...patched, favorites, counts };
  const drafts = patched.drafts.filter((item) => item.draftId !== id);
  return { ...resized(patched, drafts, data.total - 1), favorites, counts };
};

/**
 * A cached page after a star flipped: it keeps the draft's new state and the new count. `undefined`
 * when the page cannot be patched (starring a draft that its Favorites list lacks): drop it.
 */
export const starCached = (data: DashboardData, draft: Draft): DashboardData | undefined => {
  const held = findDraft(data, draft.draftId);
  // A copy that already shows the new state (it was fetched after the change) stays as it is.
  if (held !== undefined)
    return held.favorite === draft.favorite ? toggleStarLocal(data, draft.draftId) : data;
  if (data.view === "favorites" && !draft.favorite) return undefined;
  const delta = draft.favorite ? -1 : 1;
  return {
    ...data,
    counts: { ...data.counts, favorites: Math.max(0, data.counts.favorites + delta) },
  };
};

/** A change of state that takes a draft off the page it is on. */
export type Move = "archive" | "unarchive" | "trash" | "restore" | "purge";

/** The tab counts that a draft is in, by its state. A purged draft is in none. */
type Place = { readonly trashed: boolean; readonly archived: boolean } | null;
type CountKey = Exclude<keyof DashboardData["counts"], "shared">;

const KIND_TAB: Readonly<Record<string, CountKey>> = {
  doc: "docs",
  file: "files",
  media: "media",
  site: "sites",
};

const membership = (draft: Draft, place: Place): Readonly<Partial<Record<CountKey, number>>> => {
  if (place === null) return {};
  const live = !place.trashed && !place.archived;
  const kind = KIND_TAB[draft.kind];
  return {
    active: live ? 1 : 0,
    ...(kind === undefined ? {} : { [kind]: live ? 1 : 0 }),
    favorites: live && draft.favorite ? 1 : 0,
    living: live && draft.versionCount > 1 ? 1 : 0,
    deleted: place.trashed ? 1 : 0,
    archived: !place.trashed && place.archived ? 1 : 0,
  };
};

/** Where `move` takes `draft`. */
const placeAfter = (draft: Draft, move: Move): Place => {
  const trashed = draft.trashedAt !== "";
  const places: Readonly<Record<Move, Place>> = {
    archive: { trashed, archived: true },
    unarchive: { trashed, archived: false },
    trash: { trashed: true, archived: draft.archived },
    restore: { trashed: false, archived: draft.archived },
    purge: null,
  };
  return places[move];
};

/** The change `move` makes to each tab count, summed over `drafts`; `sign` -1 reverses it. */
const countDelta = (
  drafts: ReadonlyArray<Draft>,
  move: Move,
  sign: 1 | -1,
): Partial<Record<CountKey, number>> => {
  const total: Partial<Record<CountKey, number>> = {};
  for (const draft of drafts) {
    const before = membership(draft, { trashed: draft.trashedAt !== "", archived: draft.archived });
    const after = membership(draft, placeAfter(draft, move));
    for (const key of Object.keys({ ...before, ...after }) as Array<CountKey>) {
      total[key] = (total[key] ?? 0) + sign * ((after[key] ?? 0) - (before[key] ?? 0));
    }
  }
  return total;
};

const withCounts = (
  counts: DashboardData["counts"],
  delta: Partial<Record<CountKey, number>>,
): DashboardData["counts"] => {
  const next: { [key: string]: number } = { ...counts };
  for (const [key, change] of Object.entries(delta)) {
    next[key] = Math.max(0, (next[key] ?? 0) + change);
  }
  return next as DashboardData["counts"];
};

/**
 * Take drafts off the list now: the rows, the total, whether more follow and the tab counts that
 * `move` changes (the open tab, the other states it joins, and the kind bucket).
 */
export const removeLocal = (
  data: DashboardData,
  ids: ReadonlyArray<string>,
  move: Move,
): DashboardData => {
  const wanted = new Set(ids);
  const moved = [...data.drafts, ...data.favorites]
    .filter((draft) => wanted.has(draft.draftId))
    .filter((draft, at, all) => all.findIndex((item) => item.draftId === draft.draftId) === at);
  const drafts = data.drafts.filter((draft) => !wanted.has(draft.draftId));
  const present = data.drafts.length - drafts.length;
  return {
    ...resized(data, drafts, data.total - present),
    favorites: data.favorites.filter((draft) => !wanted.has(draft.draftId)),
    counts: withCounts(data.counts, countDelta(moved, move, 1)),
  };
};

/** What an undo needs to put drafts back: the drafts as they were, and the order of their page. */
export interface Removed {
  readonly drafts: ReadonlyArray<Draft>;
  readonly order: ReadonlyArray<string>;
}

/** The drafts that `removeLocal` takes off `data`, and the order of the page they leave. */
export const removedOf = (data: DashboardData, ids: ReadonlyArray<string>): Removed => ({
  drafts: data.drafts.filter((draft) => ids.includes(draft.draftId)),
  order: data.drafts.map((draft) => draft.draftId),
});

/** Put `removed` back after `move` took it off: the reverse of `removeLocal` for this page. */
export const restoreLocal = (data: DashboardData, removed: Removed, move: Move): DashboardData => {
  const back = new Map(removed.drafts.map((draft) => [draft.draftId, draft]));
  const have = new Map(data.drafts.map((draft) => [draft.draftId, draft]));
  const known = new Set(removed.order);
  const drafts = [
    ...removed.order.flatMap((id) => {
      const draft = have.get(id) ?? back.get(id);
      return draft === undefined ? [] : [draft];
    }),
    ...data.drafts.filter((draft) => !known.has(draft.draftId)),
  ];
  const added = drafts.length - data.drafts.length;
  return {
    ...resized(data, drafts, data.total + added),
    counts: withCounts(data.counts, countDelta(removed.drafts, move, -1)),
  };
};

/** Flip a draft's disabled flag on the page now. */
export const setDisabledLocal = (
  data: DashboardData,
  id: string,
  disabled: boolean,
): DashboardData => mapDrafts(data, (draft) => ({ ...draft, disabled }), [id]);

/** The page a query names, from 1: its rows start at `(page - 1) * limit`. */
export const withPage = (data: DashboardData, page: number): DashboardData => {
  const size = pageSizeOf(data);
  return { ...data, offset: (Math.max(1, page) - 1) * size, limit: size };
};

export const withQuery = (
  data: DashboardData,
  change: Partial<
    Pick<DashboardData, "view" | "q" | "sort" | "direction" | "group" | "tag" | "repo">
  >,
): DashboardData => {
  // A new query starts on its first page.
  const next = withPage({ ...data, ...change }, 1);
  if (change.sort !== undefined || change.q === undefined || change.q === data.q) return next;
  // A new search ranks by relevance unless the person chose a sort; a cleared one cannot rank.
  if (next.q !== "" && data.sort === "updated") return { ...next, sort: "relevance" };
  if (next.q === "" && next.sort === "relevance") return { ...next, sort: "updated" };
  return next;
};

// ---------------------------------------------------------------------------------------------
// Command palette
// ---------------------------------------------------------------------------------------------

export type PaletteGroup = "Drafts" | "Navigation" | "Actions";

export interface PaletteItem {
  /** Unique, and the autocomplete's item value. */
  readonly value: string;
  readonly label: string;
  readonly group: PaletteGroup;
  readonly icon: IconName;
  readonly hint: string;
  readonly kind: "draft" | "link" | "theme" | "signout";
  /** A draft id, a path or a theme name. */
  readonly target: string;
}

const NAVIGATION: ReadonlyArray<PaletteItem> = [
  {
    value: "nav:drafts",
    label: "Drafts",
    group: "Navigation",
    icon: "folder",
    hint: "Go to",
    kind: "link",
    target: "/dashboard",
  },
  {
    value: "nav:connect",
    label: "Connect",
    group: "Navigation",
    icon: "terminal",
    hint: "Go to",
    kind: "link",
    target: "/connect",
  },
  {
    value: "nav:keys",
    label: "API keys",
    group: "Navigation",
    icon: "key",
    hint: "Go to",
    kind: "link",
    target: "/cli/auth",
  },
];

const nextTheme = (theme: Theme): Theme =>
  theme === "system" ? "light" : theme === "light" ? "dark" : "system";

export const themeAction = (theme: Theme): PaletteItem => ({
  value: "action:theme",
  label: "Toggle theme",
  group: "Actions",
  icon: theme === "dark" ? "moon" : theme === "light" ? "sun" : "monitor",
  // The hint names the current theme in every theme, so the row reads the same in light and dark.
  hint: `Theme: ${THEME_LABELS[theme]}`,
  kind: "theme",
  target: nextTheme(theme),
});

const SIGN_OUT: PaletteItem = {
  value: "action:signout",
  label: "Sign out",
  group: "Actions",
  icon: "logOut",
  hint: "Account",
  kind: "signout",
  target: "",
};

const matches = (query: string, item: PaletteItem): boolean =>
  query.trim() === "" || draftScore(query, { ...BLANK_DRAFT, title: item.label }) > 0;

/** A draft's palette hint: its repository, else its first tag, else none. */
const draftHint = (draft: Draft): string =>
  draft.repo !== "" ? draft.repo : (draft.tags[0] ?? "");

/** The palette's rows for `query`: drafts first (best match first), then navigation and actions. */
export const paletteItems = (
  chrome: Chrome,
  data: DashboardData,
  theme: Theme,
  query: string,
): ReadonlyArray<PaletteItem> => {
  const pool = new Map<string, Draft>();
  for (const draft of [...data.favorites, ...data.drafts]) pool.set(draft.draftId, draft);
  const drafts = [...pool.values()]
    .map((draft) => ({ draft, score: draftScore(query, draft) }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score)
    .slice(0, query.trim() === "" ? 5 : 8)
    .map(({ draft }): PaletteItem => ({
      value: `draft:${draft.draftId}`,
      label: draft.title,
      group: "Drafts",
      icon: "fileText",
      hint: draftHint(draft),
      kind: "draft",
      target: draft.draftId,
    }));
  const others = [...NAVIGATION, themeAction(theme), ...(chrome.csrf === "" ? [] : [SIGN_OUT])];
  return [...drafts, ...others.filter((item) => matches(query, item))];
};
