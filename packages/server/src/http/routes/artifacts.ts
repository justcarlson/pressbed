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
  passiveBridgeIdentity,
  purposeKey,
  str,
  withRoles,
} from "../session.ts";
import { contentLimits } from "./files.ts";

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

/** Query values arrive as text: take the first reading the field's schema accepts. */
const coerce = (field: Schema.Top, raw: string): unknown => {
  // oxlint-disable-next-line executor/no-inline-schema-compile -- the schema is a per-request contract field, so there is nothing to hoist
  const decode = Schema.decodeUnknownOption(field as Schema.Decoder<unknown>);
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
  const { status, body } = failureReply(error);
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
    : Effect.flatMap(
        ctx.shared.rateLimiter.allow(
          `artifact:${accountId}`,
          ctx.shared.config.uploadKeyLimit * 20,
          60,
        ),
        (wait) => (wait > 0 ? stop(rateLimited(wait)) : Effect.void),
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
    const caller: HostCaller = {
      identity: { ...identity, accountId },
      thread: str(who["threadId"]),
      scope: keyScopeOf(who["apiKeyScope"]),
      boundDraftId: str(who["draftId"]),
      passive,
    };
    const ran = yield* Effect.result(
      runCapability(hostEnv(ctx), caller, route.capability, decoded.success),
    );
    const write = wanted !== "GET";
    const target = params["ref"] ?? null;
    const event = `artifact.${contract.name.replace(/^artifact_/, "")}`;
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
