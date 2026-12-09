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
import type { SourcePage } from "./html-prep.ts";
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

const COMMANDS = [
  "publish-public",
  "revoke-public",
  "sweep-expired",
  "open",
  "export-capsule",
  "list-public",
  "keygen",
  "deploy-sandbox",
] as const;
type Command = (typeof COMMANDS)[number];

const isCommand = (value: string): value is Command =>
  (COMMANDS as ReadonlyArray<string>).includes(value);

const OPTION_TABLE = {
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

const COMMON = ["config", "state-dir", "json", "help"] as const;
const ALLOWED: Readonly<Record<Command, ReadonlyArray<string>>> = {
  "publish-public": [
    ...COMMON,
    "ttl",
    "public",
    "slug",
    "replace",
    "entry",
    "theme",
    "draft",
    "base-url",
    "allow-finding",
    "passphrase-stdin",
    "i-approve-public-sharing",
  ],
  "revoke-public": [...COMMON],
  "sweep-expired": [...COMMON, "prom-file", "prom-prefix"],
  open: [...COMMON, "key-stdin", "url-stdin", "passphrase-stdin", "out"],
  "export-capsule": [
    ...COMMON,
    "ttl",
    "entry",
    "theme",
    "draft",
    "base-url",
    "allow-finding",
    "passphrase-stdin",
    "out",
  ],
  "list-public": [...COMMON],
  keygen: [...COMMON, "kid", "out"],
  "deploy-sandbox": [...COMMON],
};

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

interface Failure {
  readonly code: string;
  readonly message: string;
  readonly exit: number;
  readonly details: ReadonlyArray<string>;
}

const isUsage = Schema.is(UsageError);
const isScanBlocked = Schema.is(ScanBlockedError);
/** The other typed errors. Each one has a short code for `--json` output. */
const OTHER_ERRORS: ReadonlyArray<
  readonly [string, (value: unknown) => value is { message: string }]
> = [
  ["crypto", Schema.is(CryptoError)],
  ["config", Schema.is(ConfigError)],
  ["ledger", Schema.is(LedgerError)],
  ["prep", Schema.is(PrepError)],
  ["pages", Schema.is(PagesError)],
];

const describeFailure = (thrown: unknown): Failure => {
  if (isUsage(thrown))
    return { code: "usage", message: thrown.message, exit: EXIT_USAGE, details: [] };
  if (isScanBlocked(thrown)) {
    // The findings hold a rule, a hash, a line and a page. Never the matched value.
    const details = thrown.findings.map(
      (item) => `  ${item.rule}:${item.hash8}  ${item.page}:${item.line}`,
    );
    return { code: "scanblocked", message: thrown.message, exit: EXIT_SCAN_BLOCKED, details };
  }
  for (const [code, matches] of OTHER_ERRORS) {
    if (matches(thrown)) return { code, message: thrown.message, exit: EXIT_FAILED, details: [] };
  }
  return { code: "unexpected", message: "The command failed.", exit: EXIT_FAILED, details: [] };
};

// --- Helpers -----------------------------------------------------------------------------------

type Values = ReturnType<
  typeof parseArgs<{ options: typeof OPTION_TABLE; allowPositionals: true; strict: true }>
>["values"];

interface Context {
  readonly command: Command;
  readonly values: Values;
  readonly positionals: ReadonlyArray<string>;
  readonly env: Env;
  readonly io: Io;
  readonly now: () => Date;
  readonly stdin: () => Promise<ReadonlyArray<string>>;
}

const line = (value: string | undefined, what: string): Effect.Effect<string, UsageError> =>
  value === undefined || value === ""
    ? Effect.fail(usage(`${what} is missing from stdin.`))
    : Effect.succeed(value);

const lazyStdin = (io: Io): (() => Promise<ReadonlyArray<string>>) => {
  let cached: Promise<ReadonlyArray<string>> | undefined;
  return () => {
    cached ??= io.readStdin().then((text) => text.split(/\r?\n/u));
    return cached;
  };
};

const onePositional = (context: Context, what: string): Effect.Effect<string, UsageError> => {
  const [first, ...rest] = context.positionals;
  if (first === undefined) return Effect.fail(usage(`Give ${what}.`));
  if (rest.length > 0) return Effect.fail(usage("Too many arguments."));
  return Effect.succeed(first);
};

const stdinPassphrase = (context: Context): Effect.Effect<string | undefined, UsageError> =>
  context.values["passphrase-stdin"] !== true
    ? Effect.succeed(undefined)
    : Effect.tryPromise({ try: context.stdin, catch: () => usage("Stdin cannot be read.") }).pipe(
        Effect.flatMap((lines) => line(lines[0], "The passphrase")),
      );

const loadConfigFor = (context: Context) => loadConfig(context.values.config, context.env);

const stateDirOf = (context: Context): string =>
  context.values["state-dir"] === undefined
    ? defaultStateDir(context.env)
    : resolve(context.values["state-dir"]);

/** The Pages API base can move only to HTTPS or a loopback host, so the token cannot go to plain HTTP. */
const apiBaseOf = (env: Env): Effect.Effect<string | undefined, ConfigError> => {
  const value = env["PRESSBED_PUBLIC_CF_API_BASE"];
  if (value === undefined || value === "") return Effect.succeed(undefined);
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

const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value === "" ? undefined : value;

/** Scheme and host of a URL, lower case. Text that is not a URL stands for itself. */
const originOf = (value: string): string =>
  URL.canParse(value) ? new URL(value).origin.toLowerCase() : value.trim().toLowerCase();

/** Read the source, from a local path or a private draft, and make it a document. */
const documentFrom = (
  context: Context,
  source: string,
): Effect.Effect<PreparedDoc, unknown, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const local = context.values.draft === true ? "none" : yield* pathKind(source);
    let pages: ReadonlyArray<SourcePage>;
    if (local !== "none") {
      pages = yield* readLocalSources(source);
    } else {
      const flagServer = context.values["base-url"];
      const envServer = nonEmpty(
        context.env["PRESSBED_BASE_URL"] ?? context.env["TAILPLAN_BASE_URL"],
      );
      const server = flagServer ?? envServer;
      const apiKey = context.env["PRESSBED_API_KEY"] ?? context.env["TAILPLAN_API_KEY"];
      if (server === undefined || server === "") {
        return yield* usage(
          "No such path. For a private draft, give --base-url or set PRESSBED_BASE_URL.",
        );
      }
      // The key in the environment belongs to the server the environment names. Never send it to
      // another origin, whatever the flag says.
      if (
        flagServer !== undefined &&
        envServer !== undefined &&
        originOf(flagServer) !== originOf(envServer)
      ) {
        return yield* usage(
          "--base-url is not the server that PRESSBED_BASE_URL names, so the API key in the environment is not sent there. Make them match.",
        );
      }
      if (apiKey === undefined || apiKey === "") {
        return yield* usage("For a private draft, set PRESSBED_API_KEY in the environment.");
      }
      pages = yield* fetchDraftSources(source, { server, apiKey });
    }
    return yield* prepareSources(pages, {
      entry: context.values.entry,
      theme: context.values.theme,
    });
  });

