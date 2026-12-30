/**
 * Versioned design contract (Wave 2): packs, archetypes, supported pairings and selection rules.
 *
 * The resolver is deterministic and reads only declared, saved and explicit choices. It never
 * derives a design from a file name or other unstable input.
 */
import { Schema } from "effect";

export const DESIGN_CONTRACT_VERSION = 2;
export const VIZ_SLOT = "viz";
export const DECK_SLOT = "deck";
export const SLIDE_SLOT = "slide";
export const VIZ_TOKEN_SLOTS = 8;

export const FINANCE_PALETTES = ["classic", "cb-safe"] as const;
export const FinancePaletteSchema = Schema.Literals(FINANCE_PALETTES);
export type FinancePalette = Schema.Schema.Type<typeof FinancePaletteSchema>;

export const FINANCE_TOKEN_NAMES = [
  "viz-up",
  "viz-down",
  "viz-flat",
  "viz-up-soft",
  "viz-down-soft",
  "viz-crosshair",
  "viz-annotation",
] as const;

export const PRESENTATION_MODES = ["document", "slide", "stream"] as const;
export const PresentationModeSchema = Schema.Literals(PRESENTATION_MODES);
export type PresentationMode = Schema.Schema.Type<typeof PresentationModeSchema>;

const HexColor = Schema.String.check(Schema.isPattern(/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/));

export const LAUNCH_PACK_IDS = ["press", "grid", "studio", "index"] as const;
export const PACK_IDS = [...LAUNCH_PACK_IDS, "warm-editorial"] as const;

export const LaunchPackIdSchema = Schema.Literals(LAUNCH_PACK_IDS);
export type LaunchPackId = Schema.Schema.Type<typeof LaunchPackIdSchema>;

export const PackIdSchema = Schema.Literals(PACK_IDS);
export type PackId = Schema.Schema.Type<typeof PackIdSchema>;

export const ARCHETYPE_IDS = [
  "article",
  "decision",
  "spec",
  "comparison",
  "portfolio",
  "report",
] as const;

export const ArchetypeIdSchema = Schema.Literals(ARCHETYPE_IDS);
export type ArchetypeId = Schema.Schema.Type<typeof ArchetypeIdSchema>;

export const INTERACTION_PROFILES = ["static", "viz", "app"] as const;
export const InteractionProfileSchema = Schema.Literals(INTERACTION_PROFILES);
export type InteractionProfile = Schema.Schema.Type<typeof InteractionProfileSchema>;

export const DesignModeSchema = Schema.Literals(["auto", "light", "dark"]);
export type DesignMode = Schema.Schema.Type<typeof DesignModeSchema>;

export const PackSpecSchema = Schema.Struct({
  id: PackIdSchema,
  name: Schema.String,
  description: Schema.String,
  legacy: Schema.Boolean,
  pureSpace: Schema.Boolean,
  defaultTheme: Schema.String,
  viz: Schema.String,
  measure: Schema.String,
  spaceBase: Schema.String,
  lightBackground: HexColor,
  darkBackground: HexColor,
  lightInk: HexColor,
  darkInk: HexColor,
  lightAccent: HexColor,
  darkAccent: HexColor,
});
export type PackSpec = Schema.Schema.Type<typeof PackSpecSchema>;

export const ArchetypeSpecSchema = Schema.Struct({
  id: ArchetypeIdSchema,
  name: Schema.String,
  description: Schema.String,
  defaultPack: LaunchPackIdSchema,
  altPack: LaunchPackIdSchema,
  supportedPacks: Schema.Tuple([LaunchPackIdSchema, LaunchPackIdSchema]),
  reservedSlots: Schema.Array(Schema.String),
});
export type ArchetypeSpec = Schema.Schema.Type<typeof ArchetypeSpecSchema>;

export const PairingSchema = Schema.Struct({
  pack: LaunchPackIdSchema,
  archetype: ArchetypeIdSchema,
  role: Schema.Literals(["default", "alternative"]),
});
export type Pairing = Schema.Schema.Type<typeof PairingSchema>;

