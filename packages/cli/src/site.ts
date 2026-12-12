/**
 * `pressbed site put DIR`: publish a folder as one site draft. The walk is safe (a link out of the
 * folder, a secret file or a secret-looking text is skipped and named, and `--strict` refuses the
 * whole run), blobs go up once by hash, and one atomic call makes the draft.
 */
import { Effect, Option } from "effect";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { CREDENTIAL_RULES, findAll } from "@pressbed/public-share/scanner";
import { flag, isParsed, many, one, opts, parseArgv } from "./args.ts";
import type { ArgSpec, Parsed } from "./args.ts";
import {
  EXIT_OK,
  EXIT_USAGE,
  NetError,
  configFailure,
  emitFailure,
  emitJson,
  expandUser,
  failure,
  formatBytes,
  isDirectory,
  listOf,
  parseTags,
  provenanceHeaders,
  recOf,
  slugProblem,
  strOf,
  tryOption,
} from "./base.ts";
import type { Ctx, Failure } from "./base.ts";
import { expiryOf, hashFile, mimeFor, sendBlob, tokenFor } from "./files.ts";
import { makeRequest } from "./manage.ts";
import { baseUrlFor } from "./state.ts";
import { VISIBILITIES } from "./upload.ts";

export const SITE_USAGE = `usage: pressbed site put DIR [options]
Publish a folder as a site draft. The folder needs an index.html. Blobs the server holds are not sent again.
  --title TEXT --description TEXT --slug NAME --tag TAG (repeatable)
  --visibility ${VISIBILITIES.join("|")} --workspace NAME
  --draft            keep it private (the same as --visibility private)
  --expires WHEN     an ISO time, or a span such as 90m, 12h, 7d or 2w
  --strict           stop with exit 2, before any upload, if a file is skipped or flagged
  --dry-run          count what would go up and send nothing
  --concurrency N    parallel uploads, 1 to 16 (default 4)
  --json --base-url URL
`;

const SITE_SPEC: ArgSpec = {
  opts: [
    { names: ["--base-url", "--api-url"], kind: "one" },
    ...opts("flag", "json", "allow-insecure-http", "draft", "strict", "dry-run"),
    ...opts("one", "title", "description", "slug", "workspace", "expires", "concurrency"),
    ...opts("many", "tag"),
    { names: ["--visibility"], kind: "one", choices: VISIBILITIES },
  ],
  positionals: [{ name: "dir" }],
};

// --- Safe walk -----------------------------------------------------------------------------------

/** Folders that never go up: version control, dependencies and keys. */
const EXCLUDED_DIRS: ReadonlySet<string> = new Set([".git", "node_modules", ".ssh"]);
/** File names that hold secrets. */
const SECRET_NAMES: ReadonlyArray<RegExp> = [
  /^\.env$/iu,
  /^\.env\..+/iu,
  /^id_(?:rsa|ed25519|ecdsa|dsa)(?:\..*)?$/iu,
  /\.pem$/iu,
  /\.key$/iu,
];
/** Text types that the secret scan reads. */
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set(
  ".html .htm .css .js .mjs .cjs .json .svg .txt .md .xml .csv .map .yml .yaml .toml .ini .conf .env"
    .split(" ")
    .map((item) => item.toLowerCase()),
);
const SCAN_LIMIT_BYTES = 4 * 1024 * 1024;
const MAX_FILES = 10_000;
const MAX_PATH_BYTES = 1024;

export type SkipReason =
  | "excluded-directory"
  | "secret-file"
  | "secret-match"
  | "symlink-escape"
  | "symlink-directory"
  | "broken-symlink"
  | "special-file"
  | "invalid-path";

export interface Skipped {
  readonly path: string;
  readonly reason: SkipReason;
  /** The scanner rules that matched, for `secret-match`. Never the matched text. */
  readonly rules?: ReadonlyArray<string>;
}

interface SiteFile {
  /** The site path, with `/` between parts. */
  readonly rel: string;
  /** The file to read. For a link inside the folder this is its target. */
  readonly abs: string;
}

