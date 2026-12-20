/**
 * Schemas for the published-document eval matrix: baseline document fixtures, one deterministic
 * check result for each fixture, viewport, theme and check, the run report, and the behavioral
 * benchmark contract. This file is independent of the surface rubric in `schema.ts`.
 */
import { Schema } from "effect";
import { ThemeId, ViewportId } from "../schema.ts";

export const DOC_PACK_IDS = ["press", "grid", "studio", "index", "warm-editorial"] as const;
export const DOC_ARCHETYPE_IDS = [
  "article",
  "decision",
  "spec",
  "comparison",
  "portfolio",
  "report",
  "reading",
  "brief",
] as const;
export const DOC_FIXTURE_KINDS = [
  "static-html",
  "pigment-html",
  "markdown-rendered",
  "interactive-viz",
] as const;
export const DOC_CHECK_IDS = [
  "overflow",
  "contrast",
  "touch-targets",
  "safe-bottom",
  "theme-color",
  "console-clean",
] as const;

export const DocPackId = Schema.Literals(DOC_PACK_IDS);
export const DocArchetypeId = Schema.Literals(DOC_ARCHETYPE_IDS);
export const DocFixtureKind = Schema.Literals(DOC_FIXTURE_KINDS);
export const DocCheckId = Schema.Literals(DOC_CHECK_IDS);

export type DocPackIdType = typeof DocPackId.Type;
export type DocArchetypeIdType = typeof DocArchetypeId.Type;

const Text = Schema.String.check(Schema.isNonEmpty());
const Slug = Schema.String.check(Schema.isPattern(/^[a-z0-9]+(?:-[a-z0-9]+)*$/));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Ratio = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

export const DocFixture = Schema.Struct({
  id: Slug,
  title: Text,
  kind: DocFixtureKind,
  pack: DocPackId,
  archetype: DocArchetypeId,
  /** Self-contained HTML: no external assets, so the matrix can run with the network blocked. */
  html: Text,
  notes: Schema.optionalKey(Text),
});
export type DocFixtureType = typeof DocFixture.Type;

export const DocCheckResult = Schema.Struct({
  fixture: Slug,
  pack: DocPackId,
  archetype: DocArchetypeId,
  viewport: ViewportId,
  theme: ThemeId,
  check: DocCheckId,
  pass: Schema.Boolean,
  /** What was measured or what failed, in one short line. */
  detail: Schema.String,
});
export type DocCheckResultType = typeof DocCheckResult.Type;

export const DocAuditSummary = Schema.Struct({
  total: Count,
  passed: Count,
  failed: Count,
  passRate: Ratio,
  failedByCheck: Schema.Record(Schema.String, Count),
});
export type DocAuditSummaryType = typeof DocAuditSummary.Type;

export const DocAuditReport = Schema.Struct({
  runId: Text,
  generatedAt: Text,
  fixtures: Schema.Array(Slug),
  viewports: Schema.Array(ViewportId),
  themes: Schema.Array(ThemeId),
  results: Schema.Array(DocCheckResult),
  summary: DocAuditSummary,
});
export type DocAuditReportType = typeof DocAuditReport.Type;

export const DocAuditReportJson = Schema.fromJsonString(DocAuditReport);

const BehavioralInvariants = Schema.Struct({
  zeroNetworkRequests: Schema.Boolean,
  respectsReducedMotion: Schema.Boolean,
  supportsLightAndDark: Schema.Boolean,
  preservesPageScrollOutsideExplore: Schema.Boolean,
  linksMarksAndTableByStableId: Schema.Boolean,
});

export const BehavioralBenchmarkSpec = Schema.Struct({
  id: Slug,
  title: Text,
  sourceRef: Text,
  maxUncompressedBytes: Count,
  datasetScriptId: Text,
  canvasSelector: Text,
  accessibleFallbackSelector: Text,
  requiredControlSelectors: Schema.Array(Text),
  keyboardBindings: Schema.Array(Text),
  invariants: BehavioralInvariants,
});
export type BehavioralBenchmarkSpecType = typeof BehavioralBenchmarkSpec.Type;

export const decodeDocAuditReport = Schema.decodeUnknownEffect(DocAuditReport);
