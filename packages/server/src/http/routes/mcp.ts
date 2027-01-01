/** Streamable HTTP with one JSON-RPC message per request. */
import { InvalidInput } from "@pressbed/capability";
import { Brand } from "@pressbed/core";
import type { McpToolSpec } from "@pressbed/capability";
import { Effect, Option, Predicate, Result, Schema } from "effect";
import {
  executeNativePrompts,
  executeMcpTool,
  failureReply,
  mcpToolSpecs,
  TURN_ALLOWED_TOOLS,
} from "../../cartridges.ts";
import { ApiFailure, draftCapabilities, readStream } from "./draft-capabilities.ts";
import type { Dispatch, Env } from "./draft-capabilities.ts";
import { draftIdOf } from "../../store/drafts.ts";
import { asDoc, asString } from "../../store/util.ts";
import type { Doc } from "../../store/util.ts";
import type { StoreError } from "../../store/errors.ts";
import { decodeUtf8, readLargeBody } from "../body.ts";
import { empty, stop } from "../context.ts";
import type { Ctx, Early, Reply } from "../context.ts";
import { failJson, json, unauthorized } from "../reply.ts";
import { constantTimeEqual, MAX_REQUEST_BYTES, parseJson } from "../security.ts";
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

// --- JSON-RPC ----------------------------------------------------------------------------------

const PROTOCOL_VERSION = "2025-11-25";
const negotiate = (requested: unknown) =>
  requested === "2025-06-18" ? requested : PROTOCOL_VERSION;

const Message = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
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

export const INSTRUCTIONS =
  "Find drafts with search_drafts. Use get_draft for metadata and read_text for content. " +
  "Find reusable prompts with list_prompts, inspect variables with get_prompt and save changes with upsert_prompt.";

const decodeCall = Schema.decodeUnknownOption(CallParams);
const decodeMessage = Schema.decodeUnknownOption(Message);

// --- Cartridge tools ---------------------------------------------------------------------------

const tools = mcpToolSpecs();
const httpDispatched = new Set(draftCapabilities.map(({ contract }) => contract.name));
const byName = new Map(
  tools.flatMap(
    (spec) =>
      [
        [spec.name, spec],
        [spec.contractName, spec],
      ] as const,
  ),
);
const allowed = (scope: McpScope, spec: McpToolSpec) =>
  scope === "turn"
    ? TURN_ALLOWED_TOOLS.has(spec.contractName)
    : scope === "rw" || spec.access === "ro";

export const listedTools = (scope: McpScope) =>
  tools
    .filter((spec) => allowed(scope, spec))
    .map(({ name, title, description, inputSchema, outputSchema, annotations }) => ({
      name,
      title,
      description,
      inputSchema,
      outputSchema,
      annotations,
    }));

const isApiFailure = Schema.is(ApiFailure);
const isInvalidInput = Schema.is(InvalidInput);

const READ_ONLY_TEXT = "Pressbed is read-only. Writes are paused.";

/** Who calls: the key's scope, its identity and, for a turn token, the one draft it is bound to. */
export interface Principal {
  readonly scope: McpScope;
  readonly identity: Doc;
  readonly draftId: string | undefined;
}

