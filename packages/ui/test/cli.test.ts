/** Runs the `pressbed-ui` command through a test `Stdio` and checks output and exit codes. */
import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem, Schema, Sink, Stdio, Stream } from "effect";
import { NodeServices } from "@effect/platform-node";
import { join } from "node:path";
import {
  ARCHETYPE_DATA_PARTS,
  CHART_EXAMPLES,
  CHART_REQUIRED_FIELDS,
} from "../src/archetype-starters.ts";
import { Parser, bundle, UI_VERSION } from "../src/bundler.ts";
import * as T from "../src/color/tokens.ts";
import { execute } from "../src/cli.ts";
import * as C from "../src/contract.ts";
import { LEGACY_PURE_SPACE_SLOTS, catalog, defaultCatalogItems } from "../src/registry.ts";
import { verifyHtml } from "../src/verify.ts";

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

const run = (args: ReadonlyArray<string>, stdin = ""): Effect.Effect<Run> =>
  Effect.gen(function* () {
    const stdout: Array<string> = [];
    const stderr: Array<string> = [];
    const capture = (target: Array<string>) =>
      Sink.forEach((chunk: string | Uint8Array) =>
        Effect.sync(() => {
          target.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        }),
      );
    const testStdio = Stdio.layerTest({
      args: Effect.succeed(args),
      stdin: Stream.make(new TextEncoder().encode(stdin)),
      stdout: () => capture(stdout),
      stderr: () => capture(stderr),
    });
    const code = yield* execute.pipe(Effect.provide(testStdio), Effect.provide(NodeServices.layer));
    return { code, stdout: stdout.join(""), stderr: stderr.join("") };
  }).pipe(Effect.orDie);

const head =
  '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">';
const page = (extra: string, body: string) =>
  `${head}${extra}<title>x</title></head><body><main>${body}</main></body></html>`;
const optIn = '<meta name="tailplan-ui" content="1">';
const clean = page(optIn, '<div data-slot="stat-strip"><div data-slot="stat"></div></div>');
const unsafe = page(optIn, "<script>x</script>");

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeBundle = Schema.decodeUnknownSync(
  Schema.Struct({ html: Schema.String, inputBytes: Schema.Finite }),
);
const decodeCheck = Schema.decodeUnknownSync(
  Schema.Struct({ ok: Schema.Boolean, file: Schema.String }),
);
const decodeCount = Schema.decodeUnknownSync(
  Schema.Struct({
    count: Schema.Finite,
    items: Schema.Array(Schema.Struct({ slot: Schema.String, category: Schema.String })),
  }),
);
const decodeTokens = Schema.decodeUnknownSync(
  Schema.Struct({ modes: Schema.Struct({ light: Schema.Record(Schema.String, Schema.String) }) }),
);
const decodeError = Schema.decodeUnknownSync(
  Schema.Struct({ ok: Schema.Boolean, error: Schema.String }),
);
const decodeDesigns = Schema.decodeUnknownSync(
  Schema.Struct({
    version: Schema.String,
    contractVersion: Schema.Finite,
    packs: Schema.Array(Schema.Struct({ id: Schema.String })),
    legacyPacks: Schema.Array(Schema.Struct({ id: Schema.String })),
    archetypes: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        dataParts: Schema.Array(
          Schema.Struct({
            part: Schema.String,
            element: Schema.String,
            role: Schema.String,
            required: Schema.Boolean,
          }),
        ),
      }),
    ),
    pairings: Schema.Array(
      Schema.Struct({
        pack: Schema.String,
        archetype: Schema.String,
        role: Schema.String,
      }),
    ),
    selectionPolicy: Schema.Struct({
      schemaVersion: Schema.Finite,
      intents: Schema.Record(Schema.String, Schema.Unknown),
    }),
  }),
);
const decodeInit = Schema.decodeUnknownSync(
  Schema.Struct({
    ok: Schema.Boolean,
    output: Schema.String,
    pack: Schema.NullOr(Schema.String),
    archetype: Schema.NullOr(Schema.String),
    bare: Schema.Boolean,
    full: Schema.Boolean,
    attributes: Schema.Record(Schema.String, Schema.String),
    bytes: Schema.Finite,
    html: Schema.String,
  }),
);
const fabricated = [
  "stat-strip",
  "verdict",
  "wave-flow",
  "option-grid",
  "decisions",
  "callout",
] as const;

