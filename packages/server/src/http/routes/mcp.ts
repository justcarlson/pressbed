/**
 * MCP over Streamable HTTP, in JSON response mode: `POST /mcp` takes one JSON-RPC message and
 * answers with one JSON body. There is no SSE stream, so `GET /mcp` is a 405.
 *
 * The caller sends a Bearer API key. The key's scope picks the tool list, and nothing else: each
 * tool call runs as a request of its own through `dispatch`, with the caller's `Authorization`
 * header. The scope guard, the size limits, the rate limits, the audit log and the write fence
 * then act exactly as they do over HTTP, and a call above the key's scope is refused by the guard.
 */
import { Data, Effect, Option, Predicate, Schema } from "effect";
import { sha256Bytes } from "../../store/blob-store.ts";
import { asDoc, asString } from "../../store/util.ts";
import type { Doc } from "../../store/util.ts";
import type { StoreError } from "../../store/errors.ts";
import { decodeUtf8, readLargeBody } from "../body.ts";
import { bytes, empty, stop } from "../context.ts";
import type { Ctx, Early, Reply } from "../context.ts";
import { json, unauthorized } from "../reply.ts";
import { parseJson } from "../security.ts";
import { apiIdentity } from "../session.ts";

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

/** The body of a reply, or its first `limit` bytes when it streams. */
const replyBytes = (reply: Reply, limit: number): Effect.Effect<Uint8Array> => {
  const { body, stream } = reply;
  if (body !== undefined || stream === undefined) {
    return Effect.succeed(body ?? new Uint8Array());
  }
  return Effect.promise(async () => {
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
          // oxlint-disable-next-line executor/no-unknown-error-message -- the error is a typed SchemaError
          (error) => new BadArguments({ message: error.message }),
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

/** The dashboard list, cut to `limit` drafts. */
const listDrafts = (
  env: Env,
  query: {
    readonly q?: string | undefined;
    readonly view?: string | undefined;
    readonly tag?: string | undefined;
  },
  limit: number | undefined,
): Effect.Effect<unknown, ApiFailure> =>
  Effect.map(
    requestJson(env, {
      method: "GET",
      path: "/api/drafts",
      query: { view: query.view ?? "active", q: query.q, tag: query.tag },
    }),
    (found) => {
      const drafts = Array.isArray(found["drafts"])
        ? (found["drafts"] as ReadonlyArray<unknown>)
        : [];
      return {
        ok: true,
        total: drafts.length,
        drafts: drafts.slice(0, limit ?? DEFAULT_LIST_LIMIT),
      };
    },
  );

const DOWNLOAD_ROUTES: Readonly<Record<string, string>> = {
  file: "/f/{ref}/raw",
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

/** One window of text. `nextOffset` is absent at the end. */
const textWindow = (slice: Uint8Array, offset: number, total: number) => {
  const end = offset + slice.byteLength;
  return {
    text: new TextDecoder("utf-8").decode(slice),
    offset,
    bytes: slice.byteLength,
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
        ...textWindow(all.subarray(offset, offset + limit), offset, all.byteLength),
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
        headers: { Range: `bytes=${offset}-${offset + limit - 1}` },
      },
      limit,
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
    return {
      ok: true,
      kind,
      mimeType: type,
      ...textWindow(raw, start, totalOf(reply, raw.byteLength)),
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
      limit: Schema.optionalKey(Count(200)),
    }),
    run: (env, args) => listDrafts(env, { view: args.view, tag: args.tag }, args.limit),
  }),
  tool({
    name: "pressbed_search",
    description: "Search the text, title and tags of your drafts. Each hit has a snippet.",
    access: "ro",
    input: Schema.Struct({
      query: Schema.String.check(Schema.isMinLength(1)),
      view: Schema.optionalKey(Views),
      limit: Schema.optionalKey(Count(200)),
    }),
    run: (env, args) => listDrafts(env, { q: args.query, view: args.view }, args.limit),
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
          const pipeline =
            asDoc(
              (yield* requestJson(env, { method: "GET", path: draftPath(args.ref, "pipeline") }))[
                "draft"
              ],
            ) ?? {};
          out["pipelineStatus"] = pipeline["pipelineStatus"];
          if (include.has("summary")) {
            out["summary"] = pipeline["autoSummary"];
          }
          if (include.has("transcript")) {
            out["transcript"] = pipeline["transcript"];
          }
        }
        if (include.has("files")) {
          // A document or a plain file has no file list: the route answers 422, and `files` is null.
          const page = yield* requestJson(env, {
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
          out["downloadUrl"] =
            env.ctx.baseUrl.replace(/\/+$/u, "") + route.replace("{ref}", args.ref.toLowerCase());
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
        const data = text !== undefined ? bytes(text) : decodeBase64(contentBase64 ?? "");
        if (data === undefined) {
          return yield* new BadArguments({ message: "contentBase64 is not valid base64." });
        }
        const sha256 = sha256Bytes(data);
        yield* requestJson(env, {
          method: "PUT",
          path: `/api/blobs/${sha256}`,
          body: { data, type: mimeType ?? "application/octet-stream" },
        });
        return yield* sendJson(env, "POST", "/api/files", { ...rest, sha256, mimeType });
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

const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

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

const InitializeParams = Schema.Struct({ protocolVersion: Schema.String });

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
const decodeInitialize = Schema.decodeUnknownOption(InitializeParams);
const decodeMessage = Schema.decodeUnknownOption(Message);

const callTool = (env: Env, id: Id, params: unknown): Effect.Effect<Reply> => {
  const parsed = decodeCall(params);
  if (Option.isNone(parsed)) {
    return Effect.succeed(rpcError(200, id, -32602, "Invalid params: name is required."));
  }
  const found = TOOLS.find((candidate) => candidate.name === parsed.value.name);
  if (found === undefined) {
    return Effect.succeed(rpcError(200, id, -32602, `Unknown tool: ${parsed.value.name}`));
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

const handle = (
  env: Env,
  scope: "ro" | "rw",
  message: typeof Message.Type,
): Effect.Effect<Reply> => {
  const id = message.id ?? null;
  if (message.id === undefined) {
    // A notification gets no answer.
    return Effect.succeed(empty(202));
  }
  if (message.method === "initialize") {
    const asked = Option.getOrUndefined(decodeInitialize(message.params))?.protocolVersion;
    const version = PROTOCOL_VERSIONS.find((known) => known === asked) ?? PROTOCOL_VERSIONS[0];
    return Effect.succeed(
      rpcResult(id, {
        protocolVersion: version,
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
        tools: TOOLS.filter((listed) => listed.access === "ro" || scope === "rw").map(
          ({ name, description, inputSchema, access }) => ({
            name,
            description,
            inputSchema,
            annotations: { readOnlyHint: access === "ro" },
          }),
        ),
      }),
    );
  }
  if (message.method === "tools/call") {
    return callTool(env, id, message.params);
  }
  return Effect.succeed(rpcError(200, id, -32601, `Method not found: ${message.method}`));
};

/** The Bearer key's scope. A request without a valid key ends with 401. */
const keyScope = (ctx: Ctx): Effect.Effect<"ro" | "rw", Early | StoreError> =>
  Effect.gen(function* () {
    if (!/^Bearer\s+\S+$/iu.test(ctx.header("Authorization") ?? "")) {
      return yield* stop(unauthorized());
    }
    const identity = yield* apiIdentity(ctx);
    if (identity === undefined) {
      return yield* stop(unauthorized());
    }
    return identity["apiKeyScope"] === "ro" ? "ro" : "rw";
  });

/** `POST /mcp`. `dispatch` is the one that routes the tools' own requests. */
export const mcpRequest = (
  ctx: Ctx,
  dispatch: Dispatch,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const scope = yield* keyScope(ctx);
    const raw = yield* readLargeBody(ctx);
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
    return yield* handle({ ctx, dispatch }, scope, message.value);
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
