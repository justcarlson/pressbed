/**
 * `renderManagement` and the static renderers return `undefined` when the render had `failures`.
 * A page with a failure is never sent: the route answers 500 with a short, script-free page.
 */
import type { Reply } from "../http/context.ts";
import { type HtmlOptions, html } from "../http/reply.ts";

const FAILED =
  '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Error · Pressbed</title></head>' +
  "<body><h1>Something went wrong</h1><p>Pressbed could not draw this page. Reload to try again.</p></body></html>";

export const pageReply = (
  status: number,
  rendered: string | undefined,
  options: HtmlOptions = {},
): Reply =>
  rendered === undefined ? html(500, FAILED, { web: true }) : html(status, rendered, options);
