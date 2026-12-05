/**
 * Wave 1 share-card contract tests: canonical OG/Twitter injection on `/d/<ref>` and `/share`,
 * stored-byte SHA-256 header invariant, byte-exact CLI/raw bypasses, `pressbed-chrome: off`
 * interaction, `/share/` 302 redirects, multi-page `og:url`, and bounded `PreviewCard` caching.
 */
import { assert, describe, it } from "@effect/vitest";
import { PreviewPng } from "@pressbed/core";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { PreviewCard } from "../src/http/preview-card.ts";
import { api, csrfOf, firstCookie, send, Server, serverLayer, TOKEN } from "./support/blackbox.ts";
import type { ApiRes, Req, Running } from "./support/blackbox.ts";

const VIEWPORT = '<meta name="viewport" content="width=device-width, initial-scale=1">';

const sha256 = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

const view = (server: Running, path: string, req: Req = {}) =>
  send(server, path, { accept: "text/html", token: null, ...req });

const upload = (server: Running, payload: Readonly<Record<string, unknown>>, req: Req = {}) =>
  api(server, "/api/uploads", { json: payload, ...req });

const created = (res: ApiRes): ApiRes => {
  assert.isTrue(
    [200, 201].includes(res.status),
    `upload answered ${res.status}: ${JSON.stringify(res.body)}`,
  );
  return res;
};

describe("PreviewCard service", () => {
  it.effect(
    "caches classic 1200x630 PNGs by (title, host, rendererVersion) with bounded capacity",
    () =>
      Effect.gen(function* () {
        const rendered: Array<string> = [];
        const service = yield* PreviewCard.make({
          capacity: 2,
          render: (title, host) => {
            rendered.push(`${title}@${host}`);
            return PreviewPng.previewPng(title, host);
          },
        });
        const first = yield* service.render("Alpha", "pressbed.test");
        const second = yield* service.render("Alpha", "pressbed.test");
        assert.deepStrictEqual(first, PreviewPng.previewPng("Alpha", "pressbed.test"));
        assert.strictEqual(first, second);
        assert.strictEqual(rendered.length, 1);

        // Different rendererVersion gets its own cache entry.
        const v2 = yield* service.render("Alpha", "pressbed.test", "next-v2");
        assert.deepStrictEqual(v2, first);
        assert.strictEqual(rendered.length, 2);

        // Adding a third distinct key exceeds capacity=2 and evicts an older entry.
        const beta = yield* service.render("Beta", "other.test");
        assert.deepStrictEqual(beta, PreviewPng.previewPng("Beta", "other.test"));
        assert.notStrictEqual(sha256(beta), sha256(first));
        assert.strictEqual(rendered.length, 3);

        // Re-requesting the evicted key triggers a fresh render.
        const reRendered = yield* service.render("Alpha", "pressbed.test");
        assert.deepStrictEqual(reRendered, first);
        assert.strictEqual(rendered.length, 4);
      }),
  );
});

