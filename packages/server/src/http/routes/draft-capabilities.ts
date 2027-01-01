/** The draft capabilities reuse the HTTP handlers with the original request identity and limits. */
import { defineContract, implement, InvalidInput } from "@pressbed/capability";
import type { InputSchema, PlainSchema } from "@pressbed/capability";
import { bundle } from "@pressbed/ui/bundler";
import { verifyHtml } from "@pressbed/ui/verify";
import { Context, Effect, Option, Schema } from "effect";
import { sha256Bytes } from "../../store/blob-store.ts";
import { asDoc, asString } from "../../store/util.ts";
import type { Doc } from "../../store/util.ts";
import { decodeUtf8 } from "../body.ts";
import { bytes } from "../context.ts";
import type { Ctx, Reply } from "../context.ts";
import { parseJson } from "../security.ts";

export type Dispatch = (ctx: Ctx) => Effect.Effect<Reply>;

export interface Env {
  readonly ctx: Ctx;
  readonly dispatch: Dispatch;
}

/** The API refused a tool's request. `status` and `message` are the route's own. */
export class ApiFailure extends Schema.TaggedError<ApiFailure, { readonly brand: unique symbol }>()(
  "ApiFailure",
  {
    status: Schema.Int,
    message: Schema.String,
  },
) {}

