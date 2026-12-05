/**
 * Routes hand the page store JSON and a session. These helpers turn them into the typed props that
 * `ManagementApp` takes, so the route code stays free of schema details.
 */
import {
  type ActivateData,
  type AppProps,
  type Chrome,
  type DashboardData,
  type KeyRow,
  type Nav,
  normalizeDashboard,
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
}

export const chromeOf = (input: ChromeInput): Chrome => ({
  baseUrl: input.baseUrl,
  csrf: str(input.session["csrf"]),
  account: str(input.session["accountName"]),
  role: str(input.session["instanceRole"]) === "admin" ? "admin" : "",
  workspaces: input.workspaces,
  theme: themeOf(input.theme),
  canPublish: input.canPublish,
  now: input.now,
  nav: input.nav,
});

export const dashboardProps = (chrome: Chrome, state: Doc): AppProps => ({
  chrome,
  page: { _tag: "Dashboard", data: normalizeDashboard(state) satisfies DashboardData },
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
