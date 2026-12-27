/**
 * The API key scope table fails closed: a scope or a route that the table does not name is refused.
 */
import { assert, describe, it } from "@effect/vitest";
import { scopeAllows, scopeMaySignIn } from "../src/http/scope.ts";
import { KEY_SCOPES, isKeyScope } from "../src/store/accounts.ts";

type Row = readonly [method: string, path: string];

const allowed = (scope: string, rows: ReadonlyArray<Row>): void => {
  for (const [method, path] of rows) {
    assert.isTrue(scopeAllows(scope, method, path), `${scope} ${method} ${path}`);
  }
};

const refused = (scope: string, rows: ReadonlyArray<Row>): void => {
  for (const [method, path] of rows) {
    assert.isFalse(scopeAllows(scope, method, path), `${scope} ${method} ${path}`);
  }
};

const OWNER_ROUTES: ReadonlyArray<Row> = [
  ["GET", "/api/drafts"],
  ["POST", "/api/drafts"],
  ["DELETE", "/api/drafts/abc"],
  ["POST", "/api/drafts/abc/sharing/grants"],
  ["PUT", "/api/a/abc/d/notes/one"],
  ["POST", "/api/keys"],
];

const INGEST_ROUTES: ReadonlyArray<Row> = [
  ["POST", "/api/ingest/claim"],
  ["POST", "/api/ingest/jobs/1/done"],
  ["GET", "/api/ingest/jobs"],
];

