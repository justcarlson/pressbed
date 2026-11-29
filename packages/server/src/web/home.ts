/**
 * The home page and the 404 page: `_shell_page`, `home` and `not_found` of `tailplan_server.py`.
 *
 * `session.ts` imports `notFound` from `web/page.ts`, which has none. The export here is the one
 * that file needs.
 */
import { bundle } from "@pressbed/ui/bundler";
import { connectCommands, connectSpecs } from "./pages.ts";
import { type Json, esc, rstripSlash } from "./pyx.ts";

const SHELL_CSS =
  ".home{width:min(100% - 32px,760px);margin:48px auto;padding:0;line-height:1.55}" +
  ".home h1{margin:0 0 12px;font-family:var(--font-sans);font-size:clamp(2rem,8vw,40px);line-height:1.1}" +
  ".home p{color:var(--muted-foreground);font-size:17px;overflow-wrap:anywhere}" +
  ".home pre{max-width:100%;overflow-x:auto;padding:14px;border:1px solid var(--border);" +
  "background:var(--code-background);color:var(--code-foreground);border-radius:var(--radius)}" +
  "@media(max-width:480px){.home{width:min(100% - 24px,760px);margin:32px auto}}";

/** A small standalone page with the Pigment style block. */
export const shellPage = (title: string, body: string): string => {
  const raw =
    '<!doctype html><html lang="en" data-ui-theme="graphite"><head>' +
    '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
    '<meta name="pressbed-ui" content="1">' +
    `<title>${esc(title)}</title><style>${SHELL_CSS}</style></head>` +
    `<body>${body}</body></html>`;
  return bundle(raw, "standalone")[0];
};

/** The page at `/`. It shows the connect and self-host commands. */
export const home = (baseUrl: string, specs?: Json | null): string => {
  const base = esc(rstripSlash(baseUrl));
  const commands = connectCommands(baseUrl, null, specs ?? connectSpecs());
  return shellPage(
    "Pressbed",
    '<main class="home"><h1>Pressbed</h1>' +
      "<p>Publish a draft. Keep its URL. Track every version.</p>" +
      "<p>Connect this machine to this Pressbed:</p>" +
      `<pre>${esc(commands["npxBrowser"])}</pre>` +
      "<p>Or deploy your own Pressbed:</p>" +
      `<pre>${esc(commands["selfHostNpx"])}</pre>` +
      `<p><a href="${base}/dashboard">My drafts</a> · ` +
      `<a href="${base}/connect">Connect</a> · ` +
      `<a href="${base}/ui">UI kit</a></p>` +
      `<p>Health: <a href="${base}/healthz">/healthz</a></p></main>`,
  );
};

/** The 404 page. Every 404 is the same, so it never shows that a draft exists. */
export const notFound = (signInUrl?: string | null): string => {
  const signIn =
    signInUrl !== undefined && signInUrl !== null && signInUrl !== ""
      ? `<p><a href="${esc(signInUrl)}">Sign in</a></p>`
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
