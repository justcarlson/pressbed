/* oxlint-disable executor/no-unknown-error-message -- node fs boundary: a thrown value has no type */
/**
 * `pressbed upload`: read a file or folder, send it, check the answer and read the page back.
 * The Python client is the reference for every message, retry and check in this file.
 */
import { isOptedIn } from "@pressbed/ui/bundler";
import { Duration, Effect, Option } from "effect";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { isParsed, many, one, flag, parseArgv } from "./args.ts";
import type { ArgSpec, Parsed } from "./args.ts";
import {
  CLI_VERSION,
  DRAFT_ID_RE,
  EXIT_USAGE,
  MAX_TAGS,
  STAGED_UPLOAD_RE,
  TAG_RE,
  USER_AGENT,
  attempt,
  configFailure,
  envVar,
  failure,
  isRec,
  isStr,
  listOf,
  loopbackEquivalent,
  originOf,
  parseHttpUrl,
  parseJson,
  parseTags,
  recOf,
  rstripSlash,
  sha256Hex,
  slugProblem,
  strOf,
  tokenUrlsafe,
  tryOption,
  validateBaseUrl,
  withLock,
} from "./base.ts";
import type { Ctx, Failure, Rec } from "./base.ts";
import { send } from "./http.ts";
import type { HttpResult } from "./http.ts";
import {
  defaultBaseUrl,
  hasLegacyDrafts,
  legacyGeneratedMapping,
  lookupApiKey,
  readBinding,
  saveBinding,
  stateDir,
} from "./state.ts";

export const VISIBILITIES = ["private", "workspace", "authenticated", "link"] as const;
export const GRANT_ROLES = ["viewer", "editor"] as const;

export const UPLOAD_USAGE = `usage: pressbed [upload] [FILE] [options]

Share a markdown/text/html artifact or HTML folder through Pressbed.

options:
  --version               show the version
  --files-json PATH       read a multi-page files array from a JSON file
  --base-url, --api-url URL
  --slug SLUG             set or update a custom URL slug
  --description TEXT      set a stable draft description
  --theme ID              theme ID or auto; list with pressbed themes
  --document-type TYPE    deterministic selection hint, such as plan or technical
  --typography ID         font preset ID; list with pressbed typography
  --layout NAME           document layout: reading or brief
  --mode auto|light|dark  color mode
  --metadata-file PATH    read source provenance from a JSON file
  --workspace NAME        put a new draft in this workspace
  --visibility ${VISIBILITIES.join("|")}
  --grant-email EMAIL     share with a verified email (repeatable)
  --grant-tailscale LOGIN share with a Tailscale login (repeatable)
  --grant-group GROUP     share with a sign-in group (repeatable)
  --grant-role viewer|editor
  --tag TAG               tag the draft (repeatable or comma-separated)
  --favorite              pin the draft as a favorite
  --json                  emit one machine-readable JSON object
  --allow-insecure-http   allow bearer-token uploads to an HTTP host outside safe ranges
  --draft ID              update exactly this draft id
  --new                   create a fresh draft

Commands: connect, init, skill, upload, check, download, share, favorite, unfavorite, tag, archive,
unarchive, list, history, whoami, auth, keys, disable, enable, delete, publish-public, revoke-public,
sweep-expired, open, export-capsule, list-public, ui. Use COMMAND --help.
`;

const UPLOAD_SPEC: ArgSpec = {
  opts: [
    { names: ["--files-json"], kind: "one" },
    { names: ["--base-url", "--api-url"], kind: "one" },
    { names: ["--slug"], kind: "one" },
    { names: ["--description"], kind: "one" },
    { names: ["--theme"], kind: "one" },
    { names: ["--document-type"], kind: "one" },
    { names: ["--typography"], kind: "one" },
    { names: ["--layout"], kind: "one" },
    { names: ["--mode"], kind: "one", choices: ["auto", "light", "dark"] },
    { names: ["--metadata-file"], kind: "one" },
    { names: ["--workspace"], kind: "one" },
    { names: ["--visibility"], kind: "one", choices: VISIBILITIES },
    { names: ["--grant-email"], kind: "many" },
    { names: ["--grant-tailscale"], kind: "many" },
    { names: ["--grant-group"], kind: "many" },
    { names: ["--grant-role"], kind: "one", choices: GRANT_ROLES },
    { names: ["--tag"], kind: "many" },
    { names: ["--favorite"], kind: "flag" },
    { names: ["--json"], kind: "flag" },
    { names: ["--allow-insecure-http"], kind: "flag" },
    { names: ["--draft"], kind: "one" },
    { names: ["--new"], kind: "flag" },
  ],
  positionals: [{ name: "file", optional: true }],
};

// --- Output --------------------------------------------------------------------------------------

/** Print one failure the way the Python client did, and return its exit code. */
export const emitFailure = (ctx: Ctx, json: boolean, problem: Failure): number => {
  if (json) {
    ctx.out(
      `${JSON.stringify({
        ok: false,
        category: problem.category,
        error: problem.message,
        ...(problem.code === undefined || problem.code === "" ? {} : { code: problem.code }),
      })}\n`,
    );
  } else ctx.err(`${problem.message}\n`);
  return problem.exit;
};

