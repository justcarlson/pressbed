/* oxlint-disable executor/no-unknown-error-message -- node fs and net boundary: a thrown value has no type */
/**
 * Shared pieces of the Pressbed command line: the failure type, the run context, environment
 * reads, validators and the small file helpers. The Python client is the reference for every
 * message and every rule in this file.
 */
import { resolveEnv } from "@pressbed/core/brand";
import type { Environ } from "@pressbed/core/brand";
import { Effect, Option, Schema } from "effect";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const CLI_VERSION = "0.6.0";
export const USER_AGENT = `pressbed/${CLI_VERSION}`;

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

/** One failed command. `category` is the machine word of the JSON envelope. */
export class Failure extends Schema.TaggedError<Failure>()("Failure", {
  category: Schema.String,
  message: Schema.String,
  exit: Schema.Number,
  code: Schema.optionalKey(Schema.String),
  /** The HTTP status of a failed upload call. */
  status: Schema.optionalKey(Schema.Number),
  /** The server's own words, without the "Upload failed" prefix. */
  detail: Schema.optionalKey(Schema.String),
}) {}

export const failure = (
  category: string,
  message: string,
  options: {
    readonly exit?: number;
    readonly code?: string;
    readonly status?: number;
    readonly detail?: string;
  } = {},
): Failure =>
  new Failure({
    category,
    message,
    exit: options.exit ?? EXIT_FAILED,
    ...(options.code === undefined ? {} : { code: options.code }),
    ...(options.status === undefined ? {} : { status: options.status }),
    ...(options.detail === undefined ? {} : { detail: options.detail }),
  });

/** A configuration problem that the person can fix. It exits with 2 for uploads. */
export const configFailure = (message: string, exit: number = EXIT_FAILED): Failure =>
  failure("configuration", message, { exit });

/** The network gave no HTTP answer: refused, reset, timed out or unreadable. */
export class NetError extends Schema.TaggedError<NetError>()("NetError", {
  message: Schema.String,
}) {}

/** Everything a command needs from its process. Tests build their own. */
export interface Ctx {
  readonly env: Environ;
  readonly home: string;
  readonly cwd: string;
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  readonly stdin: () => Promise<string>;
  /** One line of a secret: hidden on a terminal, one line of a pipe. Returns without waiting for EOF. */
  readonly readSecretLine: (prompt: string) => Promise<string>;
  /** Legacy env names that already warned. */
  readonly warned: Set<string>;
}

export type Json =
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<Json>
  | { readonly [k: string]: Json };
export type Rec = Readonly<Record<string, unknown>>;

export const isRec = (value: unknown): value is Rec =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const isStr = (value: unknown): value is string => typeof value === "string";
export const strOf = (value: unknown): string | undefined => (isStr(value) ? value : undefined);
export const recOf = (value: unknown): Rec => (isRec(value) ? value : {});
export const listOf = (value: unknown): ReadonlyArray<unknown> =>
  Array.isArray(value) ? value : [];

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
/** Parse JSON text. A syntax error gives none. */
export const parseJson = (text: string): Option.Option<unknown> => decodeJson(text);

const escapeAscii = (text: string): string =>
  // oxlint-disable-next-line no-control-regex -- the range is the ASCII boundary
  text.replace(/[^\u0000-\u007f]/gu, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

const sortKeys = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(sortKeys)
    : isRec(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, sortKeys(value[key])]),
        )
      : value;

/** The bytes of a state file: sorted keys, two spaces, ASCII only, one final newline. */
export const stateJson = (value: unknown): string =>
  `${escapeAscii(JSON.stringify(sortKeys(value), null, 2))}\n`;

export const sha256Hex = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

/** Like Python `secrets.token_urlsafe(n)`. */
export const tokenUrlsafe = (bytes = 32): string => randomBytes(bytes).toString("base64url");

// --- Environment --------------------------------------------------------------------------------

/** Read `PRESSBED_<suffix>`, else `TAILPLAN_<suffix>`. A conflict is a configuration failure. */
export const envVar = (ctx: Ctx, suffix: string, fallback = ""): Effect.Effect<string, Failure> =>
  resolveEnv(suffix, {
    environ: ctx.env,
    default: fallback,
    warnedKeys: ctx.warned,
    warn: (message) => Effect.sync(() => ctx.err(`${message}\n`)),
  }).pipe(Effect.mapError((error) => configFailure(error.message)));

// --- Errors of node ------------------------------------------------------------------------------

