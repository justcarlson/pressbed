/**
 * `POST /mcp` over a real `main.ts` child process: the handshake, the tool list of each key scope,
 * every tool, the key and scope refusals, the size limits and bad JSON-RPC.
 */
/* oxlint-disable typescript/no-explicit-any -- JSON-RPC replies are read loosely in a black-box test */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { api, send, Server, serverLayer } from "./support/blackbox.ts";
import type { ApiRes, Running } from "./support/blackbox.ts";

const RO_TOOLS = ["pressbed_get", "pressbed_list", "pressbed_read_text", "pressbed_search"];
const RW_TOOLS = [
  ...RO_TOOLS,
  "pressbed_put_doc",
  "pressbed_put_file",
  "pressbed_reindex",
  "pressbed_restore",
  "pressbed_tag",
  "pressbed_trash",
].sort();

const issued = new Map<string, string>();

/** One key per scope and server: the key route has a rate limit. */
const key = (server: Running, scope: string) =>
  Effect.gen(function* () {
    const cached = issued.get(`${server.port}:${scope}`);
    if (cached !== undefined) {
      return cached;
    }
    const made = yield* api(server, "/api/api-keys", { json: { name: `${scope}-key`, scope } });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    const token = String(made.body["token"]);
    issued.set(`${server.port}:${scope}`, token);
    return token;
  });

/** One JSON-RPC request to `/mcp`. `null` sends no key. `undefined` sends the owner token. */
const rpc = (
  server: Running,
  token: string | null | undefined,
  method: string,
  params?: unknown,
  id: number | string = 1,
) =>
  api(server, "/mcp", {
    json: { jsonrpc: "2.0", id, method, params },
    ...(token === undefined ? {} : { token }),
  });

const call = (
  server: Running,
  token: string | null | undefined,
  name: string,
  args: unknown = {},
) => rpc(server, token, "tools/call", { name, arguments: args });

const names = (reply: ApiRes): ReadonlyArray<string> =>
  (reply.body["result"].tools as ReadonlyArray<{ name: string }>).map((tool) => tool.name).sort();

/** The structured result of a tool call that worked. */
const ok = (reply: ApiRes): Record<string, any> => {
  assert.strictEqual(reply.status, 200, JSON.stringify(reply.body));
  const result = reply.body["result"];
  assert.isFalse(result?.isError, JSON.stringify(reply.body));
  return result.structuredContent;
};

/** The text of a tool call that the API refused. */
const refused = (reply: ApiRes): string => {
  assert.strictEqual(reply.status, 200, JSON.stringify(reply.body));
  assert.isTrue(reply.body["result"]?.isError, JSON.stringify(reply.body));
  return String(reply.body["result"].content[0].text);
};

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

