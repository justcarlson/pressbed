/**
 * Schemas for the UI and Design Council eval suite: the versioned rubric, the deterministic audit
 * (one result for each surface, viewport, theme and check), the capture manifest, a reviewer's
 * scorecard, and the round summary that `council-eval.ts` writes.
 *
 * Every file the suite reads or writes decodes through one of these. Nothing here needs a browser
 * or the network.
 */
import { Effect, Schema } from "effect";

export const DIMENSION_IDS = ["D1", "D2", "D3", "D4", "D5", "D6"] as const;
/**
 * The nine display sizes of rubric 3.1: desktop, a 1280 laptop, tablet, the iPhone Duo inner
 * screen (landscape, portrait), the Duo outer screen folded (landscape), a standard iPhone, the
 * Duo outer screen folded (portrait) and a 360 px Android phone. Older runs hold only five or seven
 * of these; the ids still decode.
 */
export const VIEWPORT_IDS = [
  "desktop",
  "laptop",
  "tablet",
  "unfolded-landscape",
  "unfolded-portrait",
  "folded-landscape",
  "mobile",
  "folded-portrait",
  "compact",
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
  "library",
  "library-media",
  "library-sites",
  "library-deleted",
  "viewer-video",
  "viewer-image",
  "viewer-zip",
  "viewer-site",
  "viewer-file",
  "viewer-processing",
] as const;
/** The eleven interactive states: a surface with one overlay open. `base` is the plain page. */
export const OVERLAY_STATE_IDS = [
  "dashboard-palette-open",
  "dashboard-account-open",
  "dashboard-filter-open",
  "dashboard-display-open",
  "dashboard-row-menu-open",
  "detail-share-modal-open",
  "detail-audit-drawer-open",
  "detail-delete-dialog-open",
  "detail-more-menu-open",
  "share-page-select-open",
  "library-upload-open",
] as const;
export const STATE_IDS = ["base", ...OVERLAY_STATE_IDS] as const;
/** The interactive browser flows. The first four are the v1 flows and stay for old audits. */
export const FLOW_IDS = [
  "flow-search",
  "flow-theme",
  "flow-share",
  "flow-delete",
  "flow-share-page-nav",
  "flow-share-modal-nested",
  "flow-overlay-exclusivity-and-cmdk",
  "flow-draft-detail-chrome",
  "flow-dashboard-interactions",
  "flow-nav-matrix-all-pages",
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
  "input-not-clipped",
  "overlay-in-viewport",
  "no-inert-controls",
  "text-box-containment",
  "topbar-layout",
  "safari-safe-bottom",
  ...FLOW_IDS,
] as const;

export const DimensionId = Schema.Literals(DIMENSION_IDS);
export const ViewportId = Schema.Literals(VIEWPORT_IDS);
export const ThemeId = Schema.Literals(THEME_IDS);
export const SurfaceId = Schema.Literals(SURFACE_IDS);
export const CheckId = Schema.Literals(CHECK_IDS);
export const StateId = Schema.Literals(STATE_IDS);
export const OverlayStateId = Schema.Literals(OVERLAY_STATE_IDS);
export const FlowId = Schema.Literals(FLOW_IDS);

export type DimensionIdType = typeof DimensionId.Type;
export type ViewportIdType = typeof ViewportId.Type;
export type ThemeIdType = typeof ThemeId.Type;
export type SurfaceIdType = typeof SurfaceId.Type;
export type CheckIdType = typeof CheckId.Type;
export type StateIdType = typeof StateId.Type;
export type OverlayStateIdType = typeof OverlayStateId.Type;
export type FlowIdType = typeof FlowId.Type;

/** `state` is `base` when an older file has no such key, so a v1 audit or manifest still decodes. */
const stateField = StateId.pipe(Schema.withDecodingDefaultKey(Effect.succeed("base" as const)));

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

export const CanonicalViewport = Schema.Struct({
  id: ViewportId,
  width: Schema.Int,
  height: Schema.Int,
  hasTouch: Schema.Boolean,
  isMobile: Schema.Boolean,
  /** The `navigator.platform` the page sees. Rubric 3.0 sets it on every viewport. */
  platform: Schema.optionalKey(Schema.String),
});
export type CanonicalViewportType = typeof CanonicalViewport.Type;

export const CanonicalViewports = Schema.Array(CanonicalViewport).check(
  Schema.isMinLength(9),
  Schema.isMaxLength(9),
);
export type CanonicalViewportsType = typeof CanonicalViewports.Type;

