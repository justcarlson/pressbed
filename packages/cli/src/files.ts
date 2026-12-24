/**
 * The file commands: `put` stores one file or media file and makes a file draft of it, and `get`
 * saves a file draft, or the source of a page draft, to disk. Both stream: no file is read whole
 * into memory, and each downloaded byte is hashed on its way to the disk.
 */
import { Effect, Option } from "effect";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve } from "node:path";
import { flag, isParsed, many, one, opts, parseArgv } from "./args.ts";
import type { ArgSpec, OptSpec, Parsed } from "./args.ts";
import {
  DRAFT_REF_RE,
  EXIT_OK,
  EXIT_USAGE,
  NetError,
  attempt,
  configFailure,
  emitFailure,
  emitJson,
  expandUser,
  failure,
  formatBytes,
  isDirectory,
  isFile,
  isRec,
  jsonOf,
  originOf,
  parseTags,
  provenanceHeaders,
  recOf,
  slugProblem,
  strOf,
  taken,
  tryOption,
} from "./base.ts";
import type { Ctx, Failure, Rec } from "./base.ts";
import { bodyText, download, send } from "./http.ts";
import type { HttpResult } from "./http.ts";
import { makeRequest } from "./manage.ts";
import { baseUrlFor, lookupApiKey } from "./state.ts";
import { VISIBILITIES, errorDetail } from "./upload.ts";

export const FILE_COMMANDS: ReadonlySet<string> = new Set(["put", "get"]);

/** One resumable part. The server cuts a larger file into parts of this size. */
const PART_BYTES = 8 * 1024 * 1024;
/** A part, or a whole small blob, may take a while on a slow link. */
const UPLOAD_TIMEOUT_MS = 10 * 60_000;

export const PUT_USAGE = `usage: pressbed put FILE|- [options]
Store a file or media file and make a file draft of it. Use - to read standard input.
  --title TEXT --description TEXT --slug NAME --tag TAG (repeatable) --mime TYPE
  --visibility ${VISIBILITIES.join("|")} --workspace NAME
  --draft            keep it private (the same as --visibility private)
  --expires WHEN     an ISO time, or a span such as 90m, 12h, 7d or 2w
  --json --base-url URL
`;

export const GET_USAGE = `usage: pressbed get URL|REF [-o PATH] [options]
Save a file draft, or the source of a page draft, to disk. It checks the SHA-256 when the server sends one.
  -o, --output PATH  a file name, or a folder. Default: the file name of the draft.
  --json --base-url URL
`;

const COMMON: ReadonlyArray<OptSpec> = [
  { names: ["--base-url", "--api-url"], kind: "one" },
  ...opts("flag", "json", "allow-insecure-http"),
];

export const PUT_SPEC: ArgSpec = {
  opts: [
    ...COMMON,
    ...opts("one", "title", "description", "slug", "mime", "workspace", "expires"),
    ...opts("many", "tag"),
    ...opts("flag", "draft"),
    { names: ["--visibility"], kind: "one", choices: VISIBILITIES },
  ],
  positionals: [{ name: "file" }],
};

export const GET_SPEC: ArgSpec = {
  opts: [...COMMON, { names: ["--output", "-o"], kind: "one" }],
  positionals: [{ name: "target" }],
};

// --- Helpers -------------------------------------------------------------------------------------

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".flac": "audio/flac",
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".json": "application/json",
  ".csv": "text/csv",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".html": "text/html",
};

export const mimeFor = (name: string): string =>
  MIME_BY_EXTENSION[extname(name).toLowerCase()] ?? "application/octet-stream";

const SPANS: Readonly<Record<string, number>> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
};

/** `7d` becomes an ISO time that far from now. Any other text goes to the server unchanged. */
export const expiryOf = (text: string): string => {
  const span = /^(\d{1,6})([smhdw])$/u.exec(text.trim());
  return span === null
    ? text.trim()
    : new Date(Date.now() + Number(span[1]) * (SPANS[span[2] ?? "s"] ?? 1000)).toISOString();
};

