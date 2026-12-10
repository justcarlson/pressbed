/**
 * Parity for the theme catalog and for renders over every theme, mode, layout and engine.
 * `fixtures/extras.json` holds values that the retired Python renderer produced. It is a frozen contract.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { ConfigProvider, Effect, Schema } from "effect";
import { dumps } from "@pressbed/ui/pyjson";
import {
  catalog,
  registry,
  resolve,
  resolveTypography,
  typographyCatalog,
  ThemeError,
} from "../src/catalog.ts";
import { render } from "../src/render.ts";

const Failure = Schema.Struct({ error: Schema.String });
const Success = Schema.Struct({
  htmlSha256: Schema.String,
  htmlBytes: Schema.Finite,
  frozen: Schema.Record(Schema.String, Schema.Json),
});
const Entry = Schema.Struct({
  engine: Schema.String,
  theme: Schema.String,
  mode: Schema.NullOr(Schema.String),
  layout: Schema.String,
  expected: Schema.Union([Failure, Success]),
});
const Extras = Schema.Struct({
  version: Schema.Literal(1),
  reading: Schema.String,
  brief: Schema.String,
  catalog: Schema.Json,
  typography: Schema.Json,
  renders: Schema.Array(Entry),
});

const extras = Schema.decodeUnknownSync(Schema.fromJsonString(Extras))(
  readFileSync(join(import.meta.dirname, "fixtures", "extras.json"), "utf8"),
);

const isFailure = Schema.is(Failure);
const isSuccess = Schema.is(Success);
const SORTED = { sortKeys: true, compact: true } as const;

const withEngine = (engine: string) =>
  Effect.provide(
    ConfigProvider.layer(ConfigProvider.fromUnknown({ TAILPLAN_RENDER_ENGINE: engine })),
  );

const renders = extras.renders.map((entry, at) => ({
  ...entry,
  label: `${at} ${entry.engine} ${entry.theme} ${entry.mode ?? "none"} ${entry.layout}`,
}));
const failures = renders.flatMap((entry) =>
  isFailure(entry.expected) ? [{ ...entry, expected: entry.expected }] : [],
);
const successes = renders.flatMap((entry) =>
  isSuccess(entry.expected) ? [{ ...entry, expected: entry.expected }] : [],
);

describe("theme catalog parity", () => {
  it.effect("matches the Python catalog", () =>
    Effect.gen(function* () {
      const actual = yield* catalog;
      assert.strictEqual(dumps(actual, SORTED), dumps(extras.catalog, SORTED));
    }),
  );

  it.effect("matches the Python typography catalog", () =>
    Effect.gen(function* () {
      const actual = yield* typographyCatalog;
      assert.strictEqual(dumps(actual, SORTED), dumps(extras.typography, SORTED));
    }),
  );

  it.effect("keeps theme and typography ids sorted", () =>
    Effect.gen(function* () {
      const themes = yield* registry();
      const ids = [...themes.keys()];
      assert.deepStrictEqual(ids, [...ids].sort());
      const preset = yield* resolveTypography(undefined);
      assert.strictEqual(preset.id, "serif-sans");
    }),
  );
});

describe("resolution errors", () => {
  it.effect("rejects an unknown theme", () =>
    Effect.gen(function* () {
      const fault = yield* resolve("nope").pipe(Effect.flip);
      assert.instanceOf(fault, ThemeError);
      assert.strictEqual(
        fault.message,
        "Unknown theme: nope. List themes with tailplan themes --json",
      );
    }),
  );

  it.effect("rejects a bad document type", () =>
    Effect.gen(function* () {
      const fault = yield* resolve("auto", "Bad Type").pipe(Effect.flip);
      assert.strictEqual(fault.message, "Invalid theme or document type");
    }),
  );

  it.effect("rejects an unknown typography preset", () =>
    Effect.gen(function* () {
      const fault = yield* resolveTypography("nope").pipe(Effect.flip);
      assert.strictEqual(
        fault.message,
        "Unknown typography preset. List presets with tailplan typography --json",
      );
    }),
  );

  it.effect("rejects a theme directory that does not exist", () =>
    Effect.gen(function* () {
      const fault = yield* registry("/nonexistent/pressbed-themes").pipe(Effect.flip);
      assert.strictEqual(fault.message, "Theme directory does not exist");
    }),
  );

  it.effect("rejects an unknown render engine", () =>
    Effect.gen(function* () {
      const fault = yield* render("# Hi", {}).pipe(withEngine("fancy"), Effect.flip);
      assert.strictEqual(fault.message, "TAILPLAN_RENDER_ENGINE must be ui or legacy");
    }),
  );

  it.effect("rejects bad render arguments", () =>
    Effect.gen(function* () {
      const empty = yield* render("  \n", {}).pipe(Effect.flip);
      assert.strictEqual(empty.message, "Content must be a nonempty string");
      const format = yield* render("x", { format: "html" }).pipe(Effect.flip);
      assert.strictEqual(format.message, "Format must be markdown or text");
      const layout = yield* render("x", { layout: "wide" }).pipe(Effect.flip);
      assert.strictEqual(layout.message, "Unknown layout. Supported layouts: reading, brief");
      const brief = yield* render("x", { layout: "brief", format: "text" }).pipe(Effect.flip);
      assert.strictEqual(brief.message, "The brief layout requires Markdown content");
      const mode = yield* render("x", { mode: "sepia" }).pipe(Effect.flip);
      assert.strictEqual(mode.message, "Mode must be auto, light, or dark");
    }),
  );
});

const CUSTOM = {
  schemaVersion: 1,
  id: "custom-light",
  version: 1,
  name: "Custom Light",
  variant: "Light",
  mode: "light",
  source: {
    url: "https://example.test/custom",
    revision: "1",
    license: "MIT",
    licenseFile: "licenses/custom.txt",
  },
  tokens: {
    background: "#ffffff",
    text: "#111111",
    heading: "#111111",
    accent: "#0a4fa0",
    surface: "#f4f4f4",
    border: "#cccccc",
    muted: "#444444",
    "code-background": "#f4f4f4",
    "code-text": "#111111",
  },
};

const withThemeDir = <A, E>(
  files: Readonly<Record<string, unknown>>,
  run: (dir: string) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const dir = mkdtempSync(join(tmpdir(), "pressbed-themes-"));
    for (const [name, value] of Object.entries(files)) writeFileSync(join(dir, name), dumps(value));
    const provider = ConfigProvider.layer(ConfigProvider.fromUnknown({ TAILPLAN_THEME_DIR: dir }));
    return yield* run(dir).pipe(
      Effect.provide(provider),
      Effect.ensuring(Effect.sync(() => rmSync(dir, { recursive: true, force: true }))),
    );
  });

describe("administrator themes", () => {
  it.effect("renders a custom v1 theme and pins its own mode", () =>
    withThemeDir({ "custom-light.json": CUSTOM }, () =>
      Effect.gen(function* () {
        const { frozen } = yield* render(extras.reading, { theme: "custom-light" });
        assert.strictEqual(frozen["id"], "custom-light");
        assert.strictEqual(frozen["mode"], "light");
        assert.strictEqual(frozen["schemaVersion"], 1);
        const themes = (yield* catalog).themes.map((theme) => theme.id);
        assert.include(themes, "custom-light");
      }),
    ),
  );

  it.effect("refuses another mode for a custom theme", () =>
    withThemeDir({ "custom-light.json": CUSTOM }, () =>
      Effect.gen(function* () {
        const fault = yield* render(extras.reading, { theme: "custom-light", mode: "dark" }).pipe(
          Effect.flip,
        );
        assert.strictEqual(fault.message, "Custom theme custom-light supports only light mode");
      }),
    ),
  );

  it.effect("refuses a duplicate theme id", () =>
    withThemeDir({ "a.json": CUSTOM, "b.json": CUSTOM }, () =>
      Effect.gen(function* () {
        const fault = yield* registry().pipe(Effect.flip);
        assert.strictEqual(fault.message, "Duplicate theme ID: custom-light");
      }),
    ),
  );

  it.effect("refuses a palette below the contrast floor", () =>
    withThemeDir(
      { "pale.json": { ...CUSTOM, id: "pale", tokens: { ...CUSTOM.tokens, text: "#eeeeee" } } },
      () =>
        Effect.gen(function* () {
          const fault = yield* registry().pipe(Effect.flip);
          assert.strictEqual(
            fault.message,
            "Invalid theme pale.json: pale: contrast below 4.5 for text/background",
          );
        }),
    ),
  );

  it.effect("refuses a palette that breaks the schema", () =>
    withThemeDir({ "bad.json": { ...CUSTOM, extra: true } }, () =>
      Effect.gen(function* () {
        const fault = yield* registry().pipe(Effect.flip);
        assert.strictEqual(fault.message, "Invalid theme bad.json: theme: unknown fields");
      }),
    ),
  );
});

describe("render parity across themes, modes, layouts and engines", () => {
  it("covers every generated render", () => {
    assert.strictEqual(failures.length + successes.length, extras.renders.length);
    assert.isAbove(successes.length, 0);
  });

  for (const entry of successes) {
    it.effect(`renders ${entry.label}`, () =>
      Effect.gen(function* () {
        const content = entry.layout === "brief" ? extras.brief : extras.reading;
        const { doc, frozen } = yield* render(content, {
          theme: entry.theme,
          mode: entry.mode ?? undefined,
          layout: entry.layout,
          filename: "case.md",
        }).pipe(withEngine(entry.engine));
        assert.strictEqual(
          createHash("sha256").update(doc, "utf8").digest("hex"),
          entry.expected.htmlSha256,
        );
        assert.strictEqual(Buffer.byteLength(doc, "utf8"), entry.expected.htmlBytes);
        assert.strictEqual(dumps(frozen, SORTED), dumps(entry.expected.frozen, SORTED));
      }),
    );
  }

  for (const entry of failures) {
    it.effect(`rejects ${entry.label}`, () =>
      Effect.gen(function* () {
        const content = entry.layout === "brief" ? extras.brief : extras.reading;
        const fault = yield* render(content, {
          theme: entry.theme,
          mode: entry.mode ?? undefined,
          layout: entry.layout,
          filename: "case.md",
        }).pipe(withEngine(entry.engine), Effect.flip);
        assert.strictEqual(fault.message, entry.expected.error);
      }),
    );
  }
});