const cartridgeFailure = (id: Id, error: unknown): Reply => {
  const { status, message } = isApiFailure(error) ? error : failureDetailsOf(failureReply(error));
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

const identify = Effect.fn("mcp.identify")(function* (ctx: Ctx, principal: Principal) {
  const who = yield* withRoles(ctx, principal.identity);
  const identity = asIdentity(who);
  const accountId = identity?.accountId;
  if (identity === null || typeof accountId !== "string") {
    return undefined;
  }
  return hostCallerOf({
    identity: { ...identity, accountId },
    thread: str(principal.identity["threadId"]),
    // `who` carries the instance role and workspace roles that the access check reads.
    scope: principal.scope,
    boundDraftId: principal.draftId,
  });
});

const promptRequest = (
  ctx: Ctx,
  principal: Principal,
  id: Id,
  method: "prompts/list" | "prompts/get",
  params: unknown,
) =>
  Effect.gen(function* () {
    if (principal.scope === "turn")
      return rpcError(403, id, -32001, "This token cannot access prompts.");
    const caller = yield* identify(ctx, principal);
    if (caller === undefined) return rpcError(401, id, -32001, "Sign in with an account key.");
    const result = yield* Effect.result(executeNativePrompts(hostEnv(ctx), caller, method, params));
    if (Result.isSuccess(result)) return rpcResult(id, result.success);
    const failure = failureReply(result.failure);
    if (failure.status === 403) return rpcError(403, id, -32001, "Access denied.");
    return failure.status >= 500
      ? rpcError(500, id, -32603, "Internal error.")
      : rpcError(
          200,
          id,
          -32602,
          isInvalidInput(result.failure) ? result.failure.message : "Prompt not found.",
        );
  }).pipe(Effect.orElseSucceed(() => rpcError(500, id, -32603, "Internal error.")));

const runTool = (
  env: Env,
  principal: Principal,
  id: Id,
  spec: McpToolSpec,
  args: unknown,
): Effect.Effect<Reply, StoreError> =>
  Effect.gen(function* () {
    const { ctx } = env;
    const caller = yield* identify(ctx, principal);
    if (caller === undefined) return rpcError(401, id, -32001, "Sign in with an account key.");
    const accountId = caller.identity.accountId;
    if (principal.scope === "turn" && !(yield* turnBound(env, principal, args))) {
      return rpcError(404, id, -32001, "Draft not found.");
    }
    // Draft writes already take the HTTP rate limit, fence and audit path inside dispatch.
    const write = spec.access === "rw" && !httpDispatched.has(spec.contractName);
    if (write) {
      const wait = yield* artifactRateLimit(ctx, accountId);
      if (wait > 0) {
        return rpcError(429, id, -32002, `Too many requests. Retry in ${wait}s.`);
      }
    }
    const run = Effect.result(executeMcpTool(hostEnv(ctx), caller, spec, args, env));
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
        artifactEventName(spec.contractName),
        principal.identity,
        "draft",
        asString(asDoc(args)?.["ref"]) ??
          asString(asDoc(args)?.["draftId"]) ??
          asString(asDoc(outcome.success)?.["draftId"]) ??
          null,
        { detail: { capability: spec.contractName, surface: "mcp" } },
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
  const spec = byName.get(name);
  if (spec === undefined) {
    return Effect.succeed(
      principal.scope === "turn"
        ? rpcError(403, id, -32001, "This token may not call that tool.")
        : rpcError(200, id, -32602, `Unknown tool: ${name}`),
    );
  }
  if (!allowed(principal.scope, spec)) {
    return Effect.succeed(rpcError(403, id, -32001, "This key may not call that tool."));
  }
  return runTool(env, principal, id, spec, parsed.value.arguments).pipe(
    Effect.orElseSucceed(() => rpcError(500, id, -32603, "Internal error.")),
  );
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
        protocolVersion: negotiate(asDoc(message.params)?.["protocolVersion"]),
        capabilities: { tools: { listChanged: false }, prompts: { listChanged: false } },
        serverInfo: { name: "pressbed", version: env.ctx.shared.buildId },
        instructions: INSTRUCTIONS,
      }),
    );
  }
  if (message.method === "ping") {
    return Effect.succeed(rpcResult(id, {}));
  }
  if (message.method === "prompts/list" || message.method === "prompts/get") {
    return promptRequest(env.ctx, principal, id, message.method, message.params);
  }
  if (message.method === "tools/list") {
    return Effect.succeed(rpcResult(id, { tools: listedTools(principal.scope) }));
  }
  if (message.method === "tools/call") {
    return callTool(env, principal, id, message.params);
  }
  return Effect.succeed(rpcError(200, id, -32601, `Method not found: ${message.method}`));
};

const delegatedIdentity = Effect.fn("mcp.delegatedIdentity")(function* (ctx: Ctx, token: string) {
  const { config, store, oidc } = ctx.shared;
  const resource = config.auth.policy.personal?.mcp_resource;
  if (
    !resource ||
    !oidc ||
    !config.auth.modes.includes("oidc") ||
    constantTimeEqual(token, ctx.shared.token) ||
    token.startsWith(Brand.API_KEY_PREFIX) ||
    token.startsWith(Brand.LEGACY_API_KEY_PREFIX) ||
    /\.[a-f0-9]{64}$/u.test(token)
  )
    return undefined;
  const access = yield* oidc
    .introspect(token, resource)
    .pipe(Effect.orElseSucceed(() => undefined));
  if (access === undefined) return undefined;
  const principal = yield* store.principal(oidc.issuer, access.subject);
  if (!principal || principal["delegatedGrant"] === undefined) return undefined;
  const account = yield* store.account(String(principal["accountId"]));
  if (!account) return undefined;
  return yield* withRoles(ctx, {
    ...account,
    apiKeyId: "oauth",
    apiKeyScope: access.scope,
    issuer: oidc.issuer,
    subject: access.subject,
    issuedAt: access.issuedAt,
  });
});

/** The Bearer key's scope and identity. A request without a valid key ends with 401. */
const keyScope = (ctx: Ctx): Effect.Effect<Principal, Early | StoreError> =>
  Effect.gen(function* () {
    const token = /^Bearer\s+(\S+)$/iu.exec(ctx.header("Authorization") ?? "")?.[1];
    if (!token || ctx.headerAll("Authorization").length !== 1) {
      return yield* stop(unauthorized());
    }
    const identity = (yield* apiIdentity(ctx)) ?? (yield* delegatedIdentity(ctx, token));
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
  Effect.flatMap(keyScope(ctx), (principal) =>
    mcpServe(
      principal.identity["apiKeyId"] === "oauth" ? { ...ctx, mcpAccess: principal.identity } : ctx,
      dispatch,
      principal,
    ),
  );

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
    const reply = yield* handle({ ctx, dispatch }, principal, message.value);
    const requested =
      message.value.method === "initialize"
        ? asDoc(message.value.params)?.["protocolVersion"]
        : ctx.header("MCP-Protocol-Version");
    return {
      ...reply,
      headers: [...reply.headers, ["MCP-Protocol-Version", negotiate(requested)]],
    };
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
