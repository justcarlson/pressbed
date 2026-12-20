/**
 * Advisory rolling 20-document diversity metric. Compares recent published documents by OKLab
 * color, typography, column geometry and opening structure so repeated compositions show up for
 * review. The report is advisory only: it never blocks an individual upload.
 */
import { Schema } from "effect";
import { hexToOklab } from "@pressbed/ui/color/solve";

export const DocumentFingerprintSchema = Schema.Struct({
  draftId: Schema.String,
  revisionId: Schema.optionalKey(Schema.String),
  seriesId: Schema.optionalKey(Schema.String),
  /** ISO timestamp of publication. */
  publishedAt: Schema.String,
  pack: Schema.String,
  archetype: Schema.String,
  backgroundHex: Schema.String,
  accentHex: Schema.String,
  fontFamily: Schema.String,
  openingKind: Schema.String,
  columnGeometry: Schema.String,
});
export type DocumentFingerprint = typeof DocumentFingerprintSchema.Type;

export const DiversityReportSchema = Schema.Struct({
  /** Always true: repetition flags are for review and never block uploads. */
  advisory: Schema.Literal(true),
  windowSize: Schema.Int,
  /** Sampled documents after revision and series deduplication. */
  sampleCount: Schema.Int,
  uniquePacks: Schema.Int,
  uniqueArchetypes: Schema.Int,
  uniquePairings: Schema.Int,
  meanOklchBgDistance: Schema.Finite,
  meanOklchAccentDistance: Schema.Finite,
  dominantPackShare: Schema.Finite,
  dominantOpeningShare: Schema.Finite,
  dominantFontShare: Schema.Finite,
  dominantGeometryShare: Schema.Finite,
  /** Composite diversity score from 0 (one repeated composition) to 1 (fully varied). */
  score: Schema.Finite,
  flagged: Schema.Boolean,
  reasons: Schema.Array(Schema.String),
});
export type DiversityReport = typeof DiversityReportSchema.Type;

export const DEFAULT_DIVERSITY_WINDOW = 20;

export const ADVISORY_MIN_SAMPLE = 5;
export const ADVISORY_PACK_SHARE_THRESHOLD = 0.75;
export const ADVISORY_OPENING_SHARE_THRESHOLD = 0.8;
export const ADVISORY_FONT_SHARE_THRESHOLD = 0.85;
export const ADVISORY_GEOMETRY_SHARE_THRESHOLD = 0.85;
export const ADVISORY_MIN_BG_DISTANCE = 0.03;

const COLOR_DISTANCE_TARGET_BG = 0.1;
const COLOR_DISTANCE_TARGET_ACCENT = 0.12;

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value));

const publishedAtMs = (value: string): number => {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
};

/**
 * Pick the rolling window: newest-first by `publishedAt`, latest revision for each `draftId`,
 * each `seriesId` counted once (its latest document), then at most `windowSize` documents.
 */
export const selectDiversityWindow = (
  docs: ReadonlyArray<DocumentFingerprint>,
  windowSize: number = DEFAULT_DIVERSITY_WINDOW,
): ReadonlyArray<DocumentFingerprint> => {
  const limit = Math.max(0, Math.floor(windowSize));
  if (limit === 0) return [];
  const sorted = [...docs].sort((a, b) => {
    const byTime = publishedAtMs(b.publishedAt) - publishedAtMs(a.publishedAt);
    return byTime !== 0 ? byTime : b.publishedAt.localeCompare(a.publishedAt);
  });
  const seenDrafts = new Set<string>();
  const seenSeries = new Set<string>();
  const selected: DocumentFingerprint[] = [];
  for (const doc of sorted) {
    if (selected.length >= limit) break;
    if (seenDrafts.has(doc.draftId)) continue;
    seenDrafts.add(doc.draftId);
    if (doc.seriesId !== undefined) {
      if (seenSeries.has(doc.seriesId)) continue;
      seenSeries.add(doc.seriesId);
    }
    selected.push(doc);
  }
  return selected;
};

const oklabDistance = (a: string, b: string): number => {
  const [l1, a1, b1] = hexToOklab(a);
  const [l2, a2, b2] = hexToOklab(b);
  const distance = Math.hypot(l1 - l2, a1 - a2, b1 - b2);
  return Number.isFinite(distance) ? distance : 0;
};

const meanPairwiseDistance = (
  docs: ReadonlyArray<DocumentFingerprint>,
  color: (doc: DocumentFingerprint) => string,
): number => {
  if (docs.length < 2) return 0;
  let sum = 0;
  let pairs = 0;
  for (let i = 0; i < docs.length; i++) {
    const left = docs[i];
    if (left === undefined) continue;
    for (let j = i + 1; j < docs.length; j++) {
      const right = docs[j];
      if (right === undefined) continue;
      sum += oklabDistance(color(left), color(right));
      pairs += 1;
    }
  }
  return pairs === 0 ? 0 : sum / pairs;
};

interface DominantValue {
  readonly value: string;
  readonly share: number;
  readonly count: number;
}

const dominantValue = (values: ReadonlyArray<string>): DominantValue => {
  if (values.length === 0) return { value: "", share: 0, count: 0 };
  const counts = new Map<string, number>();
  let bestValue = "";
  let bestCount = 0;
  for (const value of values) {
    const next = (counts.get(value) ?? 0) + 1;
    counts.set(value, next);
    if (next > bestCount) {
      bestCount = next;
      bestValue = value;
    }
  }
  return { value: bestValue, share: bestCount / values.length, count: bestCount };
};

