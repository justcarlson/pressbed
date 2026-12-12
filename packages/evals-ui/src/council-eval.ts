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
 * The exit predicate (rubric 3.0): all of these must hold.
 *
 *   - The consensus (mean across reviewers) is at least the convergence floor (9.5).
 *   - Every dimension's consensus is at least the dimension floor (9.5).
 *   - Every display size's consensus, and every display size and dimension consensus, is at
 *     least the viewport floor (9.5). Each reviewer scores all seven viewports.
 *   - At least three reviewers scored, and each one attests that they viewed every overlay state.
 *   - No defect has the agreement of two reviewers, and no blocker or major defect stands, even
 *     when one reviewer raised it.
 *   - The audit holds a result for every rubric surface, state, viewport and theme cell and for
 *     every rubric flow, viewport and theme key. Every check passes. No check regressed: a key
 *     that passed in the previous audit and now fails or is missing counts as a regression.
 *
 * The target is 10.0. Reaching it ends the loop with nothing left to fix.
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
  FLOW_IDS,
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

const FLOW_ID_SET: ReadonlySet<string> = new Set(FLOW_IDS);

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
    const viewed = new Set<string>(card.viewedStates ?? []);
    if (card.viewedStates === undefined) {
      issues.push(`${card.reviewer}: no viewedStates attestation.`);
    } else {
      const unviewed = rubric.states.map((state) => state.id).filter((id) => !viewed.has(id));
      if (unviewed.length > 0) {
        issues.push(`${card.reviewer}: viewedStates misses ${unviewed.join(", ")}.`);
      }
    }
    if (rubric.version.startsWith("3.")) {
      const rubricViewports = rubric.viewports.map((viewport) => viewport.id);
      if (card.viewports === undefined) {
        issues.push(`${card.reviewer}: no per-viewport scorecards (rubric ${rubric.version}).`);
      } else {
        const seenViewports = new Set<string>();
        for (const entry of card.viewports) {
          if (seenViewports.has(entry.viewport)) {
            issues.push(`${card.reviewer}: viewport ${entry.viewport} appears twice.`);
          }
          seenViewports.add(entry.viewport);
          if (!rubricViewports.includes(entry.viewport)) {
            issues.push(`${card.reviewer}: viewport ${entry.viewport} is not in the rubric.`);
          }
          for (const defect of entry.defects) {
            if (defect.summary.trim() === "") {
              issues.push(
                `${card.reviewer}/${entry.viewport}: defect ${defect.key} has no summary.`,
              );
            }
          }
        }
        const unscored = rubricViewports.filter((id) => !seenViewports.has(id));
        if (unscored.length > 0) {
          issues.push(`${card.reviewer}: no scores for viewport ${unscored.join(", ")}.`);
        }
      }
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

type DefectType = CouncilMemberScorecardType["surfaces"][number]["defects"][number];

/** Where a reviewer raised a defect: on a surface, or (rubric 3.x) on a display size. */
interface DefectEntry {
  readonly reviewer: string;
  readonly surface?: AgreedDefectType["surface"];
  readonly viewport?: AgreedDefectType["viewport"];
  readonly defect: DefectType;
}

const defectEntries = (
  scorecards: ReadonlyArray<CouncilMemberScorecardType>,
): ReadonlyArray<DefectEntry> =>
  scorecards.flatMap((card) => [
    ...card.surfaces.flatMap((surface) =>
      surface.defects.map((defect) => ({
        reviewer: card.reviewer,
        surface: surface.surface,
        defect,
      })),
    ),
    ...(card.viewports ?? []).flatMap((entry) =>
      entry.defects.map((defect) => ({
        reviewer: card.reviewer,
        viewport: entry.viewport,
        defect,
      })),
    ),
  ]);

/** The place of a defect as one label: the surface id, or `viewport:<id>`. */
const defectPlace = (entry: { surface?: string | undefined; viewport?: string | undefined }) =>
  entry.surface ?? `viewport:${entry.viewport ?? ""}`;

/**
 * Defects that at least `minReviewers` reviewers raised with the same place and key. A place is
 * a surface or a display size.
 */
export const agreedDefects = (
  scorecards: ReadonlyArray<CouncilMemberScorecardType>,
  minReviewers: number,
): ReadonlyArray<AgreedDefectType> => {
  const groups = new Map<string, Array<DefectEntry>>();
  for (const entry of defectEntries(scorecards)) {
    const key = `${defectPlace(entry)}\u0000${entry.defect.key}`;
    const group = groups.get(key) ?? [];
    group.push(entry);
    groups.set(key, group);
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
      ...(first.surface === undefined ? {} : { surface: first.surface }),
      ...(first.viewport === undefined ? {} : { viewport: first.viewport }),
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
      defectPlace(a).localeCompare(defectPlace(b)) ||
      a.key.localeCompare(b.key),
  );
};

type AuditResult = DeterministicAuditReportType["results"][number];

/** One audit key: the surface, state, viewport, theme and check. A v1 result has the state "base". */
export const checkKey = (result: AuditResult): string =>
  `${result.surface}/${result.state ?? "base"}/${result.viewport}/${result.theme}/${result.check}`;

/**
 * Keys that passed in `prev` and now fail or are gone. A key that is new is not a regression. A
 * key that disappears is: dropping a state or a flow from the audit must not hide a failure.
 */
export const countRegressions = (
  current: DeterministicAuditReportType,
  prev: DeterministicAuditReportType | undefined,
): number => {
  if (prev === undefined) {
    return 0;
  }
  const now = new Map(current.results.map((result) => [checkKey(result), result.pass] as const));
  const passedBefore = new Set(prev.results.filter((result) => result.pass).map(checkKey));
  let regressions = 0;
  for (const key of passedBefore) {
    if (now.get(key) !== true) {
      regressions += 1;
    }
  }
  return regressions;
};

/** Rubric surface, state, viewport and theme cells that the audit holds no result for. */
export const missingAuditCells = (
  rubric: RubricType,
  audit: DeterministicAuditReportType,
): ReadonlyArray<string> => {
  const seen = new Set(
    audit.results
      .filter((entry) => !FLOW_ID_SET.has(entry.check))
      .map((entry) => `${entry.surface}/${entry.state ?? "base"}/${entry.viewport}/${entry.theme}`),
  );
  const wanted = [
    ...rubric.surfaces.map((surface) => ({ surface: surface.id, state: "base" })),
    ...rubric.states.map((state) => ({ surface: state.surface, state: state.id })),
  ];
  const missing: Array<string> = [];
  for (const cell of wanted) {
    for (const viewport of rubric.viewports) {
      for (const theme of rubric.themes) {
        const key = `${cell.surface}/${cell.state}/${viewport.id}/${theme}`;
        if (!seen.has(key)) {
          missing.push(key);
        }
      }
    }
  }
  return missing;
};

/** Rubric flow, viewport and theme keys that the audit holds no result for. */
export const missingAuditFlows = (
  rubric: RubricType,
  audit: DeterministicAuditReportType,
): ReadonlyArray<string> => {
  const seen = new Set(
    audit.results.map((entry) => `${entry.check}/${entry.viewport}/${entry.theme}`),
  );
  const missing: Array<string> = [];
  for (const flow of rubric.flows) {
    for (const viewport of flow.viewports) {
      for (const theme of flow.themes) {
        const key = `${flow.id}/${viewport}/${theme}`;
        if (!seen.has(key)) {
          missing.push(key);
        }
      }
    }
  }
  return missing;
};

/**
 * Distinct (place, key) defects of severity blocker or major, even from a single reviewer. The
 * place is a surface id or `viewport:<id>`.
 */
export const blockerOrMajorDefects = (
  scorecards: ReadonlyArray<CouncilMemberScorecardType>,
): ReadonlyArray<string> => {
  const found = new Set<string>();
  for (const entry of defectEntries(scorecards)) {
    if (entry.defect.severity !== "minor") {
      found.add(`${defectPlace(entry)}/${entry.defect.key}`);
    }
  }
  return [...found].sort();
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

    // Rubric 3.x: one consensus for each display size, and for each size and dimension.
    const viewportScoreOf = (
      card: CouncilMemberScorecardType,
      viewport: string,
      dimension: DimensionIdType,
    ) => card.viewports?.find((entry) => entry.viewport === viewport)?.scores[dimension] ?? 0;
    const byViewport = scorecards.every((card) => card.viewports !== undefined)
      ? Object.fromEntries(
          rubric.viewports.map((viewport) => {
            const perReviewer = scorecards.map((card) =>
              mean(DIMENSION_IDS.map((dimension) => viewportScoreOf(card, viewport.id, dimension))),
            );
            return [
              viewport.id,
              {
                ...stat(perReviewer),
                byDimension: perDimension((dimension) =>
                  stat(scorecards.map((card) => viewportScoreOf(card, viewport.id, dimension))),
                ),
              },
            ] as const;
          }),
        )
      : undefined;

    const overall = stat(reviewers.map((reviewer) => reviewer.overall));
    const agreed = agreedDefects(scorecards, rubric.thresholds.agreedDefectMinReviewers);

    const deterministic =
      audit === undefined
        ? undefined
        : {
            passRate: audit.summary.passRate,
            failed: audit.summary.failed,
            regressions: countRegressions(audit, prevAudit),
            missingCells: missingAuditCells(rubric, audit).length,
            missingFlows: missingAuditFlows(rubric, audit).length,
          };
    const blockers = blockerOrMajorDefects(scorecards);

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

    const { thresholds } = rubric;
    const reasons: Array<string> = [];
    if (overall.mean < thresholds.convergenceFloor) {
      reasons.push(`Consensus ${overall.mean} is under the floor ${thresholds.convergenceFloor}.`);
    }
    for (const dimension of rubric.dimensions) {
      const value = byDimension[dimension.id].mean;
      if (value < thresholds.dimensionFloor) {
        reasons.push(
          `${dimension.id} ${dimension.name} consensus ${value} is under the dimension floor ${thresholds.dimensionFloor}.`,
        );
      }
    }
    // Every display size must clear the floor alone: a strong desktop must not hide a weak phone.
    if (thresholds.viewportFloor !== undefined && byViewport !== undefined) {
      const floor = thresholds.viewportFloor;
      for (const viewport of rubric.viewports) {
        const entry = byViewport[viewport.id];
        if (entry === undefined) {
          continue;
        }
        if (entry.mean < floor) {
          reasons.push(
            `Viewport ${viewport.id} consensus ${entry.mean} is under the viewport floor ${floor}.`,
          );
        }
        const weak = rubric.dimensions
          .filter((dimension) => entry.byDimension[dimension.id].mean < floor)
          .map((dimension) => `${dimension.id} ${entry.byDimension[dimension.id].mean}`);
        if (weak.length > 0) {
          reasons.push(
            `Viewport ${viewport.id} has dimensions under the viewport floor ${floor}: ${weak.join(", ")}.`,
          );
        }
      }
    }
    if (deterministic === undefined || audit === undefined) {
      reasons.push("No deterministic audit was given.");
    } else {
      const cells = missingAuditCells(rubric, audit);
      if (cells.length > 0) {
        reasons.push(
          `Deterministic audit is missing ${cells.length} rubric surface/state/viewport/theme cells (first: ${cells[0] ?? ""}).`,
        );
      }
      const flows = missingAuditFlows(rubric, audit);
      if (flows.length > 0) {
        reasons.push(
          `Deterministic audit is missing ${flows.length} rubric flow/viewport/theme keys (first: ${flows[0] ?? ""}).`,
        );
      }
      if (deterministic.passRate < thresholds.deterministicPassRate) {
        reasons.push(
          `${deterministic.failed} deterministic checks fail (pass rate ${round(deterministic.passRate * 100)}%).`,
        );
      }
      if (deterministic.regressions > thresholds.maxDeterministicRegression) {
        reasons.push(
          `${deterministic.regressions} deterministic checks regressed or went missing.`,
        );
      }
    }
    if (agreed.length > thresholds.maxAgreedDefects) {
      reasons.push(
        `${agreed.length} defects have the agreement of ${thresholds.agreedDefectMinReviewers} or more reviewers.`,
      );
    }

    if (blockers.length > thresholds.maxBlockerOrMajorDefects) {
      reasons.push(
        `${blockers.length} blocker or major defects stand, even from one reviewer (${blockers.slice(0, 3).join(", ")}).`,
      );
    }

    return {
      round: Math.max(...scorecards.map((card) => card.round)),
      rubricVersion: rubric.version,
      reviewers,
      overall,
      byDimension,
      bySurface,
      ...(byViewport === undefined ? {} : { byViewport }),
      ...(deltaVsPrev === undefined ? {} : { deltaVsPrev }),
      agreedDefects: agreed,
      ...(deterministic === undefined ? {} : { deterministic }),
      blockerOrMajorDefects: blockers.length,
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
  if (summary.byViewport !== undefined) {
    const floor = rubric.thresholds.viewportFloor;
    lines.push("", "## Viewports", "", "| Viewport | Mean | Median | Weakest dimension | Floor |");
    lines.push("| --- | --- | --- | --- | --- |");
    for (const viewport of rubric.viewports) {
      const value = summary.byViewport[viewport.id];
      if (value === undefined) {
        continue;
      }
      const weakest = rubric.dimensions
        .map((dimension) => ({ id: dimension.id, mean: value.byDimension[dimension.id].mean }))
        .reduce((low, next) => (next.mean < low.mean ? next : low));
      const ok = floor === undefined || (value.mean >= floor && weakest.mean >= floor);
      lines.push(
        `| ${viewport.id} | ${value.mean} | ${value.median} | ${weakest.id} ${weakest.mean} | ${ok ? "ok" : "under"} |`,
      );
    }
  }
  if (summary.deterministic !== undefined) {
    lines.push(
      "",
      "## Deterministic audit",
      "",
      `Pass rate ${round(summary.deterministic.passRate * 100)}%, ${summary.deterministic.failed} failed, ${summary.deterministic.regressions} regressed, ` +
        `${summary.deterministic.missingCells ?? 0} cells and ${summary.deterministic.missingFlows ?? 0} flow keys missing.`,
    );
  }
  if (summary.blockerOrMajorDefects !== undefined) {
    lines.push("", `Blocker or major defects standing: ${summary.blockerOrMajorDefects}.`);
  }
  lines.push("", "## Agreed defects", "");
  const defects = summary.agreedDefects ?? [];
  if (defects.length === 0) {
    lines.push("None.");
  } else {
    for (const defect of defects) {
      lines.push(
        `- [${defect.severity}] ${defect.surface ?? `viewport:${defect.viewport ?? ""}`} ${defect.key} (${defect.dimension}): ${defect.summary} (${defect.reviewers.join(", ")})`,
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
