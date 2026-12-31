/**
 * MCP over Streamable HTTP, in JSON response mode: `POST /mcp` takes one JSON-RPC message and
 * answers with one JSON body. There is no SSE stream, so `GET /mcp` is a 405.
 *
 * The caller sends a Bearer API key. The key's scope picks the tool list, and nothing else: each
 * tool call runs as a request of its own through `dispatch`, with the caller's `Authorization`
 * header. The scope guard, the size limits, the rate limits, the audit log and the write fence
 * then act exactly as they do over HTTP, and a call above the key's scope is refused by the guard.
 */
import { InvalidInput } from "@pressbed/capability";
import type { McpToolSpec } from "@pressbed/capability";
import { TARGETS, bundle } from "@pressbed/ui/bundler";
import { verifyHtml } from "@pressbed/ui/verify";
import { Data, Effect, Option, Predicate, Result, Schema } from "effect";
import {
  executeMcpTool,
  failureReply,
  mcpToolSpecs,
  TURN_ALLOWED_TOOLS,
} from "../../cartridges.ts";
import { sha256Bytes } from "../../store/blob-store.ts";
import { draftIdOf } from "../../store/drafts.ts";
import { asDoc, asString } from "../../store/util.ts";
import type { Doc } from "../../store/util.ts";
import type { StoreError } from "../../store/errors.ts";
import { decodeUtf8, readLargeBody } from "../body.ts";
import { bytes, empty, stop } from "../context.ts";
import type { Ctx, Early, Reply } from "../context.ts";
import { failJson, json, unauthorized } from "../reply.ts";
import { MAX_REQUEST_BYTES, parseJson } from "../security.ts";
import { apiIdentity, asIdentity, auditEvent, str, withRoles } from "../session.ts";
import { hostEnv } from "./artifacts.ts";
import {
  artifactEventName,
  artifactRateLimit,
  failureDetailsOf,
  hostCallerOf,
  messageOf,
} from "./capability-glue.ts";

/** What a key may do: `ro` reads, `rw` writes, `turn` is bound to one draft and a fixed tool list. */
type McpScope = "ro" | "rw" | "turn";

/** A tool as `tools/list` shows it. */
interface ListedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: unknown;
  readonly access: "ro" | "rw";
}

type Dispatch = (ctx: Ctx) => Effect.Effect<Reply>;

interface Env {
  readonly ctx: Ctx;
  readonly dispatch: Dispatch;
}

/** The API refused a tool's request. `status` and `message` are the route's own. */
class ApiFailure extends Data.TaggedError("ApiFailure")<{
  readonly status: number;
  readonly message: string;
}> {}

/** The tool's arguments do not fit its schema. */
class BadArguments extends Data.TaggedError("BadArguments")<{ readonly message: string }> {}

// --- Sub-requests ------------------------------------------------------------------------------

interface Call {
  readonly method: string;
  readonly path: string;
  readonly query?: Readonly<Record<string, string | number | undefined>> | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body?: { readonly data: Uint8Array; readonly type: string } | undefined;
}

/** The headers of the MCP request that a tool call carries on: the key, and the provenance. */
const FORWARDED = ["authorization", "idempotency-key", "x-pressbed-agent", "user-agent"] as const;

/** One tool call as a request. It keeps the caller's key, address and listener, and nothing else. */
const subRequest = (ctx: Ctx, call: Call): Ctx => {
  const prefix = ctx.path.slice(0, ctx.path.length - ctx.routePath.length);
  const query = new URLSearchParams(
    Object.entries(call.query ?? {}).flatMap(([key, value]) =>
      value === undefined ? [] : [[key, String(value)] as [string, string]],
    ),
  ).toString();
  const path = `${prefix}${call.path}`;
  const headers = new Map<string, string>();
  for (const name of FORWARDED) {
    const value = ctx.header(name);
    if (value !== undefined) {
      headers.set(name, value);
    }
  }
  headers.set("x-pressbed-source", ctx.header("x-pressbed-source") ?? "mcp");
  for (const [name, value] of Object.entries(call.headers ?? {})) {
    headers.set(name.toLowerCase(), value);
  }
  const data = call.body?.data;
  if (call.body !== undefined) {
    headers.set("content-type", call.body.type);
  }
  if (call.method !== "GET") {
    headers.set("content-length", String(data?.byteLength ?? 0));
  }
  return {
    ...ctx,
    method: call.method,
    isHead: false,
    target: query === "" ? path : `${path}?${query}`,
    path,
    query,
    routePath: call.path,
    header: (name) => headers.get(name.toLowerCase()),
    headerAll: (name) => {
      const value = headers.get(name.toLowerCase());
      return value === undefined ? [] : [value];
    },
    readBody: (length) => Effect.succeed((data ?? new Uint8Array()).subarray(0, length)),
    bodyStream:
      data === undefined
        ? undefined
        : new ReadableStream<Uint8Array>({
            start: (controller) => {
              controller.enqueue(data);
              controller.close();
            },
          }),
  };
};