const SUCCESS_KEYS = [
  "rawUrl",
  "shareUrl",
  "versionUrl",
  "versionId",
  "fileSha256",
  "contentHash",
  "totalBytes",
  "requestId",
  "theme",
  "slug",
  "unchanged",
  "pages",
] as const;

const emitSuccess = (ctx: Ctx, json: boolean, result: Rec): void => {
  const warnings = listOf(result["warnings"]).filter(isStr);
  const version = result["versionNumber"];
  if (json) {
    const extra: Record<string, unknown> = {};
    for (const key of SUCCESS_KEYS) if (key in result) extra[key] = result[key];
    ctx.out(
      `${JSON.stringify({
        ok: true,
        draftId: result["draftId"],
        publicUrl: result["publicUrl"],
        versionNumber: version,
        warnings,
        ...extra,
      })}\n`,
    );
    return;
  }
  if (result["unchanged"] === true)
    ctx.out(`Unchanged: this content is already version ${String(version)}\n`);
  else ctx.out(`${version === 1 ? "Uploaded draft" : "Updated draft"}\n`);
  ctx.out(`URL: ${strOf(result["shareUrl"]) || String(result["publicUrl"])}\n`);
  if (strOf(result["rawUrl"])) ctx.out(`Raw HTML: ${String(result["rawUrl"])}\n`);
  if (strOf(result["versionUrl"])) ctx.out(`Version URL: ${String(result["versionUrl"])}\n`);
  ctx.out(`Draft ID: ${String(result["draftId"])}\n`);
  if (strOf(result["slug"])) ctx.out(`Slug: ${String(result["slug"])}\n`);
  ctx.out(`Version: ${String(version)}\n`);
  const pages = listOf(result["pages"]).map((page) => strOf(recOf(page)["path"]) ?? "");
  if (pages.length > 0) ctx.out(`Pages: ${pages.join(", ")}\n`);
  for (const warning of warnings) ctx.err(`Warning: ${warning}\n`);
};

// --- Paths and files -----------------------------------------------------------------------------

export const expandUser = (ctx: Ctx, path: string): string =>
  path === "~" ? ctx.home : path.startsWith("~/") ? join(ctx.home, path.slice(2)) : path;

/** Like Python `Path.expanduser().resolve()`: absolute, symlinks followed when the path exists. */
export const resolveReal = (ctx: Ctx, path: string): string => {
  const absolute = resolve(ctx.cwd, expandUser(ctx, path));
  return Option.getOrElse(
    tryOption(() => realpathSync(absolute)),
    () => absolute,
  );
};

export const isDirectory = (path: string): boolean =>
  Option.getOrElse(
    tryOption(() => statSync(path).isDirectory()),
    () => false,
  );

export const isFile = (path: string): boolean =>
  Option.getOrElse(
    tryOption(() => statSync(path).isFile()),
    () => false,
  );

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Read a file as strict UTF-8. A bad byte throws. */
export const readUtf8 = (path: string): string => strictUtf8.decode(readFileSync(path));

export type Page = { readonly path: string; readonly html: string };

/** All `.html` files under a folder, as relative POSIX paths in sorted order. */
export const readHtmlFolder = (directory: string): Page[] => {
  const pages: Page[] = [];
  const walk = (current: string, prefix: string): void => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.isSymbolicLink())
        continue;
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) walk(join(current, entry.name), rel);
      else if (entry.isFile() && entry.name.toLowerCase().endsWith(".html"))
        pages.push({ path: rel, html: readUtf8(join(current, entry.name)) });
    }
  };
  walk(directory, "");
  return pages.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
};

interface FilesJson {
  readonly files: ReadonlyArray<Rec>;
  readonly filename: string | undefined;
}

/** Read a `--files-json` file. An error is the text that Python gave. */
export const loadFilesJson = (path: string): Effect.Effect<FilesJson, string> =>
  Effect.gen(function* () {
    const text = yield* Effect.try({
      try: () => readUtf8(path),
      catch: (error) => (isRec(error) && isStr(error["message"]) ? error["message"] : "unreadable"),
    });
    const data = yield* Option.match(parseJson(text), {
      onNone: () => Effect.fail("Expecting value"),
      onSome: Effect.succeed,
    });
    const files = isRec(data) ? data["files"] : data;
    const filename = isRec(data) ? strOf(data["filename"]) : undefined;
    if (!Array.isArray(files) || files.length === 0)
      return yield* Effect.fail("Files JSON must contain a non-empty files list.");
    const pages: Rec[] = [];
    for (const item of files) {
      if (!isRec(item) || !isStr(item["path"]) || !isStr(item["html"]))
        return yield* Effect.fail("Each page entry must have string path and html fields.");
      pages.push(item);
    }
    return { files: pages, filename };
  });

// --- Tags, sharing, provenance -------------------------------------------------------------------

const cleanEnvTag = (text: string): string | undefined => {
  const tag = text
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/gu, "-")
    .slice(0, 32)
    .replace(/^[-._]+|[-._]+$/gu, "");
  return TAG_RE.test(tag) ? tag : undefined;
};

