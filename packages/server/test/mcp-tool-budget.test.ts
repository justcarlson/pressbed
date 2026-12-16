/**
 * `/mcp` lists the built-in tools and the cartridge tools together; the whole list stays within
 * the budget that a client can load.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { api, Server, serverLayer } from "./support/blackbox.ts";

const MAX_TOOLS = 40;

describe("/mcp tool budget", () => {
  it.layer(serverLayer())("over HTTP", (it) => {
    it.effect("lists comment and chat tools within the budget", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const listed = yield* api(server, "/mcp", {
          json: { jsonrpc: "2.0", id: 1, method: "tools/list" },
        });
        assert.strictEqual(listed.status, 200);
        const names = (listed.body["result"].tools as ReadonlyArray<{ name: string }>).map(
          (tool) => tool.name,
        );
        assert.isAtMost(names.length, MAX_TOOLS);
        for (const name of ["comment_list", "comment_reply", "comment_resolve", "chat_get"]) {
          assert.include(names, name);
        }
        assert.strictEqual(new Set(names).size, names.length, "no duplicate tool name");
      }),
    );
  });
});