export const SELECTION_INTENTS = [
  "document",
  "essay",
  "notes",
  "plan",
  "proposal",
  "technical",
  "spec",
  "reference",
  "runbook",
  "comparison",
  "portfolio",
  "brand",
  "report",
  "digest",
  "brief",
] as const;

export const SelectionIntentSchema = Schema.Literals(SELECTION_INTENTS);
export type SelectionIntent = Schema.Schema.Type<typeof SelectionIntentSchema>;

const SelectionChoiceSchema = Schema.Struct({
  pack: LaunchPackIdSchema,
  archetype: ArchetypeIdSchema,
});

export const SelectionPolicySchema = Schema.Struct({
  schemaVersion: Schema.Literal(2),
  defaultPairing: SelectionChoiceSchema,
  intents: Schema.Record(SelectionIntentSchema, SelectionChoiceSchema),
});
export type SelectionPolicy = Schema.Schema.Type<typeof SelectionPolicySchema>;

export const DesignDeclarationSchema = Schema.Struct({
  pack: Schema.optionalKey(PackIdSchema),
  archetype: Schema.optionalKey(ArchetypeIdSchema),
  mode: Schema.optionalKey(DesignModeSchema),
  interactive: Schema.optionalKey(InteractionProfileSchema),
  theme: Schema.optionalKey(Schema.String),
  surface: Schema.optionalKey(Schema.String),
  accent: Schema.optionalKey(Schema.String),
  seed: Schema.optionalKey(Schema.String),
  hue: Schema.optionalKey(Schema.String),
  viz: Schema.optionalKey(Schema.String),
  contrast: Schema.optionalKey(Schema.Literals(["normal", "more"])),
}).check(
  Schema.makeFilter((value) =>
    value.theme !== undefined && value.surface !== undefined
      ? "Set theme or surface, not both."
      : true,
  ),
);
export type DesignDeclaration = Schema.Schema.Type<typeof DesignDeclarationSchema>;

export const VizSlotContractSchema = Schema.Struct({
  slot: Schema.Literal(VIZ_SLOT),
  dataAttr: Schema.Literal("data-viz-data"),
  companionAttr: Schema.Literal("data-viz-companion"),
  tokenAliases: Schema.Tuple([
    Schema.Literal("--viz-1"),
    Schema.Literal("--viz-2"),
    Schema.Literal("--viz-3"),
    Schema.Literal("--viz-4"),
    Schema.Literal("--viz-5"),
    Schema.Literal("--viz-6"),
    Schema.Literal("--viz-7"),
    Schema.Literal("--viz-8"),
  ]),
  interactiveProfile: Schema.Literal("viz"),
});
export type VizSlotContract = Schema.Schema.Type<typeof VizSlotContractSchema>;