describe("pressbed-ui bundle", () => {
  it.effect("bundles stdin to stdout like the library", () =>
    Effect.gen(function* () {
      const result = yield* run(["bundle", "-"], clean);
      assert.strictEqual(result.code, 0);
      assert.strictEqual(result.stdout, bundle(clean)[0]);
    }),
  );

  it.effect("bundles for t3-embed", () =>
    Effect.gen(function* () {
      const result = yield* run(["bundle", "-", "--target", "t3-embed"], clean);
      assert.strictEqual(result.code, 0);
      assert.strictEqual(result.stdout, bundle(clean, "t3-embed")[0]);
    }),
  );

  it.effect("bundles for postplan: one file that loads nothing from outside, same on a rerun", () =>
    Effect.gen(function* () {
      const linked = clean.replace(
        "</head>",
        '<link rel="stylesheet" href="https://cdn.example.test/x.css"></head>',
      );
      const result = yield* run(["bundle", "-", "--target", "postplan"], linked);
      assert.strictEqual(result.code, 0);
      assert.strictEqual(result.stdout, bundle(linked, "postplan")[0]);
      assert.notInclude(result.stdout, "cdn.example.test");
      assert.include(result.stdout, 'http-equiv="Content-Security-Policy"');
      assert.include(result.stdout, "connect-src 'none'");
      assert.strictEqual(bundle(result.stdout, "postplan")[0], result.stdout);
    }),
  );

  it.effect("accepts the pressbed-ui meta alias", () =>
    Effect.gen(function* () {
      const aliased = clean.replace("tailplan-ui", "pressbed-ui");
      const result = yield* run(["bundle", "-"], aliased);
      assert.strictEqual(result.code, 0);
      assert.strictEqual(result.stdout, bundle(aliased)[0]);
    }),
  );

  it.effect("prints the page and byte counts with --json", () =>
    Effect.gen(function* () {
      const result = yield* run(["bundle", "-", "--json"], clean);
      assert.strictEqual(result.code, 0);
      const doc = decodeBundle(decodeJson(result.stdout));
      assert.strictEqual(doc.html, bundle(clean)[0]);
      assert.strictEqual(doc.inputBytes, Buffer.byteLength(clean, "utf8"));
    }),
  );

  it.effect("writes a file with -o and replaces a file with --in-place", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const dir = yield* fs.makeTempDirectoryScoped();
      const source = join(dir, "in.html");
      const target = join(dir, "out.html");
      yield* fs.writeFileString(source, clean);
      const outResult = yield* run(["bundle", source, "-o", target]);
      assert.strictEqual(outResult.code, 0);
      assert.strictEqual(yield* fs.readFileString(target), bundle(clean)[0]);
      const inPlace = yield* run(["bundle", source, "--in-place"]);
      assert.strictEqual(inPlace.code, 0);
      assert.strictEqual(yield* fs.readFileString(source), bundle(clean)[0]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects --in-place with stdin", () =>
    Effect.gen(function* () {
      const result = yield* run(["bundle", "-", "--in-place"], clean);
      assert.strictEqual(result.code, 2);
      assert.include(result.stderr, "--in-place needs a file");
    }),
  );

  it.effect("fails on a missing file", () =>
    Effect.gen(function* () {
      const result = yield* run(["bundle", "/no/such/file.html"]);
      assert.strictEqual(result.code, 2);
      assert.include(result.stderr, "cannot read /no/such/file.html");
    }),
  );
});

describe("pressbed-ui check", () => {
  it.effect("passes a clean page", () =>
    Effect.gen(function* () {
      const result = yield* run(["check", "-"], bundle(clean)[0]);
      assert.strictEqual(result.code, 0);
      assert.include(result.stdout, "0 errors, 0 warnings");
    }),
  );

  it.effect("fails an unsafe page", () =>
    Effect.gen(function* () {
      const result = yield* run(["check", "-"], unsafe);
      assert.strictEqual(result.code, 1);
      assert.include(result.stdout, "error ui-script");
    }),
  );

  it.effect("fails warnings only with --strict", () =>
    Effect.gen(function* () {
      const stale = bundle(clean)[0].replace(
        /data-tailplan-ui="[^"]*"/u,
        'data-tailplan-ui="0.9.0"',
      );
      const loose = yield* run(["check", "-"], stale);
      const strict = yield* run(["check", "-", "--strict"], stale);
      assert.strictEqual(loose.code, 0);
      assert.strictEqual(strict.code, 1);
      assert.include(strict.stdout, "warning ui-stale-bundle");
    }),
  );

  it.effect("prints a JSON report", () =>
    Effect.gen(function* () {
      const result = yield* run(["check", "-", "--json"], unsafe);
      assert.strictEqual(result.code, 1);
      const doc = decodeCheck(decodeJson(result.stdout));
      assert.deepStrictEqual(doc, { ok: false, file: "-" });
    }),
  );

  it.effect("gates interactive=app inline scripts behind --allow-custom-js", () =>
    Effect.gen(function* () {
      const appPage = page(
        '<meta name="pressbed-ui" content="1 interactive=app">',
        '<button type="button" id="b">0</button><script>document.getElementById("b").onclick=()=>{}</script>',
      );
      const bundledApp = bundle(appPage)[0];
      const denied = yield* run(["verify", "-", "--strict"], bundledApp);
      assert.strictEqual(denied.code, 1);
      assert.include(denied.stdout, "error ui-custom-js-unapproved");

      const allowed = yield* run(["verify", "-", "--strict", "--allow-custom-js"], bundledApp);
      assert.strictEqual(allowed.code, 0, allowed.stdout);
      assert.include(allowed.stdout, "0 errors, 0 warnings");

      const badApp = bundle(
        page(
          '<meta name="pressbed-ui" content="1 interactive=app">',
          '<script>fetch("https://example.test/data")</script>',
        ),
      )[0];
      const rejected = yield* run(["verify", "-", "--strict", "--allow-custom-js"], badApp);
      assert.strictEqual(rejected.code, 1);
      assert.include(rejected.stdout, "error ui-app-unsafe-script");
    }),
  );

  it.effect("fails external assets by default and allows them with --allow-external-assets", () =>
    Effect.gen(function* () {
      const extPage = bundle(
        page(optIn, '<img src="https://cdn.example.test/pic.png" alt="pic">').replace(
          "</head>",
          '<link rel="stylesheet" href="https://cdn.example.test/x.css"></head>',
        ),
      )[0];
      const denied = yield* run(["verify", "-", "--strict"], extPage);
      assert.strictEqual(denied.code, 1);
      assert.include(denied.stdout, "error ui-external-asset");

      const allowed = yield* run(["verify", "-", "--strict", "--allow-external-assets"], extPage);
      assert.strictEqual(allowed.code, 0, allowed.stdout);
      assert.include(allowed.stdout, "0 errors, 0 warnings");
    }),
  );
});