export const tokenFor = (
  ctx: Ctx,
  base: string,
  optional: boolean,
): Effect.Effect<string, Failure> =>
  lookupApiKey(ctx, base).pipe(
    Effect.catchIf(
      (problem) => optional && problem.code === "missing_token",
      () => Effect.succeed(""),
    ),
  );

/** The SHA-256 and the size of a file, read as a stream. */
export const hashFile = (file: string): Effect.Effect<{ sha256: string; size: number }, Failure> =>
  Effect.callback((resume) => {
    const hash = createHash("sha256");
    let size = 0;
    const input = createReadStream(file);
    input.on("data", (chunk: Buffer) => {
      hash.update(chunk);
      size += chunk.length;
    });
    input.on("error", (problem) =>
      resume(Effect.fail(configFailure(`Cannot read ${file}: ${problem.message}`))),
    );
    input.on("end", () => resume(Effect.succeed({ sha256: hash.digest("hex"), size })));
    return Effect.sync(() => input.destroy());
  });

/** Copy standard input to a file in a new private folder. The folder is the result. */
const spoolStdin = (): Effect.Effect<{ dir: string; file: string }, Failure> =>
  Effect.gen(function* () {
    const dir = yield* attempt(
      () => mkdtempSync(join(tmpdir(), "pressbed-put-")),
      () => configFailure("Cannot make a temporary folder for standard input."),
    );
    const file = join(dir, "stdin");
    yield* Effect.callback<void, Failure>((resume) => {
      const sink = createWriteStream(file, { mode: 0o600 });
      process.stdin.on("error", () =>
        resume(Effect.fail(configFailure("Cannot read standard input."))),
      );
      sink.on("error", () =>
        resume(Effect.fail(configFailure("Cannot write the temporary file."))),
      );
      sink.on("finish", () => resume(Effect.void));
      process.stdin.pipe(sink);
      return Effect.sync(() => sink.destroy());
    }).pipe(Effect.onError(() => Effect.sync(() => dropFolder(dir))));
    return { dir, file };
  });

const dropFolder = (dir: string): void => {
  tryOption(() => rmSync(dir, { recursive: true, force: true }));
};

const dropFile = (file: string): void => {
  tryOption(() => rmSync(file, { force: true }));
};

/** The reply of a binary call: the JSON object, or the server's own words as a failure. */
const jsonReply = (reply: HttpResult, token: string): Effect.Effect<Rec, Failure> => {
  if (reply.status >= 300)
    return Effect.fail(
      configFailure(
        `Upload failed (${reply.status}): ${errorDetail(reply.status, bodyText(reply), token).detail}`,
      ),
    );
  const data = jsonOf(bodyText(reply));
  return isRec(data)
    ? Effect.succeed(data)
    : Effect.fail(configFailure("Server returned an invalid response."));
};

/** PUT `length` bytes of a file, from `start`, as one request. A retry opens the file again. */
const putRange = (
  url: string,
  token: string,
  file: string,
  start: number,
  length: number,
  mime: string,
): Effect.Effect<HttpResult, NetError> =>
  Effect.suspend(() =>
    send({
      url,
      method: "PUT",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": mime,
        "Content-Length": String(length),
      },
      timeoutMs: UPLOAD_TIMEOUT_MS,
      ...(length === 0
        ? { body: "" }
        : { stream: createReadStream(file, { start, end: start + length - 1 }) }),
    }),
  ).pipe(Effect.retry({ times: 2 }));

// --- put -----------------------------------------------------------------------------------------

interface Stored {
  readonly sha256: string;
  readonly size: number;
  /** False when the server already held the bytes. */
  readonly sent: boolean;
}

