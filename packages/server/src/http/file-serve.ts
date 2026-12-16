/**
 * `GET` and `HEAD` of `/f/<ref>` and `/f/<ref>/raw`: the bytes of a file or media draft.
 *
 * The reader passes the same gate as a page (visibility, grants, roles, trash and expiry). The body
 * is a stream, and a `Range` header (RFC 9110) gives `206` or `416`. A safe type shows inline; every
 * other type downloads in a sandbox, so an uploaded page can never run in this origin.
 */
import { Effect } from "effect";
import { blobKey } from "../store/blob-store.ts";
import type { ByteRange } from "../store/blob-store.ts";
import { draftKind } from "../store/drafts.ts";
import { isDerivativeKind } from "../store/ingest.ts";
import type { StoreError } from "../store/errors.ts";
import { asString } from "../store/util.ts";
import type { Ctx, Early, Header, Reply } from "./context.ts";
import { bytes, stop } from "./context.ts";
import { MAX_SITE_FILES } from "../store/sites.ts";
import { archiveLength, archiveStream } from "./site-archive.ts";
import { parseRange } from "./range.ts";
import { matchesEtag, storageUnavailable } from "./reply.ts";
import { auditView } from "./viewer.ts";
import { artifactRowOf } from "./frame-lease.ts";
import { gateDraft, notFoundReply } from "./session.ts";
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
      // An artifact has no ZIP of its files here: it is read through its shell and its lease.
      const row = yield* artifactRowOf(ctx, draftId);
      if (row === undefined || row.artifactType !== null) {
        return notFoundReply(ctx);
      }
      const listed = yield* store.listSiteFiles(
        draftId,
        Number(draft["latestVersionNumber"] ?? 1),
        0,
        MAX_SITE_FILES,
      );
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
