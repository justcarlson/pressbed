/**
 * The HTTP projection of the artifact cartridge: `/api/a/...` and `/api/v2/openapi.json`.
 *
 * One router serves every capability that lists an `http` route, so a new capability needs no new
 * code here. Each request goes through the same sign-in, CSRF, write fence, rate limit and audit
 * log as the rest of the API; `cartridges.ts` supplies the host ports and the refusal mapping.
 * A cartridge that is `disabled` or `removed` serves no capability, so its routes fall through.
 */
import { toOpenApiSpec } from "@pressbed/capability";
import type { AnyCapability } from "@pressbed/capability";
import { Effect, Option, Result, Schema } from "effect";
import { failureReply, fileBytes, runCapability, servedCapabilities } from "../../cartridges.ts";
import type { HostCaller, HostEnv } from "../../cartridges.ts";
import type { StoreError } from "../../store/errors.ts";
import { siteTypeOf } from "../../store/sites.ts";
import { readLargeBody } from "../body.ts";
import { stop } from "../context.ts";
import type { Ctx, Early, Header, Reply } from "../context.ts";
import { dispositionOf } from "../file-serve.ts";
import { failJson, json, jsonError, queryValues, rateLimited, unauthorized } from "../reply.ts";
import { passiveKeyOf } from "../frame-lease.ts";
import { isMutation, requireMutation } from "../mutation.ts";
import {
  apiIdentity,
  asIdentity,
  auditEvent,
  hasBearer,
  nowSeconds,
  passiveBridgeIdentity,
  purposeKey,
  str,
  withRoles,
} from "../session.ts";
import { TURN_PURPOSE, mayMintTurn, mintTurnToken, refuseMint } from "../turn-token.ts";
import type { MintRefusal } from "../turn-token.ts";
import { contentLimits } from "./files.ts";
import {
  artifactEventName,
  artifactRateLimit,
  failureDetailsOf,
  hostCallerOf,
} from "./capability-glue.ts";

const OPENAPI_PATH = "/api/v2/openapi.json";
const MAX_DOC_BODY_BYTES = 2 * 1024 * 1024;

type Segment =
  | { readonly kind: "literal"; readonly text: string }
  | { readonly kind: "param"; readonly name: string; readonly rest: boolean };

interface Route {
  readonly capability: AnyCapability;
  readonly method: string;
  readonly segments: ReadonlyArray<Segment>;
}

/** The last `:path` segment of a template takes the rest of the path, so it may hold slashes. */
const compile = (capability: AnyCapability): Route | undefined => {
  const { http, surfaces } = capability.contract;
  if (http === undefined || !surfaces.includes("http")) {
    return undefined;
  }
  const parts = http.path.split("/").filter((part) => part !== "");
  const segments = parts.map((part, index): Segment =>
    part.startsWith(":")
      ? {
          kind: "param",
          name: part.slice(1),
          rest: part === ":path" && index === parts.length - 1,
        }
      : { kind: "literal", text: part },
  );
  return { capability, method: http.method, segments };
};

const decodeSegment = Option.liftThrowable(decodeURIComponent);

/** The path parameters of `parts` under a route, or `undefined` when it does not match. */
const matchRoute = (
  route: Route,
  parts: ReadonlyArray<string>,
): Readonly<Record<string, string>> | undefined => {
  const params: Record<string, string> = {};
  for (const [index, segment] of route.segments.entries()) {
    const part = parts[index];
    if (part === undefined) {
      return undefined;
    }
    if (segment.kind === "literal") {
      if (part !== segment.text) {
        return undefined;
      }
    } else if (segment.rest) {
      const tail = parts.slice(index).map((piece) => decodeSegment(piece));
      if (tail.some(Option.isNone)) {
        return undefined;
      }
      params[segment.name] = tail.map((piece) => Option.getOrElse(piece, () => "")).join("/");
      return params;
    } else {
      const value = decodeSegment(part);
      if (Option.isNone(value) || value.value === "") {
        return undefined;
      }
      params[segment.name] = value.value;
    }
  }
  return parts.length === route.segments.length ? params : undefined;
};

