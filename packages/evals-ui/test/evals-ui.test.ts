import { assert, describe, it } from "@effect/vitest";
import { Effect, Exit, Schema } from "effect";
import {
  aggregate,
  agreedDefects,
  CouncilError,
  median,
  mean,
  renderScorecard,
  validateScorecards,
} from "../src/council-eval.ts";
import { summarize, matchesFilter } from "../src/capture-and-audit.ts";
import {
  checkConsoleClean,
  checkContrast,
  checkNoEmptyCode,
  checkNoRawBytes,
  checkNoRawDetails,
  checkNoRawSelect,
  checkOverflow,
  checkPlumbLine,
  checkRowActionWrap,
  checkTabularNums,
  checkThemeColor,
  checkTouchTargets,
  contrastRatio,
  findRawBytes,
  parseColor,
  runCaptureChecks,
} from "../src/checks.ts";
import type { PageMeasure, RowGeometry } from "../src/checks.ts";
import { readJson, loadRubric, REPO_ROOT } from "../src/files.ts";
import { renderContactSheet } from "../src/contact-sheet.ts";
import {
  CouncilMemberScorecard,
  CouncilRoundSummary,
  DeterministicAuditReport,
  DIMENSION_IDS,
  Rubric,
  RoundSummaryJson,
  SURFACE_IDS,
} from "../src/schema.ts";
import type {
  CouncilMemberScorecardType,
  DefectType,
  DeterministicAuditReportType,
  SurfaceCheckResultType,
  SurfaceIdType,
} from "../src/schema.ts";
import { DRAFT_COUNT, PROBE_BYTES, startSeeded } from "../src/seed.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const rubric = Effect.runSync(loadRubric());
const decodeSummary = Schema.decodeUnknownSync(CouncilRoundSummary);
const BASELINE = join(REPO_ROOT, "evals", "ui", "runs", "baseline-r0");

// --- The rubric and the baseline ---------------------------------------------------------------

describe("rubric", () => {
  it("has six dimensions, six benchmarks, five viewports, two themes and nine surfaces", () => {
    assert.deepStrictEqual(
      rubric.dimensions.map((dimension) => dimension.id),
      [...DIMENSION_IDS],
    );
    assert.deepStrictEqual(rubric.benchmarks.map((benchmark) => benchmark.id).sort(), [
      "github",
      "linear",
      "notion",
      "raycast",
      "stripe",
      "vercel",
    ]);
    assert.strictEqual(rubric.viewports.length, 5);
    assert.deepStrictEqual(
      rubric.viewports.map((viewport) => `${viewport.width}x${viewport.height}`),
      ["1440x900", "768x1024", "390x844", "382x580", "594x368"],
    );
    assert.deepStrictEqual([...rubric.themes].sort(), ["dark", "light"]);
    assert.deepStrictEqual(
      rubric.surfaces.map((surface) => surface.id),
      [...SURFACE_IDS],
    );
  });

  it("sets the exit predicate: target 10, floor 9.5, full deterministic pass, no agreed defect", () => {
    const { thresholds } = rubric;
    assert.strictEqual(thresholds.target, 10);
    assert.strictEqual(thresholds.convergenceFloor, 9.5);
    assert.strictEqual(thresholds.deterministicPassRate, 1);
    assert.strictEqual(thresholds.maxAgreedDefects, 0);
    assert.strictEqual(thresholds.agreedDefectMinReviewers, 2);
    assert.strictEqual(thresholds.maxDeterministicRegression, 0);
    assert.strictEqual(thresholds.plumbLinePx, 2);
    assert.strictEqual(thresholds.touchTargetPx, 44);
    assert.deepStrictEqual(thresholds.contrast, { normalText: 4.5, largeText: 3 });
  });

  it("rejects a rubric with five dimensions", () => {
    const broken = { ...rubric, dimensions: rubric.dimensions.slice(0, 5) };
    assert.isTrue(Exit.isSuccess(Schema.decodeUnknownExit(Rubric)(rubric)));
    assert.isTrue(Exit.isFailure(Schema.decodeUnknownExit(Rubric)(broken)));
  });
});