/** Make sure the server holds the file: ask first, then send one blob or resumable parts. */
const storeFile = (
  ctx: Ctx,
  base: string,
  token: string,
  file: string,
  mime: string,
): Effect.Effect<Stored, Failure | NetError> =>
  Effect.gen(function* () {
    const request = makeRequest(ctx, base);
    const { sha256, size } = yield* hashFile(file);
    const known = yield* request({
      path: "/api/blobs/check",
      method: "POST",
      payload: { blobs: [{ sha256, sizeBytes: size }] },
    });
    const present = Array.isArray(known["present"]) && known["present"].includes(sha256);
    if (present) return { sha256, size, sent: false };
    yield* sendBlob(ctx, base, token, file, { sha256, size }, mime);
    return { sha256, size, sent: true };
  });

/** Send the bytes of a file the server does not hold: one blob, or resumable parts. */
export const sendBlob = (
  ctx: Ctx,
  base: string,
  token: string,
  file: string,
  blob: { readonly sha256: string; readonly size: number },
  mime: string,
): Effect.Effect<void, Failure | NetError> =>
  Effect.gen(function* () {
    const request = makeRequest(ctx, base);
    const { sha256, size } = blob;
    if (size <= PART_BYTES) {
      const reply = yield* putRange(`${base}/api/blobs/${sha256}`, token, file, 0, size, mime);
      yield* jsonReply(reply, token);
      return;
    }
    const opened = yield* request({
      path: "/api/uploads/sessions",
      method: "POST",
      payload: { sha256, totalBytes: size, mimeType: mime },
    });
    const id = strOf(opened["id"]) ?? "";
    const partBytes = typeof opened["partBytes"] === "number" ? opened["partBytes"] : PART_BYTES;
    if (id === "" || partBytes < 1)
      return yield* configFailure("The server did not open an upload.");
    const parts = Math.ceil(size / partBytes);
    for (let index = 0; index < parts; index += 1) {
      const start = index * partBytes;
      const reply = yield* putRange(
        `${base}/api/uploads/sessions/${id}/parts/${index}`,
        token,
        file,
        start,
        Math.min(partBytes, size - start),
        mime,
      );
      yield* jsonReply(reply, token);
      ctx.err(`Sent part ${index + 1} of ${parts}\n`);
    }
    yield* request({ path: `/api/uploads/sessions/${id}/complete`, method: "POST", payload: {} });
  });

const putPayload = (parsed: Parsed, name: string, mime: string): Effect.Effect<Rec, Failure> =>
  Effect.gen(function* () {
    const payload: Record<string, unknown> = {
      filename: name,
      mimeType: mime,
    };
    for (const key of ["title", "description", "slug", "workspace"] as const) {
      const value = one(parsed, key);
      if (value !== undefined) payload[key] = value;
    }
    const slug = one(parsed, "slug");
    const slugBad = slug === undefined ? undefined : slugProblem(slug);
    if (slugBad !== undefined) return yield* configFailure(slugBad, EXIT_USAGE);
    const visibility = flag(parsed, "draft") ? "private" : one(parsed, "visibility");
    if (visibility !== undefined) payload["visibility"] = visibility;
    if (many(parsed, "tag").length > 0) {
      const tags = parseTags(many(parsed, "tag"));
      if (typeof tags === "string") return yield* configFailure(tags, EXIT_USAGE);
      payload["tags"] = tags;
    }
    const expires = one(parsed, "expires");
    if (expires !== undefined) payload["expiresAt"] = expiryOf(expires);
    return payload;
  });

