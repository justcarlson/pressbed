#!/usr/bin/env node
/**
 * The published-document eval matrix. It renders every baseline document fixture in headless
 * Chromium over the 9 canonical viewports and 2 themes, runs the deterministic checks, writes
 * `docs-matrix-report.json` and prints one JSON summary line. It exits 1 on any failed check.
 *
 *   node packages/evals-ui/src/docs-matrix/dev.ts [--out <dir>] [--filter a,b]
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Schema } from "effect";
import { join, resolve } from "node:path";
import { describe, writeText } from "../files.ts";
import { renderGrayscaleContactSheetHtml } from "./contact-sheet.ts";
import type { ContactSheetTile } from "./contact-sheet.ts";
import { docMatrixThumbName, runDocsMatrix } from "./measure.ts";
import { DocAuditReportJson } from "./schema.ts";

export class DocsMatrixDevError extends Schema.TaggedError<DocsMatrixDevError>()(
  "DocsMatrixDevError",
  { message: Schema.String },
) {}

export interface DevArgs {
  readonly out: string;
  readonly filter: string | undefined;
}

export const parseDevArgs = (
  argv: ReadonlyArray<string>,
): Effect.Effect<DevArgs, DocsMatrixDevError> =>
  Effect.gen(function* () {
    const values = new Map<string, string>();
    const flags = new Set(["--out", "--filter"]);
    for (let index = 0; index < argv.length; index += 1) {
      const arg = argv[index] ?? "";
      if (arg === "--json") {
        continue;
      }
      if (!flags.has(arg)) {
        return yield* new DocsMatrixDevError({ message: `Unknown argument: ${arg}` });
      }
      const value = argv[(index += 1)];
      if (value === undefined) {
        return yield* new DocsMatrixDevError({ message: `${arg} needs a value.` });
      }
      values.set(arg, value);
    }
    const outValue = values.get("--out");
    return {
      out: resolve(outValue ?? "/tmp/docs-matrix"),
      filter: values.get("--filter"),
    };
  });

const encodeReport = Schema.encodeSync(DocAuditReportJson);

export const program = (argv: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const args = yield* parseDevArgs(argv);
    const thumbsDir = join(args.out, "thumbs");
    const report = yield* runDocsMatrix({
      filter: args.filter,
      screenshotDir: thumbsDir,
    }).pipe(Effect.mapError((failure) => new DocsMatrixDevError({ message: failure.message })));
    const target = join(args.out, "docs-matrix-report.json");
    yield* writeText(target, `${encodeReport(report)}\n`).pipe(
      Effect.mapError((failure) => new DocsMatrixDevError({ message: failure.message })),
    );
    const tileMap = new Map<string, ContactSheetTile>();
    for (const result of report.results) {
      const key = `${result.fixture}/${result.viewport}/${result.theme}`;
      const existing = tileMap.get(key);
      if (existing === undefined) {
        tileMap.set(key, {
          id: key,
          pack: result.pack,
          archetype: result.archetype,
          viewport: result.viewport,
          theme: result.theme,
          imagePath: `thumbs/${docMatrixThumbName(result.fixture, result.viewport, result.theme)}`,
          label: `${result.fixture} (${result.pack}/${result.archetype})`,
          pass: result.pass,
        });
      } else if (!result.pass && existing.pass) {
        tileMap.set(key, { ...existing, pass: false });
      }
    }
    const contactSheetPath = join(args.out, "contact-sheet.html");
    const contactSheetHtml = renderGrayscaleContactSheetHtml({
      title: "Pressbed docs-matrix grayscale contact sheet",
      generatedAt: report.generatedAt,
      tiles: [...tileMap.values()],
    });
    yield* writeText(contactSheetPath, contactSheetHtml).pipe(
      Effect.mapError((failure) => new DocsMatrixDevError({ message: failure.message })),
    );
    const failures = report.results.filter((result) => !result.pass).slice(0, 20);
    const summary = {
      out: target,
      contactSheet: contactSheetPath,
      fixtures: report.fixtures,
      viewports: report.viewports,
      themes: report.themes,
      summary: report.summary,
      failures,
    };
    process.stdout.write(`${JSON.stringify(summary)}\n`);
    if (report.summary.failed > 0) {
      process.exitCode = 1;
    }
  });

if (import.meta.main) {
  NodeRuntime.runMain(
    program(process.argv.slice(2)).pipe(
      Effect.catch((failure: DocsMatrixDevError) =>
        Effect.sync(() => {
          process.stderr.write(`${describe(failure)}\n`);
          process.exitCode = 1;
        }),
      ),
      Effect.provide(NodeServices.layer),
    ),
    { disableErrorReporting: true },
  );
}