describe("pressbed-ui catalog", () => {
  it.effect("trims legacy and wireframe slots by default and returns all with --all", () =>
    Effect.gen(function* () {
      const trimmed = yield* run(["catalog", "--json"]);
      assert.strictEqual(trimmed.code, 0);
      assert.isBelow(Buffer.byteLength(trimmed.stdout, "utf8"), 8192);
      const doc = decodeCount(decodeJson(trimmed.stdout));
      assert.strictEqual(doc.count, defaultCatalogItems().length);
      for (const item of doc.items) {
        assert.notStrictEqual(item.category, "wireframes");
        assert.isFalse(LEGACY_PURE_SPACE_SLOTS.has(item.slot));
      }

      const full = yield* run(["catalog", "--all", "--json"]);
      assert.strictEqual(full.code, 0);
      const fullDoc = decodeCount(decodeJson(full.stdout));
      assert.strictEqual(fullDoc.count, catalog().items.length);

      const wf = yield* run(["catalog", "--category", "wireframes", "--json"]);
      assert.strictEqual(wf.code, 0);
      const wfDoc = decodeCount(decodeJson(wf.stdout));
      assert.isAbove(wfDoc.count, 0);
      assert.isTrue(wfDoc.items.every((item) => item.category === "wireframes"));

      const card = yield* run(["catalog", "--slot", "card"]);
      assert.strictEqual(card.code, 0);
      assert.include(card.stdout, "card");
    }),
  );

  it.effect("shows one slot", () =>
    Effect.gen(function* () {
      const result = yield* run(["catalog", "--slot", "stat-strip"]);
      assert.strictEqual(result.code, 0);
      assert.include(result.stdout, "stat-strip");
    }),
  );

  it.effect("suggests a close slot for a typo", () =>
    Effect.gen(function* () {
      const result = yield* run(["catalog", "--slot", "statt"]);
      assert.strictEqual(result.code, 2);
      assert.include(result.stderr, "Did you mean");
    }),
  );

  it.effect("rejects an unknown category", () =>
    Effect.gen(function* () {
      const result = yield* run(["catalog", "--category", "nope"]);
      assert.strictEqual(result.code, 2);
    }),
  );

  it.effect("lists the design catalog with --designs", () =>
    Effect.gen(function* () {
      const result = yield* run(["catalog", "--designs"]);
      assert.strictEqual(result.code, 0);
      for (const heading of [
        "Launch packs (4)",
        "Archetypes (6)",
        "Curated pairings (12)",
        "Intent routing",
      ]) {
        assert.include(result.stdout, heading);
      }
      for (const pack of ["press", "grid", "studio", "index"]) {
        assert.include(result.stdout, pack);
      }
      for (const archetype of C.ARCHETYPE_IDS) {
        assert.include(result.stdout, archetype);
      }
      assert.include(result.stdout, "Parts:");
      for (const role of ["default", "alternative"]) {
        assert.include(result.stdout, role);
      }
      for (const intent of C.SELECTION_INTENTS) {
        assert.include(result.stdout, intent);
      }
    }),
  );

  it.effect("prints the design catalog as JSON with --designs --json", () =>
    Effect.gen(function* () {
      const result = yield* run(["catalog", "--designs", "--json"]);
      assert.strictEqual(result.code, 0);
      const doc = decodeDesigns(decodeJson(result.stdout));
      assert.strictEqual(doc.version, UI_VERSION);
      assert.strictEqual(doc.contractVersion, C.DESIGN_CONTRACT_VERSION);
      assert.deepStrictEqual(
        doc.packs.map((pack) => pack.id),
        ["press", "grid", "studio", "index"],
      );
      assert.deepStrictEqual(
        doc.legacyPacks.map((pack) => pack.id),
        ["warm-editorial"],
      );
      assert.deepStrictEqual(
        doc.archetypes.map((archetype) => archetype.id),
        [...C.ARCHETYPE_IDS],
      );
      for (const archetype of doc.archetypes) {
        assert.isTrue(C.isArchetypeId(archetype.id));
        if (C.isArchetypeId(archetype.id)) {
          assert.deepStrictEqual(archetype.dataParts, ARCHETYPE_DATA_PARTS[archetype.id]);
        }
      }
      assert.strictEqual(doc.pairings.length, 12);
      assert.strictEqual(doc.selectionPolicy.schemaVersion, 2);
    }),
  );
});

