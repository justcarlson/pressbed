/**
 * `GET` and `HEAD` of `/f/<ref>` and `/f/<ref>/raw`: the bytes of a file or media draft.
 *
 * The reader passes the same gate as a page (visibility, grants, roles, trash and expiry). The body
 * is a stream, and a `Range` header (RFC 9110) gives `206` or `416`. A safe type shows inline; every
 * other type downloads in a sandbox, so an uploaded page can never run in this origin.
 */
import { buildPostplanHtml } from "@pressbed/export-static/postplan";
import { buildSiteZip } from "@pressbed/export-static/site";
import { isSecretSitePath } from "@pressbed/ui/paths";
import { Effect, Result } from "effect";
import { blobKey } from "../store/blob-store.ts";
import type { ByteRange } from "../store/blob-store.ts";
import { draftKind } from "../store/drafts.ts";
import { isDerivativeKind } from "../store/ingest.ts";
import { StorageError } from "../store/errors.ts";
import type { StoreError } from "../store/errors.ts";
import { canView, draftRole } from "../store/rbac.ts";
import { asString } from "../store/util.ts";
import type { Doc } from "../store/util.ts";
import type { Ctx, Early, Header, Reply } from "./context.ts";
import { bytes, stop } from "./context.ts";
import { MAX_SITE_FILES } from "../store/sites.ts";
import { archiveLength, archiveStream } from "./site-archive.ts";
import { parseRange } from "./range.ts";
import { matchesEtag, storageUnavailable } from "./reply.ts";
import { auditView } from "./viewer.ts";
import { artifactRowOf } from "./frame-lease.ts";
import { asGrant, asIdentity, draftViewer, gateDraft, notFoundReply } from "./session.ts";
import type { Gate } from "./session.ts";
import { siteLinkOf } from "./site.ts";

export const FILE_ROUTE_RE = /^\/f\/([A-Za-z0-9-]{2,40})(?:\/raw)?$/;

/** `/f/<ref>/archive`: the files of a site draft as one ZIP. */
export const ARCHIVE_ROUTE_RE = /^\/f\/([A-Za-z0-9-]{2,40})\/archive$/;

export const DERIVATIVE_ROUTE_RE = /^\/f\/([A-Za-z0-9-]{2,40})\/derivatives\/([a-z_]{3,16})$/;

const INLINE_TYPES: ReadonlyArray<RegExp> = [
  /^image\/(?:png|jpeg|gif|webp|avif)$/u,
  /^video\/(?:mp4|webm|quicktime)$/u,
  /^audio\/[a-z0-9][a-z0-9.+-]*$/u,
  /^text\/plain$/u,
  /^application\/pdf$/u,
];

const INLINE_CSP =
  "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; " +
  "object-src 'self'; frame-ancestors 'self'";
const DOWNLOAD_CSP = "default-src 'none'; sandbox";