export const errorCode = (error: unknown): string | undefined =>
  isRec(error) && isStr(error["code"]) ? error["code"] : undefined;

/** Run a sync node call. A throw becomes the failure that `onError` builds. */
export const attempt = <A>(
  run: () => A,
  onError: (error: unknown) => Failure,
): Effect.Effect<A, Failure> => Effect.try({ try: run, catch: onError });

export const attemptP = <A>(
  run: () => Promise<A>,
  onError: (error: unknown) => Failure,
): Effect.Effect<A, Failure> => Effect.tryPromise({ try: run, catch: onError });

/** Run a sync call and turn a throw into none. */
export const tryOption = <A>(run: () => A): Option.Option<A> =>
  Effect.runSync(Effect.option(Effect.try(run)));

// --- Files ---------------------------------------------------------------------------------------

export const ensureDir = (dir: string, mode = 0o700): void => {
  mkdirSync(dir, { recursive: true, mode });
  chmodSync(dir, mode);
};

/** Write a file through a temp file in the same folder: fsync, then rename. */
export const atomicWrite = (path: string, text: string, mode: number): void => {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(temp, "wx", mode);
  // oxlint-disable-next-line executor/no-try-catch-or-throw -- close the fd and drop the temp file on any failure
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(temp, mode);
  renameSync(temp, path);
};

const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/**
 * Hold an exclusive lock file while `body` runs. A lock older than a minute is stale. Callers use a
 * `.node.lock` name: the Python client leaves empty `flock` files on disk, which must not block us.
 */
export const withLock = <A, E>(
  lockPath: string,
  onBusy: () => Failure,
  body: Effect.Effect<A, E>,
): Effect.Effect<A, E | Failure> =>
  Effect.acquireUseRelease(
    attempt(
      () => {
        mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 });
        for (let tries = 0; tries < 200; tries += 1) {
          const held = tryOption(() => openSync(lockPath, "wx", 0o600));
          if (Option.isSome(held)) {
            closeSync(held.value);
            return true;
          }
          const age = tryOption(() => Date.now() - statSync(lockPath).mtimeMs);
          if (Option.isSome(age) && age.value > 60_000) tryOption(() => unlinkSync(lockPath));
          else sleepSync(25);
        }
        return false;
      },
      () => onBusy(),
    ).pipe(Effect.flatMap((got) => (got ? Effect.void : Effect.fail(onBusy())))),
    () => body,
    () => Effect.sync(() => void tryOption(() => unlinkSync(lockPath))),
  );

// --- Text helpers --------------------------------------------------------------------------------

export const shellQuote = (value: string): string =>
  /^[\w@%+=:,./-]+$/u.test(value) ? value : `'${value.replaceAll("'", `'"'"'`)}'`;

export const formatBytes = (count: number): string => {
  if (count < 1024) return `${count} bytes`;
  const [size, unit] = count < 1024 * 1024 ? [count / 1024, "KiB"] : [count / 1024 / 1024, "MiB"];
  return `${size.toFixed(1).replace(/\.0$/u, "")} ${unit}`;
};

/** Python `str.rstrip("/")`. */
export const rstripSlash = (value: string): string => value.replace(/\/+$/u, "");

// --- Validators ----------------------------------------------------------------------------------

export const DRAFT_ID_RE = /^[a-z0-9]{6,32}$/u;
export const GENERATED_DRAFT_ID_RE = /^[a-z0-9]{12}$/u;
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/u;
export const DRAFT_REF_RE = /^[a-z0-9][a-z0-9-]{1,39}$/u;
export const PAGE_SEGMENT_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/u;
export const TAG_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/u;
export const MAX_TAGS = 10;
export const STAGED_UPLOAD_RE = /^\/tmp\/tailplan-upload\.[A-Za-z0-9]{8}\//u;

const RESERVED_SLUGS = new Set(
  "admin api app assets auth blog cdn cli d dashboard docs files help login mail postplan raw signin static status support taildoc tailplan ui www".split(
    " ",
  ),
);

/** Why a custom URL is not allowed, or none. */
export const slugProblem = (slug: string): string | undefined => {
  if (!SLUG_RE.test(slug)) return "Custom URLs are 3-40 characters of a-z, 0-9, and inner hyphens.";
  if (slug.slice(2, 4) === "--")
    return "Custom URLs cannot have hyphens as the third and fourth characters.";
  if (GENERATED_DRAFT_ID_RE.test(slug))
    return "Custom URLs cannot be 12 letters and numbers; that is the draft ID format.";
  if (RESERVED_SLUGS.has(slug)) return `"${slug}" is reserved.`;
  return undefined;
};