describe("baseline round 0", () => {
  it("decodes, scores 4.9 and holds no private text", () => {
    const summary = Effect.runSync(readJson(RoundSummaryJson, join(BASELINE, "scorecard.json")));
    assert.strictEqual(summary.round, 0);
    assert.strictEqual(summary.overall.mean, 4.9);
    assert.deepStrictEqual(
      summary.reviewers.map((reviewer) => reviewer.overall),
      [4.7, 5, 5],
    );
    assert.isFalse(summary.stop.pass);
    const text =
      readFileSync(join(BASELINE, "scorecard.json"), "utf8") +
      readFileSync(join(BASELINE, "README.md"), "utf8");
    assert.isFalse(/@|https?:\/\//.test(text));
  });
});

// --- Deterministic checks: fault injection -----------------------------------------------------

const row = (id: string, x: number, overrides: Partial<RowGeometry> = {}): RowGeometry => ({
  id,
  columns: {
    title: { x, y: 0, width: 300, height: 20 },
    version: { x: x + 400, y: 0, width: 30, height: 20 },
    age: { x: x + 480, y: 0, width: 50, height: 20 },
  },
  actions: [
    { label: "Share", box: { x: x + 600, y: 0, width: 60, height: 20 }, lineHeight: 20 },
    { label: "Archive", box: { x: x + 670, y: 0, width: 70, height: 20 }, lineHeight: 20 },
  ],
  ...overrides,
});

const CLEAN: PageMeasure = {
  viewport: { width: 1440, height: 900 },
  scrollWidth: 1440,
  clientWidth: 1440,
  root: "app",
  rows: [row("a", 100), row("b", 100), row("c", 100)],
  rawSelects: 0,
  rawDetails: 0,
  tabularMissing: 0,
  tabularTotal: 3,
  emptyCodes: 0,
  rawBytes: [],
  themeColorMeta: "#0a0a0a",
  pageBackground: "rgb(10, 10, 10)",
  contrast: [
    { text: "Drafts", fg: "rgb(240, 240, 240)", bg: "rgb(10, 10, 10)", fontPx: 14, bold: false },
  ],
  touchTargets: [{ label: "Open", width: 120, height: 48 }],
};
const measure = (overrides: Partial<PageMeasure>): PageMeasure => ({ ...CLEAN, ...overrides });

describe("checks pass on clean geometry", () => {
  it("passes every check", () => {
    assert.isTrue(checkOverflow(CLEAN).pass);
    assert.isTrue(checkPlumbLine(CLEAN, 2).pass);
    assert.isTrue(checkRowActionWrap(CLEAN).pass);
    assert.isTrue(checkNoRawSelect(CLEAN).pass);
    assert.isTrue(checkNoRawDetails(CLEAN).pass);
    assert.isTrue(checkTabularNums(CLEAN).pass);
    assert.isTrue(checkNoEmptyCode(CLEAN).pass);
    assert.isTrue(checkNoRawBytes(CLEAN).pass);
    assert.isTrue(checkThemeColor(CLEAN, "dark").pass);
    assert.isTrue(checkContrast(CLEAN, rubric.thresholds.contrast).pass);
    assert.isTrue(checkTouchTargets(CLEAN, 44).pass);
    assert.isTrue(checkConsoleClean({ consoleErrors: [], pageErrors: [], httpErrors: [] }).pass);
  });
});

describe("checks fail on an injected fault", () => {
  it("fails on horizontal overflow", () => {
    assert.isFalse(checkOverflow(measure({ scrollWidth: 1520 })).pass);
    assert.isTrue(checkOverflow(measure({ scrollWidth: 1441 })).pass);
  });

  it("fails on plumb-line drift over 2px and passes at 2px", () => {
    const drifted = measure({ rows: [row("a", 100), row("b", 103.5), row("c", 100)] });
    assert.isFalse(checkPlumbLine(drifted, 2).pass);
    const close = measure({ rows: [row("a", 100), row("b", 102), row("c", 100)] });
    assert.isTrue(checkPlumbLine(close, 2).pass);
  });

  it("fails when a row action label wraps", () => {
    const wrapped = row("a", 100, {
      actions: [{ label: "Archive", box: { x: 700, y: 0, width: 40, height: 44 }, lineHeight: 20 }],
    });
    assert.isFalse(checkRowActionWrap(measure({ rows: [wrapped] })).pass);
  });

  it("fails when the actions of a row sit on two lines on a wide page", () => {
    const stacked = row("a", 100, {
      actions: [
        { label: "Share", box: { x: 700, y: 0, width: 60, height: 20 }, lineHeight: 20 },
        { label: "Archive", box: { x: 700, y: 30, width: 70, height: 20 }, lineHeight: 20 },
      ],
    });
    assert.isFalse(checkRowActionWrap(measure({ rows: [stacked] })).pass);
    // On a phone the actions may stack.
    assert.isTrue(
      checkRowActionWrap(measure({ viewport: { width: 390, height: 844 }, rows: [stacked] })).pass,
    );
  });

  it("fails on a raw select and a raw details", () => {
    assert.isFalse(checkNoRawSelect(measure({ rawSelects: 1 })).pass);
    assert.isFalse(checkNoRawDetails(measure({ rawDetails: 2 })).pass);
  });

  it("fails on a raw byte count and finds it in text", () => {
    assert.deepStrictEqual(findRawBytes(`Size ${PROBE_BYTES} bytes`), ["63951 bytes"]);
    assert.deepStrictEqual(findRawBytes("Size 62.5 KB, 512 bytes"), []);
    assert.isFalse(checkNoRawBytes(measure({ rawBytes: ["63951 bytes"] })).pass);
  });

  it("fails on an empty code element", () => {
    assert.isFalse(checkNoEmptyCode(measure({ emptyCodes: 1 })).pass);
  });

  it("fails on contrast under 4.5 and allows 3 for large text", () => {
    const grey = {
      text: "Muted",
      fg: "rgb(130, 130, 130)",
      bg: "rgb(255, 255, 255)",
      fontPx: 14,
      bold: false,
    };
    const ratio = contrastRatio(parseColor(grey.fg)!, parseColor(grey.bg)!);
    assert.isTrue(ratio < 4.5 && ratio > 3);
    assert.isFalse(checkContrast(measure({ contrast: [grey] }), rubric.thresholds.contrast).pass);
    assert.isTrue(
      checkContrast(measure({ contrast: [{ ...grey, fontPx: 28 }] }), rubric.thresholds.contrast)
        .pass,
    );
  });

  it("fails on a tabular, theme-color, touch and console fault", () => {
    assert.isFalse(checkTabularNums(measure({ tabularMissing: 1 })).pass);
    assert.isFalse(checkThemeColor(measure({ themeColorMeta: "#ffffff" }), "dark").pass);
    assert.isFalse(checkThemeColor(measure({ themeColorMeta: null }), "dark").pass);
    assert.isFalse(
      checkTouchTargets(measure({ touchTargets: [{ label: "Star", width: 30, height: 30 }] }), 44)
        .pass,
    );
    assert.isFalse(
      checkConsoleClean({ consoleErrors: ["boom"], pageErrors: [], httpErrors: [] }).pass,
    );
    assert.isFalse(
      checkConsoleClean({ consoleErrors: [], pageErrors: [], httpErrors: ["404 /x"] }).pass,
    );
  });
});

describe("check plan", () => {
  const plan = (surfaceId: string, viewportId: string, hydrated: boolean) => ({
    rubric,
    theme: "dark" as const,
    viewportId,
    surfaceId,
    hydrated,
  });
  const names = (surfaceId: string, viewportId: string, hydrated: boolean) =>
    runCaptureChecks(plan(surfaceId, viewportId, hydrated), CLEAN, {
      consoleErrors: [],
      pageErrors: [],
      httpErrors: [],
    }).map((entry) => entry.check);

  it("runs plumb-line and row-action-wrap on the dashboard only", () => {
    assert.include(names("dashboard", "desktop", true), "plumb-line");
    assert.include(names("dashboard", "desktop", true), "row-action-wrap");
    assert.notInclude(names("dashboard-favorites", "desktop", true), "plumb-line");
  });

  it("runs the purity checks on hydrated surfaces only", () => {
    assert.include(names("draft-detail", "desktop", true), "no-raw-select");
    assert.notInclude(names("connect", "desktop", false), "no-raw-select");
  });

  it("runs the touch check on the two phone viewports only", () => {
    assert.include(names("connect", "mobile", false), "touch-targets");
    assert.include(names("connect", "folded-portrait", false), "touch-targets");
    assert.notInclude(names("connect", "tablet", false), "touch-targets");
    assert.notInclude(names("connect", "folded-landscape", false), "touch-targets");
  });

  it("matches a filter by substring", () => {
    assert.isTrue(matchesFilter([], "dashboard/mobile/dark"));
    assert.isTrue(matchesFilter(["mobile"], "dashboard/mobile/dark"));
    assert.isFalse(matchesFilter(["tablet"], "dashboard/mobile/dark"));
  });
});

// --- Council scoring ---------------------------------------------------------------------------

const all = <A>(value: A) => ({ D1: value, D2: value, D3: value, D4: value, D5: value, D6: value });

const card = (
  reviewer: string,
  score: number,
  defects: Partial<Record<SurfaceIdType, ReadonlyArray<DefectType>>> = {},
): CouncilMemberScorecardType => ({
  reviewer,
  model: "Test model",
  round: 1,
  rubricVersion: rubric.version,
  surfaces: rubric.surfaces.map((surface) => ({
    surface: surface.id,
    scores: all(score),
    evidence: all("Seen in the capture."),
    defects: defects[surface.id] ?? [],
  })),
});

const auditOf = (results: ReadonlyArray<SurfaceCheckResultType>): DeterministicAuditReportType => ({
  runId: "test",
  baseUrl: "http://127.0.0.1:1",
  rubricVersion: rubric.version,
  generatedAt: "2026-01-01T00:00:00.000Z",
  results,
  summary: summarize(results),
});
const result = (check: SurfaceCheckResultType["check"], pass: boolean): SurfaceCheckResultType => ({
  surface: "dashboard",
  viewport: "desktop",
  theme: "dark",
  check,
  pass,
  detail: pass ? "ok" : "bad",
});

const defect = (key: string, severity: DefectType["severity"] = "major"): DefectType => ({
  key,
  dimension: "D2",
  severity,
  summary: `Defect ${key}.`,
});

const baseline = Effect.runSync(readJson(RoundSummaryJson, join(BASELINE, "scorecard.json")));

describe("council scorecard validation", () => {
  const patched = (patch: (surface: CouncilMemberScorecardType["surfaces"][number]) => unknown) => {
    const base = card("a", 8);
    const [first, ...rest] = base.surfaces;
    return {
      ...base,
      surfaces: [patch(first as CouncilMemberScorecardType["surfaces"][number]), ...rest],
    };
  };
  const rejects = (input: unknown) =>
    Exit.isFailure(Schema.decodeUnknownExit(CouncilMemberScorecard)(input));

  it("rejects a score over 10 or under 0", () => {
    assert.isTrue(rejects(patched((s) => ({ ...s, scores: { ...s.scores, D3: 11 } }))));
    assert.isTrue(rejects(patched((s) => ({ ...s, scores: { ...s.scores, D3: -1 } }))));
    assert.isFalse(rejects(patched((s) => ({ ...s, scores: { ...s.scores, D3: 10 } }))));
  });

  it("rejects a missing dimension, missing evidence and a malformed defect", () => {
    assert.isTrue(
      rejects(patched((s) => ({ ...s, scores: { D1: 8, D2: 8, D3: 8, D4: 8, D5: 8 } }))),
    );
    assert.isTrue(rejects(patched((s) => ({ ...s, evidence: { ...s.evidence, D1: "" } }))));
    assert.isTrue(
      rejects(
        patched((s) => ({
          ...s,
          defects: [{ key: "Not A Slug", dimension: "D1", severity: "major", summary: "x" }],
        })),
      ),
    );
  });

  it("reports a missing surface, a duplicate reviewer and too few reviewers", () => {
    const short = { ...card("a", 8), surfaces: card("a", 8).surfaces.slice(1) };
    assert.isTrue(
      validateScorecards(rubric, [short, card("b", 8)]).some((issue) =>
        issue.includes("no scores for surface dashboard"),
      ),
    );
    assert.isTrue(
      validateScorecards(rubric, [card("a", 8), card("a", 8)]).some((issue) =>
        issue.includes("twice"),
      ),
    );
    assert.isTrue(
      validateScorecards(rubric, [card("a", 8)]).some((issue) => issue.includes("at least 2")),
    );
    assert.deepStrictEqual(validateScorecards(rubric, [card("a", 8), card("b", 9)]), []);
  });

  it.effect("fails the round with a CouncilError that lists the issues", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(aggregate({ rubric, scorecards: [card("a", 8)] }));
      assert.instanceOf(error, CouncilError);
      assert.isAbove(error.issues.length, 0);
    }),
  );
});

