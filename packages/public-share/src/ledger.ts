/* oxlint-disable executor/no-try-catch-or-throw, executor/no-error-constructor, executor/no-promise-catch -- the Node file-system adapter: each step cleans up or rethrows inside one Effect.tryPromise, and the catch maps it to a LedgerError */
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
import { Effect, Schema } from "effect";
import { chmod, mkdir, open, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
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
const isLedgerError = Schema.is(LedgerError);

export const FILE_MODE = 0o600;
export const DIR_MODE = 0o700;

/** `$PRESSBED_PUBLIC_STATE_DIR`, else `$XDG_STATE_HOME/pressbed-public`, else `~/.local/state/pressbed-public`. */
export const defaultStateDir = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): string => {
  const explicit = env["PRESSBED_PUBLIC_STATE_DIR"];
  if (explicit !== undefined && explicit !== "") return explicit;
  const xdg = env["XDG_STATE_HOME"];
  return join(
    xdg !== undefined && xdg !== "" ? xdg : join(env["HOME"] ?? homedir(), ".local", "state"),
    "pressbed-public",
  );
};

export const ledgerPath = (dir: string): string => join(dir, "ledger.json");
export const countersPath = (dir: string): string => join(dir, "counters.json");
export const envelopePath = (dir: string, shareId: string): string =>
  join(dir, "envelopes", `${shareId}.json`);
export const publicDir = (dir: string, slug: string): string => join(dir, "public", slug);
export const siteDir = (dir: string): string => join(dir, "site");

export const ensureDir = (path: string): Effect.Effect<void, LedgerError> =>
  Effect.tryPromise({
    try: async () => {
      await mkdir(path, { recursive: true, mode: DIR_MODE });
      await chmod(path, DIR_MODE);
    },
    catch: () => fail("A state folder could not be made."),
  });

/** Write a file in one step with the given mode. The temporary file is created with that mode. */
export const atomicWrite = (
  path: string,
  data: string | Uint8Array,
  mode: number = FILE_MODE,
): Effect.Effect<void, LedgerError> =>
  Effect.tryPromise({
    try: async () => {
      await mkdir(dirname(path), { recursive: true, mode: DIR_MODE });
      const temporary = `${path}.${process.pid}.${Date.now().toString(36)}.tmp`;
      const handle = await open(temporary, "w", mode);
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        await chmod(temporary, mode);
        await rename(temporary, path);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
    },
    catch: () => fail("A state file could not be written."),
  });

