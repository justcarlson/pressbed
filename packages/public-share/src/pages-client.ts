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

const SPECIAL_FILES = new Set(["_headers", "_redirects", "_worker.js", "_routes.json"]);

/** True for a path that Pages treats as configuration, not as a served asset. */
export const isSpecialPath = (path: string): boolean =>
  SPECIAL_FILES.has(path) || path === "functions" || path.startsWith("functions/");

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
export const extensionOf = (path: string): string => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
};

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
  for (const path of [...files.keys()].sort()) {
    const value = files.get(path);
    if (value === undefined) continue;
    if (path === "_headers") {
      headers = typeof value === "string" ? value : new TextDecoder().decode(value);
      continue;
    }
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

const pagesFail = (message: string, reply?: Reply) =>
  new PagesError({
    message,
    ...(reply === undefined ? {} : { status: reply.status }),
    ...(reply?.codes[0] === undefined ? {} : { code: reply.codes[0] }),
  });

/** The same error, marked as raised at or after `POST /deployments`. */
const attempted = (failure: PagesError, deploymentId?: string): PagesError => {
  const id = deploymentId ?? failure.deploymentId;
  return new PagesError({
    message: failure.message,
    ...(failure.status === undefined ? {} : { status: failure.status }),
    ...(failure.code === undefined ? {} : { code: failure.code }),
    deploymentAttempted: true,
    ...(id === undefined ? {} : { deploymentId: id }),
  });
};

const send = (
  request: HttpClientRequest.HttpClientRequest,
): Effect.Effect<Reply, PagesError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const client = HttpClient.withScope(yield* HttpClient.HttpClient);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const response = yield* client.execute(request);
        const body = yield* response.text;
        const parsed = decodeEnvelope(body);
        const envelope = Option.getOrUndefined(parsed);
        return {
          status: response.status,
          success: envelope?.success === true && response.status >= 200 && response.status < 300,
          codes: (envelope?.errors ?? []).map((item) => item.code),
          result: envelope?.result,
        } satisfies Reply;
      }),
    );
  }).pipe(
    Effect.mapError(() => pagesFail("The Cloudflare request failed before it got an answer.")),
  );

const base = (target: PagesTarget): string =>
  `${target.apiBase ?? DEFAULT_API_BASE}/accounts/${target.accountId}/pages/projects/${target.project}`;

const authed = (
  request: HttpClientRequest.HttpClientRequest,
  token: string,
): HttpClientRequest.HttpClientRequest => HttpClientRequest.bearerToken(request, token);

const jsonRequest = (
  request: HttpClientRequest.HttpClientRequest,
  token: string,
  body: unknown,
): Effect.Effect<Reply, PagesError, HttpClient.HttpClient> =>
  HttpClientRequest.bodyJson(authed(request, token), body).pipe(
    Effect.mapError(() => pagesFail("The request body could not be encoded.")),
    Effect.flatMap(send),
  );

const require = (what: string, reply: Reply): Effect.Effect<unknown, PagesError> =>
  reply.success ? Effect.succeed(reply.result) : Effect.fail(pagesFail(`${what} failed.`, reply));

const decodeResult = <A, I>(
  what: string,
  schema: Schema.Codec<A, I>,
  value: unknown,
): Effect.Effect<A, PagesError> =>
  Schema.decodeUnknownEffect(schema)(value).pipe(
    Effect.mapError(() => pagesFail(`${what} returned something unexpected.`)),
  );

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
const DomainResult = Schema.Struct({ status: Schema.String });

export interface Deployment {
  readonly id: string;
  readonly url: string | undefined;
}

const poll = <A>(
  step: Effect.Effect<A | undefined, PagesError, HttpClient.HttpClient>,
  options: PagesOptions,
  what: string,
): Effect.Effect<A, PagesError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const limit = options.maxPolls ?? 90;
    for (let attempt = 0; attempt < limit; attempt++) {
      const done = yield* step;
      if (done !== undefined) return done;
      yield* Effect.sleep(options.pollMs ?? 2000);
    }
    return yield* pagesFail(`${what} did not finish in time.`);
  });

const batches = (
  assets: ReadonlyArray<Asset>,
  maxFiles: number,
  maxBytes: number,
): ReadonlyArray<ReadonlyArray<Asset>> => {
  const out: Asset[][] = [];
  let current: Asset[] = [];
  let size = 0;
  for (const asset of assets) {
    if (
      current.length > 0 &&
      (current.length >= maxFiles || size + asset.bytes.length > maxBytes)
    ) {
      out.push(current);
      current = [];
      size = 0;
    }
    current.push(asset);
    size += asset.bytes.length;
  }
  if (current.length > 0) out.push(current);
  return out;
};

