/**
 * The local state of the publisher, under `~/.local/state/pressbed-public/` by default:
 *
 *   ledger.json              every share and its state (mode 0600)
 *   counters.json            running totals for the metrics (mode 0600)
 *   envelopes/<shareId>.json the signed Mode 1 envelope, so a deploy can re-wrap it (0600)
 *   public/<slug>/...        the Mode 2 bundle files (0600)
 *   site/                    the last built site (written by `writeSite`)
 *
 * Folders are mode 0700. Every write goes to a temporary file in the same folder and is renamed
 * into place, so a crash never leaves a half-written file. Nothing here ever holds a document key
 * or a passphrase: the schema has no field for either.
 */
import { Effect, Predicate, Schema } from "effect";
import { chmod, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, posix, resolve, sep } from "node:path";
import {
  EMPTY_LEDGER,
  LedgerError,
  LedgerJson,
  PbEnvelopeJson,
  PUBLIC_SLUG_RE,
  SHARE_ID_RE,
} from "./schema.ts";
import type { Ledger, LedgerEntry, PbEnvelopeV1 } from "./schema.ts";
import type { BundleFiles } from "./public-bundle.ts";

const fail = (message: string) => new LedgerError({ message });

export const FILE_MODE = 0o600;
export const DIR_MODE = 0o700;

const isMissing = (error: unknown): boolean =>
  Predicate.hasProperty(error, "code") && error.code === "ENOENT";

/** Run a Node file-system call. A missing file gives `undefined`; any other failure gives `error`. */
export const tryIfPresent = <A, E>(
  run: () => Promise<A>,
  error: () => E,
): Effect.Effect<A | undefined, E> =>
  Effect.tryPromise({ try: run, catch: (cause) => (isMissing(cause) ? undefined : error()) }).pipe(
    Effect.catchIf(Predicate.isUndefined, () => Effect.undefined),
  );

const tryIo = <A>(message: string, run: () => Promise<A>): Effect.Effect<A, LedgerError> =>
  Effect.tryPromise({ try: run, catch: () => fail(message) });

/** `$PRESSBED_PUBLIC_STATE_DIR`, else `$XDG_STATE_HOME/pressbed-public`, else `~/.local/state/pressbed-public`. */
export const defaultStateDir = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): string =>
  env["PRESSBED_PUBLIC_STATE_DIR"] ||
  join(
    env["XDG_STATE_HOME"] || join(env["HOME"] ?? homedir(), ".local", "state"),
    "pressbed-public",
  );

export const ledgerPath = (dir: string): string => join(dir, "ledger.json");
export const countersPath = (dir: string): string => join(dir, "counters.json");
export const envelopePath = (dir: string, shareId: string): string =>
  join(dir, "envelopes", `${shareId}.json`);
export const publicDir = (dir: string, slug: string): string => join(dir, "public", slug);
export const siteDir = (dir: string): string => join(dir, "site");

export const ensureDir = (path: string): Effect.Effect<void, LedgerError> =>
  tryIo("A state folder could not be made.", async () => {
    await mkdir(path, { recursive: true, mode: DIR_MODE });
    await chmod(path, DIR_MODE);
  });

/** Write a file in one step with the given mode. The temporary file is created with that mode. */
export const atomicWrite = (
  path: string,
  data: string | Uint8Array,
  mode: number = FILE_MODE,
): Effect.Effect<void, LedgerError> =>
  Effect.gen(function* () {
    const message = "A state file could not be written.";
    const temporary = `${path}.${process.pid}.${Date.now().toString(36)}.tmp`;
    yield* tryIo(message, async () => {
      await mkdir(dirname(path), { recursive: true, mode: DIR_MODE });
      // `flush` syncs the data to disk before the file closes.
      await writeFile(temporary, data, { mode, flush: true });
    });
    yield* tryIo(message, async () => {
      await chmod(temporary, mode);
      await rename(temporary, path);
    }).pipe(Effect.tapError(() => tryIo(message, () => rm(temporary, { force: true }))));
  });

