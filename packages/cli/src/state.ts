/**
 * Local state: the credentials file, the legacy token mirror and the per-source draft bindings.
 * The folder is `~/.pressbed`, or an existing `~/.tailplan`. Writes are atomic and private.
 */
import { Effect, Option } from "effect";
import { spawnSync } from "node:child_process";
import { TURN_THREAD_RE } from "@pressbed/core/schemas";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import {
  atomicWrite,
  attempt,
  configFailure,
  DRAFT_ID_RE,
  envVar,
  ensureDir,
  errorCode,
  EXIT_USAGE,
  failure,
  isRec,
  isStr,
  isVersion,
  jsonOf,
  originOf,
  recOf,
  rstripSlash,
  sha256Hex,
  stateJson,
  strOf,
  tryOption,
  validateBaseUrl,
  withLock,
} from "./base.ts";
import type { Ctx, Failure, Rec } from "./base.ts";

export const stateDir = (ctx: Ctx): string => {
  const primary = join(ctx.home, ".pressbed");
  const legacy = join(ctx.home, ".tailplan");
  return !existsSync(primary) && existsSync(legacy) ? legacy : primary;
};

export const credentialsPath = (ctx: Ctx): string => join(stateDir(ctx), "credentials.json");

export interface Credentials {
  readonly defaultBaseUrl: string | undefined;
  readonly origins: Readonly<Record<string, Rec>>;
}

const readText = (path: string): string | undefined =>
  Option.getOrUndefined(tryOption(() => readFileSync(path, "utf8")));

/** A missing or damaged file reads as empty. */
export const readCredentials = (ctx: Ctx): Credentials => {
  const text = readText(credentialsPath(ctx));
  const data = recOf(text === undefined ? undefined : jsonOf(text));
  const origins: Record<string, Rec> = {};
  for (const [origin, entry] of Object.entries(recOf(data["origins"])))
    if (isRec(entry)) origins[origin] = entry;
  return { defaultBaseUrl: strOf(data["defaultBaseUrl"]), origins };
};

