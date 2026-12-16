/**
 * `POST /mcp` on the Worker bundle in real workerd (through Miniflare): the handshake, the tool
 * lists of each key scope, a put and a read through the Durable Object store, the key refusals and
 * the READ_ONLY fence.
 */
/* oxlint-disable typescript/no-explicit-any -- JSON-RPC replies are read loosely in a black-box test */
import { assert, afterAll, beforeAll, describe, it } from "@effect/vitest";
import { Predicate, Schema } from "effect";
import { readFileSync } from "node:fs";
import { Miniflare } from "miniflare";
import { buildWorker } from "../build.ts";

const TOKEN = "worker-mcp-token-0123456789-abcdefghij";
const ORIGIN = "https://pressbed.example.com";

type Json = Readonly<Record<string, any>>;

const decodeLoose = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const parse = (text: string): Json =>
  Predicate.isObject(decodeLoose(text)) ? (decodeLoose(text) as Json) : {};

let mf: Miniflare;
const keys = new Map<string, string>();

beforeAll(async () => {
  const script = await buildWorker();
  mf = new Miniflare({
    modules: true,
    script: readFileSync(script, "utf8"),
    scriptPath: script,
    compatibilityDate: "2026-07-01",
    compatibilityFlags: ["nodejs_compat"],
    durableObjects: { PRESSBED: { className: "PressbedDO", useSQLite: true } },
    bindings: { PRESSBED_TOKEN: TOKEN, PRESSBED_BASE_URL: ORIGIN },
  });
  await mf.ready;
}, 180_000);

afterAll(async () => {
  await mf.dispose();
});

const post = async (
  path: string,
  token: string | null,
  payload: unknown,
  method = "POST",
): Promise<{ readonly status: number; readonly text: string; readonly body: Json }> => {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token !== null) {
    headers["authorization"] = `Bearer ${token}`;
  }
  const response = await mf.dispatchFetch(`${ORIGIN}${path}`, {
    method,
    redirect: "manual",
    headers,
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });
  const text = await response.text();
  return { status: response.status, text, body: text.startsWith("{") ? parse(text) : {} };
};

const key = async (scope: string): Promise<string> => {
  const cached = keys.get(scope);
  if (cached !== undefined) {
    return cached;
  }
  const made = await post("/api/api-keys", TOKEN, { name: `${scope}-key`, scope });
  assert.strictEqual(made.status, 201, made.text);
  const token = String(made.body["token"]);
  keys.set(scope, token);
  return token;
};

const rpc = (token: string | null, method: string, params?: unknown, id = 1) =>
  post("/mcp", token, { jsonrpc: "2.0", id, method, params });

const call = (token: string | null, name: string, args: unknown = {}) =>
  rpc(token, "tools/call", { name, arguments: args });

const ok = (reply: {
  readonly status: number;
  readonly text: string;
  readonly body: Json;
}): Json => {
  assert.strictEqual(reply.status, 200, reply.text);
  assert.isFalse(reply.body["result"]?.isError, reply.text);
  return reply.body["result"].structuredContent;
};

const toolNames = (reply: { readonly body: Json }): ReadonlyArray<string> =>
  (reply.body["result"].tools as ReadonlyArray<{ name: string }>)
    .map((tool) => tool.name)
    .filter((name) => name.startsWith("pressbed_"))
    .sort();

