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
import { fontFaces } from "../web/page.ts";
import { esc } from "../web/pyx.ts";
import { Browser } from "./browser.ts";
import { MANAGEMENT_CSS } from "./css.ts";
import { ManagementApp } from "./app.ts";
import { type AppProps, pathPrefix, THEME_COLORS, type Theme } from "./model.ts";
import { KeyPage, NoticePage, SignInPage } from "./static.ts";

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