export const PACKS: Readonly<Record<PackId, PackSpec>> = {
  press: {
    id: "press",
    name: "Press",
    description: "Newsprint canvas, oxblood accent and Newsreader type with Tol Muted charts.",
    legacy: false,
    pureSpace: true,
    defaultTheme: "press",
    viz: "tol-muted",
    measure: "64ch",
    spaceBase: "1rem",
    lightBackground: "#FAF9F6",
    darkBackground: "#151412",
    lightInk: "#141413",
    darkInk: "#EAE6DD",
    lightAccent: "#9E2A2B",
    darkAccent: "#E07A7A",
  },
  grid: {
    id: "grid",
    name: "Grid",
    description: "Pure white canvas, cobalt accent and IBM Plex Sans with Okabe–Ito charts.",
    legacy: false,
    pureSpace: true,
    defaultTheme: "grid",
    viz: "okabe-ito",
    measure: "72ch",
    spaceBase: "1rem",
    lightBackground: "#FFFFFF",
    darkBackground: "#0A0A0A",
    lightInk: "#09090B",
    darkInk: "#FAFAFA",
    lightAccent: "#1D4ED8",
    darkAccent: "#78B2FF",
  },
  studio: {
    id: "studio",
    name: "Studio",
    description:
      "Limestone bone and slate paired with verdigris, Fraunces type and Tol Muted charts.",
    legacy: false,
    pureSpace: true,
    defaultTheme: "studio",
    viz: "tol-muted",
    measure: "66ch",
    spaceBase: "1rem",
    lightBackground: "#F3F0EA",
    darkBackground: "#1F2428",
    lightInk: "#1F2428",
    darkInk: "#F3F0EA",
    lightAccent: "#1F6E66",
    darkAccent: "#8BD4C8",
  },
  index: {
    id: "index",
    name: "Index",
    description: "Cool concrete and carbon ink with Geist, IBM Plex Mono and Okabe–Ito charts.",
    legacy: false,
    pureSpace: true,
    defaultTheme: "index",
    viz: "okabe-ito",
    measure: "70ch",
    spaceBase: "1rem",
    lightBackground: "#F1F2F0",
    darkBackground: "#121212",
    lightInk: "#121212",
    darkInk: "#F4F4F2",
    lightAccent: "#D9480F",
    darkAccent: "#F97316",
  },
  "warm-editorial": {
    id: "warm-editorial",
    name: "Warm Editorial",
    description: "Legacy cream and charcoal editorial theme, available by request.",
    legacy: true,
    pureSpace: false,
    defaultTheme: "warm-editorial",
    viz: "editorial",
    measure: "68ch",
    spaceBase: "1rem",
    lightBackground: "#FAF6EE",
    darkBackground: "#1C1B18",
    lightInk: "#26352E",
    darkInk: "#ECE6D8",
    lightAccent: "#536447",
    darkAccent: "#9CB08A",
  },
};

export const LAUNCH_PACKS: ReadonlyArray<PackSpec> = LAUNCH_PACK_IDS.map((id) => PACKS[id]);

export const ARCHETYPES: Readonly<Record<ArchetypeId, ArchetypeSpec>> = {
  article: {
    id: "article",
    name: "Article",
    description: "Title, opening paragraph and a reading column.",
    defaultPack: "press",
    altPack: "studio",
    supportedPacks: ["press", "studio"],
    reservedSlots: [VIZ_SLOT],
  },
  decision: {
    id: "decision",
    name: "Decision",
    description: "Recommendation with the reasons beside it.",
    defaultPack: "grid",
    altPack: "press",
    supportedPacks: ["grid", "press"],
    reservedSlots: [VIZ_SLOT],
  },
  spec: {
    id: "spec",
    name: "Spec",
    description: "Document controls, contents and numbered steps.",
    defaultPack: "grid",
    altPack: "index",
    supportedPacks: ["grid", "index"],
    reservedSlots: [VIZ_SLOT],
  },
  comparison: {
    id: "comparison",
    name: "Comparison",
    description: "Candidates aligned against shared criteria.",
    defaultPack: "grid",
    altPack: "studio",
    supportedPacks: ["grid", "studio"],
    reservedSlots: [VIZ_SLOT],
  },
  portfolio: {
    id: "portfolio",
    name: "Portfolio",
    description: "A lead specimen and an annotated gallery.",
    defaultPack: "studio",
    altPack: "press",
    supportedPacks: ["studio", "press"],
    reservedSlots: [VIZ_SLOT],
  },
  report: {
    id: "report",
    name: "Report",
    description: "A finding or lead story with supporting evidence.",
    defaultPack: "index",
    altPack: "press",
    supportedPacks: ["index", "press"],
    reservedSlots: [VIZ_SLOT],
  },
};

export const SUPPORTED_PAIRINGS: ReadonlyArray<Pairing> = ARCHETYPE_IDS.flatMap((archetype) => {
  const spec = ARCHETYPES[archetype];
  return [
    { pack: spec.defaultPack, archetype, role: "default" as const },
    { pack: spec.altPack, archetype, role: "alternative" as const },
  ];
});

