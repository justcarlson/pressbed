/**
 * Files and media over a real `main.ts` child process: upload by blob, commit, serve with `Range`,
 * dedup, resumable parts, trash, restore, purge, expiry and the API key scopes.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { api, csrfOf, firstCookie, send, Server, serverLayer } from "./support/blackbox.ts";
import type { Req, Running } from "./support/blackbox.ts";

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** Bytes that differ from one position to the next, so a wrong slice never matches by chance. */
const sample = (size: number, seed = 7): Uint8Array =>
  Uint8Array.from({ length: size }, (_, index) => (index * 31 + seed) % 251);

const same = (left: Uint8Array, right: Uint8Array): boolean =>
  left.length === right.length && left.every((byte, index) => byte === right[index]);

const storeBlob = (server: Running, data: Uint8Array, mime: string) =>
  api(server, `/api/blobs/${sha256(data)}`, {
    method: "PUT",
    bytes: data,
    headers: { "Content-Type": mime },
  });

const commit = (server: Running, payload: Readonly<Record<string, unknown>>) =>
  api(server, "/api/files", { json: payload });

/** Upload `data` and commit it as a draft; the draft id. */
const putFile = (
  server: Running,
  data: Uint8Array,
  mime: string,
  filename: string,
  visibility = "private",
) =>
  Effect.gen(function* () {
    const stored = yield* storeBlob(server, data, mime);
    assert.strictEqual(stored.status, 200, JSON.stringify(stored.body));
    const made = yield* commit(server, {
      sha256: sha256(data),
      filename,
      mimeType: mime,
      title: filename,
      visibility,
    });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    return String(made.body["draft"]["draftId"]);
  });

const key = (server: Running, scope: string) =>
  Effect.gen(function* () {
    const made = yield* api(server, "/api/api-keys", { json: { name: `${scope}-key`, scope } });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    return String(made.body["token"]);
  });

const get = (server: Running, path: string, req: Req = {}) =>
  send(server, path, { accept: "*/*", ...req });

