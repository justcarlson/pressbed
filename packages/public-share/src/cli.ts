/**
 * The `pressbed-public` command line.
 *
 *   publish-public   seal (Mode 1) or publish (Mode 2) a file, a folder or a private draft
 *   revoke-public    take a share down: tombstone, delete old deployments, check the live host
 *   sweep-expired    expire what is due and finish pending revocations (for a systemd timer)
 *   open             fetch a share, verify the Ed25519 signature and decrypt it on this machine
 *   export-capsule   write an offline encrypted .html file; the key is printed apart
 *   list-public      list the shares in the local ledger
 *   keygen           make an Ed25519 signing key
 *
 * Secrets go through stdin or the environment, never through an argument.
 *
 * Exit codes: 0 done, 1 failed, 2 wrong usage, 3 the scanner blocked the publish.
 */
import { Effect, Schema } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { defaultConfigPath, loadConfig, resolvePagesTarget, resolveSigner } from "./config.ts";
import type { LoadedConfig } from "./config.ts";
import { generateEd25519KeyPair } from "./crypto.ts";
import { prepareSources } from "./html-prep.ts";
import type { PreparedDoc } from "./html-prep.ts";
import {
  atomicWrite,
  DEFAULT_PROM_PREFIX,
  defaultStateDir,
  PROM_PREFIX_PATTERN,
  readLedger,
} from "./ledger.ts";
import { openShare, writeArchive } from "./open.ts";
import {
  deploySandbox,
  exportCapsule,
  listShares,
  loadRules,
  publishE2ee,
  publishPublic,
  revoke,
  slugify,
  sweep,
} from "./ops.ts";
import type { Ops } from "./ops.ts";
import { fetchDraftSources, normalizeServer, pathKind, readLocalSources } from "./sources.ts";
import {
  ConfigError,
  CryptoError,
  DEFAULT_TTL,
  LedgerError,
  PagesError,
  PrepError,
  ScanBlockedError,
  UsageError,
} from "./schema.ts";

// --- Contract ----------------------------------------------------------------------------------

export interface Io {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
  /** All of stdin. Called at most once. */
  readonly readStdin: () => Promise<string>;
  readonly now?: (() => Date) | undefined;
  /** Tests pass a fake. The real command uses `fetch`. */
  readonly httpClient?: HttpClient.HttpClient | undefined;
}

type Env = Readonly<Record<string, string | undefined>>;

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;
export const EXIT_SCAN_BLOCKED = 3;