const rubricFields = {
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
  themes: Schema.Array(ThemeId).check(Schema.isMinLength(2), Schema.isMaxLength(2)),
  surfaces: Schema.Array(
    Schema.Struct({
      id: SurfaceId,
      path: Text,
      session: Schema.Literals(["owner", "empty", "library", "none"]),
      hydrated: Schema.Boolean,
      description: Text,
    }),
  ).check(Schema.isMinLength(19), Schema.isMaxLength(19)),
  /** The open-overlay states. Every one is captured on every viewport and theme. */
  states: Schema.Array(
    Schema.Struct({ id: OverlayStateId, surface: SurfaceId, description: Text }),
  ).check(Schema.isMinLength(11), Schema.isMaxLength(11)),
  /** The flows the audit must hold a result for, by viewport and theme. */
  flows: Schema.Array(
    Schema.Struct({
      id: FlowId,
      surface: SurfaceId,
      viewports: Schema.Array(ViewportId).check(Schema.isMinLength(1)),
      themes: Schema.Array(ThemeId).check(Schema.isMinLength(1)),
    }),
  ).check(Schema.isMinLength(1)),
  thresholds: Schema.Struct({
    target: Score,
    convergenceFloor: Score,
    /** Every dimension's consensus mean must reach this. */
    dimensionFloor: Score,
    /** Rubric 3.x: every viewport, and every viewport and dimension, must reach this consensus. */
    viewportFloor: Schema.optionalKey(Score),
    /** The most blocker or major defects, raised by even one reviewer, that a passing round allows. */
    maxBlockerOrMajorDefects: Count,
    deterministicPassRate: Ratio,
    maxAgreedDefects: Count,
    agreedDefectMinReviewers: Schema.Int.check(Schema.isGreaterThanOrEqualTo(2)),
    maxDeterministicRegression: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
    minReviewers: Schema.Int.check(Schema.isGreaterThanOrEqualTo(2)),
    contrast: Schema.Struct({ normalText: Schema.Finite, largeText: Schema.Finite }),
    plumbLinePx: Schema.Finite,
    touchTargetPx: Schema.Finite,
  }),
};

export const Rubric = Schema.Struct({
  ...rubricFields,
  viewports: CanonicalViewports,
});
export type RubricType = typeof Rubric.Type;

/** The on-disk form of the rubric: viewports are either inline or referenced by path. */
export const RubricFile = Schema.Struct({
  ...rubricFields,
  viewports: Schema.optionalKey(CanonicalViewports),
  viewportsRef: Schema.optionalKey(Text),
});

// --- Deterministic audit -----------------------------------------------------------------------

export const SurfaceCheckResult = Schema.Struct({
  surface: SurfaceId,
  state: stateField,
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
      state: stateField,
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

/** One reviewer's score of one display size, across every surface at that size. */
export const ViewportScorecard = Schema.Struct({
  viewport: ViewportId,
  scores: perDimension(Score),
  evidence: perDimension(Text),
  defects: Schema.Array(Defect),
});
export type ViewportScorecardType = typeof ViewportScorecard.Type;

export const CouncilMemberScorecard = Schema.Struct({
  reviewer: Slug,
  model: Text,
  round: Count,
  rubricVersion: Text,
  surfaces: Schema.Array(SurfaceScorecard).check(Schema.isMinLength(1)),
  /** Rubric 3.x: one scorecard for each display size. Older scorecards have none. */
  viewports: Schema.optionalKey(Schema.Array(ViewportScorecard)),
  /** The overlay states this reviewer looked at. It must cover every state in the rubric. */
  viewedStates: Schema.optionalKey(Schema.Array(StateId)),
});
export type CouncilMemberScorecardType = typeof CouncilMemberScorecard.Type;

// --- Council round summary ---------------------------------------------------------------------

const MeanMedian = Schema.Struct({ mean: Score, median: Score });
const Delta = Schema.Finite.check(Schema.isBetween({ minimum: -10, maximum: 10 }));

export const AgreedDefect = Schema.Struct({
  /** Set when reviewers raised the defect on a surface. Absent for a viewport defect. */
  surface: Schema.optionalKey(SurfaceId),
  /** Set when reviewers raised the defect on a display size (rubric 3.x). */
  viewport: Schema.optionalKey(ViewportId),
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
  /** Rubric 3.x: the consensus for each display size. */
  byViewport: Schema.optionalKey(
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
      /** Checks that passed in the previous audit and fail or are missing now. */
      regressions: Count,
      /** Rubric surface, state, viewport and theme cells with no result. */
      missingCells: Schema.optionalKey(Count),
      /** Rubric flow, viewport and theme keys with no result. */
      missingFlows: Schema.optionalKey(Count),
    }),
  ),
  /** Defects of severity blocker or major, even when one reviewer raised them. */
  blockerOrMajorDefects: Schema.optionalKey(Count),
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

export const CanonicalViewportsJson = Schema.fromJsonString(CanonicalViewports);
export const RubricJson = Schema.fromJsonString(Rubric);
export const RubricFileJson = Schema.fromJsonString(RubricFile);
export const MemberScorecardJson = Schema.fromJsonString(CouncilMemberScorecard);
export const RoundSummaryJson = Schema.fromJsonString(CouncilRoundSummary);
export const AuditReportJson = Schema.fromJsonString(DeterministicAuditReport);
export const CaptureManifestJson = Schema.fromJsonString(CaptureManifest);