/** The value of a call that may throw, or undefined. */
const maybe = <A>(run: () => A): A | undefined => Option.getOrUndefined(tryOption(run));

const inside = (root: string, target: string): boolean => {
  const path = relative(root, target);
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
};

const badPath = (rel: string): boolean =>
  Buffer.byteLength(rel) > MAX_PATH_BYTES || [...rel].some((char) => char < " " || char === "\\");

const extensionOf = (name: string): string => {
  const base = name.slice(name.lastIndexOf("/") + 1);
  const dot = base.lastIndexOf(".");
  return dot <= 0 ? "" : base.slice(dot).toLowerCase();
};

/** The credential rules that match the text of `abs`, or none. */
const secretRules = (rel: string, abs: string, targetRel?: string): ReadonlyArray<string> => {
  const textLike =
    TEXT_EXTENSIONS.has(extensionOf(rel)) ||
    (targetRel !== undefined && TEXT_EXTENSIONS.has(extensionOf(targetRel)));
  if (!textLike) return [];
  const stat = maybe(() => lstatSync(abs));
  if (stat === undefined || stat.size > SCAN_LIMIT_BYTES) return [];
  const text = maybe(() => readFileSync(abs, "utf8"));
  if (text === undefined) return [];
  const found = findAll({ [rel]: text }, CREDENTIAL_RULES);
  return [...new Set(found.map((finding) => finding.rule))].sort();
};

interface Walked {
  readonly files: ReadonlyArray<SiteFile>;
  readonly skipped: ReadonlyArray<Skipped>;
}

/** Walk `dir` once. A name order makes the result the same on every run. */
export const walkSite = (dir: string): Walked => {
  const root = maybe(() => realpathSync(dir));
  if (root === undefined) return { files: [], skipped: [] };
  const files: Array<SiteFile> = [];
  const skipped: Array<Skipped> = [];
  const visit = (folder: string, prefix: string): void => {
    const names = maybe(() => readdirSync(folder)) ?? [];
    for (const name of [...names].sort()) {
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      const abs = join(folder, name);
      const stat = maybe(() => lstatSync(abs));
      if (stat === undefined) continue;
      if (stat.isDirectory()) {
        if (EXCLUDED_DIRS.has(name))
          skipped.push({ path: `${rel}/`, reason: "excluded-directory" });
        else visit(abs, rel);
        continue;
      }
      if (badPath(rel)) {
        skipped.push({ path: rel, reason: "invalid-path" });
        continue;
      }
      if (SECRET_NAMES.some((pattern) => pattern.test(name))) {
        skipped.push({ path: rel, reason: "secret-file" });
        continue;
      }
      let source = abs;
      let targetRel: string | undefined;
      if (stat.isSymbolicLink()) {
        const target = maybe(() => realpathSync(abs));
        if (target === undefined) {
          skipped.push({ path: rel, reason: "broken-symlink" });
          continue;
        }
        if (!inside(root, target)) {
          skipped.push({ path: rel, reason: "symlink-escape" });
          continue;
        }
        const kind = maybe(() => lstatSync(target));
        if (kind === undefined || kind.isDirectory()) {
          skipped.push({ path: rel, reason: "symlink-directory" });
          continue;
        }
        if (!kind.isFile()) {
          skipped.push({ path: rel, reason: "special-file" });
          continue;
        }
        targetRel = relative(root, target).split(sep).join("/");
        const targetParts = targetRel.split("/");
        if (targetParts.slice(0, -1).some((part) => EXCLUDED_DIRS.has(part))) {
          skipped.push({ path: rel, reason: "excluded-directory" });
          continue;
        }
        const targetName = targetParts.at(-1) ?? "";
        if (SECRET_NAMES.some((pattern) => pattern.test(targetName))) {
          skipped.push({ path: rel, reason: "secret-file" });
          continue;
        }
        source = target;
      } else if (!stat.isFile()) {
        skipped.push({ path: rel, reason: "special-file" });
        continue;
      }
      const rules = secretRules(rel, source, targetRel);
      if (rules.length > 0) skipped.push({ path: rel, reason: "secret-match", rules });
      else files.push({ rel, abs: source });
    }
  };
  visit(root, "");
  return { files, skipped };
};