/** `PRESSBED_PROJECT` and `PRESSBED_TAGS`, or the legacy names. Unusable words are skipped. */
export const defaultTagsFromEnv = (ctx: Ctx): Effect.Effect<string[], Failure> =>
  Effect.gen(function* () {
    const project = yield* envVar(ctx, "PROJECT");
    const tagList = yield* envVar(ctx, "TAGS");
    const tags: string[] = [];
    for (const candidate of [project, ...tagList.split(",")]) {
      const tag = cleanEnvTag(candidate);
      if (tag !== undefined && !tags.includes(tag)) tags.push(tag);
    }
    return tags.slice(0, MAX_TAGS);
  });

/** Default tags join only a new draft, so a re-upload keeps edited tags. */
const tagsForUpload = (
  tags: ReadonlyArray<string>,
  defaults: ReadonlyArray<string>,
  newDraft: boolean,
): string[] | undefined => {
  if (newDraft && defaults.length > 0)
    return [...new Set([...tags, ...defaults])].slice(0, MAX_TAGS);
  return tags.length > 0 ? [...tags] : undefined;
};

const sharingOptions = (parsed: Parsed): Record<string, unknown> => {
  const sharing: Record<string, unknown> = {};
  const workspace = one(parsed, "workspace");
  const visibility = one(parsed, "visibility");
  if (workspace !== undefined) sharing["workspace"] = workspace;
  if (visibility !== undefined) sharing["visibility"] = visibility;
  const role = one(parsed, "grant-role") ?? "viewer";
  const grants = (
    [
      ["email", many(parsed, "grant-email")],
      ["tailscale_login", many(parsed, "grant-tailscale")],
      ["group", many(parsed, "grant-group")],
    ] as const
  ).flatMap(([type, values]) => values.map((value) => ({ type, value, role })));
  if (grants.length > 0) sharing["grants"] = grants;
  return sharing;
};

const git = (cwd: string, ...args: string[]): string | undefined => {
  const run = tryOption(() =>
    spawnSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    }),
  );
  return Option.isSome(run) && run.value.status === 0 ? run.value.stdout.trim() : undefined;
};

/** The facts about the source repository and the CI run. Missing facts are left out. */
export const collectProvenance = (ctx: Ctx, cwd: string): Record<string, unknown> => {
  const metadata: Record<string, unknown> = { cliVersion: CLI_VERSION };
  const root = git(cwd, "rev-parse", "--show-toplevel");
  if (root !== undefined && root !== "") {
    const remote = git(cwd, "config", "--get", "remote.origin.url") ?? "";
    const scp = /^[^@\s]+@([^:/\s]+):(.+)$/u.exec(remote);
    const parsed = tryOption(() => new URL(scp === null ? remote : `ssh://${scp[1]}/${scp[2]}`));
    const host = Option.isSome(parsed) ? parsed.value.hostname : "";
    if (host !== "") {
      const parts = (Option.isSome(parsed) ? parsed.value.pathname : "")
        .replace(/\.git$/u, "")
        .replace(/^\/+|\/+$/gu, "")
        .split("/");
      metadata["repoHost"] = host;
      if (parts.length > 1) metadata["repoOrg"] = parts[0];
      metadata["repoName"] = parts.at(-1);
    } else metadata["repoName"] = basename(root);
    const status = git(cwd, "status", "--porcelain");
    const fields: ReadonlyArray<readonly [string, string | boolean | undefined]> = [
      ["gitBranch", git(cwd, "rev-parse", "--abbrev-ref", "HEAD")],
      ["gitCommitSha", git(cwd, "rev-parse", "HEAD")],
      ["gitCommitSubject", git(cwd, "log", "-1", "--format=%s")],
      ["gitDirty", status === undefined ? undefined : status !== ""],
    ];
    for (const [key, value] of fields) if (value !== undefined) metadata[key] = value;
  }
  if (ctx.env["GITHUB_ACTIONS"] === "true") {
    const repo = ctx.env["GITHUB_REPOSITORY"];
    const run = ctx.env["GITHUB_RUN_ID"];
    const server = rstripSlash(ctx.env["GITHUB_SERVER_URL"] ?? "https://github.com");
    metadata["ciProvider"] = "github_actions";
    const actor = ctx.env["GITHUB_ACTOR"];
    if (actor !== undefined) metadata["ciActor"] = actor;
    if (repo !== undefined && repo !== "" && run !== undefined && run !== "")
      metadata["ciRunUrl"] = `${server}/${repo}/actions/runs/${run}`;
  } else if ((ctx.env["CI"] ?? "") !== "") metadata["ciProvider"] = "unknown";
  return metadata;
};

// --- Server errors -------------------------------------------------------------------------------

const safeDetail = (value: string, token: string): string => {
  let text = value
    .split(/\s+/u)
    .filter((part) => part !== "")
    .join(" ");
  if (text.includes("<") || text.includes(">")) return "[redacted unsafe content]";
  if (token !== "" && text.includes(token)) text = text.replaceAll(token, "[redacted]");
  return text.length > 160 ? `${text.slice(0, 157)}...` : text;
};