describe("pressbed-ui init", () => {
  const assertCleanStarter = (html: string) => {
    for (const token of fabricated) assert.notInclude(html, token);
    const [bundled] = bundle(html);
    const report = verifyHtml(bundled);
    assert.isTrue(report.ok, JSON.stringify({ errors: report.errors, warnings: report.warnings }));
  };

  it.effect("writes a pure-space Press / Article starter", () =>
    Effect.gen(function* () {
      const result = yield* run(["init", "-", "--pack", "press", "--archetype", "article"]);
      assert.strictEqual(result.code, 0);
      assert.include(
        result.stdout,
        '<meta name="pressbed-ui" content="1 pack=press archetype=article">',
      );
      assert.include(result.stdout, '<p data-part="folio">Article</p>');
      assert.include(result.stdout, '<p data-part="byline">');
      assert.include(result.stdout, '<section data-part="body">');
      assert.include(result.stdout, 'data-align="end"');
      assert.include(result.stdout, '<figure data-slot="viz">');
      assert.include(result.stdout, 'data-part="sources"');
      assertCleanStarter(result.stdout);
    }),
  );

  it.effect("writes a pure-space Grid / Decision starter", () =>
    Effect.gen(function* () {
      const result = yield* run(["init", "-", "--archetype", "decision", "--pack", "grid"]);
      assert.strictEqual(result.code, 0);
      assert.include(
        result.stdout,
        '<meta name="pressbed-ui" content="1 pack=grid archetype=decision">',
      );
      assert.include(result.stdout, '<h2 data-part="eyeline">Decision control</h2>');
      assert.include(result.stdout, '<dl data-part="control">');
      assert.include(result.stdout, '<section data-part="columns">');
      assertCleanStarter(result.stdout);
    }),
  );

  it.effect("defaults an archetype to its default pack", () =>
    Effect.gen(function* () {
      const result = yield* run(["init", "-", "--archetype", "decision"]);
      assert.strictEqual(result.code, 0);
      assert.include(
        result.stdout,
        '<meta name="pressbed-ui" content="1 pack=grid archetype=decision">',
      );
      assert.notInclude(result.stdout, "<style>");
      assertCleanStarter(result.stdout);
    }),
  );

  it.effect("writes a minimal bare HTML5 starter with --bare", () =>
    Effect.gen(function* () {
      const result = yield* run(["init", "-", "--bare", "--title", "Bare page"]);
      assert.strictEqual(result.code, 0);
      assert.include(result.stdout, '<meta name="pressbed-ui" content="1">');
      assert.include(result.stdout, "<main><h1>Bare page</h1><p>Start writing here.</p></main>");
      assert.notInclude(result.stdout, "data-part");
      assertCleanStarter(result.stdout);
    }),
  );

  it.effect("defaults to Press / Article with a clean starter", () =>
    Effect.gen(function* () {
      const result = yield* run(["init", "-"]);
      assert.strictEqual(result.code, 0);
      assert.include(
        result.stdout,
        '<meta name="pressbed-ui" content="1 pack=press archetype=article">',
      );
      assert.notInclude(result.stdout, "<style>");
      assertCleanStarter(result.stdout);
    }),
  );

  it.effect("omits pack and archetype when a theme or surface is given", () =>
    Effect.gen(function* () {
      const result = yield* run(["init", "-", "--theme", "graphite"]);
      assert.strictEqual(result.code, 0);
      assert.include(result.stdout, '<meta name="pressbed-ui" content="1">');
      assert.include(result.stdout, 'data-ui-theme="graphite"');
      assert.notInclude(result.stdout, "pack=");
      assert.notInclude(result.stdout, "archetype=");
      assertCleanStarter(result.stdout);
    }),
  );

  it.effect("keeps warm-editorial as a pack without an archetype", () =>
    Effect.gen(function* () {
      const result = yield* run(["init", "-", "--pack", "warm-editorial"]);
      assert.strictEqual(result.code, 0);
      assert.include(result.stdout, '<meta name="pressbed-ui" content="1 pack=warm-editorial">');
      assert.notInclude(result.stdout, "archetype=");
      assertCleanStarter(result.stdout);
    }),
  );

  it.effect("verifies every archetype starter cleanly for default and --full", () =>
    Effect.gen(function* () {
      const collectDataParts = (html: string): Map<string, Array<string>> => {
        const parts = new Map<string, Array<string>>();
        class DataPartCollector extends Parser {
          protected override start(tag: string, attrs: ReadonlyMap<string, string>): void {
            const part = attrs.get("data-part");
            if (part === undefined) return;
            const list = parts.get(part) ?? [];
            list.push(tag);
            parts.set(part, list);
          }
        }
        new DataPartCollector().parse(html);
        return parts;
      };
      for (const archetype of C.ARCHETYPE_IDS) {
        const pack = C.ARCHETYPES[archetype].defaultPack;
        for (const extra of [[], ["--full"]] as const) {
          const result = yield* run(["init", "-", "--archetype", archetype, ...extra]);
          assert.strictEqual(result.code, 0);
          assert.include(
            result.stdout,
            `<meta name="pressbed-ui" content="1 pack=${pack} archetype=${archetype}">`,
          );
          const actualParts = collectDataParts(result.stdout);
          for (const entry of ARCHETYPE_DATA_PARTS[archetype]) {
            const tags = actualParts.get(entry.part) ?? [];
            if (entry.part !== "dot-plot" && entry.part !== "digest") {
              assert.isAbove(tags.length, 0, `${archetype} missing data-part="${entry.part}"`);
            }
            for (const tag of tags) {
              assert.strictEqual(
                tag,
                entry.element,
                `${archetype} data-part="${entry.part}" emitted <${tag}>, catalog declares <${entry.element}>`,
              );
            }
          }
          assert.include(result.stdout, "<details>");
          assert.include(result.stdout, 'data-align="end"');
          assert.include(result.stdout, "data-viz-data");
          assertCleanStarter(result.stdout);
        }
      }
      const conflict = yield* run(["init", "-", "--bare", "--full"]);
      assert.strictEqual(conflict.code, 2);
      assert.include(conflict.stderr, "give --full or --bare, not both");
    }),
  );

  it.effect("rejects an unsupported pairing with both supported packs", () =>
    Effect.gen(function* () {
      const result = yield* run(["init", "-", "--pack", "grid", "--archetype", "article"]);
      assert.strictEqual(result.code, 2);
      assert.include(result.stderr, 'Pack "grid" does not support archetype "article".');
      assert.include(result.stderr, '"press"');
      assert.include(result.stderr, '"studio"');
    }),
  );

  it.effect("rejects unknown packs and archetypes", () =>
    Effect.gen(function* () {
      const badPack = yield* run(["init", "-", "--pack", "nope"]);
      assert.strictEqual(badPack.code, 2);
      assert.include(badPack.stderr, 'unknown pack "nope"');
      const badArchetype = yield* run(["init", "-", "--archetype", "nope"]);
      assert.strictEqual(badArchetype.code, 2);
      assert.include(badArchetype.stderr, 'unknown archetype "nope"');
    }),
  );

  it.effect("prints pack, archetype, and bare in the JSON report", () =>
    Effect.gen(function* () {
      const result = yield* run(["init", "-", "--archetype", "spec", "--json"]);
      assert.strictEqual(result.code, 0);
      const doc = decodeInit(decodeJson(result.stdout));
      assert.isTrue(doc.ok);
      assert.strictEqual(doc.pack, "grid");
      assert.strictEqual(doc.archetype, "spec");
      assert.isFalse(doc.bare);
      assert.isTrue(doc.full);
      assertCleanStarter(doc.html);
      const bare = yield* run(["init", "-", "--bare", "--json"]);
      const bareDoc = decodeInit(decodeJson(bare.stdout));
      assert.strictEqual(bareDoc.pack, null);
      assert.strictEqual(bareDoc.archetype, null);
      assert.isTrue(bareDoc.bare);
      assert.isFalse(bareDoc.full);
      assertCleanStarter(bareDoc.html);
    }),
  );
});