export const SELECTION_POLICY_V2: SelectionPolicy = {
  schemaVersion: 2,
  defaultPairing: { pack: "press", archetype: "article" },
  intents: {
    document: { pack: "press", archetype: "article" },
    essay: { pack: "press", archetype: "article" },
    notes: { pack: "studio", archetype: "article" },
    plan: { pack: "grid", archetype: "decision" },
    proposal: { pack: "grid", archetype: "decision" },
    technical: { pack: "grid", archetype: "spec" },
    spec: { pack: "grid", archetype: "spec" },
    reference: { pack: "grid", archetype: "spec" },
    runbook: { pack: "index", archetype: "spec" },
    comparison: { pack: "grid", archetype: "comparison" },
    portfolio: { pack: "studio", archetype: "portfolio" },
    brand: { pack: "studio", archetype: "portfolio" },
    report: { pack: "index", archetype: "report" },
    digest: { pack: "press", archetype: "report" },
    brief: { pack: "press", archetype: "article" },
  },
};

export const VIZ_TOKEN_ALIASES: ReadonlyArray<readonly [alias: string, target: string]> =
  Array.from({ length: VIZ_TOKEN_SLOTS }, (_, index) => {
    const slot = index + 1;
    return [`viz-${slot}`, `chart-${slot}`] as const;
  });

export const VIZ_SLOT_CONTRACT: VizSlotContract = {
  slot: VIZ_SLOT,
  dataAttr: "data-viz-data",
  companionAttr: "data-viz-companion",
  tokenAliases: [
    "--viz-1",
    "--viz-2",
    "--viz-3",
    "--viz-4",
    "--viz-5",
    "--viz-6",
    "--viz-7",
    "--viz-8",
  ],
  interactiveProfile: "viz",
};

export const isPackId = Schema.is(PackIdSchema);
export const isLaunchPackId = Schema.is(LaunchPackIdSchema);
export const isArchetypeId = Schema.is(ArchetypeIdSchema);
export const isInteractionProfile = Schema.is(InteractionProfileSchema);
export const isSelectionIntent = Schema.is(SelectionIntentSchema);

export const supportedPacksForArchetype = (
  archetype: ArchetypeId,
): readonly [LaunchPackId, LaunchPackId] => ARCHETYPES[archetype].supportedPacks;

export const isSupportedPairing = (pack: PackId, archetype: ArchetypeId): boolean =>
  SUPPORTED_PAIRINGS.some((pairing) => pairing.pack === pack && pairing.archetype === archetype);

export const unsupportedPairingMessage = (pack: string, archetype: ArchetypeId): string => {
  const [first, second] = ARCHETYPES[archetype].supportedPacks;
  return `Pack "${pack}" does not support archetype "${archetype}". Use pack "${first}" or "${second}".`;
};

export type DesignSelectionSource = "explicit" | "saved" | "intent" | "fallback";

export interface DesignSelectionInput {
  readonly explicitPack?: string | undefined;
  readonly explicitArchetype?: string | undefined;
  readonly savedDesign?: { readonly pack: PackId; readonly archetype: ArchetypeId } | undefined;
  readonly intent?: string | undefined;
  readonly implicitDocument?: boolean | undefined;
}

export interface DesignSelection {
  readonly pack: LaunchPackId;
  readonly archetype: ArchetypeId;
  readonly source: DesignSelectionSource;
  readonly warnings: ReadonlyArray<string>;
}

type ChosenSource = Exclude<DesignSelectionSource, "fallback">;
type SourceRank = 1 | 2 | 3;

interface FieldChoice<A> {
  readonly value: A;
  readonly source: ChosenSource;
  readonly rank: SourceRank;
}

const SOURCE_RANK: Readonly<Record<ChosenSource, SourceRank>> = {
  explicit: 3,
  saved: 2,
  intent: 1,
};

const PACK_DEFAULT_ARCHETYPE: Readonly<Record<LaunchPackId, ArchetypeId>> = {
  press: "article",
  grid: "decision",
  studio: "portfolio",
  index: "report",
};

/**
 * Resolve a design selection from explicit fields, a saved design, a declared intent and the
 * Press / Article fallback. The implicit CLI `document` intent counts as unspecified.
 */