/** The first `limit` bytes of a stream. The stream is cancelled after that. */
const readStream = (stream: ReadableStream<Uint8Array>, limit: number): Effect.Effect<Uint8Array> =>
  Effect.promise(async () => {
    const reader = stream.getReader();
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    while (size < limit) {
      const next = await reader.read();
      if (next.done) {
        break;
      }
      chunks.push(next.value);
      size += next.value.byteLength;
    }
    await Promise.allSettled([reader.cancel()]);
    const joined = new Uint8Array(size);
    let at = 0;
    for (const chunk of chunks) {
      joined.set(chunk, at);
      at += chunk.byteLength;
    }
    return joined.subarray(0, limit);
  });

/** The body of a reply, or its first `limit` bytes when it streams. */
const replyBytes = (reply: Reply, limit: number): Effect.Effect<Uint8Array> => {
  const { body, stream } = reply;
  return body !== undefined || stream === undefined
    ? Effect.succeed(body ?? new Uint8Array())
    : readStream(stream, limit);
};

const MESSAGE_CHARS = 500;

/** The text of a refusal: the route's `error` field, else the start of its body. */
const failureText = (status: number, raw: Uint8Array): string => {
  const text = decodeUtf8(raw) ?? "";
  const payload = asDoc(Option.getOrUndefined(parseJson(text)));
  return (
    asString(payload?.["error"]) ?? (text.slice(0, MESSAGE_CHARS) || `Request failed (${status}).`)
  );
};

/** Run one request. A reply outside 2xx fails with its status and text. */
const request = (
  env: Env,
  call: Call,
  limit = Number.MAX_SAFE_INTEGER,
): Effect.Effect<{ readonly reply: Reply; readonly raw: Uint8Array }, ApiFailure> =>
  Effect.gen(function* () {
    const reply = yield* env.dispatch(subRequest(env.ctx, call));
    const raw = yield* replyBytes(reply, limit);
    if (reply.status < 200 || reply.status > 299) {
      return yield* new ApiFailure({
        status: reply.status,
        message: failureText(reply.status, raw),
      });
    }
    return { reply, raw };
  });

/** Run one request that answers with a JSON object. */
const requestJson = (env: Env, call: Call): Effect.Effect<Doc, ApiFailure> =>
  Effect.flatMap(request(env, call), ({ raw }) => {
    const doc = asDoc(Option.getOrUndefined(parseJson(decodeUtf8(raw) ?? "")));
    return doc === undefined
      ? Effect.fail(new ApiFailure({ status: 502, message: "The API did not answer with JSON." }))
      : Effect.succeed(doc);
  });

const sendJson = (
  env: Env,
  method: string,
  path: string,
  payload: Doc,
): Effect.Effect<Doc, ApiFailure> =>
  requestJson(env, {
    method,
    path,
    body: { data: bytes(JSON.stringify(payload)), type: "application/json" },
  });

const postEmpty = (env: Env, path: string): Effect.Effect<Doc, ApiFailure> =>
  requestJson(env, { method: "POST", path });

// --- Tools -------------------------------------------------------------------------------------

interface Tool {
  readonly name: string;
  readonly description: string;
  /** The lowest scope that lists the tool. The guard decides each call, whatever this says. */
  readonly access: "ro" | "rw";
  readonly inputSchema: unknown;
  readonly run: (env: Env, input: unknown) => Effect.Effect<unknown, ApiFailure | BadArguments>;
}

const tool = <S extends Schema.Constraint & { readonly DecodingServices: never }>(definition: {
  readonly name: string;
  readonly description: string;
  readonly access: "ro" | "rw";
  readonly input: S;
  readonly run: (env: Env, args: S["Type"]) => Effect.Effect<unknown, ApiFailure | BadArguments>;
}): Tool => {
  const decode = Schema.decodeUnknownEffect(definition.input);
  return {
    name: definition.name,
    description: definition.description,
    access: definition.access,
    inputSchema: Schema.toJsonSchemaDocument(definition.input).schema,
    run: (env, input) =>
      Effect.flatMap(
        Effect.mapError(
          decode(input ?? {}),
          (error) => new BadArguments({ message: messageOf(error) }),
        ),
        (args) => definition.run(env, args as S["Type"]),
      ),
  };
};

const Ref = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{2,40}$/u)).annotate({
  description: "A draft id or slug.",
});
const Tags = Schema.Array(Schema.String);
const Count = (maximum: number) => Schema.Int.check(Schema.isBetween({ minimum: 1, maximum }));
const Offset = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Views = Schema.Literals(["active", "all", "archived", "favorites", "deleted"]);

const draftPath = (ref: string, action = ""): string =>
  `/api/drafts/${ref.toLowerCase()}${action === "" ? "" : `/${action}`}`;

const DEFAULT_LIST_LIMIT = 50;

const MAX_LIST_LIMIT = 500;