/** Evenness in 0..1: 0 when every value is the same, 1 when every document has its own. */
const shareEvenness = (share: number, sampleCount: number): number => {
  if (sampleCount <= 1) return 0;
  return clamp01((1 - share) / (1 - 1 / sampleCount));
};

const percent = (share: number): string => `${Math.round(share * 100)}%`;

/**
 * Evaluate the advisory rolling diversity of recent documents. Never blocks an upload; the
 * caller decides what to do with `flagged` and `reasons`.
 */
export const evaluateRollingDiversity = (
  docs: ReadonlyArray<DocumentFingerprint>,
  windowSize: number = DEFAULT_DIVERSITY_WINDOW,
): DiversityReport => {
  const sample = selectDiversityWindow(docs, windowSize);
  const sampleCount = sample.length;
  const base = {
    advisory: true as const,
    windowSize,
    sampleCount,
  };

  if (sampleCount === 0) {
    return {
      ...base,
      uniquePacks: 0,
      uniqueArchetypes: 0,
      uniquePairings: 0,
      meanOklchBgDistance: 0,
      meanOklchAccentDistance: 0,
      dominantPackShare: 0,
      dominantOpeningShare: 0,
      dominantFontShare: 0,
      dominantGeometryShare: 0,
      score: 0,
      flagged: false,
      reasons: ["No documents in the rolling window."],
    };
  }

  const packs = sample.map((doc) => doc.pack);
  const archetypes = sample.map((doc) => doc.archetype);
  const openings = sample.map((doc) => doc.openingKind);
  const fonts = sample.map((doc) => doc.fontFamily);
  const geometries = sample.map((doc) => doc.columnGeometry);
  const pairings = sample.map((doc) => `${doc.pack}/${doc.archetype}`);

  const uniquePacks = new Set(packs).size;
  const uniqueArchetypes = new Set(archetypes).size;
  const uniquePairings = new Set(pairings).size;

  const meanOklchBgDistance = meanPairwiseDistance(sample, (doc) => doc.backgroundHex);
  const meanOklchAccentDistance = meanPairwiseDistance(sample, (doc) => doc.accentHex);

  const dominantPack = dominantValue(packs);
  const dominantOpening = dominantValue(openings);
  const dominantFont = dominantValue(fonts);
  const dominantGeometry = dominantValue(geometries);

  const colorScore =
    (clamp01(meanOklchBgDistance / COLOR_DISTANCE_TARGET_BG) +
      clamp01(meanOklchAccentDistance / COLOR_DISTANCE_TARGET_ACCENT)) /
    2;
  const score = clamp01(
    (shareEvenness(dominantPack.share, sampleCount) +
      shareEvenness(dominantOpening.share, sampleCount) +
      shareEvenness(dominantFont.share, sampleCount) +
      shareEvenness(dominantGeometry.share, sampleCount) +
      2 * colorScore) /
      6,
  );

  const reasons: string[] = [];
  if (sampleCount >= ADVISORY_MIN_SAMPLE) {
    if (dominantPack.share >= ADVISORY_PACK_SHARE_THRESHOLD) {
      reasons.push(
        `Pack concentration: "${dominantPack.value}" covers ${percent(dominantPack.share)} of the last ${sampleCount} documents (advisory limit ${percent(ADVISORY_PACK_SHARE_THRESHOLD)}).`,
      );
    }
    if (dominantOpening.share >= ADVISORY_OPENING_SHARE_THRESHOLD) {
      reasons.push(
        `Opening repetition: "${dominantOpening.value}" opens ${percent(dominantOpening.share)} of the last ${sampleCount} documents (advisory limit ${percent(ADVISORY_OPENING_SHARE_THRESHOLD)}).`,
      );
    }
    if (dominantFont.share >= ADVISORY_FONT_SHARE_THRESHOLD) {
      reasons.push(
        `Typography repetition: "${dominantFont.value}" sets ${percent(dominantFont.share)} of the last ${sampleCount} documents (advisory limit ${percent(ADVISORY_FONT_SHARE_THRESHOLD)}).`,
      );
    }
    if (dominantGeometry.share >= ADVISORY_GEOMETRY_SHARE_THRESHOLD) {
      reasons.push(
        `Geometry repetition: "${dominantGeometry.value}" frames ${percent(dominantGeometry.share)} of the last ${sampleCount} documents (advisory limit ${percent(ADVISORY_GEOMETRY_SHARE_THRESHOLD)}).`,
      );
    }
    if (meanOklchBgDistance < ADVISORY_MIN_BG_DISTANCE) {
      reasons.push(
        `Background color repetition: mean OKLab distance is ${meanOklchBgDistance.toFixed(3)} across the last ${sampleCount} documents (advisory minimum ${ADVISORY_MIN_BG_DISTANCE.toFixed(3)}).`,
      );
    }
  }

  return {
    ...base,
    uniquePacks,
    uniqueArchetypes,
    uniquePairings,
    meanOklchBgDistance,
    meanOklchAccentDistance,
    dominantPackShare: dominantPack.share,
    dominantOpeningShare: dominantOpening.share,
    dominantFontShare: dominantFont.share,
    dominantGeometryShare: dominantGeometry.share,
    score,
    flagged: reasons.length > 0,
    reasons,
  };
};
