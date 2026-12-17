/**
 * `GET /artifacts`: the artifact gallery page.
 *
 * The server draws the whole page from the caller's artifact list, and `gallery.js` adopts it in
 * the browser. A signed-in session may write (New, folders, archive). A passive Tailscale reader
 * sees the same page read-only. The script is inlined under a nonce, so it is never a `/_/` file.
 */
import { htmlEscape } from "@pressbed/ui/py";
import { Effect, Layer, Option, Result, Schema } from "effect";
import { HtmlServer } from "effect/ui/html";
import { runCapability, servedCapabilities } from "../../cartridges.ts";
import type { HostCaller } from "../../cartridges.ts";
import { DESIGN_SYSTEM_CSS } from "../../design-system/index.ts";
import { ensureAssets } from "../../http/artifact-site.ts";
import type { Ctx, Reply } from "../../http/context.ts";
import { brandOf, signInPage, webTheme } from "../../http/routes/auth.ts";
import { hostEnv } from "../../http/routes/artifacts.ts";
import { passiveKeyOf } from "../../http/frame-lease.ts";
import {
  asIdentity,
  notFoundReply,
  passiveTailscaleIdentity,
  relativeTarget,
  session as readSession,
  str,
  withRoles,
} from "../../http/session.ts";
import type { StoreError } from "../../store/errors.ts";
import { tokenUrlsafe } from "../../store/util.ts";
import { Browser } from "../../ui/browser.ts";
import { pageReply } from "../../ui/reply.ts";
import { paletteCss } from "../../ui/palettes.ts";
import { pathPrefix, THEME_COLORS } from "../../ui/model.ts";
import type { Theme } from "../../ui/model.ts";
import { themeOf } from "../../ui/session.ts";
import { findAssetUrl } from "../../web/assets.ts";
import { galleryScript } from "../registry.ts";
import { Gallery } from "./component.ts";
import { GALLERY_CSS } from "./css.ts";
import { GalleryWrite } from "./host.ts";
import type { AttentionState, GalleryProps, Item } from "./model.ts";

/** The most artifacts one page carries. The browser filters and pages this list itself. */
export const GALLERY_LIMIT = 500;

const ListOutput = Schema.Struct({
  artifacts: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      slug: Schema.NullOr(Schema.String),
      title: Schema.String,
      type: Schema.String,
      folder: Schema.NullOr(Schema.String),
      updatedAt: Schema.String,
      role: Schema.String,
    }),
  ),
});

const AttentionRow = Schema.Struct({ draft_id: Schema.String, agent: Schema.String });

const decodeList = Schema.decodeUnknownOption(ListOutput);
const decodeAttention = Schema.decodeUnknownOption(AttentionRow);

const ATTENTION_SQL =
  "SELECT draft_id, json_extract(body, '$.agent') AS agent FROM artifact_docs " +
  "WHERE substr(path, 1, 10) = '_comments/' AND json_extract(body, '$.agent') IN ('requested', 'failed') " +
  "AND COALESCE(json_extract(body, '$.resolved'), 0) = 0";

/** Who is asking: a session may write, a passive Tailscale reader only reads. */
interface Reader {
  readonly caller: HostCaller;
  readonly owner: string;
  readonly login: string;
  readonly csrf: string;
  readonly writable: boolean;
  readonly theme: Theme;
}

const textOf = (value: unknown): string => str(value) ?? "";

const readerOf = (ctx: Ctx): Effect.Effect<Reader | undefined, StoreError> =>
  Effect.gen(function* () {
    const read = yield* readSession(ctx);
    if (read !== undefined) {
      const keyed = yield* withRoles(ctx, read);
      const identity = asIdentity(keyed);
      const prefs = yield* ctx.shared.store.getPrefs(String(read["accountId"]));
      if (identity === null) {
        return undefined;
      }
      const name = textOf(read["accountName"]);
      return {
        caller: {
          identity: { ...identity, accountId: String(read["accountId"]) },
          thread: undefined,
          scope: undefined,
          boundDraftId: undefined,
        },
        owner: name,
        login: textOf(read["email"]) || textOf(read["login"]),
        csrf: textOf(read["csrf"]),
        writable: true,
        theme: themeOf(prefs["theme"] === undefined ? webTheme(ctx) : prefs["theme"]),
      };
    }
    const passive = passiveTailscaleIdentity(ctx);
    const key = passive === undefined ? undefined : passiveKeyOf(passive);
    const identity = asIdentity(passive);
    if (passive === undefined || identity === null || key === undefined) {
      return undefined;
    }
    return {
      caller: {
        identity: { ...identity, accountId: key },
        thread: undefined,
        scope: undefined,
        boundDraftId: undefined,
        passive: true,
      },
      owner: textOf(passive["accountName"]),
      login: textOf(passive["login"]),
      csrf: "",
      writable: false,
      theme: themeOf(webTheme(ctx)),
    };
  });

/** The caller's artifacts. A refusal or a fault is an empty library, never a broken page. */
const listOf = (ctx: Ctx, caller: HostCaller): Effect.Effect<Item[]> =>
  Effect.gen(function* () {
    const capability = servedCapabilities().find(
      (candidate) => candidate.contract.name === "artifact_list",
    );
    if (capability === undefined) {
      return [];
    }
    const ran = yield* Effect.result(runCapability(hostEnv(ctx), caller, capability, {}));
    if (Result.isFailure(ran)) {
      return [];
    }
    const decoded = decodeList(ran.success);
    if (Option.isNone(decoded)) {
      return [];
    }
    const states = yield* attentionOf(ctx);
    return decoded.value.artifacts.slice(0, GALLERY_LIMIT).map((artifact): Item => ({
      id: artifact.id,
      ref: artifact.slug ?? artifact.id,
      title: artifact.title,
      type: artifact.type,
      folder: artifact.folder,
      updatedAt: artifact.updatedAt,
      role: artifact.role,
      attention: states.get(artifact.id) ?? "",
    }));
  });