export const resolveDesignSelection = (input: DesignSelectionInput): DesignSelection => {
  const warnings: Array<string> = [];
  let packChoice: FieldChoice<PackId> | undefined;
  let archetypeChoice: FieldChoice<ArchetypeId> | undefined;

  if (input.explicitPack !== undefined) {
    if (isPackId(input.explicitPack)) {
      packChoice = {
        value: input.explicitPack,
        source: "explicit",
        rank: SOURCE_RANK.explicit,
      };
    } else {
      warnings.push(`Unknown pack "${input.explicitPack}".`);
    }
  }

  if (input.explicitArchetype !== undefined) {
    if (isArchetypeId(input.explicitArchetype)) {
      archetypeChoice = {
        value: input.explicitArchetype,
        source: "explicit",
        rank: SOURCE_RANK.explicit,
      };
    } else {
      warnings.push(`Unknown archetype "${input.explicitArchetype}".`);
    }
  }

  if (input.savedDesign !== undefined) {
    const saved = input.savedDesign;
    if (!isPackId(saved.pack) || !isArchetypeId(saved.archetype)) {
      warnings.push("Ignoring invalid saved design.");
    } else {
      if (packChoice === undefined) {
        packChoice = { value: saved.pack, source: "saved", rank: SOURCE_RANK.saved };
      }
      if (archetypeChoice === undefined) {
        archetypeChoice = {
          value: saved.archetype,
          source: "saved",
          rank: SOURCE_RANK.saved,
        };
      }
    }
  }

  if (input.intent !== undefined) {
    const implicitDocument = input.implicitDocument === true && input.intent === "document";
    if (!implicitDocument) {
      if (isSelectionIntent(input.intent)) {
        const choice = SELECTION_POLICY_V2.intents[input.intent];
        if (packChoice === undefined) {
          packChoice = { value: choice.pack, source: "intent", rank: SOURCE_RANK.intent };
        }
        if (archetypeChoice === undefined) {
          archetypeChoice = {
            value: choice.archetype,
            source: "intent",
            rank: SOURCE_RANK.intent,
          };
        }
      } else {
        warnings.push(`Unknown selection intent "${input.intent}".`);
      }
    }
  }

  const fallback = (): DesignSelection => ({
    pack: "press",
    archetype: "article",
    source: "fallback",
    warnings,
  });

  if (packChoice === undefined && archetypeChoice === undefined) return fallback();

  if (packChoice !== undefined && archetypeChoice === undefined) {
    if (packChoice.value === "warm-editorial") {
      warnings.push(unsupportedPairingMessage(packChoice.value, "article"));
      return fallback();
    }
    return {
      pack: packChoice.value,
      archetype: PACK_DEFAULT_ARCHETYPE[packChoice.value],
      source: packChoice.source,
      warnings,
    };
  }

  if (archetypeChoice !== undefined && packChoice === undefined) {
    return {
      pack: ARCHETYPES[archetypeChoice.value].defaultPack,
      archetype: archetypeChoice.value,
      source: archetypeChoice.source,
      warnings,
    };
  }

  if (packChoice !== undefined && archetypeChoice !== undefined) {
    const pack = packChoice.value;
    const archetype = archetypeChoice.value;

    if (isLaunchPackId(pack) && isSupportedPairing(pack, archetype)) {
      const source =
        packChoice.rank >= archetypeChoice.rank ? packChoice.source : archetypeChoice.source;
      return { pack, archetype, source, warnings };
    }

    warnings.push(unsupportedPairingMessage(pack, archetype));
    const keepPack = packChoice.rank > archetypeChoice.rank;
    if (keepPack && pack !== "warm-editorial") {
      return {
        pack,
        archetype: PACK_DEFAULT_ARCHETYPE[pack],
        source: packChoice.source,
        warnings,
      };
    }
    return {
      pack: ARCHETYPES[archetype].defaultPack,
      archetype,
      source: archetypeChoice.source,
      warnings,
    };
  }

  return fallback();
};
