/**
 * The turn token end to end over a real `main.ts` child process: a `node` key mints a token for
 * one artifact and one thread, and that token reaches that artifact and nothing else. The signed
 * claims are also judged on their own, with a clock the test sets.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { signedValue } from "../src/http/security.ts";
import {
  TURN_HARD_CAP_SECONDS,
  TURN_TTL_SECONDS,
  mintTurnToken,
  readTurnToken,
  refuseMint,
} from "../src/http/turn-token.ts";
import { api, Server, serverLayer } from "./support/blackbox.ts";
import type { Running } from "./support/blackbox.ts";

const KEY = "turn-test-key";
const NOW = 1_800_000_000;
const INPUT = {
  accountId: "acct1",
  draftId: "abc123def456",
  threadId: "thread-1",
  chainStart: NOW,
};

const claimsOf = (extra: Record<string, unknown>): string =>
  signedValue(
    {
      t: "turn",
      accountId: "acct1",
      draftId: "abc123def456",
      threadId: "thread-1",
      cap: NOW + TURN_HARD_CAP_SECONDS,
      exp: NOW + 60,
      expires: NOW + 60,
      ...extra,
    },
    KEY,
  );

describe("turn token claims", () => {
  it("round-trips the claims of a token it minted, at most 15 minutes ahead", () => {
    const minted = mintTurnToken(KEY, INPUT, NOW);
    assert.strictEqual(minted.expiresAt, NOW + TURN_TTL_SECONDS);
    assert.strictEqual(TURN_TTL_SECONDS, 900);
    assert.deepStrictEqual(readTurnToken(minted.token, KEY, NOW + 1), {
      accountId: "acct1",
      draftId: "abc123def456",
      threadId: "thread-1",
      exp: NOW + 900,
      cap: NOW + TURN_HARD_CAP_SECONDS,
    });
  });

  it("stops at exp, whatever the cap says", () => {
    const { token } = mintTurnToken(KEY, INPUT, NOW);
    assert.isDefined(readTurnToken(token, KEY, NOW + 899));
    assert.isUndefined(readTurnToken(token, KEY, NOW + 900));
    assert.isUndefined(readTurnToken(token, KEY, NOW + 100_000));
  });

  it("a renewal never outlives the first token's 24 hour cap", () => {
    const late = { ...INPUT, chainStart: NOW - TURN_HARD_CAP_SECONDS + 100 };
    const minted = mintTurnToken(KEY, late, NOW);
    assert.strictEqual(minted.expiresAt, NOW + 100);
    assert.isUndefined(readTurnToken(minted.token, KEY, NOW + 100));
  });

  it("refuses a mint past the cap, from the future, or for a bad thread or draft", () => {
    assert.strictEqual(
      refuseMint({ ...INPUT, chainStart: NOW - TURN_HARD_CAP_SECONDS }, NOW),
      "expired",
    );
    assert.strictEqual(refuseMint({ ...INPUT, chainStart: NOW + 1 }, NOW), "future");
    assert.strictEqual(refuseMint({ ...INPUT, threadId: "../etc" }, NOW), "thread");
    assert.strictEqual(refuseMint({ ...INPUT, threadId: "" }, NOW), "thread");
    assert.strictEqual(refuseMint({ ...INPUT, threadId: "a".repeat(257) }, NOW), "thread");
    for (const bad of ["a/b", "a\\b", "a b", ".hidden", "a\u0000b", "a\n", "-x", ":x"]) {
      assert.strictEqual(refuseMint({ ...INPUT, threadId: bad }, NOW), "thread", bad);
    }
    // Real T3 ids: launch ids, project ids, and a delegated-task id with escaped colons.
    for (const real of [
      `mcp:launch:${"ab12".repeat(16)}`,
      "mcp:6f1c2c52-6d2b-4a47-9c31-0c2f2f7d9e10",
      "thread:project:6f1c2c52",
      "thread:delegated-task:epic-x%3Aship-v1",
      "a".repeat(256),
    ]) {
      assert.isUndefined(refuseMint({ ...INPUT, threadId: real }, NOW), real);
    }
    assert.strictEqual(refuseMint({ ...INPUT, draftId: "Bad Id" }, NOW), "draft");
    assert.isUndefined(refuseMint(INPUT, NOW));
  });

  it("rejects a wrong key, a tampered body and other signed values", () => {
    const { token } = mintTurnToken(KEY, INPUT, NOW);
    assert.isUndefined(readTurnToken(token, "other-key", NOW));
    const [body = "", mac = ""] = token.split(".");
    const tampered = Buffer.from(
      Buffer.from(body, "base64url").toString("utf8").replace("abc123def456", "zzz999yyy888"),
      "utf8",
    ).toString("base64url");
    assert.isUndefined(readTurnToken(`${tampered}.${mac}`, KEY, NOW));
    assert.isUndefined(readTurnToken("garbage", KEY, NOW));
    // A signed value of another kind (a view cookie, a session) is never a turn token.
    assert.isUndefined(readTurnToken(claimsOf({ t: "cookie" }), KEY, NOW));
    assert.isDefined(readTurnToken(claimsOf({}), KEY, NOW));
  });

  it("rejects a claim set with a missing or malformed field", () => {
    for (const bad of [
      { accountId: "" },
      { accountId: 7 },
      { draftId: "BAD" },
      { draftId: "a/b" },
      { threadId: "../x" },
      { threadId: "" },
      { expires: NOW + 61 },
      { exp: NOW + 60.5, expires: NOW + 60.5 },
      { cap: NOW + 10 },
      { cap: "later" },
    ]) {
      assert.isUndefined(readTurnToken(claimsOf(bad), KEY, NOW), JSON.stringify(bad));
    }
  });
});

const keyOf = (server: Running, scope: string) =>
  Effect.gen(function* () {
    const made = yield* api(server, "/api/api-keys", { json: { name: scope, scope } });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    return String(made.body["token"]);
  });

const create = (server: Running, title: string) =>
  Effect.gen(function* () {
    const made = yield* api(server, "/api/a", { json: { title } });
    assert.strictEqual(made.status, 200, JSON.stringify(made.body));
    return String(made.body["artifact"].id);
  });

const mint = (server: Running, token: string, id: string, body: unknown) =>
  api(server, `/api/a/${id}/turn-token`, { token, json: body });

const rpc = (server: Running, token: string, name: string, args: unknown) =>
  api(server, "/mcp", {
    token,
    json: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
  });

describe("POST /api/a/:ref/turn-token", () => {
  it.layer(serverLayer())("over HTTP", (it) => {
    it.effect("mints a bound token for a node key and for no other key", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* create(server, "Bound");
        const node = yield* keyOf(server, "node");
        const minted = yield* mint(server, node, id, { threadId: "turn-1" });
        assert.strictEqual(minted.status, 200, JSON.stringify(minted.body));
        assert.strictEqual(minted.headers["cache-control"], "no-store");
        assert.strictEqual(minted.body["draftId"], id);
        assert.strictEqual(minted.body["threadId"], "turn-1");
        const left = Number(minted.body["expiresAt"]) - Math.floor(Date.now() / 1000);
        assert.isAbove(left, 0);
        assert.isAtMost(left, 900);
        // The owner's bootstrap key and an rw or ro key are not nodes.
        for (const other of [undefined, yield* keyOf(server, "rw"), yield* keyOf(server, "ro")]) {
          const refused = yield* mint(server, other ?? "contract-token-0123456789", id, {
            threadId: "turn-1",
          });
          assert.strictEqual(refused.status, 403, JSON.stringify(refused.body));
        }
        assert.strictEqual(
          (yield* api(server, `/api/a/${id}/turn-token`, { token: null, json: {} })).status,
          401,
        );
      }),
    );

    it.effect("refuses a bad thread, a bad body, an unknown artifact and a stale chain", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* create(server, "Refusals");
        const node = yield* keyOf(server, "node");
        const now = Math.floor(Date.now() / 1000);
        assert.strictEqual((yield* mint(server, node, id, { threadId: "../x" })).status, 400);
        assert.strictEqual((yield* mint(server, node, id, { thread: "x" })).status, 400);
        assert.strictEqual((yield* mint(server, node, id, "nope")).status, 400);
        assert.strictEqual((yield* mint(server, node, "nosuchid", { threadId: "t" })).status, 404);
        const stale = yield* mint(server, node, id, { threadId: "t", issuedAt: now - 86_400 });
        assert.strictEqual(stale.status, 410);
        const future = yield* mint(server, node, id, { threadId: "t", issuedAt: now + 600 });
        assert.strictEqual(future.status, 400);
        // A renewal cuts the token at the chain's cap.
        const renewed = yield* mint(server, node, id, { threadId: "t", issuedAt: now - 86_000 });
        assert.strictEqual(renewed.status, 200, JSON.stringify(renewed.body));
        assert.isAtMost(Number(renewed.body["expiresAt"]), now - 86_000 + 86_400 + 1);
      }),
    );

    it.effect("a turn token reaches its draft and no other surface", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const own = yield* create(server, "Own");
        const other = yield* create(server, "Other");
        const node = yield* keyOf(server, "node");
        const turn = String((yield* mint(server, node, own, { threadId: "t-1" })).body["token"]);

        assert.strictEqual((yield* api(server, `/api/a/${own}`, { token: turn })).status, 200);
        // Another artifact is not found, as if it did not exist.
        assert.strictEqual((yield* api(server, `/api/a/${other}`, { token: turn })).status, 404);
        assert.strictEqual(
          (yield* api(server, `/api/a/${other}/v`, { token: turn, json: { base: 0, files: {} } }))
            .status,
          404,
        );
        // The scope table refuses what no turn needs.
        for (const [method, path] of [
          ["GET", "/api/a"],
          ["GET", "/api/drafts"],
          ["GET", "/api/events"],
          ["GET", "/api/events/poll"],
          ["GET", "/api/machines"],
          ["POST", "/api/machines/heartbeat"],
          ["GET", `/api/a/${own}/chat/abc`],
          ["GET", `/api/a/${own}/d/_chats/abc`],
          ["GET", `/api/a/${own}/d/%5Fchats/abc`],
          ["PUT", `/api/a/${own}/d/_comments/abc`],
          ["DELETE", `/api/a/${own}`],
          ["PATCH", `/api/a/${own}`],
          ["POST", `/api/a/${own}/checkpoint`],
          ["POST", `/api/a/${own}/turn-token`],
          ["POST", `/api/api-keys`],
        ] as const) {
          const res = yield* api(server, path, {
            token: turn,
            method,
            ...(method === "GET" ? {} : { json: { threadId: "t-2" } }),
          });
          assert.strictEqual(res.status, 403, `${method} ${path} -> ${res.status}`);
        }
        // Over /mcp: the listed tools only, and only on the bound artifact.
        const gone = yield* rpc(server, turn, "artifact_delete", { ref: own });
        assert.strictEqual(gone.status, 403, JSON.stringify(gone.body));
        const created = yield* rpc(server, turn, "artifact_create", { title: "Mine" });
        assert.strictEqual(created.status, 403);
        const crossed = yield* rpc(server, turn, "artifact_get", { ref: other });
        assert.strictEqual(crossed.status, 404, JSON.stringify(crossed.body));
        const own_get = yield* rpc(server, turn, "artifact_get", { ref: own });
        assert.strictEqual(own_get.status, 200, JSON.stringify(own_get.body));
        const chat = yield* rpc(server, turn, "artifact_doc_get", {
          ref: own,
          path: "_chats/abc",
        });
        // The generic document read never returns a chat to an agent thread.
        assert.isTrue(chat.body["result"]?.isError === true, JSON.stringify(chat.body));
      }),
    );

    it.effect("rejects a forged, truncated or stored-key look-alike token", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const own = yield* create(server, "Forgery");
        const node = yield* keyOf(server, "node");
        const real = String((yield* mint(server, node, own, { threadId: "t-1" })).body["token"]);
        const [body = ""] = real.split(".");
        for (const forged of [
          `${body}.${"0".repeat(64)}`,
          body,
          real.slice(0, -2),
          signedValue({ t: "turn", expires: 9_999_999_999 }, "guess"),
        ]) {
          const res = yield* api(server, `/api/a/${own}`, { token: forged });
          assert.strictEqual(res.status, 401, forged);
        }
      }),
    );
  });
});