/** Compile each contract field's decoder once; contracts own their schema objects. */
const compileFieldDecoder = Schema.decodeUnknownOption;
type FieldDecoder = (value: unknown) => Option.Option<unknown>;
const fieldDecoders = new WeakMap<Schema.Top, FieldDecoder>();

const fieldDecoderOf = (field: Schema.Top): FieldDecoder => {
  const cached = fieldDecoders.get(field);
  if (cached !== undefined) {
    return cached;
  }
  const decode = compileFieldDecoder(field as Schema.Decoder<unknown>);
  const decoder: FieldDecoder = (value) => decode(value);
  fieldDecoders.set(field, decoder);
  return decoder;
};

/** Query values arrive as text: take the first reading the field's schema accepts. */
const coerce = (field: Schema.Top, raw: string): unknown => {
  const decode = fieldDecoderOf(field);
  const candidates: ReadonlyArray<unknown> = [
    raw,
    raw.trim() === "" ? raw : Number(raw),
    raw === "true" || raw === "1" ? true : raw === "false" || raw === "0" ? false : raw,
    raw.split(",").filter((item) => item !== ""),
  ];
  return candidates.find((candidate) => Option.isSome(decode(candidate))) ?? raw;
};

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const ETAG_RE = /^(?:W\/)?"?([0-9]{1,15})"?$/;

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isDocWrite = (name: string): boolean =>
  name === "artifact_doc_put" || name === "artifact_doc_patch";

/** The key scope the cartridges see. A session or a plain key has none. */
const keyScopeOf = (scope: unknown): HostCaller["scope"] =>
  scope === "ro" || scope === "rw" || scope === "turn" || scope === "node" ? scope : undefined;

/** The reads a passive Tailscale reader may make through the bridge. */
const BRIDGE_READS: ReadonlySet<string> = new Set([
  "artifact_get",
  "artifact_versions",
  "artifact_read_file",
  "artifact_doc_get",
  "artifact_doc_list",
]);

export const hostEnv = (ctx: Ctx): HostEnv => ({
  store: ctx.shared.store,
  auth: ctx.shared.config.auth,
  limits: contentLimits(ctx.shared.config),
  kdf: (purpose) => purposeKey(ctx, purpose),
  ...(ctx.shared.hub === undefined ? {} : { notify: ctx.shared.hub.notify }),
});

const failure = (error: unknown): Reply => {
  const { status, body } = failureDetailsOf(failureReply(error));
  const headers: ReadonlyArray<Header> =
    status === 409 && typeof body["rev"] === "number" ? [["ETag", `"${body["rev"]}"`]] : [];
  return json(status, body, headers);
};

/** A file read answers with its bytes unless the caller asks for the JSON envelope. */
const fileReply = (output: Readonly<Record<string, unknown>>): Reply => {
  const path = str(output["path"]) ?? "file";
  const bytes = fileBytes(
    output["encoding"] === "base64" ? "base64" : "utf8",
    str(output["content"]) ?? "",
  );
  return {
    status: 200,
    headers: [
      ["Content-Type", siteTypeOf(path) ?? "application/octet-stream"],
      ["Content-Disposition", dispositionOf("attachment", path.split("/").at(-1) ?? "file")],
      ["Content-Security-Policy", "sandbox; default-src 'none'"],
      ["X-Content-Type-Options", "nosniff"],
      ["Cache-Control", "private, no-store"],
      ["Content-Length", String(bytes.length)],
    ],
    body: bytes,
  };
};

const successReply = (name: string, ctx: Ctx, output: unknown): Reply => {
  if (
    name === "artifact_read_file" &&
    isRecord(output) &&
    !(ctx.header("Accept") ?? "").includes("application/json")
  ) {
    return fileReply(output);
  }
  const doc = isRecord(output) ? output["doc"] : undefined;
  const rev = isRecord(doc) ? doc["rev"] : undefined;
  return json(200, output, typeof rev === "number" ? [["ETag", `"${rev}"`]] : []);
};