describe("scopeAllows", () => {
  it("lists the four key scopes, with node among them", () => {
    assert.deepStrictEqual([...KEY_SCOPES], ["ro", "rw", "worker", "node"]);
    assert.isTrue(isKeyScope("node"));
    assert.isFalse(isKeyScope("root"));
  });

  it("rw: the owner API, and nothing under ingest", () => {
    assert.isTrue(scopeAllows("rw", "GET", "/api/drafts"));
    allowed("rw", OWNER_ROUTES);
    allowed("rw", [
      ["GET", "/api/ingest/status"],
      ["GET", "/api/events"],
      ["GET", "/api/events/poll"],
      ["GET", "/api/capabilities"],
      ["GET", "/api/machines"],
      ["POST", "/api/machines/heartbeat"],
    ]);
    refused("rw", INGEST_ROUTES);
    refused("rw", [["POST", "/api/ingest"]]);
  });

  it("ro: reads of the read prefixes, the dry-run check, and mcp", () => {
    assert.isFalse(scopeAllows("ro", "POST", "/api/drafts"));
    allowed("ro", [
      ["GET", "/api/drafts"],
      ["HEAD", "/api/drafts/abc"],
      ["GET", "/api/a/abc/d/notes/one"],
      ["GET", "/api/a/abc"],
      ["GET", "/api/v2/anything"],
      ["GET", "/d/abc"],
      ["GET", "/f/abc"],
      ["GET", "/api/me"],
      ["GET", "/api/whoami"],
      ["POST", "/api/check"],
      ["POST", "/mcp"],
      ["GET", "/api/ingest/status"],
    ]);
    refused("ro", [
      ["POST", "/api/drafts"],
      ["PUT", "/api/a/abc/d/notes/one"],
      ["PATCH", "/api/a/abc/d/notes/one"],
      ["DELETE", "/api/a/abc"],
      ["POST", "/api/a/abc/turn-token"],
      ["POST", "/api/v2/anything"],
      ["GET", "/api/keys"],
      ["GET", "/api/capabilities"],
      ["POST", "/api/machines/heartbeat"],
      ["GET", "/api/draftsx"],
      ...INGEST_ROUTES,
    ]);
  });

  it("worker: the ingest routes and the status read, nothing else", () => {
    assert.isTrue(scopeAllows("worker", "POST", "/api/ingest/claim"));
    allowed("worker", [...INGEST_ROUTES, ["GET", "/api/ingest/status"]]);
    refused("worker", [
      ...OWNER_ROUTES,
      ["GET", "/api/me"],
      ["GET", "/api/a/abc"],
      ["POST", "/mcp"],
      ["POST", "/api/check"],
      ["POST", "/api/machines/heartbeat"],
    ]);
  });

  it("node: exactly the machine allowlist", () => {
    assert.isTrue(scopeAllows("node", "POST", "/api/machines/heartbeat"));
    allowed("node", [
      ["GET", "/api/me"],
      ["GET", "/api/whoami"],
      ["GET", "/api/capabilities"],
      ["GET", "/api/events"],
      ["GET", "/api/events/poll"],
      ["POST", "/api/machines/heartbeat"],
      ["GET", "/api/a/abc"],
      ["GET", "/api/a/abc/d/notes/one"],
      ["HEAD", "/api/a/abc/d/notes/one"],
      ["POST", "/api/a/abc/comments/c1/agent"],
      ["POST", "/api/a/abc/chat/t1/reply"],
      ["POST", "/api/a/abc/turn-token"],
    ]);
    refused("node", [
      // A document write, and any comment or chat write but the agent-state report.
      ["PUT", "/api/a/abc/d/notes/one"],
      ["PUT", "/api/a/abc/comments/c1"],
      ["PATCH", "/api/a/abc/d/_chats/t1"],
      ["POST", "/api/a/abc/comments"],
      ["POST", "/api/a/abc/comments/c1/reply"],
      ["POST", "/api/a/abc/comments/c1/resolve"],
      ["POST", "/api/a/abc/comments/c1/agent/extra"],
      ["DELETE", "/api/a/abc/comments/c1"],
      ["POST", "/api/a/abc/chat"],
      ["POST", "/api/a/abc/chat/t1/retry"],
      ["POST", "/api/a/abc/chat/t1/reply/extra"],
      ["PUT", "/api/a/abc/chat/t1/reply"],
      ["DELETE", "/api/a/abc/chat/t1"],
      ["DELETE", "/api/a/abc"],
      ["POST", "/api/a/abc/turn-token/extra"],
      ["PUT", "/api/a/abc/turn-token"],
      // The rest of the owner API.
      ["GET", "/api/drafts"],
      ["GET", "/d/abc"],
      ["GET", "/f/abc"],
      ["POST", "/api/drafts"],
      ["POST", "/api/drafts/abc/sharing/grants"],
      ["POST", "/api/keys"],
      ["POST", "/mcp"],
      ["POST", "/api/check"],
      ["POST", "/api/events"],
      ["GET", "/api/machines/heartbeat"],
      ["GET", "/api/ingest/status"],
      ...INGEST_ROUTES,
    ]);
  });

  // oxlint-disable-next-line vitest/expect-expect -- the assertions live in the `allowed` and `refused` helpers
  it("turn: mcp and the artifact routes of one draft, nothing else", () => {
    allowed("turn", [
      ["POST", "/mcp"],
      ["GET", "/api/a/abc"],
      ["HEAD", "/api/a/abc"],
      ["GET", "/api/a/abc/v"],
      ["POST", "/api/a/abc/v"],
      ["GET", "/api/a/abc/f/index.html"],
      ["GET", "/api/a/abc/f/dir/page.html"],
      ["GET", "/api/a/abc/d"],
      ["GET", "/api/a/abc/d/todo/list"],
      ["PUT", "/api/a/abc/d/todo/list"],
      ["PATCH", "/api/a/abc/d/todo/list"],
      ["GET", "/api/a/abc/comments"],
      ["POST", "/api/a/abc/comments/c1/reply"],
      ["POST", "/api/a/abc/comments/c1/resolve"],
      ["POST", "/api/a/abc/chat/s1/reply"],
    ]);
    refused("turn", [
      ["GET", "/mcp"],
      ["GET", "/api/a"],
      ["POST", "/api/a"],
      ["PATCH", "/api/a/abc"],
      ["DELETE", "/api/a/abc"],
      ["POST", "/api/a/abc/checkpoint"],
      ["POST", "/api/a/abc/turn-token"],
      ["DELETE", "/api/a/abc/d/todo/list"],
      ["PUT", "/api/a/abc/d"],
      ["GET", "/api/a/abc/d/_chats/s1"],
      ["GET", "/api/a/abc/d/%5Fchats/s1"],
      ["PUT", "/api/a/abc/d/_comments/c1"],
      ["PATCH", "/api/a/abc/d/_chats/s1"],
      ["GET", "/api/a/abc/chat"],
      ["GET", "/api/a/abc/chat/s1"],
      ["POST", "/api/a/abc/chat"],
      ["POST", "/api/a/abc/chat/s1/retry"],
      ["POST", "/api/a/abc/comments"],
      ["POST", "/api/a/abc/comments/c1/agent"],
      ["DELETE", "/api/a/abc/comments/c1"],
      ["POST", "/api/a/abc/comments/c1/reply/extra"],
      ["GET", "/api/events"],
      ["GET", "/api/events/poll"],
      ["GET", "/api/machines"],
      ["POST", "/api/machines/heartbeat"],
      ["GET", "/api/me"],
      ["GET", "/api/capabilities"],
      ["GET", "/api/drafts"],
      ["POST", "/api/api-keys"],
      ["GET", "/api/ingest/status"],
      ["GET", "/d/abc"],
      ["GET", "/api/a/"],
      ["GET", "/api/a//v"],
    ]);
  });

  it("turn: a stored scope of that name is no more than a refused scope", () => {
    assert.isFalse(scopeMaySignIn("turn"));
  });

  it("refuses a path that a later decode could turn into another route", () => {
    const tricks = [
      "/api/a/abc/comments/..",
      "/api/a/abc/comments/.",
      "/api/a/abc/comments/%2e%2e",
      "/api/a/abc/comments/%2E%2E",
      "/api/a/abc/comments/%2e%2e%2f_settings",
      "/api/a/abc/comments/c1%2fextra",
      "/api/a/abc/comments/c1%2Fextra",
      "/api/a/abc/comments/c1%5cextra",
      "/api/a/abc/comments/c1%00",
      "/api/a/abc/comments/%ff",
      "/api/a/abc/comments/%c0%af",
      "/api/a/abc/comments/%",
      "/api/a/abc/comments/%2",
      "/api/a/abc/comments/%ZZ",
      "/api/a/abc/comments/%2g",
      "/api/a/abc/comments/c1%",
      "/api/a/abc/d//_comments/c1",
      "/api/a/abc/comments/c1\\x",
      "/api/a/abc/comments/%2e%2e/agent",
      "/api/a/abc/comments/../agent",
      "/api/a/abc/chat/c1%2fx/reply",
      "/api/a/../drafts",
      "/api/a/%2e%2e/drafts",
      "/api/drafts/../ingest/claim",
      "/api/drafts/%2e%2e/ingest/claim",
      "/api/ingest/./claim",
      "/api//drafts",
      "api/drafts",
      "",
    ];
    for (const path of tricks) {
      for (const scope of ["node", "ro", "rw", "worker", "turn"]) {
        for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]) {
          assert.isFalse(scopeAllows(scope, method, path), `${scope} ${method} ${path}`);
        }
      }
    }
  });

  it("still allows an encoded id that stays one segment", () => {
    assert.isTrue(scopeAllows("node", "POST", "/api/a/abc/comments/c%201/agent"));
    assert.isTrue(scopeAllows("rw", "GET", "/api/drafts/a%2Db"));
    assert.isTrue(scopeAllows("ro", "GET", "/d/caf%C3%A9"));
    assert.isTrue(scopeAllows("worker", "POST", "/api/ingest/claim"));
  });

  it("fails closed for an unknown, empty or mis-cased scope", () => {
    assert.isFalse(scopeAllows("admin", "GET", "/api/me"));
    for (const scope of ["", "admin", "RW", "Ro", "root", "node ", "read"]) {
      refused(scope, [...OWNER_ROUTES, ...INGEST_ROUTES, ["GET", "/api/me"], ["POST", "/mcp"]]);
      refused(scope, [["GET", "/api/ingest/status"]]);
    }
  });

  it("only a missing or rw scope may start a web session", () => {
    assert.isTrue(scopeMaySignIn(undefined));
    assert.isTrue(scopeMaySignIn("rw"));
    for (const scope of ["ro", "worker", "node", "", "other"]) {
      assert.isFalse(scopeMaySignIn(scope), scope);
    }
  });
});
