/** Pure helpers over the app's data: row order, optimistic patches and palette items. */
import type { IconName } from "../design-system/icons.ts";
import {
  type Chrome,
  type DashboardData,
  type Draft,
  type DraftGroup,
  draftScore,
  groupDrafts,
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
  const view = data.view;
  const drafts =
    view === "favorites" && !next
      ? patched.drafts.filter((item) => item.draftId !== id)
      : patched.drafts;
  return {
    ...patched,
    drafts,
    favorites,
    counts: { ...data.counts, favorites: Math.max(0, data.counts.favorites + (next ? 1 : -1)) },
  };
};

/** Take drafts off the list now (archive from a live view, unarchive from Archived). */
export const removeLocal = (data: DashboardData, ids: ReadonlyArray<string>): DashboardData => {
  const present = data.drafts.filter((draft) => ids.includes(draft.draftId)).length;
  return {
    ...data,
    drafts: data.drafts.filter((draft) => !ids.includes(draft.draftId)),
    favorites: data.favorites.filter((draft) => !ids.includes(draft.draftId)),
    counts: {
      ...data.counts,
      [data.view]: Math.max(0, data.counts[data.view] - present),
    },
  };
};

export const withQuery = (
  data: DashboardData,
  change: Partial<
    Pick<DashboardData, "view" | "q" | "sort" | "direction" | "group" | "tag" | "repo">
  >,
): DashboardData => {
  const next = { ...data, ...change };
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
  query.trim() === "" ||
  draftScore(query, {
    draftId: "",
    title: item.label,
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
  }) > 0;

/** A draft's palette hint: its repository, else its first tag, else its version. */
const draftHint = (draft: Draft): string =>
  draft.repo !== "" ? draft.repo : (draft.tags[0] ?? `v${Math.max(draft.versionCount, 1)}`);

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
