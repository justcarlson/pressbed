/* oxlint-disable executor/no-error-constructor,executor/no-json-parse,executor/no-try-catch-or-throw,typescript/no-explicit-any -- test harness: mock T3 server and JSON rows are read loosely */
/**
 * The node end to end: a real `main.ts` Pressbed server, the real node client and runner, and a
 * mock T3 MCP server on loopback. The mock plays the agent: when the node sends a prompt, it reads
 * the turn token from the file the node wrote and answers through Pressbed with that token alone.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server as HttpServer, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { api, Server, serverLayer, TOKEN } from "../../server/test/support/blackbox.ts";
import type { Running } from "../../server/test/support/blackbox.ts";
import { makePressbedClient } from "../src/pressbed-client.ts";
import type { PressbedClient } from "../src/pressbed-client.ts";
import { runNode } from "../src/runner.ts";
import type { RunnerExit } from "../src/runner.ts";
import { makeT3HttpAdapter } from "../src/t3-http.ts";
import { turnTokenFile } from "../src/turn-files.ts";

const T3_TOKEN = "t3-access-token-for-tests";
const HOST = "test-node";

interface Launch {
  readonly args: Record<string, unknown>;
}

interface MockT3 {
  readonly url: string;
  readonly launches: Array<Launch>;
  readonly sends: Array<{ readonly threadId: string; readonly message: string }>;
  /** Called with the thread id when the node sends a prompt; resolves when the agent is done. */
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
  const launches: Array<Launch> = [];
  const sends: Array<{ threadId: string; message: string }> = [];
  const threads = new Map<string, { runtimeMode: string; status: string }>();
  const mock: MockT3 = {
    url: "",
    launches,
    sends,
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
        launches.push({ args });
        const threadId = `thr-${launches.length}`;
        threads.set(threadId, { runtimeMode: String(args["runtimeMode"]), status: "idle" });
        reply(res, rpc.id, { threadId, runtimeMode: args["runtimeMode"], status: "idle" });
        return;
      }
      if (rpc.params?.name === "t3_thread_read") {
        const threadId = String(args["threadId"]);
        const thread = threads.get(threadId);
        reply(res, rpc.id, { threadId, ...thread });
        return;
      }
      if (rpc.params?.name === "t3_thread_send") {
        const threadId = String(args["threadId"]);
        const message = String(args["message"]);
        sends.push({ threadId, message });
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

const until = async <A>(
  what: string,
  probe: () => Promise<A | undefined>,
  timeoutMs = 20_000,
): Promise<A> => {
  const stop = Date.now() + timeoutMs;
  for (;;) {
    const found = await probe();
    if (found !== undefined) return found;
    if (Date.now() > stop) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
};

interface Harness {
  readonly mock: MockT3;
  readonly stateDir: string;
  readonly logs: Array<string>;
  readonly base: string;
  readonly nodeKey: string;
  readonly stop: () => Promise<RunnerExit>;
}

const asJson = async (res: Response): Promise<Record<string, any>> => {
  const text = await res.text();
  return text.startsWith("{") ? JSON.parse(text) : {};
};

const owner = (
  server: Running,
  path: string,
  init: { method?: string; json?: unknown; token?: string } = {},
): Promise<{ status: number; body: Record<string, any> }> =>
  fetch(`http://127.0.0.1:${server.port}${path}`, {
    method: init.method ?? (init.json === undefined ? "GET" : "POST"),
    headers: {
      authorization: `Bearer ${init.token ?? TOKEN}`,
      ...(init.json === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(init.json === undefined ? {} : { body: JSON.stringify(init.json) }),
  }).then(async (res) => ({ status: res.status, body: await asJson(res) }));

const startNode = async (
  server: Running,
  options: { wrap?: (client: PressbedClient) => PressbedClient } = {},
): Promise<Harness> => {
  const mock = await startMockT3();
  const stateDir = mkdtempSync(join(tmpdir(), "pressbed-node-test-"));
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
  const made = await owner(server, "/api/api-keys", { json: { name: "node", scope: "node" } });
  assert.strictEqual(made.status, 201, JSON.stringify(made.body));
  const nodeKey = String(made.body["token"]);
  const base = `http://127.0.0.1:${server.port}`;
  const real = makePressbedClient(base, nodeKey);
  const client = options.wrap === undefined ? real : options.wrap(real);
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
    base,
    nodeKey,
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

const newArtifact = async (server: Running, title: string): Promise<string> => {
  const made = await owner(server, "/api/a", { json: { title } });
  assert.strictEqual(made.status, 200, JSON.stringify(made.body));
  return String(made.body["artifact"].id);
};

const asComment = async (server: Running, id: string, text: string): Promise<string> => {
  const made = await owner(server, `/api/a/${id}/comments`, { json: { text } });
  assert.strictEqual(made.status, 200, JSON.stringify(made.body));
  const cid = String(made.body["comment"].id);
  const asked = await owner(server, `/api/a/${id}/comments/${cid}/agent`, { json: {} });
  assert.strictEqual(asked.status, 200, JSON.stringify(asked.body));
  return cid;
};

const commentOf = async (server: Running, id: string, cid: string) => {
  const list = await owner(server, `/api/a/${id}/comments`);
  const comments = (list.body["comments"] ?? []) as Array<Record<string, any>>;
  return comments.find((item) => item["id"] === cid);
};

const rpcOwn = (server: Running, token: string, name: string, args: unknown) =>
  api(server, "/mcp", {
    token,
    json: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
  });

describe("pressbed node, live", () => {
  it.layer(serverLayer())("delivery", (it) => {
    it.effect(
      "answers a comment through a draft-bound turn token, in approval-required mode",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const other = yield* Effect.promise(() => newArtifact(server, "Other"));
          const own = yield* Effect.promise(() => newArtifact(server, "Own"));
          const harness = yield* Effect.promise(() => startNode(server));
          let turn = "";
          let tokenMode = 0;
          let seenDuring = false;
          const cid = yield* Effect.promise(() => asComment(server, own, "Please tighten this."));
          harness.mock.onSend = async (threadId) => {
            const file = turnTokenFile(harness.stateDir, threadId);
            turn = tokenOf(harness.stateDir, threadId);
            tokenMode = statSync(file).mode & 0o777;
            const answered = await owner(server, `/api/a/${own}/comments/${cid}/reply`, {
              json: { text: "Tightened." },
              token: turn,
            });
            seenDuring = answered.status === 200;
          };
          yield* Effect.promise(async () => {
            await until("the comment delivered", async () => {
              const comment = await commentOf(server, own, cid);
              return comment?.["agent"] === "delivered" ? comment : undefined;
            });
            const comment = await commentOf(server, own, cid);
            const messages = (comment?.["msgs"] ?? []) as Array<Record<string, any>>;
            assert.isTrue(seenDuring, "the turn token could not reply");
            assert.isTrue(
              messages.some((m) => m["text"] === "Tightened." && m["agent"] === true),
              JSON.stringify(messages),
            );
            // Every launch is approval-required, and the prompt held no secret.
            assert.strictEqual(harness.mock.launches.length, 1);
            for (const launch of harness.mock.launches) {
              assert.strictEqual(launch.args["runtimeMode"], "approval-required");
            }
            assert.strictEqual(tokenMode, 0o600);
            for (const sent of harness.mock.sends) {
              assert.notInclude(sent.message, turn);
              assert.notInclude(sent.message, harness.nodeKey);
              assert.notInclude(sent.message, T3_TOKEN);
            }
            // The turn token reaches its own artifact and nothing else.
            assert.strictEqual((await owner(server, `/api/a/${own}`, { token: turn })).status, 200);
            assert.strictEqual(
              (await owner(server, `/api/a/${other}`, { token: turn })).status,
              404,
            );
            assert.strictEqual(
              (await owner(server, `/api/a/${own}/d/_chats/abc`, { token: turn })).status,
              403,
            );
            assert.strictEqual(
              (
                await owner(server, `/api/a/${own}/d/_comments/x`, {
                  token: turn,
                  method: "PUT",
                  json: {},
                })
              ).status,
              403,
            );
            const gone = await Effect.runPromise(
              rpcOwn(server, turn, "artifact_delete", { ref: own }),
            );
            assert.strictEqual(gone.status, 403);
            // The node deletes the token file once the turn ends.
            await until("the token file gone", async () => {
              try {
                statSync(turnTokenFile(harness.stateDir, "thr-1"));
                return undefined;
              } catch {
                return true;
              }
            });
            const exit = await harness.stop();
            assert.strictEqual(exit.reason, "stopped");
          });
        }),
      60_000,
    );

    it.effect(
      "answers an owner chat for this host, and leaves a chat for another host alone",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const own = yield* Effect.promise(() => newArtifact(server, "Chat"));
          const harness = yield* Effect.promise(() => startNode(server));
          const strange = yield* Effect.promise(() =>
            owner(server, `/api/a/${own}/chat`, {
              json: { host: "some-other-machine", title: "Not mine", text: "Hello?" },
            }),
          );
          assert.strictEqual(strange.status, 200, JSON.stringify(strange.body));
          const made = yield* Effect.promise(() =>
            owner(server, `/api/a/${own}/chat`, {
              json: { host: HOST, title: "Mine", text: "Summarise this page." },
            }),
          );
          assert.strictEqual(made.status, 200, JSON.stringify(made.body));
          const sid = String(made.body["chat"].sid);
          let turn = "";
          harness.mock.onSend = async (threadId) => {
            turn = tokenOf(harness.stateDir, threadId);
            await owner(server, `/api/a/${own}/chat/${sid}/reply`, {
              json: { text: "Here is the summary." },
              token: turn,
            });
          };
          yield* Effect.promise(async () => {
            const chat = await until("the chat delivered", async () => {
              const got = await owner(server, `/api/a/${own}/chat/${sid}`);
              const item = got.body["chat"] as Record<string, any> | undefined;
              return item?.["agent"] === "delivered" ? item : undefined;
            });
            // The node bound the thread; the agent's own reply is an agent message.
            assert.strictEqual(chat["thread"], "thr-1");
            assert.isTrue(
              ((chat["msgs"] ?? []) as Array<Record<string, any>>).some(
                (m) => m["text"] === "Here is the summary." && m["agent"] === true,
              ),
              JSON.stringify(chat),
            );
            assert.strictEqual(harness.mock.launches.length, 1);
            assert.strictEqual(harness.mock.launches[0]?.args["runtimeMode"], "approval-required");
            const sent = harness.mock.sends[0]?.message ?? "";
            assert.include(sent, "Summarise this page.");
            assert.notInclude(sent, "Hello?");
            const exit = await harness.stop();
            assert.strictEqual(exit.reason, "stopped");
          });
        }),
      60_000,
    );

    it.effect(
      "answers a follow-up in the thread the chat is bound to, with no second launch",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const own = yield* Effect.promise(() => newArtifact(server, "Follow-up"));
          const harness = yield* Effect.promise(() => startNode(server));
          const made = yield* Effect.promise(() =>
            owner(server, `/api/a/${own}/chat`, {
              json: { host: HOST, title: "Talk", text: "First question." },
            }),
          );
          assert.strictEqual(made.status, 200, JSON.stringify(made.body));
          const sid = String(made.body["chat"].sid);
          let round = 0;
          harness.mock.onSend = async (threadId) => {
            round += 1;
            const turn = tokenOf(harness.stateDir, threadId);
            await owner(server, `/api/a/${own}/chat/${sid}/reply`, {
              json: { text: `Answer ${round}.` },
              token: turn,
            });
          };
          const delivered = async (answers: number) =>
            until(`delivery ${answers}`, async () => {
              const got = await owner(server, `/api/a/${own}/chat/${sid}`);
              const item = got.body["chat"] as Record<string, any> | undefined;
              const agentTexts = ((item?.["msgs"] ?? []) as Array<Record<string, any>>).filter(
                (m) => m["agent"] === true,
              );
              return item?.["agent"] === "delivered" && agentTexts.length === answers
                ? item
                : undefined;
            });
          yield* Effect.promise(async () => {
            await delivered(1);
            // The first turn is over when its token is gone: a follow-up sent before would race
            // the node's closing report.
            await until("the first token gone", async () => {
              try {
                statSync(turnTokenFile(harness.stateDir, "thr-1"));
                return undefined;
              } catch {
                return true;
              }
            });
            const asked = await owner(server, `/api/a/${own}/chat/${sid}/reply`, {
              json: { text: "And a second question?" },
            });
            assert.strictEqual(asked.status, 200, JSON.stringify(asked.body));
            const chat = await delivered(2);
            // One thread served both turns: the chat was bound once, and never rebound.
            assert.strictEqual(chat["thread"], "thr-1");
            assert.strictEqual(harness.mock.launches.length, 1);
            assert.deepStrictEqual(
              harness.mock.sends.map((sent) => sent.threadId),
              ["thr-1", "thr-1"],
            );
            assert.include(harness.mock.sends[1]?.message ?? "", "And a second question?");
            assert.notInclude(harness.mock.sends[1]?.message ?? "", harness.nodeKey);
            // The follow-up turn got its own token, and the node removed it after the turn.
            await until("the token file gone", async () => {
              try {
                statSync(turnTokenFile(harness.stateDir, "thr-1"));
                return undefined;
              } catch {
                return true;
              }
            });
            const exit = await harness.stop();
            assert.strictEqual(exit.reason, "stopped");
          });
        }),
      60_000,
    );
  });

  it.layer(serverLayer())("the role floor", (it) => {
    it.effect(
      "ignores a comment from a caller below the trigger role",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const low = yield* Effect.promise(() => newArtifact(server, "Commenter only"));
          const high = yield* Effect.promise(() => newArtifact(server, "Editor"));
          // The black-box server knows one account, the owner. The test makes the node see a
          // commenter-level role on one artifact; every other call stays real.
          const harness = yield* Effect.promise(() =>
            startNode(server, {
              wrap: (client) => ({
                ...client,
                artifact: (ref) =>
                  ref === low
                    ? Effect.map(client.artifact(ref), (info) => ({ ...info, role: "commenter" }))
                    : client.artifact(ref),
              }),
            }),
          );
          const lowId = yield* Effect.promise(() => asComment(server, low, "Do the thing."));
          const highId = yield* Effect.promise(() =>
            asComment(server, high, "Do the other thing."),
          );
          harness.mock.onSend = async (threadId) => {
            const turn = tokenOf(harness.stateDir, threadId);
            await owner(server, `/api/a/${high}/comments/${highId}/reply`, {
              json: { text: "Done." },
              token: turn,
            });
          };
          yield* Effect.promise(async () => {
            await until("the editor comment delivered", async () =>
              (await commentOf(server, high, highId))?.["agent"] === "delivered" ? true : undefined,
            );
            // Give the ignored comment time to be wrongly picked up.
            await new Promise((resolve) => setTimeout(resolve, 600));
            assert.strictEqual(harness.mock.launches.length, 1);
            assert.strictEqual((await commentOf(server, low, lowId))?.["agent"], "requested");
            assert.isTrue(
              harness.logs.some((line) => line.includes("ignored")),
              harness.logs.join("\n"),
            );
            await harness.stop();
          });
        }),
      60_000,
    );
  });
});
