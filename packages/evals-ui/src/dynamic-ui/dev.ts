#!/usr/bin/env node
/**
 * The Dev evaluator of the dynamic-UI hill-climb. It drives 7 viewports x 2 themes over 16 surfaces,
 * runs probes D1 to D8, scores them with `scoreDynamicUi` and prints one JSON object to stdout.
 *
 *   node packages/evals-ui/src/dynamic-ui/dev.ts --json [--candidate-dir <dir>] [--out <dir>]
 *     [--capture-screenshots <dir>] [--filter <text>]
 *
 * `--out` also writes `report.json`, the full report with every sample. `--capture-screenshots`
 * writes real-pixel PNGs of the key surfaces. Nothing but the JSON reaches stdout. A failed run
 * prints its error to stderr and exits 1.
 */
/* oxlint-disable executor/no-unknown-error-message -- error-report boundary of the command line */
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Schema } from "effect";
import { join, resolve } from "node:path";
import { describe, writeText } from "../files.ts";
import { runDynamicEval } from "./measure.ts";
import { scoreDynamicUi } from "./score.ts";

export class DynamicDevError extends Schema.TaggedError<DynamicDevError>()("DynamicDevError", {
  message: Schema.String,
}) {}

export interface DevArgs {
  readonly candidateDir: string | undefined;
  readonly out: string | undefined;
  readonly captureScreenshots: string | undefined;
  readonly filter: string | undefined;
}

export const parseDevArgs = (
  argv: ReadonlyArray<string>,
): Effect.Effect<DevArgs, DynamicDevError> =>
  Effect.gen(function* () {
    const values = new Map<string, string>();
    const flags = new Set(["--candidate-dir", "--out", "--capture-screenshots", "--filter"]);
    for (let index = 0; index < argv.length; index += 1) {
      const arg = argv[index] ?? "";
      if (arg === "--json") {
        continue;
      }
      if (!flags.has(arg)) {
        return yield* new DynamicDevError({ message: `Unknown argument: ${arg}` });
      }
      const value = argv[(index += 1)];
      if (value === undefined) {
        return yield* new DynamicDevError({ message: `${arg} needs a value.` });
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
      captureScreenshots: dir("--capture-screenshots"),
      filter: values.get("--filter"),
    };
  });

export const program = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const args = yield* parseDevArgs(argv);
    // The seed server announces itself on stdout. Send that to stderr, so the JSON summary stays
    // the only line on stdout.
    const writeOut = process.stdout.write.bind(process.stdout);
    const run = yield* Effect.acquireUseRelease(
      Effect.sync(() => {
        process.stdout.write = ((chunk: string | Uint8Array) =>
          process.stderr.write(chunk)) as typeof process.stdout.write;
      }),
      () =>
        runDynamicEval({
          candidateDir: args.candidateDir,
          filter: args.filter,
          captureScreenshotsDir: args.captureScreenshots,
        }).pipe(Effect.mapError((error) => new DynamicDevError({ message: error.message }))),
      () =>
        Effect.sync(() => {
          process.stdout.write = writeOut;
        }),
    );
    const report = scoreDynamicUi(run.measurement);
    const dimensions = Object.fromEntries(
      Object.entries(report.dimensions).map(([id, dim]) => [id, dim.score]),
    );
    const summary = {
      dynamic_craft_score: report.dynamic_craft_score,
      hard_defect_count: report.hard_defect_count,
      tests_pass: report.tests_pass,
      dimensions,
      hard_defects: report.hard_defects.map((defect) => defect.id),
      summary: {
        rawScore: report.summary.rawScore,
        penalty: report.summary.penalty,
        runtimeMs: report.summary.runtimeMs,
        cells: report.summary.cells,
        samples: report.summary.samples,
        screenshots: run.screenshotCount,
        errors: report.summary.errors.slice(0, 12),
      },
    };
    if (args.out !== undefined) {
      yield* writeText(
        join(args.out, "report.json"),
        `${JSON.stringify({ ...summary, report, measurement: run.measurement }, null, 2)}\n`,
      ).pipe(Effect.mapError((error) => new DynamicDevError({ message: error.message })));
    }
    // The only line on stdout.
    process.stdout.write(`${JSON.stringify(summary)}\n`);
  });

if (import.meta.main) {
  NodeRuntime.runMain(
    program(process.argv.slice(2)).pipe(
      Effect.catch((error: DynamicDevError) =>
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
