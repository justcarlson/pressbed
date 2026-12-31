/** Check the server's actual discovery projection without starting a listener or reading keys. */
import { Effect, Schema } from "effect";
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { INSTRUCTIONS, listedTools } from "../packages/server/src/http/routes/mcp.ts";

const config = join(import.meta.dirname, "mcp");
const binary =
  process.env["MCP_GATEWAY_CHECK_BIN"] ||
  [
    join(homedir(), ".local/bin/mcp-gateway-check"),
    join(homedir(), ".local/src/mcp-gateway-spec/dist/mcp-gateway-check.mjs"),
  ].find(existsSync) ||
  "mcp-gateway-check";

// Reviewed independently of the server hints. Unknown tools require approval.
const reads = new Set([
  "list_drafts",
  "search_drafts",
  "get_draft",
  "read_text",
  "list_artifacts",
  "get_artifact",
  "list_versions",
  "read_file",
  "list_documents",
  "get_document",
  "list_comments",
  "list_chats",
  "get_chat",
  "list_prompts",
  "get_prompt",
]);
const report = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      not_checked: Schema.Array(Schema.Unknown),
      summary: Schema.Struct({ error: Schema.Int, warning: Schema.Int, waived: Schema.Int }),
    }),
  ),
);

const run = (label: string, args: readonly string[]) => {
  const result = spawnSync(
    binary.endsWith(".mjs") ? process.execPath : binary,
    [
      ...(binary.endsWith(".mjs") ? [binary] : []),
      ...args,
      "--mcp-revision",
      "2025-11-25",
      "--fail-on",
      "warning",
      "--format",
      "json",
    ],
    { encoding: "utf8" },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const parsed = report(result.stdout);
  assert.deepEqual(parsed.not_checked, [], result.stdout);
  assert.equal(parsed.summary.error + parsed.summary.warning, 0, result.stdout);
  console.log(label, parsed);
};

Effect.runSync(
  Effect.acquireUseRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "pressbed-mcp-"))),
    (dir) =>
      Effect.sync(() => {
        const tools = listedTools("rw").map((tool) => {
          const readOnly = reads.has(tool.name);
          assert.equal(tool.annotations.readOnlyHint, readOnly, tool.name);
          return {
            ...tool,
            readOnly,
            approval: readOnly ? "none" : "required",
            kindConfirmed: true,
          };
        });
        assert.equal(tools.length, 40);
        const group = join(dir, "pressbed.json");
        const flat = join(dir, "tools.json");
        writeFileSync(
          group,
          JSON.stringify({
            slug: "pressbed",
            name: "Pressbed",
            source: "mcp",
            routers: [
              {
                path: "",
                title: "Pressbed",
                description:
                  "Use Pressbed to search, store and edit drafts, files, artifacts and reusable prompts.",
              },
            ],
            instructions: INSTRUCTIONS,
            tools,
          }),
        );
        writeFileSync(flat, JSON.stringify({ tools }));
        run("Pressbed group", [
          "check",
          group,
          "--namespace",
          "path",
          "--waivers",
          join(config, "group.toml"),
        ]);
        run("Native tools/list", [
          "check",
          flat,
          "--namespace",
          "none",
          "--waivers",
          join(config, "native.toml"),
        ]);
        run("Changes since v0.14.0", [
          "diff",
          join(config, "v0.14.0.json"),
          flat,
          "--aliases",
          join(config, "aliases.toml"),
        ]);
      }),
    (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
  ),
);
