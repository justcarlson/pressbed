/** Fixtures and a recording `Browser` for the management app tests. */
import { Effect, Layer } from "effect";
import { Browser, type BrowserApi } from "../../src/ui/browser.ts";
import type { AppProps, Chrome, Draft } from "../../src/ui/model.ts";
import { dashboardProps } from "../../src/ui/session.ts";

export const NOW = Date.parse("2026-12-05T12:00:00Z");

export const chrome = (patch: Partial<Chrome> = {}): Chrome => ({
  baseUrl: "",
  csrf: "csrf-token",
  account: "zach",
  role: "",
  workspaces: ["main"],
  theme: "system",
  canPublish: true,
  now: NOW,
  nav: "drafts",
  ...patch,
});

export const draft = (id: string, patch: Partial<Draft> = {}): Draft => ({
  draftId: id,
  title: `Draft ${id}`,
  description: `About ${id}`,
  tags: [],
  favorite: false,
  archived: false,
  versionCount: 1,
  updatedAt: "2026-12-05T08:00:00Z",
  visibility: "private",
  workspace: "main",
  repo: "",
  disabled: false,
  shareUrl: "",
  snippet: "",
  ...patch,
});

const COUNTS = { active: 0, favorites: 0, living: 0, shared: 0, archived: 0 };

/** The dashboard state as a route hands it over. */
export const dashboard = (
  drafts: ReadonlyArray<Draft>,
  options: { readonly favorites?: ReadonlyArray<Draft>; readonly chrome?: Partial<Chrome> } = {},
): AppProps => {
  const favorites = options.favorites ?? drafts.filter((entry) => entry.favorite);
  return dashboardProps(chrome(options.chrome), {
    view: "active",
    counts: { ...COUNTS, active: drafts.length, favorites: favorites.length },
    tags: [{ tag: "plans", count: 2 }],
    repos: [{ repo: "acme/web", count: 1 }],
    favorites,
    drafts,
  });
};

export interface Calls {
  readonly posts: Array<{ readonly path: string; readonly csrf: string; readonly body: unknown }>;
  readonly navigations: Array<string>;
  readonly urls: Array<string>;
  readonly themes: Array<string>;
  readonly fetched: Array<string>;
  readonly focused: Array<string>;
}

export const makeCalls = (): Calls => ({
  posts: [],
  navigations: [],
  urls: [],
  themes: [],
  fetched: [],
  focused: [],
});

/** A `Browser` that records what the app asks of the page. `json` answers `getJson`. */
export const recordingBrowser = (calls: Calls, json?: (path: string) => unknown) =>
  Layer.succeed(
    Browser,
    Browser.of({
      getJson: (path) =>
        Effect.sync(() => {
          calls.fetched.push(path);
          return json?.(path);
        }),
      post: (path, csrf, body) =>
        Effect.sync(() => {
          calls.posts.push({ path, csrf, body });
          return true;
        }),
      navigate: (href) => Effect.sync(() => void calls.navigations.push(href)),
      replaceUrl: (path) => Effect.sync(() => void calls.urls.push(path)),
      focus: (selector) => Effect.sync(() => void calls.focused.push(selector)),
      reveal: () => Effect.void,
      submit: () => Effect.void,
      applyTheme: (theme) => Effect.sync(() => void calls.themes.push(theme)),
      shownTheme: Effect.succeed("dark"),
      focusHandlesEnter: Effect.succeed(false),
      copy: () => Effect.succeed(true),
    } satisfies BrowserApi),
  );
