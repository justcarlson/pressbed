/* oxlint-disable typescript/no-explicit-any,executor/no-json-parse,executor/no-try-catch-or-throw,executor/no-error-constructor,executor/no-promise-client-surface,executor/no-promise-reject,executor/no-unknown-error-message,max-nested-callbacks -- the tests read many JSON shapes and drive a mock T3 over loopback */
/// <reference lib="dom" />
/**
 * Suite 3 of the W12B end-to-end tests: comments, the event stream, the agent node, the live
 * viewer and the editors, over real `main.ts` servers and, for the browser half, a real headless
 * Chromium. Every account is `@example.test`, every address is loopback, and the mock T3 the node
 * talks to is a loopback HTTP server inside the test.
 */
import { assert, describe, it } from "@effect/vitest";
import { Context, Effect, Layer } from "effect";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Browser, BrowserContext, Frame, Page } from "playwright-core";
import { docEntryHtml } from "@pressbed/editors/doc-page";
import { designEntryHtml } from "@pressbed/editors/design-page";
import { slidesEntryHtml } from "@pressbed/editors/slides";
import { whiteboardEntryHtml } from "@pressbed/editors/whiteboard";
import { CLIENT_ID, CLIENT_SECRET, FakeIdp } from "../../../core/test/support/fake-idp.ts";
import { makePressbedClient } from "../../../node/src/pressbed-client.ts";
import { runNode } from "../../../node/src/runner.ts";
import { makeT3HttpAdapter } from "../../../node/src/t3-http.ts";
import { turnTokenFile } from "../../../node/src/turn-files.ts";
import { buildArtifactFiles } from "../../src/artifacts/bundle.ts";
import { api, csrfOf, firstCookie, send, startServer, TOKEN } from "../support/blackbox.ts";
import type { Running } from "../support/blackbox.ts";
import {
  asWho,
  createArtifactViaApi,
  e2eApi,
  e2eSend,
  grantRole,
  launchBrowser,
  readDocViaApi,
  runPressbedCli,
  World,
  worldLayer,
  writeDocViaApi,
} from "./support/harness.ts";
import type { E2eWorld, Who } from "./support/harness.ts";

/** One value per run, so the names of a test never meet the names of another. */
const RUN = Date.now().toString(36);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Poll `probe` until it answers something, or fail after `ms`. */
const until = async <A>(
  what: string,
  probe: () => Promise<A | undefined | false>,
  ms = 20_000,
  detail?: () => Promise<string> | string,
): Promise<A> => {
  const stop = Date.now() + ms;
  for (;;) {
    const found = await probe();
    if (found !== undefined && found !== false) return found;
    if (Date.now() > stop) {
      const extra = detail === undefined ? "" : `: ${await detail()}`;
      throw new Error(`timed out waiting for ${what}${extra}`);
    }
    await pause(40);
  }
};

// --- Raw event streams ----------------------------------------------------------------------

interface Stream {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly text: () => string;
  readonly ended: () => boolean;
  readonly close: () => void;
}

interface Frame0 {
  readonly id?: string;
  readonly event?: string;
  readonly data?: any;
}

/** The frames of an event stream's text. Comment lines (`:`) are not frames. */
const framesOf = (text: string): ReadonlyArray<Frame0> =>
  text
    .split("\n\n")
    .map((block) => block.trim())
    .filter((block) => block !== "" && !block.startsWith(":"))
    .map((block) => {
      const out: { id?: string; event?: string; data?: any } = {};
      for (const line of block.split("\n")) {
        if (line.startsWith("id: ")) out.id = line.slice(4);
        else if (line.startsWith("event: ")) out.event = line.slice(7);
        else if (line.startsWith("data: ")) {
          try {
            out.data = JSON.parse(line.slice(6));
          } catch {
            out.data = line.slice(6);
          }
        }
      }
      return out;
    });

/** Open `GET path` as `who` and keep reading. A non-200 answer ends at once with its body. */
const openStream = (world: E2eWorld, who: Who, path: string, extra: Record<string, string> = {}) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<Stream>((resolve, reject) => {
          const sent = asWho(world, who, { headers: extra });
          const headers: Record<string, string> = {
            Accept: "text/event-stream",
            ...(sent.token === null || sent.token === undefined
              ? sent.token === undefined
                ? { Authorization: `Bearer ${TOKEN}` }
                : {}
              : { Authorization: `Bearer ${sent.token}` }),
          };
          for (const [name, value] of Object.entries(sent.headers ?? {})) {
            headers[name] = String(value);
          }
          const req = httpRequest(
            { host: "127.0.0.1", port: world.server.port, path, headers },
            (res) => {
              let body = "";
              let done = false;
              res.setEncoding("utf8");
              res.on("data", (chunk: string) => {
                body += chunk;
              });
              res.on("end", () => {
                done = true;
              });
              res.on("close", () => {
                done = true;
              });
              const flat: Record<string, string> = {};
              for (const [name, value] of Object.entries(res.headers)) {
                flat[name] = Array.isArray(value) ? value.join(", ") : String(value ?? "");
              }
              resolve({
                status: res.statusCode ?? 0,
                headers: flat,
                text: () => body,
                ended: () => done,
                close: () => {
                  req.destroy();
                },
              });
            },
          );
          req.on("error", (error) => reject(error));
          req.end();
        }),
    ),
    (stream) => Effect.sync(() => stream.close()),
  );

const docFrames = (stream: Stream): ReadonlyArray<Frame0> =>
  framesOf(stream.text()).filter((frame) => frame.event === "doc");

// --- Mock T3 and the in-process node --------------------------------------------------------

const T3_TOKEN = "t3-access-token-for-tests";
const HOST = "box-1";

interface MockT3 {
  readonly url: string;
  readonly launches: Array<{ readonly args: Record<string, unknown> }>;
  readonly sends: Array<{ readonly threadId: string; readonly message: string }>;
  /** The number of prompt sends the mock refuses with a 500 before it works again. */
  failSends: number;
  /** Every prompt send the node tried, the refused ones too. */
  attempts: number;
  onSend: (threadId: string, message: string) => Promise<void>;
  readonly close: () => Promise<void>;
}

const readBody = (req: IncomingMessage): Promise<string> =>
  new Promise((resolve) => {
    let text = "";
    req.on("data", (chunk: Buffer) => {
      text += chunk.toString();
    });
    req.on("end", () => resolve(text));
  });

const startMockT3 = async (): Promise<MockT3> => {
  const threads = new Map<string, { runtimeMode: string; status: string }>();
  const mock: MockT3 = {
    url: "",
    launches: [],
    sends: [],
    failSends: 0,
    attempts: 0,
    onSend: () => Promise.resolve(),
    close: () => Promise.resolve(),
  };
  const reply = (res: ServerResponse, id: unknown, data: unknown): void => {
    res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(data) }] },
      }),
    );
  };
  const http: HttpServer = createServer((req, res) => {
    void (async () => {
      const raw = await readBody(req);
      if (req.headers.authorization !== `Bearer ${T3_TOKEN}`) {
        res.writeHead(401).end("denied");
        return;
      }
      const rpc = JSON.parse(raw) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };
      if (rpc.method === "notifications/initialized") {
        res.writeHead(202).end();
        return;
      }
      if (rpc.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "s1" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              serverInfo: { name: "mock" },
            },
          }),
        );
        return;
      }
      const args = rpc.params?.arguments ?? {};
      if (rpc.params?.name === "t3_thread_launch") {
        mock.launches.push({ args });
        const threadId = `thr-${mock.launches.length}`;
        threads.set(threadId, { runtimeMode: String(args["runtimeMode"]), status: "idle" });
        reply(res, rpc.id, { threadId, runtimeMode: args["runtimeMode"], status: "idle" });
        return;
      }
      if (rpc.params?.name === "t3_thread_read") {
        const threadId = String(args["threadId"]);
        reply(res, rpc.id, { threadId, ...threads.get(threadId) });
        return;
      }
      if (rpc.params?.name === "t3_thread_send") {
        const threadId = String(args["threadId"]);
        const message = String(args["message"]);
        mock.attempts += 1;
        if (mock.failSends > 0) {
          mock.failSends -= 1;
          res.writeHead(500).end("mock send failure");
          return;
        }
        mock.sends.push({ threadId, message });
        const thread = threads.get(threadId);
        if (thread !== undefined) thread.status = "running";
        reply(res, rpc.id, { ok: true });
        void mock.onSend(threadId, message).finally(() => {
          if (thread !== undefined) thread.status = "idle";
        });
        return;
      }
      res.writeHead(404).end();
    })();
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const address = http.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return Object.assign(mock, {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => http.close(() => resolve())),
  });
};

interface NodeRun {
  readonly mock: MockT3;
  readonly stateDir: string;
  readonly logs: Array<string>;
  readonly stop: () => Promise<{ readonly reason: string }>;
}

/** A real node runner against the world, talking to a mock T3 on loopback. Never a real T3. */
const startNode = async (world: {
  readonly origin: string;
  readonly keys: { readonly node: string };
}): Promise<NodeRun> => {
  const mock = await startMockT3();
  const stateDir = mkdtempSync(join(tmpdir(), "pressbed-e2e-node-"));
  mkdirSync(join(stateDir, "node"), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(stateDir, "node", "t3-token.json"),
    JSON.stringify({
      baseUrl: mock.url,
      accessToken: T3_TOKEN,
      expiresAt: new Date(Date.now() + 40 * 86_400_000).toISOString(),
    }),
    { mode: 0o600 },
  );
  const client = makePressbedClient(world.origin, world.keys.node);
  const adapter = makeT3HttpAdapter({
    baseUrl: mock.url,
    stateDir,
    binary: { ok: false, reason: "absent", detail: "no binary in this test" },
    childEnv: {},
  });
  const logs: Array<string> = [];
  const abort = new AbortController();
  const done = runNode({
    client,
    adapter,
    stateDir,
    host: HOST,
    minRole: 4,
    signal: abort.signal,
    log: (line) => logs.push(line),
    heartbeatMs: 500,
    pollMs: 40,
    minRunMs: 60,
    quietPolls: 2,
    drainMs: 2_000,
  });
  return {
    mock,
    stateDir,
    logs,
    stop: async () => {
      abort.abort();
      const exit = await done;
      await mock.close();
      rmSync(stateDir, { recursive: true, force: true });
      return exit;
    },
  };
};