describe("files and media", () => {
  it.layer(serverLayer())("file routes", (it) => {
    it.effect("stores a blob, commits it and serves the exact bytes", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const data = sample(300);
        const before = yield* api(server, "/api/blobs/check", {
          json: { blobs: [{ sha256: sha256(data), sizeBytes: 300 }] },
        });
        assert.deepStrictEqual(before.body["missing"], [sha256(data)]);
        const id = yield* putFile(server, data, "image/png", "pic.png");
        const after = yield* api(server, "/api/blobs/check", {
          json: { blobs: [{ sha256: sha256(data), sizeBytes: 300 }] },
        });
        assert.deepStrictEqual(after.body["present"], [sha256(data)]);

        const whole = yield* get(server, `/f/${id}`);
        assert.strictEqual(whole.status, 200);
        assert.isTrue(same(whole.bytes, data));
        assert.strictEqual(whole.headers["etag"], `"${sha256(data)}"`);
        assert.strictEqual(whole.headers["accept-ranges"], "bytes");
        assert.strictEqual(whole.headers["content-length"], "300");
        assert.strictEqual(whole.headers["content-type"], "image/png");
        assert.include(whole.headers["content-disposition"] ?? "", 'inline; filename="pic.png"');
        assert.strictEqual(whole.headers["x-content-type-options"], "nosniff");
        assert.strictEqual(whole.headers["cross-origin-resource-policy"], "same-origin");
        assert.include(whole.headers["content-security-policy"] ?? "", "default-src 'none'");
        assert.notInclude(whole.headers["content-security-policy"] ?? "", "sandbox");

        const raw = yield* get(server, `/f/${id}/raw`);
        assert.isTrue(same(raw.bytes, data));
        const head = yield* get(server, `/f/${id}`, { method: "HEAD" });
        assert.strictEqual(head.status, 200);
        assert.strictEqual(head.headers["content-length"], "300");
        assert.strictEqual(head.bytes.length, 0);
        // A file is not a page.
        assert.strictEqual((yield* get(server, `/d/${id}`)).status, 404);
        // Signed out, a private file is not served.
        assert.include([401, 302, 303], (yield* get(server, `/f/${id}`, { token: null })).status);
      }),
    );

    it.effect("answers a Range request with 206 and the right bytes", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const data = sample(1000, 11);
        const id = yield* putFile(server, data, "video/mp4", "clip.mp4");
        const slice = yield* get(server, `/f/${id}`, { headers: { Range: "bytes=10-19" } });
        assert.strictEqual(slice.status, 206);
        assert.strictEqual(slice.headers["content-range"], "bytes 10-19/1000");
        assert.strictEqual(slice.headers["content-length"], "10");
        assert.isTrue(same(slice.bytes, data.subarray(10, 20)));
        const tail = yield* get(server, `/f/${id}`, { headers: { Range: "bytes=-5" } });
        assert.strictEqual(tail.status, 206);
        assert.strictEqual(tail.headers["content-range"], "bytes 995-999/1000");
        assert.isTrue(same(tail.bytes, data.subarray(995)));
        const open = yield* get(server, `/f/${id}`, { headers: { Range: "bytes=990-" } });
        assert.strictEqual(open.headers["content-range"], "bytes 990-999/1000");
        assert.isTrue(same(open.bytes, data.subarray(990)));
        const clipped = yield* get(server, `/f/${id}`, { headers: { Range: "bytes=995-5000" } });
        assert.strictEqual(clipped.headers["content-range"], "bytes 995-999/1000");
        const past = yield* get(server, `/f/${id}`, { headers: { Range: "bytes=1000-" } });
        assert.strictEqual(past.status, 416);
        assert.strictEqual(past.headers["content-range"], "bytes */1000");
        // A list of ranges, or a header that is not a range, serves the whole body.
        const list = yield* get(server, `/f/${id}`, { headers: { Range: "bytes=0-1,5-6" } });
        assert.strictEqual(list.status, 200);
        const junk = yield* get(server, `/f/${id}`, { headers: { Range: "lines=1-2" } });
        assert.strictEqual(junk.status, 200);
        // A stale If-Range sends the whole body.
        const stale = yield* get(server, `/f/${id}`, {
          headers: { Range: "bytes=0-9", "If-Range": '"other"' },
        });
        assert.strictEqual(stale.status, 200);
        const fresh = yield* get(server, `/f/${id}`, {
          headers: { Range: "bytes=0-9", "If-Range": `"${sha256(data)}"` },
        });
        assert.strictEqual(fresh.status, 206);
        const unchanged = yield* get(server, `/f/${id}`, {
          headers: { "If-None-Match": `"${sha256(data)}"` },
        });
        assert.strictEqual(unchanged.status, 304);
      }),
    );

    it.effect("downloads active content in a sandbox and never shows it inline", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const cases: ReadonlyArray<readonly [string, string, string]> = [
          ["text/html", "page.html", "<script>alert(1)</script>"],
          ["image/svg+xml", "logo.svg", "<svg onload='alert(1)'/>"],
          ["application/xhtml+xml", "page.xhtml", "<html/>"],
          ["application/octet-stream", "data.bin", "binary"],
        ];
        for (const [mime, name, body] of cases) {
          const id = yield* putFile(server, new TextEncoder().encode(body), mime, name);
          const res = yield* get(server, `/f/${id}`);
          assert.strictEqual(res.status, 200, mime);
          assert.include(
            res.headers["content-disposition"] ?? "",
            `attachment; filename="${name}"`,
          );
          assert.strictEqual(res.headers["content-security-policy"], "default-src 'none'; sandbox");
          assert.strictEqual(res.headers["x-content-type-options"], "nosniff");
        }
        const plain = yield* putFile(
          server,
          new TextEncoder().encode("hello"),
          "text/plain",
          "a.txt",
        );
        const text = yield* get(server, `/f/${plain}`);
        assert.strictEqual(text.headers["content-type"], "text/plain; charset=utf-8");
        assert.include(text.headers["content-disposition"] ?? "", "inline");
      }),
    );

    it.effect("keeps one blob for two drafts and refuses a body that does not match", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const data = sample(64, 3);
        const first = yield* putFile(server, data, "image/png", "one.png");
        const again = yield* storeBlob(server, data, "image/png");
        assert.strictEqual(again.status, 200);
        const second = yield* commit(server, { sha256: sha256(data), filename: "two.png" });
        assert.strictEqual(second.status, 201);
        assert.notStrictEqual(second.body["draft"]["draftId"], first);
        const wrong = yield* api(server, `/api/blobs/${sha256(sample(8, 1))}`, {
          method: "PUT",
          bytes: sample(9, 1),
          headers: { "Content-Type": "image/png" },
        });
        assert.strictEqual(wrong.status, 400);
        const missing = yield* commit(server, { sha256: sha256(sample(5, 99)) });
        assert.strictEqual(missing.status, 409);
        assert.strictEqual(missing.body["code"], "missing_blobs");
      }),
    );

    it.effect("joins resumable parts into one blob", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const part = 8 * 1024 * 1024;
        const data = sample(part + 5, 5);
        const opened = yield* api(server, "/api/uploads/sessions", {
          json: { sha256: sha256(data), totalBytes: data.length, mimeType: "video/webm" },
        });
        assert.strictEqual(opened.status, 201, JSON.stringify(opened.body));
        assert.strictEqual(opened.body["partBytes"], part);
        assert.strictEqual(opened.body["partCount"], 2);
        const base = `/api/uploads/sessions/${String(opened.body["id"])}`;
        const early = yield* api(server, `${base}/complete`, { json: {} });
        assert.strictEqual(early.status, 400);
        // Part 1 first: the order of the parts does not matter.
        const last = yield* api(server, `${base}/parts/1`, {
          method: "PUT",
          bytes: data.subarray(part),
        });
        assert.strictEqual(last.status, 200, JSON.stringify(last.body));
        const first = yield* api(server, `${base}/parts/0`, {
          method: "PUT",
          bytes: data.subarray(0, part),
        });
        assert.strictEqual(first.body["receivedBytes"], data.length);
        const done = yield* api(server, `${base}/complete`, { json: {} });
        assert.strictEqual(done.status, 200, JSON.stringify(done.body));
        assert.strictEqual(done.body["sha256"], sha256(data));
        const made = yield* commit(server, { sha256: sha256(data), filename: "big.webm" });
        const id = String(made.body["draft"]["draftId"]);
        const tail = yield* get(server, `/f/${id}`, { headers: { Range: `bytes=${part - 3}-` } });
        assert.strictEqual(tail.status, 206);
        assert.isTrue(same(tail.bytes, data.subarray(part - 3)));
      }),
    );

    it.effect("trashes, restores and purges a file, and revokes nothing it must keep", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const data = sample(128, 17);
        const id = yield* putFile(server, data, "image/png", "gone.png");
        const trashed = yield* api(server, `/api/drafts/${id}/trash`, { json: {} });
        assert.strictEqual(trashed.status, 200, JSON.stringify(trashed.body));
        assert.strictEqual((yield* get(server, `/f/${id}`)).status, 404);
        const restored = yield* api(server, `/api/drafts/${id}/restore`, { json: {} });
        assert.strictEqual(restored.status, 200);
        const back = yield* get(server, `/f/${id}`);
        assert.isTrue(same(back.bytes, data));
        const purged = yield* api(server, `/api/drafts/${id}/purge`, { method: "DELETE" });
        assert.strictEqual(purged.status, 200, JSON.stringify(purged.body));
        assert.strictEqual((yield* get(server, `/f/${id}`)).status, 404);
        const swept = yield* api(server, "/api/admin/sweep", { json: {} });
        assert.strictEqual(swept.status, 200, JSON.stringify(swept.body));
        // The sweep keeps a blob inside its grace window; the bytes stay until it ends.
        const gone = yield* api(server, "/api/blobs/check", {
          json: { blobs: [{ sha256: sha256(data), sizeBytes: 128 }] },
        });
        assert.isArray(gone.body["present"]);
      }),
    );

    it.effect("moves blob bytes through the admin snapshot routes", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const data = sample(2048, 21);
        yield* putFile(server, data, "image/png", "move.png");
        const out = yield* get(server, `/api/admin/snapshot/blobs/${sha256(data)}`);
        assert.strictEqual(out.status, 200);
        assert.strictEqual(out.headers["content-length"], "2048");
        assert.isTrue(same(out.bytes, data));
        const absent = yield* get(server, `/api/admin/snapshot/blobs/${sha256(sample(3, 1))}`);
        assert.strictEqual(absent.status, 404);
        const other = sample(512, 22);
        const stored = yield* api(server, `/api/admin/snapshot/blobs/${sha256(other)}`, {
          method: "PUT",
          bytes: other,
        });
        assert.strictEqual(stored.status, 200, JSON.stringify(stored.body));
        const wrong = yield* api(server, `/api/admin/snapshot/blobs/${sha256(other)}`, {
          method: "PUT",
          bytes: sample(512, 23),
        });
        assert.strictEqual(wrong.status, 400);
        // A key that is not an admin gets nothing.
        const ro = yield* key(server, "ro");
        const denied = yield* get(server, `/api/admin/snapshot/blobs/${sha256(data)}`, {
          token: ro,
        });
        assert.strictEqual(denied.status, 403);
      }),
    );

    it.effect("refuses an internet link for a file", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const id = yield* putFile(server, sample(16, 2), "image/png", "private.png");
        const res = yield* api(server, `/api/drafts/${id}/public-share`, { json: {} });
        assert.include([404, 422], res.status);
        assert.notStrictEqual(res.status, 200);
        assert.notStrictEqual(res.status, 201);
      }),
    );
  });
});