describe("council aggregation", () => {
  it("computes mean and median", () => {
    assert.strictEqual(mean([5, 5, 10]), 20 / 3);
    assert.strictEqual(median([5, 5, 10]), 5);
    assert.strictEqual(median([8, 9, 9, 10]), 9);
    assert.strictEqual(median([]), 0);
  });

  it.effect("scores by surface, by dimension and overall, and the median is not the mean", () =>
    Effect.gen(function* () {
      const summary = yield* aggregate({
        rubric,
        scorecards: [card("a", 5), card("b", 5), card("c", 10)],
      });
      assert.strictEqual(summary.overall.mean, 6.67);
      assert.strictEqual(summary.overall.median, 5);
      assert.strictEqual(summary.byDimension?.D4.mean, 6.67);
      assert.strictEqual(summary.byDimension?.D4.median, 5);
      assert.strictEqual(summary.bySurface?.["connect"]?.median, 5);
      assert.strictEqual(summary.bySurface?.["connect"]?.byDimension.D1.mean, 6.67);
      assert.deepStrictEqual(
        summary.reviewers.map((entry) => entry.overall),
        [5, 5, 10],
      );
      // The output decodes through its own schema.
      decodeSummary(summary);
    }),
  );

  it.effect("computes the change since the previous run", () =>
    Effect.gen(function* () {
      const summary = yield* aggregate({
        rubric,
        scorecards: [card("a", 7), card("b", 7)],
        prev: baseline,
      });
      assert.strictEqual(summary.deltaVsPrev?.overall, 2.1);
    }),
  );

  it("agrees on a defect only when two reviewers give it the same surface and key", () => {
    const found = agreedDefects(
      [
        card("a", 8, { dashboard: [defect("plumb-drift", "minor"), defect("solo")] }),
        card("b", 8, {
          dashboard: [defect("plumb-drift", "blocker")],
          connect: [defect("plumb-drift")],
        }),
      ],
      2,
    );
    assert.strictEqual(found.length, 1);
    assert.strictEqual(found[0]?.key, "plumb-drift");
    assert.strictEqual(found[0]?.surface, "dashboard");
    assert.strictEqual(found[0]?.severity, "blocker");
    assert.deepStrictEqual(found[0]?.reviewers, ["a", "b"]);
  });

  const fullResults = (): Array<SurfaceCheckResultType> => {
    const out: Array<SurfaceCheckResultType> = [];
    for (const surface of rubric.surfaces) {
      for (const viewport of rubric.viewports) {
        for (const theme of rubric.themes) {
          out.push({
            surface: surface.id,
            viewport: viewport.id,
            theme,
            check: "overflow",
            pass: true,
            detail: "ok",
          });
        }
      }
    }
    return out;
  };
  const cleanAudit = auditOf(fullResults());

  it.effect("rejects a partial filtered audit missing rubric cells", () =>
    Effect.gen(function* () {
      const partial = auditOf([result("overflow", true)]);
      const summary = yield* aggregate({
        rubric,
        scorecards: [card("a", 10), card("b", 10)],
        audit: partial,
      });
      assert.isFalse(summary.stop.pass);
      assert.isTrue(summary.stop.reasons.some((reason) => reason.includes("missing")));
    }),
  );

  it.effect("passes at 10 with a clean audit and no agreed defect", () =>
    Effect.gen(function* () {
      const summary = yield* aggregate({
        rubric,
        scorecards: [card("a", 10), card("b", 10), card("c", 10)],
        audit: cleanAudit,
        prev: baseline,
        prevAudit: cleanAudit,
      });
      assert.isTrue(summary.stop.pass);
      assert.isTrue(summary.stop.reachedTarget);
      assert.deepStrictEqual(summary.stop.reasons, []);
      assert.include(renderScorecard(summary, rubric), "PASS");
    }),
  );

  it.effect("passes between the floor and the target, without reaching the target", () =>
    Effect.gen(function* () {
      const summary = yield* aggregate({
        rubric,
        scorecards: [card("a", 9.6), card("b", 9.6)],
        audit: cleanAudit,
      });
      assert.isTrue(summary.stop.pass);
      assert.isFalse(summary.stop.reachedTarget);
    }),
  );

  it.effect("stops the pass under the floor", () =>
    Effect.gen(function* () {
      const summary = yield* aggregate({
        rubric,
        scorecards: [card("a", 9.4), card("b", 9.4)],
        audit: cleanAudit,
      });
      assert.isFalse(summary.stop.pass);
      assert.isTrue(summary.stop.reasons.some((reason) => reason.includes("floor")));
    }),
  );

  it.effect("stops the pass on an agreed defect but not on a lone one", () =>
    Effect.gen(function* () {
      const agreed = yield* aggregate({
        rubric,
        scorecards: [
          card("a", 10, { dashboard: [defect("x")] }),
          card("b", 10, { dashboard: [defect("x")] }),
        ],
        audit: cleanAudit,
      });
      assert.isFalse(agreed.stop.pass);
      assert.strictEqual(agreed.agreedDefects?.length, 1);
      const lone = yield* aggregate({
        rubric,
        scorecards: [card("a", 10, { dashboard: [defect("x")] }), card("b", 10)],
        audit: cleanAudit,
      });
      assert.isTrue(lone.stop.pass);
    }),
  );

  it.effect("stops the pass on a failed deterministic check, a regression or a missing audit", () =>
    Effect.gen(function* () {
      const cards = [card("a", 10), card("b", 10)];
      const failing = auditOf([result("overflow", false), result("contrast", true)]);
      const failed = yield* aggregate({ rubric, scorecards: cards, audit: failing });
      assert.isFalse(failed.stop.pass);
      assert.strictEqual(failed.deterministic?.failed, 1);
      assert.strictEqual(failed.deterministic?.regressions, 0);
      const regressed = yield* aggregate({
        rubric,
        scorecards: cards,
        audit: failing,
        prevAudit: cleanAudit,
      });
      assert.strictEqual(regressed.deterministic?.regressions, 1);
      assert.isTrue(regressed.stop.reasons.some((reason) => reason.includes("regressed")));
      const missing = yield* aggregate({ rubric, scorecards: cards });
      assert.isFalse(missing.stop.pass);
    }),
  );

  it("summarizes an audit", () => {
    const summary = summarize([result("overflow", true), result("contrast", false)]);
    assert.deepStrictEqual(summary, {
      total: 2,
      passed: 1,
      failed: 1,
      passRate: 0.5,
      failedByCheck: { contrast: 1 },
    });
    assert.isTrue(
      Exit.isSuccess(
        Schema.decodeUnknownExit(DeterministicAuditReport)(auditOf([result("overflow", true)])),
      ),
    );
  });

  it("renders a contact sheet that links to nothing outside itself", () => {
    const html = renderContactSheet(auditOf([result("overflow", false)]), [
      {
        surface: "dashboard",
        viewport: "desktop",
        theme: "dark",
        file: "a.png",
        dataUri: "data:image/jpeg;base64,AAAA",
      },
    ]);
    assert.include(html, "data:image/jpeg;base64,AAAA");
    assert.include(html, "overflow");
    assert.isFalse(/(?:src|href)="https?:/.test(html));
  });
});

// --- The seeded server -------------------------------------------------------------------------

describe("seeded server", () => {
  it.live(
    "boots in-process and serves the six core surfaces",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const server = yield* startSeeded;
          assert.strictEqual(server.ids.all.length, DRAFT_COUNT);
          assert.strictEqual(server.ids.favorites.length, 4);
          assert.strictEqual(server.ids.archived.length, 2);
          const owner = `${server.ownerCookie.name}=${server.ownerCookie.value}`;
          const paths: ReadonlyArray<readonly [string, string | undefined]> = [
            ["/dashboard", owner],
            ["/connect", owner],
            [`/dashboard/drafts/${server.ids.livingWithGit}`, owner],
            [`/dashboard/drafts/${server.ids.shared}/share`, owner],
            ["/auth/sign-in", undefined],
            ["/cli/auth", owner],
          ];
          const statuses = yield* Effect.forEach(paths, ([path, cookie]) =>
            Effect.tryPromise(() =>
              fetch(`${server.baseUrl}${path}`, {
                redirect: "manual",
                headers: cookie === undefined ? {} : { cookie },
              }).then((response) => `${response.status} ${path}`),
            ),
          );
          assert.deepStrictEqual(
            statuses,
            paths.map(([path]) => `200 ${path}`),
          );
        }),
      ),
    30_000,
  );
});
