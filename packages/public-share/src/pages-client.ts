/**
 * A small Cloudflare Pages Direct Upload client (REST v4).
 *
 * A deployment is one atomic replacement of the whole site, so `deploy` always takes the full file
 * map from the site builder. Steps, in order:
 *   1. read the project, for its `production_branch` (it is never assumed to be `main`)
 *   2. get an upload token (a short JWT for the asset endpoints)
 *   3. `check-missing`: which content hashes the CDN lacks
 *   4. `upload`: only the missing files, in batches
 *   5. `upsert-hashes`: mark every hash as in use
 *   6. create the deployment: a multipart form with the manifest and, as a file, `_headers`
 *   7. poll until the deploy stage succeeds and the deployment holds files
 *
 * Special files (`_headers`, `_redirects`, `_worker.js`, `_routes.json`, `functions/`) are not
 * assets. They never enter the manifest or the hash set. Only `_headers` is sent, as a form file.
 */
import { Effect, Option, Schema } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";
import type { HttpClientResponse } from "effect/http";
import { blake3Hex } from "./blake3.ts";
import { PagesError } from "./schema.ts";
import type { SiteFiles } from "./site-builder.ts";

export const DEFAULT_API_BASE = "https://api.cloudflare.com/client/v4";
/** Cloudflare error codes the client treats as success when it deletes a deployment. */
export const ERR_ACTIVE_PRODUCTION = 8000034;
export const ERR_NOT_FOUND = 8000009;
export const ERR_PROJECT_NOT_FOUND = 8000007;

export interface PagesTarget {
  readonly apiBase?: string | undefined;
  readonly accountId: string;
  readonly project: string;
  readonly token: string;
}

export interface PagesOptions {
  readonly pollMs?: number | undefined;
  readonly maxPolls?: number | undefined;
  readonly batchFiles?: number | undefined;
  readonly batchBytes?: number | undefined;
}

/** True for a path that Pages treats as configuration, not as a served asset. */
export const isSpecialPath = (path: string): boolean =>
  /^(?:_headers|_redirects|_worker\.js|_routes\.json|functions(?:\/.*)?)$/su.test(path);

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  pdf: "application/pdf",
};

/** The extension of a path, lower case, with no leading dot. `index.html` gives `html`. */
export const extensionOf = (path: string): string =>
  /[^/]\.([^./]*)$/u.exec(path)?.[1]?.toLowerCase() ?? "";

const bytesOf = (value: string | Uint8Array): Uint8Array =>
  typeof value === "string" ? new TextEncoder().encode(value) : value;

/**
 * The CDN key for one file: `blake3(base64(bytes) + extension)`, cut to 32 hex characters. This is
 * how the Pages CDN addresses content. It is not a security hash and nothing here relies on its
 * strength. Signatures and encryption use WebCrypto only.
 */
export const assetKey = (path: string, value: string | Uint8Array): string =>
  blake3Hex(Buffer.from(bytesOf(value)).toString("base64") + extensionOf(path)).slice(0, 32);

export interface Asset {
  readonly path: string;
  readonly key: string;
  readonly bytes: Uint8Array;
  readonly contentType: string;
}

export interface Bundle {
  readonly assets: ReadonlyArray<Asset>;
  /** The manifest the deployment form carries: `/path` to key. */
  readonly manifest: Readonly<Record<string, string>>;
  readonly headers: string | undefined;
}

export const bundleOf = (files: SiteFiles): Bundle => {
  const assets: Asset[] = [];
  const manifest: Record<string, string> = {};
  let headers: string | undefined;
  for (const [path, value] of [...files].sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (path === "_headers") headers = new TextDecoder().decode(bytesOf(value));
    if (isSpecialPath(path)) continue;
    const bytes = bytesOf(value);
    const key = assetKey(path, bytes);
    assets.push({
      path,
      key,
      bytes,
      contentType: CONTENT_TYPES[extensionOf(path)] ?? "application/octet-stream",
    });
    manifest[`/${path}`] = key;
  }
  return { assets, manifest, headers };
};

// --- Transport ---------------------------------------------------------------------------------

