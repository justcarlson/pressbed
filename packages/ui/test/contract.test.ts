/** Wave 2 Slice 2A: versioned design contract, packs, archetypes and deterministic selection. */
import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import {
  ARCHETYPE_IDS,
  ARCHETYPES,
  ArchetypeIdSchema,
  ArchetypeSpecSchema,
  DESIGN_CONTRACT_VERSION,
  DesignDeclarationSchema,
  DesignModeSchema,
  INTERACTION_PROFILES,
  InteractionProfileSchema,
  LAUNCH_PACKS,
  LAUNCH_PACK_IDS,
  LaunchPackIdSchema,
  PACKS,
  PACK_IDS,
  PackIdSchema,
  PackSpecSchema,
  PairingSchema,
  SELECTION_INTENTS,
  SELECTION_POLICY_V2,
  SUPPORTED_PAIRINGS,
  SelectionIntentSchema,
  SelectionPolicySchema,
  VIZ_SLOT,
  VIZ_SLOT_CONTRACT,
  VIZ_TOKEN_ALIASES,
  VIZ_TOKEN_SLOTS,
  VizSlotContractSchema,
  isArchetypeId,
  isInteractionProfile,
  isLaunchPackId,
  isPackId,
  isSelectionIntent,
  isSupportedPairing,
  resolveDesignSelection,
  supportedPacksForArchetype,
  unsupportedPairingMessage,
} from "../src/contract.ts";
import type {
  ArchetypeId,
  ArchetypeSpec,
  DesignDeclaration,
  DesignMode,
  DesignSelection,
  DesignSelectionInput,
  DesignSelectionSource,
  InteractionProfile,
  LaunchPackId,
  PackId,
  PackSpec,
  Pairing,
  SelectionIntent,
  SelectionPolicy,
  VizSlotContract,
} from "../src/contract.ts";

const decodeLaunchPackId = Schema.decodeUnknownSync(LaunchPackIdSchema);
const decodePackId = Schema.decodeUnknownSync(PackIdSchema);
const decodePack = Schema.decodeUnknownSync(PackSpecSchema);
const decodeArchetypeId = Schema.decodeUnknownSync(ArchetypeIdSchema);
const decodeArchetype = Schema.decodeUnknownSync(ArchetypeSpecSchema);
const decodePairing = Schema.decodeUnknownSync(PairingSchema);
const decodeSelectionIntent = Schema.decodeUnknownSync(SelectionIntentSchema);
const decodePolicy = Schema.decodeUnknownSync(SelectionPolicySchema);
const decodeMode = Schema.decodeUnknownSync(DesignModeSchema);
const decodeProfile = Schema.decodeUnknownSync(InteractionProfileSchema);
const decodeDeclaration = Schema.decodeUnknownSync(DesignDeclarationSchema);
const decodeContract = Schema.decodeUnknownSync(VizSlotContractSchema);

