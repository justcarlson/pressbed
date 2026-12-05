/** The shared page shell: fonts, header, theme switch, the login page and link helpers. */
import { hostnameOf, urlsplit } from "@pressbed/themes/pyurl";
import { Predicate } from "effect";
import { truthy } from "../store/util.ts";
import { findAssetUrl } from "./assets.ts";
import { ICON, MARK_SVG, THEME_COLORS, THEMES, WEB_CSS } from "./css.ts";
import { capitalize, esc, get, type Json, orStr, pyStr, quote, rstripSlash } from "./pyx.ts";

const CURRENT_PAGE = ' aria-current="page"';

export const csrfField = (value: unknown): string =>
  `<input type="hidden" name="csrf" value="${esc(value)}">`;

export const fontFaces = (baseUrl: string): string => {
  let faces = "";
  for (const [family, name] of [
    ["Geist", "geist-sans.woff2"],
    ["Geist Mono", "geist-mono.woff2"],
  ] as const) {
    // The page falls back to system fonts. /readyz reports the missing asset.
    const url = findAssetUrl(baseUrl, name);
    if (url === undefined) continue;
    faces +=
      `@font-face{font-family:"${family}";src:url("${esc(url)}") format("woff2");` +
      "font-weight:100 900;font-style:normal;font-display:swap}";
  }
  return faces;
};

const themeForm = (baseUrl: string, session: Json, theme: string, nextPath: string): string => {
  const base = esc(rstripSlash(baseUrl));
  let form =
    `<form method="post" action="${base}/dashboard/theme" class="theme-switch" aria-label="Color theme">` +
    `${csrfField(get(session, "csrf"))}<input type="hidden" name="next" value="${esc(nextPath)}">`;
  for (const value of THEMES) {
    const label = `${capitalize(value)} theme`;
    const pressed = value === theme ? "true" : "false";
    form +=
      `<button type="submit" name="theme" value="${value}" aria-pressed="${pressed}" ` +
      `aria-label="${label}" title="${label}">${ICON[value] ?? ""}</button>`;
  }
  return `${form}</form>`;
};

/** The nonced dashboard.js tag, or nothing without a nonce or the asset. */
const scriptTag = (baseUrl: string, scriptNonce: string | null | undefined): string => {
  if (!scriptNonce) return "";
  const url = findAssetUrl(baseUrl, "dashboard.js");
  // The page works without the script. /readyz reports the missing asset.
  if (url === undefined) return "";
  return `<script type="module" nonce="${esc(scriptNonce)}" src="${esc(url)}" defer></script>`;
};

/** One theme-color meta per scheme for `system`, else one fixed color. */
const themeColorMeta = (theme: string): string => {
  const fixed = Object.hasOwn(THEME_COLORS, theme) ? THEME_COLORS[theme] : undefined;
  if (fixed !== undefined) return `<meta name="theme-color" content="${fixed}">`;
  return Object.entries(THEME_COLORS)
    .map(
      ([scheme, color]) =>
        `<meta name="theme-color" media="(prefers-color-scheme: ${scheme})" content="${color}">`,
    )
    .join("");
};

export interface WebPageOptions {
  readonly theme?: string;
  readonly nav?: string;
  /** `null` is Python `None`: the page has no theme switch. Left out, the switch returns to `/dashboard`. */
  readonly nextPath?: string | null;
  readonly mainAttrs?: string;
  readonly scriptNonce?: string | null;
}

/**
 * Wrap `body` in the shared Geist page shell with fonts, header, and theme. With `scriptNonce`, the
 * page loads dashboard.js. The CSP must allow the same nonce.
 */