describe("pressbed-ui tokens", () => {
  it.effect("matches the library for a theme", () =>
    Effect.gen(function* () {
      const result = yield* run(["tokens", "--theme", "graphite", "--mode", "light", "--json"]);
      assert.strictEqual(result.code, 0);
      const doc = decodeTokens(decodeJson(result.stdout));
      assert.deepStrictEqual(doc.modes.light, T.modeTokens("theme", "graphite", "light"));
    }),
  );

  it.effect("checks contrast with --check", () =>
    Effect.gen(function* () {
      const result = yield* run(["tokens", "--check"]);
      assert.strictEqual(result.code, 0);
      assert.include(result.stdout, "pass");
    }),
  );

  it.effect("checks every context with --all", () =>
    Effect.gen(function* () {
      const result = yield* run(["tokens", "--all"]);
      assert.strictEqual(result.code, 0);
      assert.include(result.stdout, "0 failures");
    }),
  );

  it.effect("rejects an unknown theme and prints error JSON with --json", () =>
    Effect.gen(function* () {
      const result = yield* run(["tokens", "--theme", "nope", "--json"]);
      assert.strictEqual(result.code, 2);
      assert.include(result.stderr, "pressbed-ui: unknown theme");
      const doc = decodeError(decodeJson(result.stdout));
      assert.isFalse(doc.ok);
    }),
  );

  it.effect("rejects a bad seed", () =>
    Effect.gen(function* () {
      const result = yield* run(["tokens", "--seed", "banana"]);
      assert.strictEqual(result.code, 2);
      assert.include(result.stderr, "seed must be a hex color or a hue");
    }),
  );
});

