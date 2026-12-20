import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { verifyHtml } from "../src/verify.ts";
import {
  VizManifestSchema,
  buildEChartsSiteRecipe,
  buildThreeSiteRecipe,
  bundleVizScript,
  sha256Hex,
  stampVizBundleTag,
} from "../src/viz-bundle.ts";

const page = (head: string, body: string): string =>
  '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  `${head}<title>Viz test</title></head><body><main><h1>Viz test</h1>${body}</main></body></html>`;

const vizHead = (content: string): string => `<meta name="pressbed-ui" content="${content}">`;

const dataScript = (body: string): string =>
  `<script type="application/json" data-viz-data>${body}</script>`;

const errorCodes = (source: string, trusted?: ReadonlySet<string>): ReadonlyArray<string> =>
  verifyHtml(source, trusted === undefined ? undefined : { trustedVizDigests: trusted }).errors.map(
    (issue) => issue.code,
  );

const VISIBLE_JSON = '{"title":"T","unit":"ms","rows":[{"id":"a","label":"A","value":1}]}';
const DatasetSchema = Schema.Struct({
  title: Schema.String,
  unit: Schema.String,
  rows: Schema.Array(
    Schema.Struct({ id: Schema.String, label: Schema.String, value: Schema.Finite }),
  ),
});

const decodeDataset = Schema.decodeUnknownSync(Schema.fromJsonString(DatasetSchema));
const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(VizManifestSchema));