/** Upload every missing file, then create a deployment and wait for it to go live. */
export const deploy = (
  target: PagesTarget,
  files: SiteFiles,
  options: PagesOptions = {},
): Effect.Effect<Deployment, PagesError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const { assets, manifest, headers } = bundleOf(files);
    if (assets.length === 0) return yield* pagesFail("There is nothing to deploy.");
    const root = target.apiBase ?? DEFAULT_API_BASE;

    const project = yield* send(authed(HttpClientRequest.get(base(target)), target.token)).pipe(
      Effect.flatMap((reply) => require("Reading the project", reply)),
      Effect.flatMap((result) => decodeResult("Reading the project", ProjectResult, result)),
    );
    const { jwt } = yield* send(
      authed(HttpClientRequest.get(`${base(target)}/upload-token`), target.token),
    ).pipe(
      Effect.flatMap((reply) => require("Getting the upload token", reply)),
      Effect.flatMap((result) => decodeResult("Getting the upload token", TokenResult, result)),
    );

    const hashes = [...new Set(assets.map((asset) => asset.key))];
    const missing = yield* jsonRequest(
      HttpClientRequest.post(`${root}/pages/assets/check-missing`),
      jwt,
      { hashes },
    ).pipe(
      Effect.flatMap((reply) => require("Checking for missing files", reply)),
      Effect.flatMap((result) => decodeResult("Checking for missing files", MissingResult, result)),
    );
    const need = new Set(missing);
    const toSend = [
      ...new Map(
        assets.filter((asset) => need.has(asset.key)).map((asset) => [asset.key, asset]),
      ).values(),
    ];
    for (const batch of batches(
      toSend,
      options.batchFiles ?? 50,
      options.batchBytes ?? 20 * 1024 * 1024,
    )) {
      const payload = batch.map((asset) => ({
        key: asset.key,
        value: Buffer.from(asset.bytes).toString("base64"),
        metadata: { contentType: asset.contentType },
        base64: true,
      }));
      yield* jsonRequest(HttpClientRequest.post(`${root}/pages/assets/upload`), jwt, payload).pipe(
        Effect.flatMap((reply) => require("Uploading files", reply)),
      );
    }
    yield* jsonRequest(HttpClientRequest.post(`${root}/pages/assets/upsert-hashes`), jwt, {
      hashes,
    }).pipe(Effect.flatMap((reply) => require("Recording the file hashes", reply)));

    const form = new FormData();
    form.append("manifest", JSON.stringify(manifest));
    form.append("branch", project.production_branch);
    if (headers !== undefined)
      form.append("_headers", new Blob([headers], { type: "text/plain" }), "_headers");
    // From here on a deployment may exist on the server, so every error says so. Cloudflare makes a
    // deployment on the production branch live even when the later stage reads fail.
    const created = yield* send(
      HttpClientRequest.bodyFormData(
        authed(HttpClientRequest.post(`${base(target)}/deployments`), target.token),
        form,
      ),
    ).pipe(
      Effect.flatMap((reply) => require("Creating the deployment", reply)),
      Effect.flatMap((result) => decodeResult("Creating the deployment", StageResult, result)),
      Effect.mapError((failure) => attempted(failure)),
    );

    return yield* poll<Deployment>(
      send(
        authed(HttpClientRequest.get(`${base(target)}/deployments/${created.id}`), target.token),
      ).pipe(
        Effect.flatMap((reply) => require("Reading the deployment", reply)),
        Effect.flatMap((result) => decodeResult("Reading the deployment", StageResult, result)),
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

export interface DeploymentListing {
  /** Every deployment the project holds, the live one included. */
  readonly ids: ReadonlyArray<string>;
  /** The live production deployment, or `undefined` when the project names none. */
  readonly productionId: string | undefined;
}

/**
 * List every deployment of the project. A deployment that was created but failed while it was
 * polled is in no ledger entry, so a revoke uses this list to find it. A page that adds no new id
 * ends the loop, so it works whatever the page size is.
 */
export const listDeployments = (
  target: PagesTarget,
): Effect.Effect<DeploymentListing, PagesError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const project = yield* send(authed(HttpClientRequest.get(base(target)), target.token)).pipe(
      Effect.flatMap((reply) => require("Reading the project", reply)),
      Effect.flatMap((result) => decodeResult("Reading the project", ProductionResult, result)),
    );
    const ids = new Set<string>();
    for (let page = 1; page <= MAX_LIST_PAGES; page++) {
      const items = yield* send(
        authed(
          HttpClientRequest.get(
            `${base(target)}/deployments?per_page=${LIST_PAGE_SIZE}&page=${page}`,
          ),
          target.token,
        ),
      ).pipe(
        Effect.flatMap((reply) => require("Listing the deployments", reply)),
        Effect.flatMap((result) => decodeResult("Listing the deployments", DeploymentList, result)),
      );
      const before = ids.size;
      for (const item of items) ids.add(item.id);
      if (ids.size === before) break;
    }
    return { ids: [...ids], productionId: project.canonical_deployment?.id };
  });