const tokenOf = (stateDir: string, threadId: string): string =>
  readFileSync(turnTokenFile(stateDir, threadId), "utf8").trim();

const tokenGone = (stateDir: string, threadId: string) =>
  until("the token file gone", async () => {
    try {
      statSync(turnTokenFile(stateDir, threadId));
      return undefined;
    } catch {
      return true;
    }
  });

/** Make a comment as `who` and give back its id. */
const commentAs = (world: E2eWorld, who: Who, ref: string, text: string, anchor?: unknown) =>
  Effect.gen(function* () {
    const made = yield* e2eApi(world, who, `/api/a/${ref}/comments`, {
      json: anchor === undefined ? { text } : { text, anchor },
    });
    assert.strictEqual(made.status, 200, JSON.stringify(made.body));
    return String(made.body["comment"].id);
  });

const commentOf = (world: E2eWorld, ref: string, cid: string, who: Who = "owner") =>
  Effect.gen(function* () {
    const list = yield* e2eApi(world, who, `/api/a/${ref}/comments`);
    assert.strictEqual(list.status, 200, JSON.stringify(list.body));
    return ((list.body["comments"] ?? []) as Array<any>).find((item) => item["id"] === cid);
  });

// --- The API half ---------------------------------------------------------------------------

describe("realtime and collaboration, API and command", () => {
  it.layer(worldLayer, { timeout: 180_000 })("the shared world", (it) => {
    it.effect(
      "E21 a comment thread only grows: no direct write rewrites, spoofs or deletes its history",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const ref = yield* createArtifactViaApi(world, { title: `E21 ${RUN}` });
          yield* grantRole(world, ref, "editor", "editor");
          yield* grantRole(world, ref, "commenter", "commenter");
          yield* grantRole(world, ref, "viewer", "viewer");

          const cid = yield* commentAs(world, "commenter", ref, "First words.", {
            quote: "Hero heading",
          });
          // The server stamps who wrote it and when; the comment is signed and chained.
          const first = yield* commentOf(world, ref, cid);
          assert.strictEqual(first.msgs.length, 1);
          assert.strictEqual(first.msgs[0].text, "First words.");
          const commenterBy = String(first.msgs[0].by);
          assert.isAbove(commenterBy.length, 0);
          assert.strictEqual(first.resolved, false);
          assert.isTrue(first.verified, "a fresh thread verifies");

          // A body that names someone else as the author is still stamped with the real author.
          const spoof = yield* e2eApi(world, "commenter", `/api/a/${ref}/comments/${cid}/reply`, {
            json: { text: "Spoof try.", by: "owner@example.test", time: 1 },
          });
          assert.strictEqual(spoof.status, 200, JSON.stringify(spoof.body));
          const afterSpoof = yield* commentOf(world, ref, cid);
          assert.strictEqual(afterSpoof.msgs.length, 2);
          assert.strictEqual(String(afterSpoof.msgs[1].by), commenterBy);
          assert.notInclude(JSON.stringify(afterSpoof.msgs), "owner@example.test");

          // An honest reply from the editor, then resolve and reopen.
          const honest = yield* e2eApi(world, "editor", `/api/a/${ref}/comments/${cid}/reply`, {
            json: { text: "Fixed." },
          });
          assert.strictEqual(honest.status, 200, JSON.stringify(honest.body));
          const resolved = yield* e2eApi(world, "editor", `/api/a/${ref}/comments/${cid}/resolve`, {
            json: { resolved: true },
          });
          assert.strictEqual(resolved.status, 200, JSON.stringify(resolved.body));
          assert.strictEqual((yield* commentOf(world, ref, cid)).resolved, true);
          const reopened = yield* e2eApi(world, "editor", `/api/a/${ref}/comments/${cid}/resolve`, {
            json: { resolved: false },
          });
          assert.strictEqual(reopened.status, 200, JSON.stringify(reopened.body));
          const before = yield* commentOf(world, ref, cid);
          assert.strictEqual(before.resolved, false);
          assert.strictEqual(before.msgs.length, 3);

          // No generic document write reaches a thread, for anyone, in any verb.
          const path = `_comments/${cid}`;
          const reword = {
            ...before,
            msgs: [{ ...before.msgs[0], text: "Reworded.", by: "owner@example.test" }],
            anchor: { quote: "Elsewhere" },
          };
          for (const who of ["owner", "editor", "commenter"] as const) {
            const put = yield* e2eApi(world, who, `/api/a/${ref}/d/${path}`, {
              method: "PUT",
              json: reword,
              headers: { "If-Match": String(before.rev) },
            });
            assert.include([400, 403], put.status, `${who} PUT: ${JSON.stringify(put.body)}`);
            const patch = yield* e2eApi(world, who, `/api/a/${ref}/d/${path}`, {
              method: "PATCH",
              json: { msgs: [] },
            });
            assert.include([400, 403, 404, 405], patch.status, `${who} PATCH`);
            const del = yield* e2eApi(world, who, `/api/a/${ref}/d/${path}`, { method: "DELETE" });
            assert.strictEqual(del.status, 403, `${who} DELETE: ${JSON.stringify(del.body)}`);
          }
          const after = yield* commentOf(world, ref, cid);
          assert.deepStrictEqual(after.msgs, before.msgs);
          assert.deepStrictEqual(after.anchor, before.anchor);
          assert.isTrue(after.verified);

          // Invalid shapes are refused before anything is written.
          const empty = yield* e2eApi(world, "commenter", `/api/a/${ref}/comments`, {
            json: { text: "" },
          });
          assert.strictEqual(empty.status, 400);
          const huge = yield* e2eApi(world, "commenter", `/api/a/${ref}/comments/${cid}/reply`, {
            json: { text: "x".repeat(10_001) },
          });
          assert.strictEqual(huge.status, 400);
          const notText = yield* e2eApi(world, "commenter", `/api/a/${ref}/comments/${cid}/reply`, {
            json: { text: 7 },
          });
          assert.strictEqual(notText.status, 400);
          const missing = yield* e2eApi(world, "commenter", `/api/a/${ref}/comments/nope/reply`, {
            json: { text: "Hello?" },
          });
          assert.strictEqual(missing.status, 404);
          // A viewer reads the thread and cannot add to it.
          const viewerReply = yield* e2eApi(
            world,
            "viewer",
            `/api/a/${ref}/comments/${cid}/reply`,
            {
              json: { text: "Let me in." },
            },
          );
          assert.strictEqual(viewerReply.status, 403);
          assert.strictEqual((yield* commentOf(world, ref, cid, "viewer")).msgs.length, 3);
          // A commenter cannot delete; the owner deletes through the comment route only.
          const denied = yield* e2eApi(world, "commenter", `/api/a/${ref}/comments/${cid}`, {
            method: "DELETE",
          });
          assert.strictEqual(denied.status, 403, JSON.stringify(denied.body));
          const gone = yield* e2eApi(world, "owner", `/api/a/${ref}/comments/${cid}`, {
            method: "DELETE",
          });
          assert.strictEqual(gone.status, 200, JSON.stringify(gone.body));
          assert.isUndefined(yield* commentOf(world, ref, cid));
        }),
      30_000,
    );

    it.effect(
      "E22 the event stream leaks nothing: current values only, no cross-site, no hidden artifact",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const ref = yield* createArtifactViaApi(world, { title: `E22 ${RUN}` });
          const secret = yield* createArtifactViaApi(world, { title: `E22 secret ${RUN}` });
          yield* grantRole(world, ref, "viewer", "viewer");

          // Three writes of one document, then one document that is deleted again.
          const rev1 = yield* writeDocViaApi(
            world,
            ref,
            "notes/a",
            { text: "one" },
            { ifMatch: "0" },
          );
          assert.strictEqual(rev1.status, 200, JSON.stringify(rev1.body));
          const rev2 = yield* writeDocViaApi(
            world,
            ref,
            "notes/a",
            { text: "two" },
            { ifMatch: "1" },
          );
          assert.strictEqual(rev2.status, 200, JSON.stringify(rev2.body));
          yield* writeDocViaApi(world, ref, "notes/gone", { text: "bye" }, { ifMatch: "0" });
          const dropped = yield* e2eApi(world, "owner", `/api/a/${ref}/d/notes/gone`, {
            method: "DELETE",
          });
          assert.strictEqual(dropped.status, 200, JSON.stringify(dropped.body));
          yield* writeDocViaApi(
            world,
            ref,
            "users/owner@example.test/note",
            { mine: true },
            { ifMatch: "0" },
          );
          yield* writeDocViaApi(world, secret, "secret/plan", { text: "hidden" }, { ifMatch: "0" });

          // The viewer replays the current visible state of this artifact, once per document.
          const stream = yield* openStream(world, "viewer", `/api/events?a=${ref}&since=0`);
          assert.strictEqual(stream.status, 200);
          assert.strictEqual(stream.headers["content-type"]?.split(";")[0], "text/event-stream");
          assert.strictEqual(stream.headers["cache-control"], "no-store");
          yield* Effect.promise(() =>
            until("the replay", async () => docFrames(stream).length >= 2),
          );
          yield* Effect.promise(() => pause(300));
          const docs = docFrames(stream);
          const byPath = (path: string) => docs.filter((frame) => frame.data?.data?.path === path);
          assert.strictEqual(byPath("notes/a").length, 1, stream.text());
          assert.strictEqual(byPath("notes/a")[0]?.data.data.v, 2);
          assert.isTrue(byPath("notes/gone").every((frame) => frame.data.data.deleted === true));
          const text = stream.text();
          assert.notInclude(text, '"text":"one"');
          assert.notInclude(text, "bye");
          assert.notInclude(text, "secret/plan");
          assert.notInclude(text, secret);
          assert.notInclude(text, "users/owner@example.test");
          assert.notInclude(text, '"was"');

          // A stranger learns nothing about an artifact they hold no grant on.
          const stranger = yield* openStream(world, "stranger", `/api/events?a=${secret}&since=0`);
          assert.include([403, 404], stranger.status);
          yield* Effect.promise(() => pause(150));
          assert.notInclude(stranger.text(), "secret/plan");
          const strangerAll = yield* openStream(world, "stranger", "/api/events?since=0");
          yield* Effect.promise(() => pause(400));
          assert.notInclude(strangerAll.text(), secret);
          assert.notInclude(strangerAll.text(), ref);
          const pollStranger = yield* e2eApi(
            world,
            "stranger",
            `/api/events/poll?a=${secret}&since=0&timeout=1`,
          );
          const pollMissing = yield* e2eApi(
            world,
            "stranger",
            `/api/events/poll?a=d_missing&since=0&timeout=1`,
          );
          assert.strictEqual(pollStranger.status, 404);
          assert.deepStrictEqual(pollStranger.body, pollMissing.body);

          // A request that carries no sign-in is refused whatever its site: a cross-site one by name.
          for (const site of ["cross-site", "same-site", "none"]) {
            const blocked = yield* openStream(world, "anon", `/api/events?a=${ref}`, {
              "Sec-Fetch-Site": site,
            });
            assert.strictEqual(blocked.status, site === "cross-site" ? 403 : 401, site);
            assert.notInclude(blocked.text(), ref);
            const polled = yield* e2eSend(
              world,
              "anon",
              `/api/events/poll?a=${ref}&since=0&timeout=1`,
              {
                headers: { "Sec-Fetch-Site": site },
              },
            );
            assert.strictEqual(polled.status, site === "cross-site" ? 403 : 401, `poll ${site}`);
          }
          // Nobody at all gets nothing.
          const anon = yield* openStream(world, "anon", `/api/events?a=${ref}`);
          assert.strictEqual(anon.status, 401);

          // Presence is for a same-origin signed-in page that asks for it.
          const here = yield* openStream(world, "viewer", `/api/events?a=${ref}&here`);
          yield* Effect.promise(() =>
            until("the presence frame", async () =>
              framesOf(here.text()).some((frame) => frame.event === "here"),
            ),
          );
          const presence = framesOf(here.text()).find((frame) => frame.event === "here");
          assert.deepStrictEqual(presence?.data.data, ["viewer@example.test"]);
          assert.strictEqual(presence?.data.seq, 0);
          assert.isUndefined(presence?.id);
          const plain = yield* openStream(world, "viewer", `/api/events?a=${ref}`);
          yield* Effect.promise(() => pause(400));
          assert.isFalse(framesOf(plain.text()).some((frame) => frame.event === "here"));
          const bare = yield* openStream(world, "owner", `/api/events?a=${ref}&here`);
          yield* Effect.promise(() => pause(400));
          assert.isFalse(
            framesOf(bare.text()).some((frame) => frame.event === "here"),
            "a bearer call with no same-origin page shows no presence",
          );

          // Per role: the owner's stream has the same shared documents, and no one's users/ document
          // that is not their own.
          const ownerSees = yield* openStream(world, "owner", `/api/events?a=${ref}&since=0`);
          yield* Effect.promise(() =>
            until("the owner replay", async () => docFrames(ownerSees).length >= 2),
          );
          yield* Effect.promise(() => pause(300));
          const ownerPaths = docFrames(ownerSees).map((frame) => frame.data?.data?.path);
          assert.includeMembers(ownerPaths, ["notes/a", "notes/gone"]);
          assert.notInclude(ownerPaths, "users/owner@example.test/note");
        }),
      45_000,
    );

    it.effect(
      "E27 the stream opens with a ready line, numbers every frame and resumes without a replay",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const ref = yield* createArtifactViaApi(world, { title: `E27 ${RUN}` });
          const stream = yield* openStream(world, "owner", `/api/events?a=${ref}&since=0`);
          assert.strictEqual(stream.status, 200);
          assert.isUndefined(stream.headers["content-encoding"]);
          yield* Effect.promise(() => until("the ready line", async () => stream.text() !== ""));
          assert.isTrue(stream.text().startsWith(": ready\n\n"), stream.text());

          yield* writeDocViaApi(world, ref, "live/one", { n: 1 }, { ifMatch: "0" });
          yield* writeDocViaApi(world, ref, "live/two", { n: 2 }, { ifMatch: "0" });
          yield* Effect.promise(() =>
            until("both frames", async () => docFrames(stream).length >= 2),
          );
          const frames = docFrames(stream);
          for (const frame of frames) {
            assert.match(String(frame.id), /^\d+$/u);
            assert.strictEqual(frame.id, String(frame.data.seq));
            assert.deepStrictEqual(Object.keys(frame.data).sort(), [
              "a",
              "by",
              "data",
              "seq",
              "time",
              "type",
            ]);
          }
          const ids = frames.map((frame) => Number(frame.id));
          assert.isTrue(ids[1]! > ids[0]!, "the ids grow");
          const last = ids[ids.length - 1]!;
          stream.close();

          // Resume from the last id: only the newer frame comes, with the query and with the header.
          yield* writeDocViaApi(world, ref, "live/three", { n: 3 }, { ifMatch: "0" });
          const byQuery = yield* openStream(world, "owner", `/api/events?a=${ref}&since=${last}`);
          yield* Effect.promise(() =>
            until("the new frame", async () => docFrames(byQuery).length >= 1),
          );
          yield* Effect.promise(() => pause(300));
          assert.deepStrictEqual(
            docFrames(byQuery).map((frame) => frame.data.data.path),
            ["live/three"],
          );
          const byHeader = yield* openStream(world, "owner", `/api/events?a=${ref}`, {
            "Last-Event-ID": String(last),
          });
          yield* Effect.promise(() =>
            until("the header frame", async () => docFrames(byHeader).length >= 1),
          );
          yield* Effect.promise(() => pause(300));
          assert.deepStrictEqual(
            docFrames(byHeader).map((frame) => frame.data.data.path),
            ["live/three"],
          );
          // An invalid cursor starts at the live head and replays nothing.
          for (const cursor of ["abc", "-4"]) {
            const odd = yield* openStream(world, "owner", `/api/events?a=${ref}&since=${cursor}`);
            yield* Effect.promise(() => pause(300));
            assert.strictEqual(docFrames(odd).length, 0, cursor);
          }

          // The poll cursor advances, and a quiet poll answers empty at its deadline.
          const first = yield* e2eApi(
            world,
            "owner",
            `/api/events/poll?a=${ref}&since=0&timeout=2`,
          );
          assert.strictEqual(first.status, 200, JSON.stringify(first.body));
          assert.isAbove(first.body.events.length, 0);
          assert.isAtLeast(first.body.nextSeq, last);
          const started = Date.now();
          const quiet = yield* e2eApi(
            world,
            "owner",
            `/api/events/poll?a=${ref}&since=${first.body.nextSeq}&timeout=1`,
          );
          assert.strictEqual(quiet.status, 200);
          assert.deepStrictEqual(quiet.body.events, []);
          assert.strictEqual(quiet.body.nextSeq, first.body.nextSeq);
          assert.isAtLeast(Date.now() - started, 800, "a quiet poll holds until its deadline");
          const bare = yield* e2eApi(world, "owner", `/api/events/poll?a=${ref}`);
          assert.deepStrictEqual(bare.body.events, []);
          assert.isAbove(bare.body.nextSeq, 0);
          // A reader key may not poll; nobody may either.
          assert.strictEqual(
            (yield* e2eApi(world, { key: world.keys.ro }, `/api/events/poll?a=${ref}`)).status,
            403,
          );
          assert.strictEqual(
            (yield* e2eApi(world, "anon", `/api/events/poll?a=${ref}`)).status,
            401,
          );
        }),
      45_000,
    );

    it.effect(
      "E26 a comment reaches the T3 agent only when an editor asks, in approval-required mode, with retries",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const ref = yield* createArtifactViaApi(world, { title: `E26 ${RUN}` });
          yield* grantRole(world, ref, "commenter", "commenter");
          yield* grantRole(world, ref, "editor", "editor");
          const node = yield* Effect.promise(() => startNode(world));
          let turn = "";
          let answerWith = "Tightened.";
          node.mock.onSend = async (threadId) => {
            turn = tokenOf(node.stateDir, threadId);
            const cid = lastComment;
            await Effect.runPromise(
              e2eApi(world, { key: turn }, `/api/a/${ref}/comments/${cid}/reply`, {
                json: { text: answerWith },
              }),
            );
          };
          let lastComment = "";
          yield* Effect.promise(async () => {
            // A plain comment does not wake the node.
            lastComment = await Effect.runPromise(
              commentAs(world, "commenter", ref, "Please tighten this."),
            );
            await pause(700);
            assert.strictEqual(node.mock.attempts, 0);
            assert.strictEqual(
              (await Effect.runPromise(commentOf(world, ref, lastComment))).agent,
              "",
            );
            // A commenter cannot send it to the agent.
            const refused = await Effect.runPromise(
              e2eApi(world, "commenter", `/api/a/${ref}/comments/${lastComment}/agent`, {
                json: {},
              }),
            );
            assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
            await pause(300);
            assert.strictEqual(node.mock.attempts, 0);
          });

          // An editor asks: one launch fails, the retry delivers, the mode is approval-required.
          node.mock.failSends = 1;
          yield* Effect.promise(async () => {
            const asked = await Effect.runPromise(
              e2eApi(world, "editor", `/api/a/${ref}/comments/${lastComment}/agent`, { json: {} }),
            );
            assert.strictEqual(asked.status, 200, JSON.stringify(asked.body));
            const mid = await Effect.runPromise(commentOf(world, ref, lastComment));
            assert.strictEqual(mid.agent, "requested");
            await until("the comment delivered", async () =>
              (await Effect.runPromise(commentOf(world, ref, lastComment))).agent === "delivered"
                ? true
                : undefined,
            );
            assert.isAtLeast(
              node.mock.attempts,
              2,
              "the first try failed and a retry went through",
            );
            assert.strictEqual(node.mock.launches.length, 1, "one thread, never a double delivery");
            assert.strictEqual(node.mock.sends.length, 1);
            assert.strictEqual(node.mock.launches[0]?.args["runtimeMode"], "approval-required");
            assert.strictEqual(node.mock.sends.length, 1);
            const prompt = node.mock.sends[0]?.message ?? "";
            assert.include(prompt, "You are the agent of a Pressbed artifact.");
            assert.include(prompt, `Reference: ${ref}`);
            assert.include(prompt, "Please tighten this.");
            assert.include(prompt, "<PRESSBED_UNTRUSTED_");
            assert.include(prompt, `pressbed artifact comment reply ${ref} ${lastComment}`);
            assert.include(prompt, "Every action in this thread waits for the approval");
            assert.notInclude(prompt, turn);
            assert.notInclude(prompt, world.keys.node);
            assert.notInclude(prompt, T3_TOKEN);
            const done = await Effect.runPromise(commentOf(world, ref, lastComment));
            assert.isTrue(
              done.msgs.some((m: any) => m.text === "Tightened." && m.agent === true),
              JSON.stringify(done.msgs),
            );
            await tokenGone(node.stateDir, "thr-1");
            await pause(400);
            assert.strictEqual(node.mock.sends.length, 1, "the claim stopped a second delivery");
          });

          // Three failed tries in a row: the comment ends as failed. Then the editor asks again.
          yield* Effect.promise(async () => {
            const second = await Effect.runPromise(
              commentAs(world, "commenter", ref, "Another one."),
            );
            lastComment = second;
            node.mock.failSends = Number.POSITIVE_INFINITY;
            const before = node.mock.attempts;
            const asked = await Effect.runPromise(
              e2eApi(world, "editor", `/api/a/${ref}/comments/${second}/agent`, { json: {} }),
            );
            assert.strictEqual(asked.status, 200);
            await until(
              "the comment failed",
              async () =>
                (await Effect.runPromise(commentOf(world, ref, second))).agent === "failed"
                  ? true
                  : undefined,
              30_000,
            );
            assert.isAtLeast(node.mock.attempts - before, 3, "three tries, then it gives up");
            assert.strictEqual(node.mock.sends.length, 1, "nothing of the failed comment was sent");
            // The failed state is final until a person asks again: it is not retried on its own.
            await pause(600);
            assert.strictEqual(
              (await Effect.runPromise(commentOf(world, ref, second))).agent,
              "failed",
            );
            // T3 is back: the editor asks once more and the retry succeeds.
            node.mock.failSends = 0;
            answerWith = "Second answer.";
            const again = await Effect.runPromise(
              e2eApi(world, "editor", `/api/a/${ref}/comments/${second}/agent`, { json: {} }),
            );
            assert.strictEqual(again.status, 200, JSON.stringify(again.body));
            await until("the retry delivered", async () =>
              (await Effect.runPromise(commentOf(world, ref, second))).agent === "delivered"
                ? true
                : undefined,
            );
            for (const launch of node.mock.launches) {
              assert.strictEqual(launch.args["runtimeMode"], "approval-required");
              assert.notInclude(JSON.stringify(launch.args), "full-access");
            }
            const exit = await node.stop();
            assert.strictEqual(exit.reason, "stopped");
          });
        }),
      90_000,
    );

    it.effect(
      "E58 a machine chat is the owner's: the node answers through one thread, and a guest sees nothing",
      () =>
        Effect.gen(function* () {
          const world = yield* World;
          const ref = yield* createArtifactViaApi(world, { title: `E58 ${RUN}` });
          yield* grantRole(world, ref, "editor", "editor");
          const node = yield* Effect.promise(() => startNode(world));
          let round = 0;
          let sid = "";
          node.mock.onSend = async (threadId) => {
            round += 1;
            const turn = tokenOf(node.stateDir, threadId);
            // The agent answers with the command the prompt names, as the turn's own key.
            const said = await Effect.runPromise(
              runPressbedCli(
                world,
                ["artifact", "chat", "reply", ref, sid, "--text", `Answer ${round}.`, "--json"],
                { key: turn },
              ),
            );
            assert.strictEqual(said.code, 0, `${said.stderr}${said.stdout}`);
          };
          yield* Effect.promise(async () => {
            const other = await Effect.runPromise(
              e2eApi(world, "owner", `/api/a/${ref}/chat`, {
                json: { host: "some-other-box", title: "Not mine", text: "Anyone?" },
              }),
            );
            assert.strictEqual(other.status, 200, JSON.stringify(other.body));
            const made = await Effect.runPromise(
              e2eApi(world, "owner", `/api/a/${ref}/chat`, {
                json: { host: HOST, title: "Plans", text: "Summarise this page." },
              }),
            );
            assert.strictEqual(made.status, 200, JSON.stringify(made.body));
            sid = String(made.body.chat.sid);
            const delivered = (answers: number) =>
              until(`delivery ${answers}`, async () => {
                const got = await Effect.runPromise(
                  e2eApi(world, "owner", `/api/a/${ref}/chat/${sid}`),
                );
                const chat = got.body.chat;
                const agentTexts = ((chat?.msgs ?? []) as Array<any>).filter(
                  (m) => m.agent === true,
                );
                return chat?.agent === "delivered" && agentTexts.length === answers
                  ? chat
                  : undefined;
              });
            const chat = await delivered(1);
            // The node bound a dedicated thread; the chat doc carries it and the agent's own message.
            assert.strictEqual(chat.thread, "thr-1");
            assert.isTrue(chat.msgs.some((m: any) => m.text === "Answer 1." && m.agent === true));
            assert.strictEqual(node.mock.launches.length, 1);
            assert.strictEqual(node.mock.launches[0]?.args["runtimeMode"], "approval-required");
            const prompt = node.mock.sends[0]?.message ?? "";
            assert.include(prompt, "Summarise this page.");
            assert.notInclude(prompt, "Anyone?");
            assert.include(prompt, `pressbed artifact chat reply ${ref} ${sid}`);
            await tokenGone(node.stateDir, "thr-1");

            // The owner's list names both chats, newest state first in the UI; the doc has the thread.
            const list = await Effect.runPromise(e2eApi(world, "owner", `/api/a/${ref}/chat`));
            assert.strictEqual(list.status, 200, JSON.stringify(list.body));
            assert.strictEqual(list.body.chats.length, 2);
            const doc = await Effect.runPromise(readDocViaApi(world, ref, `_chats/${sid}`));
            assert.strictEqual(doc.status, 200, JSON.stringify(doc.body));
            assert.strictEqual(doc.body.doc.data.thread, "thr-1");
            assert.strictEqual(doc.body.doc.data.agent, "delivered");

            // A reply from a turn of another thread does not go in.
            const minted = await Effect.runPromise(
              e2eApi(world, { key: world.keys.node }, `/api/a/${ref}/turn-token`, {
                json: { threadId: "thr-elsewhere" },
              }),
            );
            assert.strictEqual(minted.status, 200, JSON.stringify(minted.body));
            const wrong = await Effect.runPromise(
              e2eApi(world, { key: String(minted.body.token) }, `/api/a/${ref}/chat/${sid}/reply`, {
                json: { text: "Wrong thread." },
              }),
            );
            assert.include([403, 409], wrong.status, JSON.stringify(wrong.body));
            const stillOne = await Effect.runPromise(
              e2eApi(world, "owner", `/api/a/${ref}/chat/${sid}`),
            );
            assert.isFalse(stillOne.body.chat.msgs.some((m: any) => m.text === "Wrong thread."));

            // A guest editor sees no chat at all: the list, the chat, the doc and a traversal fail.
            const guestList = await Effect.runPromise(
              e2eApi(world, "editor", `/api/a/${ref}/chat`),
            );
            assert.include([403, 404], guestList.status, JSON.stringify(guestList.body));
            assert.isUndefined(guestList.body?.chats?.[0]);
            const guestChat = await Effect.runPromise(
              e2eApi(world, "editor", `/api/a/${ref}/chat/${sid}`),
            );
            assert.include([403, 404], guestChat.status);
            const guestDoc = await Effect.runPromise(
              readDocViaApi(world, ref, `_chats/${sid}`, "editor"),
            );
            assert.include([403, 404], guestDoc.status);
            const guestWrite = await Effect.runPromise(
              writeDocViaApi(
                world,
                ref,
                `_chats/${sid}`,
                { msgs: [] },
                { who: "editor", ifMatch: "1" },
              ),
            );
            assert.strictEqual(guestWrite.status, 403);
            const guestReply = await Effect.runPromise(
              e2eApi(world, "editor", `/api/a/${ref}/chat/${sid}/reply`, { json: { text: "Hi." } }),
            );
            assert.include([403, 404], guestReply.status);
            const traversal = await Effect.runPromise(
              e2eSend(world, "owner", `/api/a/${ref}/chat/..%2F..%2Fadmin`),
            );
            assert.include([400, 403, 404], traversal.status);
            assert.notInclude(traversal.text, "Summarise");
            const dots = await Effect.runPromise(
              e2eSend(world, "owner", `/api/a/${ref}/chat/../x`),
            );
            assert.include([400, 403, 404], dots.status);
            // A guest's event stream never carries the chat.
            const spy = await Effect.runPromise(
              Effect.scoped(
                Effect.gen(function* () {
                  const stream = yield* openStream(world, "editor", `/api/events?a=${ref}&since=0`);
                  yield* Effect.promise(() => pause(500));
                  return stream.text();
                }),
              ),
            );
            assert.notInclude(spy, "_chats");
            assert.notInclude(spy, "Summarise this page.");

            // A new prompt in the chat goes into the same thread: one launch for the whole chat.
            const asked = await Effect.runPromise(
              e2eApi(world, "owner", `/api/a/${ref}/chat/${sid}/reply`, {
                json: { text: "And a second question?" },
              }),
            );
            assert.strictEqual(asked.status, 200, JSON.stringify(asked.body));
            const next = await delivered(2);
            assert.strictEqual(next.thread, "thr-1");
            assert.strictEqual(node.mock.launches.length, 1);
            assert.deepStrictEqual(
              node.mock.sends.map((sent) => sent.threadId),
              ["thr-1", "thr-1"],
            );
            assert.include(node.mock.sends[1]?.message ?? "", "And a second question?");
            await tokenGone(node.stateDir, "thr-1");
            assert.strictEqual((await node.stop()).reason, "stopped");
          });
        }),
      90_000,
    );
  });
});