const utcNow = (): string => new Date().toISOString().replace(/\.\d+Z$/u, "Z");
const UNSAFE_MIRROR = /[\s"'$`\\;&|<>()]/u;
const BASE_LINE = /^(?:PRESSBED|TAILPLAN)_BASE_URL=/u;

const envFileLines = (ctx: Ctx): ReadonlyArray<string> | undefined => {
  const text = readText(join(stateDir(ctx), "env"));
  return text === undefined ? undefined : text.split(/\r?\n/u);
};

const mirrorAllowed = (ctx: Ctx, tokenFile: string): boolean => {
  if (tokenFile !== "") return false;
  const lines = envFileLines(ctx);
  return (
    lines === undefined ||
    lines.every((line) => {
      const text = line.trim();
      return text === "" || text.startsWith("#") || BASE_LINE.test(text);
    })
  );
};

/** Take the old single-token files into the credentials map, once. */
const importLegacy = (ctx: Ctx, data: Credentials): Credentials => {
  const dir = stateDir(ctx);
  const token = readText(join(dir, "token"))?.trim() ?? "";
  const line = envFileLines(ctx)?.find((item) => BASE_LINE.test(item.trim()));
  const base = (line?.split("=", 2)[1] ?? "").trim().replaceAll('"', "");
  const origin = originOf(base);
  if (token === "" || origin === "") return data;
  return {
    defaultBaseUrl: rstripSlash(base),
    origins: { [origin]: { apiKey: token, updatedAt: utcNow() } },
  };
};

const writeCredentials = (ctx: Ctx, data: Credentials): void => {
  const body: Record<string, unknown> = { version: 1, origins: data.origins };
  if (data.defaultBaseUrl !== undefined) body["defaultBaseUrl"] = data.defaultBaseUrl;
  atomicWrite(credentialsPath(ctx), stateJson(body), 0o600);
};

const mirrorDefault = (ctx: Ctx, data: Credentials, tokenFile: string): void => {
  const dir = stateDir(ctx);
  const base = data.defaultBaseUrl;
  const key = base === undefined ? "" : (strOf(data.origins[originOf(base)]?.["apiKey"]) ?? "");
  if (
    base === undefined ||
    key === "" ||
    UNSAFE_MIRROR.test(base) ||
    !mirrorAllowed(ctx, tokenFile)
  )
    return;
  atomicWrite(join(dir, "token"), `${key}\n`, 0o600);
  atomicWrite(join(dir, "env"), `TAILPLAN_BASE_URL="${base}"\n`, 0o600);
};

const lockFor = <A, E>(ctx: Ctx, body: Effect.Effect<A, E>) =>
  withLock(
    join(stateDir(ctx), ".credentials.node.lock"),
    () =>
      configFailure("Could not lock local credentials; check ~/.pressbed permissions, then retry."),
    body,
  );

export interface SaveOptions {
  readonly keyId?: string | undefined;
  readonly accountName?: string | undefined;
  readonly defaultWorkspace?: string | undefined;
  readonly makeDefault?: boolean;
}

export const saveCredentials = (
  ctx: Ctx,
  baseUrl: string,
  apiKey: string,
  options: SaveOptions = {},
): Effect.Effect<void, Failure> =>
  Effect.gen(function* () {
    const origin = originOf(baseUrl);
    if (origin === "") return yield* configFailure("Base URL must be an http(s) URL.");
    const tokenFile = yield* envVar(ctx, "TOKEN_FILE");
    yield* attempt(
      () => ensureDir(stateDir(ctx)),
      () => configFailure("Could not create the local state folder."),
    );
    yield* lockFor(
      ctx,
      attempt(
        () => {
          let data = readCredentials(ctx);
          if (Object.keys(data.origins).length === 0 && tokenFile === "")
            data = importLegacy(ctx, data);
          const old = data.origins[origin] ?? {};
          const entry: Record<string, unknown> = old["apiKey"] === apiKey ? { ...old } : {};
          entry["apiKey"] = apiKey;
          for (const [name, value] of [
            ["keyId", options.keyId],
            ["accountName", options.accountName],
            ["defaultWorkspace", options.defaultWorkspace],
          ] as const)
            if (isStr(value) && value !== "") entry[name] = value;
          entry["updatedAt"] = utcNow();
          const next: Credentials = {
            defaultBaseUrl:
              (options.makeDefault ?? true) || data.defaultBaseUrl === undefined
                ? rstripSlash(baseUrl)
                : data.defaultBaseUrl,
            origins: { ...data.origins, [origin]: entry },
          };
          writeCredentials(ctx, next);
          if (tokenFile !== "") atomicWrite(tokenFile, `${apiKey}\n`, 0o600);
          mirrorDefault(ctx, next, tokenFile);
        },
        () => configFailure("Could not save local credentials; check ~/.pressbed permissions."),
      ),
    );
  });

export const removeCredentials = (ctx: Ctx, baseUrl: string): Effect.Effect<void, Failure> =>
  Effect.gen(function* () {
    const origin = originOf(baseUrl);
    const tokenFile = yield* envVar(ctx, "TOKEN_FILE");
    if (!existsSync(stateDir(ctx))) return;
    yield* lockFor(
      ctx,
      attempt(
        () => {
          const data = readCredentials(ctx);
          const { [origin]: _gone, ...origins } = data.origins;
          const wasDefault =
            data.defaultBaseUrl !== undefined && originOf(data.defaultBaseUrl) === origin;
          const next: Credentials = {
            defaultBaseUrl: wasDefault ? undefined : data.defaultBaseUrl,
            origins,
          };
          if (existsSync(credentialsPath(ctx)) || Object.keys(origins).length > 0)
            writeCredentials(ctx, next);
          if (wasDefault && mirrorAllowed(ctx, tokenFile)) {
            rmSync(join(stateDir(ctx), "token"), { force: true });
            rmSync(join(stateDir(ctx), "env"), { force: true });
          }
        },
        () => configFailure("Could not update local credentials; check ~/.pressbed permissions."),
      ),
    );
  });

export interface LookupOptions {
  readonly tokenPath?: string | undefined;
  readonly ignoreEnvKey?: boolean;
}

/**
 * The file a node writes for one agent thread: the short-lived turn token, nothing else. The name
 * is the SHA-256 of the thread id, so no id can climb out of the folder or break a file system.
 */
export const turnTokenPath = (ctx: Ctx, threadId: string): string =>
  join(stateDir(ctx), "turns", `${sha256Hex(threadId)}.token`);

const TURN_LOCKED = (detail: string): Failure =>
  failure("configuration", `This agent turn has a turn token that cannot be used: ${detail}.`, {
    code: "turn_token_unusable",
  });

/**
 * A node starts each agent thread with `T3CODE_THREAD_ID` set and a token file for that thread.
 * When the file exists it is the only key source: no environment key, no stored key, no fallback.
 * A file that is not a plain, readable, non-empty file fails closed.
 * No file, or a thread id that cannot name one, means this is not a node turn.
 */
type TurnRead =
  | { readonly kind: "absent" }
  | { readonly kind: "broken"; readonly detail: string }
  | { readonly kind: "token"; readonly text: string };

const BROKEN = (detail: string): TurnRead => ({ kind: "broken", detail });

/**
 * Read one token file without trusting the path. The `turns` folder must be a real folder that
 * only its owner can enter; the file opens with `O_NOFOLLOW` and is judged by its open handle, so a
 * swap between the check and the read cannot change what is read.
 */
const readTurnFile = (folder: string, file: string): TurnRead => {
  // oxlint-disable-next-line executor/no-try-catch-or-throw -- sync filesystem boundary: every failure becomes a typed result
  try {
    const dir = lstatSync(folder);
    if (dir.isSymbolicLink() || !dir.isDirectory())
      return BROKEN("its folder is not a plain folder");
    if ((dir.mode & 0o077) !== 0) return BROKEN("its folder is open to other users");
    const fd = openSync(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    // oxlint-disable-next-line executor/no-try-catch-or-throw -- sync filesystem boundary: the handle always closes
    try {
      const info = fstatSync(fd);
      if (!info.isFile()) return BROKEN("its file is not a regular file");
      if ((info.mode & 0o077) !== 0) return BROKEN("its file is open to other users");
      return { kind: "token", text: readFileSync(fd, "utf8").trim() };
    } finally {
      closeSync(fd);
    }
  } catch (thrown) {
    const code = errorCode(thrown);
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "absent" };
    if (code === "ELOOP") return BROKEN("its file is a symbolic link");
    return BROKEN("its file cannot be read");
  }
};

/**
 * A node starts each agent thread with `T3CODE_THREAD_ID` set and a token file for that thread.
 * When the file exists it is the only key source: no environment key, no stored key, no fallback.
 * A thread id that cannot be a thread id, or a file or folder that is not private, plain and
 * non-empty, fails closed. No file means this is not a node turn.
 */
export const turnLock = (ctx: Ctx): Effect.Effect<string | undefined, Failure> =>
  Effect.gen(function* () {
    const thread = (ctx.env["T3CODE_THREAD_ID"] ?? "").trim();
    if (thread === "") return undefined;
    if (!TURN_THREAD_RE.test(thread)) return yield* TURN_LOCKED("its thread id is not usable");
    const read = readTurnFile(join(stateDir(ctx), "turns"), turnTokenPath(ctx, thread));
    if (read.kind === "absent") return undefined;
    if (read.kind === "broken") return yield* TURN_LOCKED(read.detail);
    if (read.text === "") return yield* TURN_LOCKED("its file is empty");
    return read.text;
  });

/**
 * Find the API key: a node turn's own token first, then the environment, the credentials file and
 * the legacy token file.
 */
export const lookupApiKey = (
  ctx: Ctx,
  baseUrl?: string,
  options: LookupOptions = {},
): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    const locked = yield* turnLock(ctx);
    if (locked !== undefined) return locked;
    const fromEnv = options.ignoreEnvKey === true ? "" : yield* envVar(ctx, "API_KEY");
    if (fromEnv !== "") return fromEnv;
    const tokenFile = yield* envVar(ctx, "TOKEN_FILE");
    if (options.tokenPath === undefined && tokenFile === "") {
      const data = readCredentials(ctx);
      if (Object.keys(data.origins).length > 0) {
        const wanted =
          baseUrl !== undefined ? originOf(baseUrl) : originOf(data.defaultBaseUrl ?? "");
        const key = strOf(data.origins[wanted]?.["apiKey"])?.trim();
        if (key !== undefined && key !== "") return key;
        return yield* failure(
          "configuration",
          "No Pressbed key is stored for this server. Run: pressbed connect <url>",
          { code: "missing_token" },
        );
      }
    }
    const file = options.tokenPath ?? (tokenFile !== "" ? tokenFile : join(stateDir(ctx), "token"));
    return yield* Effect.try({
      try: () => readFileSync(file, "utf8").trim(),
      catch: (thrown) =>
        errorCode(thrown) === "ENOENT"
          ? failure(
              "configuration",
              "Pressbed token is missing; create ~/.pressbed/token, then retry.",
              { code: "missing_token" },
            )
          : configFailure(
              "Pressbed token could not be read; check its permissions and UTF-8 encoding.",
            ),
    });
  });

