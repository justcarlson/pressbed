/**
 * The Artifact Shell: what `/f/<ref>` answers to a browser tab that opens an artifact draft.
 *
 * The shell page lives on the control origin. It holds the reader's session and frames the artifact
 * from the site origin, where the page runs in a sandbox with no cookie. The frame URL carries a
 * lease token and a single-use nonce in its fragment. The shell never reads a document body for an
 * artifact, and it never gives an anonymous reader a lease.
 */
import { Effect } from "effect";
import { htmlEscape } from "@pressbed/ui/py";
import { DESIGN_SYSTEM_CSS } from "../design-system/index.ts";
import { draftKind } from "../store/drafts.ts";
import type { StoreError } from "../store/errors.ts";
import { canComment, canEdit, canInteract, draftRole, isOwner } from "../store/rbac.ts";
import { DEFAULT_SITE_ENTRY } from "../store/sites.ts";
import { asString, tokenUrlsafe } from "../store/util.ts";
import type { Ctx, Early, Reply } from "../http/context.ts";
import { ensureAssets } from "../http/artifact-site.ts";
import { artifactLive, artifactRowOf, issueFrame, renewLiveFrame } from "../http/frame-lease.ts";
import { html, json, jsonError } from "../http/reply.ts";
import {
  asGrant,
  asIdentity,
  draftViewer,
  gateDraft,
  notFoundReply,
  nowSeconds,
  str,
} from "../http/session.ts";
import { auditView } from "../http/viewer.ts";
import { THEME_COLORS } from "../ui/model.ts";
import { findAssetUrl } from "../web/assets.ts";
import { VIEWER_CSS } from "./viewer/css.ts";
import type { ViewerProps } from "./viewer/model.ts";
import { renderViewer } from "./viewer/ssr.ts";
import { shellScript } from "./registry.ts";

/** Geist faces from the hashed assets; a missing asset falls back to the system fonts. */
const fontFaces = (baseUrl: string): string => {
  let faces = "";
  for (const [family, name] of [
    ["Geist", "geist-sans.woff2"],
    ["Geist Mono", "geist-mono.woff2"],
  ] as const) {
    const url = findAssetUrl(baseUrl, name);
    if (url !== undefined) {
      faces +=
        `@font-face{font-family:"${family}";src:url("${htmlEscape(url)}") format("woff2");` +
        "font-weight:100 900;font-style:normal;font-display:swap}";
    }
  }
  return faces;
};

const themeColors = (): string =>
  `<meta name="theme-color" media="(prefers-color-scheme: light)" content="${THEME_COLORS.light}">` +
  `<meta name="theme-color" media="(prefers-color-scheme: dark)" content="${THEME_COLORS.dark}">`;

const escapeHtml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

/** A script body that cannot end its own element. */
const inlineScript = (bytes: Uint8Array): string =>
  new TextDecoder().decode(bytes).replaceAll("</script", "<\\/script");

const FULL_SANDBOX = "allow-scripts allow-forms allow-modals allow-downloads";

const encodePath = (path: string): string => path.split("/").map(encodeURIComponent).join("/");

const siteBase = (ctx: Ctx): string | undefined =>
  ctx.shared.config.siteBaseUrl?.replace(/\/+$/u, "");

/** The control URL of the renewal call for one draft and lease. */
const renewUrl = (ref: string, jti: string): string =>
  `?frame-lease=renew&j=${encodeURIComponent(jti)}&r=${encodeURIComponent(ref)}`;

/**
 * The shell page of an artifact, or `undefined` when `ref` is not an artifact draft. A closed draft
 * and a reader without access end in the gate's own refusal.
 */
