#!/usr/bin/env node
/**
 * The `evals-ui/artifacts-v1` audit of the artifact gallery (`GET /artifacts`). It boots a seeded
 * `@pressbed/server`, drives headless Chromium over 9 viewports and 2 themes, saves one PNG per
 * cell and writes `report.json`. It prints one JSON summary line and exits 1 on any hard defect.
 *
 *   node packages/evals-ui/src/artifacts-v1/dev.ts [--out <dir>] [--filter <text>]
 */
/* oxlint-disable executor/no-unknown-error-message -- error-report boundary of the command line */
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Schema } from "effect";
import { join, resolve } from "node:path";
import { describe, writeText } from "../files.ts";
import { runGalleryAudit } from "./audit.ts";
import { startGalleryAuditServer } from "./server.ts";

export class GalleryDevError extends Schema.TaggedError<GalleryDevError>()("GalleryDevError", {
  message: Schema.String,
}) {}

export interface DevArgs {
  readonly out: string;
  readonly filter: string | undefined;
}

export const parseDevArgs = (
  argv: ReadonlyArray<string>,
): Effect.Effect<DevArgs, GalleryDevError> =>
  Effect.gen(function* () {
    const values = new Map<string, string>();
    for (let index = 0; index < argv.length; index += 1) {
      const arg = argv[index] ?? "";
      if (arg === "--json") {
        continue;
      }
      if (arg !== "--out" && arg !== "--filter") {
        return yield* new GalleryDevError({ message: `Unknown argument: ${arg}` });
      }
      const value = argv[(index += 1)];
      if (value === undefined) {
        return yield* new GalleryDevError({ message: `${arg} needs a value.` });
      }
      values.set(arg, value);
    }
    return {
      out: resolve(values.get("--out") ?? "/tmp/artifacts-v1-audit"),
      filter: values.get("--filter"),
    };
  });

export const program = (argv: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const args = yield* parseDevArgs(argv);
      const server = yield* startGalleryAuditServer().pipe(
        Effect.mapError((error) => new GalleryDevError({ message: error.message })),
      );
      const cells = yield* runGalleryAudit({ server, outDir: args.out, filter: args.filter }).pipe(
        Effect.mapError((error) => new GalleryDevError({ message: error.message })),
      );
      const defects = cells.flatMap((cell) =>
        cell.defects.map((defect) => ({
          viewport: cell.viewport,
          theme: cell.theme,
          kind: defect.kind,
          detail: defect.detail,
        })),
      );
      const flowCount = cells.reduce((sum, cell) => sum + cell.flows.length, 0);
      const flowPasses = cells.reduce(
        (sum, cell) => sum + cell.flows.filter((flow) => flow.ok).length,
        0,
      );
      const summary = {
        cells: cells.length,
        hard_defects: defects.length,
        flows: `${flowPasses}/${flowCount}`,
        out: args.out,
        defects: defects.slice(0, 40),
      };
      yield* writeText(
        join(args.out, "report.json"),
        `${JSON.stringify({ ...summary, defects, cells }, null, 2)}\n`,
      ).pipe(Effect.mapError((error) => new GalleryDevError({ message: error.message })));
      process.stdout.write(`${JSON.stringify(summary)}\n`);
      if (defects.length > 0) {
        process.exitCode = 1;
      }
    }),
  );

if (import.meta.main) {
  NodeRuntime.runMain(
    program(process.argv.slice(2)).pipe(
      Effect.catch((error: GalleryDevError) =>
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
