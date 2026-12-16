/* oxlint-disable executor/no-error-constructor,executor/no-try-catch-or-throw,executor/no-json-parse -- test harness: a fake Pressbed and a fake T3 on one process, polled with real timers */
/**
 * The runner against a fake world: a scripted event stream, a fake Pressbed client and a fake T3
 * adapter. These tests cover what a real server cannot stage on demand: a restart in the middle of
 * a turn, a chat follow-up on a bound thread, a second request that arrives during a turn and a
 * rate limit that defers a request.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { APPROVAL_REQUIRED } from "../src/delivery.ts";
import { ledgerKey, openLedger } from "../src/ledger.ts";
import type { PressbedClient } from "../src/pressbed-client.ts";
import { runNode } from "../src/runner.ts";
import type { RunnerExit } from "../src/runner.ts";
import { T3Error } from "../src/t3-adapter.ts";
import type { T3Adapter } from "../src/t3-adapter.ts";
import { inspectTokenFile } from "../src/turn-files.ts";

interface FakeThread {
  runtimeMode: string;
  status: string;
  pending: number;
}

interface Item {
  rev: number;
  agent: string;
  body: Record<string, unknown>;
}

/** What survives a node restart: T3 and Pressbed keep running. */
interface World {
  readonly threads: Map<string, FakeThread>;
  readonly sends: Array<{ readonly threadId: string; readonly prompt: string }>;
  readonly minted: Array<{ readonly ref: string; readonly threadId: string }>;
  readonly reports: Array<string>;
  readonly chatBodies: Array<Record<string, unknown>>;
  readonly items: Map<string, Item>;
  launches: number;
}

const newWorld = (): World => ({
  threads: new Map(),
  sends: [],
  minted: [],
  reports: [],
  chatBodies: [],
  items: new Map(),
  launches: 0,
});

const adapterOf = (world: World): T3Adapter => ({
  launchIdle: () =>
    Effect.sync(() => {
      world.launches += 1;
      const threadId = `mcp:launch:${world.launches.toString(16).padStart(8, "0")}`;
      world.threads.set(threadId, { runtimeMode: APPROVAL_REQUIRED, status: "idle", pending: 0 });
      return { threadId, runtimeMode: APPROVAL_REQUIRED };
    }),
  readThread: (threadId) =>
    Effect.suspend(() => {
      const thread = world.threads.get(threadId);
      return thread === undefined
        ? Effect.fail(new T3Error({ kind: "tool", message: "no such thread" }))
        : Effect.succeed({
            threadId,
            runtimeMode: thread.runtimeMode,
            status: thread.status,
            pendingRequestCount: thread.pending,
          });
    }),
  send: (input) =>
    Effect.sync(() => {
      world.sends.push({ threadId: input.threadId, prompt: input.prompt });
      const thread = world.threads.get(input.threadId);
      if (thread !== undefined) thread.status = "running";
    }),
});

interface Stream {
  readonly client: PressbedClient;
  /** Write one `doc` event to the open event stream. */
  readonly push: (path: string, rev: number, body: Record<string, unknown>) => Promise<void>;
}

const encoder = new TextEncoder();

const clientOf = (world: World): Stream => {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let seq = 0;
  const client: PressbedClient = {
    baseUrl: "http://pressbed.test",
    artifact: () => Effect.succeed({ id: "d1", title: "Doc", role: "owner" }),
    mintTurnToken: (ref, threadId) =>
      Effect.sync(() => {
        world.minted.push({ ref, threadId });
        return {
          token: `turn-token-${world.minted.length}`,
          expiresAt: Math.floor(Date.now() / 1000) + 900,
          draftId: "d1",
          threadId,
        };
      }),
    commentState: (_ref, id, state) =>
      Effect.sync(() => {
        world.reports.push(`comment:${id}:${state}`);
        const item = world.items.get(id);
        // A newer request that is waiting stays requested: a report about the old turn is stale.
        if (item !== undefined && !(item.rev > 1 && item.agent === "requested")) item.agent = state;
      }),
    chatReport: (_ref, sid, body) =>
      Effect.sync(() => {
        world.chatBodies.push({ sid, ...body });
        if (body.state !== undefined) world.reports.push(`chat:${sid}:${body.state}`);
      }),
    heartbeat: () => Effect.void,
    getJson: (path) =>
      Effect.sync(() => {
        if (path === "/api/a") return { artifacts: [{ id: "d1" }] };
        if (path === "/api/a/d1/comments") {
          return {
            comments: [...world.items.entries()].map(([id, item]) => ({
              id,
              rev: item.rev,
              agent: item.agent,
              ...item.body,
            })),
          };
        }
        return { chats: [] };
      }),
    open: (path, _headers, signal) => {
      if (!path.startsWith("/api/events"))
        return Promise.resolve(new Response("{}", { status: 404 }));
      const body = new ReadableStream<Uint8Array>({
        start: (made) => {
          controller = made;
          signal?.addEventListener(
            "abort",
            () => {
              try {
                made.close();
              } catch {
                // already closed
              }
            },
            { once: true },
          );
        },
      });
      return Promise.resolve(
        new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
      );
    },
  };
  return {
    client,
    push: async (path, rev, body) => {
      await until("the event stream", () => (controller === undefined ? undefined : true));
      seq += 1;
      const event = {
        seq,
        time: 0,
        a: "d1",
        type: "doc",
        by: "alice",
        data: { path, v: rev, data: body },
      };
      controller?.enqueue(encoder.encode(`id: ${seq}\ndata: ${JSON.stringify(event)}\n\n`));
    },
  };
};

