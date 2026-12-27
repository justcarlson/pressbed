/**
 * Active sites over a real `main.ts` child process: the manifest commit, the file and link APIs,
 * the cookie-less site listener and the control-origin session cookie rules.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { createConnection } from "node:net";
import zlib from "node:zlib";
import {
  api,
  csrfOf,
  firstCookie,
  send,
  Server,
  serverLayer,
  startServer,
} from "./support/blackbox.ts";
import type { Running } from "./support/blackbox.ts";

const sha256 = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
const bytesOf = (text: string): Uint8Array => new TextEncoder().encode(text);

const INDEX = bytesOf(
  '<!doctype html><title>demo</title><script type="module" src="app.js"></script>',
);
const APP = bytesOf("export const answer = 42;\n");
const ICON = bytesOf('<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"></svg>');
const BINARY = Uint8Array.from({ length: 600 }, (_, index) => (index * 17 + 3) % 251);

const SITE_FILES: Readonly<Record<string, Uint8Array>> = {
  "index.html": INDEX,
  "app.js": APP,
  "icon.svg": ICON,
  "data/blob.bin": BINARY,
  "docs/index.html": bytesOf("<h1>docs</h1>"),
};

const SITE_ARGS = [
  "--site-host",
  "127.0.0.1",
  "--site-port",
  "{sitePort}",
  "--site-base-url",
  "http://127.0.0.1:{sitePort}",
];

const storeBlob = (server: Running, data: Uint8Array) =>
  api(server, `/api/blobs/${sha256(data)}`, {
    method: "PUT",
    bytes: data,
    headers: { "Content-Type": "application/octet-stream" },
  });

/** Store every blob and commit them as a site. The reply of `POST /api/sites`. */
const commitSite = (
  server: Running,
  files: Readonly<Record<string, Uint8Array>> = SITE_FILES,
  extra: Readonly<Record<string, unknown>> = {},
) =>
  Effect.gen(function* () {
    for (const data of Object.values(files)) {
      const stored = yield* storeBlob(server, data);
      assert.strictEqual(stored.status, 200, JSON.stringify(stored.body));
    }
    return yield* api(server, "/api/sites", {
      json: {
        files: Object.entries(files).map(([path, data]) => ({ path, sha256: sha256(data) })),
        title: "Demo site",
        ...extra,
      },
    });
  });

/** The `/s/<token>` prefix of a site URL, with no trailing slash. */
const prefixOf = (siteUrl: string): string => new URL(siteUrl).pathname.replace(/\/$/u, "");

const siteGet = (server: Running, path: string, headers: Record<string, string> = {}) =>
  send(server, path, { site: true, token: null, accept: "*/*", headers });

const crc32 = (data: Uint8Array): number => zlib.crc32(data);

interface ZipEntry {
  readonly path: string;
  readonly crc: number;
  readonly data: Uint8Array;
}

/** Read a stored ZIP through its central directory, as any unzip tool does. */
const readZip = (zip: Uint8Array): ReadonlyArray<ZipEntry> => {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const end = zip.byteLength - 22;
  assert.strictEqual(view.getUint32(end, true), 0x06054b50, "end of central directory");
  const count = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);
  const out: Array<ZipEntry> = [];
  for (let index = 0; index < count; index += 1) {
    assert.strictEqual(view.getUint32(at, true), 0x02014b50);
    const crc = view.getUint32(at + 16, true);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const offset = view.getUint32(at + 42, true);
    const path = new TextDecoder().decode(zip.subarray(at + 46, at + 46 + nameLength));
    assert.strictEqual(view.getUint32(offset, true), 0x04034b50);
    const start =
      offset + 30 + view.getUint16(offset + 26, true) + view.getUint16(offset + 28, true);
    out.push({ path, crc, data: zip.subarray(start, start + size) });
    at += 46 + nameLength;
  }
  return out;
};

const PLANTED = "pressbed_session=forged.value";

const rawRequest = (port: number, payload: string): Effect.Effect<string> =>
  Effect.callback((resume) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let text = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      text += chunk;
    });
    socket.on("close", () => resume(Effect.succeed(text)));
    socket.on("error", () => socket.destroy());
    socket.write(payload);
    return Effect.sync(() => {
      socket.destroy();
    });
  });