/** Read and decode a JSON state file. A missing file gives `fallback`. */
const readJson = <A, F>(
  path: string,
  schema: Schema.Codec<A, string>,
  fallback: F,
  invalid: string,
): Effect.Effect<A | F, LedgerError> =>
  tryIfPresent(
    () => readFile(path, "utf8"),
    () => fail("A state file could not be read."),
  ).pipe(
    Effect.flatMap((text): Effect.Effect<A | F, LedgerError> =>
      text === undefined
        ? Effect.succeed(fallback)
        : Schema.decodeUnknownEffect(schema)(text).pipe(Effect.mapError(() => fail(invalid))),
    ),
  );

const writeJson = <A>(
  path: string,
  schema: Schema.Codec<A, string>,
  value: A,
  what: string,
): Effect.Effect<void, LedgerError> =>
  Schema.encodeEffect(schema)(value).pipe(
    Effect.mapError(() => fail(`The ${what} could not be encoded.`)),
    Effect.flatMap((text) => atomicWrite(path, `${text}\n`)),
  );

// --- Ledger ------------------------------------------------------------------------------------

export const readLedger = (dir: string): Effect.Effect<Ledger, LedgerError> =>
  readJson(ledgerPath(dir), LedgerJson, EMPTY_LEDGER, "The ledger is not valid.");

export const writeLedger = (dir: string, ledger: Ledger): Effect.Effect<void, LedgerError> =>
  ensureDir(dir).pipe(Effect.andThen(writeJson(ledgerPath(dir), LedgerJson, ledger, "ledger")));

export const upsertEntry = (ledger: Ledger, entry: LedgerEntry): Ledger => ({
  ...ledger,
  entries: [...removeEntry(ledger, entry.shareId).entries, entry],
});

export const removeEntry = (ledger: Ledger, shareId: string): Ledger => ({
  ...ledger,
  entries: ledger.entries.filter((item) => item.shareId !== shareId),
});

// --- Counters ----------------------------------------------------------------------------------

const Counters = Schema.Struct({
  expiredSweptTotal: Schema.Int,
  /** The UTC month (`YYYY-MM`) that `monthlyDeploys` counts. */
  deployMonth: Schema.optionalKey(Schema.String),
  monthlyDeploys: Schema.optionalKey(Schema.Int),
});
export type Counters = typeof Counters.Type;

export const readCounters = (dir: string): Effect.Effect<Counters, LedgerError> =>
  readJson(
    countersPath(dir),
    Schema.fromJsonString(Counters),
    { expiredSweptTotal: 0 },
    "The counters are not valid.",
  );

export const writeCounters = (dir: string, counters: Counters): Effect.Effect<void, LedgerError> =>
  atomicWrite(countersPath(dir), `${JSON.stringify(counters)}\n`);

/** The UTC month of `now` as `YYYY-MM`. */
export const deployMonthOf = (now: Date): string => now.toISOString().slice(0, 7);

/** Deploys counted in the month of `now`. A count from an earlier month reads as 0. */
export const monthlyDeploysOf = (counters: Counters, now: Date): number =>
  counters.deployMonth === deployMonthOf(now) ? (counters.monthlyDeploys ?? 0) : 0;

/** True while the month of `now` has fewer than `budget` deploys. */
export const deployBudgetLeft = (counters: Counters, now: Date, budget: number): boolean =>
  monthlyDeploysOf(counters, now) < budget;

/** Count one deploy attempt in the month of `now`. Returns the new count. */
export const incrementMonthlyDeploys = (
  dir: string,
  now: Date,
): Effect.Effect<number, LedgerError> =>
  Effect.gen(function* () {
    const counters = yield* readCounters(dir);
    const monthlyDeploys = monthlyDeploysOf(counters, now) + 1;
    yield* writeCounters(dir, { ...counters, deployMonth: deployMonthOf(now), monthlyDeploys });
    return monthlyDeploys;
  });

// --- Envelopes ---------------------------------------------------------------------------------