const until = async <A>(
  what: string,
  probe: () => A | undefined,
  timeoutMs = 10_000,
): Promise<A> => {
  const stop = Date.now() + timeoutMs;
  for (;;) {
    const found = probe();
    if (found !== undefined) return found;
    if (Date.now() > stop) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
};

interface Node {
  readonly stream: Stream;
  readonly logs: Array<string>;
  readonly stop: () => Promise<RunnerExit>;
}

interface NodeOptions {
  readonly maxPerMinute?: number;
  readonly now?: () => number;
  readonly rescanMs?: number;
}

const startNode = (world: World, stateDir: string, options: NodeOptions = {}): Node => {
  const stream = clientOf(world);
  const logs: Array<string> = [];
  const abort = new AbortController();
  const done = runNode({
    client: stream.client,
    adapter: adapterOf(world),
    stateDir,
    host: "box",
    minRole: 4,
    signal: abort.signal,
    log: (line) => logs.push(line),
    heartbeatMs: 50,
    pollMs: 15,
    minRunMs: 20,
    quietPolls: 2,
    drainMs: 100,
    ...(options.maxPerMinute === undefined ? {} : { maxPerMinute: options.maxPerMinute }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.rescanMs === undefined ? {} : { rescanMs: options.rescanMs }),
  });
  return {
    stream,
    logs,
    stop: () => {
      abort.abort();
      return done;
    },
  };
};

const comment = (
  world: World,
  id: string,
  text = "Please tighten this.",
  rev = 1,
): Record<string, unknown> => {
  const body = { agent: "requested", msgs: [{ by: "alice", text }] };
  world.items.set(id, { rev, agent: "requested", body: { msgs: body.msgs } });
  return body;
};

const withState = (body: (stateDir: string) => Promise<void>) =>
  Effect.promise(async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "pressbed-runner-world-"));
    try {
      await body(stateDir);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

describe("the runner against a fake world", () => {
  it.live(
    "keeps an active turn across a restart: no token deleted, no second launch",
    () =>
      withState(async (stateDir) => {
        const world = newWorld();
        const first = startNode(world, stateDir);
        await first.stream.push("_comments/c1", 1, comment(world, "c1"));
        await until("the prompt sent", () => (world.sends.length === 1 ? true : undefined));
        const threadId = world.sends[0]?.threadId ?? "";
        assert.strictEqual(inspectTokenFile(stateDir, threadId), "0600");
        // The ledger now says the turn is live.
        const key = ledgerKey("d1", "c1", "comment");
        const row = openLedger(stateDir).get(key);
        assert.strictEqual(row?.kvStatus, "delivering");
        assert.strictEqual(row?.terminalStatus, "none");
        assert.strictEqual((await first.stop()).reason, "stopped");
        // The restart left the thread working and the token on disk.
        assert.strictEqual(inspectTokenFile(stateDir, threadId), "0600");
        const second = startNode(world, stateDir);
        await new Promise((resolve) => setTimeout(resolve, 150));
        assert.strictEqual(inspectTokenFile(stateDir, threadId), "0600", "the token must stay");
        assert.strictEqual(world.launches, 1);
        assert.strictEqual(world.sends.length, 1);
        assert.deepStrictEqual(world.reports, []);
        // The thread finishes; the resumed delivery reports it and removes the token.
        const thread = world.threads.get(threadId);
        if (thread !== undefined) thread.status = "idle";
        await until("the delivery reported", () =>
          world.reports.includes("comment:c1:delivered") ? true : undefined,
        );
        await until("the token removed", () =>
          inspectTokenFile(stateDir, threadId) === "absent" ? true : undefined,
        );
        assert.strictEqual(world.launches, 1);
        assert.strictEqual(world.sends.length, 1);
        await second.stop();
      }),
    30_000,
  );

  it.live(
    "sends a chat follow-up to the bound thread, with a fresh token and no rebind",
    () =>
      withState(async (stateDir) => {
        const world = newWorld();
        const bound = "mcp:launch:aaaa1111bbbb2222";
        world.threads.set(bound, { runtimeMode: APPROVAL_REQUIRED, status: "idle", pending: 0 });
        const node = startNode(world, stateDir);
        await node.stream.push("_chats/s1", 3, {
          agent: "requested",
          host: "box",
          owner: "local",
          thread: bound,
          msgs: [
            { by: "local", text: "first question" },
            { by: "agent", text: "first answer", agent: true },
            { by: "local", text: "and a second question" },
          ],
        });
        await until("the follow-up sent", () => (world.sends.length === 1 ? true : undefined));
        assert.strictEqual(world.sends[0]?.threadId, bound);
        assert.include(world.sends[0]?.prompt ?? "", "and a second question");
        assert.deepStrictEqual(world.minted, [{ ref: "d1", threadId: bound }]);
        assert.strictEqual(inspectTokenFile(stateDir, bound), "0600");
        const thread = world.threads.get(bound);
        if (thread !== undefined) thread.status = "idle";
        await until("the chat reported", () =>
          world.reports.includes("chat:s1:delivered") ? true : undefined,
        );
        // No launch and no second bind: a bound chat refuses a rebind.
        assert.strictEqual(world.launches, 0);
        assert.isFalse(world.chatBodies.some((body) => body["thread"] !== undefined));
        await until("the token removed", () =>
          inspectTokenFile(stateDir, bound) === "absent" ? true : undefined,
        );
        await node.stop();
      }),
    30_000,
  );

  it.live(
    "refuses a chat follow-up whose bound thread is not approval-required",
    () =>
      withState(async (stateDir) => {
        const world = newWorld();
        const bound = "thread:project:abc-123";
        world.threads.set(bound, { runtimeMode: "full-access", status: "idle", pending: 0 });
        const node = startNode(world, stateDir);
        await node.stream.push("_chats/s2", 2, {
          agent: "requested",
          host: "box",
          owner: "local",
          thread: bound,
          msgs: [{ by: "local", text: "run it" }],
        });
        await until("the chat failed", () =>
          world.reports.includes("chat:s2:failed") ? true : undefined,
        );
        assert.strictEqual(world.sends.length, 0);
        assert.strictEqual(world.launches, 0);
        assert.deepStrictEqual(world.minted, []);
        await node.stop();
      }),
    30_000,
  );

  it.live(
    "runs a newer revision that arrived during a turn once the turn ends",
    () =>
      withState(async (stateDir) => {
        const world = newWorld();
        const node = startNode(world, stateDir);
        await node.stream.push("_comments/c1", 1, comment(world, "c1", "first ask"));
        await until("the first prompt", () => (world.sends.length === 1 ? true : undefined));
        await node.stream.push("_comments/c1", 2, comment(world, "c1", "second ask", 2));
        await new Promise((resolve) => setTimeout(resolve, 150));
        // The second ask waits: one turn at a time per item.
        assert.strictEqual(world.sends.length, 1);
        assert.strictEqual(world.launches, 1);
        const first = world.threads.get(world.sends[0]?.threadId ?? "");
        if (first !== undefined) first.status = "idle";
        await until("the second prompt", () => (world.sends.length === 2 ? true : undefined));
        assert.include(world.sends[1]?.prompt ?? "", "second ask");
        assert.strictEqual(world.launches, 2);
        assert.strictEqual(openLedger(stateDir).get(ledgerKey("d1", "c1", "comment"))?.rev, 2);
        const second = world.threads.get(world.sends[1]?.threadId ?? "");
        if (second !== undefined) second.status = "idle";
        await until("both reported", () =>
          world.reports.filter((line) => line === "comment:c1:delivered").length === 2
            ? true
            : undefined,
        );
        await node.stop();
      }),
    30_000,
  );

  it.live(
    "finds a request the rate limit held back with a later scan",
    () =>
      withState(async (stateDir) => {
        const world = newWorld();
        let clock = 1_000_000;
        const node = startNode(world, stateDir, {
          maxPerMinute: 1,
          now: () => clock,
          rescanMs: 40,
        });
        const one = comment(world, "c1", "one");
        const two = comment(world, "c2", "two");
        await node.stream.push("_comments/c1", 1, one);
        await node.stream.push("_comments/c2", 1, two);
        await until("the first prompt", () => (world.sends.length === 1 ? true : undefined));
        await until("the rate limit", () =>
          node.logs.some((line) => line.includes("rate limit")) ? true : undefined,
        );
        assert.strictEqual(world.launches, 1);
        // A minute later a slot is free: the scan, not a new event, starts the second turn.
        clock += 61_000;
        await until("the second prompt", () => (world.sends.length === 2 ? true : undefined));
        assert.include(world.sends[1]?.prompt ?? "", "two");
        await node.stop();
      }),
    30_000,
  );

  it.live(
    "keeps a turn open while its thread waits on an approval",
    () =>
      withState(async (stateDir) => {
        const world = newWorld();
        const node = startNode(world, stateDir);
        await node.stream.push("_comments/c1", 1, comment(world, "c1"));
        await until("the prompt sent", () => (world.sends.length === 1 ? true : undefined));
        const thread = world.threads.get(world.sends[0]?.threadId ?? "");
        // The thread reads as idle but waits on a person: it is still at work.
        if (thread !== undefined) {
          thread.status = "idle";
          thread.pending = 1;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
        assert.deepStrictEqual(world.reports, []);
        if (thread !== undefined) thread.pending = 0;
        await until("the delivery reported", () =>
          world.reports.includes("comment:c1:delivered") ? true : undefined,
        );
        await node.stop();
      }),
    30_000,
  );
});
