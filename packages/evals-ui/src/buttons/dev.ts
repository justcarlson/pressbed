#!/usr/bin/env node
/**
 * The Dev evaluator of the button hill-climb. It drives the whole matrix (7 viewports, 2 themes,
 * every surface), scores it with `scoreButtonEval` and prints one JSON object to stdout.
 *
 *   node packages/evals-ui/src/buttons/dev.ts --json [--candidate-dir <dir>] [--out <dir>]
 *     [--capture-crops <dir>] [--filter <text>]
 *
 * `--out` also writes `report.json`, the full report with every defect. `--capture-crops` writes
 * a 1:1 PNG of each probed button in the hover and focus states. Nothing but the JSON reaches
 * stdout. A failed run prints its error to stderr and exits 1.
 */
/* oxlint-disable executor/no-try-catch-or-throw, executor/no-unknown-error-message -- file-read and error-report boundary of the command line */
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Schema } from "effect";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { REPO_ROOT, describe, writeText } from "../files.ts";
import { INVENTORY_FLOORS } from "./matrix.ts";
import { runButtonEval } from "./measure.ts";
import { STATIC_SCAN_FILES, scanStatic, scoreButtonEval } from "./score.ts";

export class ButtonDevError extends Schema.TaggedError<ButtonDevError>()("ButtonDevError", {
  message: Schema.String,
}) {}

export interface DevArgs {
  readonly candidateDir: string | undefined;
  readonly out: string | undefined;
  readonly captureCrops: string | undefined;
  readonly filter: string | undefined;
}

export const parseDevArgs = (argv: ReadonlyArray<string>): Effect.Effect<DevArgs, ButtonDevError> =>
  Effect.gen(function* () {
    const values = new Map<string, string>();
    const flags = new Set(["--candidate-dir", "--out", "--capture-crops", "--filter"]);
    for (let index = 0; index < argv.length; index += 1) {
      const arg = argv[index] ?? "";
      if (arg === "--json") {
        continue;
      }
      if (!flags.has(arg)) {
        return yield* new ButtonDevError({ message: `Unknown argument: ${arg}` });
      }
      const value = argv[(index += 1)];
      if (value === undefined) {
        return yield* new ButtonDevError({ message: `${arg} needs a value.` });
      }
      values.set(arg, value);
    }
    const dir = (flag: string): string | undefined => {
      const value = values.get(flag);
      return value === undefined ? undefined : resolve(value);
    };
    return {
      candidateDir: dir("--candidate-dir"),
      out: dir("--out"),
      captureCrops: dir("--capture-crops"),
      filter: values.get("--filter"),
    };
  });

/** The source files of a checkout that the static scan reads. A missing file counts as empty. */
export const readStaticFiles = (root: string): Readonly<Record<string, string>> =>
  Object.fromEntries(
    STATIC_SCAN_FILES.map((path) => {
      try {
        return [path, readFileSync(join(root, path), "utf8")] as const;
      } catch {
        return [path, ""] as const;
      }
    }),
  );

export const program = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const args = yield* parseDevArgs(argv);
    const root = args.candidateDir ?? REPO_ROOT;
    // The in-process seed server announces itself on stdout. Send that to stderr, so the JSON
    // summary stays the only line on stdout.
    const writeOut = process.stdout.write.bind(process.stdout);
    const run = yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        process.stdout.write = ((chunk: string | Uint8Array) =>
          process.stderr.write(chunk)) as typeof process.stdout.write;
      }),
      () =>
        runButtonEval({
          candidateDir: args.candidateDir,
          filter: args.filter,
          captureCropsDir: args.captureCrops,
        }).pipe(Effect.mapError((error) => new ButtonDevError({ message: error.message }))),
      () =>
        Effect.sync(() => {
          process.stdout.write = writeOut;
        }),
    );
    const score = scoreButtonEval(run.cells, scanStatic(readStaticFiles(root)), INVENTORY_FLOORS);
    const summary = {
      button_craft_score: score.button_craft_score,
      button_defect_count: score.button_defect_count,
      static_guard_violations: score.static_guard_violations,
      S1: score.S1,
      S2: score.S2,
      S3: score.S3,
      S4: score.S4,
      S5: score.S5,
      S6: score.S6,
      S7: score.S7,
      runtimeMs: run.runtimeMs,
      cells: score.cells.length,
      buttons: score.cells.reduce((sum, cell) => sum + cell.buttons, 0),
      crops: run.cropCount,
      defectsByKind: score.defectsByKind,
      topDefects: score.topDefects.slice(0, 12),
      criteria: score.criteria,
      staticDetails: score.staticDetails.slice(0, 12),
      errors: score.errors.slice(0, 12),
    };
    if (args.out !== undefined) {
      yield* writeText(
        join(args.out, "report.json"),
        `${JSON.stringify(
          {
            ...summary,
            cells: score.cells,
            defects: score.defects,
            inventory: run.cells.map((cell) => ({
              viewport: cell.viewport.id,
              theme: cell.theme,
              inventory: cell.inventory,
            })),
          },
          null,
          2,
        )}\n`,
      ).pipe(Effect.mapError((error) => new ButtonDevError({ message: error.message })));
    }
    // The only line on stdout.
    process.stdout.write(`${JSON.stringify(summary)}\n`);
  });

if (import.meta.main) {
  NodeRuntime.runMain(
    program(process.argv.slice(2)).pipe(
      Effect.catch((error: ButtonDevError) =>
        Effect.sync(() => {
          process.stderr.write(`${describe(error)}\n`);
          process.exitCode = 1;
        }),
      ),
      Effect.provide(NodeServices.layer),
    ),
    { disableErrorReporting: true },
  );
}