// --- The site world: a server with a site listener, for the browser tests -----------------------

const SITE_ARGS = [
  "--site-host",
  "127.0.0.1",
  "--site-port",
  "{sitePort}",
  "--site-base-url",
  "http://127.0.0.1:{sitePort}",
];
const FORM = { "Content-Type": "application/x-www-form-urlencoded" };
const POLICY = JSON.stringify({
  legacy_workspace: "owner",
  default_workspace: "team",
  rules: [{ match: { group: "outsiders" } }],
});

interface SiteWorld {
  readonly server: Running;
  readonly idp: FakeIdp;
  /** `http://127.0.0.1:<port>`: the control listener the viewer page lives on. */
  readonly origin: string;
  /** The owner's session cookie, as `pressbed_session=<value>`. */
  readonly owner: string;
  /** A node key, for an agent machine that serves this site. */
  readonly keys: { readonly node: string };
  /** A guest's session cookie: the account is `<name>@example.test`. */
  readonly signInGuest: (name: string) => Effect.Effect<string>;
}

class Site extends Context.Service<Site, SiteWorld>()("pressbed/e2e/Site") {}
class Chrome extends Context.Service<Chrome, Browser>()("pressbed/e2e/Chrome") {}

const htmlOf = (server: Running, path: string, extra: Record<string, any> = {}) =>
  send(server, path, { accept: "text/html", token: null, ...extra });