/** The words and the machine code of a failed call. Never raw server text. */
export const errorDetail = (
  status: number,
  body: string,
  token: string,
): { readonly detail: string; readonly code: string | undefined } => {
  const data = Option.getOrUndefined(parseJson(body));
  if (!isRec(data)) return { detail: `HTTP ${status}`, code: undefined };
  const rawCode = strOf(data["code"]);
  const code = rawCode !== undefined && /^[a-z0-9_-]{1,64}$/u.test(rawCode) ? rawCode : undefined;
  const errors = Array.isArray(data["errors"])
    ? data["errors"]
        .slice(0, 3)
        .filter((item): item is string => isStr(item) && item.trim() !== "")
        .map((item) => safeDetail(item, token))
    : [];
  if (errors.length > 0) return { detail: errors.join("; "), code };
  const message = strOf(data["error"]);
  if (message !== undefined && message.trim() !== "")
    return { detail: safeDetail(message, token), code };
  return { detail: `HTTP ${status}`, code };
};

const uploadCategory = (status: number): string =>
  status === 401 || status === 403
    ? "authentication"
    : status === 413
      ? "size"
      : status === 404
        ? "missing draft"
        : status === 409
          ? "conflict"
          : status === 400 || status === 411 || status === 422
            ? "validation"
            : status >= 500
              ? "server unavailable"
              : "request rejected";

const uploadFailure = (
  category: string,
  detail: string,
  extra: { readonly status?: number; readonly code?: string } = {},
): Failure => failure(category, `Upload failed (${category}): ${detail}`, { ...extra, detail });

const protocolFailure = (detail = "server returned an invalid success response"): Failure =>
  uploadFailure("protocol", detail);

// --- The upload call -----------------------------------------------------------------------------

const MAX_ATTEMPTS = 3;

const callUpload = (base: string, token: string, payload: Rec): Effect.Effect<Rec, Failure> => {
  const body = JSON.stringify(payload);
  const key = tokenUrlsafe(32);
  const once = (attemptNo: number): Effect.Effect<Rec, Failure> => {
    const retry = (delayMs: number): Effect.Effect<Rec, Failure> =>
      Effect.sleep(Duration.millis(delayMs)).pipe(Effect.flatMap(() => once(attemptNo + 1)));
    const backoff = 250 * 2 ** (attemptNo - 1);
    return send({
      url: `${base}/api/uploads`,
      method: "POST",
      body,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "Idempotency-Key": key,
        "User-Agent": USER_AGENT,
      },
    }).pipe(
      Effect.matchEffect({
        onFailure: () =>
          attemptNo === MAX_ATTEMPTS
            ? Effect.fail(
                uploadFailure("server unavailable", "network request failed after bounded retries"),
              )
            : retry(backoff),
        onSuccess: (response: HttpResult) => {
          const { status } = response;
          if (status >= 300 && status < 400)
            return Effect.fail(
              protocolFailure(`upload endpoint returned HTTP ${status}; redirects are not allowed`),
            );
          const text = response.body.toString("utf8");
          if (status < 400) {
            const data = Option.getOrUndefined(parseJson(text));
            return isRec(data)
              ? Effect.succeed(data)
              : Effect.fail(
                  uploadFailure("server unavailable", "server returned an invalid response"),
                );
          }
          const { detail, code } = errorDetail(status, text, token);
          const problem = uploadFailure(uploadCategory(status), detail, {
            status,
            ...(code === undefined ? {} : { code }),
          });
          if (!(status === 429 || status >= 500) || attemptNo === MAX_ATTEMPTS)
            return Effect.fail(problem);
          const after = response.headers["retry-after"];
          const wait =
            status === 429 && after !== undefined && /^[0-9]+$/u.test(after) && Number(after) <= 60
              ? Number(after) * 1000
              : backoff;
          return retry(wait);
        },
      }),
    );
  };
  return once(1);
};

/** Ask the server whether a slug is free. Anything but "available" counts as taken. */
const slugMayNameExistingDraft = (ctx: Ctx, base: string, slug: string): Effect.Effect<boolean> =>
  lookupApiKey(ctx, base).pipe(
    Effect.flatMap((token) =>
      send({
        url: `${base}/api/check`,
        method: "POST",
        body: JSON.stringify({ slug }),
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      }).pipe(Effect.mapError(() => configFailure("network"))),
    ),
    Effect.map((response) => {
      const report = Option.getOrUndefined(parseJson(response.body.toString("utf8")));
      return !(isRec(report) && recOf(report["slug"])["status"] === "available");
    }),
    Effect.orElseSucceed(() => true),
  );

// --- Result validation ---------------------------------------------------------------------------