export class DraftDispatch extends Context.Service<DraftDispatch, Env>()(
  "@pressbed/server/DraftDispatch",
) {}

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
    if (ctx.mcpAccess && name === "authorization") continue;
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
export const readStream = (
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Effect.Effect<Uint8Array> =>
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

const Draft = Schema.Record(Schema.String, Schema.Unknown);
const DraftReply = Schema.StructWithRest(Schema.Struct({ ok: Schema.Boolean, draft: Draft }), [
  Draft,
]);
const Page = Schema.Struct({
  ok: Schema.Boolean,
  drafts: Schema.Array(Draft),
  offset: Schema.Int,
  total: Schema.Int,
});
const Upload = Schema.StructWithRest(
  Schema.Struct({ ok: Schema.Boolean, draftId: Schema.String }),
  [Draft],
);
const TextWindow = Schema.Struct({
  ok: Schema.Boolean,
  kind: Schema.String,
  mimeType: Schema.optionalKey(Schema.String),
  text: Schema.String,
  offset: Schema.Int,
  bytes: Schema.Int,
  totalBytes: Schema.Int,
  nextOffset: Schema.optionalKey(Schema.Int),
});
const Action = Schema.StructWithRest(Schema.Struct({ ok: Schema.Boolean }), [Draft]);

const draftCapability = <I extends InputSchema, O extends PlainSchema>(definition: {
  readonly name: string;
  readonly mcpName: string;
  readonly description: string;
  readonly annotations: {
    readonly title: string;
    readonly readOnly?: boolean;
    readonly idempotent?: boolean;
    readonly destructive?: boolean;
  };
  readonly input: I;
  readonly output: O;
  readonly run: (env: Env, args: I["Type"]) => Effect.Effect<unknown, ApiFailure | InvalidInput>;
}) => {
  const contract = defineContract(definition.name, {
    ...definition,
    failure: Schema.Union([ApiFailure, InvalidInput]),
    surfaces: ["mcp"],
  });
  const decodeReply = Schema.decodeUnknownEffect(definition.output);
  return implement(contract, (args) =>
    Effect.gen(function* () {
      const env = yield* DraftDispatch;
      const value = yield* definition.run(env, args);
      return yield* decodeReply(value).pipe(
        Effect.mapError(() => new ApiFailure({ status: 502, message: "Invalid draft response." })),
      );
    }),
  );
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
      message: `This file declares the charset ${label}, which read_text cannot read. Use get_draft for its download URL.`,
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
        message: "Only a document or a file has text. Use get_draft to list the files of a site.",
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
        message: "This file is not text. Use get_draft for its download URL.",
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

export const draftCapabilities = [
  draftCapability({
    name: "pressbed_list",
    description:
      "List your drafts from newest to oldest. Filter by tag or view and use offset to fetch another page.",
    annotations: { title: "List drafts", readOnly: true, idempotent: true },
    mcpName: "list_drafts",
    output: Page,
    input: Schema.Struct({
      view: Schema.optionalKey(Views).annotate({
        description: "Draft view to search. Defaults to active.",
      }),
      tag: Schema.optionalKey(Schema.String).annotate({
        description: "Only include drafts with this tag.",
      }),
      limit: Schema.optionalKey(Count(MAX_LIST_LIMIT)).annotate({
        description: "Maximum entries to return in this page.",
      }),
      offset: Schema.optionalKey(Offset).annotate({ description: "Number of entries to skip." }),
    }),
    run: (env, args) =>
      listDrafts(env, { view: args.view, tag: args.tag }, args.limit, args.offset),
  }),
  draftCapability({
    name: "pressbed_search",
    description:
      "Search your drafts by title, tags or indexed text. Each hit includes the draft ID and a snippet.",
    annotations: { title: "Search drafts", readOnly: true, idempotent: true },
    mcpName: "search_drafts",
    output: Page,
    input: Schema.Struct({
      query: Schema.String.check(Schema.isMinLength(1)).annotate({
        description: "Words or phrases to find in drafts.",
      }),
      view: Schema.optionalKey(Views).annotate({
        description: "Draft view to search. Defaults to active.",
      }),
      limit: Schema.optionalKey(Count(MAX_LIST_LIMIT)).annotate({
        description: "Maximum entries to return in this page.",
      }),
      offset: Schema.optionalKey(Offset).annotate({ description: "Number of entries to skip." }),
    }),
    run: (env, args) =>
      listDrafts(env, { q: args.query, view: args.view }, args.limit, args.offset),
  }),
  draftCapability({
    name: "pressbed_get",
    description:
      "Read one draft: its metadata, plus any of summary, transcript, files (one page) and a download URL. " +
      "Without include, you get the summary and the download URL.",
    annotations: { title: "Get draft", readOnly: true, idempotent: true },
    mcpName: "get_draft",
    output: DraftReply,
    input: Schema.Struct({
      ref: Ref,
      include: Schema.optionalKey(
        Schema.Array(Schema.Literals(["summary", "transcript", "files", "download"])),
      ).annotate({ description: "Extra fields to return. Defaults to summary and download." }),
      offset: Schema.optionalKey(Offset).annotate({ description: "Number of entries to skip." }),
      limit: Schema.optionalKey(Count(500)).annotate({
        description: "Maximum entries to return in this page.",
      }),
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
                    () => Effect.undefined,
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
  draftCapability({
    name: "pressbed_read_text",
    description:
      "Read the text of a document or a text file, one window at a time. " +
      "The reply says where the next window starts.",
    annotations: { title: "Read text", readOnly: true, idempotent: true },
    mcpName: "read_text",
    output: TextWindow,
    input: Schema.Struct({
      ref: Ref,
      offset: Schema.optionalKey(Offset).annotate({
        description: "Byte offset from the previous text window.",
      }),
      maxBytes: Schema.optionalKey(Count(MAX_TEXT_BYTES)).annotate({
        description: "Maximum bytes of text per window. Defaults to 65536.",
      }),
    }),
    run: (env, args) =>
      readText(env, args.ref, args.offset ?? 0, args.maxBytes ?? DEFAULT_TEXT_BYTES),
  }),
  draftCapability({
    name: "pressbed_put_doc",
    description:
      "Publish a Markdown or plain-text document. Send draftId or an existing slug to add a version.",
    annotations: { title: "Upsert draft" },
    mcpName: "upsert_draft",
    output: Upload,
    input: Schema.Struct({
      content: Schema.String.check(Schema.isMinLength(1)).annotate({
        description: "Markdown or plain text to publish.",
      }),
      format: Schema.optionalKey(Schema.Literals(["markdown", "text"])).annotate({
        description: "Source format of the document.",
      }),
      filename: Schema.optionalKey(Schema.String).annotate({
        description: "File name including its extension.",
      }),
      slug: Schema.optionalKey(Schema.String).annotate({
        description: "Custom URL slug for the draft.",
      }),
      description: Schema.optionalKey(Schema.String).annotate({
        description: "Short description of the draft.",
      }),
      draftId: Schema.optionalKey(Schema.String).annotate({
        description: "Existing draft ID to update in place.",
      }),
      tags: Schema.optionalKey(Tags).annotate({ description: "Tags to assign to the draft." }),
    }),
    run: (env, args) => sendJson(env, "POST", "/api/uploads", args),
  }),
  draftCapability({
    name: "pressbed_publish_ui",
    description:
      "Bundle and strictly verify a Pressbed UI HTML page, then publish it. " +
      "Compiles inline data-viz-data charts and refuses pages with errors (or warnings when strict is true) before creating a draft.",
    annotations: { title: "Publish UI" },
    mcpName: "publish_ui",
    output: Upload,
    input: Schema.Struct({
      html: Schema.String.check(Schema.isMinLength(1)).annotate({
        description: "HTML page with Pressbed UI markup.",
      }),
      filename: Schema.optionalKey(Schema.String).annotate({
        description: "File name including its extension.",
      }),
      slug: Schema.optionalKey(Schema.String).annotate({
        description: "Custom URL slug for the draft.",
      }),
      description: Schema.optionalKey(Schema.String).annotate({
        description: "Short description of the draft.",
      }),
      draftId: Schema.optionalKey(Schema.String).annotate({
        description: "Existing draft ID to update in place.",
      }),
      tags: Schema.optionalKey(Tags).annotate({ description: "Tags to assign to the draft." }),
      target: Schema.optionalKey(Schema.Literal("standalone")).annotate({
        description: "Output format for the HTML bundle.",
      }),
      strict: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Reject warnings as well as errors. Defaults to true.",
      }),
      allowCustomJs: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Allow custom JavaScript during verification.",
      }),
      allowExternalAssets: Schema.optionalKey(Schema.Boolean).annotate({
        description: "Allow references to external assets.",
      }),
    }),
    run: (env, args) =>
      Effect.gen(function* () {
        const [bundledHtml, meta] = bundle(args.html, "standalone");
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
  draftCapability({
    name: "pressbed_put_file",
    description:
      "Store a file as a draft. Send text or contentBase64, not both. " +
      "The size and type limits of the HTTP upload apply. Use `pressbed put` for a large file.",
    annotations: { title: "Upload file" },
    mcpName: "upload_file",
    output: DraftReply,
    input: Schema.Struct({
      filename: Schema.String.check(Schema.isMinLength(1)).annotate({
        description: "File name including its extension.",
      }),
      text: Schema.optionalKey(Schema.String).annotate({
        description: "UTF-8 file content. Omit contentBase64 when set.",
      }),
      contentBase64: Schema.optionalKey(Schema.String).annotate({
        description: "File bytes encoded as base64. Omit text when set.",
      }),
      mimeType: Schema.optionalKey(Schema.String).annotate({
        description: "Media type of the file, including any charset.",
      }),
      title: Schema.optionalKey(Schema.String).annotate({
        description: "Title to display for the file.",
      }),
      description: Schema.optionalKey(Schema.String).annotate({
        description: "Short description of the draft.",
      }),
      slug: Schema.optionalKey(Schema.String).annotate({
        description: "Custom URL slug for the draft.",
      }),
      tags: Schema.optionalKey(Tags).annotate({ description: "Tags to assign to the draft." }),
    }),
    run: (env, { text, contentBase64, mimeType, ...rest }) =>
      Effect.gen(function* () {
        if ((text === undefined) === (contentBase64 === undefined)) {
          return yield* new InvalidInput({ message: "Send either text or contentBase64." });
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
          return yield* new InvalidInput({ message: "contentBase64 is not valid base64." });
        }
        const sha256 = sha256Bytes(data);
        // Text is text unless the caller says more, so `read_text` can read it back.
        const type = mimeType ?? (text === undefined ? undefined : "text/plain");
        yield* requestJson(env, {
          method: "PUT",
          path: `/api/blobs/${sha256}`,
          body: { data, type: type ?? "application/octet-stream" },
        });
        return yield* sendJson(env, "POST", "/api/files", { ...rest, sha256, mimeType: type });
      }),
  }),
  draftCapability({
    name: "pressbed_tag",
    description:
      "Change the tags of a draft. Replace the whole list with tags or send the tags to add and remove.",
    annotations: { title: "Tag draft", idempotent: true },
    mcpName: "tag_draft",
    output: DraftReply,
    input: Schema.Struct({
      ref: Ref,
      tags: Schema.optionalKey(Tags).annotate({ description: "Tags to assign to the draft." }),
      add: Schema.optionalKey(Tags).annotate({ description: "Tags to add to the existing set." }),
      remove: Schema.optionalKey(Tags).annotate({
        description: "Tags to remove from the existing set.",
      }),
    }),
    run: (env, { ref, tags, add, remove }) =>
      sendJson(env, "PATCH", draftPath(ref), { tags, addTags: add, removeTags: remove }),
  }),
  ...(["trash", "restore", "reindex"] as const).map((action) =>
    draftCapability({
      name: `pressbed_${action}`,
      description: {
        trash:
          "Move a draft to the trash. Its internet links stop working until you restore the draft.",
        restore:
          "Restore a draft from the trash by ID or slug. The draft appears in the active view again.",
        reindex:
          "Refresh the search index for one draft. Run ingest again to update text, summary, transcript and previews.",
      }[action],
      mcpName: {
        trash: "move_draft_to_trash",
        restore: "restore_draft",
        reindex: "refresh_draft_index",
      }[action],
      annotations: {
        title: {
          trash: "Move draft to trash",
          restore: "Restore draft",
          reindex: "Refresh draft index",
        }[action],
        destructive: action === "trash",
        idempotent: action !== "reindex",
      },
      output: Action,
      input: Schema.Struct({ ref: Ref }),
      run: (env, { ref }) => postEmpty(env, draftPath(ref, action)),
    }),
  ),
];