/** One page of the dashboard list: `limit` drafts from `offset`, and the `total` of matches. */
const listDrafts = (
  env: Env,
  query: {
    readonly q?: string | undefined;
    readonly view?: string | undefined;
    readonly tag?: string | undefined;
  },
  limit: number | undefined,
  offset: number | undefined,
): Effect.Effect<unknown, ApiFailure> =>
  Effect.map(
    requestJson(env, {
      method: "GET",
      path: "/api/drafts",
      query: {
        view: query.view ?? "active",
        q: query.q,
        tag: query.tag,
        limit: limit ?? DEFAULT_LIST_LIMIT,
        offset: offset ?? 0,
      },
    }),
    (found) => {
      const drafts = Array.isArray(found["drafts"])
        ? (found["drafts"] as ReadonlyArray<unknown>)
        : [];
      const total = found["total"];
      return {
        ok: true,
        total: typeof total === "number" ? total : drafts.length,
        offset: offset ?? 0,
        drafts,
      };
    },
  );

const DOWNLOAD_ROUTES: Readonly<Record<string, string>> = {
  file: "/f/{ref}/raw",
  media: "/f/{ref}/raw",
  site: "/f/{ref}/archive",
  doc: "/api/drafts/{ref}/source",
};

const MAX_TEXT_BYTES = 262_144;
const DEFAULT_TEXT_BYTES = 65_536;

const TEXT_TYPE =
  /^(text\/|application\/(json|xml|yaml|toml|javascript|x-ndjson)|[^;]*\+(json|xml))/iu;

const headerOf = (reply: Reply, wanted: string): string | undefined =>
  reply.headers.find(([name]) => name.toLowerCase() === wanted)?.[1];

/** The size of the whole file: the end of `Content-Range`, else `Content-Length`. */
const totalOf = (reply: Reply, fallback: number): number => {
  const ranged = /\/(\d+)$/u.exec(headerOf(reply, "content-range") ?? "")?.[1];
  const length = headerOf(reply, "content-length");
  return Number.parseInt(ranged ?? length ?? "", 10) || fallback;
};

/** Bytes a window reads past its end, so it can finish on a character boundary (a character has at most 4). */
const LOOKAHEAD = 6;

const isContinuation = (byte: number | undefined): boolean =>
  byte !== undefined && (byte & 0xc0) === 0x80;

/** How a window turns bytes into text. A window past the first keeps a U+FEFF that starts it. */
interface Charset {
  readonly decoder: TextDecoder;
  readonly utf8: boolean;
}

const utf8Charset = (offset: number): Charset => ({
  decoder: new TextDecoder("utf-8", { ignoreBOM: offset > 0 }),
  utf8: true,
});

const UTF8_LABEL = /^(utf-?8|unicode-1-1-utf-8)$/iu;

const SINGLE_BYTE =
  /^(windows-12(5[0-8])|windows-874|iso-8859-\d+|koi8-[ru]|macintosh|ibm866|x-mac-cyrillic)$/u;

/** The charset a `Content-Type` declares. Only UTF-8 and the single-byte charsets can be windowed by byte. */
const charsetOf = (type: string, offset: number): Effect.Effect<Charset, ApiFailure> => {
  const label = /charset\s*=\s*"?([^";\s]+)/iu.exec(type)?.[1];
  if (label === undefined) {
    return Effect.succeed(utf8Charset(offset));
  }
  const unsupported = (): ApiFailure =>
    new ApiFailure({
      status: 415,
      message: `This file declares the charset ${label}, which pressbed_read_text cannot read. Use pressbed_get for its download URL.`,
    });
  return Effect.try({
    try: () => new TextDecoder(label, { ignoreBOM: offset > 0 }),
    catch: (): ApiFailure => unsupported(),
  }).pipe(
    Effect.flatMap((decoder): Effect.Effect<Charset, ApiFailure> => {
      if (decoder.encoding === "utf-8") {
        return Effect.succeed({ decoder, utf8: true });
      }
      return SINGLE_BYTE.test(decoder.encoding)
        ? Effect.succeed({ decoder, utf8: false })
        : Effect.fail(unsupported());
    }),
  );
};

/**
 * One window of text. `chunk` starts at `offset` and holds up to `limit + LOOKAHEAD` bytes. The window
 * starts and ends on a UTF-8 character boundary, so `nextOffset` (absent at the end) continues
 * exactly where the text stopped.
 */
const textWindow = (
  chunk: Uint8Array,
  offset: number,
  limit: number,
  total: number,
  charset: Charset,
) => {
  // A single-byte charset has a character on every byte, so only UTF-8 needs boundaries.
  let from = 0;
  while (
    charset.utf8 &&
    offset > 0 &&
    from < 3 &&
    from < chunk.byteLength &&
    isContinuation(chunk[from])
  ) {
    from += 1;
  }
  let to = Math.min(from + limit, chunk.byteLength);
  if (charset.utf8 && to < chunk.byteLength) {
    while (to > from && isContinuation(chunk[to])) {
      to -= 1;
    }
    if (to === from) {
      // The first character is longer than the window: take it whole.
      to = Math.min(from + 1, chunk.byteLength);
      while (to < chunk.byteLength && isContinuation(chunk[to])) {
        to += 1;
      }
    }
  }
  const end = offset + to;
  return {
    text: charset.decoder.decode(chunk.subarray(from, to)),
    offset: offset + from,
    bytes: to - from,
    totalBytes: total,
    ...(end < total ? { nextOffset: end } : {}),
  };
};

