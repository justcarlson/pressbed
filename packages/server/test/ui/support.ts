/** Fixtures and a recording `Browser` for the management app tests. */
import { Effect, Layer } from "effect";
import {
  Browser,
  type BrowserApi,
  type DetailedJson,
  type UploadOutcome,
} from "../../src/ui/browser.ts";
import {
  type AppProps,
  BLANK_DRAFT,
  type Chrome,
  type Draft,
  type ShareOutcome,
} from "../../src/ui/model.ts";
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
  siteTitle: "Pressbed",
  palette: "",
  layout: "grid",
  ...patch,
});

export const draft = (id: string, patch: Partial<Draft> = {}): Draft => ({
  ...BLANK_DRAFT,
  draftId: id,
  ref: id,
  kind: "doc",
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

const COUNTS = {
  active: 0,
  docs: 0,
  files: 0,
  media: 0,
  sites: 0,
  favorites: 0,
  living: 0,
  shared: 0,
  deleted: 0,
  archived: 0,
};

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
  readonly blurred: Array<string>;
  readonly copied: Array<string>;
  readonly shared: Array<{ readonly title: string; readonly url: string }>;
  readonly unload: Array<boolean>;
  readonly revealed: Array<string>;
  readonly selected: Array<string>;
  /** Every `api(method, path)` call, as `METHOD path`. */
  readonly apis: Array<string>;
  /** The names of the files `uploadFile` was asked to send. */
  readonly uploads: Array<string>;
  /** Every URL `probe` was asked to reach. */
  readonly probes: Array<string>;
}

export const makeCalls = (): Calls => ({
  posts: [],
  navigations: [],
  urls: [],
  themes: [],
  fetched: [],
  focused: [],
  blurred: [],
  copied: [],
  shared: [],
  unload: [],
  revealed: [],
  selected: [],
  apis: [],
  uploads: [],
  probes: [],
});

export interface RecordingBrowserOptions {
  readonly canShare?: boolean;
  readonly shareOutcome?: ShareOutcome;
  readonly copyOk?: boolean;
  /** Answers `getJsonDetailed` and `postJsonDetailed`. Unset: a failed request. */
  readonly detailed?: (
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body: unknown,
  ) => DetailedJson;
  /** Answers `uploadFile`. Unset: the upload works and the ref is the file name. */
  readonly upload?: (file: File) => UploadOutcome;
  readonly getJsonEffect?: (path: string) => Effect.Effect<unknown>;
  /** Answers `api` after a delay, so a request can still be in flight. Wins over `detailed`. */
  readonly apiEffect?: (
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    body: unknown,
  ) => Effect.Effect<DetailedJson>;
  /** Answers `probe`: is the site up? Unset: it is. */
  readonly probe?: (url: string) => Effect.Effect<boolean>;
}

const NO_ANSWER: DetailedJson = {
  ok: false,
  status: 500,
  data: { ok: false, error: "No answer." },
};

/** A `Browser` that records what the app asks of the page. `json` answers `getJson`. */
export const recordingBrowser = (
  calls: Calls,
  json?: (path: string) => unknown,
  answer?: (path: string, body: unknown) => unknown,
  options: RecordingBrowserOptions = {},
) =>
  Layer.succeed(
    Browser,
    Browser.of({
      getJson: (path) =>
        options.getJsonEffect !== undefined
          ? Effect.suspend(() => {
              calls.fetched.push(path);
              return options.getJsonEffect!(path);
            })
          : Effect.sync(() => {
              calls.fetched.push(path);
              return json?.(path);
            }),
      post: (path, csrf, body) =>
        Effect.sync(() => {
          calls.posts.push({ path, csrf, body });
          return true;
        }),
      postJson: (path, csrf, body) =>
        Effect.sync(() => {
          calls.posts.push({ path, csrf, body });
          return answer?.(path, body);
        }),
      getJsonDetailed: (path) =>
        Effect.sync(() => {
          calls.fetched.push(path);
          return options.detailed?.("GET", path, undefined) ?? NO_ANSWER;
        }),
      postJsonDetailed: (path, csrf, body) =>
        Effect.sync(() => {
          calls.posts.push({ path, csrf, body });
          return options.detailed?.("POST", path, body) ?? NO_ANSWER;
        }),
      api: (method, path, _csrf, body) =>
        Effect.suspend(() => {
          calls.apis.push(`${method} ${path}`);
          return (
            options.apiEffect?.(method, path, body) ??
            Effect.succeed(options.detailed?.(method, path, body) ?? NO_ANSWER)
          );
        }),
      uploadFile: (file) =>
        Effect.sync(() => {
          calls.uploads.push(file.name);
          return options.upload?.(file) ?? { ok: true, message: file.name };
        }),
      setBeforeUnload: (active) => Effect.sync(() => void calls.unload.push(active)),
      selectText: (selector) => Effect.sync(() => void calls.selected.push(selector)),
      navigate: (href) => Effect.sync(() => void calls.navigations.push(href)),
      probe: (url) =>
        Effect.suspend(() => {
          calls.probes.push(url);
          return options.probe?.(url) ?? Effect.succeed(true);
        }),
      replaceUrl: (path) => Effect.sync(() => void calls.urls.push(path)),
      focus: (selector) => Effect.sync(() => void calls.focused.push(selector)),
      blur: (selector) => Effect.sync(() => void calls.blurred.push(selector)),
      reveal: (selector) => Effect.sync(() => void calls.revealed.push(selector)),
      submit: () => Effect.void,
      applyTheme: (theme) => Effect.sync(() => void calls.themes.push(theme)),
      shownTheme: Effect.succeed("dark"),
      focusHandlesEnter: Effect.succeed(false),
      copy: (text) =>
        Effect.sync(() => {
          calls.copied.push(text);
          return options.copyOk ?? true;
        }),
      canShare: Effect.succeed(options.canShare ?? false),
      share: (input) =>
        Effect.sync(() => {
          calls.shared.push(input);
          return options.shareOutcome ?? "ok";
        }),
    } satisfies BrowserApi),
  );

/** The sharing JSON a route hands the page, as `sharingPayload` writes it. */
export const sharingRaw = (patch: Readonly<Record<string, unknown>> = {}) => ({
  draftId: "alpha",
  workspace: "main",
  visibility: "private",
  maxVisibility: "link",
  allowedVisibilities: ["private", "workspace", "authenticated", "link"],
  grants: [{ type: "email", value: "ana@example.com", role: "editor", displayName: "Ana" }],
  directory: {
    people: [{ type: "email", value: "bo@example.com", displayName: "Bo" }],
    groups: [{ value: "design", displayName: "Design", memberCount: 3 }],
  },
  movableWorkspaces: [],
  canMoveWorkspace: false,
  shareUrl: "https://pb.example/d/alpha/share",
  publicUrl: "https://pb.example/d/alpha",
  ...patch,
});

/** The store's draft detail JSON with two versions. The newer one has audit fields. */
export const detailRaw = (patch: Readonly<Record<string, unknown>> = {}) => ({
  draft: {
    draftId: "alpha",
    title: "Launch plan",
    description: "Q1 launch",
    tags: ["plans"],
    favorite: false,
    archived: false,
    disabled: false,
    shareUrl: "https://pb.example/d/alpha/share",
    versionBaseUrl: "https://pb.example/d/alpha",
    updatedAt: "2026-12-05T10:00:00Z",
    ...patch,
  },
  versions: [
    {
      versionNumber: 2,
      createdAt: "2026-12-05T10:00:00Z",
      fileSize: 64_000,
      pageCount: 1,
      sourceIp: "10.9.8.7",
      apiKeyId: "key-secret-id",
    },
    { versionNumber: 1, createdAt: "2026-12-01T10:00:00Z", fileSize: 512, pageCount: 1 },
  ],
});