/** The media type without parameters, or `application/octet-stream` for a value that is not one. */
const mediaType = (value: string | undefined): string => {
  const base = (value ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/u.test(base)
    ? base
    : "application/octet-stream";
};

const printable = (name: string): string =>
  [...name]
    .map((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code >= 0x20 && code <= 0x7e && !'"\\%;'.includes(char) ? char : "_";
    })
    .join("");

/** `Content-Disposition` with an ASCII name and the exact UTF-8 name. */
export const dispositionOf = (kind: "inline" | "attachment", filename: string): string => {
  const name = filename.trim() === "" ? "file" : filename.slice(0, 200);
  const encoded = encodeURIComponent(name).replace(
    /['()*]/gu,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${kind}; filename="${printable(name)}"; filename*=UTF-8''${encoded}`;
};

/** Serve one file draft. A draft that is a page, or a body that is gone, is `404`. */
export const serveFile = (ctx: Ctx, ref: string): Effect.Effect<Reply, Early | StoreError> =>
  Effect.catchTag(
    Effect.gen(function* () {
      const { store } = ctx.shared;
      const gate = yield* gateDraft(ctx, ref.toLowerCase(), false);
      const { draft, identity, source } = gate;
      const sha256 = asString(draft["sha256"]);
      if (draftKind(draft) === "site") {
        // An artifact never has a `/s/` link and never a raw body: its shell is the page (`/f/<ref>`
        // in a browser) and its files come only from a frame lease.
        const row = yield* artifactRowOf(ctx, String(draft["draftId"]));
        if (row === undefined || row.artifactType !== null) {
          return notFoundReply(ctx);
        }
        // A site opens on the site origin. The control origin hands a reader a fresh link.
        const link = yield* siteLinkOf(ctx, draft);
        if (link === undefined) {
          return notFoundReply(ctx);
        }
        if (identity !== undefined && !ctx.isHead) {
          yield* auditView(
            ctx,
            identity,
            source,
            String(draft["draftId"]),
            Number(draft["latestVersionNumber"] ?? 1),
            "site",
          );
        }
        const redirect: Reply = {
          status: 302,
          headers: [
            ["Location", link.siteUrl],
            ["Cache-Control", "no-store"],
            ["Referrer-Policy", "no-referrer"],
            ["Content-Length", "0"],
          ],
        };
        return redirect;
      }
      if (draftKind(draft) === "doc" || sha256 === undefined) {
        return notFoundReply(ctx);
      }
      const key = blobKey(sha256);
      const stored = yield* store.blobs.head(key);
      if (stored === undefined) {
        return notFoundReply(ctx);
      }
      const size = stored.size;
      const etag = `"${sha256}"`;
      const type = mediaType(asString(draft["mimeType"]));
      const inline = INLINE_TYPES.some((pattern) => pattern.test(type));
      const filename = asString(draft["filename"]) ?? asString(draft["title"]) ?? ref;
      const base: Array<Header> = [
        ["Content-Type", type === "text/plain" ? "text/plain; charset=utf-8" : type],
        ["Content-Disposition", dispositionOf(inline ? "inline" : "attachment", filename)],
        ["X-Content-Type-Options", "nosniff"],
        ["Content-Security-Policy", inline ? INLINE_CSP : DOWNLOAD_CSP],
        ["Cross-Origin-Resource-Policy", "same-origin"],
        ["Accept-Ranges", "bytes"],
        ["ETag", etag],
        ["Cache-Control", "private, no-cache"],
      ];
      if (matchesEtag(ctx.header("If-None-Match"), etag)) {
        return { status: 304, headers: base };
      }
      // A stale `If-Range` means the client holds another version: send the whole body.
      const ifRange = ctx.header("If-Range");
      const ask =
        ifRange !== undefined && ifRange !== etag
          ? ({ kind: "none" } as const)
          : parseRange(ctx.header("Range"), size);
      if (ask.kind === "unsatisfiable") {
        const refused: Array<Header> = [
          ...base,
          ["Content-Range", `bytes */${size}`],
          ["Content-Length", "0"],
        ];
        return { status: 416, headers: refused, body: new Uint8Array() };
      }
      const range: ByteRange | undefined =
        ask.kind === "range" ? { start: ask.start, end: ask.end } : undefined;
      const length = range === undefined ? size : range.end - range.start + 1;
      const headers: Array<Header> = [...base];
      if (range !== undefined) {
        headers.push(["Content-Range", `bytes ${range.start}-${range.end}/${size}`]);
      }
      headers.push(["Content-Length", String(length)]);
      const status = range === undefined ? 200 : 206;
      if (ctx.isHead || length === 0) {
        return { status, headers, body: new Uint8Array() };
      }
      if (identity !== undefined && (range === undefined || range.start === 0)) {
        yield* auditView(ctx, identity, source, String(draft["draftId"]), 1, "file");
      }
      const stream = yield* store.blobs.getStream(key, range);
      return stream === undefined ? notFoundReply(ctx) : { status, headers, stream };
    }),
    "StorageError",
    () => stop(storageUnavailable()),
  );

/** The most an artifact export holds in memory while it is built. */
const EXPORT_MAX_BYTES = 256 * 1024 * 1024;

const collect = (stream: ReadableStream<Uint8Array>): Effect.Effect<Uint8Array, StorageError> =>
  Effect.tryPromise({
    try: async () => new Uint8Array(await new Response(stream).arrayBuffer()),
    catch: () => new StorageError({ message: "An artifact file could not be read." }),
  });

interface DocRow {
  readonly path: string;
  readonly body: string;
}

/**
 * The download of an interactive artifact: a static export built in memory. It holds the files of
 * the latest version and the public documents, never a snapshot, a comment, a chat or a user's
 * private document. The export module drops those again, so the SQL filter is not the only gate.
 */
const serveArtifactExport = (
  ctx: Ctx,
  ref: string,
  gate: Gate,
  listed: ReadonlyArray<{
    readonly path: string;
    readonly sha256: string;
    readonly sizeBytes: number;
  }>,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const { store } = ctx.shared;
    const { draft, identity, source } = gate;
    const draftId = String(draft["draftId"]);
    const tooLarge = {
      status: 413,
      headers: [["Content-Type", "text/plain; charset=utf-8"]],
      body: bytes("This artifact is too large to download as one ZIP."),
    } satisfies Reply;
    if (listed.reduce((sum, file) => sum + file.sizeBytes, 0) > EXPORT_MAX_BYTES) {
      return tooLarge;
    }
    const files: Array<{ readonly path: string; readonly bytes: Uint8Array }> = [];
    for (const file of listed) {
      const stream = yield* store.blobs.getStream(blobKey(file.sha256), undefined);
      if (stream === undefined) {
        return yield* new StorageError({ message: "An artifact file is unavailable." });
      }
      files.push({ path: file.path, bytes: yield* collect(stream) });
    }
    const docs = yield* store.db.all<DocRow>(
      "SELECT path, body FROM artifact_docs WHERE draft_id = ?" +
        " AND path NOT LIKE '\\_%' ESCAPE '\\' AND path NOT LIKE 'users/%' ORDER BY path",
      [draftId],
    );
    const title = asString(draft["title"]) ?? asString(draft["slug"]) ?? ref;
    const postplan = new URLSearchParams(ctx.query).get("target") === "postplan";
    const entry = asString(draft["entry"]);
    const built = postplan
      ? Result.map(buildPostplanHtml({ title, files, docs, entry }), (html) => bytes(html))
      : buildSiteZip({ title, files, docs });
    if (Result.isFailure(built)) {
      // The artifact cannot be exported as it stands: say why, and keep it apart from "too big".
      return {
        status: 422,
        headers: [["Content-Type", "text/plain; charset=utf-8"]],
        body: bytes(`This artifact cannot be exported: ${built.failure.reason}.`),
      } satisfies Reply;
    }
    const base = asString(draft["slug"]) ?? title;
    const headers: Array<Header> = [
      ["Content-Type", postplan ? "text/html; charset=utf-8" : "application/zip"],
      [
        "Content-Disposition",
        dispositionOf("attachment", postplan ? `${base}.html` : `${base}.zip`),
      ],
      ["X-Content-Type-Options", "nosniff"],
      ["Content-Security-Policy", DOWNLOAD_CSP],
      ["Cross-Origin-Resource-Policy", "same-origin"],
      ["Cache-Control", "private, no-cache"],
      ["Content-Length", String(built.success.length)],
    ];
    if (ctx.isHead) {
      return { status: 200, headers, body: new Uint8Array() } satisfies Reply;
    }
    if (identity !== undefined) {
      yield* auditView(ctx, identity, source, draftId, 1, "file");
    }
    return { status: 200, headers, body: built.success } satisfies Reply;
  });

/**
 * Serve a site draft as one ZIP of its files: the Download button and `pressbed get` of a site.
 * It passes the same gate as the page. Any other kind of draft is `404`.
 */
export const serveSiteArchive = (ctx: Ctx, ref: string): Effect.Effect<Reply, Early | StoreError> =>
  Effect.catchTag(
    Effect.gen(function* () {
      const { store } = ctx.shared;
      const { draft, identity, source } = yield* gateDraft(ctx, ref.toLowerCase(), false);
      if (draftKind(draft) !== "site") {
        return notFoundReply(ctx);
      }
      const draftId = String(draft["draftId"]);
      const row = yield* artifactRowOf(ctx, draftId);
      if (row === undefined) {
        return notFoundReply(ctx);
      }
      const stored = yield* store.listSiteFiles(
        draftId,
        Number(draft["latestVersionNumber"] ?? 1),
        0,
        MAX_SITE_FILES,
      );
      // Defense in depth: rows stored before the secret-path policy never reach a ZIP or an export.
      const listed = {
        ...stored,
        files: stored.files.filter((file) => !isSecretSitePath(file.path)),
      };
      if (row.artifactType !== null) {
        // An artifact is never served as its own files. Its download is a scrubbed static export.
        // It passes the interactive gate, not the plain one: a `link` draft passes `gateDraft` with
        // no reader, but an artifact never reads as `link`. It needs a reader with `viewer` access.
        const viewer =
          identity === undefined ? yield* draftViewer(ctx, draft, true) : { identity, source };
        if (viewer.identity === undefined) {
          return notFoundReply(ctx);
        }
        const grants = (yield* store.listGrants(draftId)).map(asGrant);
        const capped: Doc = {
          ...draft,
          visibility: draft["visibility"] === "link" ? "authenticated" : draft["visibility"],
        };
        if (
          !canView(draftRole(asIdentity(viewer.identity), capped, grants, ctx.shared.config.auth))
        ) {
          return notFoundReply(ctx);
        }
        return yield* serveArtifactExport(ctx, ref, { draft, ...viewer }, listed.files);
      }
      const files = listed.files.map((file) => ({
        path: file.path,
        sha256: file.sha256,
        sizeBytes: file.sizeBytes,
      }));
      const length = archiveLength(files);
      if (length === undefined) {
        return {
          status: 413,
          headers: [["Content-Type", "text/plain; charset=utf-8"]],
          body: bytes("This site is too large to download as one ZIP."),
        } satisfies Reply;
      }
      const name = `${asString(draft["slug"]) ?? asString(draft["title"]) ?? ref}.zip`;
      const headers: Array<Header> = [
        ["Content-Type", "application/zip"],
        ["Content-Disposition", dispositionOf("attachment", name)],
        ["X-Content-Type-Options", "nosniff"],
        ["Content-Security-Policy", DOWNLOAD_CSP],
        ["Cross-Origin-Resource-Policy", "same-origin"],
        ["Cache-Control", "private, no-cache"],
        ["Content-Length", String(length)],
      ];
      if (ctx.isHead || files.length === 0) {
        return { status: 200, headers, body: new Uint8Array() } satisfies Reply;
      }
      if (identity !== undefined) {
        yield* auditView(ctx, identity, source, draftId, 1, "file");
      }
      return { status: 200, headers, stream: archiveStream(store.blobs, files) } satisfies Reply;
    }),
    "StorageError",
    () => stop(storageUnavailable()),
  );

/** Serve one derivative of a file, media or site draft: a poster, a thumb, a site shot or a card. */
export const serveDerivative = (
  ctx: Ctx,
  ref: string,
  kind: string,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.catchTag(
    Effect.gen(function* () {
      const { store } = ctx.shared;
      const gate = yield* gateDraft(ctx, ref.toLowerCase(), false);
      if (!isDerivativeKind(kind) || draftKind(gate.draft) === "doc") {
        return notFoundReply(ctx);
      }
      // An interactive artifact shows no plain derivative, even one left over from before it became one.
      const row = yield* artifactRowOf(ctx, String(gate.draft["draftId"]));
      if (row?.artifactType !== null && row?.artifactType !== undefined) {
        return notFoundReply(ctx);
      }
      const found = yield* store.derivativeOf(gate.draft, kind);
      if (found === undefined) {
        return notFoundReply(ctx);
      }
      const etag = `"${found.sha256}"`;
      const base: Array<Header> = [
        ["Content-Type", found.mimeType],
        ["X-Content-Type-Options", "nosniff"],
        ["Cross-Origin-Resource-Policy", "same-origin"],
        ["ETag", etag],
        ["Cache-Control", "private, max-age=300"],
      ];
      if (found.mimeType === "image/svg+xml") {
        base.push(["Content-Security-Policy", DOWNLOAD_CSP]);
      }
      if (matchesEtag(ctx.header("If-None-Match"), etag)) {
        return { status: 304, headers: base };
      }
      const headers: Array<Header> = [...base, ["Content-Length", String(found.sizeBytes)]];
      if (ctx.isHead || found.sizeBytes === 0) {
        return { status: 200, headers, body: new Uint8Array() };
      }
      const stream = yield* store.blobs.getStream(blobKey(found.sha256), undefined);
      return stream === undefined ? notFoundReply(ctx) : { status: 200, headers, stream };
    }),
    "StorageError",
    () => stop(storageUnavailable()),
  );