const readText = (
  env: Env,
  ref: string,
  offset: number,
  limit: number,
): Effect.Effect<unknown, ApiFailure> =>
  Effect.gen(function* () {
    const draft = asDoc(
      (yield* requestJson(env, { method: "GET", path: draftPath(ref) }))["draft"],
    );
    const kind = asString(draft?.["kind"]) ?? "doc";
    if (kind === "doc") {
      const source = yield* requestJson(env, { method: "GET", path: draftPath(ref, "source") });
      const pages = Array.isArray(source["pages"])
        ? (source["pages"] as ReadonlyArray<unknown>)
        : [];
      const all = bytes(pages.map((page) => asString(asDoc(page)?.["html"]) ?? "").join("\n"));
      return {
        ok: true,
        kind,
        ...textWindow(
          all.subarray(offset, offset + limit + LOOKAHEAD),
          offset,
          limit,
          all.byteLength,
          utf8Charset(offset),
        ),
      };
    }
    if (kind !== "file") {
      return yield* new ApiFailure({
        status: 422,
        message:
          "Only a document or a file has text. Use pressbed_get to list the files of a site.",
      });
    }
    const { reply, raw } = yield* request(
      env,
      {
        method: "GET",
        path: `/f/${ref.toLowerCase()}/raw`,
        headers: { Range: `bytes=${offset}-${offset + limit + LOOKAHEAD - 1}` },
      },
      limit + LOOKAHEAD,
    );
    const type = headerOf(reply, "content-type") ?? "";
    if (!TEXT_TYPE.test(type) || raw.includes(0)) {
      return yield* new ApiFailure({
        status: 415,
        message: "This file is not text. Use pressbed_get for its download URL.",
      });
    }
    // A reply to a range holds that range. A reply that ignored the range starts at byte 0.
    const start = reply.status === 206 ? offset : 0;
    // The raw route drops the parameters of the type, so the draft holds the declared charset.
    const charset = yield* charsetOf(asString(draft?.["mimeType"]) ?? "", start);
    return {
      ok: true,
      kind,
      mimeType: type,
      ...textWindow(raw, start, limit, totalOf(reply, raw.byteLength), charset),
    };
  });

const decodeBase64 = (text: string): Uint8Array | undefined => {
  const clean = text.replace(/\s+/gu, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(clean) || clean.length % 4 !== 0) {
    return undefined;
  }
  return Uint8Array.from(atob(clean), (char) => char.charCodeAt(0));
};