export const artifactShellPage = (
  ctx: Ctx,
  ref: string,
): Effect.Effect<Reply | undefined, Early | StoreError> =>
  Effect.gen(function* () {
    const { store } = ctx.shared;
    const found = yield* store.resolveDraft(ref.toLowerCase());
    if (found === undefined || draftKind(found) !== "site") {
      return undefined;
    }
    const draftId = String(found["draftId"]);
    const row = yield* artifactRowOf(ctx, draftId);
    if (row === undefined || row.artifactType === null) {
      return undefined;
    }
    // Expiry, disabled and trash end here, as for every other read of a draft.
    const gated = yield* gateDraft(ctx, ref.toLowerCase(), false);
    const { draft } = gated;
    // A link or public draft passes the gate with no identity. A lease needs a reader to re-check,
    // so look for the session or the passive header the same way the gate does for a private one.
    const viewer = gated.identity === undefined ? yield* draftViewer(ctx, draft, true) : gated;
    const { identity, source } = viewer;
    const site = siteBase(ctx);
    if (identity === undefined || site === undefined || !(yield* ensureAssets)) {
      return notFoundReply(ctx);
    }
    const script = shellScript();
    const head = Number(draft["latestVersionNumber"] ?? 1);
    // `?v=N` opens an older snapshot. Anything but a whole number below the head is the live one.
    const asked = Number(new URLSearchParams(ctx.query).get("v"));
    const pinned = Number.isInteger(asked) && asked >= 1 && asked < head ? asked : 0;
    const issued = yield* issueFrame(ctx, { draftId, identity, mode: "full", pin: pinned });
    if (script === undefined || issued === undefined) {
      return notFoundReply(ctx);
    }
    if (!ctx.isHead) {
      yield* auditView(ctx, identity, source, draftId, pinned === 0 ? head : pinned, "site");
    }
    const entry = asString(draft["entry"]) ?? DEFAULT_SITE_ENTRY;
    const frameNonce = tokenUrlsafe(16);
    const src = `${site}/c/${issued.token}/${encodePath(entry)}#n=${frameNonce}`;
    // A signed-in session uses its account id so `users/<me>/...` docs match the docs host's
    // `caller.principal`. A passive reader has no account session and keeps the lease key.
    const me =
      source === "session"
        ? (str(identity["accountId"]) ?? issued.lease.principalKey)
        : issued.lease.principalKey;
    const title = asString(draft["title"]) ?? ref;
    const scriptNonce = tokenUrlsafe(16);
    // The chrome only decides what to show. Every call it makes is judged again by the server.
    const grants = (yield* ctx.shared.store.listGrants(draftId)).map(asGrant);
    const role = draftRole(asIdentity(identity), draft, grants, ctx.shared.config.auth) ?? "viewer";
    const props: ViewerProps = {
      ref,
      title,
      type: row.artifactType,
      role,
      head,
      pinned,
      canEdit: canEdit(role),
      canComment: canComment(role),
      canInteract: canInteract(role),
      isOwner: isOwner(role),
      me,
      visibility: asString(draft["visibility"]) ?? "private",
    };
    const markup = yield* renderViewer(props);
    if (markup === undefined) {
      return notFoundReply(ctx);
    }
    // Only a real browser session may write. A passive reader has no token, so it only reads.
    const csrf = source === "session" ? (str(identity["csrf"]) ?? "") : "";
    const base = ctx.baseUrl;
    const page =
      `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
      `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">` +
      `<meta name="color-scheme" content="dark light">` +
      themeColors() +
      `<meta name="referrer" content="same-origin"><title>${escapeHtml(title)}</title>` +
      `<style>${fontFaces(base)}${DESIGN_SYSTEM_CSS}${VIEWER_CSS}</style>${markup.head}</head>` +
      `<body><div class="vw"><div id="pb-app">${markup.html}</div>` +
      `<script type="application/json" id="pb-state">${markup.state}</script>` +
      `<div class="vcanvas"><iframe id="pb-frame" src="${escapeHtml(src)}" sandbox="${FULL_SANDBOX}" ` +
      `allow="fullscreen" referrerpolicy="no-referrer" title="${escapeHtml(title)}" ` +
      `data-nonce="${escapeHtml(frameNonce)}" data-me="${escapeHtml(me)}" ` +
      `data-renew="${escapeHtml(renewUrl(ref, issued.lease.jti))}" ` +
      `data-ref="${escapeHtml(ref)}" data-jti="${escapeHtml(issued.lease.jti)}" ` +
      `data-csrf="${escapeHtml(csrf)}"></iframe></div>` +
      `<div id="pb-toast" role="status" hidden></div></div>` +
      `<script nonce="${scriptNonce}">${inlineScript(script)}</script></body></html>`;
    return html(200, page, { web: true, scriptNonce, frameSrc: site });
  });

/**
 * `GET /f/<ref>?frame-lease=renew&j=<jti>` with the `X-Pressbed-Frame: renew` header: the shell
 * page keeps its lease alive. Anything else is `undefined`, so the route goes on as before.
 */
export const renewFrameLease = (
  ctx: Ctx,
  ref: string,
): Effect.Effect<Reply | undefined, Early | StoreError> =>
  Effect.gen(function* () {
    const query = new URLSearchParams(ctx.query);
    if (query.get("frame-lease") !== "renew" || ctx.header("X-Pressbed-Frame") !== "renew") {
      return undefined;
    }
    const jti = query.get("j") ?? "";
    const found = yield* ctx.shared.store.resolveDraft(ref.toLowerCase());
    if (found === undefined || ctx.isHead) {
      return jsonError(404, "Not found.");
    }
    const fetchSite = ctx.header("Sec-Fetch-Site");
    if (fetchSite === "cross-site") {
      return jsonError(403, "Cross-site request.");
    }
    const draftId = String(found["draftId"]);
    const now = nowSeconds();
    const row = yield* artifactRowOf(ctx, draftId);
    if (!artifactLive(row, now) || row === undefined) {
      return jsonError(404, "Not found.");
    }
    // A passive Tailscale reader has no session: the header names them, but only on a same-origin
    // call that came through the trusted proxy listener.
    const passive =
      ctx.listener.name === "proxy" && ctx.fromLoopback && fetchSite === "same-origin";
    const { identity } = yield* draftViewer(ctx, found, passive);
    const lease =
      identity === undefined
        ? undefined
        : yield* renewLiveFrame(ctx, jti, found, identity, row, now);
    if (lease === undefined) {
      return jsonError(404, "Not found.");
    }
    return json(200, { ok: true, expiresAt: new Date(lease.exp * 1000).toISOString() });
  });
