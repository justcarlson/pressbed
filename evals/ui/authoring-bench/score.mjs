#!/usr/bin/env node
/**
 * Deterministic scorer and aggregator for the Pressbed 6-brief authored-HTML benchmark.
 *
 * Usage:
 *   node evals/ui/authoring-bench/score.mjs \
 *     --arm arm0=/path/to/arm0 \
 *     --arm arm1=/path/to/arm1 \
 *     [--arm-bin arm0=/path/to/baseline-pressbed.mjs] \
 *     [--bin ./npm/bin/pressbed.mjs] \
 *     [--briefs evals/ui/authoring-bench/briefs.json] \
 *     [--viewports evals/ui/viewports.json] \
 *     [--rubric-scores /path/to/rubric-scores.json] \
 *     [--out-dir /path/to/results] \
 *     [--visual-mode auto|cli|fallback] \
 *     [--save-screenshots] \
 *     [--skip-visual]
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { decodePng } from "../../../packages/evals-ui/src/verify-engine/png.ts";
import { probePageInBrowser } from "../../../packages/evals-ui/src/verify-engine/probe.ts";
import { scoreObservations } from "../../../packages/evals-ui/src/verify-engine/score.ts";
import {
  DEFAULT_VISUAL_VIEWPORTS,
  resolveVisualViewports,
} from "../../../packages/ui/src/visual/viewports.ts";

const CHROMIUM_NAMES = ["chromium", "chromium-browser", "google-chrome"];

const findChromium = () => {
  const configured = process.env.PRESSBED_CHROMIUM;
  if (configured && configured.length > 0) return configured;
  for (const name of CHROMIUM_NAMES) {
    const found = spawnSync("which", [name], { encoding: "utf8" });
    const bin = found.status === 0 ? (found.stdout ?? "").trim() : "";
    if (bin.length > 0) return bin;
  }
  return "/usr/bin/chromium";
};

const BENCH_DIR = import.meta.dirname;
const REPO_ROOT = resolve(BENCH_DIR, "../../..");
const DEFAULT_BIN = join(REPO_ROOT, "npm/bin/pressbed.mjs");
const DEFAULT_BRIEFS = join(BENCH_DIR, "briefs.json");
const DEFAULT_VIEWPORTS = join(REPO_ROOT, "evals/ui/viewports.json");
const DEFAULT_OUT_DIR = join(BENCH_DIR, "results");
const CRAFT_FLOOR = 9.5;
const MODES = ["light", "dark"];

const round2 = (n) => Math.round(n * 100) / 100;
const round4 = (n) => Math.round(n * 10000) / 10000;

const isFiniteNumber = (v) => typeof v === "number" && Number.isFinite(v);

/** Linear-interpolated percentile (matches numpy/R default `linear` method). */
export const percentile = (values, p) => {
  const nums = values.filter(isFiniteNumber).toSorted((a, b) => a - b);
  if (nums.length === 0) return null;
  if (nums.length === 1) return round2(nums[0]);
  const rank = (Math.max(0, Math.min(100, p)) / 100) * (nums.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  const weight = rank - lo;
  return round2(nums[lo] + (nums[hi] - nums[lo]) * weight);
};

export const mean = (values) => {
  const nums = values.filter(isFiniteNumber);
  if (nums.length === 0) return null;
  return round4(nums.reduce((acc, v) => acc + v, 0) / nums.length);
};

const sum = (values) => {
  const nums = values.filter(isFiniteNumber);
  if (nums.length === 0) return 0;
  return nums.reduce((acc, v) => acc + v, 0);
};

const uniqueStrings = (values) => [
  ...new Set(values.filter((v) => typeof v === "string" && v.trim().length > 0)),
];

const readJson = (filePath) => JSON.parse(readFileSync(filePath, "utf8"));

const parseKeyValue = (raw, flagName) => {
  const idx = raw.indexOf("=");
  if (idx <= 0 || idx === raw.length - 1) {
    throw new Error(`${flagName} expects NAME=PATH, got "${raw}"`);
  }
  return [raw.slice(0, idx).trim(), resolve(raw.slice(idx + 1).trim())];
};

const parseArgs = (argv) => {
  const opts = {
    arms: new Map(),
    armBins: new Map(),
    armsDir: undefined,
    bin: DEFAULT_BIN,
    briefsPath: DEFAULT_BRIEFS,
    viewportsPath: DEFAULT_VIEWPORTS,
    rubricScoresPath: undefined,
    outDir: DEFAULT_OUT_DIR,
    visualMode: "auto",
    saveScreenshots: false,
    skipVisual: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--arm") {
      const [name, dir] = parseKeyValue(argv[++i] ?? "", "--arm");
      opts.arms.set(name, dir);
    } else if (arg === "--arm-bin") {
      const [name, binPath] = parseKeyValue(argv[++i] ?? "", "--arm-bin");
      opts.armBins.set(name, binPath);
    } else if (arg === "--arms-dir") {
      opts.armsDir = resolve(argv[++i] ?? "");
    } else if (arg === "--bin") {
      opts.bin = resolve(argv[++i] ?? "");
    } else if (arg === "--briefs") {
      opts.briefsPath = resolve(argv[++i] ?? "");
    } else if (arg === "--viewports") {
      opts.viewportsPath = resolve(argv[++i] ?? "");
    } else if (arg === "--rubric-scores") {
      opts.rubricScoresPath = resolve(argv[++i] ?? "");
    } else if (arg === "--out-dir") {
      opts.outDir = resolve(argv[++i] ?? "");
    } else if (arg === "--visual-mode") {
      opts.visualMode = argv[++i] ?? "";
    } else if (arg === "--save-screenshots") {
      opts.saveScreenshots = true;
    } else if (arg === "--skip-visual") {
      opts.skipVisual = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!["auto", "cli", "fallback"].includes(opts.visualMode)) {
    throw new Error(`Invalid --visual-mode "${opts.visualMode}". Use auto, cli, or fallback.`);
  }
  if (opts.armsDir) {
    for (const entry of readdirSync(opts.armsDir).toSorted()) {
      const full = join(opts.armsDir, entry);
      if (statSync(full).isDirectory() && !opts.arms.has(entry)) {
        opts.arms.set(entry, full);
      }
    }
  }
  return opts;
};

const usageText = () => `Usage: node evals/ui/authoring-bench/score.mjs [options]

Options:
  --arm NAME=DIR          Arm directory containing <brief-id>.html and .meta.json (repeatable)
  --arms-dir DIR          Auto-discover arm subdirectories inside DIR
  --bin PATH              Default pressbed CLI script/binary (default: ./npm/bin/pressbed.mjs)
  --arm-bin NAME=PATH     Override pressbed CLI binary for one arm
  --briefs PATH           Briefs manifest (default: evals/ui/authoring-bench/briefs.json)
  --viewports PATH        Viewports JSON (default: evals/ui/viewports.json)
  --rubric-scores PATH    Optional unblinded rubric-scores.json from blind.mjs unblind
  --out-dir PATH          Output directory for summary.json & summary.md
  --visual-mode MODE      auto | cli | fallback (default: auto)
  --save-screenshots      Save 9x2 PNG screenshots under <out-dir>/screenshots/<arm>/<brief-id>/
  --skip-visual           Skip browser visual verification (verify + meta aggregation only)
  -h, --help              Show this help text
`;

const runBin = (binPath, args) => {
  const isNodeScript = /\.(?:mjs|cjs|js|ts)$/u.test(binPath);
  const cmd = isNodeScript ? process.execPath : binPath;
  const argv = isNodeScript ? [binPath, ...args] : args;
  return spawnSync(cmd, argv, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
};

/** Run `pressbed ui verify <file> --strict --json` against the configured CLI binary. */
export const runPressbedVerify = (binPath, htmlPath) => {
  const res = runBin(binPath, ["ui", "verify", htmlPath, "--strict", "--json"]);
  const raw = (res.stdout ?? "").trim();
  const stderr = (res.stderr ?? "").trim();
  let parsed = null;
  if (raw) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
  }
  const outputBytes = existsSync(htmlPath) ? statSync(htmlPath).size : 0;
  if (!parsed || typeof parsed !== "object") {
    return {
      ok: false,
      errors: [{ code: "verify-cli-error", message: stderr || raw || `exit ${res.status}` }],
      warnings: [],
      slotCount: 0,
      outputBytes,
      uiVersion: null,
      exitCode: res.status ?? 1,
    };
  }
  const errors = Array.isArray(parsed.errors) ? parsed.errors : [];
  const warnings = Array.isArray(parsed.warnings) ? parsed.warnings : [];
  const ok =
    typeof parsed.ok === "boolean"
      ? parsed.ok
      : res.status === 0 && errors.length === 0 && warnings.length === 0;
  return {
    ok,
    errors,
    warnings,
    slotCount: isFiniteNumber(parsed.slotCount) ? parsed.slotCount : 0,
    outputBytes,
    uiVersion: typeof parsed.uiVersion === "string" ? parsed.uiVersion : null,
    exitCode: res.status ?? 0,
  };
};

/** Probe whether a pressbed binary supports `ui visual <file> --strict --json`. */
export const supportsCliVisual = (binPath) => {
  const res = runBin(binPath, ["ui", "visual", "--help"]);
  const out = `${res.stdout ?? ""}\n${res.stderr ?? ""}`;
  if (res.status !== 0) return false;
  return out.includes("--strict") && out.includes("--json");
};

const BUILTIN_VIEWPORTS = new Map(DEFAULT_VISUAL_VIEWPORTS.map((vp) => [vp.id, vp]));

/** Map a configured viewport matrix to a CLI `--viewports` list when round-tripping preserves every entry. */
export const cliViewportSpec = (viewports) => {
  if (!Array.isArray(viewports) || viewports.length === 0) return null;
  const tokens = [];
  for (const vp of viewports) {
    if (!vp || typeof vp !== "object") return null;
    const width = Number(vp.width);
    const height = Number(vp.height);
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      return null;
    }
    const builtin = typeof vp.id === "string" ? BUILTIN_VIEWPORTS.get(vp.id) : undefined;
    const matchesBuiltin =
      builtin !== undefined &&
      builtin.width === width &&
      builtin.height === height &&
      builtin.isMobile === Boolean(vp.isMobile) &&
      builtin.hasTouch === Boolean(vp.hasTouch);
    tokens.push(matchesBuiltin ? builtin.id : `${width}x${height}`);
  }
  const spec = tokens.join(",");
  let resolved;
  try {
    resolved = resolveVisualViewports(spec);
  } catch {
    return null;
  }
  if (resolved.length !== viewports.length) return null;
  for (let i = 0; i < viewports.length; i++) {
    const want = viewports[i];
    const got = resolved[i];
    if (
      got.width !== Number(want.width) ||
      got.height !== Number(want.height) ||
      got.isMobile !== Boolean(want.isMobile) ||
      got.hasTouch !== Boolean(want.hasTouch)
    ) {
      return null;
    }
  }
  return spec;
};

