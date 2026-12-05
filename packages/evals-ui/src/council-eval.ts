#!/usr/bin/env node
/**
 * The council scorer. It validates each reviewer's scorecard against the rubric, then computes the
 * round: per-surface, per-dimension and overall mean and median, the change since the previous
 * run, the defects that at least two reviewers agree on, the deterministic audit result, and
 * whether the exit predicate holds.
 *
 *   node packages/evals-ui/src/council-eval.ts --run <dir> [--prev <dir>] [--require-pass]
 *
 * `<dir>/scorecards/*.json` hold one `CouncilMemberScorecard` per reviewer. `<dir>/audit.json` is
 * optional: it is the output of `capture-and-audit.ts`. The script writes `<dir>/summary.json` and
 * `<dir>/scorecard.md`.
 *
 * The exit predicate: the consensus (mean across reviewers) is at least the convergence floor,
 * every deterministic check passes, no check regressed, and no defect has the agreement of two
 * reviewers. The target is 10.0. Reaching it ends the loop with nothing left to fix.
 */
import { NodeRuntime, NodeServices } from "@effect/platform-node";
import { Effect, Schema } from "effect";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { FileError, loadRubric, readJson, writeText } from "./files.ts";
import {
  AuditReportJson,
  CouncilRoundSummary,
  DIMENSION_IDS,
  MemberScorecardJson,
  RoundSummaryJson,
} from "./schema.ts";
import type {
  AgreedDefectType,
  CouncilMemberScorecardType,
  CouncilRoundSummaryType,
  DeterministicAuditReportType,
  DimensionIdType,
  RubricType,
} from "./schema.ts";

export class CouncilError extends Schema.TaggedError<CouncilError>()("CouncilError", {
  message: Schema.String,
  issues: Schema.Array(Schema.String),
}) {}

// --- Arithmetic --------------------------------------------------------------------------------

const round = (value: number): number => Math.round(value * 100) / 100;

export const mean = (values: ReadonlyArray<number>): number =>
  values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;

export const median = (values: ReadonlyArray<number>): number => {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const low = sorted[middle - 1] ?? 0;
  const high = sorted[middle] ?? 0;
  return sorted.length % 2 === 1 ? high : (low + high) / 2;
};

const stat = (values: ReadonlyArray<number>) => ({
  mean: round(mean(values)),
  median: round(median(values)),
});

const perDimension = <A>(make: (dimension: DimensionIdType) => A) => ({
  D1: make("D1"),
  D2: make("D2"),
  D3: make("D3"),
  D4: make("D4"),
  D5: make("D5"),
  D6: make("D6"),
});

// --- Validation --------------------------------------------------------------------------------

/**
 * Check scorecards against the rubric. Each issue is one line. The schema has already checked
 * the bounds (0 to 10), the six dimensions, the evidence text and the defect shape.
 */
export const validateScorecards = (
  rubric: RubricType,
  scorecards: ReadonlyArray<CouncilMemberScorecardType>,
): ReadonlyArray<string> => {
  const issues: Array<string> = [];
  if (scorecards.length < rubric.thresholds.minReviewers) {
    issues.push(
      `Need at least ${rubric.thresholds.minReviewers} reviewers, got ${scorecards.length}.`,
    );
  }
  const reviewers = new Set<string>();
  const rubricSurfaces = rubric.surfaces.map((surface) => surface.id);
  for (const card of scorecards) {
    if (reviewers.has(card.reviewer)) {
      issues.push(`Reviewer ${card.reviewer} appears twice.`);
    }
    reviewers.add(card.reviewer);
    if (card.rubricVersion !== rubric.version) {
      issues.push(
        `${card.reviewer}: rubricVersion ${card.rubricVersion} is not ${rubric.version}.`,
      );
    }
    const seen = new Set<string>();
    for (const surface of card.surfaces) {
      if (seen.has(surface.surface)) {
        issues.push(`${card.reviewer}: surface ${surface.surface} appears twice.`);
      }
      seen.add(surface.surface);
      for (const defect of surface.defects) {
        if (defect.summary.trim() === "") {
          issues.push(`${card.reviewer}/${surface.surface}: defect ${defect.key} has no summary.`);
        }
      }
    }
    for (const id of rubricSurfaces) {
      if (!seen.has(id)) {
        issues.push(`${card.reviewer}: no scores for surface ${id}.`);
      }
    }
  }
  return issues;
};