const checkWith =
  (pattern: RegExp, what: string) =>
  (value: string): Effect.Effect<void, LedgerError> =>
    pattern.test(value) ? Effect.void : Effect.fail(fail(`The ${what} is not valid.`));

const checkShareId = checkWith(SHARE_ID_RE, "share id");
const checkSlug = checkWith(PUBLIC_SLUG_RE, "slug");

export const writeEnvelope = (
  dir: string,
  envelope: PbEnvelopeV1,
): Effect.Effect<void, LedgerError> =>
  checkShareId(envelope.shareId).pipe(
    Effect.andThen(
      writeJson(envelopePath(dir, envelope.shareId), PbEnvelopeJson, envelope, "envelope"),
    ),
  );

export const readEnvelope = (
  dir: string,
  shareId: string,
): Effect.Effect<PbEnvelopeV1 | undefined, LedgerError> =>
  checkShareId(shareId).pipe(
    Effect.andThen(
      readJson(envelopePath(dir, shareId), PbEnvelopeJson, undefined, "An envelope is not valid."),
    ),
  );

export const removeEnvelope = (dir: string, shareId: string): Effect.Effect<void, LedgerError> =>
  checkShareId(shareId).pipe(
    Effect.andThen(
      tryIo("An envelope could not be removed.", () =>
        rm(envelopePath(dir, shareId), { force: true }),
      ),
    ),
  );

/** Read one value per active entry of `mode`, by its `key` field. A missing value is left out. */
const readForActive = <A>(
  ledger: Ledger,
  mode: LedgerEntry["mode"],
  key: "shareId" | "slug",
  read: (key: string) => Effect.Effect<A | undefined, LedgerError>,
): Effect.Effect<Record<string, A>, LedgerError> =>
  Effect.gen(function* () {
    const out: Record<string, A> = {};
    const keys = ledger.entries
      .filter((entry) => entry.mode === mode && entry.status === "active")
      .map((entry) => entry[key])
      .filter(Predicate.isNotUndefined);
    for (const key of keys) {
      const value = yield* read(key);
      if (value !== undefined) out[key] = value;
    }
    return out;
  });

/** Every envelope that an active Mode 1 entry needs, by share id. A missing file is left out. */
export const readEnvelopesFor = (
  dir: string,
  ledger: Ledger,
): Effect.Effect<Record<string, PbEnvelopeV1>, LedgerError> =>
  readForActive(ledger, "e2ee", "shareId", (shareId) => readEnvelope(dir, shareId));

// --- Public bundles ----------------------------------------------------------------------------

/** Move the folder `staging` to `target`. An old `target` goes to `<target>.old` until the move is done. */
export const swapFolder = (
  staging: string,
  target: string,
  message: string,
): Effect.Effect<void, LedgerError> =>
  Effect.gen(function* () {
    const old = `${target}.old`;
    yield* tryIo(message, () => rm(old, { recursive: true, force: true }));
    yield* tryIfPresent(
      () => rename(target, old),
      () => fail(message),
    );
    yield* tryIo(message, async () => {
      await rename(staging, target);
      await rm(old, { recursive: true, force: true });
    });
  });

const safeRelative = (relative: string): boolean =>
  !relative.startsWith("/") &&
  !relative.includes("\\") &&
  relative.split("/").every((part) => part !== "" && part !== "." && part !== "..");

export const writePublicBundle = (
  dir: string,
  slug: string,
  files: BundleFiles,
): Effect.Effect<void, LedgerError> =>
  Effect.gen(function* () {
    yield* checkSlug(slug);
    const target = publicDir(dir, slug);
    const staging = `${target}.new-${process.pid}`;
    const message = "A bundle folder could not be written.";
    yield* tryIo("A bundle folder could not be cleared.", () =>
      rm(staging, { recursive: true, force: true }),
    );
    for (const [relative, bytes] of Object.entries(files)) {
      if (!safeRelative(relative)) return yield* fail("A bundle path is not valid.");
      yield* atomicWrite(join(staging, relative), bytes);
    }
    yield* tryIo(message, () => chmod(staging, DIR_MODE));
    yield* swapFolder(staging, target, message);
  });