/** The server URL when the person gave none: saved default, env file, Tailscale, loopback. */
export const defaultBaseUrl = (ctx: Ctx): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    const saved = readCredentials(ctx).defaultBaseUrl;
    if (saved !== undefined && saved !== "") return saved;
    const file = join(stateDir(ctx), "env");
    if (existsSync(file)) {
      const lines = yield* Effect.try({
        try: () => readFileSync(file, "utf8").split(/\r?\n/u),
        catch: () =>
          configFailure(
            "Pressbed configuration could not be read; check ~/.pressbed/env permissions and UTF-8.",
          ),
      });
      const values = (prefix: string): ReadonlyArray<string> =>
        lines
          .map((line) => line.trim())
          .filter((line) => line.startsWith(prefix))
          .map((line) => line.slice(prefix.length).trim().replaceAll('"', ""));
      const [pressbed] = values("PRESSBED_BASE_URL=");
      if (pressbed !== undefined) return pressbed;
      const legacy = values("TAILPLAN_BASE_URL=").find((value) => value !== "");
      if (legacy !== undefined) return legacy;
    }
    const ip = Option.getOrUndefined(
      tryOption(() => spawnSync("tailscale", ["ip", "-4"], { encoding: "utf8", timeout: 3000 })),
    );
    const address = ip?.status === 0 ? (ip.stdout.split(/\r?\n/u)[0] ?? "").trim() : "";
    return address === "" ? "http://127.0.0.1:9127" : `http://${address}:9127`;
  });

