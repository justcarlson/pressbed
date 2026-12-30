/**
 * The Pressbed UI slot catalog.
 *
 * `registry.json` lists the primitives and blocks. When `tailplan_ui/wireframes/registry_items.json`
 * exists, its items join the catalog. The color lists come from the color package.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Option, Schema } from "effect";
import { readText, UI_DIR } from "./assets.ts";
import { UI_VERSION } from "./bundler.ts";
import * as T from "./color/tokens.ts";

export const CATEGORIES = ["primitives", "blocks", "wireframes"] as const;

export const RegistryItemSchema = Schema.Struct({
  slot: Schema.String,
  category: Schema.String,
  chunk: Schema.String,
  summary: Schema.String,
  subslots: Schema.Array(Schema.String),
  variants: Schema.Array(Schema.String),
  markup: Schema.String,
  zeroJs: Schema.Boolean,
  sizes: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type RegistryItem = Schema.Schema.Type<typeof RegistryItemSchema>;

const RegistryDocSchema = Schema.Struct({
  schemaVersion: Schema.Finite,
  note: Schema.String,
  icons: Schema.Array(Schema.String),
  items: Schema.Array(RegistryItemSchema),
});
export type RegistryDoc = Schema.Schema.Type<typeof RegistryDocSchema>;

const HasSlot = Schema.Struct({ slot: Schema.String });
const isItemLike = Schema.is(HasSlot);
const WithItems = Schema.Struct({ items: Schema.Array(Schema.Unknown) });
const hasItems = Schema.is(WithItems);
const ExtraSchema = Schema.Union([Schema.Array(Schema.Unknown), WithItems]);

const decodeRegistry = Schema.decodeUnknownSync(Schema.fromJsonString(RegistryDocSchema));
const decodeExtra = Schema.decodeUnknownSync(Schema.fromJsonString(ExtraSchema));
const decodeItem = Schema.decodeUnknownSync(RegistryItemSchema);

const extraItems = (path: string): ReadonlyArray<RegistryItem> => {
  const doc = decodeExtra(readText(path));
  const items = hasItems(doc) ? doc.items : doc;
  return items.filter(isItemLike).map((item) => decodeItem(item));
};

/** Read the registry and merge the wireframes items. A slot that is already listed stays as it is. */
export const load = (uiDir: string = UI_DIR): RegistryDoc => {
  const doc = decodeRegistry(readText(join(uiDir, "registry.json")));
  const items: Array<RegistryItem> = [...doc.items];
  const seen = new Set(items.map((i) => i.slot));
  const extra = join(uiDir, "wireframes", "registry_items.json");
  if (existsSync(extra)) {
    for (const item of extraItems(extra)) {
      if (seen.has(item.slot)) continue;
      seen.add(item.slot);
      items.push(item);
    }
  }
  return { ...doc, items };
};

export interface Catalog {
  readonly version: string;
  readonly items: ReadonlyArray<RegistryItem>;
  readonly icons: ReadonlyArray<string>;
  readonly presets: ReadonlyArray<string>;
  readonly surfaces: ReadonlyArray<string>;
  readonly accents: ReadonlyArray<string>;
  readonly viz: ReadonlyArray<string>;
}

let cached: Catalog | undefined;

const sorted = (keys: Iterable<string>): ReadonlyArray<string> => [...keys].sort();

const buildCatalog = (): Catalog => {
  const doc = load();
  return {
    version: UI_VERSION,
    items: doc.items,
    icons: doc.icons,
    presets: sorted(T.presets().keys()),
    surfaces: sorted(Object.keys(T.surfaces())),
    accents: sorted(Object.keys(T.accents())),
    viz: sorted(Object.keys(T.vizSets())),
  };
};

/** Return the catalog: items, icons, presets, surfaces, accents, and viz sets. */
export const catalog = (): Catalog => {
  cached ??= buildCatalog();
  return cached;
};

/** Used by the base and density layers, plus the reserved viz figure slot. */
export const BASE_SLOTS: ReadonlyArray<string> = ["prose", "device-screen", "kbd-hint", "viz"];

/** Boxed legacy card slots excluded from the default Pure-Space catalog view. */
export const LEGACY_PURE_SPACE_SLOTS: ReadonlySet<string> = new Set([
  "card",
  "card-header",
  "card-title",
  "card-description",
  "card-action",
  "card-content",
  "card-footer",
]);

/** Return the Pure-Space catalog items, excluding wireframes and legacy boxed card slots. */
export const defaultCatalogItems = (cat: Catalog = catalog()): ReadonlyArray<RegistryItem> =>
  cat.items.filter(
    (item) => item.category !== "wireframes" && !LEGACY_PURE_SPACE_SLOTS.has(item.slot),
  );

/** Return every data-slot value that the catalog knows, subslots and base slots included. */
export const knownSlots = (): ReadonlySet<string> => {
  const slots = new Set(BASE_SLOTS);
  for (const item of catalog().items) {
    slots.add(item.slot);
    for (const sub of item.subslots) slots.add(sub);
  }
  return slots;
};

/** Return the catalog item for a slot or a subslot. */
export const getItem = (slot: string): Option.Option<RegistryItem> =>
  Option.fromNullishOr(
    catalog().items.find((item) => slot === item.slot || item.subslots.includes(slot)),
  );

export { iconSprite } from "./icons.ts";