const putCommand = (ctx: Ctx, parsed: Parsed): Effect.Effect<number, Failure | NetError> =>
  Effect.gen(function* () {
    const json = flag(parsed, "json");
    if (flag(parsed, "draft") && one(parsed, "visibility") !== undefined)
      return yield* configFailure("Use --draft or --visibility, not both.", EXIT_USAGE);
    const flagged = one(parsed, "base-url");
    const base = yield* baseUrlFor(
      ctx,
      flagged === "" ? undefined : flagged,
      flag(parsed, "allow-insecure-http"),
    );
    const source = parsed.pos[0] ?? "";
    const spooled = source === "-" ? yield* spoolStdin() : undefined;
    const run = Effect.gen(function* () {
      const file = spooled === undefined ? resolve(ctx.cwd, expandUser(ctx, source)) : spooled.file;
      if (!isFile(file)) return yield* configFailure(`${source} is not a file.`, EXIT_USAGE);
      const name = spooled === undefined ? basename(file) : (one(parsed, "title") ?? "stdin");
      const mime = one(parsed, "mime") ?? mimeFor(name);
      const basePayload = yield* putPayload(parsed, name, mime);
      const token = yield* tokenFor(ctx, base, false);
      const stored = yield* storeFile(ctx, base, token, file, mime);
      const payload = { sha256: stored.sha256, ...basePayload };
      const made = yield* makeRequest(
        ctx,
        base,
      )({
        path: "/api/files",
        method: "POST",
        payload,
        headers: provenanceHeaders(ctx),
      });
      const draft = recOf(made["draft"]);
      if (json)
        emitJson(ctx, {
          ok: true,
          sha256: stored.sha256,
          sizeBytes: stored.size,
          uploaded: stored.sent,
          draft,
        });
      else {
        ctx.out(`${strOf(draft["publicUrl"]) ?? ""}\n`);
        ctx.err(
          `${name}: ${formatBytes(stored.size)}${stored.sent ? "" : " (the server already held these bytes)"}\n`,
        );
      }
      return EXIT_OK;
    });
    return yield* run.pipe(
      Effect.ensuring(
        Effect.sync(() => (spooled === undefined ? undefined : dropFolder(spooled.dir))),
      ),
    );
  });

// --- get -----------------------------------------------------------------------------------------

/** The paths to try, in order, for a URL or a bare reference. */
const sourcePaths = (
  value: string,
  base: string,
): Effect.Effect<[string, ReadonlyArray<string>], Failure> =>
  Effect.gen(function* () {
    const target = value.trim();
    if (!target.includes("://")) {
      const ref = target.toLowerCase();
      if (!DRAFT_REF_RE.test(ref))
        return yield* configFailure("File ID or URL is invalid.", EXIT_USAGE);
      return [ref, [`/f/${ref}`, `/f/${ref}/archive`, `/d/${ref}/raw`]];
    }
    const url = Option.getOrUndefined(tryOption(() => new URL(target)));
    if (url === undefined || originOf(target) !== originOf(base))
      return yield* configFailure(`${target} does not match configured Pressbed server ${base}.`);
    const prefix = new URL(base).pathname.replace(/\/+$/u, "");
    const found = /^\/(f|d)\/([^/]+)/u.exec(url.pathname.slice(prefix.length));
    const ref = (found?.[2] ?? "").toLowerCase();
    if (found === null || !DRAFT_REF_RE.test(ref))
      return yield* configFailure(`${target} is not a Pressbed file or draft URL.`);
    return found[1] === "f"
      ? [ref, [`/f/${ref}`, `/f/${ref}/archive`]]
      : [ref, [`/f/${ref}`, `/f/${ref}/archive`, `/d/${ref}/raw`]];
  });

/** A safe file name out of a Content-Disposition header, or the fallback. */
const dispositionName = (header: string | undefined, fallback: string): string => {
  const quoted = /filename="([^"]{1,200})"/u.exec(header ?? "")?.[1];
  const clean = basename(quoted ?? "").replace(/[^A-Za-z0-9._ -]/gu, "_");
  return clean === "" || clean === "." || clean === ".." ? fallback : clean;
};

