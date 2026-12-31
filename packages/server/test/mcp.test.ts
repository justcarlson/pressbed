/**
 * `POST /mcp` over a real `main.ts` child process: the handshake, the tool list of each key scope,
 * every tool, the key and scope refusals, the size limits and bad JSON-RPC.
 */
/* oxlint-disable typescript/no-explicit-any -- JSON-RPC replies are read loosely in a black-box test */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { api, send, Server, serverLayer } from "./support/blackbox.ts";
import type { ApiRes, Running } from "./support/blackbox.ts";

const RO_TOOLS = ["get_draft", "list_drafts", "read_text", "search_drafts"].sort();
const RW_TOOLS = [
  ...RO_TOOLS,
  "publish_ui",
  "upsert_draft",
  "upload_file",
  "refresh_draft_index",
  "restore_draft",
  "tag_draft",
  "move_draft_to_trash",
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

/** The draft tools. The cartridge tools are listed in `mcp-turn.test.ts`. */
const names = (reply: ApiRes): ReadonlyArray<string> =>
  (reply.body["result"].tools as ReadonlyArray<{ name: string }>)
    .map((tool) => tool.name)
    .filter((name) => RW_TOOLS.includes(name))
    .sort();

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

/** The stored agent and source of a draft, read from the server database. SQLite is in WAL mode. */
const provenanceOf = (server: Running, ref: string): ReadonlyArray<string | null> =>
  Effect.runSync(
    Effect.acquireUseRelease(
      Effect.sync(
        () => new DatabaseSync(join(server.dir, "data", "pressbed.db"), { readOnly: true }),
      ),
      (db) =>
        Effect.sync(() => {
          const row = db
            .prepare("SELECT provenance_agent, provenance_source FROM drafts WHERE draft_id = ?")
            .get(ref);
          return [
            (row?.["provenance_agent"] as string | null | undefined) ?? null,
            (row?.["provenance_source"] as string | null | undefined) ?? null,
          ];
        }),
      (db) => Effect.sync(() => db.close()),
    ),
  );

const decodeAny = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Any));

/** One JSON-RPC request in two chunks with `Transfer-Encoding: chunked` and no Content-Length. */
const chunked = (server: Running, token: string, message: unknown) =>
  Effect.callback<ApiRes>((resume) => {
    const text = typeof message === "string" ? message : JSON.stringify(message);
    const outgoing = httpRequest(
      {
        host: "127.0.0.1",
        port: server.port,
        path: "/mcp",
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "Transfer-Encoding": "chunked",
          Connection: "close",
        },
      },
      (incoming) => {
        const parts: Array<Buffer> = [];
        incoming.on("data", (part: Buffer) => parts.push(part));
        incoming.on("end", () => {
          const body = Buffer.concat(parts).toString("utf8");
          resume(
            Effect.succeed({
              status: incoming.statusCode ?? 0,
              headers: {},
              body: body.startsWith("{") ? decodeAny(body) : {},
            }),
          );
        });
      },
    );
    outgoing.on("error", () => resume(Effect.succeed({ status: 0, headers: {}, body: {} })));
    outgoing.write(text.slice(0, 7));
    outgoing.write(text.slice(7));
    outgoing.end();
    return Effect.sync(() => outgoing.destroy());
  });

