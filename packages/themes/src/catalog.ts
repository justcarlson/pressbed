/**
 * Palettes, typography presets, the selection policy and the theme catalog.
 * A port of `tailplan_themes/__init__.py` that reads the same JSON and CSS files.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { Config, Effect, Option, Predicate, Record, Schema } from "effect";
import * as Contract from "@pressbed/ui/contract";
import * as Solve from "@pressbed/ui/color/solve";
import * as Tokens from "@pressbed/ui/color/tokens";
import { pySum } from "@pressbed/ui/py";
import { pyRegex } from "@pressbed/ui/pyre";

/** The repository root: `packages/themes/src` is three levels below it. */
const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");
export const THEMES_DIR = join(REPO_ROOT, "tailplan_themes");
const UI_PALETTE_DIR = join(REPO_ROOT, "packages", "ui", "assets", "palettes");

export class ThemeError extends Schema.TaggedError<ThemeError>()("ThemeError", {
  message: Schema.String,
}) {}

const fail = (message: string): ThemeError => new ThemeError({ message });

export type LayoutId = "reading" | "brief";

export const LAYOUTS: Readonly<
  Record<LayoutId, { readonly version: number; readonly css: ReadonlyArray<string> }>
> = {
  reading: { version: 5, css: ["reading.css"] },
  brief: { version: 2, css: ["reading.css", "brief.css"] },
};
export const LAYOUT_IDS: ReadonlyArray<LayoutId> = ["reading", "brief"];
export const isLayout = (value: string): value is LayoutId => LAYOUT_IDS.some((id) => id === value);

export const RENDER_ENGINES = ["ui", "legacy"] as const;
export type RenderEngine = (typeof RENDER_ENGINES)[number];
export const MODES = ["auto", "light", "dark"] as const;

const byKey = <A>(a: readonly [string, A], b: readonly [string, A]): number =>
  a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;

// Types for the decoded assets.

const PaletteV1 = Schema.Struct({
  schemaVersion: Schema.Finite,
  id: Schema.String,
  version: Schema.Finite,
  name: Schema.String,
  variant: Schema.String,
  mode: Schema.Literals(["light", "dark"]),
  source: Schema.Record(Schema.String, Schema.String),
  tokens: Schema.Record(Schema.String, Schema.String),
});
export type PaletteV1 = Schema.Schema.Type<typeof PaletteV1>;

const Typography = Schema.Struct({
  schemaVersion: Schema.Finite,
  id: Schema.String,
  version: Schema.Finite,
  name: Schema.String,
  tokens: Schema.Record(Schema.String, Schema.String),
});
export type Typography = Schema.Schema.Type<typeof Typography>;

const SelectionChoice = Schema.Struct({
  pack: Contract.LaunchPackIdSchema,
  archetype: Contract.ArchetypeIdSchema,
});

const Selection = Schema.Struct({
  schemaVersion: Schema.Literals([1, 2]),
  fallback: Schema.String,
  documentTypes: Schema.Record(Schema.String, Schema.String),
  defaultPairing: Schema.optionalKey(SelectionChoice),
  intents: Schema.optionalKey(Schema.Record(Schema.String, SelectionChoice)),
});
export type Selection = Schema.Schema.Type<typeof Selection>;

const SELECTION_V1_KEYS = ["documentTypes", "fallback", "schemaVersion"];
const SELECTION_V2_ALLOWED_KEYS = [
  "defaultPairing",
  "documentTypes",
  "fallback",
  "intents",
  "schemaVersion",
];
const SELECTION_V2_REQUIRED_KEYS = ["documentTypes", "fallback", "schemaVersion"];

const selectionKeysValid = (raw: Rec): boolean => {
  const present = Object.keys(raw);
  if (raw["schemaVersion"] === 1) return present.sort().join() === SELECTION_V1_KEYS.join();
  if (raw["schemaVersion"] !== 2) return false;
  return (
    present.every((key) => SELECTION_V2_ALLOWED_KEYS.includes(key)) &&
    SELECTION_V2_REQUIRED_KEYS.every((key) => Object.hasOwn(raw, key))
  );
};

const TypographySelection = Schema.Struct({ schemaVersion: Schema.Finite, default: Schema.String });
export type TypographySelection = Schema.Schema.Type<typeof TypographySelection>;