const CfEnvelope = Schema.Struct({
  success: Schema.Boolean,
  errors: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ code: Schema.Number, message: Schema.optionalKey(Schema.String) }),
    ),
  ),
  result: Schema.optionalKey(Schema.Unknown),
});
const decodeEnvelope = Schema.decodeUnknownOption(Schema.fromJsonString(CfEnvelope));

interface Reply {
  readonly status: number;
  readonly success: boolean;
  readonly codes: ReadonlyArray<number>;
  readonly result: unknown;
}

type Http<A> = Effect.Effect<A, PagesError, HttpClient.HttpClient>;

const pagesFail = (message: string, reply?: Reply) =>
  new PagesError({
    message,
    ...(reply === undefined ? {} : { status: reply.status }),
    ...(reply?.codes[0] === undefined ? {} : { code: reply.codes[0] }),
  });

/** The same error, marked as raised at or after `POST /deployments`. */
const attempted = (failure: PagesError, deploymentId = failure.deploymentId): PagesError =>
  new PagesError({
    ...failure,
    message: failure.message,
    deploymentAttempted: true,
    ...(deploymentId === undefined ? {} : { deploymentId }),
  });

/** Run one request in its own scope and read the response. Any failure becomes `failure`. */
const execute = <A>(
  request: HttpClientRequest.HttpClientRequest,
  read: (response: HttpClientResponse.HttpClientResponse) => Effect.Effect<A, unknown>,
  failure: string,
): Http<A> =>
  HttpClient.HttpClient.pipe(
    Effect.flatMap((client) =>
      Effect.scoped(HttpClient.withScope(client).execute(request).pipe(Effect.flatMap(read))),
    ),
    Effect.mapError(() => pagesFail(failure)),
  );

/** Send an authorized API request, with a JSON body when one is given. */
const send = (
  request: HttpClientRequest.HttpClientRequest,
  token: string,
  body?: unknown,
): Http<Reply> =>
  execute(
    HttpClientRequest.bearerToken(
      body === undefined
        ? request
        : HttpClientRequest.bodyText(request, JSON.stringify(body), "application/json"),
      token,
    ),
    (response) =>
      response.text.pipe(
        Effect.map((text): Reply => {
          const envelope = Option.getOrUndefined(decodeEnvelope(text));
          return {
            status: response.status,
            success: envelope?.success === true && response.status >= 200 && response.status < 300,
            codes: (envelope?.errors ?? []).map((item) => item.code),
            result: envelope?.result,
          };
        }),
      ),
    "The Cloudflare request failed before it got an answer.",
  );

/** Send a request, require a success and decode its result. */
const call = <A, I>(
  what: string,
  schema: Schema.Codec<A, I>,
  request: HttpClientRequest.HttpClientRequest,
  token: string,
  body?: unknown,
): Http<A> =>
  send(request, token, body).pipe(
    Effect.filterOrFail(
      (reply) => reply.success,
      (reply) => pagesFail(`${what} failed.`, reply),
    ),
    Effect.flatMap((reply) =>
      Schema.decodeUnknownEffect(schema)(reply.result).pipe(
        Effect.mapError(() => pagesFail(`${what} returned something unexpected.`)),
      ),
    ),
  );

const rootOf = (target: PagesTarget): string => target.apiBase ?? DEFAULT_API_BASE;

const projectUrl = (target: PagesTarget, path = ""): string =>
  `${rootOf(target)}/accounts/${target.accountId}/pages/projects/${target.project}${path}`;

/** A `GET` on the project or a path under it. */
const read = <A, I>(target: PagesTarget, what: string, schema: Schema.Codec<A, I>, path = "") =>
  call(what, schema, HttpClientRequest.get(projectUrl(target, path)), target.token);

/** True when the answer says the thing asked for does not exist. */
const isGone = (reply: Reply, code: number): boolean =>
  reply.status === 404 || reply.codes.includes(code);

// --- Calls -------------------------------------------------------------------------------------

const ProjectResult = Schema.Struct({ production_branch: Schema.String });
const TokenResult = Schema.Struct({ jwt: Schema.String });
const MissingResult = Schema.Array(Schema.String);
const StageResult = Schema.Struct({
  id: Schema.String,
  url: Schema.optionalKey(Schema.String),
  file_count: Schema.optionalKey(Schema.Number),
  latest_stage: Schema.optionalKey(Schema.Struct({ name: Schema.String, status: Schema.String })),
});