/** The checked server URL: the flag, else the environment, else the default. */
export const baseUrlFor = (
  ctx: Ctx,
  flagged: string | undefined,
  allowInsecureHttp: boolean,
): Effect.Effect<string, Failure> =>
  Effect.gen(function* () {
    const configured =
      flagged ??
      (yield* Effect.gen(function* () {
        return (yield* envVar(ctx, "BASE_URL")) || (yield* defaultBaseUrl(ctx));
      }).pipe(Effect.mapError((problem) => configFailure(problem.message, EXIT_USAGE))));
    return yield* validateBaseUrl(configured, allowInsecureHttp);
  });

// --- Draft bindings ------------------------------------------------------------------------------

export interface Binding {
  readonly draftId: string;
  readonly publicUrl: string;
  readonly versionNumber: number;
  readonly slug?: string | undefined;
}

export const bindingPath = (ctx: Ctx, baseUrl: string, source: string): string =>
  join(stateDir(ctx), "drafts", `${sha256Hex(`${rstripSlash(baseUrl)}\n${source}`)}.json`);

const moveAside = (ctx: Ctx, path: string, why: string): void => {
  const aside = `${path}.corrupt-${Date.now()}`;
  tryOption(() => renameSync(path, aside));
  ctx.err(`Warning: ${path} ${why} Moved it to ${aside}.\n`);
};

