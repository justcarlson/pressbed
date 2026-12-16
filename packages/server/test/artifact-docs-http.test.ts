/**
 * `/api/a/...` over a real `main.ts` child process: artifact CRUD, versioned commits with `?base`,
 * documents with `If-Match` and ETag, path traversal, the key scopes, and the OpenAPI document.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { api, send, Server, serverLayer } from "./support/blackbox.ts";
import type { Running } from "./support/blackbox.ts";

const create = (server: Running, body: Record<string, unknown> = { title: "Notes" }) =>
  Effect.gen(function* () {
    const made = yield* api(server, "/api/a", { json: body });
    assert.strictEqual(made.status, 200, JSON.stringify(made.body));
    return String(made.body["artifact"].id);
  });

describe("artifact HTTP routes", () => {
  it.layer(serverLayer())("over HTTP", (it) => {
    it.effect("creates, reads, updates, lists and deletes an artifact", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* create(server);
        const got = yield* api(server, `/api/a/${id}`);
        assert.strictEqual(got.status, 200);
        assert.strictEqual(got.body["artifact"].title, "Notes");
        assert.strictEqual(got.body["artifact"].head, 0);
        const renamed = yield* api(server, `/api/a/${id}`, {
          method: "PATCH",
          json: { title: "Renamed" },
        });
        assert.strictEqual(renamed.status, 200, JSON.stringify(renamed.body));
        assert.strictEqual(renamed.body["artifact"].title, "Renamed");
        const listed = yield* api(server, "/api/a");
        assert.include(
          (listed.body["artifacts"] as ReadonlyArray<{ id: string }>).map((a) => a.id),
          id,
        );
        const removed = yield* api(server, `/api/a/${id}`, { method: "DELETE" });
        assert.strictEqual(removed.status, 200, JSON.stringify(removed.body));
        const gone = yield* api(server, `/api/a/${id}`);
        assert.strictEqual(gone.status, 404);
      }),
    );

    it.effect("commits files and answers a stale base with 409", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* create(server);
        const first = yield* api(server, `/api/a/${id}/v`, {
          json: { base: 0, files: { "index.html": "<h1>one</h1>" } },
        });
        assert.strictEqual(first.status, 200, JSON.stringify(first.body));
        assert.strictEqual(first.body["version"].n, 1);
        const stale = yield* api(server, `/api/a/${id}/v`, {
          json: { base: 0, files: { "index.html": "<h1>two</h1>" } },
        });
        assert.strictEqual(stale.status, 409);
        assert.strictEqual(stale.body["error"], "conflict");
        assert.strictEqual(stale.body["head"], 1);
        assert.strictEqual(stale.body["base"], 0);
        const versions = yield* api(server, `/api/a/${id}/v`);
        assert.strictEqual(versions.body["head"], 1);
        const raw = yield* send(server, `/api/a/${id}/f/index.html`, { accept: "*/*" });
        assert.strictEqual(raw.status, 200);
        assert.strictEqual(raw.text, "<h1>one</h1>");
        assert.strictEqual(raw.headers["x-content-type-options"], "nosniff");
        assert.include(raw.headers["content-security-policy"] ?? "", "sandbox");
        const asJson = yield* api(server, `/api/a/${id}/f/index.html`);
        assert.strictEqual(asJson.body["content"], "<h1>one</h1>");
      }),
    );

    it.effect("keeps documents behind ETag and If-Match", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* create(server);
        const url = `/api/a/${id}/d/todo/list`;
        const put = yield* send(server, url, {
          method: "PUT",
          json: { items: [] },
          headers: { "If-Match": "0" },
        });
        assert.strictEqual(put.status, 200, put.text);
        assert.strictEqual(put.headers["etag"], '"1"');
        const stale = yield* api(server, url, {
          method: "PUT",
          json: { items: ["a"] },
          headers: { "If-Match": "0" },
        });
        assert.strictEqual(stale.status, 409);
        assert.strictEqual(stale.headers["etag"], '"1"');
        assert.strictEqual(stale.body["rev"], 1);
        const read = yield* api(server, url);
        assert.deepEqual(read.body["doc"].data, { items: [] });
        const listed = yield* api(server, `/api/a/${id}/d`);
        assert.deepEqual(
          (listed.body["docs"] as ReadonlyArray<{ path: string }>).map((d) => d.path),
          ["todo/list"],
        );
        const removed = yield* api(server, url, { method: "DELETE", headers: { "If-Match": "1" } });
        assert.strictEqual(removed.status, 200, JSON.stringify(removed.body));
        assert.strictEqual((yield* api(server, url)).status, 404);
      }),
    );

    it.effect("refuses paths that climb out of the artifact", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* create(server);
        yield* api(server, `/api/a/${id}/v`, { json: { base: 0, files: { "a.txt": "a" } } });
        for (const tail of ["..%2f..%2fetc%2fpasswd", "%2e%2e/%2e%2e/x", "a%2f..%2f..%2fb"]) {
          const file = yield* send(server, `/api/a/${id}/f/${tail}`);
          assert.include([400, 403, 404], file.status, `f/${tail}`);
          const doc = yield* send(server, `/api/a/${id}/d/${tail}`, {
            method: "PUT",
            json: { x: 1 },
          });
          assert.include([400, 403, 404], doc.status, `d/${tail}`);
        }
      }),
    );

    it.effect("serves the OpenAPI document to a signed-in caller only", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const spec = yield* api(server, "/api/v2/openapi.json");
        assert.strictEqual(spec.status, 200);
        assert.include(Object.keys(spec.body["paths"]), "/api/a/{ref}/d/{path}");
        const anonymous = yield* api(server, "/api/v2/openapi.json", { token: null });
        assert.include([401, 403], anonymous.status);
      }),
    );

    it.effect("answers an unsigned request with 401 and a read-only key's write with 403", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const none = yield* api(server, "/api/a", { token: null });
        assert.strictEqual(none.status, 401);
        const made = yield* api(server, "/api/api-keys", { json: { name: "ro", scope: "ro" } });
        assert.strictEqual(made.status, 201, JSON.stringify(made.body));
        const ro = String(made.body["token"]);
        assert.strictEqual((yield* api(server, "/api/a", { token: ro })).status, 200);
        const write = yield* api(server, "/api/a", { token: ro, json: { title: "x" } });
        assert.strictEqual(write.status, 403);
      }),
    );

    it.effect("keeps the older draft routes working next to artifact drafts", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* create(server, { title: "Beside" });
        const drafts = yield* api(server, "/api/drafts");
        assert.strictEqual(drafts.status, 200, JSON.stringify(drafts.body));
        assert.isDefined(id);
      }),
    );
    it.effect("never shares an artifact by link", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* create(server, { title: "Interactive" });
        const sharing = yield* api(server, `/api/drafts/${id}/sharing`);
        assert.strictEqual(sharing.status, 200, JSON.stringify(sharing.body));
        assert.notInclude(sharing.body["allowedVisibilities"], "link");
        const link = yield* api(server, `/api/drafts/${id}/sharing`, {
          json: { visibility: "link" },
        });
        assert.strictEqual(link.status, 422, JSON.stringify(link.body));
        const after = yield* api(server, `/api/a/${id}`);
        assert.notInclude(["link"], after.body["artifact"].visibility);
      }),
    );

    it.effect("answers 404 for a deleted artifact", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* create(server, { title: "Gone" });
        const removed = yield* api(server, `/api/drafts/${id}`, { method: "DELETE" });
        assert.include([200, 204], removed.status, JSON.stringify(removed.body));
        for (const tail of ["", "/v", "/d/notes/a"]) {
          const read = yield* api(server, `/api/a/${id}${tail}`);
          assert.strictEqual(read.status, 404, `GET ${tail}`);
        }
        const write = yield* api(server, `/api/a/${id}/d/notes/a`, {
          method: "PUT",
          json: { x: 1 },
        });
        assert.strictEqual(write.status, 404);
      }),
    );
  });

  it.layer(serverLayer({ env: { PRESSBED_MAX_VISIBILITY: "workspace" } }))("under a cap", (it) => {
    it.effect("holds a create and an update to the server's maximum visibility", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const over = yield* api(server, "/api/a", {
          json: { title: "Wide", visibility: "authenticated" },
        });
        assert.strictEqual(over.status, 422, JSON.stringify(over.body));
        const id = yield* create(server, { title: "Fine", visibility: "workspace" });
        const raised = yield* api(server, `/api/a/${id}`, {
          method: "PATCH",
          json: { visibility: "authenticated" },
        });
        assert.strictEqual(raised.status, 422, JSON.stringify(raised.body));
      }),
    );
  });
});