export const OPTION_TABLE = {
  config: { type: "string" },
  "state-dir": { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  ttl: { type: "string" },
  public: { type: "boolean" },
  slug: { type: "string" },
  replace: { type: "boolean" },
  entry: { type: "string" },
  theme: { type: "string" },
  draft: { type: "boolean" },
  "base-url": { type: "string" },
  "allow-finding": { type: "string", multiple: true },
  "passphrase-stdin": { type: "boolean" },
  "key-stdin": { type: "boolean" },
  "url-stdin": { type: "boolean" },
  "i-approve-public-sharing": { type: "boolean" },
  "prom-file": { type: "string" },
  "prom-prefix": { type: "string" },
  out: { type: "string" },
  kid: { type: "string" },
} as const;

type Option = keyof typeof OPTION_TABLE;

const COMMON: ReadonlyArray<Option> = ["config", "state-dir", "json", "help"];
/** The options of a sealed document, from a file or a draft. */
const SEALED: ReadonlyArray<Option> = [
  ...COMMON,
  "ttl",
  "entry",
  "theme",
  "draft",
  "base-url",
  "allow-finding",
  "passphrase-stdin",
];
/** The options each command takes. Its keys are the commands. */
export const ALLOWED = {
  "publish-public": [...SEALED, "public", "slug", "replace", "i-approve-public-sharing"],
  "revoke-public": COMMON,
  "sweep-expired": [...COMMON, "prom-file", "prom-prefix"],
  open: [...COMMON, "key-stdin", "url-stdin", "passphrase-stdin", "out"],
  "export-capsule": [...SEALED, "out"],
  "list-public": COMMON,
  keygen: [...COMMON, "kid", "out"],
  "deploy-sandbox": COMMON,
} satisfies Record<string, ReadonlyArray<Option>>;
type Command = keyof typeof ALLOWED;

export const isCommand = (value: string): value is Command => Object.hasOwn(ALLOWED, value);
export const NO_ARGUMENT: ReadonlyArray<string> = ["sweep-expired", "list-public", "keygen"];

export const USAGE = `pressbed-public <command> [options]

Commands:
  publish-public <source> --i-approve-public-sharing [--public] [--ttl 14d] [--slug S] [--replace]
                 [--passphrase-stdin] [--allow-finding RULE:HASH] [--draft --base-url URL]
  revoke-public <share-id|slug>
  sweep-expired [--prom-file PATH] [--prom-prefix PREFIX] [--json]
  open <url|capsule.html> [--url-stdin] [--key-stdin] [--passphrase-stdin] [--out DIR]
  export-capsule <source> [--out FILE] [--ttl 14d] [--passphrase-stdin]
  list-public [--json]
  keygen [--kid ID] [--out DIR]
  deploy-sandbox <project> [--json]

<source> is a .html, .md or .txt file, a folder, or a private draft id, slug or link.
Common options: --config PATH, --state-dir DIR, --json, --help.
Without --public, publish-public seals the document (Mode 1) and prints a link with #k=KEY.
With --public, it publishes the document in clear text (Mode 2).
`;

// --- Errors ------------------------------------------------------------------------------------

const usage = (message: string) => new UsageError({ message });

const isScanBlocked = Schema.is(ScanBlockedError);
/** The other typed errors. Each one has a short code for `--json` output and an exit code. */
const KNOWN_ERRORS: ReadonlyArray<
  readonly [string, (value: unknown) => value is { message: string }, number]
> = [
  ["usage", Schema.is(UsageError), EXIT_USAGE],
  ["crypto", Schema.is(CryptoError), EXIT_FAILED],
  ["config", Schema.is(ConfigError), EXIT_FAILED],
  ["ledger", Schema.is(LedgerError), EXIT_FAILED],
  ["prep", Schema.is(PrepError), EXIT_FAILED],
  ["pages", Schema.is(PagesError), EXIT_FAILED],
];

const describeFailure = (thrown: unknown) => {
  if (isScanBlocked(thrown)) {
    // The findings hold a rule, a hash, a line and a page. Never the matched value.
    const details = thrown.findings.map(
      (item) => `  ${item.rule}:${item.hash8}  ${item.page}:${item.line}`,
    );
    return { code: "scanblocked", message: thrown.message, exit: EXIT_SCAN_BLOCKED, details };
  }
  for (const [code, matches, exit] of KNOWN_ERRORS) {
    if (matches(thrown)) return { code, message: thrown.message, exit, details: [] };
  }
  return { code: "unexpected", message: "The command failed.", exit: EXIT_FAILED, details: [] };
};

// --- Helpers -----------------------------------------------------------------------------------

const parse = (args: ReadonlyArray<string>) =>
  parseArgs({ args: [...args], options: OPTION_TABLE, allowPositionals: true, strict: true });

type Context = ReturnType<typeof parse> & {
  readonly env: Env;
  readonly io: Io;
  readonly now: () => Date;
  /** The next line of stdin. */
  readonly take: (what: string) => Effect.Effect<string, UsageError>;
};

const nonEmpty = (value: string | undefined): string | undefined => value || undefined;

/** Stdin is read once, when a line is first taken. The lines come in a fixed order. */
const stdinLines = (io: Io): Context["take"] => {
  let lines: Promise<ReadonlyArray<string>> | undefined;
  let next = 0;
  return (what) =>
    Effect.tryPromise({
      try: () => (lines ??= io.readStdin().then((text) => text.split(/\r?\n/u))),
      catch: () => usage("Stdin cannot be read."),
    }).pipe(
      Effect.flatMap((all) =>
        Effect.fromNullishOr(nonEmpty(all[next++])).pipe(
          Effect.mapError(() => usage(`${what} is missing from stdin.`)),
        ),
      ),
    );
};

const fromStdin = (
  context: Context,
  flag: "url-stdin" | "key-stdin" | "passphrase-stdin",
  what: string,
): Effect.Effect<string | undefined, UsageError> =>
  context.values[flag] === true ? context.take(what) : Effect.undefined;

const onePositional = (context: Context, what: string): Effect.Effect<string, UsageError> =>
  context.positionals.length > 1
    ? Effect.fail(usage("Too many arguments."))
    : Effect.fromNullishOr(context.positionals[0]).pipe(
        Effect.mapError(() => usage(`Give ${what}.`)),
      );

const loadConfigFor = (context: Context) => loadConfig(context.values.config, context.env);

const stateDirOf = (context: Context): string =>
  resolve(context.values["state-dir"] ?? defaultStateDir(context.env));

/** The Pages API base can move only to HTTPS or a loopback host, so the token cannot go to plain HTTP. */
const apiBaseOf = (env: Env): Effect.Effect<string | undefined, ConfigError> => {
  const value = nonEmpty(env["PRESSBED_PUBLIC_CF_API_BASE"]);
  if (value === undefined) return Effect.undefined;
  return normalizeServer(value).pipe(
    Effect.map((url) => url.href.replace(/\/+$/u, "")),
    Effect.mapError(
      () =>
        new ConfigError({
          message: "PRESSBED_PUBLIC_CF_API_BASE must be HTTPS or a loopback address.",
        }),
    ),
  );
};

const opsFor = (context: Context, loaded: LoadedConfig) =>
  Effect.gen(function* () {
    const target = yield* resolvePagesTarget(loaded, context.env, yield* apiBaseOf(context.env));
    return {
      config: loaded.config,
      stateDir: stateDirOf(context),
      target,
      now: context.now,
    } satisfies Ops;
  });

const opsOf = (context: Context) =>
  loadConfigFor(context).pipe(Effect.flatMap((loaded) => opsFor(context, loaded)));

/** Scheme and host of a URL, lower case. Text that is not a URL stands for itself. */
const originOf = (value: string): string =>
  URL.canParse(value) ? new URL(value).origin.toLowerCase() : value.trim().toLowerCase();

/** The pages of a private draft, read with the API key in the environment. */
const draftPages = (context: Context, source: string) =>
  Effect.gen(function* () {
    const envServer = nonEmpty(
      context.env["PRESSBED_BASE_URL"] ?? context.env["TAILPLAN_BASE_URL"],
    );
    const server = nonEmpty(context.values["base-url"] ?? envServer);
    const apiKey = nonEmpty(context.env["PRESSBED_API_KEY"] ?? context.env["TAILPLAN_API_KEY"]);
    if (server === undefined) {
      return yield* usage(
        "No such path. For a private draft, give --base-url or set PRESSBED_BASE_URL.",
      );
    }
    // The key in the environment belongs to the server the environment names. Never send it to
    // another origin, whatever the flag says.
    if (originOf(server) !== originOf(envServer ?? server)) {
      return yield* usage(
        "--base-url is not the server that PRESSBED_BASE_URL names, so the API key in the environment is not sent there. Make them match.",
      );
    }
    if (apiKey === undefined) {
      return yield* usage("For a private draft, set PRESSBED_API_KEY in the environment.");
    }
    return yield* fetchDraftSources(source, { server, apiKey });
  });

/** Read the source, from a local path or a private draft, and make it a document. */
const documentFrom = (
  context: Context,
  source: string,
): Effect.Effect<PreparedDoc, unknown, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const local = context.values.draft === true ? "none" : yield* pathKind(source);
    const pages =
      local === "none" ? yield* draftPages(context, source) : yield* readLocalSources(source);
    return yield* prepareSources(pages, {
      entry: context.values.entry,
      theme: context.values.theme,
    });
  });