describe("design contract catalog", () => {
  it.effect("publishes contract v2 constants, pack ids and exact pack metadata", () =>
    Effect.sync(() => {
      assert.strictEqual(DESIGN_CONTRACT_VERSION, 2);
      assert.strictEqual(VIZ_SLOT, "viz");
      assert.strictEqual(VIZ_TOKEN_SLOTS, 8);

      const launchIds: ReadonlyArray<LaunchPackId> = LAUNCH_PACK_IDS;
      const packIds: ReadonlyArray<PackId> = PACK_IDS;
      assert.deepStrictEqual(launchIds, ["press", "grid", "studio", "index"]);
      assert.deepStrictEqual(packIds, ["press", "grid", "studio", "index", "warm-editorial"]);
      assert.deepStrictEqual(decodeLaunchPackId("studio"), "studio");
      assert.deepStrictEqual(decodePackId("warm-editorial"), "warm-editorial");

      const launchPacks: ReadonlyArray<PackSpec> = LAUNCH_PACKS;
      assert.deepStrictEqual(
        launchPacks.map((pack) => pack.id),
        [...LAUNCH_PACK_IDS],
      );
      for (const pack of launchPacks) {
        assert.isFalse(pack.legacy);
        assert.strictEqual(pack.defaultTheme, pack.id);
        assert.strictEqual(pack.spaceBase, "1rem");
      }
      assert.isTrue(PACKS["warm-editorial"].legacy);
      assert.isFalse(PACKS["warm-editorial"].pureSpace);
      assert.isTrue(PACKS.grid.pureSpace);
      assert.isTrue(PACKS.press.pureSpace);
      assert.isTrue(PACKS.studio.pureSpace);
      assert.isTrue(PACKS.index.pureSpace);

      const expected: ReadonlyArray<{
        readonly id: PackId;
        readonly viz: string;
        readonly measure: string;
        readonly colors: readonly [string, string, string, string, string, string];
      }> = [
        {
          id: "press",
          viz: "tol-muted",
          measure: "64ch",
          colors: ["#FAF9F6", "#151412", "#141413", "#EAE6DD", "#9E2A2B", "#E07A7A"],
        },
        {
          id: "grid",
          viz: "okabe-ito",
          measure: "72ch",
          colors: ["#FFFFFF", "#0A0A0A", "#09090B", "#FAFAFA", "#1D4ED8", "#78B2FF"],
        },
        {
          id: "studio",
          viz: "tol-muted",
          measure: "66ch",
          colors: ["#F3F0EA", "#1F2428", "#1F2428", "#F3F0EA", "#1F6E66", "#8BD4C8"],
        },
        {
          id: "index",
          viz: "okabe-ito",
          measure: "70ch",
          colors: ["#F1F2F0", "#121212", "#121212", "#F4F4F2", "#D9480F", "#F97316"],
        },
        {
          id: "warm-editorial",
          viz: "editorial",
          measure: "68ch",
          colors: ["#FAF6EE", "#1C1B18", "#26352E", "#ECE6D8", "#536447", "#9CB08A"],
        },
      ];

      assert.deepStrictEqual(
        PACK_IDS.map((id) => {
          const pack = PACKS[id];
          assert.deepStrictEqual(decodePack(pack), pack);
          return {
            id,
            viz: pack.viz,
            measure: pack.measure,
            colors: [
              pack.lightBackground,
              pack.darkBackground,
              pack.lightInk,
              pack.darkInk,
              pack.lightAccent,
              pack.darkAccent,
            ] as const,
          };
        }),
        expected,
      );
      assert.throws(() => decodePack({ ...PACKS.press, lightBackground: "not-a-hex" }));
    }),
  );

  it.effect("defines the six archetypes and the twelve curated pairings", () =>
    Effect.sync(() => {
      const archetypeIds: ReadonlyArray<ArchetypeId> = ARCHETYPE_IDS;
      assert.deepStrictEqual(archetypeIds, [
        "article",
        "decision",
        "spec",
        "comparison",
        "portfolio",
        "report",
      ]);
      assert.deepStrictEqual(decodeArchetypeId("report"), "report");

      const archetypes: Readonly<Record<ArchetypeId, ArchetypeSpec>> = ARCHETYPES;
      for (const id of ARCHETYPE_IDS) {
        const spec = archetypes[id];
        assert.deepStrictEqual(decodeArchetype(spec), spec);
        assert.deepStrictEqual(spec.supportedPacks, [spec.defaultPack, spec.altPack]);
        assert.include(spec.reservedSlots, VIZ_SLOT);
        assert.deepStrictEqual(supportedPacksForArchetype(id), spec.supportedPacks);
      }

      const expected: ReadonlyArray<Pairing> = [
        { pack: "press", archetype: "article", role: "default" },
        { pack: "studio", archetype: "article", role: "alternative" },
        { pack: "grid", archetype: "decision", role: "default" },
        { pack: "press", archetype: "decision", role: "alternative" },
        { pack: "grid", archetype: "spec", role: "default" },
        { pack: "index", archetype: "spec", role: "alternative" },
        { pack: "grid", archetype: "comparison", role: "default" },
        { pack: "studio", archetype: "comparison", role: "alternative" },
        { pack: "studio", archetype: "portfolio", role: "default" },
        { pack: "press", archetype: "portfolio", role: "alternative" },
        { pack: "index", archetype: "report", role: "default" },
        { pack: "press", archetype: "report", role: "alternative" },
      ];
      assert.deepStrictEqual([...SUPPORTED_PAIRINGS], expected);
      for (const pairing of SUPPORTED_PAIRINGS) {
        assert.deepStrictEqual(decodePairing(pairing), pairing);
      }
    }),
  );

  it.effect("encodes selection policy v2 with the exact intent map", () =>
    Effect.sync(() => {
      const intents: ReadonlyArray<SelectionIntent> = SELECTION_INTENTS;
      assert.deepStrictEqual(intents, [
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
      ]);
      assert.strictEqual(decodeSelectionIntent("runbook"), "runbook");

      const policy: SelectionPolicy = SELECTION_POLICY_V2;
      assert.strictEqual(policy.schemaVersion, 2);
      assert.deepStrictEqual(policy.defaultPairing, { pack: "press", archetype: "article" });
      assert.deepStrictEqual(policy.intents, {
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
      });
      assert.strictEqual(Object.keys(policy.intents).length, SELECTION_INTENTS.length);
      assert.deepStrictEqual(decodePolicy(policy), policy);
      assert.throws(() => decodePolicy({ ...policy, schemaVersion: 1 }));
      for (const choice of Object.values(policy.intents)) {
        assert.isTrue(isSupportedPairing(choice.pack, choice.archetype));
      }
    }),
  );

  it.effect("validates design declarations, viz slot metadata and token aliases", () =>
    Effect.sync(() => {
      const modes: ReadonlyArray<DesignMode> = ["auto", "light", "dark"];
      assert.deepStrictEqual(
        modes.map((mode) => decodeMode(mode)),
        modes,
      );
      assert.throws(() => decodeMode("system"));

      const profiles: ReadonlyArray<InteractionProfile> = INTERACTION_PROFILES;
      assert.deepStrictEqual(profiles, ["static", "viz", "app"]);
      assert.deepStrictEqual(decodeProfile("viz"), "viz");
      assert.deepStrictEqual(decodeProfile("app"), "app");

      const declaration: DesignDeclaration = {
        pack: "grid",
        archetype: "spec",
        mode: "light",
        interactive: "viz",
        theme: "wireframe",
        accent: "cobalt",
        seed: "brand-2026",
        hue: "210",
        viz: "okabe-ito",
        contrast: "more",
      };
      const decoded = decodeDeclaration(declaration);
      assert.strictEqual(decoded.pack, "grid");
      assert.strictEqual(decoded.archetype, "spec");
      assert.strictEqual(decoded.mode, "light");
      assert.strictEqual(decoded.interactive, "viz");
      assert.strictEqual(decoded.theme, "wireframe");
      assert.strictEqual(decoded.accent, "cobalt");
      assert.strictEqual(decoded.seed, "brand-2026");
      assert.strictEqual(decoded.hue, "210");
      assert.strictEqual(decoded.viz, "okabe-ito");
      assert.strictEqual(decoded.contrast, "more");

      const surfaceDeclaration: DesignDeclaration = { surface: "slate" };
      assert.strictEqual(decodeDeclaration(surfaceDeclaration).surface, "slate");
      assert.throws(() => decodeDeclaration({ theme: "wire", surface: "slate" }));
      assert.throws(() => decodeDeclaration({ pack: "unknown" }));
      assert.throws(() => decodeDeclaration({ interactive: "interactive" }));

      assert.deepStrictEqual(VIZ_TOKEN_ALIASES, [
        ["viz-1", "chart-1"],
        ["viz-2", "chart-2"],
        ["viz-3", "chart-3"],
        ["viz-4", "chart-4"],
        ["viz-5", "chart-5"],
        ["viz-6", "chart-6"],
        ["viz-7", "chart-7"],
        ["viz-8", "chart-8"],
      ]);

      const contract: VizSlotContract = VIZ_SLOT_CONTRACT;
      assert.strictEqual(contract.slot, "viz");
      assert.strictEqual(contract.dataAttr, "data-viz-data");
      assert.strictEqual(contract.companionAttr, "data-viz-companion");
      assert.strictEqual(contract.interactiveProfile, "viz");
      assert.deepStrictEqual(contract.tokenAliases, [
        "--viz-1",
        "--viz-2",
        "--viz-3",
        "--viz-4",
        "--viz-5",
        "--viz-6",
        "--viz-7",
        "--viz-8",
      ]);
      assert.deepStrictEqual(
        VIZ_TOKEN_ALIASES.map(([alias]) => `--${alias}`),
        [...contract.tokenAliases],
      );
      assert.deepStrictEqual(decodeContract(contract), contract);
      assert.throws(() => decodeContract({ ...contract, slot: "chart" }));
    }),
  );

  it.effect("guards ids and validates the twelve curated pairings", () =>
    Effect.sync(() => {
      const unknownPack: unknown = "studio";
      assert.isTrue(isPackId(unknownPack));
      if (isPackId(unknownPack)) {
        const typed: PackId = unknownPack;
        assert.strictEqual(typed, "studio");
      }
      assert.isTrue(isPackId("warm-editorial"));
      assert.isFalse(isPackId("memo"));

      const unknownLaunch: unknown = "grid";
      assert.isTrue(isLaunchPackId(unknownLaunch));
      if (isLaunchPackId(unknownLaunch)) {
        const typed: LaunchPackId = unknownLaunch;
        assert.strictEqual(typed, "grid");
      }
      assert.isFalse(isLaunchPackId("warm-editorial"));

      const unknownArchetype: unknown = "decision";
      assert.isTrue(isArchetypeId(unknownArchetype));
      if (isArchetypeId(unknownArchetype)) {
        const typed: ArchetypeId = unknownArchetype;
        assert.strictEqual(typed, "decision");
      }
      assert.isFalse(isArchetypeId("brief"));

      const unknownProfile: unknown = "static";
      assert.isTrue(isInteractionProfile(unknownProfile));
      if (isInteractionProfile(unknownProfile)) {
        const typed: InteractionProfile = unknownProfile;
        assert.strictEqual(typed, "static");
      }
      assert.isFalse(isInteractionProfile("orbit"));

      const unknownIntent: unknown = "comparison";
      assert.isTrue(isSelectionIntent(unknownIntent));
      if (isSelectionIntent(unknownIntent)) {
        const typed: SelectionIntent = unknownIntent;
        assert.strictEqual(typed, "comparison");
      }
      assert.isFalse(isSelectionIntent("memo"));

      for (const archetype of ARCHETYPE_IDS) {
        const [first, second] = supportedPacksForArchetype(archetype);
        for (const pack of PACK_IDS) {
          assert.strictEqual(
            isSupportedPairing(pack, archetype),
            pack === first || pack === second,
            `${pack} with ${archetype}`,
          );
        }
        for (const pack of PACK_IDS) {
          if (pack === first || pack === second) continue;
          const message = unsupportedPairingMessage(pack, archetype);
          assert.include(message, `"${pack}"`);
          assert.include(message, `"${archetype}"`);
          assert.include(message, `"${first}"`);
          assert.include(message, `"${second}"`);
        }
      }
      assert.isFalse(isSupportedPairing("warm-editorial", "article"));
    }),
  );
});

