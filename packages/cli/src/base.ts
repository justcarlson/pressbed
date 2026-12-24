/**
 * Shared pieces of the Pressbed command line: the failure type, the run context, environment
 * reads, validators, output and the small file helpers. The Python client is the reference for
 * every message and every rule in this file.
 */
import { resolveEnv } from "@pressbed/core/brand";
import type { Environ } from "@pressbed/core/brand";
export { pagePathProblem } from "@pressbed/core/schemas";
import { Effect, Option, Schema } from "effect";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { flag, isParsed, parseArgv } from "./args.ts";
import type { ArgSpec, Parsed } from "./args.ts";

export const CLI_VERSION = "0.13.0";
export const USER_AGENT = `pressbed/${CLI_VERSION}`;

/** The header value of an agent name: printable ASCII, at most 120 characters. */
const headerSafe = (value: string): string =>
  value
    .replace(/[^\x20-\x7e]/gu, "?")
    .trim()
    .slice(0, 120);

/**
 * The headers that name the sender of an upload. The agent is `PRESSBED_AGENT`, else
 * `<user>@<host>`. The server stores them with the draft and never trusts them for access.
 */
export const provenanceHeaders = (ctx: Ctx): Readonly<Record<string, string>> => {
  const named = Effect.runSync(
    envVar(ctx, "AGENT").pipe(Effect.catch(() => Effect.succeed(""))),
  ).trim();
  const user = Option.getOrElse(
    tryOption(() => userInfo().username),
    () => "unknown",
  );
  const agent = headerSafe(named === "" ? `${user}@${hostname()}` : named);
  return {
    "X-Pressbed-Agent": agent === "" ? "unknown" : agent,
    "X-Pressbed-Source": "cli",
  };
};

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
    readonly code?: string | undefined;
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

export type Rec = Readonly<Record<string, unknown>>;

export const isRec = (value: unknown): value is Rec =>
  typeof value === "object" && value !== null && !Array.isArray(value);
export const isStr = (value: unknown): value is string => typeof value === "string";
export const strOf = (value: unknown): string | undefined => (isStr(value) ? value : undefined);
export const recOf = (value: unknown): Rec => (isRec(value) ? value : {});
export const listOf = (value: unknown): ReadonlyArray<unknown> =>
  Array.isArray(value) ? value : [];

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
/** Parse JSON text. A syntax error gives undefined. */
export const jsonOf = (text: string): unknown => Option.getOrUndefined(decodeJson(text));

/** True when the text has no control character below space. */
export const controlFree = (text: string): boolean => [...text].every((char) => char >= " ");

