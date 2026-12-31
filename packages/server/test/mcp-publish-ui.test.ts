/**
 * Black-box tests for the `pressbed_publish_ui` MCP tool over HTTP against a real `main.ts` server.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { api, send, Server, serverLayer } from "./support/blackbox.ts";
import type { ApiRes, Running } from "./support/blackbox.ts";

const MAX_TOOLS = 40;

const BAR_SPEC = {
  id: "sales",
  title: "Quarterly sales",
  data: [
    { id: "q1", label: "Q1", x: "Q1", y: 12, series: "Actual" },
    { id: "q2", label: "Q2", x: "Q2", y: 18, series: "Actual" },
    { id: "q1p", label: "Q1", x: "Q1", y: 10, series: "Plan" },
    { id: "q2p", label: "Q2", x: "Q2", y: 15, series: "Plan" },
  ],
  marks: [{ type: "bar" }],
};

const VALID_HTML =
  '<!doctype html><html lang="en"><head>' +
  '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<meta name="pressbed-ui" content="1 pack=grid archetype=decision">' +
  "<title>MCP chart</title></head>" +
  "<body><main><h1>MCP chart</h1>" +
  `<figure data-slot="viz"><script type="application/json" data-viz-data>${JSON.stringify(BAR_SPEC)}</script></figure>` +
  "</main></body></html>";

const INVALID_HTML =
  '<!doctype html><html lang="en"><head>' +
  '<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">' +
  '<meta name="pressbed-ui" content="1 pack=grid archetype=decision">' +
  "<title>Invalid</title></head>" +
  '<body><main><h1>Invalid</h1><img src="https://example.com/blocked.png" alt="blocked"></main></body></html>';

const issued = new Map<string, string>();

const key = (server: Running, scope: string) =>
  Effect.gen(function* () {
    const cached = issued.get(`${server.port}:${scope}`);
    if (cached !== undefined) return cached;
    const made = yield* api(server, "/api/api-keys", { json: { name: `${scope}-ui-key`, scope } });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    const token = String(made.body["token"]);
    issued.set(`${server.port}:${scope}`, token);
    return token;
  });

const rpc = (server: Running, token: string | undefined, method: string, params?: unknown) =>
  api(server, "/mcp", {
    json: { jsonrpc: "2.0", id: 1, method, params },
    ...(token === undefined ? {} : { token }),
  });

const call = (server: Running, token: string | undefined, name: string, args: unknown = {}) =>
  rpc(server, token, "tools/call", { name, arguments: args });

const toolResult = (reply: ApiRes): Record<string, unknown> => {
  assert.strictEqual(reply.status, 200, JSON.stringify(reply.body));
  return reply.body["result"] as Record<string, unknown>;
};

describe("MCP pressbed_publish_ui", () => {
  it.layer(serverLayer(), { timeout: 60_000 })("over HTTP", (it) => {
    it.effect(
      "lists pressbed_publish_ui for rw keys within MAX_TOOLS and hides it from ro keys",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const rw = yield* key(server, "rw");
          const ro = yield* key(server, "ro");

          const rwList = yield* rpc(server, rw, "tools/list");
          assert.strictEqual(rwList.status, 200);
          const rwTools = rwList.body["result"].tools as ReadonlyArray<{
            readonly name: string;
            readonly annotations: { readonly readOnlyHint: boolean };
            readonly inputSchema: { readonly properties?: Record<string, unknown> };
          }>;
          assert.isAtMost(rwTools.length, MAX_TOOLS);
          const found = rwTools.find((item) => item.name === "pressbed_publish_ui");
          assert.isDefined(found);
          assert.strictEqual(found?.annotations.readOnlyHint, false);
          assert.deepStrictEqual(found?.inputSchema.properties?.["target"], {
            type: "string",
            enum: ["standalone"],
          });

          const roList = yield* rpc(server, ro, "tools/list");
          assert.strictEqual(roList.status, 200);
          const roNames = (
            roList.body["result"].tools as ReadonlyArray<{ readonly name: string }>
          ).map((item) => item.name);
          assert.notInclude(roNames, "pressbed_publish_ui");
        }),
    );

    it.effect("bundles, verifies, and publishes valid raw HTML with inline chart", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const rw = yield* key(server, "rw");

        const reply = yield* call(server, rw, "pressbed_publish_ui", {
          html: VALID_HTML,
          filename: "mcp-chart.html",
          description: "Chart via MCP",
          tags: ["plans"],
        });
        const result = toolResult(reply);
        assert.isFalse(result["isError"], JSON.stringify(reply.body));
        const structured = result["structuredContent"] as Record<string, unknown>;
        assert.strictEqual(structured["verified"], true);
        assert.isAbove(Number(structured["uiCssBytes"]), 0);
        assert.isAbove(Number(structured["slotCount"]), 0);
        const draftId = String(structured["draftId"]);

        const content = yield* send(server, `/d/${draftId}/v/1/content`);
        assert.strictEqual(content.status, 200);
        assert.include(content.text, "<svg ");
        assert.include(content.text, 'id="tp-ui"');

        const rejectedTarget = yield* call(server, rw, "pressbed_publish_ui", {
          html: VALID_HTML,
          draftId,
          target: "t3-embed",
        });
        assert.strictEqual(rejectedTarget.status, 200, JSON.stringify(rejectedTarget.body));
        assert.strictEqual(rejectedTarget.body["error"]?.code, -32602);
        const v2 = yield* send(server, `/d/${draftId}/v/2/content`);
        assert.strictEqual(v2.status, 404);
      }),
    );

    it.effect("fails invalid HTML before creating any draft", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const rw = yield* key(server, "rw");

        const beforeReply = toolResult(yield* call(server, rw, "pressbed_list", { limit: 200 }));
        const beforeTotal = Number(
          (beforeReply["structuredContent"] as Record<string, unknown>)["total"],
        );

        const failed = yield* call(server, rw, "pressbed_publish_ui", {
          html: INVALID_HTML,
          filename: "bad.html",
        });
        const result = toolResult(failed);
        assert.isTrue(result["isError"], JSON.stringify(failed.body));
        const text = String(
          ((result["content"] as ReadonlyArray<{ readonly text: string }>)[0] ?? { text: "" }).text,
        );
        assert.include(text, "ui-external-asset");

        const afterReply = toolResult(yield* call(server, rw, "pressbed_list", { limit: 200 }));
        const afterTotal = Number(
          (afterReply["structuredContent"] as Record<string, unknown>)["total"],
        );
        assert.strictEqual(afterTotal, beforeTotal);
      }),
    );

    it.effect("refuses ro keys on both valid and invalid HTML", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const ro = yield* key(server, "ro");

        for (const html of [VALID_HTML, INVALID_HTML]) {
          const refused = yield* call(server, ro, "pressbed_publish_ui", { html });
          assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
          assert.strictEqual(refused.body["error"].code, -32001);
        }
      }),
    );
  });
});
