/**
 * Cross-origin stateless sandbox runner (`v1/sandbox.html`) and Mode 2 public wrapper shell.
 *
 * Security model (Claude Artifacts pattern):
 *   - The sandbox runner lives on a separate registrable origin (for example
 *     `https://pressbed-sandbox.pages.dev`, isolated on the Public Suffix List from the share host).
 *   - It holds zero user content and zero secrets. It is deployed once.
 *   - Every interactive document renders inside `<iframe sandbox="allow-scripts allow-popups
 *     allow-popups-to-escape-sandbox">` (no `allow-same-origin`) loaded from the sandbox origin.
 *   - The sandbox origin also enforces the same `sandbox` and zero-egress CSP in HTTP `_headers`
 *     (`connect-src 'none'`, `worker-src 'none'`, `frame-src 'none'`, `frame-ancestors <parents>`).
 *   - The share host (`share.*` / `s.*`) never permits `'unsafe-inline'` scripts: every loader
 *     script is constant and pinned by SHA-256 in `_headers`.
 */
import { createHash } from "node:crypto";
import { parse } from "parse5";
import type { DefaultTreeAdapterMap } from "parse5";
import { canonicalRedirectHost, redirectAliasHosts } from "./schema.ts";
import type { PublicConfig } from "./schema.ts";

export const SANDBOX_RUNNER_PATH = "v1/sandbox.html";
export const SANDBOX_RUNNER_ROUTE = "v1/sandbox";

export const sandboxRunnerUrl = (sandboxOrigin: string): string =>
  `${sandboxOrigin}/${SANDBOX_RUNNER_ROUTE}`;

const sha256Base64 = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("base64");

/** Escape what could close a script tag or break a JS string literal. */
const safeJson = (value: unknown): string =>
  JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");

export const esc = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

// --- Stateless cross-origin runner (`v1/sandbox.html`) -----------------------------------------

const ORIGINS_PLACEHOLDER = "/*pb-origins*/[]/*end-pb-origins*/";

// Plain browser JS held in String.raw; must contain no backtick or template placeholder.
const RUNNER_SCRIPT: string = String.raw`
(function () {
  "use strict";
  var ALLOWED = /*pb-origins*/[]/*end-pb-origins*/;
  var rendered = false;
  function allowedOrigin(origin) {
    for (var i = 0; i < ALLOWED.length; i++) if (ALLOWED[i] === origin) return true;
    return false;
  }
  if (window.parent === window) return;
  window.addEventListener("message", function onMessage(event) {
    if (rendered) return;
    if (event.source !== window.parent) return;
    if (!allowedOrigin(event.origin)) return;
    var data = event.data;
    if (!data || data.type !== "pb-render" || typeof data.html !== "string") return;
    rendered = true;
    var parentOrigin = event.origin;
    window.removeEventListener("message", onMessage);
    var html = data.html;
    var hash = typeof data.hash === "string" && /^#[^\s"'<>]*$/.test(data.hash) ? data.hash : "";
    document.open();
    document.write(html);
    document.close();
    document.addEventListener("click", function (ev) {
      var target = ev.target;
      var anchor = target && typeof target.closest === "function" ? target.closest("a[data-pb-nav]") : null;
      if (!anchor) return;
      var href = anchor.getAttribute("data-pb-nav");
      if (href) {
        ev.preventDefault();
        window.parent.postMessage({ type: "pb-nav", href: href }, parentOrigin);
      }
    });
    if (hash.length > 1) {
      var rawId = hash.slice(1);
      var scrollTarget = function () {
        var el = document.getElementById(rawId);
        if (!el) {
          try { el = document.getElementById(decodeURIComponent(rawId)); } catch (_e) { el = null; }
        }
        if (el && typeof el.scrollIntoView === "function") el.scrollIntoView();
      };
      if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", scrollTarget, { once: true });
      } else {
        scrollTarget();
      }
    }
  });
  window.parent.postMessage({ type: "pb-sandbox-ready" }, "*");
})();
`;

export const sandboxRunnerScript = (allowedOrigins: ReadonlyArray<string>): string =>
  RUNNER_SCRIPT.replace(ORIGINS_PLACEHOLDER, () => safeJson([...new Set(allowedOrigins)].sort()));