// --- Aggregation -------------------------------------------------------------------------------

const SEVERITY_RANK = { minor: 0, major: 1, blocker: 2 } as const;

/** Defects that at least `minReviewers` reviewers raised with the same surface and key. */
export const agreedDefects = (
  scorecards: ReadonlyArray<CouncilMemberScorecardType>,
  minReviewers: number,
): ReadonlyArray<AgreedDefectType> => {
  const groups = new Map<
    string,
    Array<{
      reviewer: string;
      surface: AgreedDefectType["surface"];
      defect: CouncilMemberScorecardType["surfaces"][number]["defects"][number];
    }>
  >();
  for (const card of scorecards) {
    for (const surface of card.surfaces) {
      for (const defect of surface.defects) {
        const key = `${surface.surface}\u0000${defect.key}`;
        const group = groups.get(key) ?? [];
        group.push({ reviewer: card.reviewer, surface: surface.surface, defect });
        groups.set(key, group);
      }
    }
  }
  const agreed: Array<AgreedDefectType> = [];
  for (const group of groups.values()) {
    const reviewers = [...new Set(group.map((entry) => entry.reviewer))].sort();
    const first = [...group].sort((a, b) => a.reviewer.localeCompare(b.reviewer))[0];
    if (reviewers.length < minReviewers || first === undefined) {
      continue;
    }
    const worst = group.reduce(
      (best, entry) =>
        SEVERITY_RANK[entry.defect.severity] > SEVERITY_RANK[best] ? entry.defect.severity : best,
      first.defect.severity,
    );
    agreed.push({
      surface: first.surface,
      key: first.defect.key,
      dimension: first.defect.dimension,
      severity: worst,
      summary: first.defect.summary,
      reviewers,
    });
  }
  return agreed.sort(
    (a, b) =>
      SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
      a.surface.localeCompare(b.surface) ||
      a.key.localeCompare(b.key),
  );
};

const checkKey = (result: DeterministicAuditReportType["results"][number]): string =>
  `${result.surface}/${result.viewport}/${result.theme}/${result.check}`;

/** Checks that passed in `prev` and fail in `current`. A check that is new is not a regression. */
export const countRegressions = (
  current: DeterministicAuditReportType,
  prev: DeterministicAuditReportType | undefined,
): number => {
  if (prev === undefined) {
    return 0;
  }
  const passedBefore = new Set(prev.results.filter((result) => result.pass).map(checkKey));
  return current.results.filter((result) => !result.pass && passedBefore.has(checkKey(result)))
    .length;
};

export interface AggregateInput {
  readonly rubric: RubricType;
  readonly scorecards: ReadonlyArray<CouncilMemberScorecardType>;
  readonly prev?: CouncilRoundSummaryType | undefined;
  readonly audit?: DeterministicAuditReportType | undefined;
  readonly prevAudit?: DeterministicAuditReportType | undefined;
}

