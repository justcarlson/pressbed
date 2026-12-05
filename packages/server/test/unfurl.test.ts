/**
 * Real-server black-box unfurl round-trip matrix (Wave 2 / Issue #127):
 * - Copied `shareUrl` (`/d/<ref>/share`), canonical `/d/<ref>`, and versioned `/d/<id>/v/<n>`
 *   unfurl with canonical OG/Twitter meta tags and a valid 1200x630 `og:image` PNG.
 * - Both owner and external Tailscale guest access with passive `Tailscale-User-Login` only
 *   (`token: null`, no Bearer header), plus rejection of ungranted strangers.
 * - `HEAD` on HTML routes and `preview.png` returns accurate `Content-Length` matching `GET`
 *   with an empty body.
 * - Stored-byte SHA-256 headers match stored bytes across HTML routes while `/raw`, `/content`,
 *   `?verify`, `?chrome=0`, Bearer, and CLI User-Agent bypasses remain byte-identical.
 * - `/d/<ref>/share/` normalizes to `/d/<ref>/share` with a 302 redirect.
 */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { api, csrfOf, firstCookie, send, Server, serverLayer, TOKEN } from "./support/blackbox.ts";
import type { ApiRes, Req, Running } from "./support/blackbox.ts";

const VIEWPORT = '<meta name="viewport" content="width=device-width, initial-scale=1">';
const OWNER_LOGIN = "owner@example.com";
const GUEST_LOGIN = "guest@external.example";
const STRANGER_LOGIN = "stranger@external.example";

const POLICY = JSON.stringify({
  legacy_workspace: "owner",
  default_workspace: "collab",
  rules: [{ match: { email: "zach@example.test" }, workspaces: { collab: "editor" } }],
});

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const sha256 = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

const decodeHtmlEntities = (value: string): string =>
  value
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");

/** Parse `<meta property="..." content="...">` and `<meta name="..." content="...">` tags. */
const parseMetaTags = (html: string): ReadonlyMap<string, string> => {
  const tags = new Map<string, string>();
  const metaRe = /<meta\b([^>]*)>/giu;
  const attrRe = /([a-zA-Z0-9:-]+)\s*=\s*"([^"]*)"/gu;
  for (const match of html.matchAll(metaRe)) {
    const attrs = new Map<string, string>();
    for (const attr of (match[1] ?? "").matchAll(attrRe)) {
      const name = (attr[1] ?? "").toLowerCase();
      attrs.set(name, decodeHtmlEntities(attr[2] ?? ""));
    }
    const key = attrs.get("property") ?? attrs.get("name");
    const content = attrs.get("content");
    if (key !== undefined && content !== undefined) {
      tags.set(key, content);
    }
  }
  return tags;
};

/** Assert PNG magic bytes and IHDR width=1200, height=630. */
const assertPng1200x630 = (bytes: Uint8Array, label: string): void => {
  assert.isAtLeast(bytes.length, 24, `${label}: too short for PNG header`);
  assert.deepStrictEqual(bytes.subarray(0, 8), PNG_MAGIC, `${label}: invalid PNG signature`);
  const ihdr = new TextDecoder().decode(bytes.subarray(12, 16));
  assert.strictEqual(ihdr, "IHDR", `${label}: missing IHDR chunk`);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.strictEqual(view.getUint32(16, false), 1200, `${label}: PNG width`);
  assert.strictEqual(view.getUint32(20, false), 630, `${label}: PNG height`);
};

const upload = (server: Running, payload: Readonly<Record<string, unknown>>, req: Req = {}) =>
  api(server, "/api/uploads", { json: payload, ...req });

const created = (res: ApiRes): ApiRes => {
  assert.isTrue(
    [200, 201].includes(res.status),
    `upload answered ${res.status}: ${JSON.stringify(res.body)}`,
  );
  return res;
};

const passive = (server: Running, path: string, login: string, req: Req = {}) =>
  send(server, path, {
    accept: "text/html",
    token: null,
    proxy: true,
    ...req,
    headers: {
      "Tailscale-User-Login": login,
      ...req.headers,
    },
  });