describe("active sites", () => {
  it.layer(serverLayer({ args: SITE_ARGS }))("site APIs and listener", (it) => {
    it.effect("commits a manifest and lists its files and link", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const made = yield* commitSite(server);
        assert.strictEqual(made.status, 201, JSON.stringify(made.body));
        assert.strictEqual(made.body["draft"]["kind"], "site");
        assert.strictEqual(made.body["fileCount"], 5);
        const id = String(made.body["draft"]["draftId"]);
        assert.match(
          String(made.body["siteUrl"]),
          new RegExp(`^http://127\\.0\\.0\\.1:${server.sitePort}/s/[^/]+/$`, "u"),
        );

        const files = yield* api(server, `/api/drafts/${id}/files`);
        assert.strictEqual(files.status, 200);
        assert.strictEqual(files.body["total"], 5);
        const paths = (files.body["files"] as ReadonlyArray<{ path: string }>).map((f) => f.path);
        assert.deepStrictEqual(paths.slice().sort(), Object.keys(SITE_FILES).sort());
        const page = yield* api(server, `/api/drafts/${id}/files?offset=1&limit=2`);
        assert.strictEqual((page.body["files"] as ReadonlyArray<unknown>).length, 2);
        assert.strictEqual((yield* api(server, `/api/drafts/${id}/files?limit=abc`)).status, 422);

        const link = yield* api(server, `/api/drafts/${id}/site-url`);
        assert.strictEqual(link.status, 200);
        const seconds = (Date.parse(String(link.body["expiresAt"])) - Date.now()) / 1000;
        assert.isAbove(seconds, 7100);
        assert.isAtMost(seconds, 7201);
      }),
    );

    it.effect("dedups a second commit of the same blobs", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const first = yield* commitSite(server, { "index.html": bytesOf("<p>same</p>") });
        const second = yield* commitSite(server, { "index.html": bytesOf("<p>same</p>") });
        assert.strictEqual(first.status, 201);
        assert.strictEqual(second.status, 201);
        assert.notStrictEqual(first.body["draft"]["draftId"], second.body["draft"]["draftId"]);
        const check = yield* api(server, "/api/blobs/check", {
          json: { blobs: [{ sha256: sha256(bytesOf("<p>same</p>")), sizeBytes: 11 }] },
        });
        assert.deepStrictEqual(check.body["missing"], []);
      }),
    );

    it.effect("refuses a bad manifest", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const absent = sha256(bytesOf("never stored"));
        const missing = yield* api(server, "/api/sites", {
          json: { files: [{ path: "index.html", sha256: absent }] },
        });
        assert.strictEqual(missing.status, 409);
        assert.strictEqual(missing.body["code"], "missing_blobs");
        assert.deepStrictEqual(missing.body["missingBlobs"], [absent]);

        const empty = yield* api(server, "/api/sites", { json: { files: [] } });
        assert.strictEqual(empty.status, 422);
        const shape = yield* api(server, "/api/sites", { json: { files: [{ path: 1 }] } });
        assert.strictEqual(shape.status, 422);

        for (const path of ["../escape.html", "/abs.html", "a//b.html", "a\\b.html", ""]) {
          const bad = yield* commitSite(server, { [path]: INDEX });
          assert.include([400, 422], bad.status, path);
        }
        const noEntry = yield* commitSite(server, { "readme.txt": bytesOf("hi") });
        assert.include([400, 422], noEntry.status, JSON.stringify(noEntry.body));
      }),
    );

    it.effect("serves an asset with the sandbox headers and no cookie", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const made = yield* commitSite(server);
        const prefix = prefixOf(String(made.body["siteUrl"]));

        const page = yield* siteGet(server, `${prefix}/`, { Cookie: "pressbed_session=abc" });
        assert.strictEqual(page.status, 200);
        assert.strictEqual(page.text, new TextDecoder().decode(INDEX));
        const csp = page.headers["content-security-policy"] ?? "";
        assert.strictEqual(
          csp,
          "sandbox allow-scripts allow-forms allow-pointer-lock allow-modals",
        );
        assert.notInclude(csp, "allow-same-origin");
        assert.strictEqual(page.headers["x-content-type-options"], "nosniff");
        assert.strictEqual(page.headers["referrer-policy"], "no-referrer");
        assert.strictEqual(page.headers["access-control-allow-origin"], "*");
        assert.strictEqual(page.headers["vary"], "Origin");
        assert.isUndefined(page.headers["set-cookie"]);
        assert.include(page.headers["content-type"] ?? "", "text/html");

        const icon = yield* siteGet(server, `${prefix}/icon.svg`);
        assert.strictEqual(icon.status, 200);
        assert.strictEqual(icon.headers["content-type"], "image/svg+xml");
        assert.strictEqual(icon.headers["content-security-policy"], csp);
        assert.strictEqual(icon.headers["x-content-type-options"], "nosniff");

        const module = yield* siteGet(server, `${prefix}/app.js`);
        assert.include(module.headers["content-type"] ?? "", "javascript");
        const nested = yield* siteGet(server, `${prefix}/docs/`);
        assert.strictEqual(nested.text, "<h1>docs</h1>");
        const bin = yield* siteGet(server, `${prefix}/data/blob.bin`);
        assert.strictEqual(bin.bytes.length, BINARY.length);

        const head = yield* send(server, `${prefix}/app.js`, {
          site: true,
          token: null,
          method: "HEAD",
        });
        assert.strictEqual(head.status, 200);
        assert.strictEqual(head.bytes.length, 0);
        assert.strictEqual(head.headers["content-length"], String(APP.length));

        const cached = yield* siteGet(server, `${prefix}/app.js`, {
          "If-None-Match": `"${sha256(APP)}"`,
        });
        assert.strictEqual(cached.status, 304);
        assert.isUndefined(cached.headers["set-cookie"]);
      }),
    );

    it.effect("answers a Range request with 206", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const made = yield* commitSite(server);
        const prefix = prefixOf(String(made.body["siteUrl"]));
        const slice = yield* siteGet(server, `${prefix}/data/blob.bin`, { Range: "bytes=10-19" });
        assert.strictEqual(slice.status, 206);
        assert.strictEqual(slice.headers["content-range"], `bytes 10-19/${BINARY.length}`);
        assert.deepStrictEqual([...slice.bytes], Array.from(BINARY.slice(10, 20)));
        assert.strictEqual(slice.headers["accept-ranges"], "bytes");
        const bad = yield* siteGet(server, `${prefix}/data/blob.bin`, { Range: "bytes=9999-" });
        assert.strictEqual(bad.status, 416);
        assert.strictEqual(bad.headers["content-range"], `bytes */${BINARY.length}`);
      }),
    );

    it.effect("answers preflight, redirects and refuses odd paths", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const made = yield* commitSite(server);
        const prefix = prefixOf(String(made.body["siteUrl"]));

        const bare = yield* siteGet(server, prefix);
        assert.strictEqual(bare.status, 302);
        assert.strictEqual(bare.headers["location"], `${prefix}/`);
        assert.strictEqual(
          bare.headers["content-security-policy"],
          "sandbox allow-scripts allow-forms allow-pointer-lock allow-modals",
        );
        assert.strictEqual(bare.headers["access-control-allow-origin"], "*");
        assert.strictEqual(bare.headers["vary"], "Origin");
        const preflight = yield* send(server, `${prefix}/app.js`, {
          site: true,
          token: null,
          method: "OPTIONS",
        });
        assert.strictEqual(preflight.status, 204);
        assert.strictEqual(preflight.headers["access-control-allow-origin"], "*");

        for (const rest of ["/%2e%2e/secret", "/a/..%2Fb", "/a%5Cb", "/%00", "/%zz"]) {
          const res = yield* siteGet(server, `${prefix}${rest}`);
          assert.include([400, 404], res.status, rest);
          assert.strictEqual(
            res.headers["content-security-policy"],
            "sandbox allow-scripts allow-forms allow-pointer-lock allow-modals",
            rest,
          );
          assert.strictEqual(res.headers["access-control-allow-origin"], "*", rest);
          assert.strictEqual(res.headers["vary"], "Origin", rest);
        }
        const missing = yield* siteGet(server, `${prefix}/missing.html`);
        assert.strictEqual(missing.status, 404);
        assert.strictEqual(
          missing.headers["content-security-policy"],
          "sandbox allow-scripts allow-forms allow-pointer-lock allow-modals",
        );
        assert.strictEqual(missing.headers["access-control-allow-origin"], "*");
        assert.strictEqual(missing.headers["vary"], "Origin");
        const post = yield* send(server, `${prefix}/app.js`, {
          site: true,
          token: null,
          method: "POST",
          body: "x",
        });
        assert.strictEqual(post.status, 405);
      }),
    );

    it.effect("answers 404 for every route outside the allowlist", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        assert.strictEqual((yield* siteGet(server, "/healthz")).status, 200);
        const paths = [
          "/",
          "/api/me",
          "/api/drafts",
          "/dashboard",
          "/connect",
          "/cli",
          "/mcp",
          "/auth/sign-in",
          "/d/abc",
          "/f/abc",
          "/s",
          "/s/",
          "/readyz",
        ];
        for (const path of paths) {
          const res = yield* siteGet(server, path, {
            Authorization: "Bearer contract-token-0123456789",
          });
          assert.strictEqual(res.status, 404, path);
          assert.isUndefined(res.headers["set-cookie"], path);
          assert.strictEqual(res.headers["referrer-policy"], "no-referrer", path);
        }
      }),
    );

    it.effect("refuses a forged, tampered or revoked link", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const made = yield* commitSite(server, { "index.html": bytesOf("<p>gone</p>") });
        const id = String(made.body["draft"]["draftId"]);
        const prefix = prefixOf(String(made.body["siteUrl"]));
        assert.strictEqual((yield* siteGet(server, `${prefix}/`)).status, 200);

        const flipped = `${prefix.slice(0, -1)}${prefix.endsWith("A") ? "B" : "A"}`;
        assert.strictEqual((yield* siteGet(server, `${flipped}/`)).status, 404);
        assert.strictEqual((yield* siteGet(server, "/s/x.y/")).status, 404);

        const trashed = yield* api(server, `/api/drafts/${id}/trash`, { json: {} });
        assert.strictEqual(trashed.status, 200, JSON.stringify(trashed.body));
        assert.strictEqual((yield* siteGet(server, `${prefix}/`)).status, 404);
      }),
    );

    it.effect("keeps a bare ref from serving bytes", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const privateSite = yield* commitSite(
          server,
          { "index.html": bytesOf("<p>p</p>") },
          { visibility: "private" },
        );
        const privateId = String(privateSite.body["draft"]["draftId"]);
        const denied = yield* siteGet(server, `/s/${privateId}/`);
        assert.strictEqual(denied.status, 403);
        assert.notInclude(denied.text, "<p>p</p>");
        assert.isUndefined(denied.headers["set-cookie"]);
        const unknown = yield* siteGet(server, "/s/no-such-ref/");
        assert.strictEqual(unknown.status, 403);

        const open = yield* commitSite(
          server,
          { "index.html": bytesOf("<p>l</p>") },
          {
            visibility: "link",
          },
        );
        assert.strictEqual(open.status, 201, JSON.stringify(open.body));
        const openId = String(open.body["draft"]["draftId"]);
        const hop = yield* siteGet(server, `/s/${openId}/index.html`);
        assert.strictEqual(hop.status, 302);
        assert.match(hop.headers["location"] ?? "", /^\/s\/[^/]+\.[^/]+\/index\.html$/u);
        const served = yield* siteGet(server, hop.headers["location"] ?? "");
        assert.strictEqual(served.text, "<p>l</p>");
      }),
    );

    it.effect("accepts a manifest and blob check batch larger than the 64 KiB control limit", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const stored = yield* storeBlob(server, INDEX);
        assert.strictEqual(stored.status, 200);
        const indexSha = sha256(INDEX);
        const checkSpecs = Array.from({ length: 1000 }, (_, i) => ({
          sha256: i === 0 ? indexSha : String(i).padStart(64, "0"),
          sizeBytes: i === 0 ? INDEX.length : i,
        }));
        const checked = yield* api(server, "/api/blobs/check", { json: { blobs: checkSpecs } });
        assert.strictEqual(checked.status, 200, JSON.stringify(checked.body));
        assert.deepStrictEqual(checked.body["present"], [indexSha]);

        const entries = [
          { path: "index.html", sha256: indexSha },
          ...Array.from({ length: 750 }, (_, i) => ({
            path: `pages/p-${String(i).padStart(4, "0")}.html`,
            sha256: indexSha,
          })),
        ];
        const committed = yield* api(server, "/api/sites", { json: { files: entries } });
        assert.strictEqual(committed.status, 201, JSON.stringify(committed.body));
        assert.strictEqual(committed.body["fileCount"], 751);
      }),
    );

    it.effect("preserves /f/<ref> through the bare-ref to sign-in redirect", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const made = yield* commitSite(
          server,
          { "index.html": bytesOf("<p>next</p>") },
          { visibility: "private" },
        );
        const id = String(made.body["draft"]["draftId"]);
        const bare = yield* siteGet(server, `/s/${id}/`, { Accept: "text/html" });
        assert.strictEqual(bare.status, 302);
        const fPath = new URL(bare.headers["location"] ?? "").pathname;
        assert.strictEqual(fPath, `/f/${id}`);
        const fHop = yield* send(server, fPath, { token: null, accept: "text/html" });
        assert.strictEqual(fHop.status, 302);
        const signInTarget = new URL(
          fHop.headers["location"] ?? "",
          `http://127.0.0.1:${server.port}`,
        );
        const signIn = yield* send(server, `${signInTarget.pathname}${signInTarget.search}`, {
          token: null,
          accept: "text/html",
        });
        assert.include(signIn.text, `name="next" value="/f/${id}"`);
      }),
    );

    it.effect("gives a site a /f/ link that opens, with no /share page", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const made = yield* commitSite(server);
        const draft = made.body["draft"];
        const id = String(draft["draftId"]);
        const open = `http://127.0.0.1:${server.port}/f/${draft["slug"] ?? id}`;
        assert.strictEqual(draft["publicUrl"], open);
        assert.strictEqual(draft["shareUrl"], open);

        const sharing = yield* api(server, `/api/drafts/${id}/sharing`);
        assert.strictEqual(sharing.status, 200, JSON.stringify(sharing.body));
        assert.strictEqual(sharing.body["publicUrl"], open);
        assert.strictEqual(sharing.body["shareUrl"], open);
        // The link the sheet copies opens: the bare path answers with the site hand-off.
        const hop = yield* send(server, new URL(open).pathname, { accept: "text/html" });
        assert.strictEqual(hop.status, 302);
        assert.strictEqual((yield* send(server, `${new URL(open).pathname}/share`)).status, 404);
      }),
    );

    it.effect("records a site open in the audit log, and a HEAD does not", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        // A public draft has no signed-in reader to record, so the site is private.
        const made = yield* commitSite(
          server,
          { "index.html": bytesOf("<p>seen</p>") },
          { visibility: "private" },
        );
        const id = String(made.body["draft"]["draftId"]);
        const views = () =>
          Effect.map(api(server, "/api/audit?event=draft.view&limit=200"), (res) =>
            (res.body["events"] as ReadonlyArray<Record<string, unknown>>).filter(
              (event) => event["targetId"] === id,
            ),
          );
        assert.strictEqual((yield* views()).length, 0);

        const head = yield* send(server, `/f/${id}`, { method: "HEAD", accept: "text/html" });
        assert.strictEqual(head.status, 302);
        assert.strictEqual((yield* views()).length, 0);

        const open = yield* send(server, `/f/${id}`, { accept: "text/html" });
        assert.strictEqual(open.status, 302);
        const seen = yield* views();
        assert.strictEqual(seen.length, 1, JSON.stringify(seen));
        assert.include(JSON.stringify(seen[0]), '"path":"site"');
      }),
    );

    it.effect("records a signed-in viewer open of a site in the audit log", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const made = yield* commitSite(
          server,
          { "index.html": bytesOf("<p>viewer</p>") },
          { visibility: "private" },
        );
        const id = String(made.body["draft"]["draftId"]);
        const key = yield* api(server, "/api/api-keys", { json: { name: "web-key", scope: "rw" } });
        const form = yield* send(server, "/dashboard", { accept: "text/html", token: null });
        const signed = yield* send(server, "/auth/sign-in", {
          method: "POST",
          accept: "text/html",
          token: null,
          body: new URLSearchParams({
            csrf: csrfOf(form.text),
            next: "/dashboard",
            token: String(key.body["token"]),
          }).toString(),
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Cookie: firstCookie(form),
          },
        });
        assert.strictEqual(signed.status, 303);
        const page = yield* send(server, `/f/${id}`, {
          accept: "text/html",
          token: null,
          headers: { Cookie: firstCookie(signed) },
        });
        assert.strictEqual(page.status, 200);
        assert.include(page.text, "pb-viewer");
        const audit = yield* api(server, "/api/audit?event=draft.view&limit=200");
        const seen = (audit.body["events"] as ReadonlyArray<Record<string, unknown>>).filter(
          (event) => event["targetId"] === id,
        );
        assert.strictEqual(seen.length, 1, JSON.stringify(seen));
        assert.include(JSON.stringify(seen[0]), '"path":"site"');
      }),
    );

    it.effect("fences a site from the page and public-share routes", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const made = yield* commitSite(server);
        const id = String(made.body["draft"]["draftId"]);
        const page = yield* send(server, `/d/${id}`, { accept: "text/html" });
        assert.strictEqual(page.status, 404);
        const raw = yield* send(server, `/f/${id}/raw`, { accept: "*/*" });
        assert.notStrictEqual(raw.status, 200);
        const share = yield* api(server, `/api/drafts/${id}/public-share`, { json: {} });
        assert.notInclude([200, 201], share.status);
      }),
    );

    it.effect("downloads a site as one ZIP of every file, and refuses a file draft", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const made = yield* commitSite(server);
        const id = String(made.body["draft"]["draftId"]);
        // The page and the CLI both aim at `/f/<ref>/archive`; `/raw` stays fenced off.
        const got = yield* send(server, `/f/${id}/archive`, { accept: "*/*" });
        assert.strictEqual(got.status, 200);
        assert.strictEqual(got.headers["content-type"], "application/zip");
        assert.include(got.headers["content-disposition"] ?? "", "attachment");
        assert.strictEqual(got.headers["content-length"], String(got.bytes.length));
        const entries = readZip(got.bytes);
        assert.deepStrictEqual(
          entries.map((entry) => entry.path).sort(),
          Object.keys(SITE_FILES).sort(),
        );
        for (const entry of entries) {
          const want = SITE_FILES[entry.path] ?? new Uint8Array();
          assert.deepStrictEqual(Array.from(entry.data), Array.from(want), entry.path);
          assert.strictEqual(entry.crc, crc32(want), `${entry.path} crc`);
        }
        const head = yield* send(server, `/f/${id}/archive`, { method: "HEAD", accept: "*/*" });
        assert.strictEqual(head.status, 200);
        assert.strictEqual(head.headers["content-length"], String(got.bytes.length));

        const data = bytesOf("plain file");
        yield* storeBlob(server, data);
        const file = yield* api(server, "/api/files", {
          json: { sha256: sha256(data), filename: "a.txt", mimeType: "text/plain" },
        });
        const fileId = String(file.body["draft"]["draftId"]);
        assert.strictEqual((yield* send(server, `/f/${fileId}/archive`)).status, 404);
      }),
    );

    it.effect("rejects a site route for a file draft", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const data = bytesOf("plain file");
        yield* storeBlob(server, data);
        const made = yield* api(server, "/api/files", {
          json: { sha256: sha256(data), filename: "a.txt", mimeType: "text/plain" },
        });
        const id = String(made.body["draft"]["draftId"]);
        assert.strictEqual((yield* api(server, `/api/drafts/${id}/files`)).status, 422);
        assert.strictEqual((yield* api(server, `/api/drafts/${id}/site-url`)).status, 422);
      }),
    );
  });

  it.layer(serverLayer())("without a site listener", (it) => {
    it.effect("commits a site and has no site link", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const made = yield* commitSite(server, { "index.html": bytesOf("<p>x</p>") });
        assert.strictEqual(made.status, 201);
        assert.isUndefined(made.body["siteUrl"]);
        const id = String(made.body["draft"]["draftId"]);
        assert.strictEqual((yield* api(server, `/api/drafts/${id}/site-url`)).status, 404);
      }),
    );
  });

  it.layer(
    serverLayer({
      args: [
        ...SITE_ARGS.slice(0, 5),
        "http://localhost:{sitePort}",
        "--site-sandbox-mode",
        "separate-host",
        "--base-url",
        "http://127.0.0.1:1",
        "--trust-tailscale-identity",
        "--tailscale-viewer",
      ],
    }),
  )("separate-host mode", (it) => {
    it.effect("leaves the sandbox directive out and never trusts ambient Tailscale headers", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const made = yield* commitSite(
          server,
          { "index.html": bytesOf("<p>s</p>") },
          { visibility: "private" },
        );
        const id = String(made.body["draft"]["draftId"]);
        const prefix = prefixOf(String(made.body["siteUrl"]));
        const page = yield* siteGet(server, `${prefix}/`);
        assert.strictEqual(page.status, 200);
        assert.isUndefined(page.headers["content-security-policy"]);
        assert.strictEqual(page.headers["x-content-type-options"], "nosniff");
        assert.strictEqual(page.headers["referrer-policy"], "no-referrer");
        assert.isUndefined(page.headers["set-cookie"]);

        // Even with Tailscale viewer headers present, a bare ref on the site origin must not mint
        // a capability redirect for a private site (otherwise another site on the same host could
        // fetch `/s/<private-id>/` and steal its contents).
        const ambientFetch = yield* siteGet(server, `/s/${id}/`, {
          "Tailscale-User-Login": "viewer@example.test",
          Accept: "*/*",
        });
        assert.strictEqual(ambientFetch.status, 403);
        const ambientHtml = yield* siteGet(server, `/s/${id}/`, {
          "Tailscale-User-Login": "viewer@example.test",
          Accept: "text/html",
        });
        assert.strictEqual(ambientHtml.status, 302);
        assert.strictEqual(ambientHtml.headers["location"], `http://127.0.0.1:1/f/${id}`);
      }),
    );
  });
});