/** Compute the round summary. It fails with a `CouncilError` that lists every invalid scorecard issue. */
export const aggregate = (
  input: AggregateInput,
): Effect.Effect<CouncilRoundSummaryType, CouncilError> =>
  Effect.gen(function* () {
    const { rubric, scorecards, prev, audit, prevAudit } = input;
    const issues = validateScorecards(rubric, scorecards);
    if (issues.length > 0) {
      return yield* new CouncilError({ message: "The scorecards are not valid.", issues });
    }
    const surfaceIds = rubric.surfaces.map((surface) => surface.id);

    // One number for each reviewer, surface and dimension.
    const scoreOf = (
      card: CouncilMemberScorecardType,
      surface: string,
      dimension: DimensionIdType,
    ) => card.surfaces.find((entry) => entry.surface === surface)?.scores[dimension] ?? 0;

    const reviewers = scorecards.map((card) => ({
      reviewer: card.reviewer,
      model: card.model,
      overall: round(
        mean(
          surfaceIds.flatMap((surface) =>
            DIMENSION_IDS.map((dimension) => scoreOf(card, surface, dimension)),
          ),
        ),
      ),
    }));

    const byDimension = perDimension((dimension) =>
      stat(
        scorecards.map((card) =>
          mean(surfaceIds.map((surface) => scoreOf(card, surface, dimension))),
        ),
      ),
    );

    const bySurface = Object.fromEntries(
      surfaceIds.map((surface) => {
        const perReviewer = scorecards.map((card) =>
          mean(DIMENSION_IDS.map((dimension) => scoreOf(card, surface, dimension))),
        );
        return [
          surface,
          {
            ...stat(perReviewer),
            byDimension: perDimension((dimension) =>
              stat(scorecards.map((card) => scoreOf(card, surface, dimension))),
            ),
          },
        ] as const;
      }),
    );

    const overall = stat(reviewers.map((reviewer) => reviewer.overall));
    const agreed = agreedDefects(scorecards, rubric.thresholds.agreedDefectMinReviewers);

    const deterministic =
      audit === undefined
        ? undefined
        : {
            passRate: audit.summary.passRate,
            failed: audit.summary.failed,
            regressions: countRegressions(audit, prevAudit),
          };

    const deltaVsPrev =
      prev === undefined
        ? undefined
        : {
            overall: round(overall.mean - prev.overall.mean),
            ...(prev.byDimension === undefined
              ? {}
              : {
                  byDimension: perDimension((dimension) =>
                    round(byDimension[dimension].mean - (prev.byDimension?.[dimension].mean ?? 0)),
                  ),
                }),
          };

    const missingAuditCells = (rubric: RubricType, audit: DeterministicAuditReportType): number => {
      const seen = new Set(
        audit.results.map((entry) => `${entry.surface}|${entry.viewport}|${entry.theme}`),
      );
      let missing = 0;
      for (const surface of rubric.surfaces) {
        for (const viewport of rubric.viewports) {
          for (const theme of rubric.themes) {
            if (!seen.has(`${surface.id}|${viewport.id}|${theme}`)) {
              missing += 1;
            }
          }
        }
      }
      return missing;
    };

    const { thresholds } = rubric;
    const reasons: Array<string> = [];
    if (overall.mean < thresholds.convergenceFloor) {
      reasons.push(`Consensus ${overall.mean} is under the floor ${thresholds.convergenceFloor}.`);
    }
    if (deterministic === undefined || audit === undefined) {
      reasons.push("No deterministic audit was given.");
    } else {
      const missing = missingAuditCells(rubric, audit);
      if (missing > 0) {
        reasons.push(
          `Deterministic audit is missing ${missing} rubric surface/viewport/theme cells.`,
        );
      }
      if (deterministic.passRate < thresholds.deterministicPassRate) {
        reasons.push(
          `${deterministic.failed} deterministic checks fail (pass rate ${round(deterministic.passRate * 100)}%).`,
        );
      }
      if (deterministic.regressions > thresholds.maxDeterministicRegression) {
        reasons.push(`${deterministic.regressions} deterministic checks regressed.`);
      }
    }
    if (agreed.length > thresholds.maxAgreedDefects) {
      reasons.push(
        `${agreed.length} defects have the agreement of ${thresholds.agreedDefectMinReviewers} or more reviewers.`,
      );
    }

    return {
      round: Math.max(...scorecards.map((card) => card.round)),
      rubricVersion: rubric.version,
      reviewers,
      overall,
      byDimension,
      bySurface,
      ...(deltaVsPrev === undefined ? {} : { deltaVsPrev }),
      agreedDefects: agreed,
      ...(deterministic === undefined ? {} : { deterministic }),
      stop: {
        pass: reasons.length === 0,
        reachedTarget: overall.mean >= thresholds.target,
        target: thresholds.target,
        convergenceFloor: thresholds.convergenceFloor,
        reasons,
      },
    };
  });

