/**
 * `pressbed-server reindex-heroes`: stamp the card image of every draft that the current
 * extractor has not seen yet.
 *
 * An upload stamps its own hero. This command covers drafts that were stored before the hero
 * index existed, and drafts that a newer extractor version should read again (`--force`). It opens
 * the store like the server does, runs `reindexHeroes` and prints one JSON line. A run is
 * idempotent: a second run with no `--force` scans nothing.
 */
import { NodeServices } from "@effect/platform-node";
import { Audit } from "@pressbed/core";
import { AuditSink } from "@pressbed/core/audit";
import { Effect, Layer } from "effect";
import { ConfigError, loadConfig } from "./http/config.ts";
import type { ReindexOptions } from "./store/hero-index.ts";
import { Store } from "./store/store.ts";

export interface ReindexHeroesArgs {
  /** The `--data-dir` and `--blob-dir` flags, in the form `loadConfig` reads. */
  readonly storage: ReadonlyArray<string>;
  readonly options: ReindexOptions;
}

const STORAGE_FLAGS = new Set(["data-dir", "blob-dir"]);
const COUNT_FLAGS = new Set(["limit", "batch-size"]);

const flagName = (arg: string): string => {
  const equals = arg.indexOf("=");
  return arg.startsWith("--") ? (equals < 0 ? arg : arg.slice(0, equals)).slice(2) : "";
};

/** Parse the flags after `reindex-heroes`. Accepts `--flag value` and `--flag=value`. */
export const parseReindexHeroesArgs = (
  argv: ReadonlyArray<string>,
): ReindexHeroesArgs | { readonly usage: string } => {
  const storage: Array<string> = [];
  const counts = new Map<string, number>();
  let force = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    const name = flagName(arg);
    const equals = arg.indexOf("=");
    if (name === "force" && equals < 0) {
      force = true;
    } else if (STORAGE_FLAGS.has(name) || COUNT_FLAGS.has(name)) {
      const value = equals >= 0 ? arg.slice(equals + 1) : argv[index + 1];
      if (value === undefined || value === "" || (equals < 0 && value.startsWith("--"))) {
        return { usage: `argument --${name}: expected one argument` };
      }
      index += equals >= 0 ? 0 : 1;
      if (STORAGE_FLAGS.has(name)) {
        storage.push(`--${name}=${value}`);
      } else if (/^[1-9]\d{0,8}$/u.test(value)) {
        counts.set(name, Number.parseInt(value, 10));
      } else {
        return { usage: `argument --${name}: expected a positive whole number` };
      }
    } else {
      return { usage: `unrecognized arguments: ${arg}` };
    }
  }
  const limit = counts.get("limit");
  const batchSize = counts.get("batch-size");
  return {
    storage,
    options: {
      ...(force ? { force } : {}),
      ...(limit === undefined ? {} : { limit }),
      ...(batchSize === undefined ? {} : { batchSize }),
    },
  };
};

export const REINDEX_HEROES_HELP = [
  "usage: pressbed-server reindex-heroes [--data-dir PATH] [--blob-dir PATH]",
  "         [--force] [--limit N] [--batch-size N]",
  "",
  "Stamp the card image of every draft the current extractor has not read. Prints one JSON line:",
  "scanned, updated, skipped, remaining and heroIndexVersion. A repeat run scans nothing.",
  "--force reads every draft again. Exit 0: done. Exit 1: storage failed. Exit 2: usage.",
  "",
].join("\n");

/** Run the command and return the exit code. Audit lines go to stderr, so stdout is the summary. */
export const runReindexHeroes = (
  argv: ReadonlyArray<string>,
  release: string,
): Effect.Effect<number> => {
  const stderr = (text: string): Effect.Effect<void> =>
    Effect.sync(() => {
      process.stderr.write(`${text}\n`);
    });
  return Effect.gen(function* () {
    if (argv.includes("--help") || argv.includes("-h")) {
      yield* Effect.sync(() => process.stdout.write(REINDEX_HEROES_HELP));
      return 0;
    }
    const parsed = parseReindexHeroesArgs(argv);
    if ("usage" in parsed) {
      yield* stderr(`pressbed-server reindex-heroes: ${parsed.usage}`);
      return 2;
    }
    const config = yield* loadConfig(parsed.storage).pipe(Effect.provide(NodeServices.layer));
    const sink = Layer.succeed(AuditSink, AuditSink.of({ write: (_stream, line) => stderr(line) }));
    const base = Layer.mergeAll(
      Audit.layerFromEnv(release).pipe(Layer.provide(sink)),
      NodeServices.layer,
    );
    const store = Store.layer(config.dataDir, config.blobDir).pipe(Layer.provide(base));
    const done = yield* Effect.gen(function* () {
      const opened = yield* Store;
      return yield* opened.reindexHeroes(parsed.options);
    }).pipe(Effect.provide(store));
    yield* Effect.sync(() => process.stdout.write(`${JSON.stringify({ ok: true, ...done })}\n`));
    return 0;
  }).pipe(
    Effect.catchTag("ConfigError", (error: ConfigError) =>
      Effect.as(stderr(error.message), error.exitCode),
    ),
    // One fixed line: a storage or audit-key failure never prints its details.
    Effect.catch(() =>
      Effect.as(stderr("pressbed-server reindex-heroes: cannot open or index the data folder"), 1),
    ),
  );
};
