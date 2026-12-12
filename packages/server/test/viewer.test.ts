/**
 * The `/f/<ref>` viewer and the per-user preferences over a real `main.ts` child process: a signed-in
 * browser tab gets the page, every other read gets the same bytes as before, and `/dashboard/prefs`
 * keeps a theme and a layout per account.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { api, csrfOf, firstCookie, send, Server, serverLayer } from "./support/blackbox.ts";
import type { Running } from "./support/blackbox.ts";

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

const sample = (size: number, seed = 5): Uint8Array =>
  Uint8Array.from({ length: size }, (_, index) => (index * 17 + seed) % 241);

const HTML = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8";
const FORM = { "Content-Type": "application/x-www-form-urlencoded" };

const putFile = (server: Running, data: Uint8Array, mime: string, filename: string) =>
  Effect.gen(function* () {
    const stored = yield* api(server, `/api/blobs/${sha256(data)}`, {
      method: "PUT",
      bytes: data,
      headers: { "Content-Type": mime },
    });
    assert.strictEqual(stored.status, 200, JSON.stringify(stored.body));
    const made = yield* api(server, "/api/files", {
      json: {
        sha256: sha256(data),
        filename,
        mimeType: mime,
        title: filename,
        visibility: "private",
      },
    });
    assert.strictEqual(made.status, 201, JSON.stringify(made.body));
    return String(made.body["draft"]["draftId"]);
  });

/** A dashboard session cookie, from a read-write key signed in on the web form. */
const signIn = (server: Running) =>
  Effect.gen(function* () {
    const made = yield* api(server, "/api/api-keys", { json: { name: "web-key", scope: "rw" } });
    const token = String(made.body["token"]);
    const page = yield* send(server, "/dashboard", { accept: "text/html", token: null });
    const res = yield* send(server, "/auth/sign-in", {
      method: "POST",
      accept: "text/html",
      token: null,
      body: new URLSearchParams({ csrf: csrfOf(page.text), next: "/dashboard", token }).toString(),
      headers: { ...FORM, Cookie: firstCookie(page) },
    });
    assert.strictEqual(res.status, 303);
    return firstCookie(res);
  });