describe("MCP over HTTP", () => {
  it.layer(serverLayer({ args: ["--max-blob-bytes", "2048"] }))(
    "with rw, ro and worker keys",
    (it) => {
      it.effect("answers initialize, ping and a notification", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const hello = yield* rpc(server, undefined, "initialize", {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "test", version: "1" },
          });
          assert.strictEqual(hello.status, 200);
          assert.strictEqual(hello.body["jsonrpc"], "2.0");
          assert.strictEqual(hello.body["id"], 1);
          assert.strictEqual(hello.body["result"].protocolVersion, "2025-03-26");
          assert.strictEqual(hello.body["result"].serverInfo.name, "pressbed");
          assert.deepStrictEqual(hello.body["result"].capabilities, {
            tools: { listChanged: false },
          });

          // An unknown version gets the newest one this server speaks.
          const newer = yield* rpc(server, undefined, "initialize", {
            protocolVersion: "2099-01-01",
          });
          assert.strictEqual(newer.body["result"].protocolVersion, "2025-06-18");

          const ping = yield* rpc(server, undefined, "ping", undefined, "p-1");
          assert.strictEqual(ping.body["id"], "p-1");
          assert.deepStrictEqual(ping.body["result"], {});

          const note = yield* send(server, "/mcp", {
            json: { jsonrpc: "2.0", method: "notifications/initialized" },
          });
          assert.strictEqual(note.status, 202);
          assert.strictEqual(note.text, "");

          const reply = yield* send(server, "/mcp", {
            json: { jsonrpc: "2.0", id: 9, result: {} },
          });
          assert.strictEqual(reply.status, 202);
        }),
      );

      it.effect("takes POST only", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          for (const method of ["GET", "PUT", "DELETE"]) {
            const res = yield* api(server, "/mcp", { method });
            assert.strictEqual(res.status, 405, method);
            assert.strictEqual(res.headers["allow"], "POST");
            assert.strictEqual(res.body["error"].code, -32000);
          }
          const sse = yield* send(server, "/mcp", { accept: "text/event-stream" });
          assert.strictEqual(sse.status, 405);
        }),
      );

      it.effect("refuses a missing, bad or worker key", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          assert.strictEqual((yield* rpc(server, null, "tools/list")).status, 401);
          assert.strictEqual((yield* rpc(server, "pb_not-a-real-key", "tools/list")).status, 401);
          const worker = yield* key(server, "worker");
          const refusedKey = yield* rpc(server, worker, "tools/list");
          assert.strictEqual(refusedKey.status, 403, JSON.stringify(refusedKey.body));
          assert.strictEqual((yield* call(server, worker, "pressbed_list")).status, 403);
        }),
      );

      it.effect("lists only the tools a key scope allows", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const ro = yield* key(server, "ro");
          const rw = yield* key(server, "rw");
          const owner = yield* rpc(server, undefined, "tools/list");
          assert.deepStrictEqual(names(yield* rpc(server, ro, "tools/list")), RO_TOOLS);
          assert.deepStrictEqual(names(yield* rpc(server, rw, "tools/list")), RW_TOOLS);
          assert.deepStrictEqual(names(owner), RW_TOOLS);

          const tools = owner.body["result"].tools as ReadonlyArray<any>;
          for (const tool of tools) {
            assert.isString(tool.description);
            assert.strictEqual(tool.inputSchema.type, "object", tool.name);
            assert.strictEqual(
              tool.annotations.readOnlyHint,
              RO_TOOLS.includes(tool.name),
              tool.name,
            );
          }
        }),
      );

      it.effect("refuses a call above the key scope at the guard", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const ro = yield* key(server, "ro");
          const rw = yield* key(server, "rw");
          const made = ok(yield* call(server, rw, "pressbed_put_doc", { content: "# Keep\n\nme" }));
          const ref = String(made["draftId"]);

          const writes: ReadonlyArray<readonly [string, unknown]> = [
            ["pressbed_put_doc", { content: "# No" }],
            ["pressbed_put_file", { filename: "no.txt", text: "no" }],
            ["pressbed_tag", { ref, tags: ["no"] }],
            ["pressbed_trash", { ref }],
            ["pressbed_restore", { ref }],
            ["pressbed_reindex", { ref }],
          ];
          for (const [name, args] of writes) {
            const res = yield* call(server, ro, name, args);
            assert.strictEqual(res.status, 403, `${name}: ${JSON.stringify(res.body)}`);
            assert.strictEqual(res.body["error"].code, -32001, name);
          }
          // The refused calls changed nothing.
          const after = ok(yield* call(server, rw, "pressbed_get", { ref, include: [] }));
          assert.strictEqual(after["draft"]["deleted"] ?? false, false);
          assert.deepStrictEqual(after["draft"]["tags"] ?? [], []);
        }),
      );

      it.effect("puts, finds, reads, tags, trashes and restores a document", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const rw = yield* key(server, "rw");
          const ro = yield* key(server, "ro");

          const put = ok(
            yield* call(server, rw, "pressbed_put_doc", {
              content: "# Launch notes\n\nThe zebra crossing opens at dawn.\n",
              filename: "launch.md",
              description: "Notes",
              tags: ["alpha"],
            }),
          );
          const ref = String(put["draftId"]);

          const listed = ok(yield* call(server, ro, "pressbed_list"));
          assert.isTrue(
            (listed["drafts"] as ReadonlyArray<any>).some((draft) => draft.draftId === ref),
          );
          assert.isAtLeast(listed["total"], 1);
          const limited = ok(yield* call(server, ro, "pressbed_list", { limit: 1 }));
          assert.strictEqual(limited["drafts"].length, 1);
          const tagged = ok(yield* call(server, ro, "pressbed_list", { tag: "alpha" }));
          assert.isTrue(tagged["drafts"].some((draft: any) => draft.draftId === ref));

          const found = ok(yield* call(server, ro, "pressbed_search", { query: "zebra" }));
          assert.isTrue(found["drafts"].some((draft: any) => draft.draftId === ref));
          const missed = ok(yield* call(server, ro, "pressbed_search", { query: "qqqnotthere" }));
          assert.strictEqual(missed["total"], 0);

          const got = ok(yield* call(server, ro, "pressbed_get", { ref }));
          assert.strictEqual(got["draft"]["draftId"], ref);
          assert.match(String(got["downloadUrl"]), new RegExp(`/api/drafts/${ref}/source$`));
          assert.property(got, "summary");

          const read = ok(yield* call(server, ro, "pressbed_read_text", { ref }));
          assert.strictEqual(read["kind"], "doc");
          assert.include(read["text"], "zebra");
          assert.strictEqual(read["offset"], 0);
          const windowed = ok(
            yield* call(server, ro, "pressbed_read_text", { ref, offset: 2, maxBytes: 5 }),
          );
          assert.strictEqual(windowed["bytes"], 5);
          assert.strictEqual(windowed["nextOffset"], 7);

          const retagged = ok(yield* call(server, rw, "pressbed_tag", { ref, add: ["beta"] }));
          assert.sameMembers(retagged["draft"]["tags"], ["alpha", "beta"]);
          const replaced = ok(yield* call(server, rw, "pressbed_tag", { ref, tags: ["gamma"] }));
          assert.deepStrictEqual(replaced["draft"]["tags"], ["gamma"]);
          const removed = ok(
            yield* call(server, rw, "pressbed_tag", { ref, add: ["delta"], remove: ["gamma"] }),
          );
          assert.deepStrictEqual(removed["draft"]["tags"], ["delta"]);

          ok(yield* call(server, rw, "pressbed_trash", { ref }));
          const gone = ok(yield* call(server, ro, "pressbed_list"));
          assert.isFalse(gone["drafts"].some((draft: any) => draft.draftId === ref));
          const trash = ok(yield* call(server, ro, "pressbed_list", { view: "deleted" }));
          assert.isTrue(trash["drafts"].some((draft: any) => draft.draftId === ref));

          ok(yield* call(server, rw, "pressbed_restore", { ref }));
          const back = ok(yield* call(server, ro, "pressbed_list"));
          assert.isTrue(back["drafts"].some((draft: any) => draft.draftId === ref));
        }),
      );

      it.effect("puts a text file and a binary file, reads the text and refuses the binary", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const rw = yield* key(server, "rw");

          const textPut = ok(
            yield* call(server, rw, "pressbed_put_file", {
              filename: "data.csv",
              text: "a,b\n1,2\n3,4\n",
              mimeType: "text/csv",
              title: "Data",
              tags: ["csv"],
            }),
          );
          const textRef = String(textPut["draft"]["draftId"]);
          assert.strictEqual(textPut["draft"]["kind"], "file");

          const got = ok(yield* call(server, rw, "pressbed_get", { ref: textRef }));
          assert.match(String(got["downloadUrl"]), new RegExp(`/f/${textRef}/raw$`));
          const read = ok(yield* call(server, rw, "pressbed_read_text", { ref: textRef }));
          assert.strictEqual(read["kind"], "file");
          assert.strictEqual(read["text"], "a,b\n1,2\n3,4\n");
          assert.strictEqual(read["totalBytes"], 12);
          assert.isUndefined(read["nextOffset"]);
          const part = ok(
            yield* call(server, rw, "pressbed_read_text", { ref: textRef, offset: 4, maxBytes: 3 }),
          );
          assert.strictEqual(part["text"], "1,2");
          assert.strictEqual(part["nextOffset"], 7);

          const data = Uint8Array.from({ length: 64 }, (_, index) => index);
          const binary = ok(
            yield* call(server, rw, "pressbed_put_file", {
              filename: "raw.bin",
              contentBase64: Buffer.from(data).toString("base64"),
              mimeType: "application/octet-stream",
            }),
          );
          const binRef = String(binary["draft"]["draftId"]);
          const stored = yield* send(server, `/f/${binRef}/raw`);
          assert.strictEqual(stored.status, 200);
          assert.strictEqual(sha256(stored.bytes), sha256(data));
          assert.include(
            refused(yield* call(server, rw, "pressbed_read_text", { ref: binRef })),
            "not text",
          );

          const asked = ok(
            yield* call(server, rw, "pressbed_get", { ref: textRef, include: ["files"] }),
          );
          assert.isNull(asked["files"]);
        }),
      );

      it.effect("reads the file list of a site and reindexes a draft", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const rw = yield* key(server, "rw");
          const page = new TextEncoder().encode("<h1>Hi</h1>");
          const stored = yield* api(server, `/api/blobs/${sha256(page)}`, {
            method: "PUT",
            bytes: page,
            headers: { "Content-Type": "text/html" },
          });
          assert.strictEqual(stored.status, 200, JSON.stringify(stored.body));
          const site = yield* api(server, "/api/sites", {
            json: {
              title: "Site",
              files: [{ path: "index.html", sha256: sha256(page), size: page.length }],
            },
          });
          assert.strictEqual(site.status, 201, JSON.stringify(site.body));
          const ref = String(site.body["draft"]["draftId"]);

          const got = ok(
            yield* call(server, rw, "pressbed_get", {
              ref,
              include: ["files", "download"],
              limit: 10,
            }),
          );
          assert.isArray(got["files"]["files"]);
          assert.strictEqual(got["files"]["files"][0]["path"], "index.html");
          assert.match(String(got["downloadUrl"]), new RegExp(`/f/${ref}/archive$`));
          assert.include(
            refused(yield* call(server, rw, "pressbed_read_text", { ref })),
            "pressbed_get",
          );

          const again = ok(yield* call(server, rw, "pressbed_reindex", { ref }));
          assert.strictEqual(again["ok"], true);
        }),
      );

      it.effect("reports an unknown draft as a tool error", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const rw = yield* key(server, "rw");
          for (const name of ["pressbed_get", "pressbed_read_text", "pressbed_trash"]) {
            const text = refused(yield* call(server, rw, name, { ref: "nosuchdraft" }));
            assert.isNotEmpty(text, name);
          }
        }),
      );

      it.effect("applies the HTTP size limits to a put", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const rw = yield* key(server, "rw");
          // The blob limit is 2048 bytes: the API refuses the blob, and the tool says so.
          const big = refused(
            yield* call(server, rw, "pressbed_put_file", {
              filename: "big.bin",
              contentBase64: Buffer.alloc(4096, 1).toString("base64"),
            }),
          );
          assert.isNotEmpty(big);
          const listed = ok(yield* call(server, rw, "pressbed_list", { limit: 200 }));
          assert.isFalse(
            (listed["drafts"] as ReadonlyArray<any>).some((draft) => draft.filename === "big.bin"),
          );

          // A body over the request limit never reaches the tool.
          const huge = yield* api(server, "/mcp", {
            json: { jsonrpc: "2.0", id: 1, method: "ping", pad: "x".repeat(4 * 1024 * 1024) },
            token: rw,
          });
          assert.strictEqual(huge.status, 413);
        }),
      );

      it.effect("answers bad JSON-RPC with the right codes", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const rw = yield* key(server, "rw");

          const parse = yield* api(server, "/mcp", { body: "{not json", token: rw });
          assert.strictEqual(parse.status, 400);
          assert.strictEqual(parse.body["error"].code, -32700);
          assert.isNull(parse.body["id"]);

          for (const bad of [
            { jsonrpc: "1.0", id: 1, method: "ping" },
            { id: 1 },
            { jsonrpc: "2.0", id: 1 },
          ]) {
            const res = yield* api(server, "/mcp", { json: bad, token: rw });
            assert.strictEqual(res.status, 400, JSON.stringify(bad));
            assert.strictEqual(res.body["error"].code, -32600);
          }
          const batch = yield* api(server, "/mcp", {
            json: [{ jsonrpc: "2.0", id: 1, method: "ping" }],
            token: rw,
          });
          assert.strictEqual(batch.status, 400);
          assert.strictEqual(batch.body["error"].code, -32600);

          const unknown = yield* rpc(server, rw, "nope/nothing", undefined, 5);
          assert.strictEqual(unknown.body["id"], 5);
          assert.strictEqual(unknown.body["error"].code, -32601);

          const noTool = yield* call(server, rw, "pressbed_unknown");
          assert.strictEqual(noTool.body["error"].code, -32602);
          const noName = yield* rpc(server, rw, "tools/call", {});
          assert.strictEqual(noName.body["error"].code, -32602);

          const badArgs: ReadonlyArray<readonly [string, unknown]> = [
            ["pressbed_get", {}],
            ["pressbed_get", { ref: "bad ref!" }],
            ["pressbed_list", { view: "everything" }],
            ["pressbed_list", { limit: 0 }],
            ["pressbed_search", { query: "" }],
            ["pressbed_put_doc", { content: "" }],
            ["pressbed_put_file", { filename: "x.txt" }],
            ["pressbed_put_file", { filename: "x.txt", text: "a", contentBase64: "YQ==" }],
            ["pressbed_put_file", { filename: "x.txt", contentBase64: "!!!" }],
          ];
          for (const [name, args] of badArgs) {
            const res = yield* call(server, rw, name, args);
            assert.strictEqual(res.status, 200, name);
            assert.strictEqual(res.body["error"].code, -32602, `${name} ${JSON.stringify(args)}`);
          }
        }),
      );
    },
  );
});
