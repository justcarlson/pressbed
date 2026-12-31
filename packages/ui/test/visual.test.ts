import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { NodeServices } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Schema, Sink, Stdio, Stream } from "effect";
import { execute } from "../src/cli.ts";
import {
  DEFAULT_VISUAL_VIEWPORTS,
  VisualUnavailableError,
  decodePng,
  parseCssRgb,
  pixelAt,
  resolveVisualViewports,
  rgbContrast,
  rgbDeltaE,
  sampleRectMedian,
  scoreObservations,
  verifyVisualHtml,
  type PageProbeResult,
  type ViewObservation,
} from "../src/visual/index.ts";

const makeChunk = (type: string, data: Uint8Array): Uint8Array => {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < 8 + data.length; i++) {
    crc ^= out[i] ?? 0;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 1) !== 0 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
    }
  }
  view.setUint32(8 + data.length, (crc ^ 0xffffffff) >>> 0);
  return out;
};

const encodeRgbPng = (
  width: number,
  height: number,
  r: number,
  g: number,
  b: number,
): Uint8Array => {
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = new Uint8Array(13);
  const iv = new DataView(ihdr.buffer);
  iv.setUint32(0, width);
  iv.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const stride = width * 3 + 1;
  const raw = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < width; x++) {
      raw[row + 1 + x * 3] = r;
      raw[row + 2 + x * 3] = g;
      raw[row + 3 + x * 3] = b;
    }
  }
  const chunks = [
    sig,
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", deflateSync(raw)),
    makeChunk("IEND", new Uint8Array(0)),
  ];
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
};

const baseProbe = (overrides: Partial<PageProbeResult> = {}): PageProbeResult => ({
  viewport: { width: 1440, height: 900 },
  scrollWidth: 1440,
  clientWidth: 1440,
  bodyBgCss: "rgb(255, 255, 255)",
  marks: [],
  svgTexts: [],
  legends: [],
  controls: [],
  collisions: [],
  textSpacingIssues: [],
  rawMarkdownLeaks: [],
  deckCounterMismatch: null,
  playbackWrapIssues: [],
  droppedCssHints: [],
  streamMobileCrushed: false,
  hiddenVizCount: 0,
  hiddenMarkCount: 0,
  ...overrides,
});

const baseObs = (overrides: Partial<ViewObservation> = {}): ViewObservation => ({
  viewId: "light__desktop",
  engine: "chromium",
  mode: "light",
  isMobile: false,
  probe: baseProbe(),
  png: decodePng(encodeRgbPng(20, 20, 255, 255, 255)),
  themeToggleOk: null,
  ...overrides,
});

const runCli = (args: ReadonlyArray<string>, stdin = "") =>
  Effect.gen(function* () {
    const stdout: Array<string> = [];
    const stderr: Array<string> = [];
    const capture = (target: Array<string>) =>
      Sink.forEach((chunk: string | Uint8Array) =>
        Effect.sync(() => {
          target.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        }),
      );
    const testStdio = Stdio.layerTest({
      args: Effect.succeed(args),
      stdin: Stream.make(new TextEncoder().encode(stdin)),
      stdout: () => capture(stdout),
      stderr: () => capture(stderr),
    });
    const code = yield* execute.pipe(Effect.provide(Layer.merge(NodeServices.layer, testStdio)));
    return { code, stdout: stdout.join(""), stderr: stderr.join("") };
  }).pipe(Effect.orDie);

const decodeErrorJson = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ ok: Schema.Boolean, error: Schema.String })),
);

const decodeUnknownJson = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));