export const validateUploadResult = (
  result: Rec,
  base: string,
  allowInsecureHttp: boolean,
): Effect.Effect<Rec, Failure> =>
  Effect.gen(function* () {
    if (result["ok"] !== true) return yield* protocolFailure();
    const draftId = result["draftId"];
    if (!isStr(draftId) || !DRAFT_ID_RE.test(draftId)) return yield* protocolFailure();
    const slug = result["slug"];
    if (slug !== undefined && slug !== null && (!isStr(slug) || slugProblem(slug) !== undefined))
      return yield* protocolFailure("server returned an invalid slug");
    const publicUrl = result["publicUrl"];
    const actual = parseHttpUrl(publicUrl, "Public URL", false);
    if (isStr(actual)) return yield* protocolFailure(actual);
    const normalizedBase = yield* validateBaseUrl(base, allowInsecureHttp);
    const candidates = [`${normalizedBase}/d/${draftId}`];
    if (isStr(slug) && slug !== "") candidates.push(`${normalizedBase}/d/${slug}`);
    const matches = candidates.some((candidate) => {
      if (actual.url === candidate) return true;
      const expected = parseHttpUrl(candidate, "Public URL", false);
      return !isStr(expected) && loopbackEquivalent(actual, expected);
    });
    if (!matches) return yield* protocolFailure();
    if ("shareUrl" in result && result["shareUrl"] !== `${rstripSlash(String(publicUrl))}/share`)
      return yield* protocolFailure("server returned an invalid share URL");
    const version = result["versionNumber"];
    if (typeof version !== "number" || !Number.isInteger(version) || version <= 0)
      return yield* protocolFailure();
    const warnings = result["warnings"] ?? [];
    if (!Array.isArray(warnings) || warnings.some((item) => !isStr(item)))
      return yield* protocolFailure();
    return result;
  });

// --- Read-back -----------------------------------------------------------------------------------

const verifyFailure = (detail: string): Failure =>
  failure("verification", `Verification failed: ${detail}`);

const repr = (value: string | undefined): string => (value === undefined ? "None" : `'${value}'`);

const TITLE_RE = /<title\b[^>]*>(.*?)<\/title\s*>/isu;

const checkHeaders = (headers: Readonly<Record<string, string>>): string | undefined => {
  const contentType = headers["content-type"];
  if (
    contentType === undefined ||
    (contentType.split(";")[0] ?? "").trim().toLowerCase() !== "text/html"
  )
    return "read-back Content-Type is not text/html";
  const exact: ReadonlyArray<readonly [string, string]> = [
    ["X-Content-Type-Options", "nosniff"],
    ["Referrer-Policy", "no-referrer"],
    ["X-Frame-Options", "DENY"],
  ];
  const cache = headers["cache-control"];
  if (
    cache === undefined ||
    !cache.split(",").some((part) => part.trim().toLowerCase() === "no-store")
  )
    return `read-back security header Cache-Control was ${repr(cache)}, expected 'no-store'`;
  for (const [name, expected] of exact) {
    const actual = headers[name.toLowerCase()];
    if (actual !== expected)
      return `read-back security header ${name} was ${repr(actual)}, expected ${repr(expected)}`;
  }
  const csp = headers["content-security-policy"];
  if (csp === undefined) return "read-back Content-Security-Policy is missing";
  const directives = new Map<string, string[]>();
  for (const raw of csp.split(";")) {
    const parts = raw
      .trim()
      .split(/\s+/u)
      .filter((part) => part !== "");
    const [name, ...values] = parts;
    if (name === undefined) continue;
    if (directives.has(name)) return `read-back Content-Security-Policy repeats ${name}`;
    directives.set(name, values);
  }
  for (const name of ["default-src", "form-action", "frame-ancestors"]) {
    const values = directives.get(name);
    if (values === undefined || values.length !== 1 || values[0] !== "'none'")
      return `read-back Content-Security-Policy requires ${name} 'none'`;
  }
  const script = directives.get("script-src");
  const none = script !== undefined && script.length === 1 && script[0] === "'none'";
  if (!none) {
    const sandbox = directives.get("sandbox") ?? [];
    const sandboxed =
      script !== undefined &&
      script.length === 1 &&
      script[0] === "'unsafe-inline'" &&
      sandbox.includes("allow-scripts") &&
      !sandbox.includes("allow-same-origin");
    if (!sandboxed)
      return "read-back Content-Security-Policy requires script-src 'none' or a sandboxed inline script policy";
  }
  return undefined;
};

export interface Expectation {
  readonly html?: string | undefined;
  readonly sha256?: string | undefined;
}