const RESERVED_PAGE_ROOTS = new Set([
  "v",
  "raw",
  "content",
  "share",
  "preview.png",
  "api",
  "healthz",
  "readyz",
  "favicon.ico",
  "favicon.png",
  "favicon.svg",
]);

/** Why a page path is not allowed, or none. */
export const pagePathProblem = (path: unknown): string | undefined => {
  if (!isStr(path) || path === "") return "Page path is missing.";
  const segments = path.split("/");
  if (path.length > 200 || segments.length > 6) return `Page path "${path}" is too long.`;
  if (!path.endsWith(".html") || !segments.every((segment) => PAGE_SEGMENT_RE.test(segment)))
    return `Page path "${path}" must be a relative .html path of letters, numbers, ".", "_", and "-".`;
  const first = segments[0] ?? "";
  const stem = (first.endsWith(".html") ? first.slice(0, -5) : first).toLowerCase();
  if (RESERVED_PAGE_ROOTS.has(stem) || RESERVED_PAGE_ROOTS.has(first.toLowerCase()))
    return `Page path "${path}" uses the reserved name "${stem}".`;
  return undefined;
};

export const singleTag = (value: string): Effect.Effect<string, Failure> => {
  const tag = value.trim().toLowerCase();
  return TAG_RE.test(tag)
    ? Effect.succeed(tag)
    : Effect.fail(
        configFailure(
          `Invalid tag '${value.trim()}': use 1 to 32 letters, digits, dots, underscores, or hyphens.`,
        ),
      );
};

/** Split, lower-case and de-duplicate tag words. A bad tag is a message. */
export const parseTags = (values: ReadonlyArray<string>): string[] | string => {
  const tags: string[] = [];
  for (const value of values) {
    for (const part of value.split(",")) {
      const tag = part.trim().toLowerCase();
      if (tag === "") continue;
      if (!TAG_RE.test(tag))
        return `Invalid tag '${part.trim()}': use 1 to 32 letters, digits, dots, underscores, or hyphens.`;
      if (!tags.includes(tag)) tags.push(tag);
    }
  }
  if (tags.length > MAX_TAGS) return `A draft holds at most ${MAX_TAGS} tags.`;
  return tags;
};

/** Like Python `urlsplit`, plus the strict checks of `validated_http_url`. */
export interface HttpUrl {
  readonly url: string;
  readonly scheme: "http" | "https";
  readonly host: string;
  readonly port: string;
  readonly path: string;
}

export const parseHttpUrl = (
  value: unknown,
  label: string,
  trimTrailingSlashes: boolean,
): HttpUrl | string => {
  if (!isStr(value) || value === "") return `${label} is missing; provide an http(s) URL.`;
  // oxlint-disable-next-line no-control-regex -- reject control characters in a URL
  if (value !== value.trim() || /[\\\s\u0000-\u001f\u007f]/u.test(value))
    return `${label} must be an unambiguous http(s) URL without whitespace.`;
  const match =
    /^([A-Za-z][A-Za-z0-9+.-]*):(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/u.exec(value);
  if (match === null) return `${label} must be an http(s) URL.`;
  const scheme = (match[1] ?? "").toLowerCase();
  const netloc = match[2] ?? "";
  const rawPath = match[3] ?? "";
  const query = match[4] ?? "";
  const fragment = match[5] ?? "";
  const at = netloc.lastIndexOf("@");
  const hostPort = at === -1 ? netloc : netloc.slice(at + 1);
  const bracket = /^\[([^\]]*)\](?::(.*))?$/u.exec(hostPort);
  const portMatch = bracket === null ? /^([^:]*)(?::(.*))?$/u.exec(hostPort) : bracket;
  const host = (portMatch?.[1] ?? "").toLowerCase();
  const port = portMatch?.[2] ?? "";
  if (
    (port !== "" && (!/^\d+$/u.test(port) || Number(port) > 65535)) ||
    (bracket === null && hostPort.includes(":") && !/^[^:]*:\d*$/u.test(hostPort)) ||
    (bracket !== null && !/^[0-9a-f:.]+$/u.test(host))
  )
    return `${label} must be a valid http(s) URL.`;
  if ((scheme !== "http" && scheme !== "https") || netloc === "" || host === "")
    return `${label} must be an http(s) URL.`;
  if (at !== -1) return `${label} must not contain credentials or userinfo.`;
  if (query !== "" || fragment !== "") return `${label} must not contain a query or fragment.`;
  const path = trimTrailingSlashes ? rstripSlash(rawPath) : rawPath;
  if (
    path.startsWith("//") ||
    path
      .split("/")
      .slice(1)
      .some((segment) => segment === "" || segment === "." || segment === "..")
  )
    return `${label} contains an ambiguous path.`;
  const shownHost = bracket === null ? host : `[${host}]`;
  const shownPort = port === "" ? "" : `:${port}`;
  return {
    url: `${scheme}://${shownHost}${shownPort}${path}`,
    scheme,
    host,
    port,
    path,
  };
};

