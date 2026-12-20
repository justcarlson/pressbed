import { assert, describe, it } from "@effect/vitest";
import { Schema } from "effect";
import {
  ContactSheetTileSchema,
  renderGrayscaleContactSheetHtml,
} from "../src/docs-matrix/contact-sheet.ts";
import type { ContactSheetTile } from "../src/docs-matrix/contact-sheet.ts";
import {
  DiversityReportSchema,
  evaluateRollingDiversity,
  selectDiversityWindow,
} from "../src/diversity/index.ts";
import type { DocumentFingerprint } from "../src/diversity/index.ts";

const decodeReport = Schema.decodeUnknownSync(DiversityReportSchema);
const decodeTile = Schema.decodeUnknownSync(ContactSheetTileSchema);

const fingerprint = (
  index: number,
  overrides: Partial<DocumentFingerprint> = {},
): DocumentFingerprint => ({
  draftId: `draft-${index}`,
  publishedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
  pack: "press",
  archetype: "article",
  backgroundHex: "#faf9f6",
  accentHex: "#9e2a2b",
  fontFamily: "serif",
  openingKind: "folio-essay",
  columnGeometry: "single-measure",
  ...overrides,
});

const PACKS = ["press", "grid", "studio", "index"] as const;
const ARCHETYPES = ["article", "decision", "spec"] as const;
const BACKGROUNDS = [
  "#faf9f6",
  "#151412",
  "#ffffff",
  "#0a0a0a",
  "#f3efe6",
  "#12131a",
  "#f4f1ea",
  "#101214",
  "#fbf1c7",
  "#282828",
  "#eceff4",
  "#2e3440",
] as const;
const ACCENTS = [
  "#9e2a2b",
  "#1d4ed8",
  "#c2410c",
  "#0f766e",
  "#7c3aed",
  "#b45309",
  "#be123c",
  "#2563eb",
  "#15803d",
  "#a21caf",
  "#0e7490",
  "#ca8a04",
] as const;
const FONTS = ["serif", "sans", "grotesk-mono", "display-serif"] as const;
const OPENINGS = [
  "folio-essay",
  "cover-control",
  "toc-spec",
  "matrix-head",
  "specimen-hero",
  "finding-lead",
] as const;
const GEOMETRIES = [
  "single-measure",
  "two-col-open",
  "rail-content",
  "matrix",
  "gallery",
  "evidence-grid",
] as const;

const healthyDocs = (): ReadonlyArray<DocumentFingerprint> =>
  Array.from({ length: 12 }, (_, index) =>
    fingerprint(index, {
      draftId: `healthy-${index}`,
      pack: PACKS[index % PACKS.length] ?? "press",
      archetype: ARCHETYPES[Math.floor(index / PACKS.length)] ?? "article",
      backgroundHex: BACKGROUNDS[index] ?? "#ffffff",
      accentHex: ACCENTS[index] ?? "#1d4ed8",
      fontFamily: FONTS[index % FONTS.length] ?? "serif",
      openingKind: OPENINGS[index % OPENINGS.length] ?? "folio-essay",
      columnGeometry: GEOMETRIES[index % GEOMETRIES.length] ?? "single-measure",
    }),
  );

