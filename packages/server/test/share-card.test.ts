/**
 * Wave 1 share-card contract tests: canonical OG/Twitter injection on `/d/<ref>` and `/share`,
 * stored-byte SHA-256 header invariant, byte-exact CLI/raw bypasses, `pressbed-chrome: off`
 * interaction, `/share/` 302 redirects, multi-page `og:url`, and bounded `PreviewCard` caching.
 */
import { assert, describe, it } from "@effect/vitest";
import { PreviewPng, PreviewPngV2, PreviewPngV3 } from "@pressbed/core";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { PreviewCard } from "../src/http/preview-card.ts";
import {
  api,
  csrfOf,
  firstCookie,
  send,
  Server,
  serverLayer,
  startServer,
  TOKEN,
} from "./support/blackbox.ts";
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
  it.effect("caches classic 1200x630 PNGs by canonical key with bounded capacity", () =>
    Effect.gen(function* () {
      const rendered: Array<string> = [];
      const service = yield* PreviewCard.make({
        capacity: 2,
        rendererVersion: "classic-v1",
        renderers: {
          "classic-v1": (card) => {
            rendered.push(`${card.title}@${card.host}`);
            return PreviewPng.previewPng(card.title, card.host);
          },
        },
      });
      const first = yield* service.render({ title: "Alpha", host: "pressbed.test" });
      const second = yield* service.render({ title: "Alpha", host: "pressbed.test" });
      assert.deepStrictEqual(first, PreviewPng.previewPng("Alpha", "pressbed.test"));
      assert.strictEqual(first, second);
      assert.strictEqual(rendered.length, 1);

      // `undefined` and "" are the same key, so neither renders again.
      const blank = yield* service.render({
        title: "Alpha",
        host: "pressbed.test",
        subtitle: "",
        versionLabel: undefined,
      });
      assert.strictEqual(blank, first);
      assert.strictEqual(rendered.length, 1);

      // Adding a third distinct key exceeds capacity=2 and evicts an older entry.
      yield* service.render({ title: "Gamma", host: "pressbed.test" });
      const beta = yield* service.render({ title: "Beta", host: "other.test" });
      assert.deepStrictEqual(beta, PreviewPng.previewPng("Beta", "other.test"));
      assert.notStrictEqual(sha256(beta), sha256(first));
      assert.strictEqual(rendered.length, 3);

      // Re-requesting the evicted key triggers a fresh render.
      const reRendered = yield* service.render({ title: "Alpha", host: "pressbed.test" });
      assert.deepStrictEqual(reRendered, first);
      assert.strictEqual(rendered.length, 4);
    }),
  );

  it.effect("dispatches the lookup on rendererVersion and never mixes cached bytes", () =>
    Effect.gen(function* () {
      const card = {
        title: "Roadmap",
        host: "docs.test",
        subtitle: "Quarterly plan",
        versionLabel: "v2",
      };
      const service = yield* PreviewCard.make();
      const classic = yield* service.render(card, "classic-v1");
      const v2 = yield* service.render(card, "pressbed-v2");
      const v3 = yield* service.render(card);
      assert.deepStrictEqual(classic, PreviewPng.previewPng("Roadmap", "docs.test"));
      assert.deepStrictEqual(v2, PreviewPngV2.previewPngV2(card));
      assert.deepStrictEqual(v3, PreviewPngV3.previewPngV3({ kind: "draft", title: "Roadmap" }));
      assert.strictEqual(new Set([sha256(v3), sha256(v2), sha256(classic)]).size, 3);
      // The same key again is the same cached object, per renderer.
      assert.strictEqual(yield* service.render(card, "pressbed-v3"), v3);
      assert.strictEqual(yield* service.render(card, "pressbed-v2"), v2);
      assert.strictEqual(yield* service.render(card, "classic-v1"), classic);

      // A server default of pressbed-v2 or classic-v1 is the rollback.
      const v2Default = yield* PreviewCard.make({ rendererVersion: "pressbed-v2" });
      assert.deepStrictEqual(yield* v2Default.render(card), v2);
      const classicDefault = yield* PreviewCard.make({ rendererVersion: "classic-v1" });
      assert.deepStrictEqual(yield* classicDefault.render(card), classic);
      assert.deepStrictEqual(yield* classicDefault.render(card, "pressbed-v3"), v3);
    }),
  );

  it.effect(
    "keys pressbed-v2 by subtitle and versionLabel, while pressbed-v3 keys by kind and title",
    () =>
      Effect.gen(function* () {
        const service = yield* PreviewCard.make();
        const base = { title: "Roadmap", host: "docs.test" };
        const plainV2 = yield* service.render(base, "pressbed-v2");
        const withSubtitleV2 = yield* service.render({ ...base, subtitle: "Plan" }, "pressbed-v2");
        const withVersionV2 = yield* service.render({ ...base, versionLabel: "v3" }, "pressbed-v2");
        assert.strictEqual(
          new Set([sha256(plainV2), sha256(withSubtitleV2), sha256(withVersionV2)]).size,
          3,
        );
        const draftV3 = yield* service.render(base, "pressbed-v3");
        // pressbed-v3 ignores host, subtitle, and versionLabel so one title shares one cache entry.
        assert.strictEqual(
          yield* service.render(
            { title: "Roadmap", host: "other.test", subtitle: "Plan", versionLabel: "v3" },
            "pressbed-v3",
          ),
          draftV3,
        );
        const publicV3 = yield* service.render({ ...base, kind: "public" }, "pressbed-v3");
        assert.notStrictEqual(sha256(draftV3), sha256(publicV3));
        assert.deepStrictEqual(
          yield* service.render({ ...base, subtitle: "Plan", versionLabel: "v3" }, "classic-v1"),
          PreviewPng.previewPng("Roadmap", "docs.test"),
        );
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
              `<meta property="og:image" content="${base}/d/${draftId}/v/1/preview.png?card=pressbed-v3">`,
              path,
            );
            assert.include(
              res.text,
              `<meta name="twitter:image" content="${base}/d/${draftId}/v/1/preview.png?card=pressbed-v3">`,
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
            PreviewPngV3.previewPngV3({ kind: "draft", title: "Roadmap" }),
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

describe("PRESSBED_PREVIEW_RENDERER", () => {
  const doc = (title: string) =>
    `<!doctype html><html><head>${VIEWPORT}<title>${title}</title></head><body><p>Hi</p></body></html>`;
  const host = "127.0.0.1";

  const publishTwo = (server: Running) =>
    Effect.gen(function* () {
      const first = created(
        yield* upload(server, {
          html: doc("Roadmap"),
          slug: "v2-card",
          description: "Quarterly plan",
        }),
      ).body;
      const draftId = String(first["draftId"]);
      created(
        yield* upload(server, { html: doc("Roadmap two"), draftId, description: "Newer plan" }),
      );
      return draftId;
    });
  const png = (server: Running, path: string) =>
    send(server, path, { accept: "image/png", token: null }).pipe(
      Effect.map((res) => new Uint8Array(res.bytes)),
    );
  const cardUrls = (server: Running, draftId: string, renderer: string) => {
    const image = `http://127.0.0.1:${server.port}/d/${draftId}/v/2/preview.png?card=${renderer}`;
    return [
      `<meta property="og:image" content="${image}">`,
      `<meta name="twitter:image" content="${image}">`,
    ];
  };

  it.layer(serverLayer())("default server", (it) => {
    it.effect("serves pressbed-v3 Horizon cards by default and ignores ?card=", () =>
      Effect.gen(function* () {
        const server = yield* Server;
        const draftId = yield* publishTwo(server);

        assert.deepStrictEqual(
          yield* png(server, `/d/${draftId}/v/2/preview.png`),
          PreviewPngV3.previewPngV3({ kind: "draft", title: "Roadmap two" }),
        );
        assert.deepStrictEqual(
          yield* png(server, `/d/${draftId}/v/1/preview.png`),
          PreviewPngV3.previewPngV3({ kind: "draft", title: "Roadmap" }),
        );
        // A query parameter never picks the renderer.
        assert.deepStrictEqual(
          yield* png(server, `/d/${draftId}/v/2/preview.png?card=classic-v1`),
          yield* png(server, `/d/${draftId}/v/2/preview.png`),
        );
        // The og:image and twitter:image URLs name the renderer, so a swap busts unfurl caches.
        const page = yield* view(server, `/d/${draftId}/share`);
        for (const tag of cardUrls(server, draftId, "pressbed-v3")) {
          assert.include(page.text, tag);
        }
      }),
    );
  });

  it.layer(serverLayer({ env: { PRESSBED_PREVIEW_RENDERER: "pressbed-v2" } }))(
    "pressbed-v2 rollback server",
    (it) => {
      it.effect(
        "serves pressbed-v2 cards, shows the subtitle on the latest version only, and ignores ?card=",
        () =>
          Effect.gen(function* () {
            const server = yield* Server;
            const draftId = yield* publishTwo(server);
            assert.deepStrictEqual(
              yield* png(server, `/d/${draftId}/v/2/preview.png`),
              PreviewPngV2.previewPngV2({
                title: "Roadmap two",
                host,
                subtitle: "Newer plan",
                versionLabel: "v2",
              }),
            );
            assert.deepStrictEqual(
              yield* png(server, `/d/${draftId}/v/1/preview.png`),
              PreviewPngV2.previewPngV2({ title: "Roadmap", host, versionLabel: "v1" }),
            );
            const page = yield* view(server, `/d/${draftId}/share`);
            for (const tag of cardUrls(server, draftId, "pressbed-v2")) {
              assert.include(page.text, tag);
            }
          }),
      );
    },
  );

  it.layer(serverLayer({ env: { PRESSBED_PREVIEW_RENDERER: "classic-v1" } }))(
    "classic-v1 rollback server",
    (it) => {
      it.effect(
        "serves byte-exact classic-v1 cards, names classic-v1 on the image URLs, and ignores ?card=",
        () =>
          Effect.gen(function* () {
            const server = yield* Server;
            const draftId = yield* publishTwo(server);
            const classic = PreviewPng.previewPng("Roadmap two", host);
            assert.deepStrictEqual(yield* png(server, `/d/${draftId}/v/2/preview.png`), classic);
            // A query parameter never picks the renderer.
            assert.deepStrictEqual(
              yield* png(server, `/d/${draftId}/v/2/preview.png?card=pressbed-v2`),
              classic,
            );
            const page = yield* view(server, `/d/${draftId}/share`);
            for (const tag of cardUrls(server, draftId, "classic-v1")) {
              assert.include(page.text, tag);
            }
          }),
      );
    },
  );

  it.effect("fails at boot with a ConfigError for an unknown renderer name", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.scoped(
        startServer({ env: { PRESSBED_PREVIEW_RENDERER: "next-v3" } }),
      ).pipe(Effect.flip);
      assert.include(failure.message, "PRESSBED_PREVIEW_RENDERER: invalid value 'next-v3'");
      assert.include(failure.message, "'classic-v1', 'pressbed-v2', 'pressbed-v3'");
    }),
  );
});
