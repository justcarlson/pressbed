/**
 * The home page and the 404 page: `_shell_page`, `home` and `not_found` of `tailplan_server.py`.
 */
import { bundle } from "@pressbed/ui/bundler";
import { htmlEscape } from "@pressbed/ui/py";
import { type ConnectSpecs, connectCommands, connectSpecs } from "./connect.ts";

const SHELL_CSS =
  "body{padding-bottom:calc(64px + env(safe-area-inset-bottom,0px))}" +
  ".home{width:auto;margin:48px max(calc(16px + env(safe-area-inset-right,0px)),calc((100% - 760px) / 2)) 48px max(calc(16px + env(safe-area-inset-left,0px)),calc((100% - 760px) / 2));padding:0;line-height:1.55}" +
  ".home h1{margin:0 0 12px;font-family:var(--font-sans);font-size:clamp(2rem,8vw,40px);line-height:1.1}" +
  ".home p{color:var(--muted-foreground);font-size:17px;overflow-wrap:anywhere}" +
  ".home pre{max-width:100%;overflow-x:auto;padding:14px;border:1px solid var(--border);" +
  "background:var(--code-background);color:var(--code-foreground);border-radius:var(--radius)}" +
  ".home-actions{display:flex;flex-wrap:wrap;gap:8px;margin:20px 0}" +
  ":focus-visible{outline:2px solid var(--ring,oklch(0.62 0.19 255));outline-offset:2px}" +
  ".home [data-slot=button]{border-radius:6px;box-shadow:inset 0 1px 0 rgb(255 255 255/.14),0 1px 2px rgb(0 0 0/.14);" +
  "user-select:none;-webkit-user-select:none;touch-action:manipulation;-webkit-tap-highlight-color:transparent;" +
  "transition:120ms cubic-bezier(.2,0,0,1);transition-property:background-color,border-color,color,box-shadow,translate}" +
  ".home [data-slot=button]:active{translate:0 1px;box-shadow:inset 0 1px 2px rgb(0 0 0/.22)}@media(hover:hover) and (pointer:fine){.home [data-slot=button][data-variant=primary]:hover{background:color-mix(in oklab,var(--primary) 86%,var(--background));border-color:color-mix(in oklab,var(--primary) 86%,var(--background))}}" +
  "@media(max-width:1024px){.home [data-slot=button]{min-width:44px;min-height:44px}}" +
  "@media(forced-colors:active){.home [data-slot=button]{border:1px solid ButtonText}}" +
  "@media(prefers-reduced-motion:reduce){.home [data-slot=button]{transition-duration:0ms}}" +
  "@media(max-width:480px){.home{margin:32px max(calc(12px + env(safe-area-inset-right,0px)),calc((100% - 760px) / 2)) 32px max(calc(12px + env(safe-area-inset-left,0px)),calc((100% - 760px) / 2))}.home-actions>a{flex:1 1 auto}}";

const action = (
  href: string,
  label: string,
  variant: "primary" | "secondary" | "outline",
): string => `<a data-slot="button" data-variant="${variant}" href="${href}">${label}</a>`;

/** A small standalone page with the Pigment style block. */
export const shellPage = (title: string, body: string): string => {
  const raw =
    '<!doctype html><html lang="en" data-ui-theme="graphite"><head>' +
    '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">' +
    '<meta name="color-scheme" content="light dark">' +
    '<meta name="pressbed-ui" content="1">' +
    `<title>${htmlEscape(title)}</title><style>${SHELL_CSS}</style></head>` +
    `<body>${body}</body></html>`;
  return bundle(raw, "standalone")[0];
};

/** The home page depends on the request-derived base URL, so the cache stays small. */
const HOME_CACHE_SIZE = 8;
const renderedHome = new Map<string, string>();

/** The page at `/`. It shows the connect and self-host commands. Recent pages are cached. */
export const home = (baseUrl: string, specs?: ConnectSpecs | null): string => {
  const resolved = specs ?? connectSpecs();
  const key = `${baseUrl}\n${JSON.stringify(resolved)}`;
  const page = renderedHome.get(key) ?? renderHome(baseUrl, resolved);
  // Move the page to the newest slot, so the first key is the least recently used.
  renderedHome.delete(key);
  renderedHome.set(key, page);
  for (const oldest of [...renderedHome.keys()].slice(0, -HOME_CACHE_SIZE)) {
    renderedHome.delete(oldest);
  }
  return page;
};

const renderHome = (baseUrl: string, specs: ConnectSpecs): string => {
  const base = htmlEscape(baseUrl.replace(/\/+$/u, ""));
  const commands = connectCommands(baseUrl, null, specs);
  return shellPage(
    "Pressbed",
    '<main class="home"><h1>Pressbed</h1>' +
      "<p>Publish a draft. Keep its URL. Track every version.</p>" +
      "<p>Connect this machine to this Pressbed:</p>" +
      `<pre>${htmlEscape(commands["npxBrowser"] ?? "")}</pre>` +
      "<p>Or deploy your own Pressbed:</p>" +
      `<pre>${htmlEscape(commands["selfHostNpx"] ?? "")}</pre>` +
      '<div class="home-actions">' +
      action(`${base}/dashboard`, "My drafts", "primary") +
      action(`${base}/connect`, "Connect", "secondary") +
      action(`${base}/ui`, "UI kit", "outline") +
      "</div>" +
      `<p>Health: <a href="${base}/healthz">/healthz</a></p></main>`,
  );
};

/** The 404 page. Every 404 is the same, so it never shows that a draft exists. */
export const notFound = (signInUrl?: string | null): string => {
  const signIn =
    signInUrl !== undefined && signInUrl !== null && signInUrl !== ""
      ? `<div class="home-actions">${action(htmlEscape(signInUrl), "Sign in", "primary")}</div>`
      : "";
  return shellPage(
    "Draft not found",
    '<main class="home"><h1>Draft not found</h1>' +
      "<p>The requested Pressbed draft is unavailable.</p>" +
      signIn +
      "</main>",
  );
};

/** The package specs of the connect commands (`connect_specs`). */
export { connectSpecs };
