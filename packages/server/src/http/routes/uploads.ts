/**
 * `POST /api/check` and `POST /api/uploads`: port of `handle_check`, the upload half of `do_POST`,
 * `_extract_upload_pages` and `upload_sharing` in `tailplan_server.py`.
 *
 * Each handler is `(ctx) => Effect<Reply, Early | StoreError>`. A refusal that Python sends with
 * `send_json` and `return` fails with `Early` here. The `except` chain at the end of `do_POST`
 * becomes a map from the typed store errors to the same replies.
 *
 * Helpers that Python gets from its own modules and that core, themes or ui do not export are
 * local: `normalizeSlug`, `uploadMetadata`, `bundlePages` (core `uiBundlePages` drops the bundle
 * metadata), `renderContent` (the Python type checks on the render options) and `keyErrorText`.
 */
import { randomBytes } from "node:crypto";
import { Data, Effect, Option, Predicate } from "effect";
import { HtmlValidator, Schemas } from "@pressbed/core";
import { isLayout, LAYOUT_IDS, MODES, render, ThemeError } from "@pressbed/themes";
import {
  bundle,
  Contract,
  extractStampVersion,
  HtmlParser,
  isNewerUiVersion,
  isOptedIn,
} from "@pressbed/ui";
import type { BundleMeta } from "@pressbed/ui";
import { pyStrip } from "@pressbed/ui/py";
import { uiAuditFields } from "@pressbed/core/audit";
import { extractMarkdownHero } from "@pressbed/core/hero-image";
import type { StoreError } from "../../store/errors.ts";
import { normalizeTagList } from "../../store/drafts.ts";
import { VISIBILITY_RANK, draftWorkspace, effectiveVisibility } from "../../store/rbac.ts";
import { publishWorkspaces, workspaceAllowed } from "../../store/rbac.ts";
import type { Identity } from "../../store/rbac.ts";
import type { PageInput } from "../../store/upsert.ts";
import { cleanText } from "../../store/util.ts";
import type { Doc } from "../../store/util.ts";
import { readLargeJsonBody } from "../body.ts";
import { stop } from "../context.ts";
import type { Ctx, Early, Reply } from "../context.ts";
import {
  failJson,
  json,
  jsonError,
  rateLimited,
  storageUnavailable,
  unauthorized,
} from "../reply.ts";
import { DRAFT_ID_RE, SANDBOX_LIMITS, WORKSPACE_RE, uploadGrants } from "../security.ts";
import type { UploadGrant } from "../security.ts";
import { apiIdentity, auditEvent, withRoles } from "../session.ts";

const { IDEMPOTENCY_KEY_RE, MAX_HTML_BYTES, MAX_PAGES_PER_UPLOAD, pagePathProblem, slugProblem } =
  Schemas;

/** A `TypeError`, `UnicodeEncodeError` or stray `ValueError`: the reply is 400 "Upload metadata is invalid." */
export class MetadataInvalid extends Data.TaggedError("MetadataInvalid")<{}> {}

const own = (payload: Doc, key: string): boolean => Object.hasOwn(payload, key);

/** A value no option accepts, so the themes layer fails it at the step Python would. */
const INVALID = "\u0000invalid";

// --- Small Python ports ------------------------------------------------------------------------

/** `normalize_slug`: stripped and lower case; `""` for a value that is not text. */
const normalizeSlug = (value: unknown): string | undefined => {
  if (value === null || value === undefined) {
    return undefined;
  }
  return Predicate.isString(value) ? pyStrip(value).toLowerCase() : "";
};

/** `value.encode("utf-8")` fails on a lone surrogate. */
const hasLoneSurrogate = (text: string): boolean => /\p{Surrogate}/u.test(text);

/** `clean_text`, including its `UnicodeEncodeError` on a lone surrogate. */
const cleanStrict = (value: unknown, limit = 255): Effect.Effect<string | null, MetadataInvalid> =>
  Predicate.isString(value) && hasLoneSurrogate(value)
    ? Effect.fail(new MetadataInvalid())
    : Effect.succeed(cleanText(value, limit) ?? null);

const METADATA_FIELDS: ReadonlyArray<readonly [string, number]> = [
  ["repoOrg", 255],
  ["repoName", 255],
  ["repoHost", 255],
  ["gitBranch", 255],
  ["gitCommitSha", 255],
  ["gitCommitSubject", 1000],
  ["ciRunUrl", 2048],
  ["ciActor", 255],
  ["ciProvider", 255],
  ["cliVersion", 255],
];