describe("resolveDesignSelection", () => {
  it.effect("honors explicit choices first and lists supported packs on conflict", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(
        resolveDesignSelection({ explicitPack: "studio", explicitArchetype: "article" }),
        { pack: "studio", archetype: "article", source: "explicit", warnings: [] },
      );
      assert.deepStrictEqual(resolveDesignSelection({ explicitPack: "grid" }), {
        pack: "grid",
        archetype: "decision",
        source: "explicit",
        warnings: [],
      });
      assert.deepStrictEqual(resolveDesignSelection({ explicitArchetype: "report" }), {
        pack: "index",
        archetype: "report",
        source: "explicit",
        warnings: [],
      });
      assert.deepStrictEqual(
        resolveDesignSelection({
          explicitPack: "press",
          explicitArchetype: "report",
          savedDesign: { pack: "studio", archetype: "portfolio" },
          intent: "runbook",
        }),
        { pack: "press", archetype: "report", source: "explicit", warnings: [] },
      );
      assert.deepStrictEqual(resolveDesignSelection({ explicitPack: "press", intent: "report" }), {
        pack: "press",
        archetype: "report",
        source: "explicit",
        warnings: [],
      });
      assert.deepStrictEqual(
        resolveDesignSelection({ explicitArchetype: "spec", intent: "plan" }),
        {
          pack: "grid",
          archetype: "spec",
          source: "explicit",
          warnings: [],
        },
      );

      const conflicting = resolveDesignSelection({
        explicitPack: "grid",
        explicitArchetype: "article",
      });
      assert.deepStrictEqual(conflicting, {
        pack: "press",
        archetype: "article",
        source: "explicit",
        warnings: [unsupportedPairingMessage("grid", "article")],
      });

      const packWins = resolveDesignSelection({ explicitPack: "grid", intent: "report" });
      assert.deepStrictEqual(packWins, {
        pack: "grid",
        archetype: "decision",
        source: "explicit",
        warnings: [unsupportedPairingMessage("grid", "report")],
      });

      const legacy = resolveDesignSelection({ explicitPack: "warm-editorial" });
      assert.deepStrictEqual(legacy, {
        pack: "press",
        archetype: "article",
        source: "fallback",
        warnings: [unsupportedPairingMessage("warm-editorial", "article")],
      });

      assert.deepStrictEqual(resolveDesignSelection({ explicitPack: "memo" }), {
        pack: "press",
        archetype: "article",
        source: "fallback",
        warnings: ['Unknown pack "memo".'],
      });
      assert.deepStrictEqual(
        resolveDesignSelection({ explicitPack: "memo", explicitArchetype: "brief" }),
        {
          pack: "press",
          archetype: "article",
          source: "fallback",
          warnings: ['Unknown pack "memo".', 'Unknown archetype "brief".'],
        },
      );
    }),
  );

  it.effect("prefers saved designs over declared intents and resolves every intent", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(
        resolveDesignSelection({
          savedDesign: { pack: "studio", archetype: "portfolio" },
          intent: "report",
        }),
        { pack: "studio", archetype: "portfolio", source: "saved", warnings: [] },
      );
      assert.deepStrictEqual(
        resolveDesignSelection({
          explicitPack: "studio",
          savedDesign: { pack: "grid", archetype: "comparison" },
        }),
        { pack: "studio", archetype: "comparison", source: "explicit", warnings: [] },
      );
      assert.deepStrictEqual(
        resolveDesignSelection({
          explicitArchetype: "comparison",
          savedDesign: { pack: "studio", archetype: "portfolio" },
        }),
        { pack: "studio", archetype: "comparison", source: "explicit", warnings: [] },
      );
      assert.deepStrictEqual(
        resolveDesignSelection({
          savedDesign: { pack: "warm-editorial", archetype: "article" },
        }),
        {
          pack: "press",
          archetype: "article",
          source: "saved",
          warnings: [unsupportedPairingMessage("warm-editorial", "article")],
        },
      );
      assert.deepStrictEqual(resolveDesignSelection({ intent: "unknown" }), {
        pack: "press",
        archetype: "article",
        source: "fallback",
        warnings: ['Unknown selection intent "unknown".'],
      });

      const expected: ReadonlyArray<readonly [SelectionIntent, LaunchPackId, ArchetypeId]> = [
        ["document", "press", "article"],
        ["essay", "press", "article"],
        ["notes", "studio", "article"],
        ["plan", "grid", "decision"],
        ["proposal", "grid", "decision"],
        ["technical", "grid", "spec"],
        ["spec", "grid", "spec"],
        ["reference", "grid", "spec"],
        ["runbook", "index", "spec"],
        ["comparison", "grid", "comparison"],
        ["portfolio", "studio", "portfolio"],
        ["brand", "studio", "portfolio"],
        ["report", "index", "report"],
        ["digest", "press", "report"],
        ["brief", "press", "article"],
      ];
      for (const [intent, pack, archetype] of expected) {
        assert.deepStrictEqual(resolveDesignSelection({ intent }), {
          pack,
          archetype,
          source: "intent",
          warnings: [],
        });
      }
    }),
  );

  it.effect("treats the implicit document intent as unspecified", () =>
    Effect.sync(() => {
      assert.deepStrictEqual(
        resolveDesignSelection({ intent: "document", implicitDocument: true }),
        { pack: "press", archetype: "article", source: "fallback", warnings: [] },
      );
      assert.deepStrictEqual(
        resolveDesignSelection({
          intent: "document",
          implicitDocument: true,
          savedDesign: { pack: "index", archetype: "report" },
        }),
        { pack: "index", archetype: "report", source: "saved", warnings: [] },
      );
      assert.deepStrictEqual(
        resolveDesignSelection({
          intent: "document",
          implicitDocument: true,
          explicitPack: "grid",
        }),
        { pack: "grid", archetype: "decision", source: "explicit", warnings: [] },
      );
      assert.deepStrictEqual(resolveDesignSelection({ intent: "document" }), {
        pack: "press",
        archetype: "article",
        source: "intent",
        warnings: [],
      });
      assert.deepStrictEqual(
        resolveDesignSelection({ intent: "document", implicitDocument: false }),
        { pack: "press", archetype: "article", source: "intent", warnings: [] },
      );
      assert.deepStrictEqual(resolveDesignSelection({ intent: "report", implicitDocument: true }), {
        pack: "index",
        archetype: "report",
        source: "intent",
        warnings: [],
      });
    }),
  );

  it.effect("is deterministic and independent of any file name", () =>
    Effect.sync(() => {
      const input: DesignSelectionInput = { intent: "portfolio" };
      const first: DesignSelection = resolveDesignSelection(input);
      const second: DesignSelection = resolveDesignSelection({ ...input });
      const third: DesignSelection = resolveDesignSelection({ intent: "portfolio" });
      assert.deepStrictEqual(first, second);
      assert.deepStrictEqual(first, third);
      const source: DesignSelectionSource = first.source;
      assert.strictEqual(source, "intent");
      assert.deepStrictEqual(resolveDesignSelection({}), {
        pack: "press",
        archetype: "article",
        source: "fallback",
        warnings: [],
      });
    }),
  );
});