/** Fetch the stored page and check the headers and the bytes. */
export const verifyReadback = (
  url: string,
  expected: Expectation,
  token: string | undefined,
): Effect.Effect<void, Failure> =>
  Effect.gen(function* () {
    const verifyUrl = `${url}${url.includes("?") ? "&" : "?"}verify=${tokenUrlsafe(12)}`;
    const response = yield* send({
      url: verifyUrl,
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "text/html",
        ...(token === undefined || token === "" ? {} : { Authorization: `Bearer ${token}` }),
      },
    }).pipe(
      Effect.mapError(() =>
        verifyFailure("read-back unavailable; check Pressbed connectivity and retry"),
      ),
    );
    const { status } = response;
    if (status >= 300 && status < 400)
      return yield* verifyFailure(`read-back returned HTTP ${status}; redirects are not allowed`);
    if (status >= 400)
      return yield* verifyFailure(`read-back unavailable (HTTP ${status}); retry publish`);
    if (status !== 200)
      return yield* verifyFailure(`read-back returned HTTP ${status}, expected 200`);
    const problem = checkHeaders(response.headers);
    if (problem !== undefined) return yield* verifyFailure(problem);
    const actual = response.body;
    if (expected.sha256 !== undefined) {
      if (!/^[0-9a-f]{64}$/u.test(expected.sha256) || sha256Hex(actual) !== expected.sha256)
        return yield* verifyFailure("read-back content digest mismatch");
      return;
    }
    if (expected.html === undefined)
      return yield* verifyFailure("Missing expected HTML or checksum");
    const expectedBytes = Buffer.from(expected.html, "utf8");
    const text = yield* Effect.try({
      try: () => strictUtf8.decode(actual),
      catch: () => verifyFailure("read-back is not valid UTF-8"),
    });
    const title = TITLE_RE.exec(expected.html);
    if (title !== null && !text.includes(title[0]))
      return yield* verifyFailure("read-back title differs from uploaded document");
    if (!actual.equals(expectedBytes))
      return yield* verifyFailure(
        `read-back content digest mismatch (expected ${sha256Hex(expectedBytes).slice(0, 12)}, got ${sha256Hex(actual).slice(0, 12)}); retry publish`,
      );
  });

/** The stored index digest, when ingest bundled an opted-in page. Else none. */
const bundledIndexDigest = (expected: string, result: Rec): string | undefined => {
  const digest = result["fileSha256"];
  if (
    isStr(digest) &&
    /^[0-9a-f]{64}$/u.test(digest) &&
    digest !== sha256Hex(expected) &&
    Option.getOrElse(
      tryOption(() => isOptedIn(expected)),
      () => false,
    )
  )
    return digest;
  return undefined;
};

// --- Publish -------------------------------------------------------------------------------------

export interface PublishInput {
  readonly source: string;
  readonly files: ReadonlyArray<Rec> | undefined;
  readonly filenameOverride: string | undefined;
  readonly base: string;
  readonly explicitDraftId: string | undefined;
  readonly forceNew: boolean;
  readonly allowInsecureHttp: boolean;
  readonly description: string | undefined;
  readonly metadata: Rec | undefined;
  readonly theme: string | undefined;
  readonly documentType: string | undefined;
  readonly layout: string | undefined;
  readonly typography: string | undefined;
  readonly mode: string | undefined;
  readonly slug: string | undefined;
  readonly sharing: Rec;
  readonly tags: ReadonlyArray<string>;
  readonly defaultTags: ReadonlyArray<string>;
  readonly favorite: boolean;
}

const safeStem = (source: string): string => {
  const name = basename(source);
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  return stem.replace(/[^A-Za-z0-9_.-]+/gu, "-").replace(/^-+|-+$/gu, "") || "draft";
};