const assertNoExternalUrls = (files: ReadonlyMap<string, string>): void => {
  for (const [name, content] of files) {
    assert.notMatch(content, /https?:\/\//iu, `${name} has an external URL`);
  }
};

describe("verifyHtml interactive=viz", () => {
  it.effect("keeps static pages strict for data scripts and viz bundles", () =>
    Effect.sync(() => {
      const stamped = stampVizBundleTag("console.log(1);");
      const source = page(
        vizHead("1 pack=index archetype=report"),
        `<figure data-slot="viz">${dataScript(VISIBLE_JSON)}${stamped.tag}</figure>`,
      );
      const report = verifyHtml(source);
      assert.isFalse(report.ok);
      assert.deepStrictEqual(
        report.errors.map((issue) => issue.code),
        ["ui-script", "ui-script"],
      );
    }),
  );

  it.effect("accepts a valid viz page with zero errors and warnings", () =>
    Effect.sync(() => {
      const stamped = stampVizBundleTag("console.log(1);");
      const source = page(
        vizHead("1 pack=index archetype=report interactive=viz"),
        `<figure data-slot="viz">${dataScript(VISIBLE_JSON)}${stamped.tag}</figure>`,
      );
      const untrusted = verifyHtml(source);
      assert.deepStrictEqual(
        untrusted.errors.map((issue) => issue.code),
        ["ui-viz-bundle-untrusted"],
      );
      const report = verifyHtml(source, { trustedVizDigests: new Set([stamped.sha256]) });
      assert.deepStrictEqual(report.errors, []);
      assert.deepStrictEqual(report.warnings, []);
      assert.isTrue(report.ok);
      assert.isTrue(report.optedIn);
      assert.strictEqual(report.slots["viz"], 1);
    }),
  );

  it.effect("detects the profile from the root html attribute and honors static override", () =>
    Effect.sync(() => {
      const stamped = stampVizBundleTag("console.log(1);");
      const source =
        '<!doctype html><html lang="en" data-ui-interactive="viz"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<meta name="pressbed-ui" content="1"><title>Root viz</title></head><body><main>' +
        `<figure data-slot="viz">${dataScript(VISIBLE_JSON)}${stamped.tag}</figure>` +
        "</main></body></html>";
      const report = verifyHtml(source, { trustedVizDigests: new Set([stamped.sha256]) });
      assert.deepStrictEqual(report.errors, []);
      assert.isTrue(report.ok);

      const staticOverride =
        '<!doctype html><html lang="en" data-ui-interactive="static"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<meta name="pressbed-ui" content="1 interactive=viz"><title>Root static</title></head><body><main>' +
        `<figure data-slot="viz">${dataScript(VISIBLE_JSON)}${stamped.tag}</figure>` +
        "</main></body></html>";
      assert.deepStrictEqual(errorCodes(staticOverride, new Set([stamped.sha256])), [
        "ui-script",
        "ui-script",
      ]);
    }),
  );

  it.effect("rejects a data script outside a viz figure", () =>
    Effect.sync(() => {
      const source = page(
        vizHead("1 pack=index archetype=report interactive=viz"),
        `<figure>${dataScript(VISIBLE_JSON)}</figure>`,
      );
      assert.deepStrictEqual(errorCodes(source), ["ui-script"]);
    }),
  );

  it.effect("rejects invalid inline JSON data and non-object/null datasets", () =>
    Effect.sync(() => {
      const source = page(
        vizHead("1 pack=index archetype=report interactive=viz"),
        `<figure data-slot="viz">${dataScript("{not json")}</figure>`,
      );
      assert.deepStrictEqual(errorCodes(source), ["ui-viz-data-invalid"]);
      const nullDataset = page(
        vizHead("1 pack=index archetype=report interactive=viz"),
        `<figure data-slot="viz"><script type="application/json" id="pq-data" data-viz-data>null</script></figure>`,
      );
      assert.deepStrictEqual(errorCodes(nullDataset), ["ui-viz-data-invalid"]);
      const missingVerifyMs = page(
        vizHead("1 pack=index archetype=report interactive=viz"),
        `<figure data-slot="viz"><script type="application/json" id="pq-data" data-viz-data>{"proposals":[{"id":"a","short":"A","name":"A","category":"Lattice","note":"","signatureBytes":10,"maturity":5,"quantumSecurity":5,"efficiency":5}],"presets":[]}</script></figure>`,
      );
      assert.deepStrictEqual(errorCodes(missingVerifyMs), ["ui-viz-data-invalid"]);
      const missingPresets = page(
        vizHead("1 pack=index archetype=report interactive=viz"),
        `<figure data-slot="viz"><script type="application/json" id="pq-data" data-viz-data>{"proposals":[{"id":"a","short":"A","name":"A","category":"Lattice","note":"","signatureBytes":10,"verifyMs":0.5,"maturity":5,"quantumSecurity":5,"efficiency":5}]}</script></figure>`,
      );
      assert.deepStrictEqual(errorCodes(missingPresets), ["ui-viz-data-invalid"]);
    }),
  );

  it.effect("rejects a tampered bundle hash", () =>
    Effect.sync(() => {
      const stamped = stampVizBundleTag("console.log(1);");
      const tampered = stamped.tag.replace(
        /data-pb-viz-sha256="[0-9a-f]+"/u,
        `data-pb-viz-sha256="${"0".repeat(64)}"`,
      );
      const source = page(
        vizHead("1 pack=index archetype=report interactive=viz"),
        `<figure data-slot="viz">${tampered}</figure>`,
      );
      assert.deepStrictEqual(errorCodes(source), ["ui-viz-bundle-hash"]);
    }),
  );

  it.effect("rejects a missing bundle hash", () =>
    Effect.sync(() => {
      const source = page(
        vizHead("1 pack=index archetype=report interactive=viz"),
        '<figure data-slot="viz"><script data-pb-viz-bundle>console.log(1);</script></figure>',
      );
      assert.deepStrictEqual(errorCodes(source), ["ui-viz-bundle-hash"]);
    }),
  );

  it.effect("rejects a second bundle", () =>
    Effect.sync(() => {
      const stamped = stampVizBundleTag("console.log(1);");
      const source = page(
        vizHead("1 pack=index archetype=report interactive=viz"),
        `<figure data-slot="viz">${stamped.tag}${stamped.tag}</figure>`,
      );
      assert.deepStrictEqual(errorCodes(source, new Set([stamped.sha256])), [
        "ui-viz-multiple-bundles",
      ]);
    }),
  );

  it.effect("rejects forbidden runtime APIs in a certified bundle", () =>
    Effect.sync(() => {
      const sources = [
        "new Function('return 1');",
        'eval("1");',
        'fetch("/data.json");',
        "const x = new XMLHttpRequest();",
        'const s = new WebSocket("ws://localhost");',
        'const e = new EventSource("/events");',
        "navigator.sendBeacon('/log', 'x');",
      ];
      for (const body of sources) {
        const stamped = stampVizBundleTag(body);
        const source = page(
          vizHead("1 pack=index archetype=report interactive=viz"),
          `<figure data-slot="viz">${stamped.tag}</figure>`,
        );
        assert.deepStrictEqual(
          errorCodes(source, new Set([stamped.sha256])),
          ["ui-viz-unsafe-runtime"],
          body,
        );
      }
    }),
  );

  it.effect(
    "still rejects forms, event handlers, javascript URLs, and other scripts in viz mode",
    () =>
      Effect.sync(() => {
        const base = vizHead("1 pack=index archetype=report interactive=viz");
        assert.deepStrictEqual(errorCodes(page(base, '<form><input name="x"></form>')), [
          "ui-form",
        ]);
        assert.deepStrictEqual(
          errorCodes(page(base, '<button type="button" onclick="run()">Run</button>')),
          ["ui-event-handler"],
        );
        assert.deepStrictEqual(errorCodes(page(base, '<a href="javascript:alert(1)">Bad</a>')), [
          "ui-javascript-url",
        ]);
        assert.deepStrictEqual(
          errorCodes(page(base, '<script src="https://example.com/app.js"></script>')),
          ["ui-script"],
        );
        assert.deepStrictEqual(errorCodes(page(base, "<script>console.log(1)</script>")), [
          "ui-script",
        ]);
        assert.deepStrictEqual(
          errorCodes(
            page(
              base,
              `<figure data-slot="viz">${dataScript(VISIBLE_JSON).replace(
                "data-viz-data>",
                'data-viz-data data-extra="1">',
              )}</figure>`,
            ),
          ),
          ["ui-script"],
        );
      }),
  );
});

describe("viz bundle helpers", () => {
  it.effect("hashes UTF-8 text and stamps a certified script tag", () =>
    Effect.sync(() => {
      assert.strictEqual(
        sha256Hex("abc"),
        "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
      );
      const stamped = stampVizBundleTag("const x = '</script>';");
      assert.match(stamped.sha256, /^[0-9a-f]{64}$/u);
      assert.include(stamped.tag, `data-pb-viz-sha256="${stamped.sha256}"`);
      assert.include(stamped.tag, "<\\/script>");
      const inner = stamped.tag.slice(stamped.tag.indexOf(">") + 1, -"</script>".length);
      assert.strictEqual(sha256Hex(inner), stamped.sha256);
      assert.strictEqual(stamped.bytes, inner.length);
    }),
  );

  it.effect("bundles source with esbuild and returns hash, size, gzip size and tag", () =>
    Effect.sync(() => {
      const source = "const total = 1 + 2;\nconsole.log(total);\n";
      const result = bundleVizScript(source);
      assert.isAbove(result.bytes, 0);
      assert.isAbove(result.gzipBytes, 0);
      assert.strictEqual(result.sha256, sha256Hex(result.code));
      assert.include(result.tag, result.code);
      assert.include(result.tag, `data-pb-viz-sha256="${result.sha256}"`);
      assert.notInclude(result.code, "\n");

      const readable = bundleVizScript(source, { minify: false });
      assert.isAbove(readable.bytes, 0);
      assert.strictEqual(readable.sha256, sha256Hex(readable.code));
      assert.notStrictEqual(readable.sha256, result.sha256);
    }),
  );
});

describe("viz site recipes", () => {
  it.effect("builds a local ECharts recipe with poster, table, tokens and manifest", () =>
    Effect.sync(() => {
      const files = buildEChartsSiteRecipe({ title: "Sales <2026>", pack: "press" });
      assert.deepStrictEqual([...files.keys()], ["index.html", "app.js", "manifest.json"]);
      const html = files.get("index.html") ?? "";
      const app = files.get("app.js") ?? "";
      const manifestText = files.get("manifest.json") ?? "";

      assert.include(html, 'data-ui-interactive="viz"');
      assert.include(html, 'content="1 interactive=viz pack=press"');
      assert.include(html, 'data-slot="viz"');
      assert.include(html, "data-viz-poster");
      assert.include(html, "<svg ");
      assert.include(html, "<table data-viz-companion");
      assert.include(html, "--viz-1:");
      assert.include(html, "--viz-8:");
      assert.include(html, "prefers-color-scheme");
      assert.include(html, "prefers-reduced-motion");
      assert.include(html, "Sales &lt;2026&gt;");
      assert.match(html, /<script type="application\/json" data-viz-data>(.*?)<\/script>/u);
      const dataMatch = html.match(
        /<script type="application\/json" data-viz-data>(.*?)<\/script>/u,
      );
      const data = decodeDataset(dataMatch?.[1] ?? "");
      assert.strictEqual(data.title, "Sales <2026>");
      assert.strictEqual(data.unit, "ms");
      assert.isAbove(data.rows.length, 0);
      assert.include(app, "--viz-1");
      assert.include(app, "--viz-8");
      assert.include(app, "getComputedStyle");
      assert.include(app, "prefers-reduced-motion");
      assert.include(app, "prefers-color-scheme");
      assert.notInclude(files.get("index.html") ?? "", "new Function");
      assert.notInclude(app, "new Function");
      assertNoExternalUrls(files);

      const manifest = decodeManifest(manifestText);
      assert.strictEqual(manifest.schemaVersion, 1);
      assert.strictEqual(manifest.profile, "viz");
      assert.strictEqual(manifest.entry, "app.js");
      assert.strictEqual(manifest.sha256, sha256Hex(app));
      assert.strictEqual(manifest.bytes, Buffer.byteLength(app, "utf8"));
      assert.isAbove(manifest.gzipBytes, 0);
      assert.strictEqual(manifest.route, "/s/");
      assert.strictEqual(manifest.renderer, "echarts");
    }),
  );

  it.effect("builds a local Three recipe with dither shader, controls, fallback and manifest", () =>
    Effect.sync(() => {
      const files = buildThreeSiteRecipe({ title: "Orbit cube", pack: "grid" });
      assert.deepStrictEqual(
        [...files.keys()],
        ["index.html", "scene.js", "dither.glsl", "manifest.json"],
      );
      const html = files.get("index.html") ?? "";
      const scene = files.get("scene.js") ?? "";
      const glsl = files.get("dither.glsl") ?? "";
      const manifestText = files.get("manifest.json") ?? "";

      assert.include(html, 'data-ui-interactive="viz"');
      assert.include(html, 'content="1 interactive=viz pack=grid"');
      assert.include(html, 'data-slot="viz"');
      assert.include(html, "data-viz-poster");
      assert.include(html, "<svg ");
      assert.include(html, "<table data-viz-companion");
      assert.include(html, "data-viz-canvas");
      assert.include(html, "viz-dither-glsl");
      assert.include(html, 'data-viz-action="explore"');
      assert.include(html, 'data-viz-action="reset"');
      assert.include(html, "data-viz-inspector");
      assert.include(html, "Orbit cube");
      assert.include(html, "--viz-8:");
      assert.include(html, "prefers-reduced-motion");

      assert.include(scene, "webglcontextlost");
      assert.include(scene, "webglcontextrestored");
      assert.include(scene, "poster.hidden = false");
      assert.include(scene, "probeComputedColor");
      assert.include(scene, "rotationMatrix(state.yaw, state.pitch, -distance)");
      assert.include(scene, "selectIndex(0, false)");
      assert.include(scene, "0.04045");
      assert.include(scene, "prefers-reduced-motion");
      assert.include(scene, "ArrowLeft");
      assert.include(scene, "ArrowRight");
      assert.include(scene, "ArrowUp");
      assert.include(scene, "ArrowDown");
      assert.include(scene, 'key === "Escape"');
      assert.include(scene, 'key === "+"');
      assert.include(scene, 'key === "-"');
      assert.include(scene, 'key === "r"');
      assert.include(scene, "ctrlKey || event.metaKey");
      assert.include(scene, "passive: false");
      assert.include(scene, "event.preventDefault()");

      assert.include(glsl, "#version 300 es");
      assert.include(glsl, "BAYER_4X4");
      assert.include(glsl, "BAYER_8X8");
      assert.include(glsl, "(rank + 0.5) / (size * size)");
      assertNoExternalUrls(files);
      assert.notInclude(scene, "new Function");

      const manifest = decodeManifest(manifestText);
      assert.strictEqual(manifest.schemaVersion, 1);
      assert.strictEqual(manifest.profile, "viz");
      assert.strictEqual(manifest.entry, "scene.js");
      assert.strictEqual(manifest.sha256, sha256Hex(scene));
      assert.strictEqual(manifest.bytes, Buffer.byteLength(scene, "utf8"));
      assert.isAbove(manifest.gzipBytes, 0);
      assert.strictEqual(manifest.route, "/s/");
      assert.strictEqual(manifest.renderer, "three");
    }),
  );
});