export const sandboxRunnerCsp = (allowedOrigins: ReadonlyArray<string>): string => {
  const ancestors =
    allowedOrigins.length === 0 ? "'none'" : [...new Set(allowedOrigins)].sort().join(" ");
  return [
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "script-src-attr 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    "img-src data:",
    "font-src data:",
    "media-src data:",
    "connect-src 'none'",
    "worker-src 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${ancestors}`,
    "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox",
  ].join("; ");
};

export const buildSandboxRunnerHtml = (allowedOrigins: ReadonlyArray<string>): string =>
  [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    '<meta name="robots" content="noindex, nofollow, noarchive">',
    '<meta name="referrer" content="no-referrer">',
    "<title>Pressbed Sandbox</title>",
    "</head>",
    "<body>",
    `<script>${sandboxRunnerScript(allowedOrigins)}</script>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");

const SANDBOX_ROBOTS_TXT = "User-agent: *\nDisallow: /\n";
const SANDBOX_INERT_HTML = [
  "<!doctype html>",
  '<html lang="en">',
  '<head><meta charset="utf-8"><meta name="robots" content="noindex, nofollow, noarchive"><title>Pressbed Sandbox</title></head>',
  "<body></body>",
  "</html>",
  "",
].join("\n");

export const buildSandboxHeaders = (allowedOrigins: ReadonlyArray<string>): string => {
  const csp = sandboxRunnerCsp(allowedOrigins);
  return [
    "/*",
    "  X-Robots-Tag: noindex, nofollow, noarchive",
    "  Referrer-Policy: no-referrer",
    "  X-Content-Type-Options: nosniff",
    "  Content-Security-Policy: sandbox; default-src 'none'",
    "",
    ...[`/${SANDBOX_RUNNER_ROUTE}`, `/${SANDBOX_RUNNER_PATH}`].flatMap((route) => [
      route,
      "  ! Content-Security-Policy",
      `  Content-Security-Policy: ${csp}`,
      "  Cache-Control: public, max-age=300, must-revalidate",
      "",
    ]),
  ].join("\n");
};

/** Build the complete static site for the separate Cloudflare Pages sandbox project. */
export const buildSandboxSite = (
  allowedOrigins: ReadonlyArray<string>,
): ReadonlyMap<string, string | Uint8Array> =>
  new Map<string, string | Uint8Array>([
    ["robots.txt", SANDBOX_ROBOTS_TXT],
    ["index.html", SANDBOX_INERT_HTML],
    ["404.html", SANDBOX_INERT_HTML],
    ["_headers", buildSandboxHeaders(allowedOrigins)],
    [SANDBOX_RUNNER_PATH, buildSandboxRunnerHtml(allowedOrigins)],
  ]);

// --- Mode 2 public wrapper shell (served on the share host) ------------------------------------

// Constant across every config so one SHA-256 hash covers every stored Mode 2 page forever.
// Per-page config (`sandboxUrl`, `canonicalHost`, `aliasHosts`) lives in `#pb-doc` and is bound
// by `manifest.sig.json`; `frame-src` in `_headers` still enforces the allowed sandbox origin.
const PUBLIC_WRAPPER_SCRIPT: string = String.raw`
(function () {
  "use strict";
  var docNode = document.getElementById("pb-doc");
  var frame = document.getElementById("pb-sandbox");
  if (!docNode || !frame) return;
  var payload = null;
  try { payload = JSON.parse(docNode.textContent); } catch (_e) { return; }
  if (!payload || typeof payload.html !== "string") return;
  if (payload.canonicalHost && Array.isArray(payload.aliasHosts)) {
    var cur = location.host.toLowerCase();
    var curName = location.hostname.toLowerCase();
    if (payload.aliasHosts.indexOf(cur) !== -1 || payload.aliasHosts.indexOf(curName) !== -1) {
      location.replace(location.protocol + "//" + payload.canonicalHost + location.pathname + location.search + location.hash);
      return;
    }
  }
  if (!payload.sandboxUrl) return;
  var navs = Array.isArray(payload.navs) ? payload.navs : [];
  var sent = false;
  window.addEventListener("message", function (event) {
    if (event.source !== frame.contentWindow || event.origin !== "null") return;
    var data = event.data;
    if (!data || typeof data !== "object") return;
    if (data.type === "pb-sandbox-ready" && !sent) {
      sent = true;
      frame.contentWindow.postMessage({ type: "pb-render", html: payload.html, hash: location.hash }, "*");
      return;
    }
    if (data.type === "pb-nav" && typeof data.href === "string" && navs.indexOf(data.href) !== -1) {
      location.assign(data.href);
    }
  });
  frame.src = payload.sandboxUrl;
})();
`;

export const publicWrapperScript = (): string => PUBLIC_WRAPPER_SCRIPT;

export const publicWrapperScriptSha256 = (): string => sha256Base64(PUBLIC_WRAPPER_SCRIPT);

export const publicWrapperScriptHash = (): string => `'sha256-${publicWrapperScriptSha256()}'`;

export const STATIC_PUBLIC_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data: 'self'; font-src data:; media-src data:; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** The `/p/*` response-header CSP. Pins the constant wrapper loader by hash when a sandbox is configured. */
export const publicHeaderCsp = (config: PublicConfig): string => {
  if (config.sandboxOrigin === undefined) return STATIC_PUBLIC_CSP;
  return [
    "default-src 'none'",
    `script-src ${publicWrapperScriptHash()}`,
    "style-src 'unsafe-inline'",
    "img-src data: 'self'",
    "font-src data:",
    "media-src data:",
    "connect-src 'none'",
    `frame-src ${config.sandboxOrigin}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
};

const STATIC_PUBLIC_META_CSP =
  "<meta http-equiv=\"Content-Security-Policy\" content=\"script-src 'none'; frame-src 'none'\">";

/** Tighten a static Mode 2 page so it permits zero scripts and zero frames even under a sandbox header. */
export const injectStaticPublicMetaCsp = (html: string): string => {
  if (/<head(?:\s[^>]*)?>/iu.test(html)) {
    return html.replace(/<head(?:\s[^>]*)?>/iu, (tag) => `${tag}\n${STATIC_PUBLIC_META_CSP}`);
  }
  return `${STATIC_PUBLIC_META_CSP}\n${html}`;
};

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];
const isElement = (node: Node): node is Element => "tagName" in node;
const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu;

interface ExtractedHeadMeta {
  readonly colorScheme: string | undefined;
  readonly description: string | undefined;
  readonly themeColors: ReadonlyArray<{
    readonly content: string;
    readonly media: string | undefined;
  }>;
  readonly lightBg: string;
  readonly darkBg: string;
}

const walkElements = (node: Node, out: Element[] = []): Element[] => {
  if (isElement(node)) out.push(node);
  const children = "childNodes" in node ? node.childNodes : [];
  for (const child of children) walkElements(child, out);
  return out;
};

const extractHeadMeta = (html: string): ExtractedHeadMeta => {
  const doc = parse(html);
  const elements = walkElements(doc);
  let colorScheme: string | undefined;
  let description: string | undefined;
  const themeColors: Array<{ readonly content: string; readonly media: string | undefined }> = [];
  let explicitLightBg: string | undefined;
  let explicitDarkBg: string | undefined;
  let fallbackBg: string | undefined;

  for (const el of elements) {
    if (el.tagName !== "meta") continue;
    const name = el.attrs
      .find((a) => a.name === "name")
      ?.value.trim()
      .toLowerCase();
    const content = el.attrs.find((a) => a.name === "content")?.value.trim();
    if (name === undefined || content === undefined || content === "") continue;
    if (name === "color-scheme" && colorScheme === undefined) {
      colorScheme = content;
    } else if (name === "description" && description === undefined) {
      description = content;
    } else if (name === "theme-color" && HEX_COLOR_RE.test(content)) {
      const media = el.attrs.find((a) => a.name === "media")?.value.trim();
      themeColors.push({ content, media: media === "" ? undefined : media });
      if (media !== undefined && /prefers-color-scheme\s*:\s*dark/iu.test(media)) {
        explicitDarkBg = content;
      } else if (media !== undefined && /prefers-color-scheme\s*:\s*light/iu.test(media)) {
        explicitLightBg = content;
      } else if (media === undefined || media === "") {
        fallbackBg = content;
      }
    }
  }
  const lightBg = explicitLightBg ?? fallbackBg ?? "#FFFCF0";
  const darkBg = explicitDarkBg ?? fallbackBg ?? "#100F0F";
  return { colorScheme, description, themeColors, lightBg, darkBg };
};

export interface PublicWrapperInput {
  readonly title: string;
  readonly html: string;
  readonly navs: ReadonlyArray<string>;
  readonly config: PublicConfig;
}

/**
 * Wrap one scripted Mode 2 page in the zero-untrusted-JS host shell.
 * Share cards (`injectShareCard`) can be applied to the returned HTML directly.
 *
 * iOS 26/27 Safari (Liquid Glass) paints a soft progressive top-edge blur (`UIScrollEdgeEffect`,
 * ~52pt) over the top of a viewport whenever WebKit's main-frame `fixedContainerEdges` hit-test
 * at `(50%, 4px)` finds no full-width opaque fixed/sticky container. Because WebKit cannot inspect
 * sticky headers inside the cross-origin `#pb-sandbox` iframe, `#pb-edge` places a 6px opaque
 * fixed sentinel at `top: 0` (switching Safari to its hard, unblurred edge) and `body` pads the
 * iframe below it plus horizontal/standalone safe-area insets.
 */
export const buildPublicSandboxWrapper = (input: PublicWrapperInput): string => {
  const meta = extractHeadMeta(input.html);
  const themeTags =
    meta.themeColors.length > 0
      ? meta.themeColors.map((item) =>
          item.media === undefined
            ? `<meta name="theme-color" content="${esc(item.content)}">`
            : `<meta name="theme-color" media="${esc(item.media)}" content="${esc(item.content)}">`,
        )
      : [
          `<meta name="theme-color" media="(prefers-color-scheme: light)" content="${meta.lightBg}">`,
          `<meta name="theme-color" media="(prefers-color-scheme: dark)" content="${meta.darkBg}">`,
        ];
  const style =
    `:root{color-scheme:${esc(meta.colorScheme ?? "light dark")};--pb-bg:${meta.lightBg};--pb-safe-top:0px}` +
    `@media(prefers-color-scheme:dark){:root{--pb-bg:${meta.darkBg}}}` +
    "@media(display-mode:standalone){:root{--pb-safe-top:env(safe-area-inset-top,0px)}}" +
    "*,*::before,*::after{box-sizing:border-box}" +
    "html{height:100%;background:var(--pb-bg)}" +
    "body{height:100%;height:100dvh;margin:0;overflow:hidden;display:flex;flex-direction:column;background:var(--pb-bg);padding:calc(6px + var(--pb-safe-top)) env(safe-area-inset-right,0px) 0 env(safe-area-inset-left,0px)}" +
    "#pb-edge{position:fixed;top:0;left:0;right:0;height:calc(6px + var(--pb-safe-top));background:var(--pb-bg);pointer-events:none;z-index:1}" +
    "#pb-sandbox{flex:1 1 auto;min-height:0;display:block;border:0;width:100%;background:transparent;color-scheme:inherit}" +
    "noscript{display:grid;min-height:100dvh;place-items:center;padding:24px;font:16px/1.5 system-ui,-apple-system,sans-serif;color:#1c1917}" +
    "@media(prefers-color-scheme:dark){noscript{color:#fafaf9}}";
  const payload = safeJson({
    html: input.html,
    navs: input.navs,
    sandboxUrl:
      input.config.sandboxOrigin === undefined ? "" : sandboxRunnerUrl(input.config.sandboxOrigin),
    canonicalHost: canonicalRedirectHost(input.config) ?? "",
    aliasHosts: redirectAliasHosts(input.config),
  });

  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">',
    '<meta name="robots" content="noindex, nofollow, noarchive">',
    `<meta name="color-scheme" content="${esc(meta.colorScheme ?? "light dark")}">`,
    ...themeTags,
    ...(meta.description === undefined
      ? []
      : [`<meta name="description" content="${esc(meta.description)}">`]),
    `<title>${esc(input.title)}</title>`,
    `<style>${style}</style>`,
    "</head>",
    "<body>",
    '<div id="pb-edge" aria-hidden="true"></div>',
    `<iframe id="pb-sandbox" sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox" referrerpolicy="no-referrer" title="${esc(input.title)}"></iframe>`,
    "<noscript><main><p>JavaScript is required to view this interactive document.</p></main></noscript>",
    `<script type="application/json" id="pb-doc">${payload}</script>`,
    `<script>${publicWrapperScript()}</script>`,
    "</body>",
    "</html>",
    "",
  ].join("\n");
};