// --- put -----------------------------------------------------------------------------------------

interface Hashed extends SiteFile {
  readonly sha256: string;
  readonly size: number;
}

interface Plan {
  readonly files: ReadonlyArray<Hashed>;
  /** One entry per distinct blob the server does not hold. */
  readonly toSend: ReadonlyArray<Hashed>;
  readonly totalBytes: number;
  readonly uploadBytes: number;
}

const CHECK_BATCH = 1000;

const skippedText = (item: Skipped): string =>
  `${item.path}: ${item.reason}${item.rules === undefined ? "" : ` (${item.rules.join(", ")})`}`;

/** Hash every file and ask the server which blobs it holds. */
const planUpload = (
  ctx: Ctx,
  base: string,
  files: ReadonlyArray<SiteFile>,
): Effect.Effect<Plan, Failure | NetError> =>
  Effect.gen(function* () {
    const hashed: ReadonlyArray<Hashed> = yield* Effect.forEach(
      files,
      (file) => Effect.map(hashFile(file.abs), (digest) => ({ ...file, ...digest })),
      { concurrency: 8 },
    );
    const distinct = new Map<string, Hashed>();
    for (const file of hashed) if (!distinct.has(file.sha256)) distinct.set(file.sha256, file);
    const blobs = [...distinct.values()];
    const request = makeRequest(ctx, base);
    const present = new Set<string>();
    for (let start = 0; start < blobs.length; start += CHECK_BATCH) {
      const known = yield* request({
        path: "/api/blobs/check",
        method: "POST",
        payload: {
          blobs: blobs
            .slice(start, start + CHECK_BATCH)
            .map((blob) => ({ sha256: blob.sha256, sizeBytes: blob.size })),
        },
      });
      for (const sha of listOf(known["present"])) if (typeof sha === "string") present.add(sha);
    }
    const toSend = blobs.filter((blob) => !present.has(blob.sha256));
    return {
      files: hashed,
      toSend,
      totalBytes: hashed.reduce((sum, file) => sum + file.size, 0),
      uploadBytes: toSend.reduce((sum, blob) => sum + blob.size, 0),
    };
  });