const escapeAscii = (text: string): string =>
  text.replace(
    /[\u0080-\u{10ffff}]/gu,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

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

// --- Output --------------------------------------------------------------------------------------

export const emitJson = (ctx: Ctx, payload: unknown): void =>
  ctx.out(`${JSON.stringify(payload)}\n`);

/** Print one upload or management failure the way the Python client did. Returns the exit code. */
export const emitFailure = (ctx: Ctx, json: boolean, problem: Failure): number => {
  if (json)
    emitJson(ctx, {
      ok: false,
      category: problem.category,
      error: problem.message,
      ...(problem.code === undefined || problem.code === "" ? {} : { code: problem.code }),
    });
  else ctx.err(`${problem.message}\n`);
  return problem.exit;
};

/** A setup step failed. The message is safe to print. */
export const report = (ctx: Ctx, prog: string, json: boolean, problem: Failure): number => {
  if (json) emitJson(ctx, { ok: false, error: problem.message });
  else ctx.err(`${prog}: ${problem.message}\n`);
  return problem.exit;
};

export const usageError = (ctx: Ctx, prog: string, message: string): number => {
  ctx.err(`${prog}: ${message}\n`);
  return EXIT_USAGE;
};

/** Parse, answer `--help`, run the body and report its failure. Used by the setup commands. */
export const runCommand = (
  ctx: Ctx,
  prog: string,
  argv: ReadonlyArray<string>,
  spec: ArgSpec,
  help: string,
  body: (parsed: Parsed, json: boolean) => Effect.Effect<number, Failure>,
): Effect.Effect<number> => {
  const parsed = parseArgv(argv, spec);
  if (!isParsed(parsed)) return Effect.succeed(usageError(ctx, prog, parsed));
  if (flag(parsed, "help")) {
    ctx.out(help);
    return Effect.succeed(EXIT_OK);
  }
  const json = flag(parsed, "json");
  return body(parsed, json).pipe(
    Effect.catch((problem) => Effect.succeed(report(ctx, prog, json, problem))),
  );
};

// --- Environment --------------------------------------------------------------------------------

/** Read `PRESSBED_<suffix>`, else `TAILPLAN_<suffix>`. A conflict is a configuration failure. */
export const envVar = (ctx: Ctx, suffix: string, fallback = ""): Effect.Effect<string, Failure> =>
  resolveEnv(suffix, {
    environ: ctx.env,
    default: fallback,
    warnedKeys: ctx.warned,
    warn: (message) => Effect.sync(() => ctx.err(`${message}\n`)),
  }).pipe(Effect.mapError((conflict) => configFailure(conflict.message)));

// --- Errors of node ------------------------------------------------------------------------------

export const errorCode = (thrown: unknown): string | undefined =>
  isRec(thrown) && isStr(thrown["code"]) ? thrown["code"] : undefined;

/** Run a sync node call. A throw becomes the failure that `onError` builds. */
export const attempt = <A>(
  run: () => A,
  onError: (thrown: unknown) => Failure,
): Effect.Effect<A, Failure> => Effect.try({ try: run, catch: onError });

/** Run a sync call and turn a throw into none. */
export const tryOption = <A>(run: () => A): Option.Option<A> =>
  Effect.runSync(Effect.option(Effect.try(run)));

// --- Files ---------------------------------------------------------------------------------------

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
  Option.exists(
    tryOption(() => statSync(path)),
    (stat) => stat.isDirectory(),
  );

export const isFile = (path: string): boolean =>
  Option.exists(
    tryOption(() => statSync(path)),
    (stat) => stat.isFile(),
  );

export const isLink = (path: string): boolean =>
  Option.exists(
    tryOption(() => lstatSync(path)),
    (stat) => stat.isSymbolicLink(),
  );

/** True when anything has the name, a broken symlink too. */
export const taken = (path: string): boolean => Option.isSome(tryOption(() => lstatSync(path)));

export const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Read a file as strict UTF-8. A bad byte throws. */
export const readUtf8 = (path: string): string => strictUtf8.decode(readFileSync(path));

export const ensureDir = (dir: string, mode = 0o700): void => {
  mkdirSync(dir, { recursive: true, mode });
  chmodSync(dir, mode);
};

/** Write a file through a temp file in the same folder: flush to disk, then rename. */
export const atomicWrite = (path: string, text: string, mode: number): void => {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const temp = join(dir, `.${randomBytes(6).toString("hex")}.tmp`);
  writeFileSync(temp, text, { mode, flag: "wx", flush: true });
  chmodSync(temp, mode);
  renameSync(temp, path);
};

const sleepSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

/** Error codes of a folder that this process cannot write to. */
export const READ_ONLY_CODES: ReadonlySet<string> = new Set(["EROFS", "EACCES", "EPERM"]);

type LockTry = "held" | "busy" | "unwritable" | "broken";

/** Try to take one lock file, waiting up to about five seconds. */
const takeLock = (lockPath: string): LockTry => {
  const made = tryCode(() => mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 }));
  if ("code" in made) return READ_ONLY_CODES.has(made.code) ? "unwritable" : "broken";
  for (let tries = 0; tries < 200; tries += 1) {
    const opened = tryCode(() => openSync(lockPath, "wx", 0o600));
    if ("value" in opened) {
      closeSync(opened.value);
      return "held";
    }
    if (opened.code !== "EEXIST") return READ_ONLY_CODES.has(opened.code) ? "unwritable" : "broken";
    const age = tryOption(() => Date.now() - statSync(lockPath).mtimeMs);
    if (Option.isSome(age) && age.value > 60_000) tryOption(() => unlinkSync(lockPath));
    else sleepSync(25);
  }
  return "busy";
};

/** Run one filesystem call, and return its value or its errno code. */
const tryCode = <A>(run: () => A): { readonly value: A } | { readonly code: string } =>
  Effect.runSync(
    Effect.try({ try: run, catch: (thrown) => errorCode(thrown) ?? "" }).pipe(
      Effect.match({
        onFailure: (code) => ({ code }),
        onSuccess: (value) => ({ value }),
      }),
    ),
  );

/**
 * Hold an exclusive lock file while `body` runs. A lock older than a minute is stale. Callers use a
 * `.node.lock` name: the Python client leaves empty `flock` files on disk, which must not block us.
 * When the folder of `lockPath` is read-only, the lock is taken at `fallbackPath` instead.
 */
export const withLock = <A, E>(
  lockPath: string,
  onBusy: () => Failure,
  body: Effect.Effect<A, E>,
  fallbackPath?: string,
): Effect.Effect<A, E | Failure> =>
  Effect.acquireUseRelease(
    Effect.suspend(() => {
      const first = takeLock(lockPath);
      if (first === "held") return Effect.succeed(lockPath);
      if (first === "unwritable" && fallbackPath !== undefined && takeLock(fallbackPath) === "held")
        return Effect.succeed(fallbackPath);
      return Effect.fail(onBusy());
    }),
    () => body,
    (held) => Effect.sync(() => void tryOption(() => unlinkSync(held))),
  );

// --- Text helpers --------------------------------------------------------------------------------

export const shellQuote = (value: string): string =>
  /^[\w@%+=:,./-]+$/u.test(value) ? value : `'${value.replaceAll("'", `'"'"'`)}'`;

export const formatBytes = (count: number): string => {
  if (count < 1024) return `${count} bytes`;
  const [size, unit] = count < 1024 * 1024 ? [count / 1024, "KiB"] : [count / 1024 / 1024, "MiB"];
  return `${size.toFixed(1).replace(/\.0$/u, "")} ${unit}`;
};