describe("canonical share cards and headers", () => {
  it.layer(serverLayer())("plain server", (it) => {
    it.effect(
      "injects canonical OG/Twitter tags, strips spoofed tags, emits conditional descriptions, and hashes stored bytes",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const doc =
            "<!doctype html><html><head>" +
            VIEWPORT +
            '<meta property="og:title" content="Spoofed Card">' +
            '<meta name="twitter:image" content="relative-broken.png">' +
            "<title>Roadmap</title></head><body><p>Hello world</p></body></html>";
          const expectedSha = sha256(doc);
          const withDesc = created(
            yield* upload(server, {
              html: doc,
              slug: "roadmap-og",
              description: "Quarterly plan & milestones",
            }),
          ).body;
          const draftId = String(withDesc["draftId"]);
          const base = `http://127.0.0.1:${server.port}`;

          for (const [path, expectedUrl] of [
            ["/d/roadmap-og", `${base}/d/roadmap-og`],
            [`/d/${draftId}/v/1`, `${base}/d/${draftId}/v/1`],
            ["/d/roadmap-og/share", `${base}/d/roadmap-og/share`],
            [`/d/${draftId}/v/1/share`, `${base}/d/${draftId}/v/1/share`],
          ] as const) {
            const res = yield* view(server, path);
            assert.strictEqual(res.status, 200, path);
            assert.notInclude(res.text, "Spoofed Card", path);
            assert.notInclude(res.text, "relative-broken.png", path);
            assert.include(res.text, '<meta property="og:title" content="Roadmap">', path);
            assert.include(res.text, `<meta property="og:url" content="${expectedUrl}">`, path);
            assert.include(
              res.text,
              `<meta property="og:image" content="${base}/d/${draftId}/v/1/preview.png">`,
              path,
            );
            assert.include(
              res.text,
              '<meta property="og:description" content="Quarterly plan &amp; milestones">',
              path,
            );
            assert.include(
              res.text,
              '<meta name="twitter:description" content="Quarterly plan &amp; milestones">',
              path,
            );
            assert.strictEqual(res.headers["pressbed-content-sha256"], expectedSha, path);
            assert.strictEqual(res.headers["x-tailplan-content-sha256"], expectedSha, path);
            assert.notStrictEqual(sha256(res.bytes), expectedSha, path);
            assert.strictEqual(res.headers["cache-control"], "private, no-store", path);
            assert.strictEqual(
              res.headers["vary"],
              "Cookie, Authorization, Tailscale-User-Login",
              path,
            );
          }

          // Without a draft description, og:description and twitter:description stay absent.
          const noDesc = created(
            yield* upload(server, {
              html: `<!doctype html><html><head>${VIEWPORT}<title>No Desc</title></head><body><p>Body</p></body></html>`,
              slug: "no-desc-og",
            }),
          ).body;
          const plainView = yield* view(server, `/d/${String(noDesc["slug"])}`);
          assert.strictEqual(plainView.status, 200);
          assert.include(plainView.text, '<meta property="og:title" content="No Desc">');
          assert.notInclude(plainView.text, "og:description");
          assert.notInclude(plainView.text, "twitter:description");

          // preview.png returns 1200x630 PNG with private, no-store and Vary headers.
          const png = yield* send(server, `/d/${draftId}/v/1/preview.png`, {
            accept: "image/png",
            token: null,
          });
          assert.strictEqual(png.status, 200);
          assert.strictEqual(png.headers["content-type"], "image/png");
          assert.strictEqual(png.headers["cache-control"], "private, no-store");
          assert.strictEqual(png.headers["vary"], "Cookie, Authorization, Tailscale-User-Login");
          assert.deepStrictEqual(
            new Uint8Array(png.bytes),
            PreviewPng.previewPng("Roadmap", "127.0.0.1"),
          );
        }),
    );

    it.effect(
      "keeps /raw, /content, ?verify, ?chrome=0, Bearer, and CLI user-agents byte-exact",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const doc =
            "<!doctype html><html><head>" +
            VIEWPORT +
            '<meta property="og:title" content="Author Original">' +
            "<title>Bypass Check</title></head><body><p>Exact bytes</p></body></html>";
          const expectedSha = sha256(doc);
          const made = created(
            yield* upload(server, {
              html: doc,
              slug: "bypass-exact",
              description: "Should not appear on bypass",
            }),
          ).body;
          const ref = String(made["slug"]);

          const cases: ReadonlyArray<readonly [string, string, Req]> = [
            ["/raw", `/d/${ref}/raw`, {}],
            ["/content", `/d/${ref}/content`, {}],
            ["?verify", `/d/${ref}?verify`, {}],
            ["?chrome=0", `/d/${ref}?chrome=0`, {}],
            ["Bearer", `/d/${ref}`, { token: TOKEN }],
            ["pressbed CLI UA", `/d/${ref}`, { headers: { "User-Agent": "pressbed/0.6.0" } }],
            ["tailplan CLI UA", `/d/${ref}`, { headers: { "User-Agent": "tailplan/0.5.0" } }],
          ];
          for (const [label, path, req] of cases) {
            const res = yield* view(server, path, req);
            assert.strictEqual(res.status, 200, label);
            assert.strictEqual(res.text, doc, label);
            assert.strictEqual(res.headers["pressbed-content-sha256"], expectedSha, label);
          }
        }),
    );

    it.effect("redirects /share/ with a trailing slash to /share with 302", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const made = created(
          yield* upload(server, {
            html: `<!doctype html><html><head>${VIEWPORT}<title>Slash</title></head><body><p>Hi</p></body></html>`,
            slug: "share-slash",
          }),
        ).body;
        const draftId = String(made["draftId"]);

        const unversioned = yield* view(server, "/d/share-slash/share/");
        assert.strictEqual(unversioned.status, 302);
        assert.strictEqual(unversioned.headers["location"], "/d/share-slash/share");

        const versioned = yield* view(server, `/d/${draftId}/v/1/share/`);
        assert.strictEqual(versioned.status, 302);
        assert.strictEqual(versioned.headers["location"], `/d/${draftId}/v/1/share`);

        const missing = yield* view(server, "/d/no-such-draft/share/");
        assert.strictEqual(missing.status, 404);
      }),
    );

    it.effect(
      "keeps OG tags on pressbed-chrome: off drafts while keeping ?chrome=0 byte-exact",
      () =>
        Effect.gen(function* () {
          const server = yield* Server;
          const dash = yield* view(server, "/dashboard");
          const login = yield* view(server, "/auth/sign-in", {
            method: "POST",
            body: new URLSearchParams({
              csrf: csrfOf(dash.text),
              next: "/dashboard",
              token: TOKEN,
            }).toString(),
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              Cookie: firstCookie(dash),
            },
          });
          assert.strictEqual(login.status, 303);
          const cookie = firstCookie(login);
          assert.isTrue(cookie.includes("="));

          const normalDoc = `<!doctype html><html><head>${VIEWPORT}<title>With Chrome</title></head><body><p>Normal</p></body></html>`;
          const optOutDoc =
            `<!doctype html><html><head>${VIEWPORT}` +
            '<meta name="pressbed-chrome" content="off">' +
            "<title>No Chrome</title></head><body><p>Opt-out</p></body></html>";

          const normalId = String(
            created(yield* upload(server, { html: normalDoc })).body["draftId"],
          );
          const optOutId = String(
            created(yield* upload(server, { html: optOutDoc })).body["draftId"],
          );

          const normalRes = yield* view(server, `/d/${normalId}`, { headers: { Cookie: cookie } });
          assert.strictEqual(normalRes.status, 200);
          assert.include(normalRes.text, "<tailplan-bar>");
          assert.include(normalRes.text, '<meta property="og:title" content="With Chrome">');
          assert.strictEqual(normalRes.headers["pressbed-chrome"], "bar");
          assert.strictEqual(normalRes.headers["pressbed-content-sha256"], sha256(normalDoc));

          const optOutRes = yield* view(server, `/d/${optOutId}`, { headers: { Cookie: cookie } });
          assert.strictEqual(optOutRes.status, 200);
          assert.notInclude(optOutRes.text, "<tailplan-bar>");
          assert.isUndefined(optOutRes.headers["pressbed-chrome"]);
          assert.include(optOutRes.text, '<meta property="og:title" content="No Chrome">');
          assert.strictEqual(optOutRes.headers["pressbed-content-sha256"], sha256(optOutDoc));

          const queryBypass = yield* view(server, `/d/${optOutId}?chrome=0`, {
            headers: { Cookie: cookie },
          });
          assert.strictEqual(queryBypass.status, 200);
          assert.strictEqual(queryBypass.text, optOutDoc);
        }),
    );

    it.effect("uses a trailing slash in og:url for multi-page roots and skips sub-pages", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const indexDoc = `<!doctype html><html><head>${VIEWPORT}<title>Multi Home</title></head><body><a href="about.html">About</a></body></html>`;
        const aboutDoc = `<!doctype html><html><head>${VIEWPORT}<title>Multi About</title></head><body><p>About</p></body></html>`;
        const made = created(
          yield* upload(server, {
            slug: "multi-og",
            files: [
              { path: "index.html", html: indexDoc },
              { path: "about.html", html: aboutDoc },
            ],
          }),
        ).body;
        const draftId = String(made["draftId"]);
        const base = `http://127.0.0.1:${server.port}`;

        const root = yield* view(server, "/d/multi-og/");
        assert.strictEqual(root.status, 200);
        assert.include(root.text, `<meta property="og:url" content="${base}/d/multi-og/">`);
        assert.strictEqual(root.headers["pressbed-content-sha256"], sha256(indexDoc));

        const versionedRoot = yield* view(server, `/d/${draftId}/v/1/`);
        assert.strictEqual(versionedRoot.status, 200);
        assert.include(
          versionedRoot.text,
          `<meta property="og:url" content="${base}/d/${draftId}/v/1/">`,
        );

        const share = yield* view(server, "/d/multi-og/share");
        assert.strictEqual(share.status, 200);
        assert.include(share.text, `<meta property="og:url" content="${base}/d/multi-og/share">`);

        const subPage = yield* view(server, "/d/multi-og/about.html");
        assert.strictEqual(subPage.status, 200);
        assert.strictEqual(subPage.text, aboutDoc);
        assert.notInclude(subPage.text, "og:title");
      }),
    );
  });
});
