/**
 * Routes hand the page store JSON and a session. These helpers turn them into the typed props that
 * `ManagementApp` takes, so the route code stays free of schema details.
 */
import {
  type ActivateData,
  type AppProps,
  type Chrome,
  type ConnectCommands,
  type DashboardData,
  type ViewerData,
  type KeyRow,
  type Layout,
  type Nav,
  normalizeDashboard,
  normalizeDetail,
  normalizeSharing,
  exactTime,
  type Theme,
} from "./model.ts";

type Doc = Readonly<Record<string, unknown>>;

const str = (value: unknown): string => (typeof value === "string" ? value : "");

export const themeOf = (value: unknown): Theme =>
  value === "light" || value === "dark" ? value : "system";

export interface ChromeInput {
  readonly baseUrl: string;
  readonly session: Doc;
  readonly theme: unknown;
  readonly nav: Nav;
  readonly canPublish: boolean;
  /** The workspace names the account can read. */
  readonly workspaces: ReadonlyArray<string>;
  readonly now: number;
  /** `PRESSBED_SITE_TITLE`. Empty means "Pressbed". */
  readonly siteTitle?: string | undefined;
  /** `PRESSBED_ACCENT_PALETTE`. Empty means no palette. */
  readonly palette?: string | undefined;
}

const layoutOf = (value: unknown): Layout => (value === "list" ? "list" : "grid");

/**
 * The saved per-account preferences ride on the session as `prefs`. A saved theme beats the theme
 * cookie, so the choice follows the account to a new browser.
 */
export const chromeOf = (input: ChromeInput): Chrome => {
  const prefs = (
    typeof input.session["prefs"] === "object" && input.session["prefs"] !== null
      ? input.session["prefs"]
      : {}
  ) as Doc;
  return {
    baseUrl: input.baseUrl,
    csrf: str(input.session["csrf"]),
    account: str(input.session["accountName"]),
    role: str(input.session["instanceRole"]) === "admin" ? "admin" : "",
    workspaces: input.workspaces,
    theme: themeOf(prefs["theme"] === undefined ? input.theme : prefs["theme"]),
    canPublish: input.canPublish,
    now: input.now,
    nav: input.nav,
    siteTitle:
      input.siteTitle === undefined || input.siteTitle === "" ? "Pressbed" : input.siteTitle,
    palette: input.palette ?? "",
    layout: layoutOf(prefs["layout"]),
  };
};

export const dashboardProps = (chrome: Chrome, state: Doc): AppProps => ({
  chrome,
  page: { _tag: "Dashboard", data: normalizeDashboard(state) satisfies DashboardData },
});

export const viewerProps = (chrome: Chrome, viewer: ViewerData): AppProps => ({
  chrome,
  page: { _tag: "Viewer", viewer },
});

export const keysProps = (chrome: Chrome, keys: ReadonlyArray<Doc>): AppProps => ({
  chrome,
  page: {
    _tag: "Keys",
    keys: keys.map((key): KeyRow => ({
      keyId: str(key["id"]),
      name: str(key["name"]),
      createdAt: str(key["createdAt"]),
      lastUsedAt: str(key["lastUsedAt"]),
    })),
  },
});

export interface ActivateInput {
  readonly code: string;
  readonly info: Doc | undefined;
  readonly sourceIp: string | undefined;
  readonly workspaces: ReadonlyArray<string>;
  readonly isAdmin: boolean;
  readonly confirmError?: boolean;
  readonly result?: "approved" | "denied" | "missing";
}

export const activateProps = (chrome: Chrome, input: ActivateInput): AppProps => {
  const data: ActivateData = {
    code: input.info === undefined ? input.code : str(input.info["userCode"]),
    found: input.info !== undefined,
    client: input.info === undefined ? "" : str(input.info["clientName"]) || "tailplan CLI",
    from: input.sourceIp ?? "",
    expires: input.info === undefined ? "" : exactTime(str(input.info["expiresAt"])),
    publishTo: input.workspaces,
    isAdmin: input.isAdmin,
    confirmError: input.confirmError === true,
    result: input.result ?? "",
  };
  return { chrome, page: { _tag: "Activate", activate: data } };
};

/** The draft page. `detail` is the store's draft detail, `sharing` the sharing JSON. */
export const detailProps = (chrome: Chrome, detail: Doc, sharing: Doc, role: string): AppProps => ({
  chrome,
  page: { _tag: "Detail", detail: normalizeDetail(detail, sharing, role, chrome.baseUrl) },
});

/** The standalone share page. */
export const shareProps = (
  chrome: Chrome,
  input: {
    readonly title: string;
    readonly role: string;
    readonly returnPath: string;
    /** `?tab=`: `internet` opens the Internet tab. */
    readonly tab?: string | undefined;
  },
  sharing: Doc,
): AppProps => ({
  chrome,
  page: {
    _tag: "Share",
    share: {
      title: input.title,
      role: input.role,
      returnPath: input.returnPath,
      tab: input.tab === "internet" ? "internet" : "tailnet",
      sharing: normalizeSharing(sharing),
    },
  },
});

/** The connect page. `commands` holds the browser and self-host commands only: never a code. */
export const connectProps = (
  chrome: Chrome,
  input: {
    readonly publishTo: ReadonlyArray<string>;
    readonly readable: ReadonlyArray<string>;
    readonly commands: Readonly<Record<string, string>>;
  },
): AppProps => {
  const commands: ConnectCommands = {
    npxBrowser: input.commands["npxBrowser"] ?? "",
    agentBrowser: input.commands["agentBrowser"] ?? "",
    selfHostNpx: input.commands["selfHostNpx"] ?? "",
    selfHostAgent: input.commands["selfHostAgent"] ?? "",
  };
  return {
    chrome,
    page: {
      _tag: "Connect",
      connect: { publishTo: input.publishTo, readable: input.readable, commands },
    },
  };
};