export const plural = (count: number, word: string): string =>
  `${count} ${word}${count === 1 ? "" : "s"}`;

/** Python `str.rstrip("/")`. */
export const rstripSlash = (value: string): string => value.replace(/\/+$/u, "");

// --- Validators ----------------------------------------------------------------------------------

export const DRAFT_ID_RE = /^[a-z0-9]{6,32}$/u;
export const GENERATED_DRAFT_ID_RE = /^[a-z0-9]{12}$/u;
export const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/u;
export const DRAFT_REF_RE = /^[a-z0-9][a-z0-9-]{1,39}$/u;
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

/** A positive whole number up to `max`. */
export const isVersion = (value: unknown, max = Number.MAX_SAFE_INTEGER): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max;

export const badTag = (word: string): string =>
  `Invalid tag '${word.trim()}': use 1 to 32 letters, digits, dots, underscores, or hyphens.`;

/** Split, lower-case and de-duplicate tag words. A bad tag is a message. */
export const parseTags = (values: ReadonlyArray<string>): string[] | string => {
  const tags: string[] = [];
  for (const part of values.flatMap((value) => value.split(","))) {
    const tag = part.trim().toLowerCase();
    if (tag !== "" && !TAG_RE.test(tag)) return badTag(part);
    if (tag !== "" && !tags.includes(tag)) tags.push(tag);
  }
  return tags.length > MAX_TAGS ? `A draft holds at most ${MAX_TAGS} tags.` : tags;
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
  if (value !== value.trim() || /[\\\s\u007f]/u.test(value) || !controlFree(value))
    return `${label} must be an unambiguous http(s) URL without whitespace.`;
  const match =
    /^([A-Za-z][A-Za-z0-9+.-]*):(?:\/\/([^/?#]*))?([^?#]*)(?:\?([^#]*))?(?:#(.*))?$/u.exec(value);
  if (match === null) return `${label} must be an http(s) URL.`;
  const [, rawScheme = "", netloc = "", rawPath = "", query = "", fragment = ""] = match;
  const scheme = rawScheme.toLowerCase();
  const at = netloc.lastIndexOf("@");
  const hostPort = at === -1 ? netloc : netloc.slice(at + 1);
  const bracket = /^\[([^\]]*)\](?::(.*))?$/u.exec(hostPort);
  const portMatch = bracket ?? /^([^:]*)(?::(.*))?$/u.exec(hostPort);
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
  const segments = path.split("/").slice(1);
  if (
    path.startsWith("//") ||
    segments.some((part) => part === "" || part === "." || part === "..")
  )
    return `${label} contains an ambiguous path.`;
  const shownHost = bracket === null ? host : `[${host}]`;
  const shownPort = port === "" ? "" : `:${port}`;
  return { url: `${scheme}://${shownHost}${shownPort}${path}`, scheme, host, port, path };
};

export const isLoopbackHost = (host: string): boolean =>
  host === "localhost" || /^127(?:\.\d{1,3}){3}$/u.test(host) || host === "::1";

export const isTailscaleHost = (host: string): boolean => {
  const v4 = /^100\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/u.exec(host);
  if (v4 === null) return host.startsWith("fd7a:115c:a1e0:");
  const second = Number(v4[1]);
  return second >= 64 && second <= 127;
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

const bareHost = (url: URL): string => url.hostname.replace(/^\[|\]$/gu, "");

/** The draft part of a draft URL, checked against the server when one is known. */
const draftTail = (value: string, url: URL, baseUrl: string | undefined): string | Failure => {
  if (baseUrl === undefined) return url.pathname;
  const base = new URL(baseUrl);
  const sameHost =
    url.hostname === base.hostname ||
    (isLoopbackHost(bareHost(url)) && isLoopbackHost(bareHost(base)));
  const basePath = rstripSlash(base.pathname);
  if (
    url.protocol !== base.protocol ||
    url.port !== base.port ||
    !sameHost ||
    !url.pathname.startsWith(`${basePath}/`)
  )
    return configFailure(`${value} does not match configured Pressbed server ${baseUrl}.`);
  return url.pathname.slice(basePath.length);
};

/** Turn an ID, a slug or a draft URL into a lower-case reference. */
export const parseDraftRef = (value: string, baseUrl?: string): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    let ref = value.trim();
    if (ref.includes("://")) {
      const url = Option.getOrUndefined(tryOption(() => new URL(ref)));
      if (url === undefined) return yield* configFailure(`Not a valid URL: ${value}`);
      const tail = draftTail(value, url, baseUrl);
      if (!isStr(tail)) return yield* tail;
      const found =
        /^\/[df]\/([^/]+)/u.exec(tail) ??
        (baseUrl === undefined ? /(?:^|\/)[df]\/([^/]+)/u.exec(tail) : null);
      if (found === null) return yield* configFailure(`${value} is not a Pressbed draft URL.`);
      ref = found[1] ?? "";
    }
    ref = ref.toLowerCase();
    if (!DRAFT_REF_RE.test(ref)) return yield* configFailure("Draft ID or custom URL is invalid.");
    return ref;
  });