describe("site listener flags", { timeout: 30_000 }, () => {
  const refused = (args: ReadonlyArray<string>, text: string) =>
    Effect.gen(function* () {
      const error = yield* Effect.scoped(startServer({ args })).pipe(Effect.flip);
      // oxlint-disable-next-line executor/no-unknown-error-message -- `error` is the typed StartError
      assert.include(error.message, text);
    });

  it.effect("needs the host and the port together", () =>
    refused(["--site-host", "127.0.0.1"], "--site-host and --site-port must be supplied together"),
  );

  it.effect("keeps the site listener off the primary listener", () =>
    refused(
      ["--site-host", "127.0.0.1", "--site-port", "{sitePort}", "--port", "{sitePort}"],
      "site listener must differ",
    ),
  );

  it.effect("wants a different host for the separate-host mode", () =>
    refused(
      [
        "--base-url",
        "https://pressbed.example.test",
        "--site-base-url",
        "https://pressbed.example.test",
        "--site-sandbox-mode",
        "separate-host",
      ],
      "separate-host",
    ),
  );

  it.effect("refuses a site base URL with a path or credentials", () =>
    refused(["--site-base-url", "https://user:pw@sites.example.test/x"], "--site-base-url"),
  );

  it.layer(
    serverLayer({
      args: [
        ...SITE_ARGS,
        "--base-url",
        "https://pressbed.example.test",
        "--site-base-url",
        "https://sites.example.test",
      ],
    }),
  )("a site on its own host", (it) => {
    it.effect("defaults to the separate-host mode", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const made = yield* commitSite(server, { "index.html": bytesOf("<p>h</p>") });
        assert.match(String(made.body["siteUrl"]), /^https:\/\/sites\.example\.test\/s\//u);
        const prefix = prefixOf(String(made.body["siteUrl"]));
        const page = yield* siteGet(server, `${prefix}/`);
        assert.strictEqual(page.status, 200);
        assert.isUndefined(page.headers["content-security-policy"]);
      }),
    );
  });
});