const getCommand = (ctx: Ctx, parsed: Parsed): Effect.Effect<number, Failure | NetError> =>
  Effect.gen(function* () {
    const json = flag(parsed, "json");
    const flagged = one(parsed, "base-url");
    const base = yield* baseUrlFor(
      ctx,
      flagged === "" ? undefined : flagged,
      flag(parsed, "allow-insecure-http"),
    );
    const token = yield* tokenFor(ctx, base, true);
    const [ref, paths] = yield* sourcePaths(parsed.pos[0] ?? "", base);
    const output = one(parsed, "output");
    const given = output === undefined ? undefined : resolve(ctx.cwd, expandUser(ctx, output));
    if (given !== undefined && !isDirectory(given) && !isDirectory(dirname(given)))
      return yield* configFailure(`The folder ${dirname(given)} does not exist.`, EXIT_USAGE);
    const headers: Record<string, string> =
      token === "" ? {} : { Authorization: `Bearer ${token}` };

    let saved: { path: string; sha256: string; size: number; verified: boolean } | undefined;
    let last: string | undefined;
    for (const path of paths) {
      const folder = given === undefined ? ctx.cwd : isDirectory(given) ? given : dirname(given);
      const stage = join(folder, `.pressbed-${randomBytes(6).toString("hex")}.part`);
      const got = yield* download(base + path, headers, stage).pipe(
        Effect.onError(() => Effect.sync(() => dropFile(stage))),
      );
      // A 404 tries the next path. A 302 is a site: its `/archive` is the ZIP of its files.
      if ((got.status === 404 || got.status === 302) && path !== paths[paths.length - 1]) {
        dropFile(stage);
        continue;
      }
      if (got.status !== 200) {
        last = `Download failed (${got.status}): ${errorDetail(got.status, got.text, token).detail}`;
        dropFile(stage);
        break;
      }
      const announced = /^(?:W\/)?"?([0-9a-f]{64})"?$/u.exec(got.headers["etag"] ?? "")?.[1];
      if (announced !== undefined && announced !== got.sha256) {
        dropFile(stage);
        return yield* configFailure(
          "The downloaded bytes do not match the SHA-256 of the server. Nothing was saved.",
        );
      }
      const name = dispositionName(got.headers["content-disposition"], ref);
      const target = given === undefined || isDirectory(given) ? join(folder, name) : given;
      if (taken(target)) {
        dropFile(stage);
        return yield* configFailure(
          `${target} already exists. Choose another -o path.`,
          EXIT_USAGE,
        );
      }
      yield* attempt(
        () => renameSync(stage, target),
        () => failure("filesystem", `Cannot save ${target}.`),
      );
      saved = {
        path: target,
        sha256: got.sha256,
        size: got.size,
        verified: announced !== undefined,
      };
      break;
    }
    if (saved === undefined) return yield* configFailure(last ?? `Nothing found for ${ref}.`);
    if (json) emitJson(ctx, { ok: true, ...saved });
    else {
      ctx.out(`${saved.path}\n`);
      ctx.err(
        `${formatBytes(saved.size)} saved, sha256 ${saved.sha256}${saved.verified ? " (verified)" : ""}\n`,
      );
    }
    return EXIT_OK;
  });

// --- Dispatch ------------------------------------------------------------------------------------

/** Run `put` or `get`. The result is the exit code. */
export const filesMain = (ctx: Ctx, argv: ReadonlyArray<string>): Effect.Effect<number> => {
  const name = argv[0] ?? "";
  const put = name === "put";
  const parsed = parseArgv(argv.slice(1), put ? PUT_SPEC : GET_SPEC);
  if (!isParsed(parsed)) {
    ctx.err(`${put ? PUT_USAGE : GET_USAGE}pressbed ${name}: error: ${parsed}\n`);
    return Effect.succeed(EXIT_USAGE);
  }
  if (flag(parsed, "help")) {
    ctx.out(put ? PUT_USAGE : GET_USAGE);
    return Effect.succeed(EXIT_OK);
  }
  const json = flag(parsed, "json");
  return (put ? putCommand(ctx, parsed) : getCommand(ctx, parsed)).pipe(
    Effect.catchTag("NetError", (problem) =>
      Effect.fail(failure("network", `Request failed: ${problem.message}`)),
    ),
    Effect.catch((problem) => Effect.succeed(emitFailure(ctx, json, problem))),
  );
};