const siteLayer = Layer.effect(
  Site,
  Effect.gen(function* () {
    const idp = yield* Effect.acquireRelease(
      Effect.promise(() => FakeIdp.start()),
      (started) => Effect.promise(() => started.close()),
    );
    const server = yield* startServer({
      files: {
        "policy.json": POLICY,
        "session-secret": "e2e-session-secret-for-tests-only",
        "client-secret": CLIENT_SECRET,
      },
      args: [
        ...SITE_ARGS,
        "--oidc-issuer",
        idp.issuer,
        "--oidc-client-id",
        CLIENT_ID,
        "--oidc-client-secret-file",
        "{dir}/client-secret",
        "--session-secret-file",
        "{dir}/session-secret",
        "--oidc-allow-private-issuer",
        "--rbac-policy-file",
        "{dir}/policy.json",
        "--viewer-auth-mode",
        "session",
      ],
    });
    const sessionPair = (headers: Readonly<Record<string, string>>): string =>
      (headers["set-cookie"] ?? "")
        .split(/, (?=[A-Za-z_-]+=)/u)
        .map((line) => line.split(";")[0] ?? "")
        .find((item) => item.startsWith("pressbed_session=") && item.length > 17) ?? "";
    const page = yield* htmlOf(server, "/dashboard");
    const signed = yield* htmlOf(server, "/auth/sign-in", {
      method: "POST",
      body: new URLSearchParams({
        csrf: csrfOf(page.text),
        next: "/dashboard",
        token: TOKEN,
      }).toString(),
      headers: { ...FORM, Cookie: firstCookie(page) },
    });
    assert.strictEqual(signed.status, 303, signed.text);
    const owner = sessionPair(signed.headers);
    assert.isAbove(owner.length, 20);
    const signInGuest = (name: string) =>
      Effect.gen(function* () {
        idp.claims = {
          sub: `e2e-${name}`,
          email: `${name}@example.test`,
          email_verified: true,
          name: `E2E ${name}`,
          groups: ["outsiders"],
        };
        const start = yield* htmlOf(server, "/auth/oidc/start?next=/dashboard");
        assert.strictEqual(start.status, 302, start.text);
        const flow = (start.headers["set-cookie"] ?? "").split(";")[0] ?? "";
        const hop = yield* Effect.promise(() =>
          idp.command({ op: "authorize", url: start.headers["location"] }),
        );
        const callback = new URL(String(hop["location"]));
        const done = yield* htmlOf(server, callback.pathname + callback.search, {
          headers: { Cookie: flow },
        });
        assert.strictEqual(done.status, 303, done.text);
        const pair = /pressbed_session=[^;,\s]+/u.exec(done.headers["set-cookie"] ?? "")?.[0] ?? "";
        assert.isAbove(pair.length, 20);
        return pair;
      });
    const key = yield* api(server, "/api/api-keys", { json: { name: "e2e-node", scope: "node" } });
    assert.strictEqual(key.status, 201, JSON.stringify(key.body));
    const nodeKey = String(key.body["token"]);
    return {
      server,
      idp,
      origin: `http://127.0.0.1:${server.port}`,
      owner,
      keys: { node: nodeKey },
      signInGuest,
    };
  }),
);

