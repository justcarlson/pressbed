/* oxlint-disable executor/no-json-parse,executor/no-try-catch-or-throw -- test reads the command's JSON output and catches errors to assert on them */
/** `pressbed node`: its arguments and its `status` report, with no server and no T3 involved. */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ctx } from "../src/base.ts";
import { nodeMain } from "../src/node.ts";

const run = async (
  argv: ReadonlyArray<string>,
  env: Record<string, string> = {},
): Promise<{ code: number; out: string; err: string }> => {
  const home = mkdtempSync(join(tmpdir(), "pressbed-node-cli-"));
  let out = "";
  let err = "";
  const ctx: Ctx = {
    env: {
      PRESSBED_BASE_URL: "https://pressbed.example",
      PRESSBED_API_KEY: "node-key-for-tests",
      PRESSBED_NODE_T3_URL: "http://127.0.0.1:3773",
      T3CODE_HOME: join(home, "no-t3"),
      ...env,
    },
    home,
    cwd: home,
    out: (text) => {
      out += text;
    },
    err: (text) => {
      err += text;
    },
    stdin: async () => "",
    readSecretLine: async () => "",
    warned: new Set(),
  };
  try {
    const code = await Effect.runPromise(nodeMain(ctx, argv));
    return { code, out, err };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

describe("pressbed node", () => {
  it("prints usage and refuses an unknown command", async () => {
    const help = await run(["--help"]);
    assert.strictEqual(help.code, 0);
    assert.include(help.out, "pressbed node start");
    assert.include(help.out, "PRESSBED_NODE_TRIGGER_MIN_ROLE");
    assert.strictEqual((await run([])).code, 2);
    const unknown = await run(["frobnicate"]);
    assert.strictEqual(unknown.code, 2);
    assert.include(unknown.err, "unknown command");
  });

  it("reports what it would use, and never prints the key", async () => {
    const result = await run(["status", "--json", "--host", "box-1"]);
    assert.strictEqual(result.code, 0, result.err);
    const parsed = JSON.parse(result.out) as Record<string, unknown>;
    assert.strictEqual(parsed["base"], "https://pressbed.example");
    assert.strictEqual(parsed["host"], "box-1");
    assert.strictEqual(parsed["triggerMinRole"], 4);
    assert.strictEqual(parsed["adapter"], "http");
    assert.strictEqual(parsed["t3Url"], "http://127.0.0.1:3773");
    assert.notInclude(result.out + result.err, "node-key-for-tests");
  });

  it("reads the trigger role from the environment and refuses one below the floor", async () => {
    const wide = await run(["status", "--json"], { PRESSBED_NODE_TRIGGER_MIN_ROLE: "interactor" });
    assert.strictEqual(JSON.parse(wide.out)["triggerMinRole"], 3);
    for (const bad of ["commenter", "2", "0", "nobody"]) {
      const result = await run(["status"], { PRESSBED_NODE_TRIGGER_MIN_ROLE: bad });
      assert.notStrictEqual(result.code, 0, bad);
      assert.include(result.err, "trigger min role");
    }
  });

  it("refuses an unsafe host name, a non-loopback T3 URL and a plain http server", async () => {
    for (const host of ["has space", "../x", "-lead", "a".repeat(80)]) {
      const result = await run(["status", "--host", host]);
      assert.notStrictEqual(result.code, 0, host);
      assert.include(result.err, "--host");
    }
    const remote = await run(["status"], { PRESSBED_NODE_T3_URL: "http://203.0.113.9:3773" });
    assert.notStrictEqual(remote.code, 0);
    const plain = await run(["status"], { PRESSBED_BASE_URL: "http://pressbed.example" });
    assert.notStrictEqual(plain.code, 0);
  });

  it("needs a usable binary for the command-line adapter", async () => {
    const result = await run(["status", "--adapter", "cli"]);
    assert.notStrictEqual(result.code, 0);
    assert.include(result.err, "t3 binary");
  });
});