describe("session cookie hardening", () => {
  const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();
  const FORM = { "Content-Type": "application/x-www-form-urlencoded" };

  /** Sign in with the bootstrap token; every `Set-Cookie` line of the reply. */
  const signIn = (server: Running) =>
    Effect.gen(function* () {
      const page = yield* send(server, "/dashboard", { accept: "text/html", token: null });
      const res = yield* send(server, "/auth/sign-in", {
        method: "POST",
        accept: "text/html",
        token: null,
        body: form({
          csrf: csrfOf(page.text),
          next: "/dashboard",
          token: "contract-token-0123456789",
        }),
        headers: { ...FORM, Cookie: firstCookie(page) },
      });
      assert.strictEqual(res.status, 303);
      return res.headers["set-cookie"] ?? "";
    });

  const sessionPair = (setCookie: string, name: string): string =>
    setCookie
      .split(/, (?=[A-Za-z_-]+=)/u)
      .map((line) => line.split(";")[0] ?? "")
      .find((pair) => pair.startsWith(`${name}=`) && pair.length > name.length + 1) ?? "";

  it.layer(serverLayer())("an http control origin", (it) => {
    it.effect("uses the plain name and rejects a duplicate or poisoned cookie", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const set = yield* signIn(server);
        assert.notInclude(set, "__Host-pressbed_session=ey");
        const own = sessionPair(set, "pressbed_session");
        assert.notStrictEqual(own, "");
        // The signed-in dashboard carries the app root; the sign-in page does not.
        const signedIn = (cookie: string) =>
          Effect.map(
            send(server, "/dashboard", {
              accept: "text/html",
              token: null,
              headers: { Cookie: cookie },
            }),
            (res) => res.text.includes('id="pb-app"'),
          );
        assert.isTrue(yield* signedIn(own));
        // The same value twice is still one session.
        assert.isTrue(yield* signedIn(`${own}; ${own}`));
        // A second, different value is a planted cookie: the session is refused.
        assert.isFalse(yield* signedIn(`${own}; ${PLANTED}`));
        assert.isFalse(yield* signedIn(`${PLANTED}; ${own}`));
        assert.isFalse(yield* signedIn(`__Host-${PLANTED}; ${own}`));
        // Split across multiple Cookie header lines: still refused, while a valid cookie in a
        // second header line works on its own.
        const splitPoisoned = yield* rawRequest(
          server.port,
          `GET /dashboard HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nAccept: text/html\r\nCookie: ${own}\r\nCookie: ${PLANTED}\r\nConnection: close\r\n\r\n`,
        );
        assert.notInclude(splitPoisoned, 'id="pb-app"');
        const secondLineValid = yield* rawRequest(
          server.port,
          `GET /dashboard HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nAccept: text/html\r\nCookie: other=1\r\nCookie: ${own}\r\nConnection: close\r\n\r\n`,
        );
        assert.include(secondLineValid, 'id="pb-app"');
      }),
    );
  });

  it.layer(serverLayer({ args: ["--base-url", "https://pressbed.example.test"] }))(
    "an https control origin with no path prefix",
    (it) => {
      it.effect("sets the __Host- cookie and expires the plain name", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const set = yield* signIn(server);
          assert.include(set, "__Host-pressbed_session=");
          assert.include(set, "pressbed_session=;");
          assert.notInclude(set, "Domain=");
        }),
      );
    },
  );

  it.layer(serverLayer({ args: ["--base-url", "https://pressbed.example.test/docs"] }))(
    "an https control origin with a path prefix",
    (it) => {
      it.effect("keeps the plain name, because __Host- needs Path=/", () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const set = yield* signIn(server);
          assert.notInclude(set, "__Host-pressbed_session=");
          assert.notStrictEqual(sessionPair(set, "pressbed_session"), "");
        }),
      );
    },
  );
});