const readIfPresent = (path: string): Effect.Effect<string | undefined, LedgerError> =>
  Effect.tryPromise({
    try: async () => {
      try {
        return await readFile(path, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    catch: () => fail("A state file could not be read."),
  });

// --- Ledger ------------------------------------------------------------------------------------

const decodeLedger = Schema.decodeUnknownEffect(LedgerJson);
const encodeLedger = Schema.encodeEffect(LedgerJson);

export const readLedger = (dir: string): Effect.Effect<Ledger, LedgerError> =>
  readIfPresent(ledgerPath(dir)).pipe(
    Effect.flatMap((text) =>
      text === undefined
        ? Effect.succeed(EMPTY_LEDGER)
        : decodeLedger(text).pipe(Effect.mapError(() => fail("The ledger is not valid."))),
    ),
  );

export const writeLedger = (dir: string, ledger: Ledger): Effect.Effect<void, LedgerError> =>
  ensureDir(dir).pipe(
    Effect.flatMap(() => encodeLedger(ledger)),
    Effect.mapError((error) =>
      isLedgerError(error) ? error : fail("The ledger could not be encoded."),
    ),
    Effect.flatMap((text) => atomicWrite(ledgerPath(dir), `${text}\n`)),
  );

export const upsertEntry = (ledger: Ledger, entry: LedgerEntry): Ledger => ({
  ...ledger,
  entries: [...ledger.entries.filter((item) => item.shareId !== entry.shareId), entry],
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
const CountersJson = Schema.fromJsonString(Counters);

export const readCounters = (dir: string): Effect.Effect<Counters, LedgerError> =>
  readIfPresent(countersPath(dir)).pipe(
    Effect.flatMap((text) =>
      text === undefined
        ? Effect.succeed({ expiredSweptTotal: 0 })
        : Schema.decodeUnknownEffect(CountersJson)(text).pipe(
            Effect.mapError(() => fail("The counters are not valid.")),
          ),
    ),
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

const checkShareId = (shareId: string): Effect.Effect<void, LedgerError> =>
  SHARE_ID_RE.test(shareId) ? Effect.void : Effect.fail(fail("The share id is not valid."));

export const writeEnvelope = (
  dir: string,
  envelope: PbEnvelopeV1,
): Effect.Effect<void, LedgerError> =>
  checkShareId(envelope.shareId).pipe(
    Effect.flatMap(() => Schema.encodeEffect(PbEnvelopeJson)(envelope)),
    Effect.mapError((error) =>
      isLedgerError(error) ? error : fail("The envelope could not be encoded."),
    ),
    Effect.flatMap((text) => atomicWrite(envelopePath(dir, envelope.shareId), `${text}\n`)),
  );

export const readEnvelope = (
  dir: string,
  shareId: string,
): Effect.Effect<PbEnvelopeV1 | undefined, LedgerError> =>
  checkShareId(shareId).pipe(
    Effect.flatMap(() => readIfPresent(envelopePath(dir, shareId))),
    Effect.flatMap((text) =>
      text === undefined
        ? Effect.succeed(undefined)
        : Schema.decodeUnknownEffect(PbEnvelopeJson)(text).pipe(
            Effect.mapError(() => fail("An envelope is not valid.")),
          ),
    ),
  );

export const removeEnvelope = (dir: string, shareId: string): Effect.Effect<void, LedgerError> =>
  checkShareId(shareId).pipe(
    Effect.flatMap(() =>
      Effect.tryPromise({
        try: () => rm(envelopePath(dir, shareId), { force: true }),
        catch: () => fail("An envelope could not be removed."),
      }),
    ),
  );

/** Every envelope that an active Mode 1 entry needs, by share id. A missing file is left out. */
export const readEnvelopesFor = (
  dir: string,
  ledger: Ledger,
): Effect.Effect<Record<string, PbEnvelopeV1>, LedgerError> =>
  Effect.gen(function* () {
    const out: Record<string, PbEnvelopeV1> = {};
    for (const entry of ledger.entries) {
      if (entry.mode !== "e2ee" || entry.status !== "active") continue;
      const envelope = yield* readEnvelope(dir, entry.shareId);
      if (envelope !== undefined) out[entry.shareId] = envelope;
    }
    return out;
  });

// --- Public bundles ----------------------------------------------------------------------------

const checkSlug = (slug: string): Effect.Effect<void, LedgerError> =>
  PUBLIC_SLUG_RE.test(slug) ? Effect.void : Effect.fail(fail("The slug is not valid."));

const safeRelative = (relative: string): boolean =>
  relative !== "" &&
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
    yield* Effect.tryPromise({
      try: () => rm(staging, { recursive: true, force: true }),
      catch: () => fail("A bundle folder could not be cleared."),
    });
    for (const [relative, bytes] of Object.entries(files)) {
      if (!safeRelative(relative)) return yield* fail("A bundle path is not valid.");
      yield* atomicWrite(join(staging, relative), bytes);
    }
    yield* Effect.tryPromise({
      try: async () => {
        await chmod(staging, DIR_MODE);
        await rm(`${target}.old`, { recursive: true, force: true });
        await rename(target, `${target}.old`).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        await rename(staging, target);
        await rm(`${target}.old`, { recursive: true, force: true });
      },
      catch: () => fail("A bundle folder could not be written."),
    });
  });

const walk = async (root: string, prefix = ""): Promise<Record<string, Uint8Array>> => {
  const out: Record<string, Uint8Array> = {};
  for (const item of await readdir(join(root, prefix), { withFileTypes: true })) {
    const relative = prefix === "" ? item.name : `${prefix}/${item.name}`;
    if (item.isDirectory()) Object.assign(out, await walk(root, relative));
    else if (item.isFile()) out[relative] = new Uint8Array(await readFile(join(root, relative)));
  }
  return out;
};

export const readPublicBundle = (
  dir: string,
  slug: string,
): Effect.Effect<BundleFiles | undefined, LedgerError> =>
  checkSlug(slug).pipe(
    Effect.flatMap(() =>
      Effect.tryPromise({
        try: async () => {
          const root = publicDir(dir, slug);
          const found = await stat(root).then(
            () => true,
            () => false,
          );
          if (!found) return undefined;
          const raw = await walk(root);
          const files: Record<string, string | Uint8Array> = {};
          for (const [path, bytes] of Object.entries(raw)) {
            files[path] = /\.(?:html|json|txt)$/u.test(path)
              ? new TextDecoder().decode(bytes)
              : bytes;
          }
          return files;
        },
        catch: () => fail("A bundle folder could not be read."),
      }),
    ),
  );

export const removePublicBundle = (dir: string, slug: string): Effect.Effect<void, LedgerError> =>
  checkSlug(slug).pipe(
    Effect.flatMap(() =>
      Effect.tryPromise({
        try: async () => {
          const target = resolve(publicDir(dir, slug));
          if (!target.startsWith(resolve(dir) + sep)) throw new Error("outside");
          await rm(target, { recursive: true, force: true });
        },
        catch: () => fail("A bundle folder could not be removed."),
      }),
    ),
  );

/** Every Mode 2 bundle an active entry needs, by slug. */
export const readBundlesFor = (
  dir: string,
  ledger: Ledger,
): Effect.Effect<Record<string, BundleFiles>, LedgerError> =>
  Effect.gen(function* () {
    const out: Record<string, BundleFiles> = {};
    for (const entry of ledger.entries) {
      if (entry.mode !== "public" || entry.status !== "active" || entry.slug === undefined)
        continue;
      const files = yield* readPublicBundle(dir, entry.slug);
      if (files !== undefined) out[entry.slug] = files;
    }
    return out;
  });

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
  const active = input.ledger.entries.filter((entry) => entry.status === "active").length;
  const tombstones = input.ledger.entries.filter(
    (entry) => entry.status === "revoking" || entry.status === "tombstoned",
  ).length;
  const prefix = input.prefix ?? DEFAULT_PROM_PREFIX;
  const metric = (
    suffix: string,
    type: "gauge" | "counter",
    help: string,
    value: number,
  ): string => {
    const name = `${prefix}${suffix}`;
    return `# HELP ${name} ${help}\n# TYPE ${name} ${type}\n${name} ${value}\n`;
  };
  return [
    metric(
      "sweep_success",
      "gauge",
      "1 when the last sweep finished without error.",
      input.success ? 1 : 0,
    ),
    metric(
      "sweep_timestamp_seconds",
      "gauge",
      "Unix time of the last sweep.",
      Math.trunc(input.timestampSeconds),
    ),
    metric("active_shares", "gauge", "Shares that are live.", active),
    metric("tombstones", "gauge", "Shares that are revoked but not yet dropped.", tombstones),
    metric(
      "expired_swept_total",
      "counter",
      "Shares that the sweep revoked because they expired.",
      input.expiredSweptTotal,
    ),
  ].join("");
};

/** Write the metrics file in one step. A scraper may read it, so the mode is 0644. */
export const writeMetricsFile = (
  path: string,
  input: MetricsInput,
): Effect.Effect<void, LedgerError> => atomicWrite(path, renderMetrics(input), 0o644);