const publishLocked = (ctx: Ctx, input: PublishInput): Effect.Effect<Rec, Failure> =>
  Effect.gen(function* () {
    const { source, base } = input;
    const staged = STAGED_UPLOAD_RE.test(source);
    const isFolder = input.files !== undefined || isDirectory(source);
    const isHtml = isFolder || /\.html?$/iu.test(source);
    if (
      isHtml &&
      [input.theme, input.documentType, input.layout, input.typography, input.mode].some(
        (value) => value !== undefined,
      )
    )
      return yield* failure("theme", "Theme options require Markdown or text input.");
    let uploadFiles: ReadonlyArray<Rec> | undefined = input.files;
    if (uploadFiles === undefined && isDirectory(source)) {
      const found = yield* attempt(
        () => readHtmlFolder(source),
        () => failure("file", "Cannot read UTF-8 HTML files in folder."),
      );
      if (found.length === 0) return yield* failure("file", `No .html files found in ${source}`);
      uploadFiles = found;
    }
    let contentRequest: Record<string, unknown> | undefined;
    if (!isHtml) {
      const content = yield* attempt(
        () => readUtf8(source),
        () => failure("file", "Cannot read UTF-8 input."),
      );
      contentRequest = {
        content,
        filename: basename(source),
        format: source.toLowerCase().endsWith(".txt") ? "text" : "markdown",
        theme: input.theme ?? "auto",
        documentType: input.documentType ?? "document",
        layout: input.layout ?? "reading",
        ...(input.typography === undefined ? {} : { typography: input.typography }),
        ...(input.mode === undefined ? {} : { mode: input.mode }),
      };
    }
    let expected = "";
    if (uploadFiles !== undefined) {
      const index = uploadFiles.find((page) => page["path"] === "index.html");
      expected = strOf(index?.["html"]) ?? "";
    } else if (contentRequest === undefined) {
      expected = yield* Effect.try({
        try: () => readUtf8(source),
        catch: (error) =>
          errorCode(error) === undefined && !isFile(source)
            ? failure("file", "Could not read the input; check file permissions, then retry.")
            : failure("file", "Input file is not valid UTF-8; convert it to UTF-8, then retry."),
      });
    }

    const binding = staged ? undefined : yield* readBinding(ctx, base, source);
    const mappedId = binding?.draftId;
    if (
      !staged &&
      input.explicitDraftId === undefined &&
      !input.forceNew &&
      input.slug === undefined &&
      mappedId === undefined &&
      !isFolder &&
      hasLegacyDrafts(ctx) &&
      /\.(md|txt)$/iu.test(source)
    ) {
      const legacy = legacyGeneratedMapping(
        ctx,
        join(stateDir(ctx), "generated", `${safeStem(source)}.html`),
      );
      if (legacy !== undefined)
        return yield* failure(
          "mapping",
          `Draft mapping error: legacy draft ${legacy.draftId} may belong to this source; rerun once with --draft ${legacy.draftId} to preserve continuity. Fix or move ~/.pressbed/drafts.json, then retry.`,
        );
    }
    const draftId = input.forceNew ? undefined : (input.explicitDraftId ?? mappedId);

    const token = yield* lookupApiKey(ctx, base);
    if (token === "")
      return yield* configFailure(
        "Pressbed token is empty; replace ~/.pressbed/token, then retry.",
      );

    let slugTaken: boolean | undefined;
    const createsDraft = (selected: string | undefined): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        if (selected !== undefined) return false;
        if (input.slug === undefined || input.defaultTags.length === 0) return true;
        slugTaken ??= yield* slugMayNameExistingDraft(ctx, base, input.slug);
        return !slugTaken;
      });

    const uploadOnce = (selected: string | undefined): Effect.Effect<Rec, Failure> =>
      Effect.gen(function* () {
        const tags = tagsForUpload(input.tags, input.defaultTags, yield* createsDraft(selected));
        const payload: Record<string, unknown> = {
          filename: input.filenameOverride ?? basename(source),
          draftId: selected ?? null,
        };
        if (uploadFiles !== undefined) payload["files"] = uploadFiles;
        else if (contentRequest !== undefined) Object.assign(payload, contentRequest);
        else payload["html"] = expected;
        if (input.slug !== undefined) payload["slug"] = input.slug;
        if (input.description !== undefined) payload["description"] = input.description;
        payload["metadata"] =
          input.metadata ??
          collectProvenance(ctx, isDirectory(source) ? source : resolve(source, ".."));
        Object.assign(payload, input.sharing);
        if (tags !== undefined) payload["tags"] = tags;
        if (input.favorite) payload["favorite"] = true;
        return yield* callUpload(base, token, payload);
      });

    const explicit = input.explicitDraftId !== undefined;
    const raw = yield* uploadOnce(draftId).pipe(
      Effect.catchIf(
        (problem) =>
          !explicit &&
          !input.forceNew &&
          draftId !== undefined &&
          ((problem.status === 404 && problem.category === "missing draft") ||
            (input.slug !== undefined &&
              problem.status === 409 &&
              (problem.code === "slug_names_other_draft" ||
                (problem.detail ?? "").includes("already names draft")))),
        () => uploadOnce(undefined),
      ),
    );
    const result = yield* validateUploadResult(raw, base, input.allowInsecureHttp);
    const resultId = String(result["draftId"]);
    if (!staged)
      yield* saveBinding(
        ctx,
        base,
        source,
        {
          draftId: resultId,
          publicUrl: String(result["publicUrl"]),
          versionNumber: Number(result["versionNumber"]),
          slug: strOf(result["slug"]),
        },
        source,
      ).pipe(
        Effect.mapError(() =>
          failure(
            "mapping",
            `Could not save the local draft mapping after upload; fix disk/permissions, then rerun with --draft ${resultId} to avoid creating a duplicate.`,
          ),
        ),
      );
    const publicUrl = String(result["publicUrl"]);
    const needsAuth =
      ![undefined, null, "link"].includes(result["visibility"] as string | null | undefined) ||
      result["viewerAuthMode"] === "session";
    const readToken =
      needsAuth && originOf(publicUrl) === originOf(base)
        ? yield* lookupApiKey(ctx, base).pipe(Effect.catch(() => Effect.succeed("")))
        : undefined;
    const contentUrl = `${rstripSlash(publicUrl)}/v/${String(result["versionNumber"])}/content`;
    if (contentRequest !== undefined) {
      const digest = result["fileSha256"];
      if (!isStr(digest)) return yield* verifyFailure("Server omitted rendered content checksum");
      yield* verifyReadback(contentUrl, { sha256: digest }, readToken);
    } else {
      const bundled = bundledIndexDigest(expected, result);
      yield* verifyReadback(
        contentUrl,
        bundled === undefined ? { html: expected } : { sha256: bundled },
        readToken,
      );
    }
    return result;
  });

const errorCode = (error: unknown): string | undefined =>
  isRec(error) && isStr(error["code"]) ? error["code"] : undefined;