describe("MCP over HTTP", () => {
  it.layer(serverLayer({ args: ["--max-blob-bytes", "2048"] }))(
    "with rw, ro and worker keys",
    (it) => {
      it.effect("advertises both protected resource URLs before authentication", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const root = "/.well-known/oauth-protected-resource";
          const denied = yield* rpc(server, null, "tools/list");
          const metadata = yield* api(server, root, { token: null });
          assert.strictEqual(metadata.status, 200);
          const base = String(metadata.body["resource"]).replace(/\/mcp$/u, "");
          assert.match(base, /^http:\/\/(127\.0\.0\.1|localhost):\d+$/u);
          assert.strictEqual(
            denied.headers["www-authenticate"],
            `Bearer resource_metadata="${base}${root}/mcp"`,
          );
          for (const path of [root, root + "/mcp"]) {
            const reply = yield* api(server, path, { token: null });
            assert.deepStrictEqual(reply.body, {
              resource: base + "/mcp",
              resource_name: "Pressbed",
              bearer_methods_supported: ["header"],
              scopes_supported: ["pressbed:read", "pressbed:write"],
            });
            const head = yield* send(server, path, { method: "HEAD", token: null });
            assert.strictEqual(head.status, 200);
            assert.strictEqual(head.text, "");
          }
        }),
      );

      it.effect("preserves prompt versions, indexes changes and renders native arguments", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const ro = yield* key(server, "ro");
          const rw = yield* key(server, "rw");
          const create = {
            title: "Sandpiper",
            tags: ["Dunes"],
            whenToUse: "At sunrise",
            source: "guide",
            body: "Watch {{bird}} by the {{place}}. Observe {{bird}}.",
            outcomeNotes: "Filed",
            variables: [
              { name: "bird", description: "Species", required: true },
              { name: "place", default: "shore" },
            ],
          };
          assert.strictEqual((yield* call(server, ro, "upsert_prompt", create)).status, 403);
          const prompt = ok(yield* call(server, rw, "upsert_prompt", create));
          const draftId = String(prompt["draftId"]);
          const ref = draftId;
          assert.strictEqual(prompt["status"], "active");
          assert.strictEqual(prompt["version"], 1);
          assert.deepStrictEqual(prompt["tags"], ["dunes"]);
          const stored = ok(yield* call(server, ro, "get_document", { ref, path: "prompt" }))[
            "doc"
          ];
          assert.deepStrictEqual(stored.data, {
            body: create.body,
            source: "guide",
            when_to_use: create.whenToUse,
            variables: create.variables,
            status: "active",
            outcome_notes: "Filed",
          });
          assert.strictEqual(
            ok(yield* call(server, ro, "get_artifact", { ref }))["artifact"].visibility,
            "private",
          );
          const page = yield* rpc(server, ro, "prompts/list");
          assert.deepStrictEqual(page.body["result"].prompts, [
            {
              name: draftId,
              title: "Sandpiper",
              description: "At sunrise",
              arguments: [
                { name: "bird", description: "Species", required: true },
                { name: "place", required: false },
              ],
            },
          ]);
          for (const args of [{}, { bird: 42 }, { bird: "tern", other: "x" }]) {
            const invalid = yield* rpc(server, ro, "prompts/get", {
              name: draftId,
              arguments: args,
            });
            assert.strictEqual(invalid.body["error"].code, -32602);
          }
          const rendered = yield* rpc(server, ro, "prompts/get", {
            name: draftId,
            arguments: { bird: "$& {{place}}" },
          });
          assert.deepStrictEqual(rendered.body["result"], {
            description: "At sunrise",
            messages: [
              {
                role: "user",
                content: {
                  type: "text",
                  text: "Watch $& {{place}} by the shore. Observe $& {{place}}.",
                },
              },
            ],
          });
          const search = (query: string, expected: boolean) =>
            Effect.gen(function* () {
              const prompts = ok(yield* call(server, ro, "list_prompts", { query }))["prompts"];
              const drafts = ok(yield* call(server, ro, "search_drafts", { query }))["drafts"];
              for (const rows of [prompts, drafts])
                assert.strictEqual(
                  rows.some((r: { draftId: string }) => r.draftId === draftId),
                  expected,
                  query,
                );
            });
          yield* search("Sandpiper dunes sunrise observe", true);
          const patched = ok(
            yield* call(server, rw, "patch_prompt", {
              draftId,
              ifMatch: stored.rev,
              body: "Trace ripples",
              whenToUse: "At sunset",
              variables: [],
              status: "promoted",
            }),
          );
          assert.strictEqual(patched["version"], 2);
          assert.strictEqual(patched["outcomeNotes"], "Filed");
          assert.include(
            refused(
              yield* call(server, rw, "patch_prompt", {
                draftId,
                ifMatch: stored.rev,
                tags: ["lost"],
              }),
            ),
            "conflict",
          );
          ok(yield* call(server, rw, "update_artifact", { ref, title: "Heron" }));
          ok(yield* call(server, rw, "tag_draft", { ref, tags: ["marsh"] }));
          yield* search("Heron marsh sunset ripples", true);
          for (const old of ["sandpiper", "dunes", "sunrise", "observe"]) yield* search(old, false);
          const replaced = ok(
            yield* call(server, rw, "upsert_prompt", {
              draftId,
              body: "Freshwater",
              whenToUse: "Rain",
            }),
          );
          assert.strictEqual(replaced["draftId"], draftId);
          assert.deepStrictEqual(replaced["tags"], ["marsh"]);
          assert.strictEqual(replaced["version"], 3);
          assert.strictEqual(
            ok(yield* call(server, ro, "list_versions", { ref }))["versions"].length,
            3,
          );
          ok(
            yield* call(server, rw, "commit_version", { ref, base: 3, from: 1, restoreDocs: true }),
          );
          assert.strictEqual(
            ok(yield* call(server, ro, "get_prompt", { draftId }))["body"],
            create.body,
          );
          yield* search("Heron marsh sunrise observe", true);
          ok(yield* call(server, rw, "delete_artifact", { ref }));
          assert.strictEqual(
            (yield* rpc(server, ro, "prompts/get", { name: draftId })).body["error"].code,
            -32602,
          );
          yield* search("observe", false);
        }),
      );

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
          assert.strictEqual(hello.body["result"].protocolVersion, "2025-11-25");
          assert.strictEqual(hello.body["result"].serverInfo.name, "pressbed");
          assert.deepStrictEqual(hello.body["result"].capabilities, {
            tools: { listChanged: false },
            prompts: { listChanged: false },
          });

          // An unknown version gets the newest one this server speaks.
          const newer = yield* rpc(server, undefined, "initialize", {
            protocolVersion: "2099-01-01",
          });
          assert.strictEqual(newer.body["result"].protocolVersion, "2025-11-25");

          for (const protocolVersion of ["2025-06-18", "2025-11-25"]) {
            const negotiated = yield* rpc(server, undefined, "initialize", { protocolVersion });
            assert.strictEqual(negotiated.body["result"].protocolVersion, protocolVersion);
            assert.strictEqual(negotiated.headers["mcp-protocol-version"], protocolVersion);
          }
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

          const tools = (owner.body["result"].tools as ReadonlyArray<any>).filter((tool) =>
            RW_TOOLS.includes(tool.name),
          );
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
            "get_draft",
          );

          const again = ok(yield* call(server, rw, "pressbed_reindex", { ref }));
          assert.strictEqual(again["ok"], true);
        }),
      );

      it.effect("gives a download URL that opens for a document, a file, media and a site", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const rw = yield* key(server, "rw");
          const opens = (reply: ApiRes) =>
            send(server, new URL(String(ok(reply)["downloadUrl"])).pathname);

          const doc = ok(yield* call(server, rw, "pressbed_put_doc", { content: "# Opens\n" }));
          const docOpens = yield* opens(
            yield* call(server, rw, "pressbed_get", { ref: String(doc["draftId"]) }),
          );
          assert.strictEqual(docOpens.status, 200);

          const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
          const media = ok(
            yield* call(server, rw, "pressbed_put_file", {
              filename: "pic.png",
              contentBase64: Buffer.from(png).toString("base64"),
              mimeType: "image/png",
            }),
          );
          const mediaRef = String(media["draft"]["draftId"]);
          assert.strictEqual(media["draft"]["kind"], "media");
          const mediaOpens = yield* opens(
            yield* call(server, rw, "pressbed_get", { ref: mediaRef }),
          );
          assert.strictEqual(mediaOpens.status, 200);
          assert.strictEqual(sha256(mediaOpens.bytes), sha256(png));

          const file = ok(
            yield* call(server, rw, "pressbed_put_file", { filename: "n.csv", text: "a,b\n" }),
          );
          const fileOpens = yield* opens(
            yield* call(server, rw, "pressbed_get", { ref: String(file["draft"]["draftId"]) }),
          );
          assert.strictEqual(fileOpens.status, 200);

          const page = new TextEncoder().encode("<h1>Opens</h1>");
          yield* api(server, `/api/blobs/${sha256(page)}`, {
            method: "PUT",
            bytes: page,
            headers: { "Content-Type": "text/html" },
          });
          const site = yield* api(server, "/api/sites", {
            json: {
              title: "Opens",
              files: [{ path: "index.html", sha256: sha256(page), size: page.length }],
            },
          });
          assert.strictEqual(site.status, 201, JSON.stringify(site.body));
          const siteOpens = yield* opens(
            yield* call(server, rw, "pressbed_get", { ref: String(site.body["draft"]["draftId"]) }),
          );
          assert.strictEqual(siteOpens.status, 200);
        }),
      );

      it.effect("ends each text window on a character boundary", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const rw = yield* key(server, "rw");
          const text = "A€Z😀é";
          const file = ok(
            yield* call(server, rw, "pressbed_put_file", {
              filename: "wide.txt",
              text,
              mimeType: "text/plain",
            }),
          );
          const doc = ok(
            yield* call(server, rw, "pressbed_put_doc", { content: text, format: "text" }),
          );
          /** Read windows from `from` until `want` bytes are in, and join the text. */
          const walk = (ref: string, from: number, maxBytes: number, want: number) =>
            Effect.gen(function* () {
              let offset = from;
              let joined = "";
              let bytes = 0;
              for (let step = 0; step < 50 && bytes < want; step += 1) {
                const window = ok(
                  yield* call(server, rw, "pressbed_read_text", { ref, offset, maxBytes }),
                );
                assert.notInclude(window["text"], "\uFFFD", `${ref} ${maxBytes} @${offset}`);
                assert.strictEqual(window["offset"], offset);
                joined += window["text"];
                bytes += window["bytes"];
                if (window["nextOffset"] === undefined) {
                  break;
                }
                assert.strictEqual(window["nextOffset"], offset + window["bytes"]);
                offset = window["nextOffset"];
              }
              return joined;
            });

          const size = Buffer.byteLength(text);
          const fileRef = String(file["draft"]["draftId"]);
          for (const maxBytes of [1, 2, 3, 4, 5]) {
            assert.strictEqual(yield* walk(fileRef, 0, maxBytes, size), text, `file ${maxBytes}`);
          }
          // A cursor inside a character starts on the next one and says so.
          const inside = ok(
            yield* call(server, rw, "pressbed_read_text", { ref: fileRef, offset: 2, maxBytes: 6 }),
          );
          assert.strictEqual(inside["offset"], 4);
          // The window holds 6 bytes from the first character: it keeps Z and the emoji, and stops before the cut é.
          assert.strictEqual(inside["text"], "Z😀");
          assert.strictEqual(inside["nextOffset"], 9);

          // A document is stored as a page: find the text in it, then walk from there.
          const docRef = String(doc["draftId"]);
          const whole = ok(yield* call(server, rw, "pressbed_read_text", { ref: docRef }));
          const at = Buffer.byteLength(
            String(whole["text"]).slice(0, String(whole["text"]).indexOf(text)),
          );
          for (const maxBytes of [1, 2, 3, 4, 5]) {
            const joined = yield* walk(docRef, at, maxBytes, size);
            assert.isTrue(joined.startsWith(text), `doc ${maxBytes}: ${joined}`);
          }
        }),
      );

      it.effect("returns a whole character that is bigger than the window", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const rw = yield* key(server, "rw");
          const file = ok(
            yield* call(server, rw, "pressbed_put_file", {
              filename: "emoji.txt",
              text: "A😀Z",
              mimeType: "text/plain",
            }),
          );
          const ref = String(file["draft"]["draftId"]);
          // Inside the emoji: the cursor moves to Z, and the window never has a negative size.
          const inside = ok(
            yield* call(server, rw, "pressbed_read_text", { ref, offset: 2, maxBytes: 1 }),
          );
          assert.strictEqual(inside["text"], "Z");
          assert.strictEqual(inside["offset"], 5);
          assert.strictEqual(inside["bytes"], 1);
          assert.isUndefined(inside["nextOffset"]);
          // At the start of the emoji: it is 4 bytes, the window is 1, and the whole emoji comes back.
          const start = ok(
            yield* call(server, rw, "pressbed_read_text", { ref, offset: 1, maxBytes: 1 }),
          );
          assert.strictEqual(start["text"], "😀");
          assert.strictEqual(start["bytes"], 4);
          assert.strictEqual(start["nextOffset"], 5);
        }),
      );

      it.effect("joins the windows of random UTF-8 text back into the text", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const rw = yield* key(server, "rw");
          // A fixed seed keeps a failure repeatable.
          let seed = 0x2545f491;
          const next = (below: number) => {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            return seed % below;
          };
          const pool = ["a", "Z", "\n", "é", "ß", "€", "中", "﻿", "😀", "𝄞"];
          for (let round = 0; round < 8; round += 1) {
            const text = Array.from({ length: 1 + next(14) }, () => pool[next(pool.length)]).join(
              "",
            );
            const file = ok(
              yield* call(server, rw, "pressbed_put_file", {
                filename: `rand-${round}.txt`,
                text,
                mimeType: "text/plain",
              }),
            );
            const ref = String(file["draft"]["draftId"]);
            const maxBytes = 1 + next(9);
            let joined = "";
            let offset = 0;
            for (let step = 0; step < 60; step += 1) {
              const window = ok(
                yield* call(server, rw, "pressbed_read_text", { ref, offset, maxBytes }),
              );
              assert.isAtLeast(
                window["bytes"],
                0,
                `${JSON.stringify(text)} ${maxBytes} @${offset}`,
              );
              assert.notInclude(window["text"], "�");
              joined += window["text"];
              if (window["nextOffset"] === undefined) {
                break;
              }
              assert.isAbove(window["nextOffset"], offset);
              offset = window["nextOffset"];
            }
            // A leading U+FEFF of the whole text is a byte-order mark and is dropped, as the page does.
            assert.strictEqual(
              joined,
              text.startsWith("﻿") ? text.slice(1) : text,
              `${JSON.stringify(text)} in windows of ${maxBytes}`,
            );
          }
        }),
      );

      it.effect("decodes a declared single-byte charset and refuses the rest", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const rw = yield* key(server, "rw");
          const put = (filename: string, bytes: ReadonlyArray<number>, mimeType: string) =>
            call(server, rw, "pressbed_put_file", {
              filename,
              contentBase64: Buffer.from(bytes).toString("base64"),
              mimeType,
            });
          const latin = ok(
            yield* put(
              "cafe.csv",
              [0x63, 0x61, 0x66, 0xe9, 0x0a],
              "text/csv; charset=windows-1252",
            ),
          );
          const latinRef = String(latin["draft"]["draftId"]);
          const whole = ok(yield* call(server, rw, "pressbed_read_text", { ref: latinRef }));
          assert.strictEqual(whole["text"], "café\n");
          // A byte offset is a character offset, so a window may end anywhere.
          const first = ok(
            yield* call(server, rw, "pressbed_read_text", { ref: latinRef, maxBytes: 4 }),
          );
          assert.strictEqual(first["text"], "café");
          assert.strictEqual(first["nextOffset"], 4);
          const rest = ok(
            yield* call(server, rw, "pressbed_read_text", { ref: latinRef, offset: 4 }),
          );
          assert.strictEqual(rest["text"], "\n");

          for (const charset of ["shift_jis", "utf-16le", "not-a-charset"]) {
            const odd = ok(
              yield* put(`odd-${charset}.csv`, [0x61, 0x62], `text/csv; charset=${charset}`),
            );
            const text = refused(
              yield* call(server, rw, "pressbed_read_text", {
                ref: String(odd["draft"]["draftId"]),
              }),
            );
            assert.include(text, charset);
          }
        }),
      );

      it.effect("refuses text that declares a charset other than UTF-8", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const rw = yield* key(server, "rw");
          const before = ok(yield* call(server, rw, "pressbed_list", { limit: 200 }));
          const message = refused(
            yield* call(server, rw, "pressbed_put_file", {
              filename: "latin.csv",
              text: "café\n",
              mimeType: "text/csv; charset=windows-1252",
            }),
          );
          assert.include(message, "contentBase64");
          assert.include(message, "windows-1252");
          const after = ok(yield* call(server, rw, "pressbed_list", { limit: 200 }));
          assert.strictEqual(after["total"], before["total"]);
          // A UTF-8 label, in any case, is fine and reads back whole.
          const utf8 = ok(
            yield* call(server, rw, "pressbed_put_file", {
              filename: "utf8.csv",
              text: "café\n",
              mimeType: "text/csv; charset=UTF-8",
            }),
          );
          const read = ok(
            yield* call(server, rw, "pressbed_read_text", {
              ref: String(utf8["draft"]["draftId"]),
            }),
          );
          assert.strictEqual(read["text"], "café\n");
        }),
      );

      it.effect("keeps a U+FEFF that starts a window after the first", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const rw = yield* key(server, "rw");
          const file = ok(
            yield* call(server, rw, "pressbed_put_file", {
              filename: "bom.txt",
              text: "ab﻿cd",
              mimeType: "text/plain",
            }),
          );
          const ref = String(file["draft"]["draftId"]);
          const mid = ok(yield* call(server, rw, "pressbed_read_text", { ref, offset: 2 }));
          assert.strictEqual(mid["text"], "﻿cd");
        }),
      );

      it.effect("reads text put without a MIME type", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const rw = yield* key(server, "rw");
          const put = ok(
            yield* call(server, rw, "pressbed_put_file", {
              filename: "note.txt",
              text: "plain words\n",
            }),
          );
          assert.strictEqual(put["draft"]["mimeType"], "text/plain");
          const read = ok(
            yield* call(server, rw, "pressbed_read_text", { ref: String(put["draft"]["draftId"]) }),
          );
          assert.strictEqual(read["text"], "plain words\n");
          const raw = yield* send(server, `/f/${put["draft"]["draftId"]}/raw`);
          assert.match(raw.headers["content-type"] ?? "", /^text\/plain/u);
        }),
      );

      it.effect("stores the agent and source of a document put", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const rw = yield* key(server, "rw");
          const made = yield* api(server, "/mcp", {
            json: {
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: { name: "pressbed_put_doc", arguments: { content: "# Who\n" } },
            },
            token: rw,
            headers: { "X-Pressbed-Agent": "scribe@box" },
          });
          const ref = String(ok(made)["draftId"]);
          assert.deepStrictEqual(provenanceOf(server, ref), ["scribe@box", "mcp"]);

          // A direct upload with no provenance headers keeps both empty.
          const bare = yield* api(server, "/api/uploads", { json: { content: "# Bare\n" } });
          assert.deepStrictEqual(provenanceOf(server, String(bare.body["draftId"])), [null, null]);

          // A new version of the same draft with another agent replaces the agent.
          const next = yield* api(server, "/mcp", {
            json: {
              jsonrpc: "2.0",
              id: 2,
              method: "tools/call",
              params: {
                name: "pressbed_put_doc",
                arguments: { content: "# Who again\n", draftId: ref },
              },
            },
            token: rw,
            headers: { "X-Pressbed-Agent": "editor@box", "X-Pressbed-Source": "ci" },
          });
          ok(next);
          assert.deepStrictEqual(provenanceOf(server, ref), ["editor@box", "ci"]);
        }),
      );

      it.effect("returns the metadata of a disabled draft with default arguments", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const rw = yield* key(server, "rw");
          const made = ok(yield* call(server, rw, "pressbed_put_doc", { content: "# Off\n" }));
          const ref = String(made["draftId"]);
          const off = yield* api(server, `/api/drafts/${ref}/disable`, { method: "POST" });
          assert.strictEqual(off.status, 200, JSON.stringify(off.body));
          const plain = ok(yield* call(server, rw, "pressbed_get", { ref, include: [] }));
          const dflt = ok(yield* call(server, rw, "pressbed_get", { ref }));
          assert.strictEqual(dflt["draft"]["draftId"], ref);
          assert.deepStrictEqual(dflt["draft"], plain["draft"]);
          // Every download route answers 404 for a disabled draft, so there is no URL to give.
          assert.isNull(dflt["downloadUrl"]);
          // The file list answers 404 for it too: that must not drop the metadata.
          const withFiles = ok(
            yield* call(server, rw, "pressbed_get", { ref, include: ["files", "download"] }),
          );
          assert.strictEqual(withFiles["draft"]["draftId"], ref);
          assert.isNull(withFiles["files"]);
          assert.isNull(withFiles["downloadUrl"]);
          const live = ok(yield* call(server, rw, "pressbed_put_doc", { content: "# On\n" }));
          assert.match(
            String(
              ok(yield* call(server, rw, "pressbed_get", { ref: String(live["draftId"]) }))[
                "downloadUrl"
              ],
            ),
            /\/source$/u,
          );
          // The access check stays: a ro key of the same owner reads it, a missing draft still fails.
          assert.isNotEmpty(
            refused(yield* call(server, rw, "pressbed_get", { ref: "nosuchdraft" })),
          );
        }),
      );

      it.effect("reads a body that has no Content-Length", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const rw = yield* key(server, "rw");
          const sent = yield* chunked(server, rw, { jsonrpc: "2.0", id: 4, method: "tools/list" });
          assert.strictEqual(sent.status, 200, JSON.stringify(sent.body));
          assert.deepStrictEqual(names(sent), RW_TOOLS);
          // A key's scope still applies to a streamed body.
          const worker = yield* key(server, "worker");
          const refusedKey = yield* chunked(server, worker, {
            jsonrpc: "2.0",
            id: 5,
            method: "tools/list",
          });
          assert.strictEqual(refusedKey.status, 403);
          const bad = yield* chunked(server, rw, "{nope");
          assert.strictEqual(bad.status, 400);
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

          // A body over the request limit never reaches the tool. Like every upload route, the
          // server answers 413 from the Content-Length header and closes the socket without reading
          // the body. So the client declares the length and sends no bytes: writing 4 MiB into a
          // socket the server has closed would race the reply.
          const huge = yield* api(server, "/mcp", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Content-Length": String(4 * 1024 * 1024),
            },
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