const print = (context: Context, human: string, json: unknown): void => {
  context.io.out(context.values.json === true ? `${JSON.stringify(json)}\n` : `${human}\n`);
};

// --- Commands ----------------------------------------------------------------------------------

const publishPublicCommand = (
  context: Context,
): Effect.Effect<void, unknown, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    if (context.values["i-approve-public-sharing"] !== true) {
      return yield* usage("Sharing is outward-facing. Add --i-approve-public-sharing to publish.");
    }
    const source = yield* onePositional(context, "a source to publish");
    const loaded = yield* loadConfigFor(context);
    const ttl = context.values.ttl ?? DEFAULT_TTL;
    const rules = yield* loadRules(loaded);
    const signer = yield* resolveSigner(loaded, context.env);
    const doc = yield* documentFrom(context, source);
    const ops = yield* opsFor(context, loaded);
    if (context.values.public === true) {
      if (
        context.values["passphrase-stdin"] === true ||
        (context.values["allow-finding"] ?? []).length > 0
      ) {
        return yield* usage(
          "--passphrase-stdin and --allow-finding apply to a sealed share, not to --public.",
        );
      }
      const result = yield* publishPublic(ops, {
        doc,
        ttl,
        slug: context.values.slug,
        replace: context.values.replace === true,
        signer,
        rules,
      });
      print(context, result.url, { ok: true, mode: "public", ...result });
      return;
    }
    if (context.values.slug !== undefined || context.values.replace === true) {
      return yield* usage("--slug and --replace apply to --public.");
    }
    const passphrase = yield* stdinPassphrase(context);
    const result = yield* publishE2ee(ops, {
      doc,
      ttl,
      passphrase,
      allowedFindings: context.values["allow-finding"],
      signer,
      rules,
    });
    const url = `${result.url}#k=${result.key}`;
    print(context, url, {
      ok: true,
      mode: "e2ee",
      shareId: result.shareId,
      url,
      expiresAt: result.expiresAt,
      passphrase: passphrase !== undefined,
    });
  });