const runCliVisual = (binPath, htmlPath, screenshotDir, viewportSpec) => {
  const args = ["ui", "visual", htmlPath, "--strict", "--json"];
  if (viewportSpec) {
    args.push("--viewports", viewportSpec);
  }
  if (screenshotDir) {
    mkdirSync(screenshotDir, { recursive: true });
    args.push("--out-dir", screenshotDir);
  }
  const res = runBin(binPath, args);
  const raw = (res.stdout ?? "").trim();
  if (!raw) return null;
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const defectCount = isFiniteNumber(parsed.defect_count)
    ? parsed.defect_count
    : isFiniteNumber(parsed.defectCount)
      ? parsed.defectCount
      : Array.isArray(parsed.defects)
        ? parsed.defects.length
        : null;
  if (defectCount === null) return null;
  return {
    engine: "cli-ui-visual",
    viewCount: isFiniteNumber(parsed.view_count)
      ? parsed.view_count
      : isFiniteNumber(parsed.viewCount)
        ? parsed.viewCount
        : 0,
    defectCount,
    defects: Array.isArray(parsed.defects) ? parsed.defects : [],
    pixel_visibility_score: isFiniteNumber(parsed.pixel_visibility_score)
      ? parsed.pixel_visibility_score
      : null,
    layout_alignment_score: isFiniteNumber(parsed.layout_alignment_score)
      ? parsed.layout_alignment_score
      : null,
    control_craft_score: isFiniteNumber(parsed.control_craft_score)
      ? parsed.control_craft_score
      : null,
    overall_score: isFiniteNumber(parsed.overall_score) ? parsed.overall_score : null,
    screenshotsSaved: Boolean(screenshotDir),
  };
};