export type DeleteOutcome = "deleted" | "active-production" | "already-gone";

/**
 * Delete a deployment with `force=true`, so an alias does not block it. Two answers are fine:
 * 8000034 (this is the live production deployment, which a newer one replaces) and 8000009
 * (already gone).
 */
export const deleteDeployment = (
  target: PagesTarget,
  id: string,
): Effect.Effect<DeleteOutcome, PagesError, HttpClient.HttpClient> =>
  send(
    authed(HttpClientRequest.delete(`${base(target)}/deployments/${id}?force=true`), target.token),
  ).pipe(
    Effect.flatMap((reply): Effect.Effect<DeleteOutcome, PagesError> => {
      if (reply.success) return Effect.succeed("deleted");
      if (reply.codes.includes(ERR_ACTIVE_PRODUCTION)) return Effect.succeed("active-production");
      if (reply.codes.includes(ERR_NOT_FOUND) || reply.status === 404)
        return Effect.succeed("already-gone");
      return Effect.fail(pagesFail("Deleting the deployment failed.", reply));
    }),
  );

/** True when the control plane no longer knows the deployment. */
export const deploymentGone = (
  target: PagesTarget,
  id: string,
): Effect.Effect<boolean, PagesError, HttpClient.HttpClient> =>
  send(authed(HttpClientRequest.get(`${base(target)}/deployments/${id}`), target.token)).pipe(
    Effect.map(
      (reply) => !reply.success && (reply.status === 404 || reply.codes.includes(ERR_NOT_FOUND)),
    ),
  );

/**
 * Fetch a path on a live host and compare it to the inert bytes. The URL is fetched as is: a
 * cache-busting query would test a different cache entry than the one a reader hits.
 */
export const tombstoneServed = (
  url: string,
  expected: string | Uint8Array,
): Effect.Effect<boolean, PagesError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const client = HttpClient.withScope(yield* HttpClient.HttpClient);
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const response = yield* client.execute(HttpClientRequest.get(url));
        const body = new Uint8Array(yield* response.arrayBuffer);
        const want = bytesOf(expected);
        return body.length === want.length && body.every((byte, index) => byte === want[index]);
      }),
    );
  }).pipe(Effect.mapError(() => pagesFail("The tombstone check could not reach the host.")));

/** Ensure a Direct Upload Pages project exists, creating it on `main` when absent. */
export const ensureProject = (
  target: PagesTarget,
): Effect.Effect<
  { readonly created: boolean; readonly subdomain: string },
  PagesError,
  HttpClient.HttpClient
> =>
  Effect.gen(function* () {
    const existing = yield* send(authed(HttpClientRequest.get(base(target)), target.token));
    if (existing.success) {
      return { created: false, subdomain: `${target.project}.pages.dev` };
    }
    if (existing.status !== 404 && !existing.codes.includes(ERR_PROJECT_NOT_FOUND)) {
      return yield* Effect.fail(pagesFail("Reading the project failed.", existing));
    }
    const root = target.apiBase ?? DEFAULT_API_BASE;
    const created = yield* jsonRequest(
      HttpClientRequest.post(`${root}/accounts/${target.accountId}/pages/projects`),
      target.token,
      { name: target.project, production_branch: "main" },
    );
    yield* require("Creating the project", created);
    return { created: true, subdomain: `${target.project}.pages.dev` };
  });

/** Attach a custom domain and wait until Cloudflare marks it active. */
export const attachDomain = (
  target: PagesTarget,
  name: string,
  options: PagesOptions = {},
): Effect.Effect<void, PagesError, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    yield* jsonRequest(HttpClientRequest.post(`${base(target)}/domains`), target.token, {
      name,
    }).pipe(Effect.flatMap((reply) => require("Attaching the domain", reply)));
    yield* poll<true>(
      send(authed(HttpClientRequest.get(`${base(target)}/domains/${name}`), target.token)).pipe(
        Effect.flatMap((reply) => require("Reading the domain", reply)),
        Effect.flatMap((result) => decodeResult("Reading the domain", DomainResult, result)),
        Effect.map((domain) => (domain.status === "active" ? true : undefined)),
      ),
      options,
      "The domain",
    );
  });
