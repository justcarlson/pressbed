#!/usr/bin/env node
/**
 * Anonymized blind craft-judge packet builder and unblinder for the Pressbed authoring benchmark.
 *
 * Subcommands:
 *   prepare  Shuffle arm outputs into blind-packets/sub-01..sub-NN + separate blinding-key.json
 *   unblind  Validate judge scores (D1-D6, 0-10) and map them back to arms
 */
import { randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const BENCH_DIR = import.meta.dirname;
const REPO_ROOT = resolve(BENCH_DIR, "../../..");
const DEFAULT_BRIEFS = join(BENCH_DIR, "briefs.json");
const DEFAULT_RUBRIC = join(REPO_ROOT, "evals/ui/rubric.json");
const CRAFT_FLOOR = 9.5;
const DIMENSION_IDS = ["D1", "D2", "D3", "D4", "D5", "D6"];

const round4 = (n) => Math.round(n * 10000) / 10000;
const isFiniteNumber = (v) => typeof v === "number" && Number.isFinite(v);
const readJson = (filePath) => JSON.parse(readFileSync(filePath, "utf8"));

const parseKeyValue = (raw, flagName) => {
  const idx = raw.indexOf("=");
  if (idx <= 0 || idx === raw.length - 1) {
    throw new Error(`${flagName} expects NAME=PATH, got "${raw}"`);
  }
  return [raw.slice(0, idx).trim(), resolve(raw.slice(idx + 1).trim())];
};

/** Deterministic string hash (xmur3) for repeatable PRNG seeding. */
const hashSeed = (seedText) => {
  let h = 1779033703 ^ seedText.length;
  for (let i = 0; i < seedText.length; i++) {
    h = Math.imul(h ^ seedText.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  return () => {
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489905);
    return (h ^= h >>> 16) >>> 0;
  };
};

/** Mulberry32 deterministic PRNG returning values in [0, 1). */
const mulberry32 = (seed) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** Deterministically Fisher-Yates shuffle a shallow copy of `items`. */
export const seededShuffle = (items, seedText) => {
  const seedFn = hashSeed(String(seedText));
  const rand = mulberry32(seedFn());
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
};

const findScreenshotDir = (armName, armDir, briefId, screenshotsDir) => {
  const candidates = [];
  if (screenshotsDir) {
    candidates.push(join(screenshotsDir, armName, briefId));
  }
  candidates.push(join(armDir, "screenshots", briefId));
  candidates.push(join(armDir, briefId));
  return candidates.find((dir) => existsSync(dir) && statSync(dir).isDirectory()) ?? null;
};

const copyPngs = (srcDir, destDir) => {
  if (!srcDir) return [];
  const pngs = readdirSync(srcDir)
    .filter((name) => name.endsWith(".png"))
    .toSorted();
  if (pngs.length === 0) return [];
  mkdirSync(destDir, { recursive: true });
  for (const name of pngs) {
    copyFileSync(join(srcDir, name), join(destDir, name));
  }
  return pngs;
};

/** Build the self-contained blind craft judge prompt aligned to `evals/ui/rubric.json`. */
export const buildJudgePrompt = ({ rubric, manifest }) => {
  const dimensions = (rubric.dimensions ?? []).filter((d) => DIMENSION_IDS.includes(d.id));
  const lines = [
    "# Blind UI Craft Evaluation Packet",
    "",
    `Score each anonymized submission in \`blind-packets/\` independently using Pressbed rubric v${rubric.version ?? "unknown"}.`,
    `Scale: **0 to 10** per dimension. Convergence floor: **>= ${CRAFT_FLOOR.toFixed(1)}** overall and on each dimension.`,
    "",
    "Do not try to guess which model, arm, or CLI version produced a submission.",
    "Do not compare token counts or latency. Judge only the HTML artifact, screenshots, and brief acceptance.",
    "",
    "## Rubric Dimensions (D1–D6)",
    "",
  ];
  for (const d of dimensions) {
    lines.push(
      `### ${d.id}: ${d.name}`,
      d.description,
      `- Low (0–4): ${d.anchors?.low ?? ""}`,
      `- Mid (5–8): ${d.anchors?.mid ?? ""}`,
      `- High (9.5–10): ${d.anchors?.high ?? ""}`,
      "",
    );
  }
  lines.push(
    "## Authoring-Specific Craft Checks",
    "",
    "- **Pure-Space discipline**: Separate ordinary sections with whitespace and typography. Flag boxed cards, drop shadows, heavy borders, and accent stripes.",
    "- **Chart legibility**: Verify readable axis labels, units, baselines, non-overlapping ticks, colorblind-safe series distinction, and legend swatch accuracy.",
    "- **Light and dark parity**: Confirm crisp contrast (WCAG >= 4.5:1 normal text, >= 3.0:1 large text) and visible marks in both light and dark modes.",
    "- **Responsive layout**: Inspect `desktop` (1440×900), `folded-landscape` (594×368), and `mobile` (390×844) first, then all remaining viewports for clipping, wrapping, overflow, and touch targets.",
    "- **Brief fidelity**: Verify required tables, charts, `<details>` blocks, interactive controls, diagrams, or 4-slide deck structure match `brief.json`.",
    "",
    "## Submissions",
    "",
    "| Submission | Brief ID | Screenshots | HTML |",
    "| --- | --- | ---: | --- |",
  );
  for (const sub of manifest.submissions) {
    lines.push(
      `| \`${sub.id}\` | \`${sub.briefId}\` | ${sub.screenshots.length} | \`${sub.id}/page.html\` |`,
    );
  }
  lines.push(
    "",
    "## Required JSON Output",
    "",
    "Return one JSON object matching this schema:",
    "",
    "```json",
    JSON.stringify(
      {
        judgeId: "judge-01",
        submissions: {
          "sub-01": {
            D1: 9.6,
            D2: 9.5,
            D3: 9.7,
            D4: 9.6,
            D5: 9.5,
            D6: 9.5,
            defects: [],
            notes: "Concise evidence citing viewport and theme.",
          },
        },
      },
      null,
      2,
    ),
    "```",
    "",
  );
  return lines.join("\n");
};

/** Shuffle arm outputs into anonymized packets plus a separate `blinding-key.json`. */
export const prepareBlindPackets = ({
  arms,
  outDir,
  briefsPath = DEFAULT_BRIEFS,
  rubricPath = DEFAULT_RUBRIC,
  screenshotsDir = undefined,
  seed = randomBytes(16).toString("hex"),
}) => {
  const briefsDoc = readJson(briefsPath);
  const rubric = readJson(rubricPath);
  const briefById = new Map(briefsDoc.briefs.map((b) => [b.id, b]));
  const candidates = [];

  for (const [armName, armDir] of arms) {
    for (const brief of briefsDoc.briefs) {
      const htmlPath = join(armDir, `${brief.id}.html`);
      if (!existsSync(htmlPath)) continue;
      candidates.push({
        arm: armName,
        armDir,
        briefId: brief.id,
        htmlPath,
        screenshotSrcDir: findScreenshotDir(armName, armDir, brief.id, screenshotsDir),
      });
    }
  }
  if (candidates.length === 0) {
    throw new Error("No <brief-id>.html files found in the supplied arm directories.");
  }

  const ordered = seededShuffle(candidates, seed);
  const padWidth = Math.max(2, String(ordered.length).length);
  const packetsRoot = join(outDir, "blind-packets");
  rmSync(packetsRoot, { recursive: true, force: true });
  mkdirSync(packetsRoot, { recursive: true });

  const manifestSubmissions = [];
  const keySubmissions = {};

  ordered.forEach((item, index) => {
    const subId = `sub-${String(index + 1).padStart(padWidth, "0")}`;
    const subDir = join(packetsRoot, subId);
    mkdirSync(subDir, { recursive: true });
    copyFileSync(item.htmlPath, join(subDir, "page.html"));
    const screenshots = copyPngs(item.screenshotSrcDir, join(subDir, "screenshots"));
    const brief = briefById.get(item.briefId);
    // Keep only neutral brief fields in the blind packet. Never include meta.json or arm names.
    writeFileSync(
      join(subDir, "brief.json"),
      JSON.stringify(
        {
          id: brief.id,
          title: brief.title,
          pack: brief.pack,
          archetype: brief.archetype,
          deck: brief.deck,
          expectedFeatures: brief.expectedFeatures,
          prompt: brief.prompt,
          data: brief.data,
          acceptance: brief.acceptance,
        },
        null,
        2,
      ) + "\n",
    );
    manifestSubmissions.push({
      id: subId,
      briefId: item.briefId,
      html: `${subId}/page.html`,
      brief: `${subId}/brief.json`,
      screenshots: screenshots.map((name) => `${subId}/screenshots/${name}`),
    });
    keySubmissions[subId] = {
      arm: item.arm,
      briefId: item.briefId,
      sourceHtml: item.htmlPath,
    };
  });

  const manifest = {
    version: "1.0.0",
    rubricVersion: rubric.version ?? null,
    craftFloor: CRAFT_FLOOR,
    dimensions: DIMENSION_IDS,
    submissionCount: manifestSubmissions.length,
    submissions: manifestSubmissions,
  };
  const prompt = buildJudgePrompt({ rubric, manifest });
  const key = {
    version: "1.0.0",
    seed: String(seed),
    createdAt: new Date().toISOString(),
    rubricVersion: rubric.version ?? null,
    craftFloor: CRAFT_FLOOR,
    submissionCount: manifestSubmissions.length,
    submissions: keySubmissions,
  };

  const manifestPath = join(packetsRoot, "manifest.json");
  const promptPath = join(packetsRoot, "judge-prompt.md");
  const keyPath = join(outDir, "blinding-key.json");
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  writeFileSync(promptPath, prompt);
  writeFileSync(keyPath, JSON.stringify(key, null, 2) + "\n");

  return { packetsRoot, manifestPath, promptPath, keyPath, manifest, key };
};

const normalizeJudgePayloads = (raw) => {
  if (raw && typeof raw === "object" && Array.isArray(raw.judges)) {
    return raw.judges.map((j, idx) => ({
      judgeId: typeof j.judgeId === "string" ? j.judgeId : `judge-${idx + 1}`,
      submissions: j.submissions ?? {},
    }));
  }
  if (raw && typeof raw === "object" && raw.submissions && !Array.isArray(raw.submissions)) {
    return [
      {
        judgeId: typeof raw.judgeId === "string" ? raw.judgeId : "judge-1",
        submissions: raw.submissions,
      },
    ];
  }
  if (Array.isArray(raw)) {
    const map = {};
    for (const entry of raw) {
      if (entry && typeof entry.submissionId === "string") {
        map[entry.submissionId] = entry;
      }
    }
    return [{ judgeId: "judge-1", submissions: map }];
  }
  throw new Error("Unsupported judge scores JSON format.");
};

const validateDimensionScores = (entry, context) => {
  const dims = {};
  for (const dim of DIMENSION_IDS) {
    const value = entry?.[dim];
    if (!isFiniteNumber(value) || value < 0 || value > 10) {
      throw new Error(`${context} has invalid ${dim} score (${String(value)}); expected 0..10.`);
    }
    dims[dim] = round4(value);
  }
  const overall = round4(
    DIMENSION_IDS.reduce((acc, dim) => acc + dims[dim], 0) / DIMENSION_IDS.length,
  );
  return { dims, overall };
};

/** Unblind and aggregate judge scores back to arm names. */
export const unblindScores = ({ key, judgeScores }) => {
  const expectedIds = Object.keys(key.submissions ?? {}).toSorted();
  if (expectedIds.length === 0) {
    throw new Error("blinding-key.json has no submissions.");
  }
  const expectedSet = new Set(expectedIds);
  const judges = normalizeJudgePayloads(judgeScores);
  if (judges.length === 0) {
    throw new Error("Judge scores file contains no judge records.");
  }

  const perSubRecords = new Map(expectedIds.map((id) => [id, []]));
  for (const judge of judges) {
    const seen = new Set();
    for (const [subId, entry] of Object.entries(judge.submissions ?? {})) {
      if (!expectedSet.has(subId)) {
        throw new Error(`Judge "${judge.judgeId}" scored unknown submission "${subId}".`);
      }
      seen.add(subId);
      const { dims, overall } = validateDimensionScores(entry, `${judge.judgeId}/${subId}`);
      perSubRecords.get(subId).push({
        judgeId: judge.judgeId,
        dimensions: dims,
        overall,
        defects: Array.isArray(entry.defects) ? entry.defects : [],
        notes: typeof entry.notes === "string" ? entry.notes : "",
      });
    }
    for (const id of expectedIds) {
      if (!seen.has(id)) {
        throw new Error(`Judge "${judge.judgeId}" is missing submission "${id}".`);
      }
    }
  }

  const submissions = [];
  const armBuckets = new Map();

  for (const subId of expectedIds) {
    const mapping = key.submissions[subId];
    const records = perSubRecords.get(subId);
    const dimMeans = {};
    for (const dim of DIMENSION_IDS) {
      dimMeans[dim] = round4(
        records.reduce((acc, r) => acc + r.dimensions[dim], 0) / records.length,
      );
    }
    const overall = round4(records.reduce((acc, r) => acc + r.overall, 0) / records.length);
    const item = {
      submissionId: subId,
      arm: mapping.arm,
      briefId: mapping.briefId,
      judge_count: records.length,
      dimensions: dimMeans,
      overall,
      craft_floor_pass:
        overall >= CRAFT_FLOOR && DIMENSION_IDS.every((d) => dimMeans[d] >= CRAFT_FLOOR),
      judges: records,
    };
    submissions.push(item);
    const bucket = armBuckets.get(mapping.arm) ?? [];
    bucket.push(item);
    armBuckets.set(mapping.arm, bucket);
  }

  const arms = {};
  for (const [armName, items] of [...armBuckets.entries()].toSorted(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const scores = items.map((i) => i.overall);
    const dimMeans = {};
    for (const dim of DIMENSION_IDS) {
      dimMeans[dim] = round4(items.reduce((acc, i) => acc + i.dimensions[dim], 0) / items.length);
    }
    const meanScore = round4(scores.reduce((acc, s) => acc + s, 0) / scores.length);
    const minScore = round4(Math.min(...scores));
    arms[armName] = {
      submission_count: items.length,
      mean_rubric_score: meanScore,
      min_rubric_score: minScore,
      dimension_means: dimMeans,
      scores,
      rubric_craft_floor: CRAFT_FLOOR,
      rubric_floor_pass: items.length > 0 && items.every((item) => item.craft_floor_pass),
    };
  }

  return {
    version: "1.0.0",
    unblindedAt: new Date().toISOString(),
    rubricVersion: key.rubricVersion ?? null,
    craftFloor: CRAFT_FLOOR,
    judgeCount: judges.length,
    arms,
    submissions,
  };
};

const usageText = () => `Usage:
  node evals/ui/authoring-bench/blind.mjs prepare [options]
    --arm NAME=DIR          Arm directory (repeatable)
    --arms-dir DIR          Auto-discover arm subdirectories inside DIR
    --out-dir DIR           Output directory for blind-packets/ and blinding-key.json
    --briefs PATH           Briefs JSON (default: evals/ui/authoring-bench/briefs.json)
    --rubric PATH           Rubric JSON (default: evals/ui/rubric.json)
    --screenshots-dir DIR   Optional root directory (<dir>/<arm>/<brief-id>/*.png)
    --seed TEXT             Optional deterministic shuffle seed

  node evals/ui/authoring-bench/blind.mjs unblind [options]
    --key PATH              Path to blinding-key.json
    --scores PATH           Path to judge scores JSON
    --out PATH              Output rubric-scores.json path
`;

const main = () => {
  const [subcommand, ...rest] = process.argv.slice(2);
  if (!subcommand || subcommand === "--help" || subcommand === "-h") {
    process.stdout.write(usageText());
    return;
  }
  if (subcommand === "prepare") {
    const arms = new Map();
    let armsDir;
    let outDir;
    let briefsPath = DEFAULT_BRIEFS;
    let rubricPath = DEFAULT_RUBRIC;
    let screenshotsDir;
    let seed;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--arm") {
        const [name, dir] = parseKeyValue(rest[++i] ?? "", "--arm");
        arms.set(name, dir);
      } else if (arg === "--arms-dir") {
        armsDir = resolve(rest[++i] ?? "");
      } else if (arg === "--out-dir") {
        outDir = resolve(rest[++i] ?? "");
      } else if (arg === "--briefs") {
        briefsPath = resolve(rest[++i] ?? "");
      } else if (arg === "--rubric") {
        rubricPath = resolve(rest[++i] ?? "");
      } else if (arg === "--screenshots-dir") {
        screenshotsDir = resolve(rest[++i] ?? "");
      } else if (arg === "--seed") {
        seed = rest[++i] ?? "";
      } else {
        throw new Error(`Unknown prepare argument: ${arg}`);
      }
    }
    if (armsDir) {
      for (const entry of readdirSync(armsDir).toSorted()) {
        const full = join(armsDir, entry);
        if (statSync(full).isDirectory() && !arms.has(entry)) arms.set(entry, full);
      }
    }
    if (arms.size === 0) throw new Error("Provide at least one --arm NAME=DIR or --arms-dir DIR.");
    if (!outDir) throw new Error("Provide --out-dir DIR.");
    const res = prepareBlindPackets({
      arms: [...arms.entries()],
      outDir,
      briefsPath,
      rubricPath,
      screenshotsDir,
      ...(seed !== undefined ? { seed } : {}),
    });
    process.stdout.write(
      `Prepared ${res.manifest.submissionCount} blind packets in ${res.packetsRoot}\n` +
        `Judge prompt: ${res.promptPath}\n` +
        `Blinding key (keep separate from judge): ${res.keyPath}\n`,
    );
    return;
  }
  if (subcommand === "unblind") {
    let keyPath;
    let scoresPath;
    let outPath;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i];
      if (arg === "--key") keyPath = resolve(rest[++i] ?? "");
      else if (arg === "--scores") scoresPath = resolve(rest[++i] ?? "");
      else if (arg === "--out") outPath = resolve(rest[++i] ?? "");
      else throw new Error(`Unknown unblind argument: ${arg}`);
    }
    if (!keyPath || !scoresPath || !outPath) {
      throw new Error("unblind requires --key, --scores, and --out.");
    }
    const result = unblindScores({
      key: readJson(keyPath),
      judgeScores: readJson(scoresPath),
    });
    mkdirSync(resolve(outPath, ".."), { recursive: true });
    writeFileSync(outPath, JSON.stringify(result, null, 2) + "\n");
    process.stdout.write(`Wrote unblinded rubric scores to ${outPath}\n`);
    return;
  }
  throw new Error(`Unknown subcommand "${subcommand}". Use prepare or unblind.`);
};

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`blind.mjs error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