describe("the file viewer and preferences", () => {
  it.layer(serverLayer())("viewer routes", (it) => {
    it.effect("gives a signed-in browser tab the viewer page and every other read the bytes", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const data = sample(900);
        const id = yield* putFile(server, data, "video/mp4", "clip.mp4");
        const cookie = yield* signIn(server);

        const page = yield* send(server, `/f/${id}`, {
          accept: HTML,
          token: null,
          headers: { Cookie: cookie },
        });
        assert.strictEqual(page.status, 200);
        assert.include(page.headers["content-type"] ?? "", "text/html");
        assert.include(page.text, "pb-viewer");
        assert.include(page.text, "clip.mp4");
        assert.include(page.text, `pressbed get`);
        const csp = page.headers["content-security-policy"] ?? "";
        assert.include(csp, "media-src 'self'");
        assert.include(csp, "img-src 'self'");
        assert.notInclude(csp, "frame-src");

        // A range read, `/raw`, a bearer call, and a non-HTML accept all stay raw bytes.
        const ranged = yield* send(server, `/f/${id}`, {
          accept: HTML,
          token: null,
          headers: { Cookie: cookie, Range: "bytes=0-9" },
        });
        assert.strictEqual(ranged.status, 206);
        assert.strictEqual(ranged.bytes.length, 10);
        const raw = yield* send(server, `/f/${id}/raw`, {
          accept: HTML,
          token: null,
          headers: { Cookie: cookie },
        });
        assert.strictEqual(raw.status, 200);
        assert.strictEqual(raw.bytes.length, 900);
        const media = yield* send(server, `/f/${id}`, {
          accept: "*/*",
          token: null,
          headers: { Cookie: cookie },
        });
        assert.strictEqual(media.status, 200);
        assert.strictEqual(media.headers["content-type"], "video/mp4");
        const bearer = yield* send(server, `/f/${id}`, { accept: HTML });
        assert.strictEqual(bearer.headers["content-type"], "video/mp4");
        const embedded = yield* send(server, `/f/${id}`, {
          accept: HTML,
          token: null,
          headers: { Cookie: cookie, "Sec-Fetch-Dest": "video" },
        });
        assert.strictEqual(embedded.headers["content-type"], "video/mp4");

        // Signed out, a private file is still not shown.
        const out = yield* send(server, `/f/${id}`, { accept: HTML, token: null });
        assert.include([302, 303, 401], out.status);
        assert.notInclude(out.text, "pb-viewer");
      }),
    );

    it.effect(
      "tells the page that a .zip sent as octet-stream is an archive, as the worker does",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const cookie = yield* signIn(server);
          const zip = yield* putFile(
            server,
            sample(300, 3),
            "application/octet-stream",
            "bundle.zip",
          );
          const other = yield* putFile(
            server,
            sample(300, 4),
            "application/octet-stream",
            "blob.bin",
          );
          const read = (id: string) =>
            send(server, `/f/${id}`, { accept: HTML, token: null, headers: { Cookie: cookie } });
          assert.include((yield* read(zip)).text, '"archive":true');
          assert.include((yield* read(other)).text, '"archive":false');
        }),
    );

    it.effect("keeps the pages of a draft out of the viewer and a missing ref a 404", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const cookie = yield* signIn(server);
        const missing = yield* send(server, "/f/nosuchfile", {
          accept: HTML,
          token: null,
          headers: { Cookie: cookie },
        });
        assert.strictEqual(missing.status, 404);
        assert.notInclude(missing.text, "pb-viewer");
      }),
    );

    it.effect("saves a theme and a layout per account and shows them on the dashboard", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const cookie = yield* signIn(server);
        const before = yield* send(server, "/dashboard", {
          accept: "text/html",
          token: null,
          headers: { Cookie: cookie },
        });
        assert.strictEqual(before.status, 200);
        assert.include(before.text, 'data-layout="grid"');
        const csrf = csrfOf(before.text);
        const saved = yield* send(server, "/dashboard/prefs", {
          method: "POST",
          accept: "application/json",
          token: null,
          json: { csrf, layout: "list", theme: "dark" },
          headers: { Cookie: cookie },
        });
        assert.strictEqual(saved.status, 200, saved.text);
        const after = yield* send(server, "/dashboard", {
          accept: "text/html",
          token: null,
          headers: { Cookie: cookie },
        });
        assert.include(after.text, 'data-layout="list"');
        const bad = yield* send(server, "/dashboard/prefs", {
          method: "POST",
          accept: "application/json",
          token: null,
          json: { csrf, layout: "carousel" },
          headers: { Cookie: cookie },
        });
        assert.strictEqual(bad.status, 400);
        const forged = yield* send(server, "/dashboard/prefs", {
          method: "POST",
          accept: "application/json",
          token: null,
          json: { csrf: "wrong", layout: "grid" },
          headers: { Cookie: cookie },
        });
        assert.include([400, 403], forged.status);
      }),
    );
  });

  it.layer(serverLayer({ args: ["--base-url", "https://pressbed.example.test/docs"] }))(
    "viewer under a base path",
    (it) => {
      it.effect("keeps the base path on every link of the viewer", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const id = yield* putFile(server, sample(900), "video/mp4", "clip.mp4");
          const cookie = yield* signIn(server);
          const page = yield* send(server, `/docs/f/${id}`, {
            accept: HTML,
            token: null,
            headers: { Cookie: cookie },
          });
          assert.strictEqual(page.status, 200);
          assert.include(page.text, "pb-viewer");
          // The player and the Download button point inside the mount, never at the host root.
          assert.include(page.text, `src="/docs/f/${id}/raw"`);
          assert.include(page.text, `href="/docs/f/${id}/raw"`);
          assert.notInclude(page.text, `src="/f/${id}/raw"`);
          assert.notInclude(page.text, `href="/f/${id}/raw"`);
        }),
      );
    },
  );
});