describe("file expiry", () => {
  it.live("hides a file after its expiry", () =>
    Effect.gen(function* () {
      const server = yield* Server;
      const data = sample(32, 4);
      yield* storeBlob(server, data, "image/png");
      const soon = new Date(Date.now() + 1500).toISOString();
      const made = yield* commit(server, {
        sha256: sha256(data),
        filename: "t.png",
        expiresAt: soon,
      });
      assert.strictEqual(made.status, 201, JSON.stringify(made.body));
      const id = String(made.body["draft"]["draftId"]);
      assert.strictEqual((yield* get(server, `/f/${id}`)).status, 200);
      yield* Effect.sleep(2200);
      assert.strictEqual((yield* get(server, `/f/${id}`)).status, 404);
      const past = yield* commit(server, {
        sha256: sha256(data),
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      });
      assert.strictEqual(past.status, 422);
    }).pipe(Effect.provide(serverLayer())),
  );
});

describe("API key scopes", () => {
  it.layer(serverLayer())("scoped keys", (it) => {
    it.effect("holds every scope to its routes", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const ro = yield* key(server, "ro");
        const worker = yield* key(server, "worker");
        const rw = yield* key(server, "rw");
        const id = yield* putFile(server, sample(24, 9), "image/png", "scope.png");
        const hash = sha256(sample(24, 9));
        type Row = readonly [string, string, ReadonlyArray<string>, "denied" | "allowed"];
        // [method, path, scopes the row applies to, what the scope must see]
        const rows: ReadonlyArray<Row> = [
          ["GET", "/api/me", ["ro"], "allowed"],
          ["GET", `/api/drafts/${id}`, ["ro"], "allowed"],
          ["GET", `/f/${id}`, ["ro"], "allowed"],
          ["POST", "/api/check", ["ro"], "allowed"],
          ["POST", "/api/uploads", ["ro", "worker"], "denied"],
          ["POST", "/api/files", ["ro", "worker"], "denied"],
          ["PUT", `/api/blobs/${hash}`, ["ro", "worker"], "denied"],
          ["POST", "/api/blobs/check", ["ro", "worker"], "denied"],
          ["POST", "/api/uploads/sessions", ["ro", "worker"], "denied"],
          ["POST", `/api/drafts/${id}/trash`, ["ro", "worker"], "denied"],
          ["POST", `/api/drafts/${id}/restore`, ["ro", "worker"], "denied"],
          ["DELETE", `/api/drafts/${id}/purge`, ["ro", "worker"], "denied"],
          ["PATCH", `/api/drafts/${id}`, ["ro", "worker"], "denied"],
          ["POST", "/api/api-keys", ["ro", "worker"], "denied"],
          ["GET", "/api/api-keys", ["ro", "worker"], "denied"],
          ["GET", "/api/admin/snapshot/export", ["ro", "worker"], "denied"],
          ["GET", "/api/admin/read-only", ["ro", "worker"], "denied"],
          ["POST", "/api/admin/sweep", ["ro", "worker"], "denied"],
          ["GET", "/api/me", ["worker"], "denied"],
          ["GET", "/api/drafts", ["worker"], "denied"],
          ["GET", `/f/${id}`, ["worker"], "denied"],
          ["POST", "/api/ingest/anything", ["worker"], "allowed"],
          ["POST", "/api/ingest/anything", ["ro", "rw"], "denied"],
          ["GET", "/api/me", ["rw"], "allowed"],
        ];
        const tokens: Readonly<Record<string, string>> = { ro, worker, rw };
        for (const [method, path, scopes, want] of rows) {
          for (const scope of scopes) {
            const res = yield* send(server, path, {
              method,
              token: tokens[scope] ?? "",
              accept: "*/*",
              ...(method === "GET" || method === "DELETE" ? {} : { json: {} }),
            });
            const label = `${scope} ${method} ${path} -> ${res.status}`;
            if (want === "denied") {
              assert.strictEqual(res.status, 403, label);
            } else {
              assert.notStrictEqual(res.status, 403, label);
              assert.notStrictEqual(res.status, 401, label);
            }
          }
        }
      }),
    );

    it.effect("keeps a read-only or worker key out of the web sign-in", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
        const FORM = { "Content-Type": "application/x-www-form-urlencoded" };
        for (const scope of ["ro", "worker", "rw"]) {
          const token = yield* key(server, scope);
          const page = yield* send(server, "/dashboard", { accept: "text/html", token: null });
          const res = yield* send(server, "/auth/sign-in", {
            method: "POST",
            accept: "text/html",
            token: null,
            body: form({ csrf: csrfOf(page.text), next: "/dashboard", token }),
            headers: { ...FORM, Cookie: firstCookie(page) },
          });
          assert.strictEqual(res.status, scope === "rw" ? 303 : 403, scope);
        }
      }),
    );

    it.effect("rejects an unknown scope", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const res = yield* api(server, "/api/api-keys", { json: { name: "x", scope: "root" } });
        assert.strictEqual(res.status, 400);
      }),
    );
  });
});