/** Publish one source. Prints the result and returns the exit code. */
export const publish = (ctx: Ctx, input: PublishInput, json: boolean): Effect.Effect<number> => {
  const staged = STAGED_UPLOAD_RE.test(input.source);
  const body = publishLocked(ctx, input);
  const run = staged
    ? body
    : withLock(
        join(stateDir(ctx), `.source-${sha256Hex(input.source)}.node.lock`),
        () =>
          failure(
            "mapping",
            "Could not acquire the local source publish lock; check ~/.pressbed permissions, then retry.",
          ),
        body,
      );
  return run.pipe(
    Effect.map((result) => {
      emitSuccess(ctx, json, result);
      return 0;
    }),
    Effect.catch((problem) => Effect.succeed(emitFailure(ctx, json, problem))),
  );
};

// --- Command -------------------------------------------------------------------------------------

/** `pressbed [upload] FILE`. `argv` has no leading `upload`. */
export const uploadMain = (ctx: Ctx, argv: ReadonlyArray<string>): Effect.Effect<number> => {
  const json = argv.includes("--json");
  const usage = (message: string): Failure =>
    failure("usage", `Invalid arguments: ${message}`, { exit: EXIT_USAGE });
  const stop = (category: string, message: string): Failure =>
    failure(category, message, { exit: EXIT_USAGE });
  const run = Effect.gen(function* () {
    const parsed = parseArgv(argv, UPLOAD_SPEC);
    if (!isParsed(parsed)) return yield* usage(parsed);
    if (flag(parsed, "help")) {
      ctx.out(UPLOAD_USAGE);
      return 0;
    }
    const draftFlags = parsed.seen.filter((name) => name === "--draft" || name === "--new");
    if (draftFlags.includes("--draft") && draftFlags.includes("--new")) {
      const [first, second] = draftFlags;
      return yield* usage(`argument ${second}: not allowed with argument ${first}`);
    }
    const forceNew = flag(parsed, "new");
    let slug = one(parsed, "slug");
    if (forceNew && slug !== undefined)
      return yield* usage("--new cannot be combined with --slug.");
    if (slug !== undefined) {
      slug = slug.trim().toLowerCase();
      const problem = slugProblem(slug);
      if (problem !== undefined) return yield* stop("usage", `Invalid slug: ${problem}`);
    }
    const tags = parseTags(many(parsed, "tag"));
    if (isStr(tags)) return yield* usage(tags);

    let files: ReadonlyArray<Rec> | undefined;
    let filenameOverride: string | undefined;
    let source: string;
    const filesJson = one(parsed, "files-json");
    const fileArg = parsed.pos[0];
    if (filesJson !== undefined && filesJson !== "") {
      if (fileArg !== undefined)
        return yield* usage("provide either a file path or --files-json, not both.");
      source = resolveReal(ctx, filesJson);
      const loaded = yield* loadFilesJson(source).pipe(
        Effect.mapError((why) => stop("file", `Could not read multi-page JSON: ${why}`)),
      );
      files = loaded.files;
      filenameOverride = loaded.filename;
    } else {
      if (fileArg === undefined) return yield* usage("the following arguments are required: file");
      source = resolveReal(ctx, fileArg);
      if (!isFile(source) && !isDirectory(source))
        return yield* stop("file", `File does not exist or is not a regular file: ${source}`);
      if (isFile(source) && !/\.(md|txt|html|htm)$/iu.test(source))
        return yield* stop("file", "Unsupported file type; use .md, .txt, .html, or .htm.");
    }

    const allowInsecureHttp = flag(parsed, "allow-insecure-http");
    const flagged = one(parsed, "base-url");
    const configured =
      flagged ??
      (yield* Effect.gen(function* () {
        return (yield* envVar(ctx, "BASE_URL")) || (yield* defaultBaseUrl(ctx));
      }).pipe(Effect.mapError((problem) => configFailure(problem.message, EXIT_USAGE))));
    const base = yield* validateBaseUrl(configured, allowInsecureHttp);

    let metadata: Rec | undefined;
    const metadataFile = one(parsed, "metadata-file");
    if (metadataFile !== undefined && metadataFile !== "") {
      const text = tryOption(() => readUtf8(resolve(ctx.cwd, expandUser(ctx, metadataFile))));
      const data = Option.isSome(text) ? Option.getOrUndefined(parseJson(text.value)) : undefined;
      if (!isRec(data)) return yield* stop("file", "Metadata file must contain a JSON object.");
      metadata = data;
    }
    const defaultTags = yield* defaultTagsFromEnv(ctx);

    return yield* publish(
      ctx,
      {
        source,
        files,
        filenameOverride,
        base,
        explicitDraftId: one(parsed, "draft"),
        forceNew,
        allowInsecureHttp,
        description: one(parsed, "description"),
        metadata,
        theme: one(parsed, "theme"),
        documentType: one(parsed, "document-type"),
        layout: one(parsed, "layout"),
        typography: one(parsed, "typography"),
        mode: one(parsed, "mode"),
        slug,
        sharing: sharingOptions(parsed),
        tags,
        defaultTags,
        favorite: flag(parsed, "favorite"),
      },
      json,
    );
  });
  return run.pipe(Effect.catch((problem) => Effect.succeed(emitFailure(ctx, json, problem))));
};