/** The config, the scan rules, the signer and the document of the one source argument. */
const prepare = (context: Context, what: string) =>
  Effect.gen(function* () {
    const source = yield* onePositional(context, what);
    const loaded = yield* loadConfigFor(context);
    const rules = yield* loadRules(loaded);
    const signer = yield* resolveSigner(loaded, context.env);
    const doc = yield* documentFrom(context, source);
    return { loaded, input: { doc, ttl: context.values.ttl ?? DEFAULT_TTL, signer, rules } };
  });

/** Add what only a sealed share takes: the passphrase and the allowed findings. */
const sealedInput = <A extends object>(context: Context, input: A) =>
  fromStdin(context, "passphrase-stdin", "The passphrase").pipe(
    Effect.map((passphrase) => ({
      ...input,
      passphrase,
      allowedFindings: context.values["allow-finding"],
    })),
  );

const print = (context: Context, human: string, json: unknown): void => {
  context.io.out(context.values.json === true ? `${JSON.stringify(json)}\n` : `${human}\n`);
};

// --- Commands ----------------------------------------------------------------------------------

const RUNNERS: Readonly<
  Record<Command, (context: Context) => Effect.Effect<void, unknown, HttpClient.HttpClient>>
> = {
  "publish-public": (context) =>
    Effect.gen(function* () {
      if (context.values["i-approve-public-sharing"] !== true) {
        return yield* usage(
          "Sharing is outward-facing. Add --i-approve-public-sharing to publish.",
        );
      }
      const { loaded, input } = yield* prepare(context, "a source to publish");
      const ops = yield* opsFor(context, loaded);
      if (context.values.public === true) {
        if (
          context.values["passphrase-stdin"] === true ||
          context.values["allow-finding"] !== undefined
        ) {
          return yield* usage(
            "--passphrase-stdin and --allow-finding apply to a sealed share, not to --public.",
          );
        }
        const result = yield* publishPublic(ops, {
          ...input,
          slug: context.values.slug,
          replace: context.values.replace === true,
        });
        return print(context, result.url, { ok: true, mode: "public", ...result });
      }
      if (context.values.slug !== undefined || context.values.replace === true) {
        return yield* usage("--slug and --replace apply to --public.");
      }
      const sealed = yield* sealedInput(context, input);
      const result = yield* publishE2ee(ops, sealed);
      const url = `${result.url}#k=${result.key}`;
      print(context, url, {
        ok: true,
        mode: "e2ee",
        shareId: result.shareId,
        url,
        expiresAt: result.expiresAt,
        passphrase: sealed.passphrase !== undefined,
      });
    }),

  "revoke-public": (context) =>
    Effect.gen(function* () {
      const ref = yield* onePositional(context, "a share id or slug");
      const result = yield* revoke(yield* opsOf(context), ref);
      print(context, `${result.shareId} ${result.status}`, { ok: true, ...result });
    }),

  /** Zero free text on a failure: `--json` prints only a code, and the exit code is not 0. */
  "sweep-expired": (context) =>
    Effect.gen(function* () {
      const ops = yield* opsOf(context);
      const promPrefix = context.values["prom-prefix"] ?? DEFAULT_PROM_PREFIX;
      if (!PROM_PREFIX_PATTERN.test(promPrefix))
        return yield* usage("--prom-prefix must be lower case words that end in an underscore.");
      const result = yield* sweep(ops, context.values["prom-file"], promPrefix);
      print(
        context,
        `expired ${result.expired}, dropped ${result.dropped}, pending ${result.pending}, active ${result.active}`,
        { ok: true, ...result },
      );
    }),

  open: (context) =>
    Effect.gen(function* () {
      // Stdin lines come in a fixed order: the URL, then the key, then the passphrase.
      const url = yield* fromStdin(context, "url-stdin", "The URL");
      const target = url ?? (yield* onePositional(context, "a share URL or a capsule file"));
      if (url !== undefined && context.positionals.length > 0) {
        return yield* usage("Give the URL on stdin or as an argument, not both.");
      }
      const key = yield* fromStdin(context, "key-stdin", "The key");
      const passphrase = yield* fromStdin(context, "passphrase-stdin", "The passphrase");
      const loaded = yield* loadConfigFor(context);
      const { shareId, expiresAt, archive } = yield* openShare({
        target,
        key,
        passphrase,
        config: loaded.config,
        now: context.now(),
      });
      const summary = (pages: unknown) => ({
        ok: true,
        shareId,
        expiresAt,
        entry: archive.entry,
        pages,
        externalLinks: archive.externalLinks,
      });
      const out = context.values.out;
      if (out === undefined) {
        return context.io.out(
          context.values.json === true
            ? `${JSON.stringify(summary(archive.pages))}\n`
            : (archive.pages[archive.entry] ?? ""),
        );
      }
      const written = yield* writeArchive(out, archive);
      print(context, `${written.length} page(s) written to ${resolve(out)}`, summary(written));
    }),

  "export-capsule": (context) =>
    Effect.gen(function* () {
      const { loaded, input } = yield* prepare(context, "a source to export");
      const sealed = yield* sealedInput(context, input);
      const capsule = yield* exportCapsule(sealed, loaded.config, context.now());
      const path = resolve(context.values.out ?? `${slugify(input.doc.title)}.capsule.html`);
      yield* atomicWrite(path, capsule.html, 0o644);
      print(context, `File: ${path}\nKey: ${capsule.key}`, {
        ok: true,
        path,
        shareId: capsule.shareId,
        key: capsule.key,
        expiresAt: capsule.expiresAt,
        passphrase: sealed.passphrase !== undefined,
      });
    }),

  "list-public": (context) =>
    Effect.gen(function* () {
      const shares = listShares(yield* readLedger(stateDirOf(context)));
      const rows = shares.map((share) =>
        [
          share.shareId,
          share.mode,
          share.status,
          share.slug ?? "-",
          share.expiresAt ?? "never",
        ].join("  "),
      );
      print(context, rows.join("\n") || "No shares.", { ok: true, shares });
    }),

  keygen: (context) =>
    Effect.gen(function* () {
      const kid = context.values.kid ?? "k1";
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(kid))
        return yield* usage("The key id is not valid.");
      const pair = yield* generateEd25519KeyPair(kid);
      const dir = resolve(context.values.out ?? dirname(defaultConfigPath(context.env)));
      const keyFile = join(dir, `signing-${kid}.pem`);
      // Mode 0600 and exclusive: an old key is never overwritten.
      yield* Effect.tryPromise({
        try: async () => {
          await mkdir(dir, { recursive: true, mode: 0o700 });
          await writeFile(keyFile, pair.privateKeyPem, { flag: "wx", mode: 0o600 });
        },
        catch: () => usage(`The key file ${keyFile} exists or cannot be written.`),
      });
      const fragment = {
        signing: { kid, keyFile },
        publicKeys: [{ kid, publicKey: pair.publicKey }],
      };
      print(context, JSON.stringify(fragment, null, 2), { ok: true, ...fragment });
    }),

  "deploy-sandbox": (context) =>
    Effect.gen(function* () {
      const project = yield* onePositional(context, "a Cloudflare Pages sandbox project name");
      const result = yield* deploySandbox(yield* opsOf(context), project);
      print(context, result.runnerUrl, { ok: true, ...result });
    }),
};