describe("rolling document diversity", () => {
  it("flags a monoculture as advisory with clear reasons", () => {
    const docs = Array.from({ length: 20 }, (_, index) =>
      fingerprint(index, {
        fontFamily: "serif",
        openingKind: "folio-essay",
        columnGeometry: "single-measure",
      }),
    );
    const report = evaluateRollingDiversity(docs);
    assert.strictEqual(report.advisory, true);
    assert.strictEqual(report.windowSize, 20);
    assert.strictEqual(report.sampleCount, 20);
    assert.strictEqual(report.uniquePacks, 1);
    assert.strictEqual(report.uniqueArchetypes, 1);
    assert.strictEqual(report.uniquePairings, 1);
    assert.strictEqual(report.flagged, true);
    assert.strictEqual(report.dominantPackShare, 1);
    assert.strictEqual(report.dominantOpeningShare, 1);
    assert.strictEqual(report.dominantFontShare, 1);
    assert.strictEqual(report.dominantGeometryShare, 1);
    assert.strictEqual(report.meanOklchBgDistance, 0);
    assert.strictEqual(report.score, 0);
    assert.isTrue(report.reasons.length >= 3);
    const text = report.reasons.join(" ");
    assert.include(text, "Pack concentration");
    assert.include(text, "Opening repetition");
    assert.include(text, "Background color repetition");
    const decoded = decodeReport(report);
    assert.strictEqual(decoded.advisory, true);
    assert.strictEqual(decoded.flagged, true);
  });

  it("passes a healthy twelve-pairing distribution across four packs", () => {
    const report = evaluateRollingDiversity(healthyDocs());
    assert.strictEqual(report.advisory, true);
    assert.strictEqual(report.sampleCount, 12);
    assert.strictEqual(report.uniquePacks, 4);
    assert.strictEqual(report.uniqueArchetypes, 3);
    assert.strictEqual(report.uniquePairings, 12);
    assert.strictEqual(report.flagged, false);
    assert.deepStrictEqual(report.reasons, []);
    assert.isTrue(report.meanOklchBgDistance > 0.03);
    assert.isTrue(report.meanOklchBgDistance > 0.1);
    assert.isTrue(report.meanOklchAccentDistance > 0.03);
    assert.isTrue(report.score > 0.75);
    assert.isTrue(report.score <= 1);
    assert.isTrue(report.dominantPackShare <= 0.25);
    assert.isTrue(report.dominantOpeningShare <= 0.2);
    assert.isTrue(report.dominantFontShare <= 0.25);
    assert.isTrue(report.dominantGeometryShare <= 0.2);
    const decoded = decodeReport(report);
    assert.strictEqual(decoded.uniquePairings, 12);
  });

  it("counts a repeated draftId once and keeps its latest revision", () => {
    const docs: ReadonlyArray<DocumentFingerprint> = [
      fingerprint(1, {
        draftId: "shared-draft",
        revisionId: "rev-1",
        publishedAt: "2026-01-01T00:00:00.000Z",
        backgroundHex: "#faf9f6",
      }),
      fingerprint(2, {
        draftId: "shared-draft",
        revisionId: "rev-2",
        publishedAt: "2026-01-03T00:00:00.000Z",
        backgroundHex: "#151412",
      }),
      fingerprint(3, { draftId: "other-a", publishedAt: "2026-01-02T00:00:00.000Z" }),
      fingerprint(4, { draftId: "other-b", publishedAt: "2026-01-04T00:00:00.000Z" }),
    ];
    const window = selectDiversityWindow(docs);
    assert.strictEqual(window.length, 3);
    assert.strictEqual(window.find((doc) => doc.draftId === "shared-draft")?.revisionId, "rev-2");
    const report = evaluateRollingDiversity(docs);
    assert.strictEqual(report.sampleCount, 3);
    // The latest dark revision is kept, not the older cream one.
    assert.isTrue(report.meanOklchBgDistance > 0.1);
  });

  it("counts each declared seriesId once using its latest document", () => {
    const docs: ReadonlyArray<DocumentFingerprint> = [
      fingerprint(1, {
        draftId: "series-old",
        seriesId: "series-a",
        publishedAt: "2026-01-01T00:00:00.000Z",
      }),
      fingerprint(2, {
        draftId: "series-new",
        seriesId: "series-a",
        publishedAt: "2026-01-05T00:00:00.000Z",
        pack: "grid",
      }),
      fingerprint(3, {
        draftId: "series-mid",
        seriesId: "series-a",
        publishedAt: "2026-01-03T00:00:00.000Z",
      }),
      fingerprint(4, { draftId: "standalone", publishedAt: "2026-01-04T00:00:00.000Z" }),
      fingerprint(5, {
        draftId: "other-series",
        seriesId: "series-b",
        publishedAt: "2026-01-02T00:00:00.000Z",
      }),
    ];
    const window = selectDiversityWindow(docs);
    assert.strictEqual(window.length, 3);
    assert.strictEqual(window[0]?.draftId, "series-new");
    assert.strictEqual(window.filter((doc) => doc.seriesId === "series-a").length, 1);
    const report = evaluateRollingDiversity(docs);
    assert.strictEqual(report.sampleCount, 3);
    assert.strictEqual(report.uniquePacks, 2);
  });

  it("limits the window to the newest documents", () => {
    const docs = Array.from({ length: 25 }, (_, index) =>
      fingerprint(index, {
        draftId: `window-${index}`,
        publishedAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
      }),
    );
    const report = evaluateRollingDiversity(docs);
    assert.strictEqual(report.windowSize, 20);
    assert.strictEqual(report.sampleCount, 20);
    const small = evaluateRollingDiversity(docs, 7);
    assert.strictEqual(small.windowSize, 7);
    assert.strictEqual(small.sampleCount, 7);
  });

  it("returns an empty advisory report for no documents", () => {
    const report = evaluateRollingDiversity([]);
    assert.strictEqual(report.advisory, true);
    assert.strictEqual(report.sampleCount, 0);
    assert.strictEqual(report.flagged, false);
    assert.strictEqual(report.score, 0);
    decodeReport(report);
  });
});