const siteMetadata = (parsed: Parsed): Effect.Effect<Record<string, unknown>, Failure> =>
  Effect.gen(function* () {
    const payload: Record<string, unknown> = {};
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

const concurrencyOf = (parsed: Parsed): Effect.Effect<number, Failure> => {
  const text = one(parsed, "concurrency");
  if (text === undefined) return Effect.succeed(4);
  const value = /^\d{1,3}$/u.test(text) ? Number(text) : 0;
  return value >= 1 && value <= 16
    ? Effect.succeed(value)
    : Effect.fail(configFailure("--concurrency must be a number from 1 to 16.", EXIT_USAGE));
};

const putCommand = (ctx: Ctx, parsed: Parsed): Effect.Effect<number, Failure | NetError> =>
  Effect.gen(function* () {
    const json = flag(parsed, "json");
    const strict = flag(parsed, "strict");
    const dryRun = flag(parsed, "dry-run");
    if (flag(parsed, "draft") && one(parsed, "visibility") !== undefined)
      return yield* configFailure("Use --draft or --visibility, not both.", EXIT_USAGE);
    const concurrency = yield* concurrencyOf(parsed);
    const metadata = yield* siteMetadata(parsed);
    const given = parsed.pos[0] ?? "";
    const dir = resolve(ctx.cwd, expandUser(ctx, given));
    if (!isDirectory(dir)) return yield* configFailure(`${given} is not a folder.`, EXIT_USAGE);

    const { files, skipped } = walkSite(dir);
    if (strict && skipped.length > 0) {
      // Nothing has gone to the server: not a hash, not a check.
      if (json) emitJson(ctx, { ok: false, code: "strict_refused", skipped });
      else {
        ctx.err(`Refused (--strict): ${skipped.length} file(s) are skipped or flagged.\n`);
        for (const item of skipped) ctx.err(`  ${skippedText(item)}\n`);
      }
      return EXIT_USAGE;
    }
    if (files.length === 0)
      return yield* configFailure(`${given} has no file to publish.`, EXIT_USAGE);
    if (files.length > MAX_FILES)
      return yield* configFailure(`${given} has more than ${MAX_FILES} files.`, EXIT_USAGE);
    if (!files.some((file) => file.rel === "index.html"))
      return yield* configFailure(`${given} needs an index.html at its top.`, EXIT_USAGE);

    const flagged = one(parsed, "base-url");
    const base = yield* baseUrlFor(
      ctx,
      flagged === "" ? undefined : flagged,
      flag(parsed, "allow-insecure-http"),
    );
    const token = yield* tokenFor(ctx, base, false);
    const plan = yield* planUpload(ctx, base, files);
    const summary = {
      totalFiles: plan.files.length,
      totalBytes: plan.totalBytes,
      dedupHits: plan.files.length - plan.toSend.length,
      uploadFiles: plan.toSend.length,
      uploadBytes: plan.uploadBytes,
      skipped,
    };
    if (!json) for (const item of skipped) ctx.err(`Skipped ${skippedText(item)}\n`);
    if (dryRun) {
      if (json) emitJson(ctx, { ok: true, dryRun: true, ...summary });
      else
        ctx.out(
          `${summary.totalFiles} files, ${formatBytes(summary.totalBytes)}. Would send ${summary.uploadFiles} blobs, ${formatBytes(summary.uploadBytes)}.\n`,
        );
      return EXIT_OK;
    }

    yield* Effect.forEach(
      plan.toSend,
      (blob) =>
        sendBlob(
          ctx,
          base,
          token,
          blob.abs,
          { sha256: blob.sha256, size: blob.size },
          mimeFor(blob.rel),
        ),
      { concurrency, discard: true },
    );
    const made = yield* makeRequest(
      ctx,
      base,
    )({
      path: "/api/sites",
      method: "POST",
      payload: {
        ...metadata,
        files: plan.files.map((file) => ({ path: file.rel, sha256: file.sha256 })),
      },
      headers: provenanceHeaders(ctx),
    });
    const draft = recOf(made["draft"]);
    const siteUrl = strOf(made["siteUrl"]);
    if (json)
      emitJson(ctx, {
        ok: true,
        ...summary,
        fileCount: made["fileCount"],
        draft,
        ...(siteUrl === undefined ? {} : { siteUrl }),
      });
    else {
      ctx.out(`${siteUrl ?? strOf(draft["publicUrl"]) ?? ""}\n`);
      ctx.err(
        `${summary.totalFiles} files, ${formatBytes(summary.totalBytes)}. Sent ${summary.uploadFiles} blobs, ${formatBytes(summary.uploadBytes)}.\n`,
      );
    }
    return EXIT_OK;
  });

/** Run `site put`. The result is the exit code. */
export const siteMain = (ctx: Ctx, argv: ReadonlyArray<string>): Effect.Effect<number> => {
  if (argv[0] !== "put") {
    const help = argv[0] === "--help" || argv[0] === "-h";
    (help ? ctx.out : ctx.err)(
      help ? SITE_USAGE : `${SITE_USAGE}pressbed site: error: use "site put DIR"\n`,
    );
    return Effect.succeed(help ? EXIT_OK : EXIT_USAGE);
  }
  const parsed = parseArgv(argv.slice(1), SITE_SPEC);
  if (!isParsed(parsed)) {
    ctx.err(`${SITE_USAGE}pressbed site put: error: ${parsed}\n`);
    return Effect.succeed(EXIT_USAGE);
  }
  if (flag(parsed, "help")) {
    ctx.out(SITE_USAGE);
    return Effect.succeed(EXIT_OK);
  }
  const json = flag(parsed, "json");
  return putCommand(ctx, parsed).pipe(
    Effect.catchTag("NetError", (problem) =>
      Effect.fail(failure("network", `Request failed: ${problem.message}`)),
    ),
    Effect.catch((problem) => Effect.succeed(emitFailure(ctx, json, problem))),
  );
};