describe("pressbed-ui program", () => {
  it.effect("exits 2 on an unknown command", () =>
    Effect.gen(function* () {
      const result = yield* run(["frobnicate"]);
      assert.strictEqual(result.code, 2);
    }),
  );
});

it.effect("renders chart files and stdin as strict fragments or standalone pages", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const dir = yield* fs.makeTempDirectoryScoped();
    const path = join(dir, "chart.json");
    const raw = JSON.stringify({
      id: "a",
      title: "Sales",
      data: [{ id: "a", label: "January", x: "Jan", y: 12 }],
      marks: [{ type: "bar" }],
    });
    yield* fs.writeFileString(path, raw);
    const fragment = yield* run(["chart", path]);
    assert.strictEqual(fragment.code, 0);
    assert.isTrue(verifyHtml(fragment.stdout).ok);
    for (const pack of C.PACK_IDS) {
      const page = yield* run(["chart", "-", "--page", "--pack", pack, "--json"], raw);
      assert.strictEqual(page.code, 0);
      const { html } = decodeBundle(decodeJson(page.stdout));
      assert.include(html, fragment.stdout);
      assert.include(html, "pack=" + pack);
      assert.isTrue(verifyHtml(html).ok);
    }
    const bad = yield* run(["chart", "-", "--json"], "{");
    assert.strictEqual(bad.code, 2);
    assert.isFalse(decodeError(decodeJson(bad.stdout)).ok);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

const decodeCharts = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      marks: Schema.Array(Schema.String),
      requiredFields: Schema.Struct({
        spec: Schema.Array(Schema.String),
        datum: Schema.Array(Schema.String),
        mark: Schema.Array(Schema.String),
      }),
      examples: Schema.Record(Schema.String, Schema.String),
      example: Schema.Unknown,
    }),
  ),
);