const mappingFailure = (detail: string): Failure =>
  failure(
    "mapping",
    `Draft mapping error: ${detail} Fix or move ~/.pressbed/drafts.json, then retry.`,
  );

/** The `files` map of the legacy `drafts.json`. A missing or damaged file reads as empty. */
const legacyFiles = (ctx: Ctx): Rec => {
  const text = readText(join(stateDir(ctx), "drafts.json"));
  return recOf(recOf(text === undefined ? undefined : jsonOf(text))["files"]);
};

const validEntry = (entry: Rec): Binding | undefined => {
  const id = entry["draftId"];
  const version = entry["versionNumber"];
  if (!isStr(id) || !DRAFT_ID_RE.test(id) || !isStr(entry["publicUrl"]) || !isVersion(version))
    return undefined;
  return {
    draftId: id,
    publicUrl: entry["publicUrl"],
    versionNumber: version,
    slug: strOf(entry["slug"]),
  };
};

/** The binding of a source for a server: its own file, else the legacy `drafts.json`. */
export const readBinding = (
  ctx: Ctx,
  baseUrl: string,
  source: string,
): Effect.Effect<Binding | undefined, Failure> =>
  Effect.gen(function* () {
    const path = bindingPath(ctx, baseUrl, source);
    const text = readText(path);
    if (text !== undefined) {
      const data = jsonOf(text);
      if (!isRec(data)) {
        moveAside(ctx, path, data === undefined ? "was not valid JSON." : "had invalid state.");
        return undefined;
      }
      const entry = validEntry(data);
      if (entry === undefined) {
        moveAside(ctx, path, "had invalid state.");
        return yield* mappingFailure("the saved mapping for this file is not valid.");
      }
      return entry;
    }
    const entry = recOf(legacyFiles(ctx)[source]);
    if (Object.keys(entry).length === 0) return undefined;
    const apiUrl = strOf(entry["apiUrl"]);
    if (apiUrl !== undefined && rstripSlash(apiUrl) !== rstripSlash(baseUrl)) return undefined;
    const valid = validEntry(entry);
    return valid ?? (yield* mappingFailure("the legacy mapping for this file is not valid."));
  });

/** True when the legacy `drafts.json` holds any mapping. */
export const hasLegacyDrafts = (ctx: Ctx): boolean => Object.keys(legacyFiles(ctx)).length > 0;

export const legacyGeneratedMapping = (ctx: Ctx, generated: string): Binding | undefined =>
  validEntry(recOf(legacyFiles(ctx)[generated]));

export const saveBinding = (
  ctx: Ctx,
  baseUrl: string,
  source: string,
  binding: Binding,
  file: string,
): Effect.Effect<void, Failure> =>
  attempt(
    () => {
      const drafts = join(stateDir(ctx), "drafts");
      mkdirSync(drafts, { recursive: true, mode: 0o700 });
      tryOption(() => chmodSync(drafts, 0o700));
      const body: Record<string, unknown> = {
        draftId: binding.draftId,
        publicUrl: binding.publicUrl,
        versionNumber: binding.versionNumber,
        apiUrl: rstripSlash(baseUrl),
        file,
        updatedAt: utcNow(),
      };
      if (binding.slug !== undefined) body["slug"] = binding.slug;
      atomicWrite(bindingPath(ctx, baseUrl, source), stateJson(body), 0o600);
    },
    (thrown) =>
      failure(
        "mapping",
        "Could not save the local draft mapping after upload; fix disk/permissions, then rerun with --draft <id> to avoid creating a duplicate.",
        { code: errorCode(thrown) },
      ),
  );