export const webPage = (
  title: unknown,
  body: string,
  baseUrl: string,
  session: Json | null | undefined = undefined,
  options: WebPageOptions = {},
): string => {
  const requested = options.theme ?? "system";
  const theme = THEMES.includes(requested) ? requested : "system";
  const nav = options.nav ?? "";
  const nextPath = options.nextPath === undefined ? "/dashboard" : options.nextPath;
  const base = esc(rstripSlash(baseUrl));
  const links = [
    ["drafts", "/dashboard", "Drafts"],
    ["connect", "/connect", "Connect"],
  ] as const;
  const navHtml = links
    .map(
      ([key, href, label]) =>
        `<a href="${base}${href}"${key === nav ? CURRENT_PAGE : ""}>${label}</a>`,
    )
    .join("");
  let header =
    `<header class="top"><div class="wrap"><a class="brand" href="${base}/dashboard">${MARK_SVG}` +
    `<span>Pressbed</span></a><nav class="nav" aria-label="Main">${navHtml}</nav>`;
  if (Predicate.isNotNullish(session) && truthy(session)) {
    const switcher = nextPath === null ? "" : themeForm(baseUrl, session, theme, nextPath);
    header += `<div class="account">${switcher}`;
    header += `<span class="who">${esc(get(session, "accountName"))}</span>`;
    header +=
      `<form method="post" action="${base}/auth/sign-out">${csrfField(get(session, "csrf"))}` +
      '<button class="secondary sm">Sign out</button></form></div>';
  }
  header += "</div></header>";
  const dataTheme = theme !== "system" ? ` data-theme="${theme}"` : "";
  return (
    `<!doctype html><html lang="en"${dataTheme}><head><meta charset="utf-8">` +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="color-scheme" content="light dark">' +
    `${themeColorMeta(theme)}` +
    `<title>${esc(title)} · Pressbed</title><style>${fontFaces(baseUrl)}${WEB_CSS}</style>` +
    `${scriptTag(baseUrl, options.scriptNonce)}</head>` +
    `<body>${header}<main${options.mainAttrs ?? ""}>${body}</main></body></html>`
  );
};

export interface LoginOptions {
  readonly apiKey?: boolean;
  readonly oidc?: boolean;
  readonly theme?: string;
}

export const renderLogin = (
  baseUrl: string,
  csrf: string,
  nextPath: string,
  tailscale: boolean,
  options: LoginOptions = {},
): string => {
  const { apiKey = true, oidc = false, theme = "system" } = options;
  const fields = `${csrfField(csrf)}<input type="hidden" name="next" value="${esc(nextPath)}">`;
  const base = esc(rstripSlash(baseUrl));
  const action = `${base}/auth/sign-in`;
  let body =
    '<div class="narrow"><h1>Your drafts, in one place</h1>' +
    '<p class="muted lead">Sign in to manage drafts and connect your agents.</p>' +
    '<div class="card">';
  if (oidc) {
    body +=
      `<p><a class="button" href="${base}/auth/oidc/start?next=${esc(quote(nextPath, "/"))}">` +
      "Continue with single sign-on</a></p>";
  }
  if (tailscale) {
    body +=
      `<form method="post" action="${action}">${fields}<input type="hidden" name="method" value="tailscale">` +
      "<button>Continue with Tailscale</button></form>";
  }
  if (apiKey) {
    body += `<form method="post" action="${action}">${fields}<label for="token">API key</label>`;
    body +=
      '<input id="token" name="token" type="password" autocomplete="current-password" required maxlength="512">' +
      '<p class="after"><button>Sign in with API key</button></p></form>';
    body += '<p class="muted">Use your installed Pressbed token or a named API key.</p>';
  }
  body += "</div></div>";
  return webPage("Sign in", body, baseUrl, undefined, { theme });
};

/** True for an absolute `http` or `https` URL with a host and no user info. */
const plainWebUrl = (url: string, allowUserInfo: boolean): boolean => {
  const parsed = urlsplit(url);
  if (parsed === undefined) return false;
  if (parsed.scheme !== "https" && parsed.scheme !== "http") return false;
  const host = hostnameOf(parsed.netloc);
  if (host === undefined) return false;
  return allowUserInfo || !parsed.netloc.includes("@");
};

export const externalLink = (
  url: unknown,
  label: string,
  options: { readonly css?: string } = {},
): string => {
  if (!plainWebUrl(pyStr(url), false)) return esc(label);
  const css = options.css ?? "";
  const cssAttr = css ? ` class="${esc(css)}"` : "";
  return `<a href="${esc(url)}"${cssAttr} target="_blank" rel="noopener noreferrer">${esc(label)}</a>`;
};

/** The URL if it is an absolute http or https URL with a host. Else an empty string. */
export const httpUrl = (url: unknown): string =>
  plainWebUrl(pyStr(truthy(url) ? url : ""), true) ? pyStr(url) : "";

/** Keep the plain description when a search snippet replaces it, so the script can restore it. */
export const descAttr = (draft: Json): string =>
  truthy(get(draft, "snippet")) ? ` data-desc="${esc(orStr(get(draft, "description"), ""))}"` : "";

export const sharingBadges = (draft: Json): string => {
  let badges = "";
  if (truthy(get(draft, "workspace"))) {
    badges += ` <span class="badge ws" title="Workspace">${esc(get(draft, "workspace"))}</span>`;
  }
  if (truthy(get(draft, "visibility"))) {
    badges += ` <span class="badge scope" title="Visibility">${esc(get(draft, "visibility"))}</span>`;
  }
  return badges;
};
