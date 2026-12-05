/**
 * Schemas for the UI and Design Council eval suite: the versioned rubric, the deterministic audit
 * (one result for each surface, viewport, theme and check), the capture manifest, a reviewer's
 * scorecard, and the round summary that `council-eval.ts` writes.
 *
 * Every file the suite reads or writes decodes through one of these. Nothing here needs a browser
 * or the network.
 */
import { Schema } from "effect";

export const DIMENSION_IDS = ["D1", "D2", "D3", "D4", "D5", "D6"] as const;
export const VIEWPORT_IDS = [
  "desktop",
  "tablet",
  "mobile",
  "folded-portrait",
  "folded-landscape",
] as const;
export const THEME_IDS = ["dark", "light"] as const;
export const SURFACE_IDS = [
  "dashboard",
  "dashboard-favorites",
  "dashboard-empty",
  "connect",
  "draft-detail",
  "draft-share",
  "sign-in",
  "cli-auth",
  "cli-activate",
] as const;
export const CHECK_IDS = [
  "overflow",
  "plumb-line",
  "row-action-wrap",
  "console-clean",
  "contrast",
  "no-raw-select",
  "no-raw-details",
  "tabular-nums",
  "no-empty-code",
  "no-raw-bytes",
  "theme-color",
  "touch-targets",
  "flow-search",
  "flow-theme",
  "flow-share",
  "flow-delete",
] as const;

export const DimensionId = Schema.Literals(DIMENSION_IDS);
export const ViewportId = Schema.Literals(VIEWPORT_IDS);
export const ThemeId = Schema.Literals(THEME_IDS);
export const SurfaceId = Schema.Literals(SURFACE_IDS);
export const CheckId = Schema.Literals(CHECK_IDS);

export type DimensionIdType = typeof DimensionId.Type;
export type ViewportIdType = typeof ViewportId.Type;
export type ThemeIdType = typeof ThemeId.Type;
export type SurfaceIdType = typeof SurfaceId.Type;
export type CheckIdType = typeof CheckId.Type;

const Text = Schema.String.check(Schema.isNonEmpty());
/** A score from 0 to 10. */
export const Score = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 10 }));
const Ratio = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Slug = Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/));
const Sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));

/** One value for each of the six dimensions, all required. */
const perDimension = <S extends Schema.Top>(value: S) =>
  Schema.Struct({ D1: value, D2: value, D3: value, D4: value, D5: value, D6: value });

// --- Rubric ------------------------------------------------------------------------------------

export const Rubric = Schema.Struct({
  version: Text,
  name: Text,
  scale: Schema.Struct({ min: Schema.Finite, max: Schema.Finite }),
  dimensions: Schema.Array(
    Schema.Struct({
      id: DimensionId,
      name: Text,
      description: Text,
      anchors: Schema.Struct({ low: Text, mid: Text, high: Text }),
    }),
  ).check(Schema.isMinLength(6), Schema.isMaxLength(6)),
  benchmarks: Schema.Array(Schema.Struct({ id: Slug, name: Text })).check(Schema.isMinLength(6)),
  viewports: Schema.Array(
    Schema.Struct({
      id: ViewportId,
      width: Schema.Int,
      height: Schema.Int,
      hasTouch: Schema.Boolean,
      isMobile: Schema.Boolean,
    }),
  ).check(Schema.isMinLength(5), Schema.isMaxLength(5)),
  themes: Schema.Array(ThemeId).check(Schema.isMinLength(2), Schema.isMaxLength(2)),
  surfaces: Schema.Array(
    Schema.Struct({
      id: SurfaceId,
      path: Text,
      session: Schema.Literals(["owner", "empty", "none"]),
      hydrated: Schema.Boolean,
      description: Text,
    }),
  ).check(Schema.isMinLength(9), Schema.isMaxLength(9)),
  thresholds: Schema.Struct({
    target: Score,
    convergenceFloor: Score,
    deterministicPassRate: Ratio,
    maxAgreedDefects: Count,
    agreedDefectMinReviewers: Schema.Int.check(Schema.isGreaterThanOrEqualTo(2)),
    maxDeterministicRegression: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    minReviewers: Schema.Int.check(Schema.isGreaterThanOrEqualTo(2)),
    contrast: Schema.Struct({ normalText: Schema.Finite, largeText: Schema.Finite }),
    plumbLinePx: Schema.Finite,
    touchTargetPx: Schema.Finite,
  }),
});
export type RubricType = typeof Rubric.Type;

// --- Deterministic audit -----------------------------------------------------------------------

export const SurfaceCheckResult = Schema.Struct({
  surface: SurfaceId,
  viewport: ViewportId,
  theme: ThemeId,
  check: CheckId,
  pass: Schema.Boolean,
  /** What was measured or what failed, in one short line. */
  detail: Schema.String,
});
export type SurfaceCheckResultType = typeof SurfaceCheckResult.Type;

