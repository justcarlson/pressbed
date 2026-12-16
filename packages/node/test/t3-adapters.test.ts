/* oxlint-disable executor/no-json-parse,executor/no-try-catch-or-throw -- test harness: mock T3 server bodies are read loosely and errors are caught to assert on them */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeT3CliAdapter } from "../src/t3-cli.ts";
import { makeT3HttpAdapter } from "../src/t3-http.ts";
import type { ResolvedBinary } from "../src/t3-binary.ts";

const scratch = (): string => mkdtempSync(join(tmpdir(), "pressbed-node-t3-"));

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

describe("T3CliAdapter", () => {
  const fakeBinary = (dir: string): ResolvedBinary => {
    const bin = join(dir, "t3");
    writeFileSync(
      bin,
      [
        "#!/bin/sh",
        'echo "ARGV $*" >> "$LOGFILE"',
        'case "$2" in',
        '  launch) echo \'{"threadId":"thr-9"}\' ;;',
        '  read) echo "{\\"threadId\\":\\"$3\\",\\"runtimeMode\\":\\"$MODE\\",\\"status\\":\\"idle\\"}" ;;',
        '  send) while IFS= read -r line || [ -n "$line" ]; do echo "STDIN $line" >> "$LOGFILE"; done; echo \'{}\' ;;',
        "esac",
        "",
      ].join("\n"),
    );
    chmodSync(bin, 0o700);
    return { ok: true, bin };
  };

  it("launches idle in approval-required mode, and sends the prompt on stdin", async () => {
    const dir = scratch();
    try {
      const log = join(dir, "log");
      const adapter = makeT3CliAdapter({
        binary: fakeBinary(dir),
        childEnv: { LOGFILE: log, MODE: "approval-required" },
      });
      const launched = await run(adapter.launchIdle({ title: "T", clientRequestId: "req-1" }));
      assert.deepStrictEqual(launched, { threadId: "thr-9", runtimeMode: "approval-required" });
      await run(
        adapter.send({ threadId: "thr-9", prompt: "line one\nline two", clientRequestId: "req-2" }),
      );
      const text = readFileSync(log, "utf8");
      assert.include(text, "ARGV thread launch --title T --runtime-mode approval-required");
      assert.include(text, "STDIN line one");
      assert.include(text, "STDIN line two");
      // The prompt never rides in argv, and no other mode is ever named.
      assert.notInclude(text, "ARGV thread send thr-9 --mode auto --client-request-id req-2 line");
      assert.notMatch(text, /full-access|runtime-mode (?!approval-required)/u);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses to send into a thread that is not in approval-required mode", async () => {
    const dir = scratch();
    try {
      const log = join(dir, "log");
      const adapter = makeT3CliAdapter({
        binary: fakeBinary(dir),
        childEnv: { LOGFILE: log, MODE: "full-access" },
      });
      const failure = await run(
        Effect.flip(adapter.send({ threadId: "thr-9", prompt: "p", clientRequestId: "r" })),
      );
      assert.strictEqual(failure.kind, "runtime_mode_rejected");
      assert.notInclude(readFileSync(log, "utf8"), "send");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does nothing without a usable binary", async () => {
    const adapter = makeT3CliAdapter({
      binary: { ok: false, reason: "absent", detail: "none" },
      childEnv: {},
    });
    const failure = await run(
      Effect.flip(adapter.launchIdle({ title: "T", clientRequestId: "r" })),
    );
    assert.strictEqual(failure.kind, "unsupported");
  });
});

interface Seen {
  readonly name: string;
  readonly args: Record<string, unknown>;
  readonly auth: string;
}

describe("T3HttpAdapter", () => {
  const body = (req: IncomingMessage): Promise<string> =>
    new Promise((resolve) => {
      let text = "";
      req.on("data", (chunk: Buffer) => {
        text += chunk.toString();
      });
      req.on("end", () => resolve(text));
    });

  interface Mock {
    readonly url: string;
    readonly seen: Array<Seen>;
    readonly state: { mode: string; revoked: Set<string>; registrations: number };
    readonly close: () => Promise<void>;
  }

  const startMock = async (): Promise<Mock> => {
    const seen: Array<Seen> = [];
    const state = { mode: "approval-required", revoked: new Set<string>(), registrations: 0 };
    let issued = 0;
    const json = (res: ServerResponse, value: unknown, status = 200): void => {
      res.writeHead(status, { "content-type": "application/json", "mcp-session-id": "s" });
      res.end(JSON.stringify(value));
    };
    const http = createServer((req, res) => {
      void (async () => {
        const raw = await body(req);
        const url = req.url ?? "";
        if (url === "/oauth/mcp/register") {
          state.registrations += 1;
          json(res, { client_id: "client-1" });
          return;
        }
        if (url === "/oauth/mcp/decision") {
          const parsed = JSON.parse(raw) as { authorization: { state: string } };
          json(res, {
            redirectUrl: `http://127.0.0.1:9/callback?code=grant-1&state=${parsed.authorization.state}`,
          });
          return;
        }
        if (url === "/oauth/mcp/token") {
          issued += 1;
          json(res, { access_token: `fresh-${issued}`, expires_in: 60 * 86_400 });
          return;
        }
        const auth = (req.headers.authorization ?? "").replace(/^Bearer /u, "");
        if (state.revoked.has(auth) || auth === "") {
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
          json(res, { jsonrpc: "2.0", id: rpc.id, result: {} });
          return;
        }
        const name = rpc.params?.name ?? "";
        const args = rpc.params?.arguments ?? {};
        seen.push({ name, args, auth });
        const data =
          name === "t3_thread_read"
            ? { threadId: args["threadId"], runtimeMode: state.mode, status: "idle" }
            : name === "t3_thread_launch"
              ? { threadId: "thr-1", runtimeMode: args["runtimeMode"], status: "idle" }
              : {};
        json(res, {
          jsonrpc: "2.0",
          id: rpc.id,
          result: { structuredContent: data, content: [] },
        });
      })();
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    const address = http.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    return {
      url: `http://127.0.0.1:${port}`,
      seen,
      state,
      close: () => new Promise<void>((resolve) => http.close(() => resolve())),
    };
  };

  const seed = (dir: string, url: string, token: string, msAhead: number): void => {
    // The adapter reads `<state>/node/t3-token.json`.
    const path = join(dir, "node");
    mkdirSync(path, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(path, "t3-token.json"),
      JSON.stringify({
        baseUrl: url,
        accessToken: token,
        expiresAt: new Date(Date.now() + msAhead).toISOString(),
      }),
      { mode: 0o600 },
    );
  };

  const pairingBinary = (dir: string, ok: boolean): ResolvedBinary => {
    const bin = join(dir, "t3");
    writeFileSync(
      bin,
      ok ? '#!/bin/sh\necho \'{"credential":"pair-code"}\'\n' : "#!/bin/sh\nexit 1\n",
    );
    chmodSync(bin, 0o700);
    return { ok: true, bin };
  };

  it("launches with approval-required and never sends into another mode", async () => {
    const dir = scratch();
    const mock = await startMock();
    try {
      seed(dir, mock.url, "good", 40 * 86_400_000);
      const adapter = makeT3HttpAdapter({
        baseUrl: mock.url,
        stateDir: dir,
        binary: { ok: false, reason: "absent", detail: "" },
        childEnv: {},
      });
      const launched = await run(adapter.launchIdle({ title: "T", clientRequestId: "r1" }));
      assert.strictEqual(launched.runtimeMode, "approval-required");
      const launch = mock.seen.find((item) => item.name === "t3_thread_launch");
      assert.strictEqual(launch?.args["runtimeMode"], "approval-required");
      // An idle launch carries no message, so the token can be minted first.
      assert.isUndefined(launch?.args["message"]);

      await run(adapter.send({ threadId: "thr-1", prompt: "hello", clientRequestId: "r2" }));
      assert.strictEqual(mock.seen.filter((item) => item.name === "t3_thread_send").length, 1);

      // The mode is read again before every send; a changed thread gets nothing.
      mock.state.mode = "full-access";
      const failure = await run(
        Effect.flip(adapter.send({ threadId: "thr-1", prompt: "again", clientRequestId: "r3" })),
      );
      assert.strictEqual(failure.kind, "runtime_mode_rejected");
      assert.strictEqual(mock.seen.filter((item) => item.name === "t3_thread_send").length, 1);
    } finally {
      await mock.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("signs in again after a refused token, and stores the new one privately", async () => {
    const dir = scratch();
    const mock = await startMock();
    try {
      seed(dir, mock.url, "revoked", 40 * 86_400_000);
      mock.state.revoked.add("revoked");
      const adapter = makeT3HttpAdapter({
        baseUrl: mock.url,
        stateDir: dir,
        binary: pairingBinary(dir, true),
        childEnv: {},
      });
      const launched = await run(adapter.launchIdle({ title: "T", clientRequestId: "r1" }));
      assert.strictEqual(launched.threadId, "thr-1");
      assert.isTrue(mock.seen.every((item) => item.auth === "fresh-1"));
      const file = join(dir, "node", "t3-token.json");
      assert.include(readFileSync(file, "utf8"), "fresh-1");
      assert.strictEqual(statSync(file).mode & 0o777, 0o600);
      assert.strictEqual(mock.state.registrations, 1);
    } finally {
      await mock.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renews a token that is near its end, and keeps a working one if renewal fails", async () => {
    const dir = scratch();
    const mock = await startMock();
    try {
      seed(dir, mock.url, "old", 2 * 86_400_000);
      const renewing = makeT3HttpAdapter({
        baseUrl: mock.url,
        stateDir: dir,
        binary: pairingBinary(dir, true),
        childEnv: {},
      });
      await run(renewing.launchIdle({ title: "T", clientRequestId: "r1" }));
      assert.strictEqual(mock.seen[0]?.auth, "fresh-1");

      seed(dir, mock.url, "old", 2 * 86_400_000);
      const stuck = makeT3HttpAdapter({
        baseUrl: mock.url,
        stateDir: dir,
        binary: pairingBinary(dir, false),
        childEnv: {},
      });
      mock.seen.length = 0;
      await run(stuck.launchIdle({ title: "T", clientRequestId: "r2" }));
      assert.strictEqual(mock.seen[0]?.auth, "old");
    } finally {
      await mock.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails as unauthorized when the token is gone and no binary can sign in", async () => {
    const dir = scratch();
    const mock = await startMock();
    try {
      const adapter = makeT3HttpAdapter({
        baseUrl: mock.url,
        stateDir: dir,
        binary: { ok: false, reason: "absent", detail: "" },
        childEnv: {},
      });
      const failure = await run(
        Effect.flip(adapter.launchIdle({ title: "T", clientRequestId: "r" })),
      );
      assert.strictEqual(failure.kind, "unauthorized");
      assert.strictEqual(mock.seen.length, 0);
    } finally {
      await mock.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