const decodePalette = Schema.decodeUnknownSync(PaletteV1);
const decodeTypography = Schema.decodeUnknownSync(Typography);
const decodeTypographySelection = Schema.decodeUnknownSync(TypographySelection);
const decodeSelection = Schema.decodeUnknownOption(Selection);
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const RawPreset = Schema.Record(Schema.String, Schema.Json);
const decodeRawPreset = Schema.decodeUnknownSync(Schema.fromJsonString(RawPreset));

type PigmentPalette =
  ReturnType<typeof Tokens.presets> extends ReadonlyMap<string, infer P> ? P : never;
type Rec = Readonly<Record<string, unknown>>;
const isRec = (value: unknown): value is Rec => Predicate.isObject(value);

/** Look up a key that the data guarantees. A miss is a broken checkout and a defect. */
export const need = <A>(record: Readonly<Record<string, A>>, key: string): A =>
  Option.getOrThrow(Record.get(record, key));

// Environment.

const envString = (name: string): Effect.Effect<string, ThemeError> =>
  Config.String(name).pipe(
    Config.withDefault(""),
    Effect.mapError(() => fail(`Cannot read the ${name} setting`)),
  );

/** The active render engine: `ui` (default) or `legacy`. */
export const renderEngine: Effect.Effect<RenderEngine, ThemeError> = Effect.gen(function* () {
  const raw = (yield* envString("TAILPLAN_RENDER_ENGINE")).trim().toLowerCase();
  const value = raw === "" ? "ui" : raw;
  if (value === "ui" || value === "legacy") return value;
  return yield* fail("TAILPLAN_RENDER_ENGINE must be ui or legacy");
});

// Asset access.

/** Read a theme asset as text. */
export const readAsset = (path: string): Effect.Effect<string, ThemeError> =>
  Effect.try({
    try: () => readFileSync(path, "utf8"),
    catch: () => fail(`Missing or unreadable theme asset: ${basename(path)}`),
  });

const jsonAsset = (path: string): Effect.Effect<unknown, ThemeError> =>
  readAsset(path).pipe(
    Effect.flatMap((text) =>
      decodeJson(text).pipe(Effect.mapError(() => fail(`Invalid theme asset: ${basename(path)}`))),
    ),
  );

const isFile = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false })?.isFile() === true;
const isDirectory = (path: string): boolean =>
  statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
const jsonNames = (dir: string): ReadonlyArray<string> =>
  readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort();

// Pigment presets.

let rawPresetCache: ReadonlyMap<string, Readonly<Record<string, Schema.Json>>> | undefined;

/** The Pigment presets as the JSON files hold them. The frozen metadata hashes this raw form. */
export const rawPresets = (): ReadonlyMap<string, Readonly<Record<string, Schema.Json>>> => {
  if (Predicate.isNotUndefined(rawPresetCache)) return rawPresetCache;
  const out = new Map<string, Readonly<Record<string, Schema.Json>>>();
  for (const name of jsonNames(UI_PALETTE_DIR)) {
    const doc = decodeRawPreset(readFileSync(join(UI_PALETTE_DIR, name), "utf8"));
    const id = doc["id"];
    if (Predicate.isString(id)) out.set(id, doc);
  }
  rawPresetCache = out;
  return out;
};

/** Designer Pigment families by id. Wireframe-only presets are left out. */
export const pigmentFamilies = (): ReadonlyMap<string, PigmentPalette> =>
  new Map([...Tokens.presets()].filter(([, doc]) => doc.kind === "designer").sort(byKey));

/** The nine document token roles that a Pigment preset solves to in one mode. */
export const solvedSummary = (presetId: string, mode: Solve.Mode): Record<string, string> => {
  const solved = Tokens.modeTokens("theme", presetId, mode);
  return {
    background: need(solved, "background"),
    text: need(solved, "foreground"),
    heading: need(solved, "heading"),
    accent: need(solved, "primary-ink"),
    surface: need(solved, "card"),
    border: need(solved, "border"),
    muted: need(solved, "muted-foreground"),
    "code-background": need(solved, "code-background"),
    "code-text": need(solved, "code-foreground"),
  };
};

// A small JSON Schema checker for the theme and typography schemas.

const regexCache = new Map<string, RegExp>();
const fullPattern = (pattern: string): RegExp => {
  const hit = regexCache.get(pattern);
  if (Predicate.isNotUndefined(hit)) return hit;
  const compiled = pyRegex(`^(?:${pattern})$`, "");
  regexCache.set(pattern, compiled);
  return compiled;
};

const reprList = (items: ReadonlyArray<unknown>): string =>
  `[${items.map((item) => (Predicate.isString(item) ? `'${item}'` : String(item))).join(", ")}]`;