it.effect("lists comparison marks and renders the chart catalog examples through stdin", () =>
  Effect.gen(function* () {
    const plain = yield* run(["catalog", "--charts"]);
    const json = yield* run(["catalog", "--charts", "--json"]);
    assert.strictEqual(plain.code, 0);
    assert.strictEqual(json.code, 0);
    const doc = decodeCharts(json.stdout);
    assert.includeMembers([...doc.marks], ["dotX", "rangeX", "stackedBar", "dumbbellX", "slope"]);
    assert.deepStrictEqual(doc.requiredFields, CHART_REQUIRED_FIELDS);
    assert.deepStrictEqual(Object.keys(doc.examples).sort(), Object.keys(CHART_EXAMPLES).sort());
    assert.include(plain.stdout, "required");
    assert.include(plain.stdout, "Examples:");
    for (const key of [...doc.marks, "directLabels", "xScale", "y2", "valueLabel", "annotate"])
      assert.include(plain.stdout, key);
    for (const [family, spec] of Object.entries(doc.examples)) {
      assert.notInclude(spec, "\n", `${family} example must be 1 line`);
      assert.include(plain.stdout, family);
      const rendered = yield* run(["chart", "-", "--page"], spec);
      assert.strictEqual(rendered.code, 0, `${family} failed: ${rendered.stderr}`);
      assert.deepStrictEqual(verifyHtml(rendered.stdout).warnings, []);
    }
    const result = yield* run(["chart", "-", "--page"], JSON.stringify(doc.example));
    assert.strictEqual(result.code, 0);
    assert.include(result.stdout, 'data-mark="dumbbellX"');
    assert.deepStrictEqual(verifyHtml(result.stdout).warnings, []);
  }),
);
