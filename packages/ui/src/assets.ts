/**
 * Shared data assets. The CSS and JSON files live in `packages/ui/assets/`. The Python client
 * package reads the same copy through a link, so the two ports share one set of files.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Option, Record, Schema } from "effect";

/** The repository root: `packages/ui/src` is three levels below it. */
export const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");
export const UI_DIR = join(import.meta.dirname, "..", "assets");

/** Read a UTF-8 file. A missing asset is a broken checkout, so it surfaces as a defect. */
export const readText = (path: string): string => readFileSync(path, "utf8");

/** Return the sorted names in a folder. */
export const listDir = (path: string): ReadonlyArray<string> => readdirSync(path).sort();

/** Look up a key that the packaged data guarantees. A miss is a broken checkout and a defect. */
export const ref = <A>(record: Readonly<Record<string, A>>, key: string): A =>
  Option.getOrThrow(Record.get(record, key));

const HexColor = Schema.String.check(Schema.isPattern(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/));

export const ModeColorsSchema = Schema.Struct({
  background: HexColor,
  foreground: HexColor,
  card: HexColor,
  muted: HexColor,
  "muted-foreground": HexColor,
  border: HexColor,
  "border-strong": HexColor,
  "code-background": HexColor,
  "code-foreground": HexColor,
  accent: HexColor,
  destructive: HexColor,
  warning: HexColor,
  success: HexColor,
  info: HexColor,
  heading: Schema.optionalKey(HexColor),
});
export type ModeColors = Schema.Schema.Type<typeof ModeColorsSchema>;

export const PaletteSchema = Schema.Struct({
  schemaVersion: Schema.Finite,
  id: Schema.String,
  version: Schema.Finite,
  kind: Schema.String,
  name: Schema.String,
  description: Schema.String,
  variants: Schema.Struct({ light: Schema.String, dark: Schema.String }),
  source: Schema.Struct({
    url: Schema.String,
    revision: Schema.String,
    license: Schema.String,
    licenseFile: Schema.String,
    modes: Schema.optionalKey(Schema.Struct({ light: Schema.String, dark: Schema.String })),
  }),
  radius: Schema.optionalKey(Schema.String),
  line: Schema.optionalKey(Schema.String),
  viz: Schema.optionalKey(Schema.String),
  accentName: Schema.optionalKey(Schema.String),
  modes: Schema.Struct({ light: ModeColorsSchema, dark: ModeColorsSchema }),
});
export type Palette = Schema.Schema.Type<typeof PaletteSchema>;

const RampModeSchema = Schema.Struct({
  background: Schema.Finite,
  card: Schema.Finite,
  muted: Schema.Finite,
  border: Schema.Finite,
  "border-strong": Schema.Finite,
  foreground: Schema.Finite,
  "muted-foreground": Schema.Finite,
  "code-background": Schema.Finite,
});

const HueChromaSchema = Schema.Struct({ hue: Schema.Finite, chroma: Schema.Finite });

export const PrimitivesSchema = Schema.Struct({
  schemaVersion: Schema.Finite,
  surfaces: Schema.Record(
    Schema.String,
    Schema.Struct({
      name: Schema.String,
      hue: Schema.Finite,
      chroma: Schema.Finite,
      ramp: Schema.String,
      accent: Schema.String,
      radius: Schema.optionalKey(Schema.String),
      line: Schema.optionalKey(Schema.String),
    }),
  ),
  ramps: Schema.Record(
    Schema.String,
    Schema.Struct({ light: RampModeSchema, dark: RampModeSchema }),
  ),
  status: Schema.Struct({
    destructive: HueChromaSchema,
    warning: HueChromaSchema,
    success: HueChromaSchema,
    info: HueChromaSchema,
  }),
  accents: Schema.Record(
    Schema.String,
    Schema.Struct({ name: Schema.String, light: HexColor, dark: HexColor }),
  ),
  viz: Schema.Record(
    Schema.String,
    Schema.Struct({
      name: Schema.String,
      note: Schema.optionalKey(Schema.String),
      source: Schema.optionalKey(Schema.String),
      generator: Schema.optionalKey(Schema.String),
      light: Schema.optionalKey(Schema.Array(HexColor)),
      dark: Schema.optionalKey(Schema.Array(HexColor)),
      sequential: Schema.Finite,
      diverging: Schema.Tuple([Schema.Finite, Schema.Finite]),
    }),
  ),
});
export type Primitives = Schema.Schema.Type<typeof PrimitivesSchema>;

const decodePalette = Schema.decodeUnknownSync(Schema.fromJsonString(PaletteSchema));
const decodePrimitives = Schema.decodeUnknownSync(Schema.fromJsonString(PrimitivesSchema));

let paletteCache: ReadonlyMap<string, Palette> | undefined;
let primitivesCache: Primitives | undefined;

/** Return the designer presets keyed by id, in file-name order. */
export const loadPalettes = (): ReadonlyMap<string, Palette> => {
  if (paletteCache !== undefined) return paletteCache;
  const dir = join(UI_DIR, "palettes");
  const out = new Map<string, Palette>();
  for (const name of listDir(dir)) {
    if (!name.endsWith(".json")) continue;
    const doc = decodePalette(readText(join(dir, name)));
    out.set(doc.id, doc);
  }
  paletteCache = out;
  return out;
};

/** Return surfaces, ramps, status hues, accents and viz sets. */
export const loadPrimitives = (): Primitives => {
  if (primitivesCache !== undefined) return primitivesCache;
  primitivesCache = decodePrimitives(readText(join(UI_DIR, "color", "primitives.json")));
  return primitivesCache;
};