const codePoints = (text: string): number => Array.from(text).length;

const numberField = (schema: Rec, key: string, fallback: number): number => {
  const value = schema[key];
  return Predicate.isNumber(value) ? value : fallback;
};

/** Return the first problem in `value`, or none. Mirrors the Python `_validate`. */
const validateNode = (value: unknown, schemaNode: unknown, path: string): Option.Option<string> => {
  const schema: Rec = isRec(schemaNode) ? schemaNode : {};
  if ("const" in schema && !(Number.isInteger(value) && value === schema["const"])) {
    return Option.some(`${path}: unsupported schema version`);
  }
  const allowed = schema["enum"];
  if (Array.isArray(allowed) && !allowed.includes(value)) {
    return Option.some(`${path}: expected one of ${reprList(allowed)}`);
  }
  const kind = schema["type"];
  if (kind === "object") {
    if (!isRec(value)) return Option.some(`${path}: expected object`);
    const required = Array.isArray(schema["required"]) ? schema["required"] : [];
    if (required.some((key) => !Predicate.isString(key) || !Object.hasOwn(value, key))) {
      return Option.some(`${path}: missing required fields`);
    }
    const properties = isRec(schema["properties"]) ? schema["properties"] : {};
    if (
      schema["additionalProperties"] === false &&
      Object.keys(value).some((key) => !Object.hasOwn(properties, key))
    ) {
      return Option.some(`${path}: unknown fields`);
    }
    for (const [key, item] of Object.entries(value)) {
      const problem = validateNode(item, properties[key], `${path}.${key}`);
      if (Option.isSome(problem)) return problem;
    }
    return Option.none();
  }
  if (kind === "string") {
    const length = Predicate.isString(value) ? codePoints(value) : -1;
    if (
      !Predicate.isString(value) ||
      length < numberField(schema, "minLength", 0) ||
      length > numberField(schema, "maxLength", 10000)
    ) {
      return Option.some(`${path}: invalid string`);
    }
    const pattern = schema["pattern"];
    if (Predicate.isString(pattern) && !fullPattern(pattern).test(value)) {
      return Option.some(`${path}: invalid value`);
    }
    return Option.none();
  }
  if (
    kind === "integer" &&
    !(Number.isInteger(value) && Number(value) >= numberField(schema, "minimum", 0))
  ) {
    return Option.some(`${path}: invalid integer`);
  }
  return Option.none();
};

const TYPOGRAPHY_SELECTION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "default"],
  properties: { schemaVersion: { const: 1 }, default: { type: "string" } },
};

// Palettes.