/** Read every file under `root`. A `.html`, `.json` or `.txt` file is text, any other is bytes. */
const walk = async (root: string, prefix = ""): Promise<Record<string, string | Uint8Array>> => {
  const out: Record<string, string | Uint8Array> = {};
  for (const item of await readdir(join(root, prefix), { withFileTypes: true })) {
    const relative = posix.join(prefix, item.name);
    if (item.isDirectory()) Object.assign(out, await walk(root, relative));
    else if (item.isFile()) {
      const bytes = new Uint8Array(await readFile(join(root, relative)));
      out[relative] = /\.(?:html|json|txt)$/u.test(relative)
        ? new TextDecoder().decode(bytes)
        : bytes;
    }
  }
  return out;
};

export const readPublicBundle = (
  dir: string,
  slug: string,
): Effect.Effect<BundleFiles | undefined, LedgerError> =>
  checkSlug(slug).pipe(
    Effect.andThen(
      tryIfPresent(
        () => walk(publicDir(dir, slug)),
        () => fail("A bundle folder could not be read."),
      ),
    ),
  );

export const removePublicBundle = (dir: string, slug: string): Effect.Effect<void, LedgerError> =>
  checkSlug(slug).pipe(
    Effect.andThen(() => {
      const target = resolve(publicDir(dir, slug));
      const message = "A bundle folder could not be removed.";
      return target.startsWith(resolve(dir) + sep)
        ? tryIo(message, () => rm(target, { recursive: true, force: true }))
        : Effect.fail(fail(message));
    }),
  );

/** Every Mode 2 bundle an active entry needs, by slug. */
export const readBundlesFor = (
  dir: string,
  ledger: Ledger,
): Effect.Effect<Record<string, BundleFiles>, LedgerError> =>
  readForActive(ledger, "public", "slug", (slug) => readPublicBundle(dir, slug));

// --- Metrics -----------------------------------------------------------------------------------

export interface MetricsInput {
  readonly success: boolean;
  readonly timestampSeconds: number;
  readonly ledger: Ledger;
  readonly expiredSweptTotal: number;
  /** Metric name prefix. It matches `PROM_PREFIX_PATTERN`; the default is `pressbed_public_`. */
  readonly prefix?: string;
}

export const DEFAULT_PROM_PREFIX = "pressbed_public_";
export const PROM_PREFIX_PATTERN = /^[a-z][a-z0-9_]*_$/u;

/** The Prometheus textfile body. It holds counts only: no id, slug, host or path. */
export const renderMetrics = (input: MetricsInput): string => {
  const count = (...statuses: ReadonlyArray<LedgerEntry["status"]>): number =>
    input.ledger.entries.filter((entry) => statuses.includes(entry.status)).length;
  const prefix = input.prefix ?? DEFAULT_PROM_PREFIX;
  const rows: ReadonlyArray<readonly [string, string, string, number]> = [
    ["sweep_success", "gauge", "1 when the last sweep finished without error.", +input.success],
    [
      "sweep_timestamp_seconds",
      "gauge",
      "Unix time of the last sweep.",
      Math.trunc(input.timestampSeconds),
    ],
    ["active_shares", "gauge", "Shares that are live.", count("active")],
    [
      "tombstones",
      "gauge",
      "Shares that are revoked but not yet dropped.",
      count("revoking", "tombstoned"),
    ],
    [
      "expired_swept_total",
      "counter",
      "Shares that the sweep revoked because they expired.",
      input.expiredSweptTotal,
    ],
  ];
  return rows
    .map(
      ([suffix, type, help, value]) =>
        `# HELP ${prefix}${suffix} ${help}\n# TYPE ${prefix}${suffix} ${type}\n${prefix}${suffix} ${value}\n`,
    )
    .join("");
};

/** Write the metrics file in one step. A scraper may read it, so the mode is 0644. */
export const writeMetricsFile = (
  path: string,
  input: MetricsInput,
): Effect.Effect<void, LedgerError> => atomicWrite(path, renderMetrics(input), 0o644);