export const isLoopbackHost = (host: string): boolean =>
  host === "localhost" || /^127(?:\.\d{1,3}){3}$/u.test(host) || host === "::1";

export const isTailscaleHost = (host: string): boolean => {
  const v4 = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/u.exec(host);
  if (v4 !== null) {
    const second = Number(v4[1]);
    return second >= 64 && second <= 127;
  }
  return host.startsWith("fd7a:115c:a1e0:");
};

/** `scheme://host[:port]`, lower-case, default port dropped. Empty for a bad URL. */
export const originOf = (url: string): string => {
  const parsed = Option.getOrUndefined(tryOption(() => new URL(url)));
  if (parsed === undefined || (parsed.protocol !== "http:" && parsed.protocol !== "https:"))
    return "";
  return `${parsed.protocol}//${parsed.host}`.toLowerCase();
};

/** Validate the server URL for uploads and management. */
export const validateBaseUrl = (
  base: string,
  allowInsecureHttp: boolean,
): Effect.Effect<string, Failure> =>
  Effect.suspend(() => {
    const parsed = parseHttpUrl(base, "Base URL", true);
    if (isStr(parsed)) return Effect.fail(configFailure(parsed, EXIT_USAGE));
    const safe = isLoopbackHost(parsed.host) || isTailscaleHost(parsed.host);
    if (parsed.scheme === "http" && !safe && !allowInsecureHttp)
      return Effect.fail(
        configFailure(
          "Base URL must use HTTPS for bearer-token uploads. Use --allow-insecure-http only on a trusted network.",
          EXIT_USAGE,
        ),
      );
    return Effect.succeed(parsed.url);
  });

const defaultPort = (scheme: string): string => (scheme === "https" ? "443" : "80");

/** Two public URLs that differ only in the loopback name still match. */
export const loopbackEquivalent = (actual: HttpUrl, expected: HttpUrl): boolean =>
  actual.scheme === expected.scheme &&
  (actual.port || defaultPort(actual.scheme)) === (expected.port || defaultPort(expected.scheme)) &&
  actual.path === expected.path &&
  isLoopbackHost(actual.host) &&
  isLoopbackHost(expected.host);

/** Turn an ID, a slug or a draft URL into a lower-case reference. */
export const parseDraftRef = (value: string, baseUrl?: string): Effect.Effect<string, Failure> =>
  Effect.suspend(() => {
    let ref = value.trim();
    if (ref.includes("://")) {
      const url = Option.getOrUndefined(tryOption(() => new URL(ref)));
      if (url === undefined) return Effect.fail(configFailure(`Not a valid URL: ${value}`));
      let tail = "";
      if (baseUrl !== undefined) {
        const base = new URL(baseUrl);
        const sameHost =
          url.hostname === base.hostname ||
          (isLoopbackHost(url.hostname.replace(/^\[|\]$/gu, "")) &&
            isLoopbackHost(base.hostname.replace(/^\[|\]$/gu, "")));
        const basePath = rstripSlash(base.pathname);
        const underBase = url.pathname.startsWith(`${basePath}/`);
        if (url.protocol !== base.protocol || url.port !== base.port || !sameHost || !underBase)
          return Effect.fail(
            configFailure(`${value} does not match configured Pressbed server ${baseUrl}.`),
          );
        tail = url.pathname.slice(basePath.length);
      } else tail = url.pathname;
      const found =
        /^\/d\/([^/]+)/u.exec(tail) ??
        (baseUrl === undefined ? /(?:^|\/)d\/([^/]+)/u.exec(tail) : null);
      if (found === null)
        return Effect.fail(configFailure(`${value} is not a Pressbed draft URL.`));
      ref = found[1] ?? "";
    }
    ref = ref.toLowerCase();
    return DRAFT_REF_RE.test(ref)
      ? Effect.succeed(ref)
      : Effect.fail(configFailure("Draft ID or custom URL is invalid."));
  });
