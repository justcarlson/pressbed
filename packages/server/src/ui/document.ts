/**
 * The HTML document around a rendered page. A hydrated page gets `#pb-app`, its state and a nonced
 * `dashboard.js`. A static page (sign-in, one-time key, sign-in errors) gets the markup and head
 * only: no state, no script, no nonce, so its CSP can keep `script-src 'none'`.
 *
 * A render with `failures` is never sent. `renderStatic` and `renderManagement` return `undefined`
 * for it, and the route answers 500.
 */
import { Effect } from "effect";
import { HtmlServer } from "effect/ui/html";
import { DESIGN_SYSTEM_CSS } from "../design-system/index.ts";
import { findAssetUrl } from "../web/assets.ts";
import { esc } from "../web/pyx.ts";
import { Browser } from "./browser.ts";
import { MANAGEMENT_CSS } from "./css.ts";
import { ManagementApp } from "./app.ts";
import { type AppProps, pathPrefix, THEME_COLORS, type Theme } from "./model.ts";
import { ConnectCodePage, KeyPage, NoticePage, SignInPage } from "./static.ts";

interface Parts {
  readonly html: string;
  readonly head: string;
  readonly htmlAttributes: string;
  readonly bodyAttributes: string;
}

interface Hydration {
  readonly nonce: string;
  readonly state: string;
}

const themeColorMeta = (theme: Theme): string =>
  theme === "system"
    ? `<meta name="theme-color" media="(prefers-color-scheme: light)" content="${THEME_COLORS.light}">` +
      `<meta name="theme-color" media="(prefers-color-scheme: dark)" content="${THEME_COLORS.dark}">`
    : `<meta name="theme-color" content="${THEME_COLORS[theme]}">`;

/** Geist faces from the hashed assets. A missing asset falls back to system fonts; /readyz reports it. */
const fontFaces = (baseUrl: string): string => {
  let faces = "";
  for (const [family, name] of [
    ["Geist", "geist-sans.woff2"],
    ["Geist Mono", "geist-mono.woff2"],
  ] as const) {
    const url = findAssetUrl(baseUrl, name);
    if (url === undefined) continue;
    faces +=
      `@font-face{font-family:"${family}";src:url("${esc(url)}") format("woff2");` +
      "font-weight:100 900;font-style:normal;font-display:swap}";
  }
  return faces;
};

const attrs = (text: string): string => (text === "" ? "" : ` ${text}`);

const documentOf = (
  parts: Parts,
  options: {
    readonly title: string;
    readonly theme: Theme;
    readonly baseUrl: string;
    readonly hydration?: Hydration | undefined;
  },
): string => {
  const { theme, baseUrl, hydration } = options;
  const dataTheme = theme === "system" ? "" : ` data-theme="${theme}"`;
  const script = hydration === undefined ? undefined : findAssetUrl(baseUrl, "dashboard.js");
  return (
    `<!doctype html><html lang="en"${dataTheme}${attrs(parts.htmlAttributes)}><head>` +
    '<meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
    '<meta name="color-scheme" content="light dark">' +
    themeColorMeta(theme) +
    `<title>${esc(options.title)} · Pressbed</title>` +
    `<style>${fontFaces(baseUrl)}${DESIGN_SYSTEM_CSS}${MANAGEMENT_CSS}</style>` +
    `${parts.head}</head><body${attrs(parts.bodyAttributes)}>` +
    (hydration === undefined
      ? parts.html
      : `<div id="pb-app">${parts.html}</div>` +
        `<script type="application/json" id="pb-state" data-prefix="${esc(pathPrefix(baseUrl))}">${hydration.state}</script>` +
        (script === undefined
          ? ""
          : `<script type="module" nonce="${esc(hydration.nonce)}" src="${esc(script)}" defer></script>`)) +
    "</body></html>"
  );
};

