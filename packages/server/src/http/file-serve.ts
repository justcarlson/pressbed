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
import type { StoreError } from "../store/errors.ts";
import { asString } from "../store/util.ts";
import type { Ctx, Early, Header, Reply } from "./context.ts";
import { stop } from "./context.ts";
import { storageUnavailable } from "./reply.ts";
import { auditView } from "./viewer.ts";
import { gateDraft, notFoundReply } from "./session.ts";

export const FILE_ROUTE_RE = /^\/f\/([A-Za-z0-9-]{2,40})(?:\/raw)?$/;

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

/** What a `Range` header asks for. `none` serves the whole body, as RFC 9110 allows. */
export type RangeAsk =
  | { readonly kind: "none" }
  | { readonly kind: "unsatisfiable" }
  | { readonly kind: "range"; readonly start: number; readonly end: number };

const RANGE_RE = /^bytes=(\d{0,15})-(\d{0,15})$/u;

/** Read one `bytes=` range against a body of `size` bytes. A list of ranges serves the whole body. */
export const parseRange = (header: string | undefined, size: number): RangeAsk => {
  const match = header === undefined ? null : RANGE_RE.exec(header.trim());
  const first = match?.[1] ?? "";
  const last = match?.[2] ?? "";
  if (match === null || (first === "" && last === "")) {
    return { kind: "none" };
  }
  if (first === "") {
    const count = Number.parseInt(last, 10);
    return count === 0 || size === 0
      ? { kind: "unsatisfiable" }
      : { kind: "range", start: Math.max(0, size - count), end: size - 1 };
  }
  const start = Number.parseInt(first, 10);
  if (start >= size) {
    return { kind: "unsatisfiable" };
  }
  const end = last === "" ? size - 1 : Math.min(Number.parseInt(last, 10), size - 1);
  return end < start ? { kind: "none" } : { kind: "range", start, end };
};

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

const matchesEtag = (header: string | undefined, etag: string): boolean =>
  header !== undefined &&
  header
    .split(",")
    .map((item) => item.trim().replace(/^W\//u, ""))
    .some((item) => item === "*" || item === etag);

/** Serve one file draft. A draft that is a page, or a body that is gone, is `404`. */
export const serveFile = (ctx: Ctx, ref: string): Effect.Effect<Reply, Early | StoreError> =>
  Effect.catchTag(
    Effect.gen(function* () {
      const { store } = ctx.shared;
      const gate = yield* gateDraft(ctx, ref.toLowerCase(), false);
      const { draft, identity, source } = gate;
      const sha256 = asString(draft["sha256"]);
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