// --- Entry -------------------------------------------------------------------------------------

/** Check the command line, then run the command. */
const run = (
  name: string,
  args: ReadonlyArray<string>,
  env: Env,
  io: Io,
): Effect.Effect<void, unknown, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    if (["--help", "-h", "help"].includes(name)) return io.out(USAGE);
    if (!isCommand(name)) return yield* usage(`Unknown command ${name}. Run --help.`);
    const { values, positionals } = yield* Effect.try({
      try: () => parse(args),
      catch: () => usage("An option is not valid. Run --help."),
    });
    if (values.help === true) return io.out(USAGE);
    const allowed = new Set<string>(ALLOWED[name]);
    const stray = Object.keys(values).find((option) => !allowed.has(option));
    if (stray !== undefined) return yield* usage(`--${stray} does not apply to ${name}.`);
    if (NO_ARGUMENT.includes(name) && positionals.length > 0)
      return yield* usage(`${name} takes no argument.`);
    yield* RUNNERS[name]({
      values,
      positionals,
      env,
      io,
      now: io.now ?? (() => new Date()),
      take: stdinLines(io),
    });
  });

/** Run one command line. It never throws and it returns the exit code. */
export const main = async (argv: ReadonlyArray<string>, env: Env, io: Io): Promise<number> => {
  const [name, ...rest] = argv;
  if (name === undefined) {
    io.err(USAGE);
    return EXIT_USAGE;
  }
  const wantsJson = rest.includes("--json");
  const outcome = await Effect.runPromise(
    run(name, rest, env, io).pipe(
      io.httpClient === undefined
        ? Effect.provide(FetchHttpClient.layer)
        : Effect.provideService(HttpClient.HttpClient, io.httpClient),
      Effect.match({ onSuccess: () => undefined, onFailure: (error) => describeFailure(error) }),
      // A defect (a bug or a thrown value) ends as a plain failure. It never shows its content.
      Effect.catchCause(() => Effect.succeed(describeFailure(undefined))),
    ),
  );
  if (outcome === undefined) return EXIT_OK;
  if (wantsJson) {
    // Machine output holds a short code and never free text from the failure.
    io.out(`${JSON.stringify({ ok: false, code: outcome.code })}\n`);
    // `sweep-expired --json` (for a timer) prints zero free text on a failure.
    if (name !== "sweep-expired") io.err(`${outcome.message}\n`);
  } else {
    io.err(`${outcome.message}\n`);
    for (const detail of outcome.details) io.err(`${detail}\n`);
  }
  return outcome.exit;
};