/**
 * Score one authored HTML artifact across the 9x2 viewport x theme matrix using Playwright plus the
 * shared `packages/evals-ui/src/verify-engine/probe.ts` and `score.ts` primitives.
 */
export const scoreArtifactVisuals = async ({ browser, htmlPath, viewports, screenshotDir }) => {
  const html = readFileSync(htmlPath, "utf8");
  if (screenshotDir) mkdirSync(screenshotDir, { recursive: true });
  const server = createServer((_req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(html);
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  const url = `http://127.0.0.1:${port}/`;

  const observations = [];
  const screenshots = [];
  try {
    for (const mode of MODES) {
      for (const vp of viewports) {
        const context = await browser.newContext({
          viewport: { width: vp.width, height: vp.height },
          colorScheme: mode,
          hasTouch: Boolean(vp.hasTouch),
          isMobile: Boolean(vp.isMobile),
          reducedMotion: "reduce",
        });
        try {
          const page = await context.newPage();
          await page.goto(url, { waitUntil: "load" });
          await page.evaluate(() => document.fonts.ready.then(() => undefined));
          await page.waitForTimeout(180);
          const viewId = `${mode}__${vp.id}`;
          const buf = await page.screenshot({ type: "png" });
          const png = decodePng(buf);
          if (screenshotDir) {
            const shotPath = join(screenshotDir, `${viewId}.png`);
            writeFileSync(shotPath, buf);
            screenshots.push(shotPath);
          }
          const probe = await page.evaluate(probePageInBrowser);
          observations.push({
            viewId,
            engine: "chromium",
            mode,
            isMobile: Boolean(vp.isMobile),
            probe,
            png,
            themeToggleOk: null,
          });
        } finally {
          await context.close();
        }
      }
    }
  } finally {
    await new Promise((resolveClose) => server.close(() => resolveClose()));
  }

  // Repo-level checks belong to the Pressbed package suite, not individual authored HTML files.
  const score = scoreObservations(observations, {
    serverPreservesNewerStamp: true,
    uiVersionBumped: true,
    lintCatchesRawBackticks: true,
  });

  return {
    engine: "playwright-verify-engine-fallback",
    viewCount: observations.length,
    defectCount: score.defect_count,
    defects: score.defects,
    pixel_visibility_score: score.pixel_visibility_score,
    layout_alignment_score: score.layout_alignment_score,
    control_craft_score: score.control_craft_score,
    overall_score: score.overall_score,
    screenshots,
  };
};

const extractRubricScoresForArm = (rubricData, armName) => {
  if (!rubricData || typeof rubricData !== "object") return [];
  const fromArmMap = rubricData.arms?.[armName];
  if (fromArmMap && Array.isArray(fromArmMap.scores)) {
    return fromArmMap.scores.filter(isFiniteNumber);
  }
  if (fromArmMap && isFiniteNumber(fromArmMap.mean_rubric_score)) {
    const out = [fromArmMap.mean_rubric_score];
    if (isFiniteNumber(fromArmMap.min_rubric_score)) out.push(fromArmMap.min_rubric_score);
    return out;
  }
  if (Array.isArray(rubricData.submissions)) {
    return rubricData.submissions
      .filter((s) => s && s.arm === armName && isFiniteNumber(s.overall))
      .map((s) => s.overall);
  }
  if (rubricData[armName] && Array.isArray(rubricData[armName])) {
    return rubricData[armName].filter(isFiniteNumber);
  }
  return [];
};

const extractArmRubricSummary = (rubricData, armName) => {
  const fromArmMap = rubricData?.arms?.[armName];
  if (
    fromArmMap &&
    isFiniteNumber(fromArmMap.mean_rubric_score) &&
    isFiniteNumber(fromArmMap.min_rubric_score)
  ) {
    const floorPass =
      typeof fromArmMap.rubric_floor_pass === "boolean"
        ? fromArmMap.rubric_floor_pass
        : fromArmMap.min_rubric_score >= CRAFT_FLOOR;
    return {
      mean_rubric_score: round4(fromArmMap.mean_rubric_score),
      min_rubric_score: round4(fromArmMap.min_rubric_score),
      rubric_craft_floor: CRAFT_FLOOR,
      rubric_floor_pass: floorPass,
      rubric_submission_count: isFiniteNumber(fromArmMap.submission_count)
        ? fromArmMap.submission_count
        : null,
    };
  }
  const scores = extractRubricScoresForArm(rubricData, armName);
  if (scores.length === 0) {
    return {
      mean_rubric_score: null,
      min_rubric_score: null,
      rubric_craft_floor: CRAFT_FLOOR,
      rubric_floor_pass: null,
      rubric_submission_count: 0,
    };
  }
  const minScore = round4(Math.min(...scores));
  const armSubmissions = Array.isArray(rubricData?.submissions)
    ? rubricData.submissions.filter((s) => s && s.arm === armName)
    : [];
  const floorPass =
    armSubmissions.length > 0
      ? armSubmissions.every((s) => s.craft_floor_pass !== false && s.overall >= CRAFT_FLOOR)
      : minScore >= CRAFT_FLOOR;
  return {
    mean_rubric_score: mean(scores),
    min_rubric_score: minScore,
    rubric_craft_floor: CRAFT_FLOOR,
    rubric_floor_pass: floorPass,
    rubric_submission_count: scores.length,
  };
};

/** Pure aggregation of per-brief records into one arm summary object. */
export const aggregateArmMetrics = ({
  armName,
  briefRecords,
  expectedBriefs,
  expectedViewsPerBrief = 18,
  rubricData = null,
  visualSkipped = false,
}) => {
  const evaluated = briefRecords.filter((r) => r.present);
  const wallClock = evaluated.map((r) => r.meta?.wallClockMs).filter(isFiniteNumber);
  const turns = evaluated.map((r) => r.meta?.turns).filter(isFiniteNumber);
  const toolCalls = evaluated.map((r) => r.meta?.toolCalls).filter(isFiniteNumber);
  const inputTokens = evaluated.map((r) => r.meta?.inputTokens).filter(isFiniteNumber);
  const outputTokens = evaluated.map((r) => r.meta?.outputTokens).filter(isFiniteNumber);
  const perBriefTotals = evaluated
    .map((r) => {
      const inp = r.meta?.inputTokens;
      const out = r.meta?.outputTokens;
      if (isFiniteNumber(inp) && isFiniteNumber(out)) return inp + out;
      if (isFiniteNumber(r.meta?.totalTokens)) return r.meta.totalTokens;
      return null;
    })
    .filter(isFiniteNumber);

  const visibleReasoning = evaluated
    .filter(
      (r) => r.meta?.reasoningTokensVisible !== false && isFiniteNumber(r.meta?.reasoningTokens),
    )
    .map((r) => r.meta.reasoningTokens);
  const reasoningVisibility =
    evaluated.length === 0
      ? "omitted"
      : visibleReasoning.length === evaluated.length
        ? "visible"
        : visibleReasoning.length > 0
          ? "partial"
          : "omitted";
  const reasoningNote =
    reasoningVisibility === "visible"
      ? `Visible on ${visibleReasoning.length}/${evaluated.length} briefs`
      : reasoningVisibility === "partial"
        ? `Partial: visible on ${visibleReasoning.length}/${evaluated.length} briefs; omitted on ${evaluated.length - visibleReasoning.length}/${evaluated.length}`
        : `Omitted by provider on all ${evaluated.length}/${evaluated.length} briefs`;

  const pass1Records = evaluated.filter((r) => typeof r.meta?.pass1VerifyStrict === "boolean");
  const pass1Passes = pass1Records.filter((r) => r.meta.pass1VerifyStrict === true).length;
  const finalPasses = evaluated.filter((r) => r.verify?.ok === true).length;

  const visualRecords = evaluated.filter((r) => r.visual !== null && r.visual !== undefined);
  const defectCounts = visualRecords.map((r) => r.visual.defectCount);
  const evaluatedViews = sum(visualRecords.map((r) => r.visual.viewCount));
  const totalDefects = visualRecords.length > 0 ? sum(defectCounts) : null;

  const totalTokens = perBriefTotals.length > 0 ? sum(perBriefTotals) : null;
  const rubric = extractArmRubricSummary(rubricData, armName);

  return {
    arm: armName,
    briefs_expected: expectedBriefs,
    briefs_evaluated: evaluated.length,
    models: uniqueStrings(evaluated.map((r) => r.meta?.model)),
    efforts: uniqueStrings(evaluated.map((r) => r.meta?.effort)),
    workflows: uniqueStrings(evaluated.map((r) => r.meta?.workflow)),
    p50_wall_clock_ms: percentile(wallClock, 50),
    p95_wall_clock_ms: percentile(wallClock, 95),
    mean_wall_clock_ms: mean(wallClock),
    mean_turns: mean(turns),
    mean_tool_calls: mean(toolCalls),
    total_input_tokens: inputTokens.length > 0 ? sum(inputTokens) : null,
    total_output_tokens: outputTokens.length > 0 ? sum(outputTokens) : null,
    total_tokens: totalTokens,
    mean_tokens:
      perBriefTotals.length > 0 ? round2(sum(perBriefTotals) / perBriefTotals.length) : null,
    reasoning_tokens: visibleReasoning.length > 0 ? sum(visibleReasoning) : null,
    reasoning_tokens_visibility: reasoningVisibility,
    reasoning_tokens_reported_count: visibleReasoning.length,
    reasoning_tokens_note: reasoningNote,
    pass1_verify_strict_rate:
      pass1Records.length > 0 ? round4(pass1Passes / pass1Records.length) : null,
    final_verify_strict_rate: evaluated.length > 0 ? round4(finalPasses / evaluated.length) : null,
    total_verify_errors: sum(evaluated.map((r) => r.verify?.errors?.length ?? 0)),
    total_verify_warnings: sum(evaluated.map((r) => r.verify?.warnings?.length ?? 0)),
    mean_output_bytes: mean(evaluated.map((r) => r.verify?.outputBytes)),
    visual_skipped: visualSkipped,
    visual_engines: uniqueStrings(visualRecords.map((r) => r.visual.engine)),
    expected_views: expectedBriefs * expectedViewsPerBrief,
    evaluated_views: evaluatedViews,
    total_visual_defects: totalDefects,
    mean_visual_defects:
      visualRecords.length > 0 ? round4(totalDefects / visualRecords.length) : null,
    mean_visual_defects_per_view: evaluatedViews > 0 ? round4(totalDefects / evaluatedViews) : null,
    visual_pixel_visibility_score: mean(visualRecords.map((r) => r.visual.pixel_visibility_score)),
    visual_layout_alignment_score: mean(visualRecords.map((r) => r.visual.layout_alignment_score)),
    visual_control_craft_score: mean(visualRecords.map((r) => r.visual.control_craft_score)),
    visual_overall_score: mean(visualRecords.map((r) => r.visual.overall_score)),
    ...rubric,
    briefs: briefRecords,
  };
};

const fmtMs = (v) => (isFiniteNumber(v) ? `${(v / 1000).toFixed(1)}s (${Math.round(v)}ms)` : "—");
const fmtNum = (v, digits = 2) => (isFiniteNumber(v) ? v.toFixed(digits) : "—");
const fmtInt = (v) => (isFiniteNumber(v) ? Math.round(v).toLocaleString("en-US") : "—");
const fmtPct = (v) => (isFiniteNumber(v) ? `${(v * 100).toFixed(1)}%` : "—");

/** Format a clean Markdown comparison report across all evaluated arms. */
export const formatSummaryMarkdown = (summary) => {
  const lines = [
    "# Authoring Benchmark Summary",
    "",
    `- Generated: \`${summary.generatedAt}\``,
    `- Briefs: ${summary.briefCount} (${summary.expectedViewsPerBrief} views/brief, ${summary.briefCount * summary.expectedViewsPerBrief} views/arm)`,
    `- Visual mode: \`${summary.visualModeResolved}\``,
    `- Craft floor: \`${CRAFT_FLOOR.toFixed(1)} / 10.0\``,
    "",
    "| Arm | Briefs | p50 ms | p95 ms | Mean ms | Turns | Tool calls | Total tokens | Mean tokens | Reasoning tokens | Pass-1 strict | Final strict | Visual defects (mean / total) | Rubric mean / min (floor) |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | --- |",
  ];

  for (const arm of summary.arms) {
    const reasoningCell =
      arm.reasoning_tokens_visibility === "omitted"
        ? "omitted"
        : `${fmtInt(arm.reasoning_tokens)} (${arm.reasoning_tokens_visibility})`;
    const defectCell = arm.visual_skipped
      ? "skipped"
      : `${fmtNum(arm.mean_visual_defects)} / ${fmtInt(arm.total_visual_defects)}`;
    const rubricCell = isFiniteNumber(arm.mean_rubric_score)
      ? `${fmtNum(arm.mean_rubric_score)} / ${fmtNum(arm.min_rubric_score)} (${arm.rubric_floor_pass ? "PASS" : "FAIL"})`
      : "—";
    lines.push(
      `| \`${arm.arm}\` | ${arm.briefs_evaluated}/${arm.briefs_expected} | ${fmtMs(arm.p50_wall_clock_ms)} | ${fmtMs(arm.p95_wall_clock_ms)} | ${fmtMs(arm.mean_wall_clock_ms)} | ${fmtNum(arm.mean_turns)} | ${fmtNum(arm.mean_tool_calls)} | ${fmtInt(arm.total_tokens)} | ${fmtInt(arm.mean_tokens)} | ${reasoningCell} | ${fmtPct(arm.pass1_verify_strict_rate)} | ${fmtPct(arm.final_verify_strict_rate)} | ${defectCell} | ${rubricCell} |`,
    );
  }

  lines.push("", "## Notes", "");
  for (const arm of summary.arms) {
    const modelInfo = arm.models.length > 0 ? arm.models.join(", ") : "unspecified";
    const effortInfo = arm.efforts.length > 0 ? arm.efforts.join(", ") : "unspecified";
    const workflowInfo = arm.workflows.length > 0 ? arm.workflows.join(", ") : "unspecified";
    lines.push(
      `- **\`${arm.arm}\`**: models=${modelInfo}; efforts=${effortInfo}; workflows=${workflowInfo}; reasoning=${arm.reasoning_tokens_note}; views=${arm.evaluated_views}/${arm.expected_views}.`,
    );
  }
  lines.push("");
  return lines.join("\n");
};

const evaluateArms = async (opts) => {
  const briefsDoc = readJson(opts.briefsPath);
  const briefs = briefsDoc.briefs;
  const viewports = readJson(opts.viewportsPath);
  const rubricData = opts.rubricScoresPath ? readJson(opts.rubricScoresPath) : null;
  const armEntries = [...opts.arms.entries()];
  if (armEntries.length === 0) {
    throw new Error("Provide at least one arm via --arm NAME=DIR or --arms-dir DIR.");
  }

  const resolvedBins = new Map();
  for (const [name] of armEntries) {
    resolvedBins.set(name, opts.armBins.get(name) ?? opts.bin);
  }

  const cliViewports = cliViewportSpec(viewports);
  let visualModeResolved = "skipped";
  if (!opts.skipVisual) {
    if (opts.visualMode === "fallback") {
      visualModeResolved = "playwright-verify-engine-fallback";
    } else if (opts.visualMode === "cli") {
      if (cliViewports === null) {
        throw new Error(
          `Custom viewport matrix in ${opts.viewportsPath} cannot be represented identically via \`ui visual --viewports\`. Use --visual-mode fallback or auto.`,
        );
      }
      for (const [name, binPath] of resolvedBins) {
        if (!supportsCliVisual(binPath)) {
          throw new Error(
            `Arm "${name}" binary (${binPath}) does not support \`ui visual --strict --json\`. Use --visual-mode fallback or auto.`,
          );
        }
      }
      visualModeResolved = "cli-ui-visual";
    } else {
      // Auto mode requires identical visual evaluation across every arm for apples-to-apples scoring.
      const uniqueBins = [...new Set(resolvedBins.values())];
      const allSupportCli =
        cliViewports !== null && uniqueBins.every((binPath) => supportsCliVisual(binPath));
      visualModeResolved = allSupportCli ? "cli-ui-visual" : "playwright-verify-engine-fallback";
    }
  }

  let browser = null;
  const armSummaries = [];
  try {
    if (visualModeResolved === "playwright-verify-engine-fallback") {
      const { chromium } = await import("playwright-core");
      browser = await chromium.launch({
        executablePath: findChromium(),
        args: ["--no-sandbox", "--disable-gpu"],
        headless: true,
      });
    }

    for (const [armName, armDir] of armEntries) {
      const binPath = resolvedBins.get(armName);
      const briefRecords = [];
      for (const brief of briefs) {
        const htmlPath = join(armDir, `${brief.id}.html`);
        const metaPath = join(armDir, `${brief.id}.meta.json`);
        if (!existsSync(htmlPath)) {
          briefRecords.push({
            id: brief.id,
            present: false,
            htmlPath,
            meta: null,
            verify: null,
            visual: null,
          });
          continue;
        }
        const meta = existsSync(metaPath) ? readJson(metaPath) : {};
        const verify = runPressbedVerify(binPath, htmlPath);
        let visual = null;
        if (!opts.skipVisual) {
          const shotDir = opts.saveScreenshots
            ? join(opts.outDir, "screenshots", armName, brief.id)
            : undefined;
          if (visualModeResolved === "cli-ui-visual") {
            visual = runCliVisual(binPath, htmlPath, shotDir, cliViewports);
            if (!visual) {
              throw new Error(
                `Binary ${binPath} returned invalid JSON for \`ui visual ${htmlPath} --strict --json\`. Re-run with --visual-mode fallback.`,
              );
            }
          } else {
            visual = await scoreArtifactVisuals({
              browser,
              htmlPath,
              viewports,
              screenshotDir: shotDir,
            });
          }
        }
        briefRecords.push({
          id: brief.id,
          present: true,
          htmlPath,
          binPath,
          meta,
          verify,
          visual,
        });
      }
      armSummaries.push(
        aggregateArmMetrics({
          armName,
          briefRecords,
          expectedBriefs: briefs.length,
          expectedViewsPerBrief: viewports.length * MODES.length,
          rubricData,
          visualSkipped: opts.skipVisual,
        }),
      );
    }
  } finally {
    if (browser) await browser.close();
  }

  return {
    version: "1.0.0",
    generatedAt: new Date().toISOString(),
    briefCount: briefs.length,
    expectedViewsPerBrief: viewports.length * MODES.length,
    craftFloor: CRAFT_FLOOR,
    visualModeRequested: opts.visualMode,
    visualModeResolved,
    arms: armSummaries,
  };
};

const main = async () => {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(usageText());
    return;
  }
  const summary = await evaluateArms(opts);
  mkdirSync(dirname(join(opts.outDir, "summary.json")), { recursive: true });
  const jsonPath = join(opts.outDir, "summary.json");
  const mdPath = join(opts.outDir, "summary.md");
  const markdown = formatSummaryMarkdown(summary);
  writeFileSync(jsonPath, JSON.stringify(summary, null, 2) + "\n");
  writeFileSync(mdPath, markdown);
  process.stdout.write(markdown);
  process.stderr.write(`Wrote ${jsonPath} and ${mdPath}\n`);
};

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    process.stderr.write(`score.mjs error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