const TOOLS: ReadonlyArray<Tool> = [
  tool({
    name: "pressbed_list",
    description: "List your drafts: documents, files, media and sites. Newest first.",
    access: "ro",
    input: Schema.Struct({
      view: Schema.optionalKey(Views),
      tag: Schema.optionalKey(Schema.String),
      limit: Schema.optionalKey(Count(MAX_LIST_LIMIT)),
      offset: Schema.optionalKey(Offset),
    }),
    run: (env, args) =>
      listDrafts(env, { view: args.view, tag: args.tag }, args.limit, args.offset),
  }),
  tool({
    name: "pressbed_search",
    description: "Search the text, title and tags of your drafts. Each hit has a snippet.",
    access: "ro",
    input: Schema.Struct({
      query: Schema.String.check(Schema.isMinLength(1)),
      view: Schema.optionalKey(Views),
      limit: Schema.optionalKey(Count(MAX_LIST_LIMIT)),
      offset: Schema.optionalKey(Offset),
    }),
    run: (env, args) =>
      listDrafts(env, { q: args.query, view: args.view }, args.limit, args.offset),
  }),
  tool({
    name: "pressbed_get",
    description:
      "Read one draft: its metadata, plus any of summary, transcript, files (one page) and a download URL. " +
      "Without include, you get the summary and the download URL.",
    access: "ro",
    input: Schema.Struct({
      ref: Ref,
      include: Schema.optionalKey(
        Schema.Array(Schema.Literals(["summary", "transcript", "files", "download"])),
      ),
      offset: Schema.optionalKey(Offset),
      limit: Schema.optionalKey(Count(500)),
    }),
    run: (env, args) =>
      Effect.gen(function* () {
        const include = new Set(args.include ?? ["summary", "download"]);
        const draft =
          asDoc((yield* requestJson(env, { method: "GET", path: draftPath(args.ref) }))["draft"]) ??
          {};
        const out: Record<string, unknown> = { ok: true, draft };
        if (include.has("summary") || include.has("transcript")) {
          // The draft above passed the access check. A draft with no pipeline (a disabled one, say)
          // has no summary or transcript, and the metadata still comes back.
          const pipeline =
            asDoc(
              (yield* requestJson(env, {
                method: "GET",
                path: draftPath(args.ref, "pipeline"),
              }).pipe(
                Effect.catchIf(
                  (failure) => failure.status !== 401 && failure.status !== 403,
                  () => Effect.succeed<Doc>({}),
                ),
              ))["draft"],
            ) ?? {};
          out["pipelineStatus"] = pipeline["pipelineStatus"] ?? null;
          if (include.has("summary")) {
            out["summary"] = pipeline["autoSummary"] ?? null;
          }
          if (include.has("transcript")) {
            out["transcript"] = pipeline["transcript"] ?? null;
          }
        }
        if (include.has("files")) {
          // A document or a plain file has no file list: the route answers 422, and `files` is null.
          // A disabled draft answers 404 there, so it has none either.
          const page =
            draft["disabled"] === true
              ? undefined
              : yield* requestJson(env, {
                  method: "GET",
                  path: draftPath(args.ref, "files"),
                  query: { offset: args.offset, limit: args.limit },
                }).pipe(
                  Effect.catchIf(
                    (failure) => failure.status === 422,
                    () => Effect.succeed(undefined),
                  ),
                );
          if (page !== undefined) {
            const { ok: _ok, ...rest } = page;
            out["files"] = rest;
          } else {
            out["files"] = null;
          }
        }
        if (include.has("download")) {
          const route =
            DOWNLOAD_ROUTES[asString(draft["kind"]) ?? "doc"] ?? DOWNLOAD_ROUTES["doc"] ?? "";
          // A disabled draft answers 404 on every download route, even for its owner.
          out["downloadUrl"] =
            draft["disabled"] === true
              ? null
              : env.ctx.baseUrl.replace(/\/+$/u, "") +
                route.replace("{ref}", args.ref.toLowerCase());
        }
        return out;
      }),
  }),
  tool({
    name: "pressbed_read_text",
    description:
      "Read the text of a document or a text file, one window at a time. " +
      "The reply says where the next window starts.",
    access: "ro",
    input: Schema.Struct({
      ref: Ref,
      offset: Schema.optionalKey(Offset),
      maxBytes: Schema.optionalKey(Count(MAX_TEXT_BYTES)),
    }),
    run: (env, args) =>
      readText(env, args.ref, args.offset ?? 0, args.maxBytes ?? DEFAULT_TEXT_BYTES),
  }),
  tool({
    name: "pressbed_put_doc",
    description:
      "Publish a Markdown or plain-text document. Send draftId or an existing slug to add a version.",
    access: "rw",
    input: Schema.Struct({
      content: Schema.String.check(Schema.isMinLength(1)),
      format: Schema.optionalKey(Schema.Literals(["markdown", "text"])),
      filename: Schema.optionalKey(Schema.String),
      slug: Schema.optionalKey(Schema.String),
      description: Schema.optionalKey(Schema.String),
      draftId: Schema.optionalKey(Schema.String),
      tags: Schema.optionalKey(Tags),
    }),
    run: (env, args) => sendJson(env, "POST", "/api/uploads", args),
  }),
  tool({
    name: "pressbed_publish_ui",
    description:
      "Bundle and strictly verify a Pressbed UI HTML page, then publish it. " +
      "Compiles inline data-viz-data charts and refuses pages with errors (or warnings when strict is true) before creating a draft.",
    access: "rw",
    input: Schema.Struct({
      html: Schema.String.check(Schema.isMinLength(1)),
      filename: Schema.optionalKey(Schema.String),
      slug: Schema.optionalKey(Schema.String),
      description: Schema.optionalKey(Schema.String),
      draftId: Schema.optionalKey(Schema.String),
      tags: Schema.optionalKey(Tags),
      target: Schema.optionalKey(Schema.Literals(TARGETS)),
      strict: Schema.optionalKey(Schema.Boolean),
      allowCustomJs: Schema.optionalKey(Schema.Boolean),
      allowExternalAssets: Schema.optionalKey(Schema.Boolean),
    }),
    run: (env, args) =>
      Effect.gen(function* () {
        const [bundledHtml, meta] = bundle(args.html, args.target ?? "standalone");
        const report = verifyHtml(bundledHtml, {
          allowCustomJs: args.allowCustomJs === true,
          allowExternalAssets: args.allowExternalAssets === true,
        });
        const strict = args.strict ?? true;
        if (report.errors.length > 0 || (strict && report.warnings.length > 0)) {
          const issues = [
            ...report.errors.map((item) => `error ${item.code}: ${item.message}`),
            ...(strict
              ? report.warnings.map((item) => `warning ${item.code}: ${item.message}`)
              : []),
          ];
          return yield* new ApiFailure({
            status: 422,
            message: `UI verification failed: ${issues.join("; ")}`,
          });
        }
        const uploaded = yield* sendJson(env, "POST", "/api/uploads", {
          html: bundledHtml,
          filename: args.filename ?? "page.html",
          ...(args.slug === undefined ? {} : { slug: args.slug }),
          ...(args.description === undefined ? {} : { description: args.description }),
          ...(args.draftId === undefined ? {} : { draftId: args.draftId }),
          ...(args.tags === undefined ? {} : { tags: args.tags }),
        });
        return {
          ...uploaded,
          verified: true,
          uiCssBytes: meta.uiCssBytes,
          slotCount: report.slotCount,
        };
      }),
  }),
  tool({
    name: "pressbed_put_file",
    description:
      "Store a file as a draft. Send text or contentBase64, not both. " +
      "The size and type limits of the HTTP upload apply. Use `pressbed put` for a large file.",
    access: "rw",
    input: Schema.Struct({
      filename: Schema.String.check(Schema.isMinLength(1)),
      text: Schema.optionalKey(Schema.String),
      contentBase64: Schema.optionalKey(Schema.String),
      mimeType: Schema.optionalKey(Schema.String),
      title: Schema.optionalKey(Schema.String),
      description: Schema.optionalKey(Schema.String),
      slug: Schema.optionalKey(Schema.String),
      tags: Schema.optionalKey(Tags),
    }),
    run: (env, { text, contentBase64, mimeType, ...rest }) =>
      Effect.gen(function* () {
        if ((text === undefined) === (contentBase64 === undefined)) {
          return yield* new BadArguments({ message: "Send either text or contentBase64." });
        }
        // `text` is UTF-8. A type that declares another charset would label UTF-8 bytes wrongly.
        const declared = /charset\s*=\s*"?([^";\s]+)/iu.exec(mimeType ?? "")?.[1];
        if (text !== undefined && declared !== undefined && !UTF8_LABEL.test(declared)) {
          return yield* new ApiFailure({
            status: 422,
            message: `text is UTF-8, but mimeType declares charset ${declared}. Send contentBase64 for bytes in another charset.`,
          });
        }
        const data = text !== undefined ? bytes(text) : decodeBase64(contentBase64 ?? "");
        if (data === undefined) {
          return yield* new BadArguments({ message: "contentBase64 is not valid base64." });
        }
        const sha256 = sha256Bytes(data);
        // Text is text unless the caller says more, so `pressbed_read_text` can read it back.
        const type = mimeType ?? (text === undefined ? undefined : "text/plain");
        yield* requestJson(env, {
          method: "PUT",
          path: `/api/blobs/${sha256}`,
          body: { data, type: type ?? "application/octet-stream" },
        });
        return yield* sendJson(env, "POST", "/api/files", { ...rest, sha256, mimeType: type });
      }),
  }),
  tool({
    name: "pressbed_tag",
    description: "Change the tags of a draft: replace them with tags, or add and remove some.",
    access: "rw",
    input: Schema.Struct({
      ref: Ref,
      tags: Schema.optionalKey(Tags),
      add: Schema.optionalKey(Tags),
      remove: Schema.optionalKey(Tags),
    }),
    run: (env, { ref, tags, add, remove }) =>
      sendJson(env, "PATCH", draftPath(ref), { tags, addTags: add, removeTags: remove }),
  }),
  ...(["trash", "restore", "reindex"] as const).map((action) =>
    tool({
      name: `pressbed_${action}`,
      description: {
        trash: "Move a draft to the trash. Its internet links stop working.",
        restore: "Bring a draft back from the trash.",
        reindex:
          "Run the ingest pipeline on a draft again: text, summary, transcript and previews.",
      }[action],
      access: "rw",
      input: Schema.Struct({ ref: Ref }),
      run: (env, { ref }) => postEmpty(env, draftPath(ref, action)),
    }),
  ),
];