const poll = <A>(
  step: Http<A | undefined>,
  { maxPolls = 90, pollMs = 2000 }: PagesOptions,
  what: string,
): Http<A> =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < maxPolls; attempt++) {
      const done = yield* step;
      if (done !== undefined) return done;
      yield* Effect.sleep(pollMs);
    }
    return yield* pagesFail(`${what} did not finish in time.`);
  });

const batches = (
  assets: ReadonlyArray<Asset>,
  maxFiles: number,
  maxBytes: number,
): ReadonlyArray<ReadonlyArray<Asset>> => {
  const out: Asset[][] = [];
  let size = 0;
  for (const asset of assets) {
    const last = out.at(-1);
    size += asset.bytes.length;
    if (last !== undefined && last.length < maxFiles && size <= maxBytes) last.push(asset);
    else {
      out.push([asset]);
      size = asset.bytes.length;
    }
  }
  return out;
};

/** Upload every missing file, then create a deployment and wait for it to go live. */
export const deploy = (target: PagesTarget, files: SiteFiles, options: PagesOptions = {}) =>
  Effect.gen(function* () {
    const { assets, manifest, headers } = bundleOf(files);
    if (assets.length === 0) return yield* pagesFail("There is nothing to deploy.");
    const project = yield* read(target, "Reading the project", ProjectResult);
    const { jwt } = yield* read(target, "Getting the upload token", TokenResult, "/upload-token");
    const asset = <A, I>(what: string, schema: Schema.Codec<A, I>, path: string, body: unknown) =>
      call(
        what,
        schema,
        HttpClientRequest.post(`${rootOf(target)}/pages/assets/${path}`),
        jwt,
        body,
      );

    const hashes = [...new Set(assets.map((asset) => asset.key))];
    const need = new Set(
      yield* asset("Checking for missing files", MissingResult, "check-missing", { hashes }),
    );
    const toSend = [
      ...new Map(
        assets.filter((asset) => need.has(asset.key)).map((asset) => [asset.key, asset]),
      ).values(),
    ];
    const { batchFiles = 50, batchBytes = 20 * 1024 * 1024 } = options;
    for (const batch of batches(toSend, batchFiles, batchBytes)) {
      const payload = batch.map((asset) => ({
        key: asset.key,
        value: Buffer.from(asset.bytes).toString("base64"),
        metadata: { contentType: asset.contentType },
        base64: true,
      }));
      yield* asset("Uploading files", Schema.Unknown, "upload", payload);
    }
    yield* asset("Recording the file hashes", Schema.Unknown, "upsert-hashes", { hashes });

    const form = new FormData();
    form.append("manifest", JSON.stringify(manifest));
    form.append("branch", project.production_branch);
    if (headers !== undefined)
      form.append("_headers", new Blob([headers], { type: "text/plain" }), "_headers");
    // From here on a deployment may exist on the server, so every error says so. Cloudflare makes a
    // deployment on the production branch live even when the later stage reads fail.
    const created = yield* call(
      "Creating the deployment",
      StageResult,
      HttpClientRequest.bodyFormData(
        HttpClientRequest.post(projectUrl(target, "/deployments")),
        form,
      ),
      target.token,
    ).pipe(Effect.mapError((failure) => attempted(failure)));

    return yield* poll(
      read(target, "Reading the deployment", StageResult, `/deployments/${created.id}`).pipe(
        Effect.flatMap((deployment) => {
          const stage = deployment.latest_stage;
          if (stage?.status === "failure")
            return Effect.fail(pagesFail(`The ${stage.name} stage failed.`));
          // `file_count` of 0 means the deployment is empty. A missing field is not a reason to wait.
          const live =
            stage?.name === "deploy" &&
            stage.status === "success" &&
            (deployment.file_count ?? 1) > 0;
          return Effect.succeed(live ? { id: deployment.id, url: deployment.url } : undefined);
        }),
      ),
      options,
      "The deployment",
    ).pipe(Effect.mapError((failure) => attempted(failure, created.id)));
  });