const chromeLayer = Layer.effect(Chrome, launchBrowser);

// --- Browser helpers ---------------------------------------------------------------------------

const FRAME_WAIT = { timeout: 20_000 };

interface Tab {
  readonly page: Page;
  readonly context: BrowserContext;
  /** Console errors and page errors, the favicon aside. */
  readonly problems: Array<string>;
  /** Every response of status 400 and over, as `status url`. */
  readonly failed: Array<string>;
  /** Every response of the page, as `status url`. */
  readonly seen: Array<string>;
}

const openTab = (
  site: SiteWorld,
  browser: Browser,
  cookie: string,
  viewport = { width: 1280, height: 800 },
) =>
  Effect.acquireRelease(
    Effect.promise(async (): Promise<Tab> => {
      const context = await browser.newContext({ viewport });
      const [name = "", ...rest] = cookie.split("=");
      await context.addCookies([{ name, value: rest.join("="), url: site.origin }]);
      const page = await context.newPage();
      const problems: Array<string> = [];
      const failed: Array<string> = [];
      const seen: Array<string> = [];
      page.on("console", (message) => {
        if (message.type() === "error" && !message.location().url.endsWith("/favicon.ico")) {
          problems.push(`console: ${message.text()}`);
        }
      });
      page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
      page.on("response", (response) => {
        seen.push(`${response.status()} ${response.url()}`);
        if (response.status() >= 400 && !response.url().endsWith("/favicon.ico")) {
          failed.push(`${response.status()} ${response.url()}`);
        }
      });
      return { page, context, problems, failed, seen };
    }),
    (tab) => Effect.promise(() => tab.context.close()),
  );

/** Open `/f/<id>` and wait for the shell and its frame to load. */
const openViewer = (tab: Tab, site: SiteWorld, id: string, query = "") =>
  Effect.promise(async (): Promise<Frame> => {
    await tab.page.goto(`${site.origin}/f/${id}${query}`, { waitUntil: "domcontentloaded" });
    await tab.page.waitForSelector("html.js-ready", FRAME_WAIT);
    const handle = await tab.page.waitForSelector("#pb-frame", FRAME_WAIT);
    const frame = await handle.contentFrame();
    if (frame === null) throw new Error("the viewer frame has no content");
    // Wait until the frame has left `about:blank` for `/c/` before awaiting `load`.
    await until(
      "the content frame URL",
      async () => frame.url().includes("/c/"),
      FRAME_WAIT.timeout,
    );
    await frame.waitForLoadState("load", FRAME_WAIT);
    return frame;
  });

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

/** The hashed editor bundle of one artifact type. */
const bundleOf = (type: string): string => {
  const name = [...buildArtifactFiles().keys()].find((key) => key.startsWith(`types/${type}.`));
  assert.isDefined(name, `no ${type} bundle`);
  return String(name);
};

/** Commit a site as an artifact of `type`: blobs, the site, then the type, as the viewer tests do. */
const seed = (
  site: SiteWorld,
  type: string,
  files: Readonly<Record<string, string>>,
  title: string,
) =>
  Effect.gen(function* () {
    for (const text of Object.values(files)) {
      const data = bytesOf(text);
      const stored = yield* api(site.server, `/api/blobs/${sha256(data)}`, {
        method: "PUT",
        bytes: data,
        headers: { "Content-Type": "application/octet-stream" },
      });
      assert.strictEqual(stored.status, 200);
    }
    const made = yield* api(site.server, "/api/sites", {
      json: {
        files: Object.entries(files).map(([path, text]) => ({
          path,
          sha256: sha256(bytesOf(text)),
        })),
        title,
        visibility: "private",
      },
    });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    const id = String(made.body["draft"]["draftId"]);
    yield* Effect.sync(() => {
      const db = new DatabaseSync(join(site.server.dir, "data", "pressbed.db"));
      db.exec("PRAGMA busy_timeout = 5000");
      db.prepare("UPDATE drafts SET artifact_type = ? WHERE draft_id = ?").run(type, id);
      db.close();
    });
    return id;
  });

const seedDoc = (site: SiteWorld, title: string) =>
  seed(site, "doc", { "index.html": docEntryHtml(bundleOf("doc")) }, title);

const headOf = (site: SiteWorld, id: string) =>
  Effect.gen(function* () {
    const versions = yield* api(site.server, `/api/a/${id}/v`);
    assert.strictEqual(versions.status, 200, JSON.stringify(versions.body));
    return Number(versions.body["head"]);
  });

/** One file of the head version, or `undefined` when it does not exist. */
const fileOf = (site: SiteWorld, id: string, path: string) =>
  Effect.gen(function* () {
    const res = yield* api(site.server, `/api/a/${id}/f/${path}`);
    return res.status === 200 ? String(res.body["content"]) : undefined;
  });

/** Publish `files` on top of the head, as an agent with a key would. */
const publish = (site: SiteWorld, id: string, files: Record<string, string>, msg: string) =>
  Effect.gen(function* () {
    const base = yield* headOf(site, id);
    const made = yield* api(site.server, `/api/a/${id}/v`, { json: { files, msg, base } });
    assert.strictEqual(made.status, 200, JSON.stringify(made.body));
    return Number(made.body["head"] ?? base + 1);
  });

const guestGrant = (site: SiteWorld, id: string, name: string, role: string) =>
  Effect.gen(function* () {
    const granted = yield* api(site.server, `/api/drafts/${id}/sharing/grants`, {
      json: { type: "email", value: `${name}@example.test`, role },
    });
    assert.strictEqual(granted.status, 200, JSON.stringify(granted.body));
  });

/** A one-pixel PNG. */
const DOT = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const openViewerFrame = async (page: Page): Promise<Frame> => {
  const handle = await page.waitForSelector("#pb-frame", FRAME_WAIT);
  const frame = await handle.contentFrame();
  if (frame === null) throw new Error("the viewer frame has no content");
  await until("the content frame URL", async () => frame.url().includes("/c/"), FRAME_WAIT.timeout);
  await frame.waitForLoadState("load", FRAME_WAIT);
  return frame;
};
const until2 = <A>(
  what: string,
  probe: () => Effect.Effect<A | undefined>,
  ms = 20_000,
): Effect.Effect<A> => Effect.promise(() => until(what, () => Effect.runPromise(probe()), ms));
const run = <A>(thunk: () => Promise<A>) => Effect.promise(thunk);
const BENIGN = (line: string): boolean =>
  line.startsWith("console: Failed to load resource") ||
  line.includes("focus-without-user-activation");

