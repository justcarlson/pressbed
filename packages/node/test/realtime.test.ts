import { assert, describe, it } from "@effect/vitest";
import { followEvents, parseFrames, signalsOf, triggerOfBody } from "../src/realtime-client.ts";
import type { Signal } from "../src/realtime-client.ts";

const doc = (path: string, body: unknown, over: Record<string, unknown> = {}) => ({
  seq: 7,
  time: "t",
  a: "draft1",
  type: "doc",
  by: "someone",
  data: { path, v: 3, deleted: false, data: body },
  ...over,
});

const comment = (agent: unknown) => ({
  agent,
  anchor: { quote: "x" },
  msgs: [
    { by: "ann", text: "first", time: "t1" },
    { by: "bob", text: "second", time: "t2" },
  ],
});

describe("signalsOf", () => {
  it("turns a requested comment into a trigger from the last author", () => {
    const [signal] = signalsOf(doc("_comments/c1", comment("requested")), "m1");
    assert.strictEqual(signal?.tag, "trigger");
    if (signal?.tag !== "trigger") return;
    assert.strictEqual(signal.trigger.kind, "comment");
    assert.strictEqual(signal.trigger.ref, "draft1");
    assert.strictEqual(signal.trigger.itemId, "c1");
    assert.strictEqual(signal.trigger.rev, 3);
    assert.strictEqual(signal.trigger.principal, "bob");
    assert.strictEqual(signal.trigger.messages.length, 2);
  });

  it("ignores a comment in any other agent state", () => {
    for (const state of ["", "delivered", "failed", "REQUESTED", 1]) {
      assert.deepStrictEqual(signalsOf(doc("_comments/c1", comment(state)), "m1"), []);
    }
  });

  it("takes a chat only when it names this host", () => {
    const chat = (host: string) => ({
      agent: "requested",
      host,
      owner: "ann",
      msgs: [{ by: "ann", text: "hi", time: "t" }],
    });
    assert.strictEqual(signalsOf(doc("_chats/s1", chat("m1")), "m1")[0]?.tag, "trigger");
    assert.deepStrictEqual(signalsOf(doc("_chats/s1", chat("m2")), "m1"), []);
    assert.deepStrictEqual(signalsOf(doc("_chats/s1", chat("M1")), "m1"), []);
  });

  it("ignores other documents and unsafe ids", () => {
    assert.deepStrictEqual(signalsOf(doc("notes/readme", comment("requested")), "m1"), []);
    assert.deepStrictEqual(signalsOf(doc("_comments/../x", comment("requested")), "m1"), []);
    assert.deepStrictEqual(signalsOf(doc("_comments/", comment("requested")), "m1"), []);
    assert.deepStrictEqual(signalsOf(doc("_comments/c1", "text"), "m1"), []);
    assert.deepStrictEqual(signalsOf("junk", "m1"), []);
    assert.deepStrictEqual(signalsOf({ type: "doc", a: 5 }, "m1"), []);
  });

  it("reports deletes and resyncs", () => {
    const gone = signalsOf(
      doc("_chats/s1", null, { data: { path: "_chats/s1", v: 4, deleted: true, data: null } }),
      "m1",
    );
    assert.deepStrictEqual(gone, [{ tag: "cancel", ref: "draft1", kind: "chat", itemId: "s1" }]);
    assert.deepStrictEqual(signalsOf({ type: "delete", a: "draft1" }, "m1"), [
      { tag: "cancel", ref: "draft1", itemId: "" },
    ]);
    assert.deepStrictEqual(signalsOf({ type: "resync", a: "draft1" }, "m1"), [{ tag: "resync" }]);
  });

  it("gives the same trigger for an event and for a catch-up read", () => {
    const fromEvent = signalsOf(doc("_comments/c1", comment("requested")), "m1")[0];
    const fromBody = triggerOfBody("draft1", "_comments/c1", 3, comment("requested"), "m1");
    assert.isDefined(fromBody);
    assert.deepStrictEqual(
      fromEvent,
      fromBody === undefined ? undefined : { tag: "trigger", trigger: fromBody },
    );
  });
});

