/**
 * `renderManagement` and the static renderers return `undefined` when the render had `failures`.
 * A page with a failure is never sent: the route answers 500 with a short, script-free page.
 */
import { Effect } from "effect";
import type { Reply } from "../http/context.ts";
import { type HtmlOptions, html } from "../http/reply.ts";
import { renderManagement } from "./document.ts";
import type { AppProps } from "./model.ts";

const FAILED =
  '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
  '<meta name="color-scheme" content="light dark">' +
  '<meta name="theme-color" media="(prefers-color-scheme: light)" content="#fafafa">' +
  '<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#09090b">' +
  "<style>html{-webkit-text-size-adjust:100%;text-size-adjust:100%;background:#fafafa;color:#09090b}" +
  "body{margin:0;padding:16px max(16px,env(safe-area-inset-right,0px)) calc(64px + env(safe-area-inset-bottom,0px)) max(16px,env(safe-area-inset-left,0px))}" +
  "@media(prefers-color-scheme:dark){html{background:#09090b;color:#fafafa}}</style>" +
  "<title>Error · Pressbed</title></head>" +
  "<body><h1>Something went wrong</h1><p>Pressbed could not draw this page. Reload to try again.</p></body></html>";

export const pageReply = (
  status: number,
  rendered: string | undefined,
  options: HtmlOptions = {},
): Reply =>
  rendered === undefined ? html(500, FAILED, { web: true }) : html(status, rendered, options);

/** A management page whose only script runs under `nonce`. */
export const managementReply = (
  props: AppProps,
  nonce: string,
  title: string,
  status: number = 200,
  frameSrc?: string,
): Effect.Effect<Reply> =>
  renderManagement(props, nonce, title).pipe(
    Effect.map((rendered) =>
      pageReply(status, rendered, { web: true, scriptNonce: nonce, frameSrc }),
    ),
  );