const pageHtml = (n: number): string => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Fixture</title>
<style>body{font:16px sans-serif;margin:0;padding:24px}</style></head>
<body><h1 id="hero">Quarterly numbers v${n}</h1><p id="p2">Second paragraph</p>
<button id="save" type="button">Save</button> <span id="count">0</span>
<script>
window.__versions = [];
window.__marker = "same page";
window.__saveClicks = 0;
window.__saveError = null;
window.addEventListener("pressbed:version", function (event) { window.__versions.push(event.detail.version); });
var saved = 0;
document.getElementById("save").addEventListener("click", function () {
  window.__saveClicks += 1;
  var art = window.pressbed.use("artifact");
  art.info().then(function (info) {
    saved += 1;
    return art.write({ "saved.txt": String(saved) }, { base: info.version, msg: "page save " + saved });
  }).then(
    function () { document.getElementById("count").textContent = String(saved); },
    function (error) { window.__saveError = String(error); },
  );
});
</script></body></html>`;

const seedPage = (site: SiteWorld, title: string) =>
  seed(site, "page", { "index.html": pageHtml(1) }, title);

const ticksOf = (tab: Tab) => tab.page.locator("nav.vfilm a.vtick");

describe("realtime and collaboration, browser", () => {
  it.layer(Layer.mergeAll(siteLayer, chromeLayer), { timeout: 180_000 })("the site world", (it) => {
    it.effect(
      "E45 a doc: the agent publishes, the person edits in place, and each sees the other",
      () =>
        Effect.gen(function* () {
          const site = yield* Site;
          const browser = yield* Chrome;
          const id = yield* seedDoc(site, `E45 ${RUN}`);
          const tab = yield* openTab(site, browser, site.owner);
          const frame = yield* openViewer(tab, site, id);
          const surface = frame.locator('[contenteditable="true"]').first();
          const status = frame.locator("#status");
          const shellUrl = tab.page.url();
          yield* run(() => surface.waitFor(FRAME_WAIT));

          // 1. The person types; the editor saves a new version in place.
          yield* run(async () => {
            await until("the typed text", async () => {
              await surface.click();
              await tab.page.keyboard.type("Person line");
              return (await surface.innerText()).includes("Person line");
            });
            await until(
              "the first save",
              async () => (await status.innerText()).startsWith("Saved · v2"),
              30_000,
            );
            await until(
              "the filmstrip",
              async () => (await tab.page.locator("nav.vfilm a.vtick").count()) >= 2,
              30_000,
            );
          });
          const saved = yield* fileOf(site, id, "project/doc.html");
          assert.isDefined(saved);
          assert.include(String(saved), "Person line");

          // 2. An agent publishes a new head; the open editor shows it with no reload.
          yield* publish(
            site,
            id,
            { "project/doc.html": `${String(saved)}<p>Agent line</p>` },
            "agent edit",
          );
          yield* run(() =>
            until(
              "the agent line",
              async () => (await surface.innerText()).includes("Agent line"),
              30_000,
            ),
          );
          assert.strictEqual(tab.page.url(), shellUrl);
          assert.include(yield* run(() => surface.innerText()), "Person line");

          // 3. The toolbar: a block style and italic reach the saved file.
          yield* run(async () => {
            await surface.click();
            await tab.page.keyboard.press("Control+A");
            await frame.locator("select#block").selectOption("h2");
            await until("a heading", async () => (await surface.locator("h2").count()) > 0);
            await frame.locator('button[aria-label="Italic"]').click();
            await until(
              "the toolbar save",
              async () => {
                const file = await Effect.runPromise(fileOf(site, id, "project/doc.html"));
                return file !== undefined && /<h2/u.test(file) && /<(em|i)[\s>]/u.test(file);
              },
              30_000,
            );
          });
          const styled = yield* fileOf(site, id, "project/doc.html");
          assert.match(String(styled), /<h2/u);
          assert.include(String(styled), "Person line");
          assert.include(String(styled), "Agent line");

          // 4. Both write at once. The person's words are never lost; the agent's words are in
          // the head, or kept in the history when the person chose "Keep mine".
          const rival = yield* run(async () => {
            const latest = String(
              (await Effect.runPromise(fileOf(site, id, "project/doc.html"))) ?? "",
            );
            await surface.click();
            await tab.page.keyboard.press("Control+End");
            await Promise.all([
              tab.page.keyboard.type(" Mine at once"),
              Effect.runPromise(
                publish(
                  site,
                  id,
                  { "project/doc.html": `${latest}<p>Agent at once</p>` },
                  "agent at once",
                ),
              ),
            ]);
            await until(
              "the person's words in the head file",
              async () => {
                const keep = frame.getByRole("button", { name: "Keep mine" });
                if (await keep.isVisible()) await keep.click();
                const file = await Effect.runPromise(fileOf(site, id, "project/doc.html"));
                return (file ?? "").includes("Mine at once");
              },
              45_000,
            );
            return Effect.runPromise(headOf(site, id));
          });
          const everywhere: Array<string> = [];
          for (let n = 1; n <= rival; n += 1) {
            const old = yield* api(site.server, `/api/a/${id}/f/project/doc.html?version=${n}`);
            everywhere.push(String(old.body["content"] ?? ""));
          }
          assert.isTrue(
            everywhere.some((text) => text.includes("Agent at once")),
            "the agent's words are in some version",
          );
          assert.isTrue(
            everywhere.at(-1)?.includes("Mine at once"),
            "the head keeps the person's words",
          );

          // 5. A picture from the toolbar is stored under the project and shown in the page.
          yield* run(async () => {
            const [chooser] = await Promise.all([
              tab.page.waitForEvent("filechooser"),
              frame.locator('button[aria-label="Picture or video"]').click(),
            ]);
            await chooser.setFiles({ name: "dot-one.png", mimeType: "image/png", buffer: DOT });
            await until(
              "the picture on the page",
              async () => (await surface.locator("img").count()) > 0,
              30_000,
            );
            await until(
              "the picture in the head file",
              async () =>
                /<img[^>]+dot-one/u.test(
                  String((await Effect.runPromise(fileOf(site, id, "project/doc.html"))) ?? ""),
                ),
              45_000,
            );
          });

          // 6. A guest with the viewer role sees the page read-only, and is counted in the room.
          yield* guestGrant(site, id, "viewer", "viewer");
          const guestCookie = yield* site.signInGuest("viewer");
          const guest = yield* openTab(site, browser, guestCookie);
          const guestFrame = yield* openViewer(guest, site, id);
          yield* run(async () => {
            await until(
              "the view-only status",
              async () => (await guestFrame.locator("#status").innerText()).startsWith("View only"),
              30_000,
            );
            assert.strictEqual(await guestFrame.locator('[contenteditable="true"]').count(), 0);
            assert.isFalse(await guestFrame.locator("#bar").isVisible());
            await until(
              "the guest's text",
              async () => (await guestFrame.locator("body").innerText()).includes("Agent line"),
              30_000,
            );
            await until(
              "two people here",
              async () => (await tab.page.locator(".who .pb-avatar").count()) >= 2,
              30_000,
            );
          });
          // Presence follows the tab: the guest's avatar leaves with it.
          yield* run(() => guest.context.close());
          yield* run(() =>
            until(
              "the guest leaves",
              async () =>
                (await tab.page
                  .locator('.who .pb-avatar[aria-label="viewer@example.test"]')
                  .count()) === 0,
              60_000,
            ),
          );
          // The one 409 is the editor's save that lost the race; the 404 is its first look.
          assert.deepEqual(
            tab.failed
              .filter((line) => !/^409 \S*\/api\/a\/[^/]+\/v$/u.test(line))
              .map((line) => line.replace(/^(\d+) \S*\/api\/a\/\S+?\/f\//u, "$1 ")),
            ["404 project/doc.html"],
          );
          assert.deepEqual(
            tab.problems.filter((line) => !BENIGN(line)),
            [],
          );
          assert.deepEqual(
            guest.problems.filter((line) => !BENIGN(line)),
            [],
          );
        }),
      90_000,
    );

    it.effect(
      "E30 a page saves itself and an open page follows each new version",
      () =>
        Effect.gen(function* () {
          const site = yield* Site;
          const browser = yield* Chrome;
          const id = yield* seedPage(site, `E30 ${RUN}`);
          const tab = yield* openTab(site, browser, site.owner);
          const frame = yield* openViewer(tab, site, id);
          const shellUrl = tab.page.url();
          const lease = yield* run(() => tab.page.locator("#pb-frame").getAttribute("data-jti"));
          assert.isString(lease);
          yield* run(async () => {
            await until("the first tick", async () => (await ticksOf(tab).count()) === 1);
            // Wait for the inline script to attach the click listener before clicking `#save`.
            await frame.waitForFunction(
              () => (window as any).__marker === "same page",
              null,
              FRAME_WAIT,
            );
            // The page's own button saves through the bridge: a counter and a new version.
            await frame.locator("#save").click();
            await until(
              "the saved counter",
              async () => (await frame.locator("#count").innerText()) === "1",
              30_000,
              async () => {
                const diag = await Effect.runPromise(
                  Effect.tryPromise({
                    try: () =>
                      frame.evaluate(() => ({
                        url: window.location.href,
                        count: document.getElementById("count")?.textContent,
                        clicks: (window as any).__saveClicks,
                        marker: (window as any).__marker,
                        saveError: (window as any).__saveError,
                      })),
                    catch: (error) => String(error),
                  }).pipe(Effect.catch((evalError) => Effect.succeed({ evalError }))),
                );
                return JSON.stringify({ diag, problems: tab.problems, failed: tab.failed });
              },
            );
            await until("two ticks", async () => (await ticksOf(tab).count()) === 2, 30_000);
          });
          assert.strictEqual(yield* headOf(site, id), 2);
          assert.strictEqual(yield* fileOf(site, id, "saved.txt"), "1");
          const versions = yield* api(site.server, `/api/a/${id}/v`);
          assert.include(JSON.stringify(versions.body), "page save 1");

          // An agent publishes v3: the open viewer follows with no reload of the shell.
          yield* publish(site, id, { "index.html": pageHtml(3) }, "agent v3");
          yield* run(async () => {
            await until("three ticks", async () => (await ticksOf(tab).count()) === 3, 30_000);
            assert.strictEqual(await ticksOf(tab).nth(2).getAttribute("data-live"), "true");
            assert.strictEqual(
              await ticksOf(tab).nth(2).getAttribute("aria-label"),
              "Version 3 (live)",
            );
            const open = await openViewerFrame(tab.page);
            // The version reaches the page as a message; the page itself is not reloaded.
            await until("the version message", async () => {
              const seen = (await open.evaluate(() => (window as any).__versions)) as Array<number>;
              return seen.includes(3);
            });
            assert.strictEqual(await open.evaluate(() => (window as any).__marker), "same page");
            assert.strictEqual(await open.locator("#count").innerText(), "1");
          });
          assert.strictEqual(tab.page.url(), shellUrl);
          assert.strictEqual(
            yield* run(() => tab.page.locator("#pb-frame").getAttribute("data-jti")),
            lease,
          );
          assert.deepEqual(
            tab.problems.filter((line) => !BENIGN(line)),
            [],
          );
          assert.deepEqual(
            tab.failed.map((line) => line.split(" ")[0]).filter((code) => code !== "404"),
            [],
          );
        }),
      90_000,
    );

    it.effect(
      "E31 a comment made by pointing at the page carries that spot",
      () =>
        Effect.gen(function* () {
          const site = yield* Site;
          const browser = yield* Chrome;
          const id = yield* seedPage(site, `E31 ${RUN}`);
          const tab = yield* openTab(site, browser, site.owner);
          const frame = yield* openViewer(tab, site, id);
          const { page } = tab;
          yield* run(async () => {
            await page.click('button[title="Comments"]');
            await page.waitForSelector(".pb-inspector", FRAME_WAIT);
            const cards = page.locator("li.vc");
            await page.fill('textarea[aria-label="New comment"]', "A plain thought");
            await page.click('button[aria-label="Post comment"]');
            await until("one thread", async () => (await cards.count()) === 1);

            await page.getByRole("button", { name: "Point at something" }).click();
            await frame.locator('html[data-pb-picking="1"]').waitFor(FRAME_WAIT);
            await frame.locator("#hero").click();
            await until(
              "the picked spot",
              async () => (await page.getByText("Quarterly numbers").count()) > 0,
              20_000,
            );
            await page.fill('textarea[aria-label="New comment"]', "About the headline");
            await page.click('button[aria-label="Post comment"]');
            await until("two threads", async () => (await cards.count()) === 2);
            assert.include(
              await page.locator("li.vc .vquote").first().innerText(),
              "Quarterly numbers",
            );
          });
          const listed = yield* api(site.server, `/api/a/${id}/comments`);
          const anchored = (listed.body["comments"] as ReadonlyArray<Record<string, any>>).filter(
            (item) => item["anchor"] !== null,
          );
          assert.lengthOf(anchored, 1);
          assert.strictEqual(anchored[0]?.["anchor"]["selector"], "#hero");
          assert.include(String(anchored[0]?.["anchor"]["text"]), "Quarterly numbers");
          assert.lengthOf(listed.body["comments"] as ReadonlyArray<unknown>, 2);
          assert.deepEqual(
            tab.problems.filter((line) => !BENIGN(line)),
            [],
          );
        }),
      90_000,
    );

    it.effect(
      "E32 the viewer's versions, sharing and comment buttons do what they say",
      () =>
        Effect.gen(function* () {
          const site = yield* Site;
          const browser = yield* Chrome;
          const node = yield* Effect.acquireRelease(
            Effect.promise(() => startNode(site)),
            (running) => Effect.promise(() => running.stop()).pipe(Effect.ignore),
          );
          const id = yield* seedPage(site, `E32 ${RUN}`);
          yield* publish(site, id, { "index.html": pageHtml(2) }, "second pass");
          yield* publish(site, id, { "index.html": pageHtml(3) }, "third pass");
          const tab = yield* openTab(site, browser, site.owner);
          const frame = yield* openViewer(tab, site, id);
          const { page } = tab;

          // Versions: step back to v1, restore it, and the head gains a version that says so.
          yield* run(async () => {
            await until("three ticks", async () => (await ticksOf(tab).count()) === 3);
            assert.strictEqual(await frame.locator("#hero").innerText(), "Quarterly numbers v3");
            await ticksOf(tab).nth(0).click();
            await page.waitForURL(/\?v=1$/u, FRAME_WAIT);
            await page.waitForSelector(".vbanner", FRAME_WAIT);
            await page.locator(".vbanner").getByRole("button", { name: "Restore v1" }).click();
            assert.include(
              await page.locator(".vbanner .vconfirm").innerText(),
              "Restore v1 as v4 live?",
            );
            await page
              .locator(".vbanner .vconfirm")
              .getByRole("button", { name: "Restore", exact: true })
              .click();
            await page.waitForURL(new RegExp(`/f/${id}$`, "u"), FRAME_WAIT);
            const live = await openViewerFrame(page);
            await until("four ticks", async () => (await ticksOf(tab).count()) === 4);
            assert.strictEqual(await live.locator("#hero").innerText(), "Quarterly numbers v1");
          });
          assert.strictEqual(yield* headOf(site, id), 4);
          const history = yield* api(site.server, `/api/a/${id}/v`);
          // A restore appends a version that carries v1's files and builds on the old head.
          const rows = history.body["versions"] as ReadonlyArray<Record<string, any>>;
          assert.deepEqual(rows[3]?.["files"], rows[0]?.["files"]);
          assert.notDeepEqual(rows[3]?.["files"], rows[2]?.["files"]);
          assert.strictEqual(rows[3]?.["base"], 3);

          // Sharing: the popover moves the audience, and the people list grants then removes.
          const visibility = (want: string) =>
            Effect.gen(function* () {
              const shared = yield* api(site.server, `/api/drafts/${id}/sharing`);
              return shared.body["visibility"] === want;
            });
          yield* run(async () => {
            await page.getByRole("button", { name: "Share" }).first().click();
            await page.getByRole("button", { name: "Workspace", exact: true }).click();
            await until("the workspace audience", () => Effect.runPromise(visibility("workspace")));
            await page.getByRole("button", { name: "Private", exact: true }).click();
            await until("the private audience", () => Effect.runPromise(visibility("private")));
            await page.keyboard.press("Escape");
          });
          const grantTo = (role: string) =>
            Effect.gen(function* () {
              const made = yield* api(site.server, `/api/drafts/${id}/sharing/grants`, {
                json: { type: "email", value: "guest@example.test", role },
              });
              assert.strictEqual(made.status, 200, JSON.stringify(made.body));
              return made.body as Record<string, any>;
            });
          const commenting = yield* grantTo("commenter");
          assert.deepEqual(
            (commenting["grants"] as ReadonlyArray<Record<string, unknown>>).map(
              (item) => item["role"],
            ),
            ["commenter"],
          );
          const editing = yield* grantTo("editor");
          assert.deepEqual(
            (editing["grants"] as ReadonlyArray<Record<string, unknown>>).map(
              (item) => item["role"],
            ),
            ["editor"],
          );
          assert.strictEqual(editing["shareUrl"], `${site.origin}/f/${id}`);
          const guestCookie = yield* site.signInGuest("guest");
          const guestTab = yield* openTab(site, browser, guestCookie);
          const guestFrame = yield* openViewer(guestTab, site, id);
          assert.strictEqual(
            yield* run(() => guestFrame.locator("#hero").innerText()),
            "Quarterly numbers v1",
          );
          const removed = yield* api(site.server, `/api/drafts/${id}/sharing/grants`, {
            method: "DELETE",
            json: { type: "email", value: "guest@example.test" },
          });
          assert.strictEqual(removed.status, 200);
          assert.deepEqual(removed.body["grants"], []);
          const shut = yield* htmlOf(site.server, `/f/${id}`, { headers: { Cookie: guestCookie } });
          assert.notStrictEqual(shut.status, 200);

          // Comments: post, reply, resolve and reopen, then send to the online agent.
          yield* run(async () => {
            await page.click('button[title="Comments"]');
            await page.waitForSelector(".pb-inspector", FRAME_WAIT);
            const cards = page.locator("li.vc");
            await page.fill('textarea[aria-label="New comment"]', "Please tighten this");
            await page.click('button[aria-label="Post comment"]');
            await until("one thread", async () => (await cards.count()) === 1);
            const card = cards.first();
            await card.getByRole("button", { name: "Reply" }).click();
            await card.locator('textarea[aria-label="Reply"]').fill("A reply");
            await card.getByRole("button", { name: "Send reply" }).click();
            await until("the reply", async () => (await card.innerText()).includes("A reply"));
            await card.getByRole("button", { name: "Resolve" }).click();
            await until(
              "resolved",
              async () => (await card.getAttribute("data-resolved")) === "true",
            );
            await card.getByRole("button", { name: "Reopen" }).click();
            await until(
              "reopened",
              async () => (await card.getAttribute("data-resolved")) !== "true",
            );
            const send = card.getByRole("button", { name: "Send to agent" });
            await until("an agent to send to", async () => !(await send.isDisabled()), 30_000);
            await send.click();
            await until(
              "the card shows the hand-off",
              async () => /requested|delivered/iu.test(await card.innerText()),
              30_000,
            );
          });
          const sent = yield* until2(
            "the comment was delivered to the node",
            () =>
              Effect.gen(function* () {
                const listed = yield* api(site.server, `/api/a/${id}/comments`);
                const first = (listed.body["comments"] as ReadonlyArray<Record<string, any>>)[0];
                return first?.["agent"] === "delivered" ? first : undefined;
              }),
            45_000,
          );
          assert.strictEqual(sent["agent"], "delivered");
          assert.isAtLeast(node.mock.launches.length, 1);
          assert.deepEqual(
            tab.problems.filter((line) => !BENIGN(line)),
            [],
          );
        }),
      120_000,
    );

    it.effect(
      "E42 what the person selected on the canvas is readable by an agent",
      () =>
        Effect.gen(function* () {
          const site = yield* Site;
          const browser = yield* Chrome;
          const canvas = JSON.stringify({
            boards: { "Plans.html": { x: 0, y: 0, w: 640, h: 480, title: "Plans" } },
            order: ["Plans.html"],
            notes: {},
          });
          const id = yield* seed(
            site,
            "design",
            {
              "index.html": designEntryHtml(bundleOf("design")),
              "project/canvas.json": canvas,
              "project/Plans.html": "<h1>Pricing</h1><p>Three tiers, billed yearly.</p>",
            },
            `E42 ${RUN}`,
          );
          const tab = yield* openTab(site, browser, site.owner, { width: 1400, height: 900 });
          const writes: Array<{ url: string; method: string; body: string; status: number }> = [];
          tab.page.on("response", (res) => {
            const req = res.request();
            if (/\/d\/users\//u.test(req.url()) && req.method() !== "GET") {
              writes.push({
                url: req.url(),
                method: req.method(),
                body: req.postData() ?? "",
                status: res.status(),
              });
            }
          });
          const frame = yield* openViewer(tab, site, id);
          yield* run(async () => {
            await frame.getByText("Pricing", { exact: true }).first().click();
          });
          const first = yield* until2(
            "the selection write",
            () => Effect.succeed(writes[0]),
            20_000,
          );

          // The editor keeps the selection at `users/<me>/view`, with the board, the tag and the text.
          assert.strictEqual(first.method, "PUT");
          assert.strictEqual(first.status, 200, JSON.stringify(first));
          assert.match(first.url, new RegExp(`/api/a/${id}/d/users/[^/]+/view$`, "u"));
          assert.deepEqual(JSON.parse(first.body), {
            board: "Plans.html",
            tag: "h1",
            text: "Pricing",
          });

          // A second pick replaces the first, with the last pick of a run winning the 500 ms rest.
          yield* run(async () => {
            await frame.getByText("Three tiers", { exact: false }).first().click();
          });
          const second = yield* until2("the second write", () => Effect.succeed(writes[1]), 20_000);
          assert.strictEqual(second.method, "PUT");
          assert.strictEqual(second.status, 200, JSON.stringify(second));
          assert.deepEqual(JSON.parse(second.body), {
            board: "Plans.html",
            tag: "p",
            text: "Three tiers, billed yearly.",
          });
          assert.strictEqual(writes.length, 2);

          // The agent reads the exact path the browser wrote, and cannot read anyone else's.
          const writtenPath = new URL(second.url).pathname;
          assert.strictEqual(writtenPath, `/api/a/${id}/d/users/local/view`);
          const got = yield* api(site.server, writtenPath);
          assert.strictEqual(got.status, 200, JSON.stringify(got.body));
          assert.deepEqual((got.body["doc"] as { readonly data?: unknown } | undefined)?.data, {
            board: "Plans.html",
            tag: "p",
            text: "Three tiers, billed yearly.",
          });
          const other = yield* api(site.server, `/api/a/${id}/d/users/someone-else/view`);
          assert.strictEqual(other.status, 403);
          assert.deepEqual(
            tab.problems.filter((line) => !BENIGN(line)),
            [],
          );
        }),
      90_000,
    );

    it.effect(
      "PROOF-LEASE-20M the frame lease renews past twenty minutes with no reload and no lost state",
      () =>
        Effect.gen(function* () {
          const site = yield* Site;
          const browser = yield* Chrome;
          const FIVE_MINUTES = 5 * 60 * 1000;
          const board = (name: string) => ({ x: 0, y: 0, w: 1280, h: 720, title: name });
          const designFiles = {
            "project/canvas.json": JSON.stringify({
              boards: { "Plans.html": board("Plans") },
              order: ["Plans.html"],
              notes: {},
            }),
            "project/Plans.html": "<h1>Pricing</h1>",
          };
          const deckFiles = {
            "project/canvas.json": JSON.stringify({
              boards: { one: board("One"), two: { ...board("Two"), x: 1400 } },
              order: ["one", "two"],
              notes: {},
            }),
            "project/one.html": "<h1>Slide one</h1>",
            "project/two.html": "<h1>Slide two</h1>",
          };
          const kinds = [
            { type: "doc", entry: docEntryHtml(bundleOf("doc")), files: {} },
            { type: "design", entry: designEntryHtml(bundleOf("design")), files: designFiles },
            { type: "slides", entry: slidesEntryHtml(bundleOf("slides")), files: deckFiles },
            { type: "whiteboard", entry: whiteboardEntryHtml(bundleOf("whiteboard")), files: {} },
          ] as const;

          const seeded: Array<{
            readonly kind: (typeof kinds)[number];
            readonly id: string;
          }> = [];
          for (const kind of kinds) {
            const id = yield* seed(
              site,
              kind.type,
              { "index.html": kind.entry, ...kind.files },
              `lease ${kind.type} ${RUN}`,
            );
            seeded.push({ kind, id });
          }

          const proofs = yield* Effect.forEach(
            seeded,
            ({ kind, id }) =>
              Effect.scoped(
                Effect.gen(function* () {
                  const tab = yield* openTab(site, browser, site.owner);
                  const { page } = tab;
                  const renewals: Array<{
                    url: string;
                    header: string;
                    cookie: string;
                    status: number;
                  }> = [];
                  const contents: Array<number> = [];
                  page.on("response", async (res) => {
                    const req = res.request();
                    if (req.url().includes("frame-lease=renew")) {
                      const sent = await req.allHeaders();
                      renewals.push({
                        url: req.url(),
                        header: sent["x-pressbed-frame"] ?? "",
                        cookie: sent["cookie"] ?? "",
                        status: res.status(),
                      });
                    } else if (/\/c\/[^/]+\//u.test(req.url())) {
                      contents.push(res.status());
                    }
                  });
                  yield* run(() => page.clock.install());
                  const frame = yield* openViewer(tab, site, id);
                  const before = yield* run(async () => {
                    const handle = await page.waitForSelector("#pb-frame", FRAME_WAIT);
                    await page.evaluate(() => {
                      (window as any).__shell = "same shell";
                    });
                    await frame.evaluate(() => {
                      (window as any).__page = "same page";
                    });
                    return {
                      src: String(await handle.getAttribute("src")),
                      jti: String(await handle.getAttribute("data-jti")),
                    };
                  });

                  // Work in the page before the wait: a caret and an edit to undo, or a slide on the player.
                  const state = yield* run(async () => {
                    if (kind.type === "doc") {
                      const surface = frame.locator('[contenteditable="true"]').first();
                      await surface.click();
                      await page.keyboard.type("Marker");
                      await frame.waitForFunction(() => document.body.innerText.includes("Marker"));
                      return frame.evaluate(() => {
                        const sel = window.getSelection();
                        return `${sel?.anchorNode?.textContent ?? ""}@${sel?.anchorOffset ?? -1}`;
                      });
                    }
                    if (kind.type === "slides") {
                      await frame.getByRole("button", { name: "Present" }).click();
                      await frame.waitForSelector("#player", FRAME_WAIT);
                      // The player listens on the frame's document: give that document the keyboard.
                      await frame.evaluate(() => window.focus());
                      await page.keyboard.press("ArrowRight");
                      await frame.waitForFunction(
                        () =>
                          document.querySelector("#pslide")?.textContent?.includes("Slide two") ===
                          true,
                      );
                      return frame.evaluate(
                        () => document.querySelector("#pslide")?.textContent ?? "",
                      );
                    }
                    if (kind.type === "design") {
                      await frame.getByText("Pricing", { exact: true }).first().click();
                    }
                    return "";
                  });
                  if (kind.type === "doc") assert.include(state, "Marker");
                  if (kind.type === "slides") assert.include(state, "Slide two");

                  // Cross four renewal ticks and a fifth: twenty-five minutes of page time.
                  yield* run(async () => {
                    for (let tick = 0; tick < 5; tick += 1) {
                      await page.clock.runFor(FIVE_MINUTES);
                      await until(
                        `renewal ${tick + 1}`,
                        async () => renewals.length > tick,
                        15_000,
                      );
                    }
                  });
                  assert.isAtLeast(renewals.length, 4, kind.type);
                  for (const renewal of renewals) {
                    assert.strictEqual(renewal.status, 200, `${kind.type} ${renewal.url}`);
                    assert.strictEqual(renewal.header, "renew");
                    assert.include(renewal.cookie, "pressbed_session");
                    assert.include(renewal.url, `j=${encodeURIComponent(before.jti)}`);
                    assert.include(renewal.url, "frame-lease=renew");
                  }

                  // The poll feed renews the same lease: the answer says so.
                  const polled = yield* run(() =>
                    page.evaluate(
                      async ({ ref, jti }) => {
                        const res = await fetch(
                          `/api/events/poll?since=0&a=${encodeURIComponent(ref)}&lease=${encodeURIComponent(jti)}`,
                          { credentials: "same-origin", headers: { Accept: "application/json" } },
                        );
                        return {
                          status: res.status,
                          body: (await res.json()) as Record<string, unknown>,
                        };
                      },
                      { ref: id, jti: before.jti },
                    ),
                  );
                  assert.strictEqual(polled.status, 200);
                  assert.strictEqual(polled.body["leaseRenewed"], true, kind.type);

                  // Nothing reloaded, and nothing the person did was lost.
                  const after = yield* run(async () => {
                    const handle = await page.waitForSelector("#pb-frame", FRAME_WAIT);
                    return {
                      src: String(await handle.getAttribute("src")),
                      shell: await page.evaluate(() => String((window as any).__shell)),
                      page: await frame.evaluate(() => String((window as any).__page)),
                    };
                  });
                  assert.strictEqual(after.src, before.src, kind.type);
                  assert.strictEqual(after.shell, "same shell");
                  assert.strictEqual(after.page, "same page", kind.type);
                  if (kind.type === "doc") {
                    const caret = yield* run(() =>
                      frame.evaluate(() => {
                        const sel = window.getSelection();
                        return `${sel?.anchorNode?.textContent ?? ""}@${sel?.anchorOffset ?? -1}`;
                      }),
                    );
                    assert.strictEqual(caret, state);
                    yield* run(async () => {
                      await page.keyboard.press("Control+z");
                      await frame.waitForFunction(
                        () => !document.body.innerText.includes("Marker"),
                      );
                    });
                  }
                  if (kind.type === "slides") {
                    const slide = yield* run(() =>
                      frame.evaluate(() => document.querySelector("#pslide")?.textContent ?? ""),
                    );
                    assert.strictEqual(slide, state);
                    assert.isTrue(yield* run(() => frame.locator("#player").isVisible()));
                  }
                  assert.isAbove(contents.length, 0, kind.type);
                  assert.deepEqual(
                    contents.filter((status) => status !== 200),
                    [],
                    `${kind.type} content`,
                  );
                  assert.deepEqual(
                    tab.problems.filter((line) => !BENIGN(line)),
                    [],
                    kind.type,
                  );
                  return { type: kind.type, renewals: renewals.length };
                }),
              ),
            { concurrency: 4 },
          );
          assert.deepEqual(
            proofs.map((proof) => proof.type),
            ["doc", "design", "slides", "whiteboard"],
          );
        }),
      120_000,
    );
  });
});