describe("visual viewports", () => {
  it("matches evals/ui/viewports.json across all 9 default viewports including 594x368", () => {
    const jsonPath = resolve(import.meta.dirname, "../../../evals/ui/viewports.json");
    const expected = decodeUnknownJson(readFileSync(jsonPath, "utf8"));
    assert.strictEqual(DEFAULT_VISUAL_VIEWPORTS.length, 9);
    assert.deepStrictEqual(DEFAULT_VISUAL_VIEWPORTS, expected);
    assert.deepStrictEqual(resolveVisualViewports(), DEFAULT_VISUAL_VIEWPORTS);
    assert.deepStrictEqual(resolveVisualViewports("all"), DEFAULT_VISUAL_VIEWPORTS);
    const folded = DEFAULT_VISUAL_VIEWPORTS.find((vp) => vp.id === "folded-landscape");
    assert.deepStrictEqual(folded, {
      id: "folded-landscape",
      width: 594,
      height: 368,
      hasTouch: true,
      isMobile: true,
      platform: "iPhone",
    });
  });

  it("resolves comma subsets, deduplicates, and parses custom WxH specs", () => {
    const subset = resolveVisualViewports("desktop, folded-landscape, mobile, desktop");
    assert.deepStrictEqual(
      subset.map((v) => `${v.id}:${v.width}x${v.height}`),
      ["desktop:1440x900", "folded-landscape:594x368", "mobile:390x844"],
    );
    const custom = resolveVisualViewports("800x600,400x700");
    assert.deepStrictEqual(
      custom.map((v) => ({ id: v.id, w: v.width, h: v.height, isMobile: v.isMobile })),
      [
        { id: "800x600", w: 800, h: 600, isMobile: false },
        { id: "400x700", w: 400, h: 700, isMobile: true },
      ],
    );
  });

  it("rejects invalid viewport names and malformed specs", () => {
    assert.throws(() => resolveVisualViewports("unknown-device"));
    assert.throws(() => resolveVisualViewports("desktop,,mobile"));
    assert.throws(() => resolveVisualViewports("0x600"));
    assert.throws(() => resolveVisualViewports("800xabc"));
  });
});

describe("visual png decoder and color math", () => {
  it("decodes solid RGB PNGs and computes contrast and deltaE", () => {
    const decoded = decodePng(encodeRgbPng(16, 12, 32, 64, 128));
    assert.strictEqual(decoded.width, 16);
    assert.strictEqual(decoded.height, 12);
    assert.deepStrictEqual(pixelAt(decoded, 4, 4), [32, 64, 128]);
    assert.deepStrictEqual(sampleRectMedian(decoded, 0, 0, 16, 12), [32, 64, 128]);
    assert.deepStrictEqual(parseCssRgb("rgb(12, 34, 56)"), [12, 34, 56]);
    assert.isAbove(rgbContrast([0, 0, 0], [255, 255, 255]), 20);
    assert.isAbove(rgbDeltaE([0, 0, 0], [255, 255, 255]), 0.9);
    const bad = decodePng(new Uint8Array([1, 2, 3, 4]));
    assert.strictEqual(bad.width, 0);
    assert.strictEqual(bad.height, 0);
  });
});

describe("visual scoring", () => {
  it("scores a clean view as 1.0 when repo-internal extras are omitted", () => {
    const score = scoreObservations([baseObs()]);
    assert.strictEqual(score.defect_count, 0);
    assert.strictEqual(score.pixel_visibility_score, 1);
    assert.strictEqual(score.layout_alignment_score, 1);
    assert.strictEqual(score.control_craft_score, 1);
    assert.strictEqual(score.overall_score, 1);
  });

  it("includes repo-internal extras only when explicitly false", () => {
    const score = scoreObservations([baseObs()], {
      serverPreservesNewerStamp: false,
      uiVersionBumped: false,
      lintCatchesRawBackticks: false,
    });
    assert.deepStrictEqual(
      score.defects.map((d) => d.code),
      ["server-downgrade-clobber", "ui-version-unbumped", "lint-misses-raw-backticks"],
    );
  });

  it("flags horizontal overflow, hidden visualizations, and low-contrast SVG text", () => {
    const score = scoreObservations([
      baseObs({
        probe: baseProbe({
          scrollWidth: 2000,
          clientWidth: 1440,
          hiddenVizCount: 1,
          svgTexts: [
            {
              text: "Faint",
              fillAttr: "#eeeeee",
              computedFill: "rgb(238, 238, 238)",
              box: { x: 1, y: 1, width: 10, height: 10 },
              effectiveFontPx: 12,
              parentTileBox: null,
              clippedByContainer: false,
              usesUnsupportedContrastColor: false,
            },
          ],
        }),
      }),
    ]);
    const codes = score.defects.map((d) => d.code);
    assert.include(codes, "horizontal-overflow");
    assert.include(codes, "hidden-viz-plot");
    assert.include(codes, "low-contrast-svg-text");
    assert.isBelow(score.pixel_visibility_score, 1);
    assert.isBelow(score.layout_alignment_score, 1);
    assert.isBelow(score.overall_score, 1);
  });
});