const ProductionResult = Schema.Struct({
  canonical_deployment: Schema.optionalKey(Schema.NullOr(Schema.Struct({ id: Schema.String }))),
});
const DeploymentList = Schema.Array(Schema.Struct({ id: Schema.String }));
/** Cloudflare Pages rejects a `per_page` above 25 with HTTP 400 (code 8000024). */
export const LIST_PAGE_SIZE = 25;
const MAX_LIST_PAGES = 200;

/**
 * List every deployment of the project. A deployment that was created but failed while it was
 * polled is in no ledger entry, so a revoke uses this list to find it. A page that adds no new id
 * ends the loop, so it works whatever the page size is.
 */
export const listDeployments = (target: PagesTarget) =>
  Effect.gen(function* () {
    const project = yield* read(target, "Reading the project", ProductionResult);
    const ids = new Set<string>();
    for (let page = 1; page <= MAX_LIST_PAGES; page++) {
      const items = yield* read(
        target,
        "Listing the deployments",
        DeploymentList,
        `/deployments?per_page=${LIST_PAGE_SIZE}&page=${page}`,
      );
      const before = ids.size;
      for (const item of items) ids.add(item.id);
      if (ids.size === before) break;
    }
    // Every deployment, the live one included, and the live one (`undefined` when there is none).
    return { ids: [...ids], productionId: project.canonical_deployment?.id };
  });

export type DeleteOutcome = "deleted" | "active-production" | "already-gone";

/**
 * Delete a deployment with `force=true`, so an alias does not block it. Two answers are fine:
 * 8000034 (this is the live production deployment, which a newer one replaces) and 8000009
 * (already gone).
 */
export const deleteDeployment = (target: PagesTarget, id: string): Http<DeleteOutcome> =>
  send(
    HttpClientRequest.delete(projectUrl(target, `/deployments/${id}?force=true`)),
    target.token,
  ).pipe(
    Effect.flatMap((reply): Effect.Effect<DeleteOutcome, PagesError> => {
      if (reply.success) return Effect.succeed("deleted");
      if (reply.codes.includes(ERR_ACTIVE_PRODUCTION)) return Effect.succeed("active-production");
      if (isGone(reply, ERR_NOT_FOUND)) return Effect.succeed("already-gone");
      return Effect.fail(pagesFail("Deleting the deployment failed.", reply));
    }),
  );

/** True when the control plane no longer knows the deployment. */
export const deploymentGone = (target: PagesTarget, id: string): Http<boolean> =>
  send(HttpClientRequest.get(projectUrl(target, `/deployments/${id}`)), target.token).pipe(
    Effect.map((reply) => !reply.success && isGone(reply, ERR_NOT_FOUND)),
  );

/**
 * Fetch a path on a live host and compare it to the inert bytes. The URL is fetched as is: a
 * cache-busting query would test a different cache entry than the one a reader hits.
 */
export const tombstoneServed = (url: string, expected: string | Uint8Array): Http<boolean> =>
  execute(
    HttpClientRequest.get(url),
    (response) =>
      response.arrayBuffer.pipe(
        Effect.map((buffer) => Buffer.from(buffer).equals(bytesOf(expected))),
      ),
    "The tombstone check could not reach the host.",
  );

/** Ensure a Direct Upload Pages project exists, creating it on `main` when absent. */
export const ensureProject = (
  target: PagesTarget,
): Http<{ readonly created: boolean; readonly subdomain: string }> =>
  Effect.gen(function* () {
    const subdomain = `${target.project}.pages.dev`;
    const existing = yield* send(HttpClientRequest.get(projectUrl(target)), target.token);
    if (existing.success) return { created: false, subdomain };
    if (!isGone(existing, ERR_PROJECT_NOT_FOUND))
      return yield* pagesFail("Reading the project failed.", existing);
    yield* call(
      "Creating the project",
      Schema.Unknown,
      HttpClientRequest.post(`${rootOf(target)}/accounts/${target.accountId}/pages/projects`),
      target.token,
      { name: target.project, production_branch: "main" },
    );
    return { created: true, subdomain };
  });