describe("parseFrames", () => {
  it("splits whole frames and keeps the rest", () => {
    const parsed = parseFrames(': hello\n\nid: 4\nevent: doc\ndata: {"a":1}\n\nid: 5\ndata: part');
    assert.deepStrictEqual(parsed.frames, [{ id: "4", event: "doc", data: '{"a":1}' }]);
    assert.strictEqual(parsed.rest, "id: 5\ndata: part");
  });

  it("joins data lines and accepts CRLF", () => {
    const parsed = parseFrames("id: 1\r\ndata: a\r\ndata: b\r\n\r\n");
    assert.deepStrictEqual(parsed.frames, [{ id: "1", event: "message", data: "a\nb" }]);
  });
});

describe("followEvents", () => {
  const sse = (text: string, status = 200): Response =>
    new Response(text, { status, headers: { "content-type": "text/event-stream" } });

  const frame = (seq: number, body: unknown): string =>
    `id: ${seq}\nevent: doc\ndata: ${JSON.stringify(doc("_comments/c1", body, { seq }))}\n\n`;

  it("reads a stream, saves the cursor, and reconnects with it", async () => {
    const abort = new AbortController();
    const signals: Array<Signal> = [];
    const cursors: Array<number> = [];
    const seen: Array<Record<string, string> | undefined> = [];
    let calls = 0;
    await followEvents({
      host: "m1",
      cursor: 2,
      signal: abort.signal,
      sleep: () => Promise.resolve(),
      onSignal: (found) => signals.push(found),
      onCursor: (seq) => cursors.push(seq),
      onFatal: () => abort.abort(),
      open: (path, headers) => {
        calls += 1;
        seen.push(headers);
        assert.strictEqual(path, "/api/events");
        if (calls === 2) abort.abort();
        return Promise.resolve(
          sse(calls === 1 ? frame(5, comment("requested")) + frame(6, comment("")) : ""),
        );
      },
    });
    assert.strictEqual(signals.length, 1);
    assert.deepStrictEqual(cursors, [5, 6]);
    assert.strictEqual(seen[0]?.["last-event-id"], "2");
    assert.strictEqual(seen[1]?.["last-event-id"], "6");
  });

  it("stops at once when the key is refused", async () => {
    const abort = new AbortController();
    const fatal: Array<string> = [];
    await followEvents({
      host: "m1",
      cursor: undefined,
      signal: abort.signal,
      sleep: () => Promise.resolve(),
      onSignal: () => undefined,
      onCursor: () => undefined,
      onFatal: (message) => fatal.push(message),
      open: () => Promise.resolve(new Response("no", { status: 403 })),
    });
    assert.strictEqual(fatal.length, 1);
    assert.notInclude(fatal[0] ?? "", "Bearer");
  });

  it("falls back to the long poll after failed streams, and resumes from nextSeq", async () => {
    const abort = new AbortController();
    const signals: Array<Signal> = [];
    const paths: Array<string> = [];
    await followEvents({
      host: "m1",
      cursor: 1,
      sseFailures: 2,
      signal: abort.signal,
      sleep: () => Promise.resolve(),
      onSignal: (found) => signals.push(found),
      onCursor: () => undefined,
      onFatal: () => abort.abort(),
      open: (path) => {
        paths.push(path);
        if (path.startsWith("/api/events/poll")) {
          if (paths.filter((item) => item.startsWith("/api/events/poll")).length > 1) {
            abort.abort();
          }
          return Promise.resolve(
            Response.json({
              events: [doc("_comments/c1", comment("requested"), { seq: 9 })],
              nextSeq: 9,
            }),
          );
        }
        return Promise.resolve(new Response("busy", { status: 503 }));
      },
    });
    assert.deepStrictEqual(paths.slice(0, 2), ["/api/events", "/api/events"]);
    assert.strictEqual(paths[2], "/api/events/poll?since=1&timeout=25");
    assert.strictEqual(paths[3], "/api/events/poll?since=9&timeout=25");
    assert.strictEqual(signals.length, 2);
  });

  it("passes a resync frame on as a resync", async () => {
    const abort = new AbortController();
    const signals: Array<Signal> = [];
    await followEvents({
      host: "m1",
      cursor: undefined,
      signal: abort.signal,
      sleep: () => Promise.resolve(),
      onSignal: (found) => {
        signals.push(found);
        abort.abort();
      },
      onCursor: () => undefined,
      onFatal: () => undefined,
      open: () => Promise.resolve(sse("event: resync\ndata: {}\n\n")),
    });
    assert.deepStrictEqual(signals, [{ tag: "resync" }]);
  });
});