/** The dashboard, keys and activate pages: server markup the browser adopts. */
export const renderManagement = (
  props: AppProps,
  nonce: string,
  title: string,
): Effect.Effect<string | undefined> =>
  HtmlServer.renderToHtml(ManagementApp, props, { includeProps: true }).pipe(
    Effect.provide(Browser.layerServer),
    Effect.map((rendered) =>
      rendered.failures.length > 0
        ? undefined
        : documentOf(rendered, {
            title,
            theme: props.chrome.theme,
            baseUrl: props.chrome.baseUrl,
            hydration: { nonce, state: HtmlServer.serializeState(rendered.state) },
          }),
    ),
  );

/**
 * The management app as plain HTML: no `#pb-state`, no script, no nonce. For a reply to a POST
 * that must keep `script-src 'none'`, such as a refused connect code.
 */
export const renderManagementStatic = (
  props: AppProps,
  title: string,
): Effect.Effect<string | undefined> =>
  HtmlServer.renderToHtml(ManagementApp, props, { static: true }).pipe(
    Effect.provide(Browser.layerServer),
    Effect.map((rendered) =>
      rendered.failures.length > 0
        ? undefined
        : documentOf(rendered, {
            title,
            theme: props.chrome.theme,
            baseUrl: props.chrome.baseUrl,
          }),
    ),
  );

interface StaticOptions {
  readonly baseUrl: string;
  readonly theme: Theme;
}

const finish = (
  rendered: Parts & { readonly failures: ReadonlyArray<unknown> },
  title: string,
  options: StaticOptions,
): string | undefined =>
  rendered.failures.length > 0 ? undefined : documentOf(rendered, { title, ...options });

const rtrim = (url: string): string => url.replace(/\/+$/u, "");

export interface SignInInput {
  readonly csrf: string;
  readonly next: string;
  readonly tailscale: boolean;
  readonly apiKey: boolean;
  readonly oidc: boolean;
}

export const renderSignIn = (
  baseUrl: string,
  theme: Theme,
  input: SignInInput,
): Effect.Effect<string | undefined> =>
  HtmlServer.renderToHtml(SignInPage, { baseUrl: rtrim(baseUrl), ...input }, { static: true }).pipe(
    Effect.map((rendered) => finish(rendered, "Sign in", { baseUrl, theme })),
  );

export const renderKeyOnce = (
  baseUrl: string,
  theme: Theme,
  input: { readonly name: string; readonly token: string },
): Effect.Effect<string | undefined> =>
  HtmlServer.renderToHtml(KeyPage, { baseUrl: rtrim(baseUrl), ...input }, { static: true }).pipe(
    Effect.map((rendered) => finish(rendered, "New API key", { baseUrl, theme })),
  );

export const renderNotice = (
  baseUrl: string,
  theme: Theme,
  input: { readonly title: string; readonly body: string; readonly backLabel: string },
): Effect.Effect<string | undefined> =>
  HtmlServer.renderToHtml(NoticePage, { baseUrl: rtrim(baseUrl), ...input }, { static: true }).pipe(
    Effect.map((rendered) => finish(rendered, input.title, { baseUrl, theme })),
  );

export interface ConnectCodeInput {
  readonly csrf: string;
  readonly account: string;
  readonly expiresInMinutes: number;
  readonly expiresAt: string;
  readonly expiresExact: string;
  readonly agentCode: string;
  readonly npxCode: string;
  readonly uvxCode: string;
}

/** The one-time connect command. Static: the code never reaches page state or a script. */
export const renderConnectCode = (
  baseUrl: string,
  theme: Theme,
  input: ConnectCodeInput,
): Effect.Effect<string | undefined> =>
  HtmlServer.renderToHtml(
    ConnectCodePage,
    { baseUrl: rtrim(baseUrl), ...input },
    { static: true },
  ).pipe(Effect.map((rendered) => finish(rendered, "Connect command", { baseUrl, theme })));
