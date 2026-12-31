#!/usr/bin/env node
/**
 * Self-test for `evals/ui/authoring-bench/` (briefs schema, scorer math, blind round-trip, CLI).
 * Run with: `node evals/ui/authoring-bench/selftest.mjs`
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { prepareBlindPackets, seededShuffle, unblindScores } from "./blind.mjs";
import {
  aggregateArmMetrics,
  cliViewportSpec,
  formatSummaryMarkdown,
  mean,
  percentile,
} from "./score.mjs";

const BENCH_DIR = import.meta.dirname;
const REPO_ROOT = resolve(BENCH_DIR, "../../..");
const CLI_BIN = join(REPO_ROOT, "npm/bin/pressbed.mjs");

const readJson = (filePath) => JSON.parse(readFileSync(filePath, "utf8"));

const testBriefsSchema = () => {
  const doc = readJson(join(BENCH_DIR, "briefs.json"));
  assert.equal(doc.version, "1.0.0");
  assert.equal(doc.contractVersion, 2);
  assert.equal(doc.briefs.length, 6, "must contain exactly 6 canonical briefs");

  const expectedIds = [
    "b1-adr-decision",
    "b2-incident-postmortem",
    "b3-product-comparison",
    "b4-interactive-explorer",
    "b5-spatial-diagram",
    "b6-slide-deck",
  ];
  assert.deepEqual(
    doc.briefs.map((b) => b.id),
    expectedIds,
  );

  const catalogRes = spawnSync(
    process.execPath,
    [CLI_BIN, "ui", "catalog", "--designs", "--json"],
    {
      encoding: "utf8",
    },
  );
  assert.equal(catalogRes.status, 0, catalogRes.stderr);
  const designCatalog = JSON.parse(catalogRes.stdout);
  const validPairings = new Set(designCatalog.pairings.map((p) => `${p.pack}/${p.archetype}`));
  for (const brief of doc.briefs) {
    assert.ok(
      validPairings.has(`${brief.pack}/${brief.archetype}`),
      `brief ${brief.id} uses unsupported contract pairing ${brief.pack}/${brief.archetype}`,
    );
    assert.equal(typeof brief.title, "string");
    assert.ok(brief.prompt.length > 80);
    assert.ok(Array.isArray(brief.acceptance) && brief.acceptance.length >= 3);
    assert.equal(typeof brief.deck, "boolean");
    assert.ok(brief.data && typeof brief.data === "object");
  }

  const byId = new Map(doc.briefs.map((b) => [b.id, b]));
  assert.equal(byId.get("b2-incident-postmortem").expectedFeatures.interactiveCharts, 2);
  assert.equal(byId.get("b3-product-comparison").expectedFeatures.sortableTable, true);
  assert.equal(byId.get("b3-product-comparison").data.providers.length, 5);
  assert.equal(byId.get("b4-interactive-explorer").expectedFeatures.pbInteractive, true);
  assert.match(byId.get("b4-interactive-explorer").prompt, /data-pb-bind/);
  assert.match(byId.get("b4-interactive-explorer").prompt, /data-pb-expr/);
  assert.equal(byId.get("b5-spatial-diagram").expectedFeatures.customDiagram, true);
  assert.equal(byId.get("b6-slide-deck").deck, true);
  assert.equal(byId.get("b6-slide-deck").expectedFeatures.slides, 4);
  assert.equal(byId.get("b6-slide-deck").expectedFeatures.interactiveCharts, 2);

  // Confirm every b4 expression uses only identifiers declared in b4 bindings plus arithmetic ops.
  const b4 = byId.get("b4-interactive-explorer");
  const varNames = new Set(b4.data.bindings.map((b) => b.name));
  for (const exprObj of b4.data.expressions) {
    assert.match(exprObj.expr, /^[A-Za-z0-9_+\-*/%().\s]+$/);
    const idents = exprObj.expr.match(/[A-Za-z_]\w*/g) ?? [];
    for (const id of idents) {
      assert.ok(varNames.has(id), `b4 expression references unbound variable "${id}"`);
    }
  }

  // Zero private hostnames, emails, or local absolute paths.
  const raw = readFileSync(join(BENCH_DIR, "briefs.json"), "utf8");
  for (const forbidden of [
    ".ts.net",
    "/home/",
    "/Users/",
    "100.64.",
    "tailplan-share",
    "justcarlson",
  ]) {
    assert.ok(!raw.includes(forbidden), `briefs.json contains forbidden string "${forbidden}"`);
  }
  assert.ok(
    !/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(raw),
    "briefs.json contains email",
  );
  process.stdout.write(
    "PASS: briefs.json schema, contract pairings, expressions, and privacy checks\n",
  );
};

