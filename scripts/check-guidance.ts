/** Offline lint for agent instructions and the examples shipped to users. */
import { Option, Schema } from "effect";
import { globSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { relative } from "node:path";
import { parseEnv } from "node:util";
import { parseDocument } from "yaml";
import { SUFFIXES } from "../packages/cloudflare/src/env.ts";
import { EMAIL_RE } from "../packages/core/src/schemas.ts";
import { findAll } from "../packages/public-share/src/scanner.ts";
import {
  REQUIRED_SUFFIXES,
  parseSweepInterval,
} from "../packages/server/src/http/public-share-config.ts";
import { verifyHtml } from "../packages/ui/src/verify.ts";
import { TARGETS, bundle } from "../packages/ui/src/bundler.ts";
import { commandProblem } from "./command-examples.ts";

const read = (file: string) => readFileSync(file, "utf8");
const errors: string[] = [];
const rules = new Set([
  "CLAUDE.md",
  "skills/tailplan/SKILL.md",
  "skills/pressbed/SKILL.md#Examples",
  "skills/pressbed/SKILL.md#Frontmatter",
]);
const pages: Record<string, string> = {};
const mapFile = "ENFORCEMENT.md";
const agentFiles = globSync("**/AGENTS.md", {
  exclude: ["**/node_modules/**", "**/dist/**", ".git/**"],
});
const skillHeader = Schema.Struct({
  name: Schema.String,
  description: Schema.Trimmed.check(Schema.isNonEmpty()),
  metadata: Schema.Struct({ visibility: Schema.Literal("exported") }),
});
const decodeHeader = Schema.decodeUnknownOption(skillHeader, { onExcessProperty: "error" });

function instructions(file: string, skill?: string) {
  const source = read(file);
  pages[file] = source;
  let body = source;
  if (skill) {
    const front = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/u.exec(source);
    if (!front) return errors.push(file + ": missing frontmatter");
    const yaml = parseDocument(front[1] ?? "");
    if (
      yaml.errors.length ||
      !Option.exists(decodeHeader(yaml.toJS()), (header) => header.name === skill)
    )
      errors.push(file + ": expected folder name, description and exported visibility");
    body = source.slice(front[0].length);
    if (skill === "tailplan") {
      if (!/^\[[^\]\n]+\]\(\.\.\/pressbed\/SKILL\.md\)$/u.test(body.trim()))
        errors.push(file + ": the legacy skill must only link to Pressbed");
      return;
    }
  }
  for (const [i, line] of body.split(/\r?\n/u).entries()) {
    if (!line.trim() || /^## +.+$/u.test(line)) continue;
    const lead = /^- \*\*([^*]+)\*\* .+$/u.exec(line)?.[1];
    if (!lead) {
      errors.push(file + ": expected one rule with a bold lead on body line " + (i + 1));
      continue;
    }
    const id = file + "#" + lead;
    if (rules.has(id)) errors.push("duplicate rule " + id);
    rules.add(id);
  }
}

function mapping() {
  const table = read(mapFile);
  pages[mapFile] = table;
  for (const line of table.split(/\r?\n/u)) {
    if (!line.startsWith("|") || line.startsWith("| Rule |") || line.startsWith("| ---")) continue;
    const [left, id, kind, paths, right, ...extra] = line.split("|").map((cell) => cell.trim());
    if (left || !id || !kind || !paths || right !== "" || extra.length || !rules.delete(id)) {
      errors.push(mapFile + ": invalid, duplicate or stale row " + id);
      continue;
    }
    if (kind === "judgment" && paths === "-") continue;
    if (kind !== "hook + prose" && kind !== "enforceable") errors.push(id + ": invalid coverage");
    for (const path of paths.split(/\s+/u)) {
      if (
        path.startsWith("../") ||
        !statSync(path, { throwIfNoEntry: false })?.isFile() ||
        relative(".", realpathSync(path)) !== path
      )
        errors.push(id + ": missing or non-repository enforcer " + path);
    }
  }
  for (const id of rules) errors.push("unmapped rule " + id);
}

const contract = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({ variables: Schema.Array(Schema.Struct({ name: Schema.String })) }),
  ),
)(read("packages/core/env-contract.json"));
const names = new Set(contract.variables.map(({ name }) => name));
const workerNames = new Set(SUFFIXES.map((suffix) => "PRESSBED_" + suffix));