describe("MCP on workerd", () => {
  it("answers initialize and refuses a bad method, a missing key and a worker key", async () => {
    const hello = await rpc(TOKEN, "initialize", { protocolVersion: "2025-06-18" });
    assert.strictEqual(hello.status, 200, hello.text);
    assert.strictEqual(hello.body["result"].serverInfo.name, "pressbed");
    assert.strictEqual(hello.body["result"].protocolVersion, "2025-06-18");

    const note = await post("/mcp", TOKEN, { jsonrpc: "2.0", method: "notifications/initialized" });
    assert.strictEqual(note.status, 202);

    const get = await mf.dispatchFetch(`${ORIGIN}/mcp`, {
      method: "GET",
      headers: { authorization: `Bearer ${TOKEN}`, accept: "text/event-stream" },
    });
    assert.strictEqual(get.status, 405);
    assert.strictEqual(get.headers.get("allow"), "POST");
    await get.text();

    assert.strictEqual((await rpc(null, "tools/list")).status, 401);
    assert.strictEqual((await rpc("pb_not-a-real-key", "tools/list")).status, 401);
    assert.strictEqual((await rpc(await key("worker"), "tools/list")).status, 403);

    const parseError = await mf.dispatchFetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: "{nope",
    });
    assert.strictEqual(parseError.status, 400);
    assert.strictEqual(parse(await parseError.text())["error"].code, -32700);
  });

  it("lists the tools of each key scope and refuses a write from a ro key", async () => {
    const ro = await key("ro");
    const roTools = toolNames(await rpc(ro, "tools/list"));
    assert.deepStrictEqual(roTools, [
      "pressbed_get",
      "pressbed_list",
      "pressbed_read_text",
      "pressbed_search",
    ]);
    const rwTools = toolNames(await rpc(await key("rw"), "tools/list"));
    assert.strictEqual(rwTools.length, 10);
    assert.isTrue(roTools.every((name) => rwTools.includes(name)));

    const refused = await call(ro, "pressbed_put_doc", { content: "# No" });
    assert.strictEqual(refused.status, 403, refused.text);
    assert.strictEqual(refused.body["error"].code, -32001);
  });

  it("puts, searches, reads, tags, trashes and restores through the Durable Object", async () => {
    const rw = await key("rw");
    const ro = await key("ro");

    const put = ok(
      await call(rw, "pressbed_put_doc", {
        content: "# Edge notes\n\nThe heron stands in the shallows.\n",
        filename: "edge.md",
        tags: ["edge"],
      }),
    );
    const ref = String(put["draftId"]);

    const found = ok(await call(ro, "pressbed_search", { query: "heron" }));
    assert.isTrue(found["drafts"].some((draft: Json) => draft["draftId"] === ref));
    const read = ok(await call(ro, "pressbed_read_text", { ref }));
    assert.include(read["text"], "heron");
    const got = ok(await call(ro, "pressbed_get", { ref }));
    assert.match(String(got["downloadUrl"]), new RegExp(`^${ORIGIN}/api/drafts/${ref}/source$`));

    const tagged = ok(await call(rw, "pressbed_tag", { ref, add: ["more"] }));
    assert.sameMembers(tagged["draft"]["tags"], ["edge", "more"]);

    const file = ok(
      await call(rw, "pressbed_put_file", {
        filename: "log.txt",
        text: "one\ntwo\n",
        mimeType: "text/plain",
      }),
    );
    const fileRef = String(file["draft"]["draftId"]);
    const fileText = ok(await call(ro, "pressbed_read_text", { ref: fileRef }));
    assert.strictEqual(fileText["text"], "one\ntwo\n");

    ok(await call(rw, "pressbed_trash", { ref }));
    const gone = ok(await call(ro, "pressbed_list", { limit: 200 }));
    assert.isFalse(gone["drafts"].some((draft: Json) => draft["draftId"] === ref));
    ok(await call(rw, "pressbed_restore", { ref }));
    const back = ok(await call(ro, "pressbed_list", { limit: 200 }));
    assert.isTrue(back["drafts"].some((draft: Json) => draft["draftId"] === ref));
  });

  it("fences MCP writes while READ_ONLY is on and still serves reads", async () => {
    const rw = await key("rw");
    const toggle = (readOnly: boolean) => post("/api/admin/read-only", TOKEN, { readOnly });
    assert.strictEqual((await toggle(true)).status, 200);
    // oxlint-disable-next-line executor/no-try-catch-or-throw -- the fence must lift even when an assertion fails
    try {
      const refused = await call(rw, "pressbed_put_doc", { content: "# Blocked" });
      assert.strictEqual(refused.status, 200, refused.text);
      assert.isTrue(refused.body["result"].isError);
      assert.include(String(refused.body["result"].content[0].text).toLowerCase(), "read-only");
      assert.isArray(ok(await call(rw, "pressbed_list"))["drafts"]);
      assert.strictEqual((await rpc(rw, "tools/list")).status, 200);
    } finally {
      assert.strictEqual((await toggle(false)).status, 200);
    }
    ok(await call(rw, "pressbed_put_doc", { content: "# Allowed again" }));
  });

  it("reads a streamed body that has no Content-Length", async () => {
    const encoder = new TextEncoder();
    const text = JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" });
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        controller.enqueue(encoder.encode(text.slice(0, 9)));
        controller.enqueue(encoder.encode(text.slice(9)));
        controller.close();
      },
    });
    const init: NonNullable<Parameters<Miniflare["dispatchFetch"]>[1]> = {
      method: "POST",
      headers: {
        authorization: `Bearer ${await key("rw")}`,
        "content-type": "application/json",
      },
      body,
      duplex: "half",
    };
    const response = await mf.dispatchFetch(`${ORIGIN}/mcp`, init);
    const reply = await response.text();
    assert.strictEqual(response.status, 200, reply);
    const listed = parse(reply)["result"].tools as ReadonlyArray<{ name: string }>;
    assert.strictEqual(listed.filter((tool) => tool.name.startsWith("pressbed_")).length, 10);
  });

  it("gives a media download URL that opens and reads text put without a type", async () => {
    const rw = await key("rw");
    const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    const media = ok(
      await call(rw, "pressbed_put_file", {
        filename: "pic.png",
        contentBase64: Buffer.from(png).toString("base64"),
        mimeType: "image/png",
      }),
    );
    const mediaRef = String(media["draft"]["draftId"]);
    const got = ok(await call(rw, "pressbed_get", { ref: mediaRef }));
    assert.match(String(got["downloadUrl"]), new RegExp(`^${ORIGIN}/f/${mediaRef}/raw$`));
    const raw = await mf.dispatchFetch(String(got["downloadUrl"]), {
      headers: { authorization: `Bearer ${rw}` },
    });
    assert.strictEqual(raw.status, 200);
    assert.strictEqual((await raw.arrayBuffer()).byteLength, png.byteLength);

    const note = ok(await call(rw, "pressbed_put_file", { filename: "note.txt", text: "a€z" }));
    const noteRef = String(note["draft"]["draftId"]);
    let joined = "";
    let offset = 0;
    for (let step = 0; step < 10; step += 1) {
      const window = ok(
        await call(rw, "pressbed_read_text", { ref: noteRef, offset, maxBytes: 2 }),
      );
      assert.notInclude(window["text"], "�");
      joined += window["text"];
      if (window["nextOffset"] === undefined) {
        break;
      }
      offset = window["nextOffset"];
    }
    assert.strictEqual(joined, "a€z");
  });

  it("stops reading a streamed body as soon as it passes the request cap", async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(0x20);
    const total = 100;
    let pulled = 0;
    const body = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        pulled += 1;
        controller.enqueue(chunk);
        if (pulled >= total) {
          controller.close();
        }
      },
    });
    const init: NonNullable<Parameters<Miniflare["dispatchFetch"]>[1]> = {
      method: "POST",
      headers: {
        authorization: `Bearer ${await key("rw")}`,
        "content-type": "application/json",
      },
      body,
      duplex: "half",
    };
    const response = await mf.dispatchFetch(`${ORIGIN}/mcp`, init);
    await response.text();
    assert.strictEqual(response.status, 413);
    // The cap is about 3 MiB. The reader may hold a few chunks ahead, but not the whole 100 MiB.
    assert.isBelow(pulled, 40);
  });

  it("cuts a text window on a character boundary and never goes backwards", async () => {
    const rw = await key("rw");
    const put = ok(
      await call(rw, "pressbed_put_file", {
        filename: "e.txt",
        text: "A😀Z",
        mimeType: "text/plain",
      }),
    );
    const ref = String(put["draft"]["draftId"]);
    const inside = ok(await call(rw, "pressbed_read_text", { ref, offset: 2, maxBytes: 1 }));
    assert.strictEqual(inside["text"], "Z");
    assert.strictEqual(inside["bytes"], 1);
    const start = ok(await call(rw, "pressbed_read_text", { ref, offset: 1, maxBytes: 1 }));
    assert.strictEqual(start["text"], "😀");
    assert.strictEqual(start["nextOffset"], 5);

    const bom = ok(
      await call(rw, "pressbed_put_file", {
        filename: "bom.txt",
        text: "ab﻿cd",
        mimeType: "text/plain",
      }),
    );
    const mid = ok(
      await call(rw, "pressbed_read_text", { ref: String(bom["draft"]["draftId"]), offset: 2 }),
    );
    assert.strictEqual(mid["text"], "﻿cd");
  });

  it("decodes a declared single-byte charset and refuses an unreadable one", async () => {
    const rw = await key("rw");
    const put = (filename: string, bytes: ReadonlyArray<number>, mimeType: string) =>
      call(rw, "pressbed_put_file", {
        filename,
        contentBase64: Buffer.from(bytes).toString("base64"),
        mimeType,
      });
    const latin = ok(
      await put("cafe.csv", [0x63, 0x61, 0x66, 0xe9, 0x0a], "text/csv; charset=windows-1252"),
    );
    const read = ok(
      await call(rw, "pressbed_read_text", { ref: String(latin["draft"]["draftId"]) }),
    );
    assert.strictEqual(read["text"], "café\n");
    for (const charset of ["shift_jis", "not-a-charset"]) {
      const odd = ok(await put(`odd-${charset}.csv`, [0x61, 0x62], `text/csv; charset=${charset}`));
      const reply = await call(rw, "pressbed_read_text", { ref: String(odd["draft"]["draftId"]) });
      assert.strictEqual(reply.status, 200, reply.text);
      assert.isTrue(reply.body["result"].isError);
      assert.include(String(reply.body["result"].content[0].text), charset);
    }
  });

  it("refuses text that declares a charset other than UTF-8", async () => {
    const rw = await key("rw");
    const reply = await call(rw, "pressbed_put_file", {
      filename: "latin.csv",
      text: "café\n",
      mimeType: "text/csv; charset=windows-1252",
    });
    assert.strictEqual(reply.status, 200, reply.text);
    assert.isTrue(reply.body["result"].isError);
    const message = String(reply.body["result"].content[0].text);
    assert.include(message, "contentBase64");
    assert.include(message, "windows-1252");
    const kept = ok(
      await call(rw, "pressbed_put_file", {
        filename: "utf8.csv",
        text: "café\n",
        mimeType: "text/csv; charset=UTF-8",
      }),
    );
    const read = ok(
      await call(rw, "pressbed_read_text", { ref: String(kept["draft"]["draftId"]) }),
    );
    assert.strictEqual(read["text"], "café\n");
  });

  it("gives no download URL for a disabled draft", async () => {
    const rw = await key("rw");
    const made = ok(await call(rw, "pressbed_put_doc", { content: "# Off\n" }));
    const ref = String(made["draftId"]);
    assert.match(String(ok(await call(rw, "pressbed_get", { ref }))["downloadUrl"]), /\/source$/);
    const off = await post(`/api/drafts/${ref}/disable`, TOKEN, {});
    assert.strictEqual(off.status, 200, off.text);
    const got = ok(await call(rw, "pressbed_get", { ref }));
    assert.isNull(got["downloadUrl"]);
    assert.strictEqual(got["draft"]["draftId"], ref);
    const withFiles = ok(await call(rw, "pressbed_get", { ref, include: ["files", "download"] }));
    assert.strictEqual(withFiles["draft"]["draftId"], ref);
    assert.isNull(withFiles["files"]);
    assert.isNull(withFiles["downloadUrl"]);
  });

  it("refuses a body over the request limit", async () => {
    const response = await mf.dispatchFetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "ping",
        pad: "x".repeat(4 * 1024 * 1024),
      }),
    });
    assert.strictEqual(response.status, 413);
    await response.text();
  });
});