const testScorerMath = () => {
  assert.equal(percentile([], 50), null);
  assert.equal(percentile([42], 95), 42);
  assert.equal(percentile([10, 20, 30, 40, 50, 60], 50), 35);
  assert.equal(percentile([10, 20, 30, 40, 50, 60], 95), 57.5);
  assert.equal(mean([10, 20, 30]), 20);
  assert.equal(mean([]), null);

  const records = [
    {
      id: "b1-adr-decision",
      present: true,
      meta: {
        wallClockMs: 10000,
        turns: 4,
        toolCalls: 6,
        inputTokens: 1000,
        outputTokens: 500,
        reasoningTokens: 200,
        reasoningTokensVisible: true,
        pass1VerifyStrict: true,
        model: "model-a",
        effort: "xhigh",
        workflow: "cli",
      },
      verify: { ok: true, errors: [], warnings: [], outputBytes: 20000 },
      visual: {
        engine: "playwright-verify-engine-fallback",
        viewCount: 18,
        defectCount: 0,
        pixel_visibility_score: 1,
        layout_alignment_score: 1,
        control_craft_score: 1,
        overall_score: 1,
      },
    },
    {
      id: "b2-incident-postmortem",
      present: true,
      meta: {
        wallClockMs: 20000,
        turns: 6,
        toolCalls: 8,
        inputTokens: 2000,
        outputTokens: 1000,
        reasoningTokens: null,
        reasoningTokensVisible: false,
        pass1VerifyStrict: false,
        model: "model-a",
        effort: "xhigh",
        workflow: "cli",
      },
      verify: { ok: true, errors: [], warnings: [], outputBytes: 30000 },
      visual: {
        engine: "playwright-verify-engine-fallback",
        viewCount: 18,
        defectCount: 3,
        pixel_visibility_score: 0.9,
        layout_alignment_score: 0.8,
        control_craft_score: 1,
        overall_score: 0.9,
      },
    },
  ];

  const agg = aggregateArmMetrics({
    armName: "arm1",
    briefRecords: records,
    expectedBriefs: 2,
    expectedViewsPerBrief: 18,
    rubricData: {
      arms: {
        arm1: {
          submission_count: 2,
          mean_rubric_score: 9.6,
          min_rubric_score: 9.5,
        },
      },
    },
  });

  assert.equal(agg.p50_wall_clock_ms, 15000);
  assert.equal(agg.p95_wall_clock_ms, 19500);
  assert.equal(agg.mean_wall_clock_ms, 15000);
  assert.equal(agg.mean_turns, 5);
  assert.equal(agg.mean_tool_calls, 7);
  assert.equal(agg.total_tokens, 4500);
  assert.equal(agg.mean_tokens, 2250);
  assert.equal(agg.reasoning_tokens, 200);
  assert.equal(agg.reasoning_tokens_visibility, "partial");
  assert.match(agg.reasoning_tokens_note, /Partial/);
  assert.equal(agg.pass1_verify_strict_rate, 0.5);
  assert.equal(agg.final_verify_strict_rate, 1);
  assert.equal(agg.total_visual_defects, 3);
  assert.equal(agg.mean_visual_defects, 1.5);
  assert.equal(agg.evaluated_views, 36);
  assert.equal(agg.mean_rubric_score, 9.6);
  assert.equal(agg.min_rubric_score, 9.5);
  assert.equal(agg.rubric_floor_pass, true);

  const md = formatSummaryMarkdown({
    generatedAt: "2026-12-30T00:00:00.000Z",
    briefCount: 2,
    expectedViewsPerBrief: 18,
    visualModeResolved: "playwright-verify-engine-fallback",
    arms: [agg],
  });
  assert.match(md, /\| `arm1` \| 2\/2 \|/);
  assert.match(md, /9\.60 \/ 9\.50 \(PASS\)/);

  // Verify omitted reasoning and failing craft floor.
  const omittedAgg = aggregateArmMetrics({
    armName: "arm0",
    briefRecords: [records[1]],
    expectedBriefs: 1,
    expectedViewsPerBrief: 18,
    rubricData: {
      arms: { arm0: { submission_count: 1, mean_rubric_score: 9.2, min_rubric_score: 9.2 } },
    },
  });
  assert.equal(omittedAgg.reasoning_tokens, null);
  assert.equal(omittedAgg.reasoning_tokens_visibility, "omitted");
  assert.equal(omittedAgg.rubric_floor_pass, false);

  // Per-dimension craft floor failure must propagate even when overall >= 9.5.
  const dimFailAgg = aggregateArmMetrics({
    armName: "arm-dim-fail",
    briefRecords: [records[0]],
    expectedBriefs: 1,
    expectedViewsPerBrief: 18,
    rubricData: {
      arms: {
        "arm-dim-fail": {
          submission_count: 1,
          mean_rubric_score: 9.5,
          min_rubric_score: 9.5,
          rubric_floor_pass: false,
        },
      },
    },
  });
  assert.equal(dimFailAgg.rubric_floor_pass, false);
  const dimFailMd = formatSummaryMarkdown({
    generatedAt: "2026-12-30T00:00:00.000Z",
    briefCount: 1,
    expectedViewsPerBrief: 18,
    visualModeResolved: "cli-ui-visual",
    arms: [dimFailAgg],
  });
  assert.match(dimFailMd, /9\.50 \/ 9\.50 \(FAIL\)/);

  // Verify unblind enforces per-dimension craft floor on an overall 9.5 submission with D3/D6 = 9.4.
  const subKey = {
    version: "1.0.0",
    rubricVersion: "3.1.0",
    submissions: {
      "sub-01": { arm: "arm-edge", briefId: "b4-interactive-explorer" },
    },
  };
  const edgeUnblinded = unblindScores({
    key: subKey,
    judgeScores: {
      judgeId: "j1",
      submissions: {
        "sub-01": { D1: 9.5, D2: 9.5, D3: 9.4, D4: 9.6, D5: 9.6, D6: 9.4 },
      },
    },
  });
  assert.equal(edgeUnblinded.submissions[0].overall, 9.5);
  assert.equal(edgeUnblinded.submissions[0].craft_floor_pass, false);
  assert.equal(edgeUnblinded.arms["arm-edge"].min_rubric_score, 9.5);
  assert.equal(edgeUnblinded.arms["arm-edge"].rubric_floor_pass, false);

  process.stdout.write("PASS: score.mjs aggregation math, visibility, and markdown summary\n");
};