function recipe(file: string, block: string) {
  const env = parseEnv(block);
  const required = (keys: string[]) => {
    for (const key of keys)
      if (!env["PRESSBED_" + key]) errors.push(file + ": missing PRESSBED_" + key);
  };
  if (file === "docs/auth-oidc.md") {
    required(["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET_FILE", "SESSION_SECRET_FILE"]);
    if (URL.parse(env.PRESSBED_OIDC_ISSUER ?? "")?.protocol !== "https:")
      errors.push(file + ": use an HTTPS issuer");
    for (const list of [env.PRESSBED_ADMIN_EMAILS, env.PRESSBED_VIEWER_EMAILS]) {
      if (
        list &&
        (env.PRESSBED_RBAC_POLICY_FILE || list.split(",").some((v) => !EMAIL_RE.test(v.trim())))
      )
        errors.push(file + ": invalid or conflicting email policy");
    }
  }
  if (file === "docs/public-sharing.md") {
    required([...REQUIRED_SUFFIXES]);
    if (!env.PRESSBED_PUBLIC_HOST) required(["PUBLIC_HOST_S", "PUBLIC_HOST_SHARE"]);
    if (
      env.PRESSBED_PUBLIC_SWEEP_INTERVAL &&
      !parseSweepInterval(env.PRESSBED_PUBLIC_SWEEP_INTERVAL)
    )
      errors.push(file + ": invalid sweep interval");
  }
}

for (const file of agentFiles) instructions(file);
if (
  !agentFiles.includes("AGENTS.md") ||
  !lstatSync("CLAUDE.md").isSymbolicLink() ||
  readlinkSync("CLAUDE.md") !== "AGENTS.md"
)
  errors.push("CLAUDE.md must point to the root AGENTS.md");
for (const name of ["pressbed", "tailplan"]) instructions("skills/" + name + "/SKILL.md", name);
mapping();

for (const file of globSync(["docs/**/*.md", "evals/**/README.md"])) pages[file] = read(file);
const client = Schema.fromJsonString(
  Schema.Struct({
    mcpServers: Schema.Struct({
      pressbed: Schema.Struct({
        type: Schema.Literal("http"),
        url: Schema.String.check(Schema.isPattern(/^https:\/\/[^/?#@]+\/mcp$/u)),
        headers: Schema.Struct({ Authorization: Schema.Literal("Bearer ${PRESSBED_API_KEY}") }),
      }),
    }),
  }),
);
const example = pages["docs/mcp.md"]?.match(/^```json\r?\n([\s\S]*?)^```/mu)?.[1];
if (!example || Option.isNone(Schema.decodeOption(client)(example)))
  errors.push("docs/mcp.md: expected an HTTPS /mcp client with an environment key");

const sensitive = findAll(pages);
for (const { page, line, rule } of sensitive) errors.push(page + ":" + line + ": " + rule);
for (const key of workerNames) if (!names.has(key)) errors.push("unknown Worker binding " + key);
for (const [file, text] of Object.entries(pages)) {
  // Never echo a sensitive value in an argument diagnostic.
  if (sensitive.some(({ page }) => page === file)) continue;
  for (const [key] of text.matchAll(/\bPRESSBED_[A-Z0-9_]+\b(?!\*)/gu)) {
    if (!names.has(key) || (file === "docs/cloudflare.md" && !workerNames.has(key)))
      errors.push(file + ": unknown setting " + key);
  }
  const blocks = [...text.matchAll(/^```env\r?\n([\s\S]*?)^```\s*$/gmu)];
  if ((file === "docs/auth-oidc.md" || file === "docs/public-sharing.md") && !blocks.length)
    errors.push(file + ": missing env recipe");
  for (const block of blocks) recipe(file, block[1] ?? "");
  for (const [i, line] of text.split(/\r?\n/u).entries()) {
    for (const match of line.matchAll(
      /(?:^\s*|`)(?:npx (?:-y )?)?pressbed(?:-public)? ([^`]+)(?=`|$)/gu,
    )) {
      const problem = commandProblem(match[1] ?? "");
      if (problem) errors.push(file + ":" + (i + 1) + ": " + problem);
    }
  }
}

for (const file of globSync("packages/ui/assets/examples/*.html")) {
  const page = read(file);
  for (const target of TARGETS) {
    const report = verifyHtml(bundle(page, target)[0]);
    for (const issue of [...report.errors, ...report.warnings])
      errors.push(file + " (" + target + "): " + issue.code);
  }
}

if (errors.length) {
  console.error(errors.join("\n"));
  process.exitCode = 1;
} else console.log("Checked Pressbed rules, skill metadata, commands, settings and HTML examples.");