const luminance = (color: string): number => {
  const rgb = [1, 3, 5].map((at) => Number.parseInt(color.slice(at, at + 2), 16) / 255);
  const linear = rgb.map((v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  const weights = [0.2126, 0.7152, 0.0722];
  return pySum(linear.map((v, at) => v * (weights[at] ?? 0)));
};

/** WCAG contrast ratio of two `#rrggbb` colors. */
export const contrast = (first: string, second: string): number => {
  const [low, high] = [luminance(first), luminance(second)].sort((a, b) => a - b);
  return ((high ?? 0) + 0.05) / ((low ?? 0) + 0.05);
};

const CONTRAST_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["text", "background"],
  ["heading", "background"],
  ["accent", "background"],
  ["muted", "background"],
  ["text", "surface"],
  ["accent", "surface"],
  ["code-text", "code-background"],
];

/** Check a palette against the schema and the contrast floor. */
export const validateTheme = (theme: unknown): Effect.Effect<PaletteV1, ThemeError> =>
  Effect.gen(function* () {
    const schema = yield* jsonAsset(join(THEMES_DIR, "schema.json"));
    const problem = validateNode(theme, schema, "theme");
    if (Option.isSome(problem)) return yield* fail(problem.value);
    const palette = decodePalette(theme);
    for (const [foreground, background] of CONTRAST_PAIRS) {
      if (contrast(need(palette.tokens, foreground), need(palette.tokens, background)) < 4.5) {
        return yield* fail(`${palette.id}: contrast below 4.5 for ${foreground}/${background}`);
      }
    }
    return palette;
  });

const loadTheme = (path: string): Effect.Effect<PaletteV1, ThemeError> =>
  jsonAsset(path).pipe(
    Effect.flatMap(validateTheme),
    Effect.mapError((fault) => fail(`Invalid theme ${basename(path)}: ${fault.message}`)),
  );

/** Load every JSON file in the built-in folder and an optional extra folder. No id may repeat. */
const loadFolders = <A extends { readonly id: string }>(
  label: "Theme" | "Typography",
  builtIn: string,
  extra: string,
  load: (path: string) => Effect.Effect<A, ThemeError>,
): Effect.Effect<ReadonlyMap<string, A>, ThemeError> =>
  Effect.gen(function* () {
    const directories = [builtIn];
    if (extra !== "") {
      if (!isDirectory(extra)) return yield* fail(`${label} directory does not exist`);
      directories.push(extra);
    }
    const result = new Map<string, A>();
    for (const directory of directories) {
      for (const name of jsonNames(directory)) {
        const item = yield* load(join(directory, name));
        if (result.has(item.id))
          return yield* fail(`Duplicate ${label.toLowerCase()} ID: ${item.id}`);
        result.set(item.id, item);
      }
    }
    return new Map([...result].sort(byKey));
  });

/** Discover the built-in palettes and the optional administrator palettes. None may override another. */
export const registry = (
  extraDir?: string | undefined,
): Effect.Effect<ReadonlyMap<string, PaletteV1>, ThemeError> =>
  Effect.gen(function* () {
    const extra = extraDir ?? (yield* envString("TAILPLAN_THEME_DIR"));
    return yield* loadFolders("Theme", join(THEMES_DIR, "palettes"), extra, loadTheme);
  });

/** Load and check the selection policy. */
export const policy = (
  themes: ReadonlyMap<string, PaletteV1>,
): Effect.Effect<Selection, ThemeError> =>
  Effect.gen(function* () {
    const raw = yield* jsonAsset(join(THEMES_DIR, "selection.json"));
    if (!isRec(raw) || !selectionKeysValid(raw)) {
      return yield* fail("Invalid theme selection policy");
    }
    if (!isRec(raw["documentTypes"])) return yield* fail("Invalid document type policy");
    const decoded = decodeSelection(raw);
    if (Option.isNone(decoded)) {
      return yield* fail("Selection policy references an unknown theme");
    }
    const selection = decoded.value;
    const intentPacks =
      selection.intents === undefined
        ? []
        : Object.values(selection.intents).map((choice) => choice.pack);
    const referenced = [
      selection.fallback,
      ...Object.values(selection.documentTypes),
      ...(selection.defaultPairing === undefined ? [] : [selection.defaultPairing.pack]),
      ...intentPacks,
    ];
    const known = (id: string): boolean => themes.has(id) || Contract.isPackId(id);
    if (referenced.some((id) => !known(id))) {
      return yield* fail("Selection policy references an unknown theme");
    }
    return selection;
  });

const DOCUMENT_TYPE = /^[a-z][a-z0-9-]{0,63}$/;

export const isDocumentType = (value: string): boolean =>
  DOCUMENT_TYPE.test(value) || Contract.isSelectionIntent(value);

/** The theme id that a theme name and document type select. */
export const selectId = (rules: Selection, theme: string, documentType: string): string => {
  if (theme !== "auto") return theme;
  const routed =
    rules.intents === undefined
      ? undefined
      : Option.getOrUndefined(Record.get(rules.intents, documentType));
  if (routed !== undefined) return routed.pack;
  return Record.get(rules.documentTypes, documentType).pipe(Option.getOrElse(() => rules.fallback));
};

/** Resolve a theme name, or `auto` with a document type, to a palette. */
export const resolve = (
  theme: string = "auto",
  documentType: string = "document",
  themes?: ReadonlyMap<string, PaletteV1> | undefined,
): Effect.Effect<PaletteV1, ThemeError> =>
  Effect.gen(function* () {
    const known = themes ?? (yield* registry());
    if (!isDocumentType(documentType)) return yield* fail("Invalid theme or document type");
    const rules = yield* policy(known);
    const ident = selectId(rules, theme, documentType);
    const palette = known.get(ident);
    if (Predicate.isUndefined(palette))
      return yield* fail(`Unknown theme: ${ident}. List themes with tailplan themes --json`);
    return palette;
  });

// Typography.

/** Check a typography preset against its schema. */
export const validateTypography = (preset: unknown): Effect.Effect<Typography, ThemeError> =>
  Effect.gen(function* () {
    const schema = yield* jsonAsset(join(THEMES_DIR, "typography-schema.json"));
    const problem = validateNode(preset, schema, "typography");
    if (Option.isSome(problem)) return yield* fail(problem.value);
    return decodeTypography(preset);
  });

/** Discover the font presets. A preset holds font stacks only, never CSS declarations. */
export const typographyRegistry = (
  extraDir?: string | undefined,
): Effect.Effect<ReadonlyMap<string, Typography>, ThemeError> =>
  Effect.gen(function* () {
    const directory = join(THEMES_DIR, "typography");
    for (const name of ["serif-sans.json", "all-sans.json"]) {
      if (!isFile(join(directory, name))) return yield* fail(`Missing typography asset: ${name}`);
    }
    const extra = extraDir ?? (yield* envString("TAILPLAN_TYPOGRAPHY_DIR"));
    return yield* loadFolders("Typography", directory, extra, (path) =>
      jsonAsset(path).pipe(Effect.flatMap(validateTypography)),
    );
  });

/** Load and check the default typography policy. */
export const typographyPolicy = (
  presets: ReadonlyMap<string, Typography>,
): Effect.Effect<TypographySelection, ThemeError> =>
  Effect.gen(function* () {
    const rules = yield* jsonAsset(join(THEMES_DIR, "typography-selection.json"));
    const problem = validateNode(rules, TYPOGRAPHY_SELECTION_SCHEMA, "typography selection");
    if (Option.isSome(problem)) return yield* fail(problem.value);
    const selection = decodeTypographySelection(rules);
    if (!presets.has(selection.default))
      return yield* fail("Typography policy references an unknown preset");
    return selection;
  });

export interface TypographyCatalog {
  readonly ok: true;
  readonly schemaVersion: 1;
  readonly typography: ReadonlyArray<Typography>;
  readonly typographySelection: TypographySelection;
}

export const typographyCatalog: Effect.Effect<TypographyCatalog, ThemeError> = Effect.gen(
  function* () {
    const presets = yield* typographyRegistry();
    const typographySelection = yield* typographyPolicy(presets);
    return { ok: true, schemaVersion: 1, typography: [...presets.values()], typographySelection };
  },
);

/** Resolve a typography preset id, or the default when none is given. */
export const resolveTypography = (
  typography?: string | undefined,
): Effect.Effect<Typography, ThemeError> =>
  Effect.gen(function* () {
    const presets = yield* typographyRegistry();
    const rules = yield* typographyPolicy(presets);
    const ident = typography ?? rules.default;
    const preset = presets.get(ident);
    if (Predicate.isUndefined(preset)) {
      return yield* fail("Unknown typography preset. List presets with tailplan typography --json");
    }
    return preset;
  });

// The catalog.

export interface ThemeEntry {
  readonly schemaVersion: number;
  readonly id: string;
  readonly version: number;
  readonly name: string;
  readonly variant: string;
  readonly mode: string;
  readonly modes?: ReadonlyArray<string>;
  readonly source: Readonly<Record<string, unknown>>;
  readonly tokens: Readonly<Record<string, string>>;
}

export interface ThemeCatalog extends TypographyCatalog {
  readonly engine: RenderEngine;
  readonly themes: ReadonlyArray<ThemeEntry>;
  readonly selection: Selection;
  readonly layouts: ReadonlyArray<{ readonly id: LayoutId; readonly version: number }>;
}

/** The catalog of themes, typography, layouts and the selection policy. */
export const catalog: Effect.Effect<ThemeCatalog, ThemeError> = Effect.gen(function* () {
  const engine = yield* renderEngine;
  const themes = yield* registry();
  const families = pigmentFamilies();
  for (const id of LAYOUT_IDS) {
    for (const name of need(LAYOUTS, id).css) yield* readAsset(join(THEMES_DIR, name));
  }
  const combined = new Map<string, ThemeEntry>();
  for (const [ident, palette] of themes) {
    combined.set(ident, families.has(ident) ? { ...palette, modes: [...MODES] } : { ...palette });
  }
  const presets = rawPresets();
  for (const [ident, preset] of families) {
    if (combined.has(ident)) continue;
    const source = presets.get(ident)?.["source"];
    combined.set(ident, {
      schemaVersion: 2,
      id: ident,
      version: preset.version,
      name: preset.name,
      variant: `${preset.variants.light} / ${preset.variants.dark}`,
      mode: "auto",
      modes: [...MODES],
      source: isRec(source) ? source : {},
      tokens: solvedSummary(ident, Solve.LIGHT),
    });
  }
  const typography = yield* typographyCatalog;
  const selection = yield* policy(themes);
  return {
    ...typography,
    engine,
    themes: [...combined].sort(byKey).map(([, entry]) => entry),
    selection,
    layouts: LAYOUT_IDS.map((id) => ({ id, version: need(LAYOUTS, id).version })),
  };
});
