import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { chromeBarHtml } from "@pressbed/core/html-rewriters";
import { generateEd25519KeyPair, generateShareId } from "../src/crypto.ts";
import { preparePublicPages } from "../src/html-prep.ts";
import type { PreparedDoc } from "../src/html-prep.ts";
import {
  PUBLIC_MANIFEST_FILE,
  buildPublicBundle,
  verifyPublicBundle,
} from "../src/public-bundle.ts";

const page = (body: string, head = ""): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>T</title>${head}</head><body>${body}</body></html>`;

const doc = (pages: Record<string, string>, entry = "index.html"): PreparedDoc => ({
  entry,
  pages,
  externalLinks: [],
  title: "My Doc",
});

const bar = chromeBarHtml({
  base: "https://private.example.test",
  manage: true,
  draftId: "d1",
  title: "Secret title",
  version: 3,
  returnPath: "/x",
  shareUrl: "https://private.example.test/s/x",
  element: "pressbed-bar",
});

describe("preparePublicPages", () => {
  it.effect("strips the private chrome, executable scripts and event handlers", () =>
    Effect.gen(function* () {
      const out = yield* preparePublicPages(
        doc({
          "index.html": page(
            `${bar}<p onclick="alert(1)" class="a">hi</p><script>alert(1)</script><script type="module">x</script><script type="application/json" id="d">{"a":1}</script>`,
          ),
        }),
      );
      const html = out.pages["index.html"] ?? "";
      expect(html).not.toContain("pressbed-bar");
      expect(html).not.toContain("private.example.test");
      expect(html).not.toContain("alert(1)");
      expect(html).not.toContain("onclick");
      expect(html).toContain('<script type="application/json" id="d">{"a":1}</script>');
      expect(html).toContain('class="a">hi</p>');
      expect(out.notes.map((note) => note.what).sort()).toEqual([
        "chrome",
        "event-handler",
        "script",
        "script",
      ]);
    }),
  );

  it.effect("rewrites internal .html links to extensionless clean URLs", () =>
    Effect.gen(function* () {
      const out = yield* preparePublicPages(
        doc({
          "index.html": page(
            '<a href="about.html#team">a</a><a href="docs/guide.html?x=1">g</a><a href="docs/index.html">d</a><a href="docs/">d2</a><a href="index.html">home</a><a href="https://e.example.test/x.html">ext</a><a href="#top">top</a><a href="missing.html">m</a>',
          ),
          "about.html": page('<a href="index.html">h</a><a href="docs/guide.html">g</a>'),
          "docs/guide.html": page(
            '<a href="../index.html">h</a><a href="../about.html">a</a><a href="index.html">i</a><a href="./guide.html">self</a>',
          ),
          "docs/index.html": page("<p>docs</p>"),
        }),
      );
      const index = out.pages["index.html"] ?? "";
      expect(index).toContain('href="about#team"');
      expect(index).toContain('href="docs/guide?x=1"');
      expect(index.match(/href="docs\/"/gu)).toHaveLength(2);
      expect(index).toContain('href="./"');
      expect(index).toContain('href="https://e.example.test/x.html"');
      expect(index).toContain('href="#top"');
      expect(index).toContain('href="missing.html"');
      expect(out.pages["about.html"]).toContain('href="./"');
      expect(out.pages["about.html"]).toContain('href="docs/guide"');
      const guide = out.pages["docs/guide.html"] ?? "";
      expect(guide).toContain('href="../"');
      expect(guide).toContain('href="../about"');
      expect(guide).toContain('href="./"');
      expect(guide).toContain('href="guide"');
    }),
  );

  it.effect("moves a non-index entry to index.html and rewrites links to it", () =>
    Effect.gen(function* () {
      const out = yield* preparePublicPages(
        doc(
          {
            "start.html": page('<a href="other.html">o</a>'),
            "other.html": page('<a href="start.html">s</a>'),
          },
          "start.html",
        ),
      );
      expect(Object.keys(out.pages).sort()).toEqual(["index.html", "other.html"]);
      expect(out.pages["other.html"]).toContain('href="./"');
      const clash = yield* Effect.flip(
        preparePublicPages(doc({ "start.html": page("a"), "index.html": page("b") }, "start.html")),
      );
      expect(clash.message).toContain("index.html");
    }),
  );
});

describe("buildPublicBundle", () => {
  const build = Effect.gen(function* () {
    const keys = yield* generateEd25519KeyPair("pub-1");
    const shareId = generateShareId();
    const bundle = yield* buildPublicBundle({
      doc: doc({
        "index.html": page(`${bar}<h1>Hello</h1><a href="more.html">m</a>`),
        "more.html": page("<p>more</p>"),
      }),
      slug: "hello-doc",
      shareId,
      host: "share.example.test",
      publishedAt: "2026-12-01T00:00:00.000Z",
      expiresAt: null,
      signer: { kid: keys.kid, privateKeyPem: keys.privateKeyPem },
    });
    return { keys, bundle, shareId, publicKeys: [{ kid: keys.kid, publicKey: keys.publicKey }] };
  });

  it.effect("signs every file, adds the card and a Horizon preview.png", () =>
    Effect.gen(function* () {
      const { bundle, publicKeys, keys } = yield* build;
      expect(Object.keys(bundle.files).sort()).toEqual([
        "index.html",
        "manifest.sig.json",
        "more.html",
        "preview.png",
      ]);
      expect(bundle.sitePaths).toEqual([
        "p/hello-doc/index.html",
        "p/hello-doc/manifest.sig.json",
        "p/hello-doc/more.html",
        "p/hello-doc/preview.png",
      ]);
      expect(bundle.url).toBe("https://share.example.test/p/hello-doc/");
      const png = bundle.files["preview.png"] as Uint8Array;
      expect(Array.from(png.slice(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
      const index = String(bundle.files["index.html"]);
      expect(index).toContain(
        'property="og:image" content="https://share.example.test/p/hello-doc/preview.png?card=pressbed-v3"',
      );
      expect(index).toContain(
        'name="twitter:image" content="https://share.example.test/p/hello-doc/preview.png?card=pressbed-v3"',
      );
      expect(index).toContain(
        'property="og:url" content="https://share.example.test/p/hello-doc/"',
      );
      expect(index).not.toContain("pressbed-bar");
      expect(String(bundle.files["more.html"])).toContain(
        'content="https://share.example.test/p/hello-doc/more"',
      );
      const manifest = Reflect.apply(JSON.parse, JSON, [
        String(bundle.files[PUBLIC_MANIFEST_FILE]),
      ]) as {
        files: Record<string, string>;
        kid: string;
      };
      expect(Object.keys(manifest.files).sort()).toEqual([
        "index.html",
        "more.html",
        "preview.png",
      ]);
      expect(manifest.kid).toBe(keys.kid);
      const body = yield* verifyPublicBundle(bundle.files, publicKeys);
      expect(body.slug).toBe("hello-doc");
    }),
  );

  it.effect(
    "fails closed on a changed, added or removed file, a bad signature and an unknown key",
    () =>
      Effect.gen(function* () {
        const { bundle, publicKeys } = yield* build;
        const other = yield* generateEd25519KeyPair("pub-1");
        const check = (files: Record<string, string | Uint8Array>, keys = publicKeys) =>
          Effect.flip(verifyPublicBundle(files, keys));

        const changed = yield* check({ ...bundle.files, "more.html": "<p>evil</p>" });
        expect(changed.message).toContain("more.html");
        const png = Uint8Array.from(bundle.files["preview.png"] as Uint8Array);
        png[40] = (png[40] ?? 0) ^ 1;
        expect((yield* check({ ...bundle.files, "preview.png": png })).message).toContain(
          "preview.png",
        );
        expect((yield* check({ ...bundle.files, "extra.html": "x" })).message).toContain(
          "extra.html",
        );
        const { "more.html": _gone, ...without } = bundle.files;
        expect((yield* check(without)).message).toContain("more.html");

        const manifest = Reflect.apply(JSON.parse, JSON, [
          String(bundle.files[PUBLIC_MANIFEST_FILE]),
        ]) as Record<string, unknown>;
        const tampered = JSON.stringify({ ...manifest, expiresAt: "2099-01-01T00:00:00.000Z" });
        expect(
          (yield* check({ ...bundle.files, [PUBLIC_MANIFEST_FILE]: tampered })).message,
        ).toContain("signature");
        expect(
          (yield* check(bundle.files, [{ kid: "pub-1", publicKey: other.publicKey }])).message,
        ).toContain("signature");
        expect(
          (yield* check(bundle.files, [{ kid: "nope", publicKey: other.publicKey }])).message,
        ).toContain("unknown key");
        const { [PUBLIC_MANIFEST_FILE]: _m, ...bare } = bundle.files;
        expect((yield* check(bare)).message).toContain("no manifest");
        expect(
          (yield* check({ ...bundle.files, [PUBLIC_MANIFEST_FILE]: "not json" })).message,
        ).toContain("not valid");
      }),
  );
});