// --- JSON-RPC ----------------------------------------------------------------------------------

/**
 * The one revision this endpoint speaks. It takes one message per request, and an older revision
 * allows a batch. A client that asks for another revision gets this one and decides to go on or not.
 */
const PROTOCOL_VERSION = "2025-06-18";

const Message = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Number])),
  method: Schema.String,
  params: Schema.optionalKey(Schema.Unknown),
});

const CallParams = Schema.Struct({
  name: Schema.String,
  arguments: Schema.optionalKey(Schema.Unknown),
});

type Id = string | number | null;

const rpcResult = (id: Id, result: unknown, status = 200): Reply =>
  json(status, { jsonrpc: "2.0", id, result });

const rpcError = (status: number, id: Id, code: number, message: string): Reply =>
  json(status, { jsonrpc: "2.0", id, error: { code, message } });

const toolResult = (text: string, isError: boolean, structured?: unknown): unknown => ({
  content: [{ type: "text", text }],
  ...(Predicate.isObject(structured) && !Array.isArray(structured)
    ? { structuredContent: structured }
    : {}),
  isError,
});

const INSTRUCTIONS =
  "Pressbed stores documents, files, media and sites. Search with pressbed_search, then read a draft with pressbed_get or pressbed_read_text.";

const decodeCall = Schema.decodeUnknownOption(CallParams);
const decodeMessage = Schema.decodeUnknownOption(Message);

// --- Cartridge tools ---------------------------------------------------------------------------

/** The tools that the served cartridges add. They run in this process, not as sub-requests. */
const CARTRIDGE_TOOLS = mcpToolSpecs();

const isInvalidInput = Schema.is(InvalidInput);

const READ_ONLY_TEXT = "Pressbed is read-only. Writes are paused.";

/** Who calls: the key's scope, its identity and, for a turn token, the one draft it is bound to. */
export interface Principal {
  readonly scope: McpScope;
  readonly identity: Doc;
  readonly draftId: string | undefined;
}

const cartridgeFailure = (id: Id, error: unknown): Reply => {
  const { status, message } = failureDetailsOf(failureReply(error));
  return status === 401 || status === 403
    ? rpcError(status, id, -32001, message)
    : rpcResult(id, toolResult(message, true));
};