const revokeCommand = (context: Context): Effect.Effect<void, unknown, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const ref = yield* onePositional(context, "a share id or slug");
    const loaded = yield* loadConfigFor(context);
    const ops = yield* opsFor(context, loaded);
    const result = yield* revoke(ops, ref);
    print(context, `${result.shareId} ${result.status}`, { ok: true, ...result });
  });

/** Zero free text on a failure: `--json` prints only a code, and the exit code is not 0. */
const sweepCommand = (context: Context): Effect.Effect<void, unknown, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    if (context.positionals.length > 0) return yield* usage("sweep-expired takes no argument.");
    const loaded = yield* loadConfigFor(context);
    const ops = yield* opsFor(context, loaded);
    const promFile =
      context.values["prom-file"] === undefined ? undefined : resolve(context.values["prom-file"]);
    const promPrefix = context.values["prom-prefix"] ?? DEFAULT_PROM_PREFIX;
    if (!PROM_PREFIX_PATTERN.test(promPrefix))
      return yield* usage("--prom-prefix must be lower case words that end in an underscore.");
    const result = yield* sweep(ops, promFile, promPrefix);
    print(
      context,
      `expired ${result.expired}, dropped ${result.dropped}, pending ${result.pending}, active ${result.active}`,
      { ok: true, ...result },
    );
  });

const openCommand = (context: Context): Effect.Effect<void, unknown, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const wantsStdin =
      context.values["url-stdin"] === true ||
      context.values["key-stdin"] === true ||
      context.values["passphrase-stdin"] === true;
    const lines = wantsStdin
      ? yield* Effect.tryPromise({
          try: context.stdin,
          catch: () => usage("Stdin cannot be read."),
        })
      : [];
    // Stdin lines come in a fixed order: the URL, then the key, then the passphrase.
    let next = 0;
    const take = (what: string) => line(lines[next++], what);
    const target =
      context.values["url-stdin"] === true
        ? yield* take("The URL")
        : yield* onePositional(context, "a share URL or a capsule file");
    if (context.values["url-stdin"] === true && context.positionals.length > 0) {
      return yield* usage("Give the URL on stdin or as an argument, not both.");
    }
    const key = context.values["key-stdin"] === true ? yield* take("The key") : undefined;
    const passphrase =
      context.values["passphrase-stdin"] === true ? yield* take("The passphrase") : undefined;
    const loaded = yield* loadConfigFor(context);
    const opened = yield* openShare({
      target,
      key,
      passphrase,
      config: loaded.config,
      now: context.now(),
    });
    const { archive } = opened;
    if (context.values.out !== undefined) {
      const written = yield* writeArchive(context.values.out, archive);
      print(context, `${written.length} page(s) written to ${resolve(context.values.out)}`, {
        ok: true,
        shareId: opened.shareId,
        expiresAt: opened.expiresAt,
        entry: archive.entry,
        pages: written,
        externalLinks: archive.externalLinks,
      });
      return;
    }
    if (context.values.json === true) {
      context.io.out(
        `${JSON.stringify({ ok: true, shareId: opened.shareId, expiresAt: opened.expiresAt, entry: archive.entry, pages: archive.pages, externalLinks: archive.externalLinks })}\n`,
      );
      return;
    }
    context.io.out(archive.pages[archive.entry] ?? "");
  });

const capsuleCommand = (context: Context): Effect.Effect<void, unknown, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const source = yield* onePositional(context, "a source to export");
    const loaded = yield* loadConfigFor(context);
    const rules = yield* loadRules(loaded);
    const signer = yield* resolveSigner(loaded, context.env);
    const passphrase = yield* stdinPassphrase(context);
    const doc = yield* documentFrom(context, source);
    const capsule = yield* exportCapsule(
      {
        doc,
        ttl: context.values.ttl ?? DEFAULT_TTL,
        passphrase,
        allowedFindings: context.values["allow-finding"],
        signer,
        rules,
      },
      loaded.config,
      context.now(),
    );
    const path = resolve(context.values.out ?? `${slugify(doc.title)}.capsule.html`);
    yield* atomicWrite(path, capsule.html, 0o644);
    print(context, `File: ${path}\nKey: ${capsule.key}`, {
      ok: true,
      path,
      shareId: capsule.shareId,
      key: capsule.key,
      expiresAt: capsule.expiresAt,
      passphrase: passphrase !== undefined,
    });
  });