// --- Report ------------------------------------------------------------------------------------

const signed = (value: number): string => (value > 0 ? `+${value}` : `${value}`);

/** The Markdown scorecard. */
export const renderScorecard = (summary: CouncilRoundSummaryType, rubric: RubricType): string => {
  const lines: Array<string> = [
    `# UI council scorecard: round ${summary.round}`,
    "",
    `Rubric ${summary.rubricVersion}. Verdict: **${summary.stop.pass ? "PASS" : "FAIL"}**` +
      `${summary.stop.reachedTarget ? " (target reached)" : ""}.`,
    "",
    `Consensus (mean of ${summary.reviewers.length} reviewers): **${summary.overall.mean}** / 10` +
      ` (median ${summary.overall.median}, target ${summary.stop.target}, floor ${summary.stop.convergenceFloor}).`,
  ];
  if (summary.deltaVsPrev !== undefined) {
    lines.push(`Change since the previous run: ${signed(summary.deltaVsPrev.overall)}.`);
  }
  lines.push("", "## Reviewers", "", "| Reviewer | Model | Overall |", "| --- | --- | --- |");
  for (const reviewer of summary.reviewers) {
    lines.push(`| ${reviewer.reviewer} | ${reviewer.model} | ${reviewer.overall} |`);
  }
  if (summary.byDimension !== undefined) {
    lines.push(
      "",
      "## Dimensions",
      "",
      "| Dimension | Mean | Median | Change |",
      "| --- | --- | --- | --- |",
    );
    for (const dimension of rubric.dimensions) {
      const value = summary.byDimension[dimension.id];
      const delta = summary.deltaVsPrev?.byDimension?.[dimension.id];
      lines.push(
        `| ${dimension.id} ${dimension.name} | ${value.mean} | ${value.median} | ${delta === undefined ? "n/a" : signed(delta)} |`,
      );
    }
  }
  if (summary.bySurface !== undefined) {
    lines.push("", "## Surfaces", "", "| Surface | Mean | Median |", "| --- | --- | --- |");
    for (const surface of rubric.surfaces) {
      const value = summary.bySurface[surface.id];
      if (value !== undefined) {
        lines.push(`| ${surface.id} | ${value.mean} | ${value.median} |`);
      }
    }
  }
  if (summary.deterministic !== undefined) {
    lines.push(
      "",
      "## Deterministic audit",
      "",
      `Pass rate ${round(summary.deterministic.passRate * 100)}%, ${summary.deterministic.failed} failed, ${summary.deterministic.regressions} regressed.`,
    );
  }
  lines.push("", "## Agreed defects", "");
  const defects = summary.agreedDefects ?? [];
  if (defects.length === 0) {
    lines.push("None.");
  } else {
    for (const defect of defects) {
      lines.push(
        `- [${defect.severity}] ${defect.surface} ${defect.key} (${defect.dimension}): ${defect.summary} (${defect.reviewers.join(", ")})`,
      );
    }
  }
  lines.push("", "## Exit predicate", "");
  if (summary.stop.reasons.length === 0) {
    lines.push("Every condition holds.");
  } else {
    for (const reason of summary.stop.reasons) {
      lines.push(`- ${reason}`);
    }
  }
  return `${lines.join("\n")}\n`;
};

// --- Command line ------------------------------------------------------------------------------

const decodeSummary = Schema.decodeUnknownSync(CouncilRoundSummary);