const testBlindRoundTrip = () => {
  const work = mkdtempSync(join(tmpdir(), "pb-bench-blind-"));
  try {
    const arm0Dir = join(work, "arm-alpha");
    const arm1Dir = join(work, "arm-beta");
    const shotRoot = join(work, "shots");
    mkdirSync(arm0Dir, { recursive: true });
    mkdirSync(arm1Dir, { recursive: true });
    const tinyPng = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

    for (const id of ["b1-adr-decision", "b2-incident-postmortem"]) {
      writeFileSync(join(arm0Dir, `${id}.html`), `<!doctype html><title>alpha-${id}</title>`);
      writeFileSync(join(arm0Dir, `${id}.meta.json`), JSON.stringify({ model: "secret-alpha" }));
      writeFileSync(join(arm1Dir, `${id}.html`), `<!doctype html><title>beta-${id}</title>`);
      writeFileSync(join(arm1Dir, `${id}.meta.json`), JSON.stringify({ model: "secret-beta" }));
      const s0 = join(shotRoot, "arm-alpha", id);
      const s1 = join(shotRoot, "arm-beta", id);
      mkdirSync(s0, { recursive: true });
      mkdirSync(s1, { recursive: true });
      writeFileSync(join(s0, "light__desktop.png"), tinyPng);
      writeFileSync(join(s1, "light__desktop.png"), tinyPng);
    }

    const arms = [
      ["arm-alpha", arm0Dir],
      ["arm-beta", arm1Dir],
    ];
    const run1 = prepareBlindPackets({
      arms,
      outDir: join(work, "out-1"),
      screenshotsDir: shotRoot,
      seed: "fixed-seed-42",
    });
    const run2 = prepareBlindPackets({
      arms,
      outDir: join(work, "out-2"),
      screenshotsDir: shotRoot,
      seed: "fixed-seed-42",
    });
    assert.deepEqual(run1.key.submissions, run2.key.submissions, "same seed must be deterministic");
    assert.notDeepEqual(
      seededShuffle(["a", "b", "c", "d", "e", "f", "g", "h"], "seed-1"),
      seededShuffle(["a", "b", "c", "d", "e", "f", "g", "h"], "seed-2"),
    );

    // Ensure blinding key and arm names are kept out of blind-packets/.
    assert.ok(!existsSync(join(run1.packetsRoot, "blinding-key.json")));
    const promptText = readFileSync(run1.promptPath, "utf8");
    const manifestText = readFileSync(run1.manifestPath, "utf8");
    for (const leaked of [
      "arm-alpha",
      "arm-beta",
      "secret-alpha",
      "secret-beta",
      "fixed-seed-42",
    ]) {
      assert.ok(!promptText.includes(leaked), `judge prompt leaked "${leaked}"`);
      assert.ok(!manifestText.includes(leaked), `manifest leaked "${leaked}"`);
    }
    for (const entry of readdirSync(join(run1.packetsRoot, "sub-01"))) {
      assert.ok(!entry.endsWith(".meta.json"), "meta.json must not enter blind packet");
    }
    assert.ok(existsSync(join(run1.packetsRoot, "sub-01", "screenshots", "light__desktop.png")));

    // Craft judge scores: alpha gets 9.6, beta gets 8.5.
    const judgeSubmissions = {};
    for (const [subId, mapping] of Object.entries(run1.key.submissions)) {
      const score = mapping.arm === "arm-alpha" ? 9.6 : 8.5;
      judgeSubmissions[subId] = {
        D1: score,
        D2: score,
        D3: score,
        D4: score,
        D5: score,
        D6: score,
        notes: "test",
      };
    }
    const unblinded = unblindScores({
      key: run1.key,
      judgeScores: { judgeId: "j1", submissions: judgeSubmissions },
    });
    assert.equal(unblinded.arms["arm-alpha"].mean_rubric_score, 9.6);
    assert.equal(unblinded.arms["arm-alpha"].rubric_floor_pass, true);
    assert.equal(unblinded.arms["arm-beta"].mean_rubric_score, 8.5);
    assert.equal(unblinded.arms["arm-beta"].rubric_floor_pass, false);

    // Reject unknown submission IDs and out-of-range scores.
    assert.throws(
      () => unblindScores({ key: run1.key, judgeScores: { submissions: { "sub-99": {} } } }),
      /unknown submission/i,
    );
    const badScores = structuredClone(judgeSubmissions);
    badScores["sub-01"].D1 = 11;
    assert.throws(
      () => unblindScores({ key: run1.key, judgeScores: { submissions: badScores } }),
      /invalid D1 score/i,
    );

    // Round-trip via CLI unblind -> score.mjs ingestion.
    const scoresFile = join(work, "judge.json");
    const rubricOut = join(work, "rubric-scores.json");
    writeFileSync(scoresFile, JSON.stringify({ judgeId: "j1", submissions: judgeSubmissions }));
    const cliUnblind = spawnSync(
      process.execPath,
      [
        join(BENCH_DIR, "blind.mjs"),
        "unblind",
        "--key",
        run1.keyPath,
        "--scores",
        scoresFile,
        "--out",
        rubricOut,
      ],
      { encoding: "utf8" },
    );
    assert.equal(cliUnblind.status, 0, cliUnblind.stderr);
    const loadedRubric = readJson(rubricOut);
    assert.equal(loadedRubric.arms["arm-alpha"].mean_rubric_score, 9.6);
    process.stdout.write(
      "PASS: blind.mjs deterministic blind/unblind round-trip and leak checks\n",
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
};

const testScoreCliEndToEnd = () => {
  const work = mkdtempSync(join(tmpdir(), "pb-bench-cli-"));
  try {
    const passArm = join(work, "pass-arm");
    const failArm = join(work, "fail-arm");
    const resultsDir = join(work, "results");
    mkdirSync(passArm, { recursive: true });
    mkdirSync(failArm, { recursive: true });

    const starterRaw = join(work, "b1-raw.html");
    const starterBundled = join(passArm, "b1-adr-decision.html");
    const initRes = spawnSync(
      process.execPath,
      [CLI_BIN, "ui", "init", starterRaw, "--pack", "grid", "--archetype", "decision"],
      { encoding: "utf8" },
    );
    assert.equal(initRes.status, 0, initRes.stderr);
    const bundleRes = spawnSync(
      process.execPath,
      [CLI_BIN, "ui", "bundle", starterRaw, "-o", starterBundled],
      { encoding: "utf8" },
    );
    assert.equal(bundleRes.status, 0, bundleRes.stderr);
    writeFileSync(
      join(passArm, "b1-adr-decision.meta.json"),
      JSON.stringify({
        wallClockMs: 12000,
        turns: 3,
        toolCalls: 5,
        inputTokens: 1200,
        outputTokens: 800,
        reasoningTokens: null,
        reasoningTokensVisible: false,
        pass1VerifyStrict: true,
        model: "test-model",
        effort: "medium",
        workflow: "cli",
      }),
    );

    writeFileSync(
      join(failArm, "b1-adr-decision.html"),
      '<!doctype html><html><head><meta name="pressbed-ui" content="1"></head><body><script>alert(1)</script></body></html>',
    );
    writeFileSync(
      join(failArm, "b1-adr-decision.meta.json"),
      JSON.stringify({
        wallClockMs: 30000,
        turns: 7,
        toolCalls: 12,
        inputTokens: 3000,
        outputTokens: 1500,
        reasoningTokens: 600,
        reasoningTokensVisible: true,
        pass1VerifyStrict: false,
        model: "test-model",
        effort: "low",
        workflow: "cli",
      }),
    );

    const scoreRes = spawnSync(
      process.execPath,
      [
        join(BENCH_DIR, "score.mjs"),
        "--arm",
        `pass=${passArm}`,
        "--arm",
        `fail=${failArm}`,
        "--bin",
        CLI_BIN,
        "--out-dir",
        resultsDir,
        "--skip-visual",
      ],
      { encoding: "utf8" },
    );
    assert.equal(scoreRes.status, 0, scoreRes.stderr);
    const summary = readJson(join(resultsDir, "summary.json"));
    const md = readFileSync(join(resultsDir, "summary.md"), "utf8");
    const passSummary = summary.arms.find((a) => a.arm === "pass");
    const failSummary = summary.arms.find((a) => a.arm === "fail");
    assert.equal(passSummary.final_verify_strict_rate, 1);
    assert.equal(passSummary.pass1_verify_strict_rate, 1);
    assert.equal(failSummary.final_verify_strict_rate, 0);
    assert.equal(failSummary.pass1_verify_strict_rate, 0);
    assert.equal(failSummary.reasoning_tokens, 600);
    assert.equal(passSummary.reasoning_tokens_visibility, "omitted");
    assert.match(md, /# Authoring Benchmark Summary/);

    // Verify custom --viewports JSON forwards the exact matrix to CLI visual scoring (S7).
    const mobileOnlyPath = join(work, "mobile-only-viewports.json");
    writeFileSync(
      mobileOnlyPath,
      JSON.stringify([
        { id: "mobile", width: 390, height: 844, hasTouch: true, isMobile: true, platform: "iPhone" },
      ]),
    );
    const visualDir = join(work, "results-visual");
    const visRes = spawnSync(
      process.execPath,
      [
        join(BENCH_DIR, "score.mjs"),
        "--arm",
        `pass=${passArm}`,
        "--bin",
        CLI_BIN,
        "--viewports",
        mobileOnlyPath,
        "--visual-mode",
        "cli",
        "--out-dir",
        visualDir,
      ],
      { encoding: "utf8" },
    );
    assert.equal(visRes.status, 0, visRes.stderr || visRes.stdout);
    const visSummary = readJson(join(visualDir, "summary.json"));
    assert.equal(visSummary.visualModeResolved, "cli-ui-visual");
    assert.equal(visSummary.expectedViewsPerBrief, 2);
    const visArm = visSummary.arms.find((a) => a.arm === "pass");
    assert.equal(visArm.evaluated_views, 2);
    assert.equal(visArm.briefs.find((b) => b.id === "b1-adr-decision").visual.viewCount, 2);

    // S7: cliViewportSpec rejects custom viewports whose mobile/touch flags or cardinality disagree with CLI resolver.
    assert.equal(
      cliViewportSpec([{ id: "mobile", width: 390, height: 844, hasTouch: true, isMobile: true }]),
      "mobile",
    );
    assert.equal(
      cliViewportSpec([
        { id: "desktop", width: 1200, height: 900, hasTouch: false, isMobile: false },
      ]),
      "1200x900",
    );
    assert.equal(
      cliViewportSpec([
        { id: "w700-mobile", width: 700, height: 800, hasTouch: true, isMobile: true },
      ]),
      null,
    );
    assert.equal(
      cliViewportSpec([
        { id: "w900-touch", width: 900, height: 800, hasTouch: true, isMobile: false },
      ]),
      null,
    );
    assert.equal(
      cliViewportSpec([
        { id: "mobile", width: 390, height: 844, hasTouch: true, isMobile: true },
        { id: "mobile", width: 390, height: 844, hasTouch: true, isMobile: true },
      ]),
      null,
    );

    // S8: fallback visual scoring with a blocked screenshot directory exits cleanly without leaking HTTP server.
    const touchVpPath = join(work, "custom-touch-viewports.json");
    writeFileSync(
      touchVpPath,
      JSON.stringify([
        { id: "w900-touch", width: 900, height: 800, hasTouch: true, isMobile: false },
      ]),
    );
    const blockedOut = join(work, "blocked-out-file");
    writeFileSync(blockedOut, "not a dir");
    const blockedRes = spawnSync(
      process.execPath,
      [
        join(BENCH_DIR, "score.mjs"),
        "--arm",
        `pass=${passArm}`,
        "--bin",
        CLI_BIN,
        "--viewports",
        touchVpPath,
        "--out-dir",
        blockedOut,
        "--save-screenshots",
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
    assert.equal(
      blockedRes.signal,
      null,
      `score.mjs hung on blocked screenshot dir: ${blockedRes.stderr}`,
    );
    assert.notEqual(blockedRes.status, 0);

    process.stdout.write("PASS: score.mjs CLI end-to-end verify + summary.json/summary.md\n");
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
};

testBriefsSchema();
testScorerMath();
testBlindRoundTrip();
testScoreCliEndToEnd();
process.stdout.write("All authoring-bench self-tests passed.\n");