const baseTile = (overrides: Partial<ContactSheetTile> = {}): ContactSheetTile =>
  decodeTile({
    id: "press-article-desktop-light",
    pack: "press",
    archetype: "article",
    viewport: "desktop",
    theme: "light",
    dataUri: "data:image/png;base64,AAAA",
    label: "Press article at desktop",
    pass: true,
    ...overrides,
  });

describe("grayscale contact sheet", () => {
  it("renders a self-contained grayscale page grouped by desktop and folded widths", () => {
    const html = renderGrayscaleContactSheetHtml({
      title: "Rolling diversity review",
      generatedAt: "2026-12-20T12:00:00.000Z",
      tiles: [
        baseTile(),
        baseTile({
          id: "grid-decision-folded-dark",
          pack: "grid",
          archetype: "decision",
          viewport: "folded-portrait",
          theme: "dark",
          label: "Grid decision folded",
          pass: false,
        }),
        baseTile({
          id: "index-spec-mobile-light",
          pack: "index",
          archetype: "spec",
          viewport: "mobile",
          theme: "light",
          label: "Index spec phone",
          pass: true,
        }),
      ],
    });
    assert.include(html, "grayscale(100%)");
    assert.include(html, "Rolling diversity review");
    assert.include(html, "2026-12-20T12:00:00.000Z");
    assert.include(html, "Desktop and wide widths (1)");
    assert.include(html, "Folded and phone widths (2)");
    assert.include(html, "Press article at desktop");
    assert.include(html, "Grid decision folded");
    assert.include(html, "Index spec phone");
    assert.include(html, 'class="badge pass"');
    assert.include(html, 'class="badge fail"');
    assert.include(html, 'data-tile="grid-decision-folded-dark"');
    assert.include(html, "data:image/png;base64,AAAA");
    assert.notInclude(html, "http://");
    assert.notInclude(html, "https://");
    assert.notInclude(html, "<link");
    assert.notInclude(html, "<script");
  });

  it("escapes labels, titles and image sources safely", () => {
    const html = renderGrayscaleContactSheetHtml({
      title: '<script>alert("x")</script> & review',
      generatedAt: "2026-12-20T12:00:00.000Z",
      tiles: [
        baseTile({
          label: '<img src=x onerror="alert(1)"> & "quotes"',
          dataUri: 'data:image/png;base64,AAAA" onerror="alert(1)',
        }),
      ],
    });
    assert.include(html, "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; review");
    assert.include(html, "&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; &quot;quotes&quot;");
    assert.include(html, "data:image/png;base64,AAAA&quot; onerror=&quot;alert(1)");
    assert.notInclude(html, "<script>alert");
    assert.notInclude(html, "<img src=x");
    assert.notInclude(html, 'onerror="alert(1)"');
  });

  it("renders local image paths without external URLs and handles an empty sheet", () => {
    const html = renderGrayscaleContactSheetHtml({
      title: "Local paths",
      generatedAt: "2026-12-20T12:00:00.000Z",
      tiles: [
        decodeTile({
          id: "press-article-local",
          pack: "press",
          archetype: "article",
          viewport: "desktop",
          theme: "light",
          imagePath: "../captures/press-article.png",
          label: "Press article local capture",
          pass: true,
        }),
      ],
    });
    assert.include(html, 'src="../captures/press-article.png"');
    assert.notInclude(html, "http://");
    assert.notInclude(html, "https://");

    const empty = renderGrayscaleContactSheetHtml({
      title: "Empty sheet",
      generatedAt: "2026-12-20T12:00:00.000Z",
      tiles: [],
    });
    assert.include(empty, "No captures in this sheet.");
    assert.include(empty, "grayscale(100%)");
  });
});