/** A turn token reaches one draft. A ref that names another draft is a 404, as over HTTP. */
const turnBound = (
  env: Env,
  principal: Principal,
  args: unknown,
): Effect.Effect<boolean, StoreError> => {
  const ref = asString(asDoc(args)?.["ref"]);
  if (ref === undefined || principal.draftId === undefined) {
    return Effect.succeed(false);
  }
  return Effect.map(
    env.ctx.shared.store.resolveDraft(ref),
    (resolved) => resolved !== undefined && draftIdOf(resolved) === principal.draftId,
  );
};

const runCartridgeTool = (
  env: Env,
  principal: Principal,
  id: Id,
  spec: McpToolSpec,
  args: unknown,
): Effect.Effect<Reply, StoreError> =>
  Effect.gen(function* () {
    const { ctx } = env;
    const who = yield* withRoles(ctx, principal.identity);
    const identity = asIdentity(who);
    const accountId = identity?.accountId;
    if (identity === null || typeof accountId !== "string") {
      return rpcError(401, id, -32001, "Sign in with an account key.");
    }
    if (principal.scope === "turn" && !(yield* turnBound(env, principal, args))) {
      return rpcError(404, id, -32001, "Draft not found.");
    }
    const write = !spec.annotations.readOnlyHint;
    if (write) {
      const wait = yield* artifactRateLimit(ctx, accountId);
      if (wait > 0) {
        return rpcError(429, id, -32002, `Too many requests. Retry in ${wait}s.`);
      }
    }
    const caller = hostCallerOf({
      identity: { ...identity, accountId },
      thread: str(principal.identity["threadId"]),
      // `who` carries the instance role and workspace roles that the access check reads.
      scope: principal.scope,
      boundDraftId: principal.draftId,
    });
    const run = Effect.result(executeMcpTool(hostEnv(ctx), caller, spec, args));
    // Every write is admitted by the fence, so a freeze waits for it and a fenced one never starts.
    const admitted = write ? yield* ctx.shared.writeFence.admit(run) : Option.some(yield* run);
    if (Option.isNone(admitted)) {
      return rpcResult(id, toolResult(READ_ONLY_TEXT, true));
    }
    const outcome = admitted.value;
    if (Result.isFailure(outcome)) {
      const failure = outcome.failure;
      return isInvalidInput(failure)
        ? rpcError(200, id, -32602, `Invalid arguments: ${messageOf(failure)}`)
        : cartridgeFailure(id, failure);
    }
    if (write) {
      yield* auditEvent(
        ctx,
        artifactEventName(spec.name),
        principal.identity,
        "draft",
        asString(asDoc(args)?.["ref"]) ?? null,
        { detail: { capability: spec.name, surface: "mcp" } },
      );
    }
    return rpcResult(id, toolResult(JSON.stringify(outcome.success), false, outcome.success));
  });

const callTool = (
  env: Env,
  principal: Principal,
  id: Id,
  params: unknown,
): Effect.Effect<Reply> => {
  const parsed = decodeCall(params);
  if (Option.isNone(parsed)) {
    return Effect.succeed(rpcError(200, id, -32602, "Invalid params: name is required."));
  }
  const { name } = parsed.value;
  const cartridge = CARTRIDGE_TOOLS.find((candidate) => candidate.name === name);
  // A turn token comes first: it may call the listed cartridge tools and nothing else, whatever
  // `access` says, and a `ro` or `rw` check never runs for it.
  if (principal.scope === "turn") {
    return cartridge !== undefined && TURN_ALLOWED_TOOLS.has(name)
      ? runCartridgeTool(env, principal, id, cartridge, parsed.value.arguments).pipe(
          Effect.catch(() => Effect.succeed(rpcError(500, id, -32603, "Internal error."))),
        )
      : Effect.succeed(rpcError(403, id, -32001, "This token may not call that tool."));
  }
  if (cartridge !== undefined && !TOOLS.some((candidate) => candidate.name === name)) {
    return cartridge.access === "ro" || principal.scope === "rw"
      ? runCartridgeTool(env, principal, id, cartridge, parsed.value.arguments).pipe(
          Effect.catch(() => Effect.succeed(rpcError(500, id, -32603, "Internal error."))),
        )
      : Effect.succeed(rpcError(403, id, -32001, "This key may not call that tool."));
  }
  const found = TOOLS.find((candidate) => candidate.name === name);
  if (found === undefined) {
    return Effect.succeed(rpcError(200, id, -32602, `Unknown tool: ${name}`));
  }
  if (found.name === "pressbed_publish_ui" && principal.scope !== "rw") {
    return Effect.succeed(rpcError(403, id, -32001, "This key may not call that tool."));
  }
  return found.run(env, parsed.value.arguments).pipe(
    Effect.match({
      onSuccess: (value) => rpcResult(id, toolResult(JSON.stringify(value), false, value)),
      onFailure: (failure): Reply =>
        Predicate.isTagged(failure, "BadArguments")
          ? rpcError(200, id, -32602, `Invalid arguments: ${failure.message}`)
          : failure.status === 401 || failure.status === 403
            ? rpcError(failure.status, id, -32001, failure.message)
            : rpcResult(id, toolResult(failure.message, true)),
    }),
  );
};