describe("visual unavailable handling", () => {
  it.effect("rejects with VisualUnavailableError when Chromium executable is missing", () =>
    Effect.promise(async () => {
      let caught: unknown;
      // oxlint-disable-next-line executor/no-try-catch-or-throw -- assert rejected tagged error
      try {
        await verifyVisualHtml("<!doctype html><html><body>ok</body></html>", {
          executablePath: "/nonexistent/pressbed-missing-chromium",
          viewports: resolveVisualViewports("desktop"),
          themes: ["light"],
        });
      } catch (err) {
        caught = err;
      }
      assert.instanceOf(caught, VisualUnavailableError);
      assert.include(caught.message, "playwright-core");
      assert.include(caught.message, "PRESSBED_CHROMIUM");
    }),
  );

  it.effect("exits 2 with stderr guidance on missing Chromium in pressbed-ui visual", () =>
    Effect.gen(function* () {
      const prev = process.env["PRESSBED_CHROMIUM"];
      process.env["PRESSBED_CHROMIUM"] = "/nonexistent/pressbed-missing-chromium";
      const res = yield* runCli(
        ["visual", "-", "--json", "--viewports", "desktop", "--themes", "light"],
        "<!doctype html><html><body>ok</body></html>",
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            if (prev === undefined) delete process.env["PRESSBED_CHROMIUM"];
            else process.env["PRESSBED_CHROMIUM"] = prev;
          }),
        ),
      );
      assert.strictEqual(res.code, 2);
      assert.include(res.stderr, "PRESSBED_CHROMIUM");
      const parsed = decodeErrorJson(res.stdout);
      assert.strictEqual(parsed.ok, false);
      assert.include(parsed.error, "playwright-core");
    }),
  );

  it.effect("exits 2 on invalid --viewports or --themes flags", () =>
    Effect.gen(function* () {
      const badVp = yield* runCli(["visual", "-", "--viewports", "not-a-viewport"], "<html/>");
      assert.strictEqual(badVp.code, 2);
      assert.include(badVp.stderr, "unknown viewport");

      const badTheme = yield* runCli(["visual", "-", "--themes", "sepia"], "<html/>");
      assert.strictEqual(badTheme.code, 2);
      assert.include(badTheme.stderr, "unknown theme");
    }),
  );

  it.effect(
    "terminates cleanly with exit 2 when --out-dir is blocked by a file (no leaked HTTP server)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dir = yield* fs.makeTempDirectoryScoped({ prefix: "pb-visual-outdir-" });
          const blockingFile = join(dir, "existing-file.html");
          writeFileSync(blockingFile, "<!doctype html><html><body>file</body></html>");
          const binPath = resolve(import.meta.dirname, "../src/bin.ts");
          const res = spawnSync(
            process.execPath,
            [
              binPath,
              "visual",
              "-",
              "--json",
              "--viewports",
              "desktop",
              "--themes",
              "light",
              "--out-dir",
              blockingFile,
            ],
            {
              input: "<!doctype html><html><body>ok</body></html>",
              encoding: "utf8",
              timeout: 10_000,
            },
          );
          assert.isNull(res.signal, `subprocess hung/killed: ${res.stderr}`);
          assert.strictEqual(res.status, 2, res.stderr);
          assert.include(res.stderr, "EEXIST");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    15_000,
  );
});