/** The artifacts with a comment that waits on the agent. A failed run outranks a request. */
const attentionOf = (ctx: Ctx): Effect.Effect<ReadonlyMap<string, AttentionState>> =>
  Effect.gen(function* () {
    const rows = yield* Effect.result(
      ctx.shared.store.db.all<Record<string, unknown>>(ATTENTION_SQL, []),
    );
    const found = new Map<string, AttentionState>();
    if (Result.isFailure(rows)) {
      return found;
    }
    for (const row of rows.success) {
      const decoded = decodeAttention(row);
      if (Option.isNone(decoded)) {
        continue;
      }
      const { draft_id: id, agent } = decoded.value;
      if (agent === "failed" || (agent === "requested" && found.get(id) !== "failed")) {
        found.set(id, agent);
      }
    }
    return found;
  });

const themeColorMeta = (theme: Theme): string =>
  `<meta name="theme-color" media="(prefers-color-scheme: light)" content="${theme === "system" ? THEME_COLORS.light : THEME_COLORS[theme]}">` +
  `<meta name="theme-color" media="(prefers-color-scheme: dark)" content="${theme === "system" ? THEME_COLORS.dark : THEME_COLORS[theme]}">`;

/** Geist faces from the hashed assets. A missing asset falls back to system fonts. */
const fontFaces = (baseUrl: string): string => {
  let faces = "";
  for (const [family, name] of [
    ["Geist", "geist-sans.woff2"],
    ["Geist Mono", "geist-mono.woff2"],
  ] as const) {
    const url = findAssetUrl(baseUrl, name);
    if (url === undefined) continue;
    faces +=
      `@font-face{font-family:"${family}";src:url("${htmlEscape(url)}") format("woff2");` +
      "font-weight:100 900;font-style:normal;font-display:swap}";
  }
  return faces;
};

/** A script body that cannot end its own element. */
const inlineScript = (bytes: Uint8Array): string =>
  new TextDecoder().decode(bytes).replaceAll("</script", "<\\/script");

const attrs = (text: string): string => (text === "" ? "" : ` ${text}`);

interface Parts {
  readonly html: string;
  readonly head: string;
  readonly htmlAttributes: string;
  readonly bodyAttributes: string;
  readonly state: string;
}

const documentOf = (
  parts: Parts,
  options: {
    readonly theme: Theme;
    readonly baseUrl: string;
    readonly siteTitle: string;
    readonly palette: string;
    readonly nonce: string;
    readonly script: Uint8Array;
  },
): string => {
  const { theme, baseUrl } = options;
  const dataTheme = theme === "system" ? "" : ` data-theme="${theme}"`;
  const title = options.siteTitle === "" ? "Pressbed" : options.siteTitle;
  return (
    `<!doctype html><html lang="en"${dataTheme}${attrs(parts.htmlAttributes)}><head>` +
    '<meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
    `<meta name="color-scheme" content="${theme === "system" ? "light dark" : theme}">` +
    themeColorMeta(theme) +
    '<link rel="icon" href="data:,">' +
    `<title>Artifacts · ${htmlEscape(title)}</title>` +
    `<style>${fontFaces(baseUrl)}${DESIGN_SYSTEM_CSS}${GALLERY_CSS}${paletteCss(options.palette)}</style>` +
    `${parts.head}</head><body${attrs(parts.bodyAttributes)}>` +
    `<div id="pb-app">${parts.html}</div>` +
    `<script type="application/json" id="pb-state" data-prefix="${htmlEscape(pathPrefix(baseUrl))}">${parts.state}</script>` +
    `<script nonce="${htmlEscape(options.nonce)}">${inlineScript(options.script)}</script>` +
    "</body></html>"
  );
};

/** The gallery page for the reader behind this request. */
export const galleryPage = (ctx: Ctx): Effect.Effect<Reply, StoreError> =>
  Effect.gen(function* () {
    const reader = yield* readerOf(ctx);
    if (reader === undefined) {
      return yield* signInPage(ctx, relativeTarget(ctx));
    }
    if (!(yield* ensureAssets)) {
      return notFoundReply(ctx);
    }
    const script = galleryScript();
    if (script === undefined) {
      return notFoundReply(ctx);
    }
    const items = yield* listOf(ctx, reader.caller);
    const props: GalleryProps = {
      baseUrl: ctx.baseUrl,
      csrf: reader.csrf,
      theme: reader.theme,
      owner: reader.owner,
      login: reader.login,
      writable: reader.writable,
      items,
    };
    const nonce = tokenUrlsafe(16);
    const rendered = yield* HtmlServer.renderToHtml(Gallery, props, { includeProps: true }).pipe(
      Effect.provide(Layer.mergeAll(Browser.layerServer, GalleryWrite.layerServer)),
    );
    if (rendered.failures.length > 0) {
      return pageReply(500, undefined);
    }
    const brand = brandOf(ctx);
    const page = documentOf(
      { ...rendered, state: HtmlServer.serializeState(rendered.state) },
      {
        theme: reader.theme,
        baseUrl: ctx.baseUrl,
        siteTitle: brand.siteTitle,
        palette: brand.palette,
        nonce,
        script,
      },
    );
    return pageReply(200, page, { web: true, scriptNonce: nonce });
  });