const listCommand = (context: Context): Effect.Effect<void, unknown> =>
  Effect.gen(function* () {
    if (context.positionals.length > 0) return yield* usage("list-public takes no argument.");
    const shares = listShares(yield* readLedger(stateDirOf(context)));
    const human =
      shares.length === 0
        ? "No shares."
        : shares
            .map((share) =>
              [
                share.shareId,
                share.mode,
                share.status,
                share.slug ?? "-",
                share.expiresAt ?? "never",
              ].join("  "),
            )
            .join("\n");
    print(context, human, { ok: true, shares });
  });

const keygenCommand = (context: Context): Effect.Effect<void, unknown> =>
  Effect.gen(function* () {
    if (context.positionals.length > 0) return yield* usage("keygen takes no argument.");
    const kid = context.values.kid ?? "k1";
    const pair = yield* generateEd25519KeyPair(kid);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(kid))
      return yield* usage("The key id is not valid.");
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
  });

const deploySandboxCommand = (
  context: Context,
): Effect.Effect<void, unknown, HttpClient.HttpClient> =>
  Effect.gen(function* () {
    const project = yield* onePositional(context, "a Cloudflare Pages sandbox project name");
    const loaded = yield* loadConfigFor(context);
    const ops = yield* opsFor(context, loaded);
    const result = yield* deploySandbox(ops, project);
    print(context, result.runnerUrl, { ok: true, ...result });
  });

const RUNNERS: Readonly<
  Record<Command, (context: Context) => Effect.Effect<void, unknown, HttpClient.HttpClient>>
> = {
  "publish-public": publishPublicCommand,
  "revoke-public": revokeCommand,
  "sweep-expired": sweepCommand,
  open: openCommand,
  "export-capsule": capsuleCommand,
  "list-public": listCommand,
  keygen: keygenCommand,
  "deploy-sandbox": deploySandboxCommand,
};

// --- Entry -------------------------------------------------------------------------------------

/** Run one command line. It never throws and it returns the exit code. */
export const main = async (argv: ReadonlyArray<string>, env: Env, io: Io): Promise<number> => {
  const [name, ...rest] = argv;
  if (name === undefined || name === "--help" || name === "-h" || name === "help") {
    (name === undefined ? io.err : io.out)(USAGE);
    return name === undefined ? EXIT_USAGE : EXIT_OK;
  }
  const wantsJson = rest.includes("--json");
  const quietJsonFailure = wantsJson && name === "sweep-expired";
  const fail = (failure: Failure): number => {
    if (wantsJson) {
      // Machine output holds a short code and never free text from the failure.
      io.out(`${JSON.stringify({ ok: false, code: failure.code })}\n`);
      if (!quietJsonFailure) io.err(`${failure.message}\n`);
    } else {
      io.err(`${failure.message}\n`);
      for (const detail of failure.details) io.err(`${detail}\n`);
    }
    return failure.exit;
  };
  if (!isCommand(name))
    return fail({
      code: "usage",
      message: `Unknown command ${name}. Run --help.`,
      exit: EXIT_USAGE,
      details: [],
    });
  const parsed = Effect.runSync(
    Effect.try({
      try: () =>
        parseArgs({
          args: [...rest],
          options: OPTION_TABLE,
          allowPositionals: true,
          strict: true,
        }),
      catch: () => usage("An option is not valid. Run --help."),
    }).pipe(Effect.match({ onSuccess: (value) => value, onFailure: () => undefined })),
  );
  if (parsed === undefined) {
    return fail({
      code: "usage",
      message: "An option is not valid. Run --help.",
      exit: EXIT_USAGE,
      details: [],
    });
  }
  if (parsed.values.help === true) {
    io.out(USAGE);
    return EXIT_OK;
  }
  const allowed = new Set<string>(ALLOWED[name]);
  const stray = Object.keys(parsed.values).find((option) => !allowed.has(option));
  if (stray !== undefined) {
    return fail({
      code: "usage",
      message: `--${stray} does not apply to ${name}.`,
      exit: EXIT_USAGE,
      details: [],
    });
  }
  const context: Context = {
    command: name,
    values: parsed.values,
    positionals: parsed.positionals,
    env,
    io,
    now: io.now ?? (() => new Date()),
    stdin: lazyStdin(io),
  };
  const outcome = await Effect.runPromise(
    RUNNERS[name](context).pipe(
      io.httpClient === undefined
        ? Effect.provide(FetchHttpClient.layer)
        : Effect.provideService(HttpClient.HttpClient, io.httpClient),
      Effect.match({ onSuccess: () => undefined, onFailure: (error) => describeFailure(error) }),
      // A defect (a bug or a thrown value) ends as a plain failure. It never shows its content.
      Effect.catchCause(() => Effect.succeed(describeFailure(undefined))),
    ),
  );
  return outcome === undefined ? EXIT_OK : fail(outcome);
};