/** The request as the contract input: query, then body, then path parameters (which win). */
const readInput = (
  route: Route,
  ctx: Ctx,
  params: Readonly<Record<string, string>>,
): Effect.Effect<Readonly<Record<string, unknown>>, Early> =>
  Effect.gen(function* () {
    const { contract } = route.capability;
    const fields: Readonly<Record<string, Schema.Top>> = contract.input.fields;
    const fromQuery = Object.fromEntries(
      Object.entries(queryValues(ctx.query))
        .filter(([key]) => key in fields && !(key in params))
        .map(([key, value]) => [key, coerce(fields[key] as Schema.Top, value)]),
    );
    const match = ctx.header("If-Match");
    const tag = match === undefined ? undefined : ETAG_RE.exec(match.trim());
    if (match !== undefined && tag === null) {
      return yield* failJson(400, "If-Match must be a document revision.");
    }
    const ifMatch = tag?.[1] === undefined ? {} : { ifMatch: Number(tag[1]) };
    if (route.method === "GET" || route.method === "DELETE") {
      return { ...fromQuery, ...ifMatch, ...params };
    }
    // A write takes its payload from the JSON body alone: a query string is a link a page can forge.
    const raw = yield* readLargeBody(ctx, {
      allowEmpty: true,
      ...(isDocWrite(contract.name) ? { maxBytes: MAX_DOC_BODY_BYTES } : {}),
    });
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const text = Option.liftThrowable((bytes: Uint8Array) => decoder.decode(bytes))(raw);
    const parsed = raw.byteLength === 0 ? Option.some(undefined) : Option.flatMap(text, decodeJson);
    if (Option.isNone(parsed)) {
      return yield* failJson(400, "Request body must be valid UTF-8 JSON.");
    }
    if (isDocWrite(contract.name)) {
      return { ...ifMatch, data: parsed.value, ...params };
    }
    if (parsed.value !== undefined && !isRecord(parsed.value)) {
      return yield* failJson(400, "JSON payload must be an object.");
    }
    return { ...ifMatch, ...parsed.value, ...params };
  });

const throttle = (ctx: Ctx, accountId: string, method: string): Effect.Effect<void, Early> =>
  method === "GET"
    ? Effect.void
    : Effect.flatMap(artifactRateLimit(ctx, accountId), (wait) =>
        wait > 0 ? stop(rateLimited(wait)) : Effect.void,
      );

const serve = (
  routes: ReadonlyArray<Route>,
  ctx: Ctx,
  method: string,
  parts: ReadonlyArray<string>,
): Effect.Effect<Reply | undefined, Early | StoreError> =>
  Effect.gen(function* () {
    const wanted = method === "HEAD" ? "GET" : method;
    const found = routes
      .filter((route) => route.method === wanted)
      .map((route) => ({ route, params: matchRoute(route, parts) }))
      .find((entry) => entry.params !== undefined);
    if (found?.params === undefined) {
      return undefined;
    }
    const { route, params } = found;
    // A write passes the mutation gate (CSRF headers for a browser, scope for a key); a read does not.
    const caught = isMutation(ctx.method) ? yield* requireMutation(ctx) : yield* apiIdentity(ctx);
    const keyed = yield* withRoles(ctx, caught);
    // The read bridge: with no key and no session, a passive Tailscale reader may read through the
    // proxy listener, same-origin. Only the read capabilities, and never a write. A request that
    // carries a Bearer token never falls back to it: a bad key stays a 401.
    const bridged =
      keyed === undefined &&
      !hasBearer(ctx) &&
      wanted === "GET" &&
      BRIDGE_READS.has(route.capability.contract.name)
        ? passiveBridgeIdentity(ctx)
        : undefined;
    const passiveKey = bridged === undefined ? undefined : passiveKeyOf(bridged);
    const passive = bridged !== undefined && passiveKey !== undefined;
    const who = passive ? { ...bridged, accountId: passiveKey } : keyed;
    const identity = asIdentity(who);
    const accountId = identity?.accountId;
    if (who === undefined || identity === null || typeof accountId !== "string") {
      return unauthorized();
    }
    yield* throttle(ctx, accountId, wanted);
    const raw = yield* readInput(route, ctx, params);
    const { contract } = route.capability;
    const decoded = yield* Effect.result(Schema.decodeUnknownEffect(contract.input)(raw));
    if (Result.isFailure(decoded)) {
      return jsonError(400, decoded.failure.message);
    }
    const caller = hostCallerOf({
      identity: { ...identity, accountId },
      thread: str(who["threadId"]),
      scope: keyScopeOf(who["apiKeyScope"]),
      boundDraftId: str(who["draftId"]),
      passive,
    });
    const ran = yield* Effect.result(
      runCapability(hostEnv(ctx), caller, route.capability, decoded.success),
    );
    const write = wanted !== "GET";
    const target = params["ref"] ?? null;
    const event = artifactEventName(contract.name);
    if (Result.isFailure(ran)) {
      const reply = failure(ran.failure);
      if (write && (reply.status === 401 || reply.status === 403)) {
        yield* auditEvent(ctx, event, who, "draft", target, { outcome: "denied" });
      }
      return reply;
    }
    if (write) {
      yield* auditEvent(ctx, event, who, "draft", target, {
        detail: { capability: contract.name },
      });
    }
    return successReply(contract.name, ctx, ran.success);
  });