describe("black-box unfurl round-trip", () => {
  it.layer(
    serverLayer({
      files: { "policy.json": POLICY },
      args: [
        "--trust-tailscale-identity",
        "--tailscale-viewer",
        "--owner-login",
        OWNER_LOGIN,
        "--auth-modes",
        "api_key,tailscale",
        "--viewer-auth-mode",
        "session",
        "--rbac-policy-file",
        "{dir}/policy.json",
      ],
    }),
  )("passive Tailscale server", (it) => {
    it.effect(
      "unfurls copied shareUrl, /d/<ref>, and /d/<id>/v/<n> with a 1200x630 PNG for owner and external guest",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const docV1 =
            "<!doctype html><html><head>" +
            VIEWPORT +
            '<meta property="og:title" content="Spoofed V1">' +
            "<title>Launch Brief v1</title></head><body><p>Version one body</p></body></html>";
          const docV2 =
            "<!doctype html><html><head>" +
            VIEWPORT +
            '<meta property="og:title" content="Spoofed V2">' +
            "<title>Launch Brief v2</title></head><body><p>Version two body</p></body></html>";

          const first = created(
            yield* upload(server, {
              html: docV1,
              slug: "unfurl-roundtrip",
              visibility: "private",
              description: "Milestones & risks",
            }),
          ).body;
          const draftId = String(first["draftId"]);

          created(
            yield* upload(server, {
              draftId,
              html: docV2,
              description: "Milestones & risks",
            }),
          );

          // Grant external guest (not in policy.json -> policyMatched=false) viewer access.
          const granted = yield* api(server, `/api/drafts/${draftId}/sharing/grants`, {
            json: { type: "email", value: GUEST_LOGIN, role: "viewer" },
          });
          assert.strictEqual(granted.status, 200);

          const shareUrl = String(granted.body["shareUrl"]);
          const publicUrl = String(granted.body["publicUrl"]);
          assert.strictEqual(shareUrl, `${publicUrl}/share`);
          assert.isString(granted.body["copyNote"]);
          assert.isAbove(String(granted.body["copyNote"]).length, 0);

          // Sign in as owner and verify the live Draft Detail and Share pages render the /share URL.
          const loginPage = yield* send(server, "/auth/sign-in", {
            accept: "text/html",
            token: null,
          });
          const signedIn = yield* send(server, "/auth/sign-in", {
            method: "POST",
            accept: "text/html",
            token: null,
            body: new URLSearchParams({
              csrf: csrfOf(loginPage.text),
              next: "/dashboard",
              token: TOKEN,
            }).toString(),
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              Cookie: firstCookie(loginPage),
            },
          });
          assert.strictEqual(signedIn.status, 303);
          const ownerCookie = firstCookie(signedIn);
          for (const uiPath of [
            `/dashboard/drafts/${draftId}`,
            `/dashboard/drafts/${draftId}/share`,
          ]) {
            const uiRes = yield* send(server, uiPath, {
              accept: "text/html",
              token: null,
              headers: { Cookie: ownerCookie },
            });
            assert.strictEqual(uiRes.status, 200, uiPath);
            assert.include(uiRes.text, `value="${shareUrl}"`, uiPath);
            assert.notInclude(uiRes.text, `value="${publicUrl}"`, uiPath);
          }

          const copiedPath = new URL(shareUrl).pathname;
          assert.strictEqual(copiedPath, "/d/unfurl-roundtrip/share");

          const base = `http://127.0.0.1:${server.port}`;
          const routes = [
            {
              label: "copied shareUrl",
              path: copiedPath,
              expectedUrl: `${base}/d/unfurl-roundtrip/share`,
              expectedTitle: "Launch Brief v2",
              expectedVersion: 2,
              storedDoc: docV2,
            },
            {
              label: "canonical /d/<ref>",
              path: "/d/unfurl-roundtrip",
              expectedUrl: `${base}/d/unfurl-roundtrip`,
              expectedTitle: "Launch Brief v2",
              expectedVersion: 2,
              storedDoc: docV2,
            },
            {
              label: "versioned /d/<id>/v/1",
              path: `/d/${draftId}/v/1`,
              expectedUrl: `${base}/d/${draftId}/v/1`,
              expectedTitle: "Launch Brief v1",
              expectedVersion: 1,
              storedDoc: docV1,
            },
          ] as const;

          const callers = [
            { label: "owner", login: OWNER_LOGIN, expectsChrome: true },
            { label: "external guest", login: GUEST_LOGIN, expectsChrome: false },
          ] as const;

          for (const caller of callers) {
            for (const route of routes) {
              const ctx = `${caller.label} ${route.label}`;
              const res = yield* passive(server, route.path, caller.login);
              assert.strictEqual(res.status, 200, ctx);
              assert.strictEqual(res.headers["cache-control"], "private, no-store", ctx);
              assert.include(res.headers["vary"] ?? "", "Tailscale-User-Login", ctx);

              if (caller.expectsChrome) {
                assert.include(res.text, "<tailplan-bar>", ctx);
              } else {
                assert.notInclude(res.text, "<tailplan-bar>", ctx);
              }

              // Stored-byte SHA-256 header matches original stored bytes, not injected HTML.
              const storedSha = sha256(route.storedDoc);
              assert.strictEqual(res.headers["pressbed-content-sha256"], storedSha, ctx);
              assert.strictEqual(res.headers["x-tailplan-content-sha256"], storedSha, ctx);
              assert.notStrictEqual(sha256(res.bytes), storedSha, ctx);

              // Parse OG/Twitter tags from served HTML.
              const meta = parseMetaTags(res.text);
              const expectedImage = `${base}/d/${draftId}/v/${route.expectedVersion}/preview.png?card=pressbed-v2`;
              assert.strictEqual(meta.get("og:title"), route.expectedTitle, ctx);
              assert.strictEqual(meta.get("og:url"), route.expectedUrl, ctx);
              assert.strictEqual(meta.get("og:image"), expectedImage, ctx);
              assert.strictEqual(meta.get("og:image:width"), "1200", ctx);
              assert.strictEqual(meta.get("og:image:height"), "630", ctx);
              assert.strictEqual(meta.get("og:description"), "Milestones & risks", ctx);
              assert.strictEqual(meta.get("twitter:card"), "summary_large_image", ctx);
              assert.strictEqual(meta.get("twitter:title"), route.expectedTitle, ctx);
              assert.strictEqual(meta.get("twitter:image"), expectedImage, ctx);
              assert.strictEqual(meta.get("twitter:description"), "Milestones & risks", ctx);
              assert.notInclude(res.text, "Spoofed", ctx);

              // Fetch the og:image URL with the same passive Tailscale caller (token: null).
              const imageUrl = new URL(meta.get("og:image") ?? "");
              const imagePath = `${imageUrl.pathname}${imageUrl.search}`;
              const img = yield* passive(server, imagePath, caller.login, {
                accept: "image/png",
              });
              assert.strictEqual(img.status, 200, `${ctx} og:image`);
              assert.strictEqual(img.headers["content-type"], "image/png", `${ctx} og:image`);
              assert.strictEqual(
                img.headers["content-length"],
                String(img.bytes.length),
                `${ctx} og:image Content-Length`,
              );
              assertPng1200x630(img.bytes, `${ctx} og:image`);
            }
          }

          // Ungranted external stranger is rejected on HTML and preview.png.
          for (const path of [
            copiedPath,
            "/d/unfurl-roundtrip",
            `/d/${draftId}/v/1`,
            `/d/${draftId}/v/2/preview.png`,
          ]) {
            const denied = yield* passive(server, path, STRANGER_LOGIN);
            assert.strictEqual(denied.status, 404, `stranger ${path}`);
          }
        }),
    );

    it.effect(
      "returns accurate HEAD Content-Length matching GET with an empty body on HTML and preview.png",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const doc =
            `<!doctype html><html><head>${VIEWPORT}` +
            "<title>HEAD Parity</title></head><body><p>Body with unicode — ✓</p></body></html>";
          const expectedSha = sha256(doc);
          const draftId = String(
            created(
              yield* upload(server, {
                html: doc,
                slug: "head-parity",
                visibility: "private",
                description: "HEAD content length check",
              }),
            ).body["draftId"],
          );
          const granted = yield* api(server, `/api/drafts/${draftId}/sharing/grants`, {
            json: { type: "email", value: GUEST_LOGIN, role: "viewer" },
          });
          assert.strictEqual(granted.status, 200);

          const targets = [
            { path: "/d/head-parity", accept: "text/html", isHtml: true },
            { path: "/d/head-parity/share", accept: "text/html", isHtml: true },
            { path: `/d/${draftId}/v/1`, accept: "text/html", isHtml: true },
            { path: `/d/${draftId}/v/1/preview.png`, accept: "image/png", isHtml: false },
          ] as const;

          for (const login of [OWNER_LOGIN, GUEST_LOGIN]) {
            for (const target of targets) {
              const ctx = `${login} ${target.path}`;
              const getRes = yield* passive(server, target.path, login, { accept: target.accept });
              const headRes = yield* passive(server, target.path, login, {
                method: "HEAD",
                accept: target.accept,
              });
              assert.strictEqual(getRes.status, 200, `${ctx} GET`);
              assert.strictEqual(headRes.status, 200, `${ctx} HEAD`);
              assert.strictEqual(headRes.bytes.length, 0, `${ctx} HEAD body empty`);
              assert.isAbove(getRes.bytes.length, 0, `${ctx} GET body non-empty`);
              assert.strictEqual(
                headRes.headers["content-length"],
                String(getRes.bytes.length),
                `${ctx} HEAD Content-Length`,
              );
              if (target.isHtml) {
                assert.strictEqual(
                  headRes.headers["pressbed-content-sha256"],
                  expectedSha,
                  `${ctx} HEAD SHA-256`,
                );
              }
            }
          }
        }),
    );

    it.effect(
      "keeps /raw, /content, ?verify, ?chrome=0, Bearer, and CLI User-Agent byte-identical to stored bytes",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const doc =
            "<!doctype html><html><head>" +
            VIEWPORT +
            '<meta property="og:title" content="Author Original">' +
            "<title>Exact Stored Bytes</title></head><body><p>Payload ✓</p></body></html>";
          const storedBytes = new TextEncoder().encode(doc);
          const expectedSha = sha256(storedBytes);
          const draftId = String(
            created(
              yield* upload(server, {
                html: doc,
                slug: "exact-bypasses",
                visibility: "private",
                description: "Must not inject on bypass routes",
              }),
            ).body["draftId"],
          );
          const granted = yield* api(server, `/api/drafts/${draftId}/sharing/grants`, {
            json: { type: "email", value: GUEST_LOGIN, role: "viewer" },
          });
          assert.strictEqual(granted.status, 200);

          const cases: ReadonlyArray<{
            readonly label: string;
            readonly path: string;
            readonly login: string;
            readonly req?: Req;
          }> = [
            { label: "/raw (guest)", path: "/d/exact-bypasses/raw", login: GUEST_LOGIN },
            { label: "/content (guest)", path: "/d/exact-bypasses/content", login: GUEST_LOGIN },
            { label: "?verify (owner)", path: "/d/exact-bypasses?verify", login: OWNER_LOGIN },
            { label: "?chrome=0 (owner)", path: "/d/exact-bypasses?chrome=0", login: OWNER_LOGIN },
            {
              label: "Bearer Authorization",
              path: "/d/exact-bypasses",
              login: OWNER_LOGIN,
              req: { token: TOKEN },
            },
            {
              label: "pressbed CLI User-Agent",
              path: "/d/exact-bypasses",
              login: OWNER_LOGIN,
              req: { headers: { "User-Agent": "pressbed/0.6.0" } },
            },
            {
              label: "tailplan CLI User-Agent",
              path: "/d/exact-bypasses",
              login: GUEST_LOGIN,
              req: { headers: { "User-Agent": "tailplan/0.5.0" } },
            },
          ];

          for (const item of cases) {
            const res = yield* passive(server, item.path, item.login, item.req);
            assert.strictEqual(res.status, 200, item.label);
            assert.deepStrictEqual(new Uint8Array(res.bytes), storedBytes, item.label);
            assert.strictEqual(res.headers["pressbed-content-sha256"], expectedSha, item.label);
          }
        }),
    );

    it.effect("redirects /d/<ref>/share/ to /d/<ref>/share with 302 for passive callers", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const draftId = String(
          created(
            yield* upload(server, {
              html: `<!doctype html><html><head>${VIEWPORT}<title>Slash Redirect</title></head><body><p>Body</p></body></html>`,
              slug: "trailing-slash",
              visibility: "private",
            }),
          ).body["draftId"],
        );
        const granted = yield* api(server, `/api/drafts/${draftId}/sharing/grants`, {
          json: { type: "email", value: GUEST_LOGIN, role: "viewer" },
        });
        assert.strictEqual(granted.status, 200);

        for (const login of [OWNER_LOGIN, GUEST_LOGIN]) {
          const slugRedirect = yield* passive(server, "/d/trailing-slash/share/", login);
          assert.strictEqual(slugRedirect.status, 302, `${login} slug`);
          assert.strictEqual(
            slugRedirect.headers["location"],
            "/d/trailing-slash/share",
            `${login} slug location`,
          );

          const versionRedirect = yield* passive(server, `/d/${draftId}/v/1/share/`, login);
          assert.strictEqual(versionRedirect.status, 302, `${login} version`);
          assert.strictEqual(
            versionRedirect.headers["location"],
            `/d/${draftId}/v/1/share`,
            `${login} version location`,
          );
        }
      }),
    );
  });
});