export const DeterministicAuditReport = Schema.Struct({
  runId: Text,
  baseUrl: Text,
  rubricVersion: Text,
  generatedAt: Text,
  results: Schema.Array(SurfaceCheckResult),
  summary: Schema.Struct({
    total: Count,
    passed: Count,
    failed: Count,
    passRate: Ratio,
    failedByCheck: Schema.Record(Schema.String, Count),
  }),
});
export type DeterministicAuditReportType = typeof DeterministicAuditReport.Type;

export const CaptureManifest = Schema.Struct({
  runId: Text,
  rubricVersion: Text,
  generatedAt: Text,
  captures: Schema.Array(
    Schema.Struct({
      surface: SurfaceId,
      viewport: ViewportId,
      theme: ThemeId,
      file: Text,
      sha256: Sha256,
      bytes: Count,
    }),
  ),
});
export type CaptureManifestType = typeof CaptureManifest.Type;

// --- Council scorecards ------------------------------------------------------------------------

export const Defect = Schema.Struct({
  /** A stable slug. Two reviewers who use the same key on the same surface agree on one defect. */
  key: Slug,
  dimension: DimensionId,
  severity: Schema.Literals(["blocker", "major", "minor"]),
  summary: Text,
});
export type DefectType = typeof Defect.Type;

export const SurfaceScorecard = Schema.Struct({
  surface: SurfaceId,
  scores: perDimension(Score),
  /** What the reviewer saw that justifies each score. Required for every dimension. */
  evidence: perDimension(Text),
  defects: Schema.Array(Defect),
});
export type SurfaceScorecardType = typeof SurfaceScorecard.Type;

export const CouncilMemberScorecard = Schema.Struct({
  reviewer: Slug,
  model: Text,
  round: Count,
  rubricVersion: Text,
  surfaces: Schema.Array(SurfaceScorecard).check(Schema.isMinLength(1)),
});
export type CouncilMemberScorecardType = typeof CouncilMemberScorecard.Type;

// --- Council round summary ---------------------------------------------------------------------

const MeanMedian = Schema.Struct({ mean: Score, median: Score });
const Delta = Schema.Finite.check(Schema.isBetween({ minimum: -10, maximum: 10 }));

export const AgreedDefect = Schema.Struct({
  surface: SurfaceId,
  key: Slug,
  dimension: DimensionId,
  severity: Schema.Literals(["blocker", "major", "minor"]),
  summary: Text,
  reviewers: Schema.Array(Slug).check(Schema.isMinLength(2)),
});
export type AgreedDefectType = typeof AgreedDefect.Type;

export const CouncilRoundSummary = Schema.Struct({
  round: Count,
  rubricVersion: Text,
  /** One overall score for each reviewer: the mean of every score that reviewer gave. */
  reviewers: Schema.Array(Schema.Struct({ reviewer: Slug, model: Text, overall: Score })).check(
    Schema.isMinLength(2),
  ),
  /** The consensus is the mean across reviewers. The median is shown next to it. */
  overall: MeanMedian,
  byDimension: Schema.optionalKey(perDimension(MeanMedian)),
  bySurface: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      Schema.Struct({ mean: Score, median: Score, byDimension: perDimension(MeanMedian) }),
    ),
  ),
  deltaVsPrev: Schema.optionalKey(
    Schema.Struct({
      overall: Delta,
      byDimension: Schema.optionalKey(perDimension(Delta)),
    }),
  ),
  agreedDefects: Schema.optionalKey(Schema.Array(AgreedDefect)),
  deterministic: Schema.optionalKey(
    Schema.Struct({
      passRate: Ratio,
      failed: Count,
      /** Checks that passed in the previous audit and fail now. */
      regressions: Count,
    }),
  ),
  stop: Schema.Struct({
    pass: Schema.Boolean,
    reachedTarget: Schema.Boolean,
    target: Score,
    convergenceFloor: Score,
    reasons: Schema.Array(Schema.String),
  }),
});
export type CouncilRoundSummaryType = typeof CouncilRoundSummary.Type;

// --- Decoders ----------------------------------------------------------------------------------

export const decodeRubric = Schema.decodeUnknownEffect(Rubric);
export const decodeMemberScorecard = Schema.decodeUnknownEffect(CouncilMemberScorecard);
export const decodeRoundSummary = Schema.decodeUnknownEffect(CouncilRoundSummary);
export const decodeAuditReport = Schema.decodeUnknownEffect(DeterministicAuditReport);
export const decodeCaptureManifest = Schema.decodeUnknownEffect(CaptureManifest);

export const RubricJson = Schema.fromJsonString(Rubric);
export const MemberScorecardJson = Schema.fromJsonString(CouncilMemberScorecard);
export const RoundSummaryJson = Schema.fromJsonString(CouncilRoundSummary);
export const AuditReportJson = Schema.fromJsonString(DeterministicAuditReport);
export const CaptureManifestJson = Schema.fromJsonString(CaptureManifest);