/** The artifact ref of exactly `/api/a/<ref>/turn-token`, or `undefined` for any other path. */
const turnTokenRef = (path: string): string | undefined => {
  const parts = path.split("/");
  const ref = parts[3] === undefined ? Option.none() : decodeSegment(parts[3]);
  return parts.length === 5 &&
    parts[0] === "" &&
    parts[1] === "api" &&
    parts[2] === "a" &&
    parts[4] === "turn-token" &&
    Option.isSome(ref) &&
    ref.value !== ""
    ? ref.value
    : undefined;
};

const MintBody = Schema.fromJsonString(
  Schema.Struct({ threadId: Schema.String, issuedAt: Schema.optionalKey(Schema.Int) }),
);
const decodeMint = Schema.decodeUnknownOption(MintBody);
const MAX_MINT_BODY_BYTES = 1024;
const TURN_MINTS_PER_MINUTE = 60;

const MINT_REFUSALS: Readonly<Record<MintRefusal, readonly [number, string]>> = {
  expired: [410, "This turn is past its 24 hour limit. Start a new turn."],
  future: [400, "issuedAt must be a time in the past."],
  thread: [400, "threadId must be 1 to 128 letters, digits, dots, dashes or underscores."],
  draft: [404, "Artifact not found."],
};

/**
 * `POST /api/a/<ref>/turn-token`: a node key asks for the token of one agent turn. Only a `node`
 * key may ask. The token binds that artifact and one thread, lives 15 minutes, and a renewal
 * (the same call with `issuedAt` of the first token) cannot reach past 24 hours from the first.
 * The node's account must be able to read the artifact: a token never grants more than that.
 */