export interface CouncilArgs {
  readonly run: string;
  readonly prev: string | undefined;
  readonly requirePass: boolean;
}

export const parseCouncilArgs = (
  argv: ReadonlyArray<string>,
): Effect.Effect<CouncilArgs, CouncilError> =>
  Effect.gen(function* () {
    let run: string | undefined;
    let prev: string | undefined;
    let requirePass = false;
    for (let index = 0; index < argv.length; index += 1) {
      const arg = argv[index];
      if (arg === "--run") {
        run = argv[(index += 1)];
      } else if (arg === "--prev") {
        prev = argv[(index += 1)];
      } else if (arg === "--require-pass") {
        requirePass = true;
      } else {
        return yield* new CouncilError({ message: `Unknown argument: ${arg ?? ""}`, issues: [] });
      }
    }
    if (run === undefined) {
      return yield* new CouncilError({
        message: "Usage: council-eval.ts --run <dir> [--prev <dir>] [--require-pass]",
        issues: [],
      });
    }
    return { run: resolve(run), prev: prev === undefined ? undefined : resolve(prev), requirePass };
  });

const readOptionalAudit = (dir: string) =>
  existsSync(join(dir, "audit.json"))
    ? readJson(AuditReportJson, join(dir, "audit.json"))
    : Effect.succeed(undefined);

/** A previous run has `summary.json`; the committed baseline has `scorecard.json`. */
const readPrevSummary = (dir: string) =>
  readJson(
    RoundSummaryJson,
    existsSync(join(dir, "summary.json")) ? join(dir, "summary.json") : join(dir, "scorecard.json"),
  );

export const councilMain = (
  argv: ReadonlyArray<string>,
): Effect.Effect<number, CouncilError | FileError> =>
  Effect.gen(function* () {
    const args = yield* parseCouncilArgs(argv);
    const rubric = yield* loadRubric();
    const cardsDir = join(args.run, "scorecards");
    const names = existsSync(cardsDir)
      ? readdirSync(cardsDir)
          .filter((name) => name.endsWith(".json"))
          .sort()
      : [];
    const scorecards = yield* Effect.forEach(names, (name) =>
      readJson(MemberScorecardJson, join(cardsDir, name)),
    );
    const prev = args.prev === undefined ? undefined : yield* readPrevSummary(args.prev);
    const audit = yield* readOptionalAudit(args.run);
    const prevAudit = args.prev === undefined ? undefined : yield* readOptionalAudit(args.prev);
    const summary = yield* aggregate({ rubric, scorecards, prev, audit, prevAudit });
    // Round-trip through the schema so that a malformed summary can never be written.
    const checked = decodeSummary(summary);
    yield* writeText(join(args.run, "summary.json"), `${JSON.stringify(checked, null, 2)}\n`);
    yield* writeText(join(args.run, "scorecard.md"), renderScorecard(checked, rubric));
    yield* Effect.sync(() => {
      process.stdout.write(
        `round ${checked.round}: consensus ${checked.overall.mean}/10, ` +
          `${checked.agreedDefects?.length ?? 0} agreed defects, ` +
          `${checked.stop.pass ? "PASS" : "FAIL"}\n`,
      );
    });
    return args.requirePass && !checked.stop.pass ? 1 : 0;
  });

if (import.meta.main) {
  const program = councilMain(process.argv.slice(2)).pipe(
    Effect.catchTags({
      CouncilError: (failure) =>
        Effect.sync(() => {
          process.stderr.write(`${[failure.message, ...failure.issues].join("\n")}\n`);
          return 2;
        }),
      FileError: (failure) =>
        Effect.sync(() => {
          process.stderr.write(`${failure.message}\n`);
          return 2;
        }),
    }),
    Effect.tap((code) =>
      Effect.sync(() => {
        process.exitCode = code;
      }),
    ),
    Effect.provide(NodeServices.layer),
  );
  NodeRuntime.runMain(program, { disableErrorReporting: true });
}