/** `upload_metadata`: the known fields, cleaned. Anything but an object is a `TypeError`. */
const uploadMetadata = (value: unknown): Effect.Effect<Doc, MetadataInvalid> =>
  Effect.gen(function* () {
    if (!Predicate.isObject(value) || Array.isArray(value)) {
      return yield* new MetadataInvalid();
    }
    const fields = value as Doc;
    const result: Doc = {};
    for (const [field, limit] of METADATA_FIELDS) {
      result[field] = yield* cleanStrict(fields[field], limit);
    }
    result["gitDirty"] = typeof fields["gitDirty"] === "boolean" ? fields["gitDirty"] : null;
    return result;
  });

/** Python `repr(str)`, for the `KeyError` text. */
const pyStrRepr = (text: string): string => {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'";
  let out = "";
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (char === "\\") out += "\\\\";
    else if (char === quote) out += `\\${char}`;
    else if (char === "\n") out += "\\n";
    else if (char === "\r") out += "\\r";
    else if (char === "\t") out += "\\t";
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, "0")}`;
    else out += char;
  }
  return quote + out + quote;
};

/** `str(KeyError(message)).strip("'")`. */
const keyErrorText = (message: string): string => pyStrRepr(message).replace(/^'+|'+$/g, "");

// --- Pages -------------------------------------------------------------------------------------

/** One string option: its default when absent, the marker for a value that is not text. */
const textOption = (payload: Doc, key: string, fallback: string): string => {
  if (!own(payload, key)) {
    return fallback;
  }
  const value = payload[key];
  return Predicate.isString(value) ? value : INVALID;
};

/** An option where `null` means unset (`typography`, `mode`). */
const optionalOption = (payload: Doc, key: string): string | undefined => {
  const value = payload[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  return Predicate.isString(value) ? value : INVALID;
};

interface SavedDesign {
  readonly pack: Contract.PackId;
  readonly archetype?: Contract.ArchetypeId | undefined;
  readonly hasPackField?: boolean | undefined;
}

/** `tailplan_themes.render` with its Python type checks, in Python's order. */
const renderContent = (payload: Doc, savedDesign?: SavedDesign) =>
  Effect.gen(function* () {
    const content = payload["content"];
    const format = textOption(payload, "format", "markdown");
    const filename = textOption(payload, "filename", "document.md");
    const theme = textOption(payload, "theme", "auto");
    const hasDocumentType = own(payload, "documentType") && payload["documentType"] !== undefined;
    const documentType = textOption(payload, "documentType", "document");
    const layout = textOption(payload, "layout", "reading");
    if (!Predicate.isString(content) || pyStrip(content) === "") {
      return yield* new ThemeError({ message: "Content must be a nonempty string" });
    }
    if (format !== "markdown" && format !== "text") {
      return yield* new ThemeError({ message: "Format must be markdown or text" });
    }
    if (!isLayout(layout)) {
      return yield* new ThemeError({
        message: "Unknown layout. Supported layouts: " + LAYOUT_IDS.join(", "),
      });
    }
    if (layout === "brief" && format !== "markdown") {
      return yield* new ThemeError({ message: "The brief layout requires Markdown content" });
    }
    if (filename === INVALID) {
      return yield* new ThemeError({ message: "Filename must be a string" });
    }
    const badTarget = theme === INVALID || documentType === INVALID;
    return yield* render(content, {
      format,
      filename,
      theme: theme === INVALID ? "auto" : theme,
      documentType: badTarget ? INVALID : hasDocumentType ? documentType : undefined,
      layout,
      typography: optionalOption(payload, "typography"),
      mode: optionalOption(payload, "mode"),
      pack: optionalOption(payload, "pack"),
      archetype: optionalOption(payload, "archetype"),
      savedDesign,
    });
  });

const THEME_OPTION_KEYS = ["theme", "documentType", "layout", "format", "typography", "mode"];
const HTML_ONLY_THEME_OPTION_KEYS = ["theme", "documentType", "layout", "format", "typography"];

interface HtmlDesignOverride {
  readonly pack?: Contract.PackId | undefined;
  readonly archetype?: Contract.ArchetypeId | undefined;
  readonly mode?: Contract.DesignMode | undefined;
}

const extractHtmlDesignOverride = (
  payload: Doc,
): Effect.Effect<HtmlDesignOverride | undefined, ThemeError> =>
  Effect.gen(function* () {
    const rawPack = optionalOption(payload, "pack");
    const rawArchetype = optionalOption(payload, "archetype");
    const rawMode = optionalOption(payload, "mode");
    if (rawPack === undefined && rawArchetype === undefined) {
      return undefined;
    }
    if (rawPack !== undefined && !Contract.isPackId(rawPack)) {
      return yield* new ThemeError({
        message: `Unknown pack: ${rawPack}. Supported packs: ${Contract.PACK_IDS.join(", ")}`,
      });
    }
    if (rawArchetype !== undefined && !Contract.isArchetypeId(rawArchetype)) {
      return yield* new ThemeError({
        message: `Unknown archetype: ${rawArchetype}. Supported archetypes: ${Contract.ARCHETYPE_IDS.join(", ")}`,
      });
    }
    if (rawMode !== undefined && !MODES.some((known) => known === rawMode)) {
      return yield* new ThemeError({ message: "Mode must be auto, light, or dark" });
    }
    return {
      ...(rawPack !== undefined && Contract.isPackId(rawPack) ? { pack: rawPack } : {}),
      ...(rawArchetype !== undefined && Contract.isArchetypeId(rawArchetype)
        ? { archetype: rawArchetype }
        : {}),
      ...(rawMode === "auto" || rawMode === "light" || rawMode === "dark" ? { mode: rawMode } : {}),
    };
  });

const mergeDesignMetaContent = (existing: string, override: HtmlDesignOverride): string => {
  const parts = existing
    .trim()
    .split(/[\s;,]+/u)
    .filter((part) => part !== "" && part !== "1" && part !== "0" && part !== "false");
  const kept: Array<string> = ["1"];
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const key = part.slice(0, eq).toLowerCase();
    if (key === "pack" && override.pack !== undefined) continue;
    if (key === "archetype" && override.archetype !== undefined) continue;
    if (key === "mode" && override.mode !== undefined) continue;
    if ((key === "theme" || key === "surface") && override.pack !== undefined) continue;
    kept.push(part);
  }
  if (override.pack !== undefined) kept.push(`pack=${override.pack}`);
  if (override.archetype !== undefined) kept.push(`archetype=${override.archetype}`);
  if (override.mode !== undefined) kept.push(`mode=${override.mode}`);
  return kept.join(" ");
};

const CONFLICTING_ROOT_ATTR_RE =
  /\s+data-ui-(?:pack|archetype|mode|theme|surface)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?/giu;

const stripConflictingRootAttrs = (tagText: string, override: HtmlDesignOverride): string =>
  tagText.replace(CONFLICTING_ROOT_ATTR_RE, (match) => {
    const lower = match.toLowerCase();
    if (lower.includes("data-ui-pack") && override.pack !== undefined) return "";
    if (lower.includes("data-ui-archetype") && override.archetype !== undefined) return "";
    if (lower.includes("data-ui-mode") && override.mode !== undefined) return "";
    if (
      (lower.includes("data-ui-theme") || lower.includes("data-ui-surface")) &&
      override.pack !== undefined
    ) {
      return "";
    }
    return match;
  });

interface SpanEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

class DesignOverrideLocator extends HtmlParser {
  htmlTag: { readonly start: number; readonly end: number; readonly raw: string } | undefined;
  headTagEnd: number | undefined;
  uiMetaTag: { readonly start: number; readonly end: number; readonly content: string } | undefined;

  constructor() {
    super({ convertCharrefs: true });
  }

  private record(tag: string, attrs: ReadonlyArray<readonly [string, string | undefined]>): void {
    const raw = this.getStartTagText();
    if (raw === undefined) return;
    const start = this.tokenStart;
    const end = start + raw.length;
    if (tag === "html" && this.htmlTag === undefined) {
      this.htmlTag = { start, end, raw };
      return;
    }
    if (tag === "head" && this.headTagEnd === undefined) {
      this.headTagEnd = end;
      return;
    }
    if (tag === "meta" && this.uiMetaTag === undefined) {
      const nameAttr =
        attrs
          .find(([k]) => k === "name")?.[1]
          ?.trim()
          .toLowerCase() ?? "";
      if (nameAttr === "pressbed-ui" || nameAttr === "tailplan-ui") {
        const content = attrs.find(([k]) => k === "content")?.[1] ?? "1";
        this.uiMetaTag = { start, end, content };
      }
    }
  }

  override handleStartTag(
    tag: string,
    attrs: ReadonlyArray<readonly [string, string | undefined]>,
  ): void {
    this.record(tag, attrs);
  }

  override handleStartEndTag(
    tag: string,
    attrs: ReadonlyArray<readonly [string, string | undefined]>,
  ): void {
    this.record(tag, attrs);
  }
}

const applyHtmlDesignOverride = (doc: string, override: HtmlDesignOverride): string => {
  const locator = new DesignOverrideLocator();
  locator.feed(doc);
  locator.close();

  const edits: Array<SpanEdit> = [];
  if (locator.htmlTag !== undefined) {
    const cleaned = stripConflictingRootAttrs(locator.htmlTag.raw, override);
    if (cleaned !== locator.htmlTag.raw) {
      edits.push({ start: locator.htmlTag.start, end: locator.htmlTag.end, replacement: cleaned });
    }
  }
  if (locator.uiMetaTag !== undefined) {
    const merged = mergeDesignMetaContent(locator.uiMetaTag.content, override);
    edits.push({
      start: locator.uiMetaTag.start,
      end: locator.uiMetaTag.end,
      replacement: `<meta name="pressbed-ui" content="${merged}">`,
    });
  } else {
    const tag = `<meta name="pressbed-ui" content="${mergeDesignMetaContent("1", override)}">`;
    if (locator.headTagEnd !== undefined) {
      edits.push({ start: locator.headTagEnd, end: locator.headTagEnd, replacement: `\n${tag}` });
    } else {
      edits.push({ start: 0, end: 0, replacement: `${tag}\n` });
    }
  }

  edits.sort((a, b) => b.start - a.start || b.end - a.end);
  let out = doc;
  for (const edit of edits) {
    out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
  }
  return out;
};

interface Extracted {
  readonly pages: ReadonlyArray<unknown>;
  readonly theme: Doc | undefined;
  readonly designOverride?: HtmlDesignOverride | undefined;
}

/** `_extract_upload_pages`. A `ValueError` of Python is a `ThemeError` here. */
const extractUploadPages = (
  payload: Doc,
  savedDesign?: SavedDesign,
): Effect.Effect<Extracted, ThemeError> =>
  Effect.gen(function* () {
    if (own(payload, "content")) {
      if (own(payload, "html") || own(payload, "files")) {
        return yield* new ThemeError({ message: "Send content, html, or files, not multiple." });
      }
      const { doc, frozen } = yield* renderContent(payload, savedDesign);
      return { pages: [{ path: "index.html", html: doc }], theme: frozen };
    }
    const designOverride = yield* extractHtmlDesignOverride(payload);
    const forbiddenKeys =
      designOverride !== undefined ? HTML_ONLY_THEME_OPTION_KEYS : THEME_OPTION_KEYS;
    if (forbiddenKeys.some((key) => own(payload, key))) {
      return yield* new ThemeError({ message: "Theme options require Markdown or text content" });
    }
    if (own(payload, "files")) {
      if (own(payload, "html")) {
        return yield* new ThemeError({ message: "Send html or files, not both." });
      }
      const files = payload["files"];
      if (!Array.isArray(files)) {
        return yield* new ThemeError({ message: "files must be a list." });
      }
      const pages = (files as ReadonlyArray<unknown>).map((item) =>
        Predicate.isObject(item) && !Array.isArray(item)
          ? { path: (item as Doc)["path"] ?? null, html: (item as Doc)["html"] ?? null }
          : item,
      );
      return { pages, theme: undefined, designOverride };
    }
    return {
      pages: [{ path: "index.html", html: payload["html"] ?? null }],
      theme: undefined,
      designOverride,
    };
  });

const optedIn = Option.liftThrowable(isOptedIn);

/** `ui_bundle_pages`: the pages and the bundle metadata of the index page, or of the first one. */
const bundlePages = (
  pages: ReadonlyArray<unknown>,
  designOverride?: HtmlDesignOverride | undefined,
): { readonly pages: ReadonlyArray<unknown>; readonly meta: BundleMeta | undefined } => {
  let chosen: BundleMeta | undefined;
  const out = pages.map((entry) => {
    if (!Predicate.isObject(entry) || Array.isArray(entry)) {
      return entry;
    }
    const rawDoc = (entry as Doc)["html"];
    if (!Predicate.isString(rawDoc) || hasLoneSurrogate(rawDoc)) {
      return entry;
    }
    const doc =
      designOverride !== undefined ? applyHtmlDesignOverride(rawDoc, designOverride) : rawDoc;
    if (designOverride === undefined && !Option.getOrElse(optedIn(doc), () => false)) {
      return entry;
    }
    if (designOverride === undefined) {
      const stamped = extractStampVersion(doc);
      if (stamped !== undefined && isNewerUiVersion(stamped)) return entry;
    }
    const [bundled, meta] = bundle(doc, "standalone");
    const next: Doc = { ...(entry as Doc), html: bundled };
    if (chosen === undefined || next["path"] === "index.html") {
      chosen = meta;
    }
    return next;
  });
  return { pages: out, meta: chosen };
};

const validate = (pages: ReadonlyArray<unknown>) =>
  HtmlValidator.validateUpload(pages, { pagePathProblem });

// --- Identity and limits -----------------------------------------------------------------------

/** The Bearer identity, else the anonymous one when the server allows it. 503 when storage fails. */
const callerIdentity = (ctx: Ctx, anonymous: Doc): Effect.Effect<Doc, Early | StoreError> =>
  Effect.gen(function* () {
    const found = yield* apiIdentity(ctx).pipe(
      Effect.catchTag("StorageError", () => stop(storageUnavailable())),
      Effect.catchTag("PermissionDenied", (denied) => stop(jsonError(403, denied.message))),
    );
    if (found !== undefined) {
      return found;
    }
    if (ctx.shared.config.allowAnonymousUploads && !ctx.header("Authorization")) {
      return anonymous;
    }
    return yield* stop(unauthorized());
  });

/** `rate_allowed`: count the request, or end the route with 429 and `Retry-After`. */
const rateAllowed = (ctx: Ctx, key: string, maximum: number): Effect.Effect<void, Early> =>
  Effect.flatMap(ctx.shared.rateLimiter.allow(key, maximum, 60), (wait) =>
    wait === 0 ? Effect.void : stop(rateLimited(wait)),
  );

// --- POST /api/check ---------------------------------------------------------------------------

export const handleCheck = (ctx: Ctx): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const { config, store } = ctx.shared;
    const identity = yield* callerIdentity(ctx, {
      accountId: "anonymous",
      accountName: "Anonymous",
      apiKeyId: "anonymous",
      apiKeyName: "Anonymous",
    });
    const accountId = String(identity["accountId"]);
    const keyId = String(identity["apiKeyId"]);
    yield* rateAllowed(ctx, "check-ip:" + ctx.sourceIp, config.uploadIpLimit);
    yield* rateAllowed(ctx, "check-key:" + keyId, config.uploadKeyLimit);
    const payload = yield* readLargeJsonBody(ctx, { allowEmpty: true });
    const report: Doc = {
      ok: true,
      account: {
        id: identity["accountId"],
        name: "accountName" in identity ? identity["accountName"] : identity["accountId"],
        apiKeyName: "apiKeyName" in identity ? identity["apiKeyName"] : identity["apiKeyId"],
      },
      flags: [],
      limits: { maxBytes: MAX_HTML_BYTES, maxPages: MAX_PAGES_PER_UPLOAD },
      capabilities: {
        inlineScripts: accountId !== "anonymous",
        multiPage: MAX_PAGES_PER_UPLOAD > 1,
        customUrls: accountId !== "anonymous",
        externalAssets: "https images, video, audio, fonts, and stylesheets",
        blockedInSandbox: SANDBOX_LIMITS,
      },
    };
    if (["html", "files", "content"].some((key) => own(payload, key))) {
      const checked = yield* Effect.gen(function* () {
        const extracted = yield* extractUploadPages(payload);
        const pages = own(payload, "content")
          ? extracted.pages
          : bundlePages(extracted.pages, extracted.designOverride).pages;
        return validate(pages);
      }).pipe(
        Effect.map(Option.some),
        Effect.catchTag("ThemeError", (problem) =>
          Effect.sync(() => {
            report["ok"] = false;
            report["issues"] = [
              { level: "error", code: "invalid-input", message: problem.message, count: 1 },
            ];
            report["errors"] = [problem.message];
            report["warnings"] = [];
            return Option.none<ReturnType<typeof validate>>();
          }),
        ),
      );
      if (Option.isSome(checked)) {
        const validation = checked.value;
        report["ok"] = validation.ok;
        report["totalBytes"] = validation.totalBytes;
        report["pages"] = validation.pages.map((page) => ({
          path: page.path,
          bytes: page.bytes,
          title: page.title,
          hasScripts: page.hasScripts,
        }));
        report["issues"] = validation.issues;
        report["errors"] = validation.errors;
        report["warnings"] = validation.warnings;
      }
    }
    if (own(payload, "slug") && payload["slug"] !== null) {
      const slugValue = normalizeSlug(payload["slug"]) ?? "";
      const status: Doc =
        accountId === "anonymous"
          ? {
              slug: slugValue,
              status: "unavailable",
              message: "Custom URLs require an authenticated account.",
            }
          : yield* store.slugStatus(slugValue, accountId);
      report["slug"] = status;
      if (status["status"] === "unavailable" || status["status"] === "taken") {
        report["ok"] = false;
      }
    }
    return json(200, report);
  }).pipe(Effect.catchTag("StorageError", () => Effect.succeed(storageUnavailable())));

// --- upload_sharing ----------------------------------------------------------------------------

export interface Sharing {
  workspace?: string;
  visibility?: string;
  grants?: ReadonlyArray<UploadGrant>;
  defaultWorkspace?: string;
}

const present = (value: unknown): boolean => value !== undefined && value !== null;

/** `upload_sharing`: check the workspace, visibility and grants. A refusal fails with `Early`. */
export const uploadSharing = (
  ctx: Ctx,
  identity: Doc,
  payload: Doc,
  roles: Doc,
  creatingNew: boolean,
  existing?: Doc,
): Effect.Effect<Sharing, Early | MetadataInvalid> =>
  Effect.gen(function* () {
    const auth = ctx.shared.config.auth;
    const anonymous = identity["accountId"] === "anonymous";
    const raw: Doc = {};
    for (const field of ["workspace", "visibility", "grants"]) {
      if (!present(payload[field])) {
        continue;
      }
      if (anonymous) {
        return yield* failJson(403, "Sharing options require an authenticated account.");
      }
      raw[field] = payload[field];
    }
    const sharing: Sharing = {};
    const visibility = raw["visibility"];
    if (present(visibility)) {
      if (typeof visibility === "object") {
        // An unhashable value is a `TypeError` in Python.
        return yield* new MetadataInvalid();
      }
      if (!Predicate.isString(visibility) || !Object.hasOwn(VISIBILITY_RANK, visibility)) {
        return yield* failJson(
          422,
          "visibility must be private, workspace, authenticated, or link.",
        );
      }
      if ((VISIBILITY_RANK[visibility] ?? 0) > (VISIBILITY_RANK[auth.maxVisibility] ?? 0)) {
        return yield* failJson(
          422,
          `visibility exceeds the server maximum (${auth.maxVisibility}).`,
        );
      }
    }
    // Keep Python's key order: workspace, visibility, grants, then defaultWorkspace.
    const workspace = raw["workspace"];
    const rolesDefault = roles["defaultWorkspace"];
    const preferred =
      Predicate.isString(rolesDefault) && rolesDefault !== ""
        ? rolesDefault
        : auth.policy.defaultWorkspace;
    if (present(workspace)) {
      if (!Predicate.isString(workspace) || !WORKSPACE_RE.test(workspace)) {
        return yield* failJson(422, "workspace must be a lowercase workspace name.");
      }
      // With no policy, /api/me lists the default workspace, so a named upload there works too.
      const openDefault = !auth.policy.configured && workspace === preferred;
      if (!(openDefault || workspaceAllowed(roles as Identity, workspace, auth.policy))) {
        return yield* failJson(403, "You cannot publish to that workspace.");
      }
      sharing.workspace = workspace;
    }
    if (typeof visibility === "string") {
      sharing.visibility = visibility;
    }
    if ("grants" in raw) {
      sharing.grants = [];
    }
    if (!present(workspace) && creatingNew) {
      let defaultWs = preferred;
      if (auth.policy.configured && !anonymous) {
        // Use the first workspace that /api/me and /connect show when the default is read-only.
        defaultWs = publishWorkspaces(roles as Identity, auth)[0] ?? defaultWs;
        if (!workspaceAllowed(roles as Identity, defaultWs, auth.policy)) {
          return yield* failJson(403, "You cannot publish to that workspace.");
        }
      }
      sharing.defaultWorkspace = defaultWs;
    }
    if ("grants" in raw) {
      const grants = uploadGrants(raw["grants"]);
      if (!grants.ok) {
        return yield* failJson(422, grants.error);
      }
      sharing.grants = grants.grants;
    }
    const target =
      sharing.workspace ??
      sharing.defaultWorkspace ??
      (existing ? draftWorkspace(existing, auth) : preferred);
    if (auth.policy.privateWorkspace(target)) {
      if (
        existing &&
        ctx.shared.publicShare &&
        !auth.policy.privateWorkspace(draftWorkspace(existing, auth)) &&
        (yield* ctx.shared.publicShare.listForDraft(String(existing["draftId"]))).length > 0
      ) {
        return yield* failJson(422, "Revoke internet links before moving this draft.");
      }
      if (
        (sharing.visibility !== undefined && sharing.visibility !== "private") ||
        sharing.grants?.length
      ) {
        return yield* failJson(
          422,
          "Personal workspaces only accept private drafts without grants.",
        );
      }
      sharing.visibility = "private";
    }
    return sharing;
  });

// --- POST /api/uploads -------------------------------------------------------------------------

const upload = (ctx: Ctx, identity: Doc) =>
  Effect.gen(function* () {
    const { config, store } = ctx.shared;
    const auth = config.auth;
    const accountId = String(identity["accountId"]);
    const payload = yield* readLargeJsonBody(ctx);
    let savedDesign: SavedDesign | undefined;
    if (own(payload, "content")) {
      const candidateDraftId = payload["draftId"];
      const candidateSlug = own(payload, "slug") ? normalizeSlug(payload["slug"]) : undefined;
      const lookupRef =
        Predicate.isString(candidateDraftId) && DRAFT_ID_RE.test(candidateDraftId)
          ? candidateDraftId
          : candidateSlug !== undefined && slugProblem(candidateSlug) === undefined
            ? candidateSlug
            : undefined;
      if (lookupRef !== undefined) {
        const detail = yield* store
          .draftDetail(accountId, lookupRef, ctx.baseUrl)
          .pipe(Effect.catchTag("NotFoundError", () => Effect.succeed(undefined)));
        if (detail !== undefined) {
          const versions = detail["versions"];
          const latest = Array.isArray(versions) ? (versions[0] as Doc | undefined) : undefined;
          const savedTheme =
            latest !== undefined && Predicate.isObject(latest["theme"])
              ? (latest["theme"] as Doc)
              : undefined;
          const rawPack = savedTheme?.["pack"] ?? savedTheme?.["id"];
          const savedArchetype = savedTheme?.["archetype"];
          if (Predicate.isString(rawPack) && Contract.isPackId(rawPack)) {
            savedDesign = {
              pack: rawPack,
              hasPackField: Predicate.isString(savedTheme?.["pack"]),
              ...(Predicate.isString(savedArchetype) && Contract.isArchetypeId(savedArchetype)
                ? { archetype: savedArchetype }
                : {}),
            };
          }
        }
      }
    }
    const extracted = yield* extractUploadPages(payload, savedDesign).pipe(
      Effect.catchTag("ThemeError", (error) => failJson(422, error.message)),
    );
    const withContent = own(payload, "content");
    const bundled = withContent
      ? undefined
      : bundlePages(extracted.pages, extracted.designOverride);
    const pages = bundled?.pages ?? extracted.pages;
    const validation = validate(pages);
    if (!validation.ok) {
      return yield* stop(
        json(422, {
          ok: false,
          errors: validation.errors,
          warnings: validation.warnings,
          issues: validation.issues,
        }),
      );
    }
    const slug = own(payload, "slug") ? normalizeSlug(payload["slug"]) : undefined;
    if (slug !== undefined) {
      if (accountId === "anonymous") {
        return yield* failJson(403, "Custom URLs require an authenticated account.");
      }
      const problem = slugProblem(slug);
      if (problem !== undefined) {
        return yield* failJson(422, problem);
      }
    }
    const filename = payload["filename"] ?? null;
    const draftId = payload["draftId"] ?? null;
    if (filename !== null && !Predicate.isString(filename)) {
      return yield* failJson(400, "filename must be a string.");
    }
    if (Predicate.isString(filename) && hasLoneSurrogate(filename)) {
      return yield* failJson(400, "filename contains invalid Unicode.");
    }
    if (draftId !== null && (!Predicate.isString(draftId) || !DRAFT_ID_RE.test(draftId))) {
      return yield* failJson(400, "draftId is invalid.");
    }
    const roles = yield* withRoles(ctx, identity);
    if (roles === undefined) return yield* stop(unauthorized());
    const ref = draftId ?? slug;
    // Read only the caller's own draft: another owner's must look exactly like a missing one.
    const existing =
      ref === undefined ? undefined : yield* store.resolveDraft(ref, { owner: accountId });
    const creatingNew = draftId === null && existing === undefined;
    const sharing = yield* uploadSharing(ctx, identity, payload, roles, creatingNew, existing);
    const requestKey = ctx.header("Idempotency-Key") ?? null;
    if (requestKey !== null && !IDEMPOTENCY_KEY_RE.test(requestKey)) {
      return yield* failJson(400, "Idempotency-Key is invalid.");
    }
    let tags: ReadonlyArray<string> | null = null;
    if (present(payload["tags"])) {
      tags = yield* normalizeTagList(payload["tags"]).pipe(
        Effect.catchTag("InvalidInput", (error) => failJson(422, error.message)),
      );
    }
    let favorite: boolean | null = null;
    if (present(payload["favorite"])) {
      if (typeof payload["favorite"] !== "boolean") {
        return yield* failJson(400, "favorite must be true or false.");
      }
      favorite = payload["favorite"];
    }
    const checked = pages as ReadonlyArray<PageInput>;
    const indexHtml = checked.find((page) => page.path === "index.html")?.html ?? "";
    const frozenTheme = extracted.theme;
    const metadata: Doc = {
      ...(yield* uploadMetadata(own(payload, "metadata") ? payload["metadata"] : {})),
      ...(frozenTheme !== undefined && Object.keys(frozenTheme).length > 0
        ? { theme: frozenTheme }
        : {}),
    };
    const description = yield* cleanStrict(payload["description"], 1000);
    // A Markdown upload keeps its first image as the card, when the rendered page has none.
    const markdownSource = payload["content"];
    const markdownHero =
      Predicate.isString(markdownSource) && textOption(payload, "format", "markdown") === "markdown"
        ? extractMarkdownHero(markdownSource)
        : undefined;
    const result = yield* store.upsert({
      html: indexHtml,
      markdownHero,
      filename,
      draftId,
      baseUrl: ctx.baseUrl,
      requestKey,
      accountId,
      description,
      metadata,
      audit: {
        apiKeyId: identity["apiKeyId"],
        sourceIp: ctx.sourceIp,
        userAgent: cleanText(ctx.header("User-Agent")) ?? null,
        requestId: randomBytes(16).toString("hex"),
      },
      files: checked.length > 1 ? checked : null,
      slug: slug ?? null,
      validation: validation.pages,
      workspace: sharing.workspace ?? null,
      defaultWorkspace: sharing.defaultWorkspace ?? null,
      visibility: sharing.visibility ?? null,
      grants: sharing.grants ?? null,
      tags,
      favorite,
      agent: ctx.header("X-Pressbed-Agent") ?? null,
      source: ctx.header("X-Pressbed-Source") ?? null,
    });
    const { created: createdFlag, ...rest } = result;
    const created = createdFlag === true;
    const status = created ? 201 : 200;
    const draftIdOut = String(rest["draftId"]);
    const stored = (yield* store.resolveDraft(draftIdOut)) ?? {};
    const { defaultWorkspace, ...auditSharing } = sharing;
    if (!("workspace" in auditSharing) && defaultWorkspace && created) {
      auditSharing.workspace = defaultWorkspace;
    }
    yield* auditEvent(ctx, "draft.upload", roles, "draft", draftIdOut, {
      detail: {
        created,
        version: rest["versionNumber"] ?? null,
        ...auditSharing,
        ...uiAuditFields(bundled?.meta),
      },
    });
    if (!rest["replayed"]) {
      for (const grant of sharing.grants ?? []) {
        yield* auditEvent(ctx, "sharing.grant", roles, "draft", draftIdOut, {
          detail: { type: grant.type, value: grant.value, role: grant.role },
        });
      }
    }
    return json(status, {
      ok: true,
      ...rest,
      workspace: draftWorkspace(stored, auth),
      visibility: effectiveVisibility(stored, auth),
      viewerAuthMode: auth.viewerMode,
      warnings: validation.warnings,
      shareUrl: String(rest["publicUrl"]) + "/share",
    });
  });

export const handleUpload = (ctx: Ctx): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const { config } = ctx.shared;
    const identity = yield* callerIdentity(ctx, { accountId: "anonymous", apiKeyId: "anonymous" });
    yield* rateAllowed(ctx, "upload-ip:" + ctx.sourceIp, config.uploadIpLimit);
    yield* rateAllowed(ctx, "upload-key:" + String(identity["apiKeyId"]), config.uploadKeyLimit);
    return yield* upload(ctx, identity).pipe(
      Effect.catchTags({
        MetadataInvalid: () => Effect.succeed(jsonError(400, "Upload metadata is invalid.")),
        InvalidInput: () => Effect.succeed(jsonError(400, "Upload metadata is invalid.")),
        IdempotencyConflict: (error) => Effect.succeed(jsonError(409, error.message)),
        ConflictError: (error) =>
          Effect.succeed(
            json(409, {
              ok: false,
              error: error.message,
              ...(error.code ? { code: error.code } : {}),
            }),
          ),
        NotFoundError: (error) => Effect.succeed(jsonError(404, keyErrorText(error.message))),
        // `PermissionError` is an `OSError`, so Python answers 503 like a storage failure.
        StorageError: () => Effect.succeed(storageUnavailable()),
        PermissionDenied: () => Effect.succeed(storageUnavailable()),
        // `PolicyLimit` is a plain `Exception`: the catch-all answers 500.
        PolicyLimit: () => Effect.succeed(jsonError(500, "Internal server error.")),
      }),
      Effect.catchDefect(() => Effect.succeed(jsonError(500, "Internal server error."))),
    );
  });