/** The tools a principal may see. A turn token is decided first, by the explicit allow-list. */
const listedTools = (principal: Principal): ReadonlyArray<ListedTool> => {
  const { scope } = principal;
  const cartridge = CARTRIDGE_TOOLS.filter((listed) =>
    scope === "turn"
      ? TURN_ALLOWED_TOOLS.has(listed.name)
      : listed.access === "ro" || scope === "rw",
  ).map(({ name, description, inputSchema, access }): ListedTool => ({
    name,
    description,
    inputSchema,
    access,
  }));
  return scope === "turn"
    ? cartridge
    : [...TOOLS.filter((listed) => listed.access === "ro" || scope === "rw"), ...cartridge];
};

const handle = (
  env: Env,
  principal: Principal,
  message: typeof Message.Type,
): Effect.Effect<Reply> => {
  const id = message.id ?? null;
  if (message.id === undefined) {
    // A notification gets no answer.
    return Effect.succeed(empty(202));
  }
  if (message.method === "initialize") {
    return Effect.succeed(
      rpcResult(id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "pressbed", version: env.ctx.shared.buildId },
        instructions: INSTRUCTIONS,
      }),
    );
  }
  if (message.method === "ping") {
    return Effect.succeed(rpcResult(id, {}));
  }
  if (message.method === "tools/list") {
    return Effect.succeed(
      rpcResult(id, {
        tools: listedTools(principal).map(({ name, description, inputSchema, access }) => ({
          name,
          description,
          inputSchema,
          annotations: { readOnlyHint: access === "ro" },
        })),
      }),
    );
  }
  if (message.method === "tools/call") {
    return callTool(env, principal, id, message.params);
  }
  return Effect.succeed(rpcError(200, id, -32601, `Method not found: ${message.method}`));
};

/** The Bearer key's scope and identity. A request without a valid key ends with 401. */
const keyScope = (ctx: Ctx): Effect.Effect<Principal, Early | StoreError> =>
  Effect.gen(function* () {
    if (!/^Bearer\s+\S+$/iu.test(ctx.header("Authorization") ?? "")) {
      return yield* stop(unauthorized());
    }
    const identity = yield* apiIdentity(ctx);
    if (identity === undefined) {
      return yield* stop(unauthorized());
    }
    const scope: McpScope =
      identity["apiKeyScope"] === "ro" ? "ro" : identity["apiKeyScope"] === "turn" ? "turn" : "rw";
    return { scope, identity, draftId: asString(identity["draftId"]) };
  });

/**
 * The request body. A streamed body has no Content-Length: the Worker buffers it and sets one, so
 * on Node it is read here, up to the same cap, to give both runtimes one behaviour.
 */
const readMcpBody = (ctx: Ctx): Effect.Effect<Uint8Array, Early> => {
  const stream = ctx.bodyStream;
  if (stream === undefined || ctx.headerAll("Content-Length").length > 0) {
    return readLargeBody(ctx);
  }
  return Effect.gen(function* () {
    const raw = yield* readStream(stream, MAX_REQUEST_BYTES + 1);
    if (raw.byteLength > MAX_REQUEST_BYTES) {
      return yield* failJson(413, "Upload body too large.");
    }
    if (raw.byteLength === 0) {
      return yield* failJson(400, "Request body must not be empty.");
    }
    return raw;
  });
};

/** `POST /mcp`. `dispatch` is the one that routes the tools' own requests. */
export const mcpRequest = (
  ctx: Ctx,
  dispatch: Dispatch,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.flatMap(keyScope(ctx), (principal) => mcpServe(ctx, dispatch, principal));

/**
 * Serve one `/mcp` message for a principal that is already known. A turn token is verified where
 * the identity is read, so tests and the token check meet at this seam.
 */
export const mcpServe = (
  ctx: Ctx,
  dispatch: Dispatch,
  principal: Principal,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const raw = yield* readMcpBody(ctx);
    const payload = Option.flatMap(Option.fromUndefinedOr(decodeUtf8(raw)), parseJson);
    if (Option.isNone(payload)) {
      return rpcError(400, null, -32700, "Parse error: the body must be UTF-8 JSON.");
    }
    const value = asDoc(payload.value);
    if (
      value !== undefined &&
      !Object.hasOwn(value, "method") &&
      (Object.hasOwn(value, "result") || Object.hasOwn(value, "error"))
    ) {
      // The reply of a client to a request. This server sends none, so there is nothing to match.
      return empty(202);
    }
    const message = decodeMessage(payload.value);
    if (Option.isNone(message)) {
      return rpcError(400, null, -32600, "Invalid request: send one JSON-RPC 2.0 message.");
    }
    return yield* handle({ ctx, dispatch }, principal, message.value);
  });

/** The reply to a method that `/mcp` does not take. */
export const mcpMethodNotAllowed = (): Reply =>
  json(
    405,
    {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32000, message: "POST a JSON-RPC message to /mcp." },
    },
    [["Allow", "POST"]],
  );