const mintTurn = (
  ctx: Ctx,
  ref: string,
  capabilities: ReadonlyArray<AnyCapability>,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const keyed = yield* withRoles(ctx, yield* requireMutation(ctx));
    const identity = asIdentity(keyed);
    const accountId = identity?.accountId;
    if (keyed === undefined || identity === null || typeof accountId !== "string") {
      return unauthorized();
    }
    if (str(keyed["apiKeyScope"]) !== "node") {
      return jsonError(403, "Only a node key may ask for a turn token.");
    }
    const wait = yield* ctx.shared.rateLimiter.allow(
      `turn-token:${accountId}`,
      TURN_MINTS_PER_MINUTE,
      60,
    );
    if (wait > 0) {
      return rateLimited(wait);
    }
    const raw = yield* readLargeBody(ctx, { maxBytes: MAX_MINT_BODY_BYTES });
    const text = Option.liftThrowable((bytes: Uint8Array) =>
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    )(raw);
    const body = Option.flatMap(text, decodeMint);
    if (Option.isNone(body)) {
      return jsonError(400, 'Send JSON like {"threadId": "..."}.');
    }
    const now = nowSeconds();
    const found = capabilities.find((capability) => capability.contract.name === "artifact_get");
    if (found === undefined) {
      return jsonError(404, "Artifact not found.");
    }
    const caller = hostCallerOf({
      identity: { ...identity, accountId },
      thread: undefined,
      scope: "node",
      boundDraftId: undefined,
    });
    const read = yield* Effect.result(runCapability(hostEnv(ctx), caller, found, { ref }));
    const artifact = Result.isSuccess(read) ? read.success : undefined;
    const view =
      isRecord(artifact) && isRecord(artifact["artifact"]) ? artifact["artifact"] : undefined;
    const draftId = view === undefined ? undefined : str(view["id"]);
    // A turn token lets an agent write on the draft, so only its owner or an editor may ask for
    // one. A viewer, commenter or interactor learns nothing: the answer is the same 404.
    if (view === undefined || draftId === undefined || !mayMintTurn(view)) {
      return jsonError(404, "Artifact not found.");
    }
    const input = {
      accountId,
      grantId: str(keyed["grantId"]),
      draftId,
      threadId: body.value.threadId,
      chainStart: body.value.issuedAt ?? now,
    };
    const refusal = refuseMint(input, now);
    if (refusal !== undefined) {
      const [status, message] = MINT_REFUSALS[refusal];
      return jsonError(status, message);
    }
    const minted = mintTurnToken(purposeKey(ctx, TURN_PURPOSE), input, now);
    yield* auditEvent(ctx, "artifact.turn_token", keyed, "draft", draftId, {
      detail: { threadId: input.threadId, expiresAt: minted.expiresAt },
    });
    // `json` already sends `Cache-Control: no-store`.
    return json(200, {
      token: minted.token,
      expiresAt: minted.expiresAt,
      draftId,
      threadId: input.threadId,
    });
  });

/** The OpenAPI document of the served contracts, under their `/api` prefix. */
const openApi = (
  ctx: Ctx,
  capabilities: ReadonlyArray<AnyCapability>,
): Effect.Effect<Reply, Early | StoreError> =>
  Effect.gen(function* () {
    const who = yield* withRoles(ctx, yield* apiIdentity(ctx));
    if (who === undefined || asIdentity(who) === null) {
      return unauthorized();
    }
    const spec = toOpenApiSpec(
      capabilities.map((capability) => capability.contract),
      { title: "Pressbed artifacts", version: "1" },
    );
    return json(200, {
      ...spec,
      paths: Object.fromEntries(
        Object.entries(spec.paths).map(([path, operations]) => [`/api${path}`, operations]),
      ),
    });
  });

export interface ArtifactRoutes {
  /** The reply, or `undefined` when no served capability owns this request. */
  readonly handle: (
    ctx: Ctx,
    method: string,
    path: string,
  ) => Effect.Effect<Reply | undefined, Early | StoreError>;
}

/** Routes for these capabilities. An empty list serves nothing. */
export const makeArtifactRoutes = (capabilities: ReadonlyArray<AnyCapability>): ArtifactRoutes => {
  const routes = capabilities.flatMap((capability) => compile(capability) ?? []);
  return {
    handle: (ctx, method, path) => {
      if (routes.length === 0) {
        return Effect.succeed(undefined);
      }
      const minting = method === "POST" ? turnTokenRef(path) : undefined;
      if (minting !== undefined) {
        return mintTurn(ctx, minting, capabilities);
      }
      if (path === OPENAPI_PATH && (method === "GET" || method === "HEAD")) {
        return openApi(ctx, capabilities);
      }
      const parts = path.split("/").slice(1);
      return parts[0] === "api"
        ? serve(routes, ctx, method, parts.slice(1))
        : Effect.succeed(undefined);
    },
  };
};

/** The artifact routes of this server. */
export const artifactRoutes = makeArtifactRoutes(servedCapabilities());
