/**
 * The `pressbed-ui` command line: bundle a page, check a page, browse the catalog, solve tokens.
 *
 * It works offline. A bad argument exits 2. A failed check exits 1.
 */
import { Effect, FileSystem, Option, Schema, Stdio, Stream } from "effect";
import { Argument, CliError, Command, Flag } from "effect/cli";
import {
  ARCHETYPE_DATA_PARTS,
  CHART_EXAMPLES,
  CHART_REQUIRED_FIELDS,
  richStarterBodies,
} from "./archetype-starters.ts";
import { TARGETS, UI_VERSION, bundle, chunks, isHue } from "./bundler.ts";
import * as S from "./color/solve.ts";
import * as T from "./color/tokens.ts";
import * as V from "./color/validate.ts";
import * as C from "./contract.ts";
import { getCloseMatches } from "./difflib.ts";
import { htmlEscape } from "./py.ts";
import { dumps } from "./pyjson.ts";
import {
  CATEGORIES,
  catalog,
  defaultCatalogItems,
  getItem,
  knownSlots,
  type RegistryItem,
} from "./registry.ts";
import {
  decodePlotJsonEffect,
  renderPlotFigureEffect,
  PLOT_MARK_TYPES,
  PlotDatumSchema,
  PlotMarkSchema,
  PlotSpecSchema,
  type PlotSpec,
} from "./viz/plot-adapter.ts";
import { NUMBER_FORMAT_KINDS } from "./viz/finance-format.ts";
import { PROG, verifyHtml } from "./verify.ts";
import {
  DEFAULT_VISUAL_THEMES,
  resolveVisualViewportsEffect,
  verifyVisualHtmlEffect,
  type VisualTheme,
} from "./visual/index.ts";

/** A bad argument. The command exits 2. */
export class UsageError extends Schema.TaggedError<UsageError>()("UsageError", {
  message: Schema.String,
}) {}

/** A check found problems. The report is already printed. The command exits 1. */
export class CheckFailed extends Schema.TaggedError<CheckFailed>()("CheckFailed", {}) {}

// Output

const emit = (channel: "stdout" | "stderr", text: string) =>
  Effect.gen(function* () {
    const stdio = yield* Stdio.Stdio;
    yield* Stream.make(text).pipe(Stream.run(stdio[channel]({ endOnDone: false })));
  });

const out = (text: string) => emit("stdout", text);
const line = (text: string = "") => emit("stdout", `${text}\n`);
const warn = (text: string) => emit("stderr", `${text}\n`);
const printJson = (value: unknown) => emit("stdout", `${dumps(value, { indent: 2 })}\n`);

// Files and stdin

const readInput = Effect.fn("readInput")(function* (path: string) {
  if (path === "-") {
    const stdio = yield* Stdio.Stdio;
    return yield* stdio.stdin.pipe(
      Stream.decodeText(),
      Stream.mkString,
      Effect.mapError(
        (fault) => new UsageError({ message: `cannot read stdin: ${fault.message}` }),
      ),
    );
  }
  const fs = yield* FileSystem.FileSystem;
  return yield* fs
    .readFileString(path)
    .pipe(
      Effect.mapError(
        (fault) => new UsageError({ message: `cannot read ${path}: ${fault.message}` }),
      ),
    );
});

const writeOutput = Effect.fn("writeOutput")(function* (path: string, text: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs
    .writeFileString(path, text)
    .pipe(
      Effect.mapError(
        (fault) => new UsageError({ message: `cannot write ${path}: ${fault.message}` }),
      ),
    );
});

const byteLength = (text: string): number => Buffer.byteLength(text, "utf8");

// Flags

const optional = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional);

const toggle = (name: string, description: string) =>
  Flag.Boolean(name).pipe(Flag.withDescription(description), Flag.withDefault(false));

/** The theme, surface, accent, seed, and viz flags that `tokens` and `init` share. */
const contextFlags = (themeHelp: string, seedHelp: string) => ({
  theme: optional("theme", themeHelp),
  surface: optional("surface", "Neutral surface id, such as slate"),
  accent: optional("accent", "Accent id, such as cobalt"),
  seed: optional("seed", seedHelp),
  viz: optional("viz", "Viz set id, such as okabe-ito"),
});

// bundle

const bundleCommand = Command.make(
  "bundle",
  {
    input: Argument.String("input").pipe(Argument.withDescription("HTML file, or - for stdin")),
    output: Flag.String("output").pipe(
      Flag.withAlias("o"),
      Flag.withDescription("Output file (default: stdout)"),
      Flag.optional,
    ),
    inPlace: toggle("in-place", "Replace the input file"),
    target: Flag.Literals("target", TARGETS).pipe(Flag.withDefault("standalone")),
    json: toggle("json", "Print metadata and byte counts as JSON"),
  },
  Effect.fn("bundle")(function* ({ input, output, inPlace, target, json }) {
    if (inPlace && Option.isSome(output))
      return yield* new UsageError({ message: "give -o or --in-place, not both" });
    if (inPlace && input === "-")
      return yield* new UsageError({ message: "--in-place needs a file, not stdin" });
    const source = yield* readInput(input);
    const [html, meta] = bundle(source, target);
    const path = inPlace ? Option.some(input) : Option.filter(output, (p) => p !== "-");
    if (Option.isSome(path)) yield* writeOutput(path.value, html);
    const report = {
      ...meta,
      input,
      output: Option.getOrElse(path, () => "-"),
      inputBytes: byteLength(source),
      outputBytes: byteLength(html),
    };
    if (json) {
      yield* printJson(Option.isSome(path) ? report : { ...report, html });
    } else if (Option.isSome(path)) {
      yield* line(
        `Wrote ${path.value}: ${report.outputBytes} bytes, ${meta.uiCssBytes} of them Pressbed UI CSS.`,
      );
    } else {
      yield* out(html);
    }
    for (const message of meta.warnings) yield* warn(`warning: ${message}`);
  }),
).pipe(Command.withDescription("Stamp the Pressbed UI style block into a page"));

// check and verify

const checkOptions = {
  file: Argument.String("file").pipe(Argument.withDescription("HTML file, or - for stdin")),
  strict: toggle("strict", "Fail on warnings too"),
  json: toggle("json", "Print the report as JSON"),
  allowCustomJs: toggle(
    "allow-custom-js",
    "Allow sandboxed inline author scripts with interactive=app",
  ),
  allowExternalAssets: toggle(
    "allow-external-assets",
    "Allow external https: stylesheets, images, media, and fonts",
  ),
};

const checkPage = Effect.fn("check")(function* ({
  file,
  strict,
  json,
  allowCustomJs,
  allowExternalAssets,
}: {
  readonly file: string;
  readonly strict: boolean;
  readonly json: boolean;
  readonly allowCustomJs: boolean;
  readonly allowExternalAssets: boolean;
}) {
  const report = verifyHtml(yield* readInput(file), { allowCustomJs, allowExternalAssets });
  const failed = report.errors.length > 0 || (strict && report.warnings.length > 0);
  if (json) {
    yield* printJson({ ...report, ok: !failed, file });
  } else {
    for (const [kind, items] of [
      ["error", report.errors],
      ["warning", report.warnings],
    ] as const) {
      for (const item of items) {
        const where = item.line === undefined ? `${file}: ` : `${file}:${item.line}: `;
        const fix = item.fix === undefined ? "" : ` Fix: ${item.fix}`;
        yield* line(`${where}${kind} ${item.code}: ${item.message}${fix}`);
      }
    }
    yield* line(
      `${file}: ${report.errors.length} errors, ${report.warnings.length} warnings, ${report.slotCount} slots.`,
    );
  }
  if (failed) return yield* new CheckFailed();
});

/** `verify` is the documented name (the skill and the Python command use it); `check` is an alias. */
const checkCommand = (name: string) =>
  Command.make(name, checkOptions, checkPage).pipe(
    Command.withDescription("Check a page offline: lint, slots, no script, no form"),
  );

// visual

const resolveVisualThemes = Effect.fn("resolveVisualThemes")(function* (
  spec: Option.Option<string>,
): Effect.fn.Return<ReadonlyArray<VisualTheme>, UsageError> {
  if (Option.isNone(spec)) return DEFAULT_VISUAL_THEMES;
  const trimmed = spec.value.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "all" || trimmed.toLowerCase() === "both") {
    return DEFAULT_VISUAL_THEMES;
  }
  const out: Array<VisualTheme> = [];
  const seen = new Set<VisualTheme>();
  for (const rawPart of trimmed.split(",")) {
    const token = rawPart.trim().toLowerCase();
    if (token === "all" || token === "both") {
      for (const mode of DEFAULT_VISUAL_THEMES) {
        if (!seen.has(mode)) {
          seen.add(mode);
          out.push(mode);
        }
      }
      continue;
    }
    if (token === "light" || token === "dark") {
      if (!seen.has(token)) {
        seen.add(token);
        out.push(token);
      }
      continue;
    }
    return yield* new UsageError({
      message: `unknown theme "${rawPart.trim()}". Expected light, dark, or both.`,
    });
  }
  return out;
});

const visualCommand = Command.make(
  "visual",
  {
    file: Argument.String("file").pipe(Argument.withDescription("HTML file, or - for stdin")),
    json: toggle("json", "Print the report as JSON"),
    strict: toggle("strict", "Exit 1 if any visual defect is found"),
    outDir: optional("out-dir", "Save PNG screenshots and report.json into DIR"),
    viewports: optional("viewports", 'Viewport list: "all", comma-separated IDs, or WxH'),
    themes: optional("themes", 'Theme list: "light", "dark", or "light,dark"'),
  },
  Effect.fn("visual")(function* ({ file, json, strict, outDir, viewports, themes }) {
    const usage = ({ message }: { readonly message: string }) => new UsageError({ message });
    const resolvedViewports = yield* resolveVisualViewportsEffect(
      Option.getOrUndefined(viewports),
    ).pipe(Effect.mapError(usage));
    const resolvedThemes = yield* resolveVisualThemes(themes);
    const html = yield* readInput(file);
    const result = yield* verifyVisualHtmlEffect(html, {
      viewports: resolvedViewports,
      themes: resolvedThemes,
      outDir: Option.getOrUndefined(outDir),
    }).pipe(Effect.mapError(usage));
    const s = result.score;
    if (json) {
      yield* printJson({
        ok: result.ok,
        file,
        viewCount: result.viewCount,
        runtimeMs: result.runtimeMs,
        pixel_visibility_score: s.pixel_visibility_score,
        layout_alignment_score: s.layout_alignment_score,
        control_craft_score: s.control_craft_score,
        overall_score: s.overall_score,
        defect_count: s.defect_count,
        defects: s.defects,
        screenshots: result.screenshots,
      });
    } else {
      yield* line(
        `${file}: ${result.viewCount} views (${result.runtimeMs}ms), score ${s.overall_score} (vis=${s.pixel_visibility_score} layout=${s.layout_alignment_score} craft=${s.control_craft_score}), ${s.defect_count} defects`,
      );
      for (const d of s.defects) {
        yield* line(`- [${d.category}] (${d.viewId}) ${d.code}: ${d.detail}`);
      }
    }
    if (strict && !result.ok) return yield* new CheckFailed();
  }),
).pipe(
  Command.withDescription("Render a page in headless Chromium and score pixels, layout, and craft"),
);

// catalog

const unknownMessage = (kind: string, value: string, choices: Iterable<string>): string => {
  const hint = Option.match(
    Option.fromNullishOr(getCloseMatches(value, [...choices].sort(), 1)[0]),
    {
      onNone: () => "",
      onSome: (close) => ` Did you mean "${close}"?`,
    },
  );
  return `unknown ${kind} "${value}".${hint} Run "${PROG} catalog --json" for the list.`;
};

const printDesignCatalog = Effect.fn("printDesignCatalog")(function* () {
  yield* line(`Pressbed UI design catalog (contract v${C.DESIGN_CONTRACT_VERSION})`);
  yield* line();
  yield* line(`Launch packs (${C.LAUNCH_PACKS.length})`);
  for (const pack of C.LAUNCH_PACKS) {
    yield* line(`  ${pack.id.padEnd(7)} ${pack.name}: ${pack.description}`);
  }
  yield* line();
  const legacy = C.PACKS["warm-editorial"];
  yield* line("Legacy packs (1)");
  yield* line(`  ${legacy.id.padEnd(14)} ${legacy.name}: ${legacy.description}`);
  yield* line();
  const archetypes = Object.values(C.ARCHETYPES);
  yield* line(`Archetypes (${archetypes.length})`);
  const archetypeWidth = Math.max(...archetypes.map((archetype) => archetype.id.length));
  for (const archetype of archetypes) {
    const [first, second] = archetype.supportedPacks;
    yield* line(
      `  ${archetype.id.padEnd(archetypeWidth)}  ${archetype.name}: ${archetype.description} Packs: ${first}, ${second}.`,
    );
    const parts = ARCHETYPE_DATA_PARTS[archetype.id].map((entry) =>
      entry.required ? entry.part : `${entry.part}?`,
    );
    yield* line(`  ${"".padEnd(archetypeWidth)}  Parts: ${parts.join(", ")}`);
  }
  yield* line();
  yield* line(`Curated pairings (${C.SUPPORTED_PAIRINGS.length})`);
  const pairings = C.SUPPORTED_PAIRINGS.map((pairing) => ({
    label: `${pairing.pack} / ${pairing.archetype}`,
    role: pairing.role,
  }));
  const pairingWidth = Math.max(...pairings.map((pairing) => pairing.label.length));
  for (const pairing of pairings) {
    yield* line(`  ${pairing.label.padEnd(pairingWidth)}  ${pairing.role}`);
  }
  yield* line();
  yield* line("Intent routing");
  const groups = new Map<string, Array<string>>();
  for (const [intent, choice] of Object.entries(C.SELECTION_POLICY_V2.intents)) {
    const key = `${choice.pack} / ${choice.archetype}`;
    const intents = groups.get(key) ?? [];
    intents.push(intent);
    groups.set(key, intents);
  }
  for (const [key, intents] of groups) {
    yield* line(`  ${intents.join(", ")} -> ${key}`);
  }
  yield* line();
  const defaultPairing = C.SELECTION_POLICY_V2.defaultPairing;
  yield* line(`Default pairing: ${defaultPairing.pack} / ${defaultPairing.archetype}`);
});

const chartCatalog = {
  marks: PLOT_MARK_TYPES,
  options: Object.keys(PlotSpecSchema.fields),
  datum: Object.keys(PlotDatumSchema.fields),
  mark: Object.keys(PlotMarkSchema.fields),
  requiredFields: CHART_REQUIRED_FIELDS,
  formats: NUMBER_FORMAT_KINDS,
  subPanes: ["volume", "rsi", "macd", "drawdown"] as const,
  animations: ["auto", "draw", "rise", "reveal", "fade", "none"] as const,
  presentations: C.PRESENTATION_MODES,
  examples: CHART_EXAMPLES,
  guide: [
    "Compare categories with bar, dot or lollipop. Use stackedBar or stackedBar100 for parts of a total. Positive and negative values stack separately.",
    "Compare before (y2) and after (y) with dumbbell. Set startLabel and endLabel for the key. Use range for an interval.",
    "Omit y2 to connect the minimum and maximum across series in each category. Overlay dots to show the distribution.",
    "Layer barX, stackedBarX, dotX, lollipopX, rangeX, dumbbellX, waterfallX, bulletX and varianceX horizontally. Put the category in x (or label) and the value in y.",
    "Use slope for ordered stages in x. Match observations by series or label. Use line, step, area, stackedArea, stackedArea100 or sparkline for trends.",
    "Use candlestick, ohlc or heikinAshi for OHLCV market action with xScale time or tradingTime (gapless). Add sma, ema, vwap, bollinger, areaBand or confidenceBand overlays and synchronized volume, rsi, macd or drawdown subPanes.",
    "Use waterfall or waterfallX (role: start, delta, subtotal, total) for financial bridges, bullet or bulletX for budget-vs-actual KPIs, variance or varianceX for PnL attribution, and fan for percentile forecast cones (p10..p90).",
    "Use heatmap for monthly returns calendars, correlation or sensitivity grids; treemap for hierarchical allocation with signed change; histogram for return distributions with VaR ruleX; boxplot for quartiles and outliers; event for earnings or dividend markers.",
    "Use format (currency, percent, percentChange, bps, multiple, compact, signed, decimals), normalize (base100 or percentChange), yRight with axis right for dual units, and financePalette cb-safe for CVD-safe gain/loss tokens.",
    "Use scatter for tradeoffs. Set size to a positive weight for bubbles, or radius (0 to 24, excluding zero) for fixed dots.",
    "Filter a mark by series. Set opacity from 0 to 1. Use facet with fx or fy to split panels by a field.",
    "Use ruleX or ruleY with value for a target. Use bandX or bandY with range [low, high]. Set annotate to false to hide the callout.",
    "Choose linear, log, time or tradingTime for xScale, and linear or log for yScale. Log axes need positive data and domains. Bars, areas and lollipops start at zero.",
    "Enable broadcast animations with animate (auto, draw, rise, reveal, fade) or --animate, interactive crosshairs/zoom/sync/frames with interactive or --interactive, and 16:9 slide/stream layouts with presentation (slide, stream), steps, chrome, cameraCorner or --slide / --stream.",
    "Set directLabels to auto, true, false, value, label or both. Use valueLabel for formatted text and note for table details.",
    "Use compactTicks for k and M. Set width from 280 to 1200 and height from 160 to 1200.",
  ],
  example: {
    id: "delivery",
    title: "Delivery time",
    unit: "days",
    data: [
      { id: "a", label: "Local", y2: 4, y: 2 },
      { id: "b", label: "Regional", y2: 6, y: 5 },
    ],
    marks: [{ type: "dumbbellX", startLabel: "Before", endLabel: "After" }],
  } satisfies PlotSpec,
  financeExample: {
    id: "ebitda-bridge",
    title: "FY26 EBITDA bridge",
    format: { kind: "currency", currencyCode: "USD", compact: true },
    animate: "auto",
    interactive: true,
    data: [
      { id: "start", label: "FY25", y: 42_000_000, role: "start" },
      { id: "vol", label: "Volume", y: 11_500_000, role: "delta" },
      { id: "price", label: "Mix & Price", y: 4_800_000, role: "delta" },
      { id: "cost", label: "COGS", y: -6_300_000, role: "delta" },
      { id: "end", label: "FY26", y: 52_000_000, role: "total" },
    ],
    marks: [{ type: "waterfall" }],
  } satisfies PlotSpec,
};

const compactCatalogItem = (item: RegistryItem) => ({
  slot: item.slot,
  category: item.category,
  summary: item.summary,
  ...(item.subslots.length > 0 ? { subslots: item.subslots } : {}),
  ...(item.variants.length > 0 ? { variants: item.variants } : {}),
  ...(item.sizes !== undefined && item.sizes.length > 0 ? { sizes: item.sizes } : {}),
});

const catalogCommand = Command.make(
  "catalog",
  {
    category: Flag.Literals("category", CATEGORIES).pipe(
      Flag.withDescription("Only list this category"),
      Flag.optional,
    ),
    slot: optional("slot", "Show one slot with copyable markup"),
    designs: toggle("designs", "List packs, archetypes, curated pairings, and intent routing"),
    charts: toggle("charts", "List chart marks, spec options and selection guidance"),
    all: toggle("all", "Include legacy and wireframe slots"),
    json: toggle("json", "Print the catalog as JSON"),
  },
  Effect.fn("catalog")(function* ({ category, slot, designs, charts, all, json }) {
    if (charts) {
      if (json) return yield* printJson(chartCatalog);
      yield* line("Chart guide for pressbed ui chart spec.json");
      for (const key of [
        "marks",
        "options",
        "datum",
        "mark",
        "formats",
        "subPanes",
        "animations",
        "presentations",
      ] as const)
        yield* line(`${key.padEnd(14)} ${chartCatalog[key].join(", ")}`);
      yield* line(
        `required       spec(${chartCatalog.requiredFields.spec.join(", ")}) datum(${chartCatalog.requiredFields.datum.join(", ")}) mark(${chartCatalog.requiredFields.mark.join(", ")})`,
      );
      for (const tip of chartCatalog.guide) yield* line("• " + tip);
      yield* line("Examples:");
      for (const [family, spec] of Object.entries(chartCatalog.examples))
        yield* line(`  ${family.padEnd(12)} ${spec}`);
      return yield* printJson(chartCatalog.example);
    }
    if (designs) {
      if (json) {
        return yield* printJson({
          version: UI_VERSION,
          contractVersion: C.DESIGN_CONTRACT_VERSION,
          packs: C.LAUNCH_PACKS,
          legacyPacks: [C.PACKS["warm-editorial"]],
          archetypes: Object.values(C.ARCHETYPES).map((archetype) => ({
            ...archetype,
            dataParts: ARCHETYPE_DATA_PARTS[archetype.id],
          })),
          pairings: C.SUPPORTED_PAIRINGS,
          selectionPolicy: C.SELECTION_POLICY_V2,
        });
      }
      return yield* printDesignCatalog();
    }
    if (Option.isSome(slot)) {
      const found = getItem(slot.value);
      if (Option.isNone(found)) {
        const message = unknownMessage("slot", slot.value, knownSlots()).replace(
          ` Run "${PROG} catalog --json" for the list.`,
          "",
        );
        return yield* new UsageError({ message });
      }
      const item = found.value;
      if (json) return yield* printJson(item);
      yield* line(`${item.slot}  (${item.category}, chunk ${item.chunk})`);
      yield* line(item.summary);
      for (const [label, values] of [
        ["Variants", item.variants],
        ["Subslots", item.subslots],
        ["Sizes", item.sizes ?? []],
      ] as const) {
        if (values.length > 0) yield* line(`${label}: ${values.join(", ")}`);
      }
      yield* line();
      return yield* line(item.markup);
    }
    const doc = catalog();
    const trimmed = !all && Option.isNone(category);
    const items = trimmed
      ? defaultCatalogItems(doc)
      : doc.items.filter((i) =>
          Option.match(category, { onNone: () => true, onSome: (c) => i.category === c }),
        );
    if (json) {
      if (trimmed) {
        return yield* emit(
          "stdout",
          `${dumps(
            {
              version: doc.version,
              count: items.length,
              trimmed: true,
              items: items.map(compactCatalogItem),
            },
            { compact: true },
          )}\n`,
        );
      }
      return yield* printJson({ version: doc.version, count: items.length, items });
    }
    const width = items.reduce((w, i) => Math.max(w, i.slot.length), 4);
    for (const name of CATEGORIES) {
      const group = items.filter((i) => i.category === name);
      if (group.length === 0) continue;
      yield* line(`${name} (${group.length})`);
      for (const item of group) yield* line(`  ${item.slot.padEnd(width)}  ${item.summary}`);
    }
    yield* line(`\nRun "${PROG} catalog --slot SLOT" for markup.`);
    if (trimmed) yield* line(`Run "${PROG} catalog --all" to include legacy and wireframe slots.`);
  }),
).pipe(Command.withDescription("Browse the catalog slots"));

// tokens

interface Context {
  readonly kind: T.Kind;
  readonly ident: string;
  readonly pinned: S.Mode | undefined;
}

const resolveContext = Effect.fn("resolveContext")(function* (
  theme: Option.Option<string>,
  surface: Option.Option<string>,
): Effect.fn.Return<Context, UsageError> {
  if (Option.isSome(theme) && Option.isSome(surface)) {
    return yield* new UsageError({ message: "give --theme or --surface, not both" });
  }
  if (Option.isSome(surface)) {
    if (!Object.hasOwn(T.surfaces(), surface.value)) {
      return yield* new UsageError({
        message: unknownMessage("surface", surface.value, Object.keys(T.surfaces())),
      });
    }
    return { kind: "surface", ident: surface.value, pinned: undefined };
  }
  const name = Option.getOrElse(theme, () => T.DEFAULT_THEME);
  const resolved = T.resolveTheme(name);
  if (Option.isNone(resolved)) {
    const choices = [...T.presets().keys(), ...Object.keys(T.THEME_ALIASES)];
    return yield* new UsageError({ message: unknownMessage("theme", name, choices) });
  }
  return { kind: "theme", ident: resolved.value[0], pinned: resolved.value[1] };
});

/** A hex color or a hue from 0 to 360. */
const resolveSeed = Effect.fn("resolveSeed")(function* (
  value: string,
): Effect.fn.Return<S.Seed, UsageError> {
  if (isHue(value)) return Number(value);
  if (S.isHex(value)) return S.normalizeHex(value);
  return yield* new UsageError({
    message: `seed must be a hex color or a hue (#2563eb, or 0 to 360): '${value}'`,
  });
});

const resolveAccent = Effect.fn("resolveAccent")(function* (
  accent: Option.Option<string>,
  seed: Option.Option<string>,
): Effect.fn.Return<Option.Option<S.Seed>, UsageError> {
  if (Option.isSome(accent) && Option.isSome(seed)) {
    return yield* new UsageError({ message: "give --accent or --seed, not both" });
  }
  if (Option.isSome(seed)) return Option.some(yield* resolveSeed(seed.value));
  if (Option.isSome(accent)) {
    if (!Object.hasOwn(T.accents(), accent.value)) {
      return yield* new UsageError({
        message: unknownMessage("accent", accent.value, Object.keys(T.accents())),
      });
    }
    return Option.some(accent.value);
  }
  return Option.none();
});

const resolveViz = Effect.fn("resolveViz")(function* (
  viz: Option.Option<string>,
): Effect.fn.Return<Option.Option<string>, UsageError> {
  if (Option.isSome(viz) && !Object.hasOwn(T.vizSets(), viz.value)) {
    return yield* new UsageError({
      message: unknownMessage("viz set", viz.value, Object.keys(T.vizSets())),
    });
  }
  return viz;
});

const tokensCommand = Command.make(
  "tokens",
  {
    ...contextFlags(
      "Preset id or alias, such as graphite",
      "Accent seed: a hex color or a hue from 0 to 360",
    ),
    mode: Flag.Literals("mode", ["light", "dark", "both"]).pipe(Flag.withDefault("both")),
    contrast: Flag.Literals("contrast", S.CONTRASTS).pipe(Flag.withDefault("normal")),
    check: toggle("check", "Check WCAG contrast and CVD separation"),
    all: toggle("all", "Check every preset, surface, accent, and viz set"),
    json: toggle("json", "Print the result as JSON"),
  },
  Effect.fn("tokens")(function* (options) {
    const { theme, surface, accent, seed, viz, mode, contrast, check, all, json } = options;
    if (all) {
      if ([theme, surface, accent, seed, viz].some(Option.isSome)) {
        return yield* new UsageError({
          message: "--all takes no --theme, --surface, --accent, --seed, or --viz",
        });
      }
      const failures = V.validateAll();
      const contexts = V.contexts().map(([k, i]) => `${k}:${i}`);
      if (json) {
        yield* printJson({ ok: failures.length === 0, contexts, failures });
      } else {
        for (const failure of failures) yield* line(failure);
        yield* line(
          `${failures.length === 0 ? "pass" : "FAIL"}: ${contexts.length} contexts, ${failures.length} failures.`,
        );
      }
      if (failures.length > 0) return yield* new CheckFailed();
      return;
    }
    const context = yield* resolveContext(theme, surface);
    const spec = yield* resolveAccent(accent, seed);
    const vizId = yield* resolveViz(viz);
    const modes: ReadonlyArray<S.Mode> =
      mode === "both" ? (context.pinned === undefined ? S.MODES : [context.pinned]) : [mode];
    const solved = modes.map((m) => {
      const tokens = T.modeTokens(context.kind, context.ident, m, {
        accent: Option.getOrUndefined(spec),
        viz: Option.getOrUndefined(vizId),
        contrast,
      });
      const label = `${context.kind}:${context.ident}:${m}:${contrast}:`;
      const failures = check
        ? [
            ...V.checkMode(tokens, { contrast, label }),
            ...(Option.isSome(vizId) ? V.checkCvd(V.chartColors(tokens), label) : []),
          ]
        : [];
      return { mode: m, tokens, failures };
    });
    const failures = solved.flatMap((entry) => entry.failures);
    if (json) {
      yield* printJson({
        context: { kind: context.kind, id: context.ident },
        contrast,
        modes: Object.fromEntries(solved.map((entry) => [entry.mode, entry.tokens])),
        ...(check ? { ok: failures.length === 0, failures } : {}),
      });
    } else {
      yield* line(`${context.kind} ${context.ident}, contrast ${contrast}`);
      for (const entry of solved) {
        yield* line(`${entry.mode}`);
        for (const [key, value] of Object.entries(entry.tokens)) yield* line(`  --${key} ${value}`);
      }
      if (check) {
        for (const failure of failures) yield* line(failure);
        yield* line(failures.length === 0 ? "pass" : `FAIL: ${failures.length} failures.`);
      }
    }
    if (failures.length > 0) return yield* new CheckFailed();
  }),
).pipe(
  Command.withDescription(
    "Solve Pigment tokens for a theme or surface, with an accent and a viz set",
  ),
);

// init

const MODES = ["auto", "light", "dark"] as const;

const initAttributes = Effect.fn("initAttributes")(function* (input: {
  readonly theme: Option.Option<string>;
  readonly surface: Option.Option<string>;
  readonly accent: Option.Option<string>;
  readonly seed: Option.Option<string>;
  readonly viz: Option.Option<string>;
  readonly mode: string;
}): Effect.fn.Return<ReadonlyArray<readonly [string, string]>, UsageError> {
  const { theme, surface, accent, seed, viz, mode } = input;
  if (Option.isSome(theme) && Option.isSome(surface))
    return yield* new UsageError({ message: "give --theme or --surface, not both" });
  if (Option.isSome(accent) && Option.isSome(seed))
    return yield* new UsageError({ message: "give --accent or --seed, not both" });
  if (Option.isSome(theme) || Option.isSome(surface)) yield* resolveContext(theme, surface);
  yield* resolveAccent(accent, Option.none());
  if (Option.isSome(seed) && !S.isHex(seed.value))
    return yield* new UsageError({
      message: `--seed must be a hex color such as #2563eb: '${seed.value}'`,
    });
  yield* resolveViz(viz);
  const pairs: ReadonlyArray<readonly [string, Option.Option<string>]> = [
    ["theme", theme],
    ["surface", surface],
    ["accent", accent],
    ["seed", Option.map(seed, S.normalizeHex)],
    ["viz", viz],
    ["mode", mode === "auto" ? Option.none() : Option.some(mode)],
  ];
  return pairs.flatMap(([key, value]) =>
    Option.match(value, { onNone: () => [], onSome: (text) => [[key, text] as const] }),
  );
});

const hasLayoutChunk = (archetype: C.ArchetypeId | undefined): boolean =>
  archetype !== undefined &&
  chunks().some(
    (chunk) =>
      chunk.condition.kind === "meta" &&
      chunk.condition.key === "archetype" &&
      chunk.condition.values.includes(archetype),
  );

/** The starter page that `pressbed ui init` writes. */
const starterHtml = (
  attrs: string,
  metaContent: string,
  title: string,
  main: string,
  includeStyle: boolean,
): string => `<!doctype html>
<html lang="en"${attrs}>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="pressbed-ui" content="${htmlEscape(metaContent)}">
<title>${title}</title>${
  includeStyle
    ? `
<style>
main { max-width: 72rem; margin: 0 auto; padding: var(--gutter); display: grid; gap: calc(var(--space) * 2); }
</style>`
    : ""
}
</head>
<body>
${main}
</body>
</html>
`;

interface StarterSelection {
  readonly pack: C.PackId | undefined;
  readonly archetype: C.ArchetypeId | undefined;
  readonly kind: "bare" | C.ArchetypeId;
}

const resolveStarterPair = (
  pack: C.PackId | undefined,
  archetype: C.ArchetypeId | undefined,
): { readonly pack: C.PackId | undefined; readonly archetype: C.ArchetypeId | undefined } => {
  if (archetype !== undefined && pack === undefined) {
    return { pack: C.ARCHETYPES[archetype].defaultPack, archetype };
  }
  if (pack !== undefined && archetype === undefined) {
    if (pack === "warm-editorial") return { pack, archetype: undefined };
    return { pack, archetype: C.resolveDesignSelection({ explicitPack: pack }).archetype };
  }
  return { pack, archetype };
};

const resolveStarterSelection = Effect.fn("resolveStarterSelection")(function* (input: {
  readonly pack: Option.Option<string>;
  readonly archetype: Option.Option<string>;
  readonly bare: boolean;
  readonly hasContext: boolean;
}): Effect.fn.Return<StarterSelection, UsageError> {
  const rawPack = Option.getOrUndefined(input.pack);
  const rawArchetype = Option.getOrUndefined(input.archetype);
  if (rawPack !== undefined && !C.isPackId(rawPack)) {
    return yield* new UsageError({ message: unknownMessage("pack", rawPack, C.PACK_IDS) });
  }
  if (rawArchetype !== undefined && !C.isArchetypeId(rawArchetype)) {
    return yield* new UsageError({
      message: unknownMessage("archetype", rawArchetype, C.ARCHETYPE_IDS),
    });
  }
  if (
    rawPack !== undefined &&
    rawArchetype !== undefined &&
    !C.isSupportedPairing(rawPack, rawArchetype)
  ) {
    return yield* new UsageError({ message: C.unsupportedPairingMessage(rawPack, rawArchetype) });
  }
  const hasExplicitDesign = rawPack !== undefined || rawArchetype !== undefined;
  if (input.bare) {
    if (!hasExplicitDesign) return { pack: undefined, archetype: undefined, kind: "bare" };
    const pair = resolveStarterPair(rawPack, rawArchetype);
    return { ...pair, kind: "bare" };
  }
  if (!hasExplicitDesign) {
    if (input.hasContext) return { pack: undefined, archetype: undefined, kind: "article" };
    return { pack: "press", archetype: "article", kind: "article" };
  }
  const pair = resolveStarterPair(rawPack, rawArchetype);
  return { ...pair, kind: pair.archetype ?? "article" };
});

/** Python `str(Path(p))` for plain paths: no `./`, no doubled or trailing slash. */
const displayPath = (path: string): string => {
  const absolute = path.startsWith("/");
  const parts = path.split("/").filter((part) => part !== "" && part !== ".");
  return (absolute ? "/" : "") + (parts.join("/") || (absolute ? "" : "."));
};

const initCommand = Command.make(
  "init",
  {
    file: Argument.String("file").pipe(Argument.withDescription("HTML file, or - for stdout")),
    ...contextFlags("Preset id, such as graphite", "Accent seed hex, such as #2563eb"),
    mode: Flag.Literals("mode", MODES).pipe(Flag.withDefault("auto")),
    title: Flag.String("title").pipe(Flag.withDefault("Untitled plan")),
    pack: optional("pack", "Visual pack id: press, grid, studio, index, or warm-editorial"),
    archetype: optional(
      "archetype",
      "Layout archetype id: article, decision, spec, comparison, portfolio, or report",
    ),
    bare: toggle("bare", "Write a minimal bare HTML5 starter without archetype scaffolding"),
    full: toggle("full", "Write the full Pure-Space archetype starter skeleton"),
    deck: toggle("deck", "Write a 16:9 live-streamable Pure-Space slide deck starter"),
    force: toggle("force", "Replace an existing file"),
    json: toggle("json", "Print the result as JSON"),
  },
  Effect.fn("init")(function* ({
    file,
    title,
    force,
    json,
    pack,
    archetype,
    bare,
    full,
    deck,
    ...rest
  }) {
    if (bare && full) {
      return yield* new UsageError({ message: "give --full or --bare, not both" });
    }
    const attrs = yield* initAttributes(rest);
    const selection = yield* resolveStarterSelection({
      pack: deck && Option.isNone(pack) ? Option.some("index") : pack,
      archetype: deck && Option.isNone(archetype) ? Option.some("report") : archetype,
      bare,
      hasContext: Option.isSome(rest.theme) || Option.isSome(rest.surface),
    });
    const text = attrs.map(([key, value]) => ` data-ui-${key}="${htmlEscape(value)}"`).join("");
    const metaParts = ["1"];
    if (selection.pack !== undefined) metaParts.push(`pack=${selection.pack}`);
    if (selection.archetype !== undefined) metaParts.push(`archetype=${selection.archetype}`);
    if (deck) metaParts.push("interactive=viz");
    const escapedTitle = htmlEscape(title);
    const main = deck
      ? `<main>\n<div data-slot="deck" data-pb-deck="1">\n<section data-slot="slide">\n<header data-slide-header><p data-slide-kicker>Slide 01</p><h1>${escapedTitle}</h1></header>\n<div data-slide-body><p>Add finance charts with <code>pressbed ui chart spec.json --slide --interactive --animate</code>.</p></div>\n<footer data-slide-footer><span>Press F fullscreen · H clean OBS · R replay · G overview · T theme</span><span>01</span></footer>\n</section>\n<section data-slot="slide">\n<header data-slide-header><p data-slide-kicker>Slide 02</p><h2>Key evidence</h2></header>\n<div data-slide-body><p>Replace this block with a rendered chart figure.</p></div>\n<footer data-slide-footer><span>${escapedTitle}</span><span>02</span></footer>\n</section>\n</div>\n</main>`
      : selection.kind === "bare"
        ? `<main><h1>${escapedTitle}</h1><p>Start writing here.</p></main>`
        : `<main>
${richStarterBodies[selection.kind](escapedTitle)}
</main>`;
    const page = starterHtml(
      text,
      metaParts.join(" "),
      escapedTitle,
      main,
      selection.kind !== "bare" && !hasLayoutChunk(selection.archetype),
    );
    const report = {
      ok: true,
      output: file,
      pack: selection.pack ?? null,
      archetype: selection.archetype ?? null,
      bare,
      full: !bare && !deck,
      attributes: Object.fromEntries(attrs.map(([key, value]) => [`data-ui-${key}`, value])),
      bytes: byteLength(page),
    };
    if (file === "-") {
      return yield* json ? printJson({ ...report, html: page }) : out(page);
    }
    const fs = yield* FileSystem.FileSystem;
    // A dangling symlink is not `exists`, but writing to it still follows the link.
    const present = yield* Effect.all([
      fs.exists(file),
      fs.readLink(file).pipe(Effect.as(true)),
    ]).pipe(
      Effect.map(([exists, link]) => exists || link),
      Effect.catch(() => fs.exists(file)),
      Effect.catch(() => Effect.succeed(false)),
    );
    const shown = displayPath(file);
    if (present && !force) {
      const message = `${shown} exists. Use --force to replace it.`;
      if (json) yield* printJson({ ok: false, error: message, output: file });
      else yield* warn(`${PROG}: ${message}`);
      return yield* new CheckFailed();
    }
    yield* writeOutput(file, page);
    if (json) return yield* printJson(report);
    yield* line(`Wrote ${shown}`);
    yield* line(`Preview: ${PROG} bundle ${shown} -o preview.html`);
    yield* line(`Check:   ${PROG} verify ${shown}`);
  }),
).pipe(Command.withDescription("Write an opt-in starter page"));

const chartCommand = Command.make(
  "chart",
  {
    input: Argument.String("spec").pipe(Argument.withDescription("Plot JSON file, or - for stdin")),
    output: Flag.String("output").pipe(Flag.withAlias("o"), Flag.optional),
    page: toggle("page", "Bundle a standalone HTML page"),
    interactive: toggle("interactive", "Enable certified pb-chart interactive runtime"),
    animate: toggle("animate", "Enable broadcast-grade chart animations"),
    slide: toggle("slide", "Format chart for 16:9 slide presentation"),
    stream: toggle("stream", "Format chart for 16:9 live-stream presentation"),
    palette: Flag.Literals("palette", C.FINANCE_PALETTES).pipe(
      Flag.withDescription("Finance semantic palette: classic or cb-safe"),
      Flag.optional,
    ),
    pack: optional("pack", "Visual pack for the page"),
    archetype: optional("archetype", "Layout for the page"),
    json: toggle("json", "Print output metadata as JSON"),
  },
  Effect.fn("chart")(function* ({
    input,
    output,
    page,
    interactive,
    animate,
    slide,
    stream,
    palette,
    pack,
    archetype,
    json,
  }) {
    const design = yield* resolveStarterSelection({
      pack,
      archetype,
      bare: false,
      hasContext: false,
    });
    const usage = ({ message }: { readonly message: string }) => new UsageError({ message });
    const raw = yield* readInput(input);
    const decoded = yield* decodePlotJsonEffect(raw).pipe(Effect.mapError(usage));
    const presentation = stream ? "stream" : slide ? "slide" : decoded.presentation;
    const spec: PlotSpec = {
      ...decoded,
      ...(interactive && !decoded.interactive ? { interactive: true } : {}),
      ...(animate && decoded.animate === undefined ? { animate: "auto" as const } : {}),
      ...(presentation !== undefined ? { presentation } : {}),
      ...((slide || stream) && decoded.aspectRatio === undefined
        ? { aspectRatio: "16:9" as const }
        : {}),
      ...(Option.isSome(palette) ? { financePalette: palette.value } : {}),
    };
    const isInteractive = Boolean(spec.interactive || spec.frames?.length || spec.steps?.length);
    const figure = yield* renderPlotFigureEffect(spec).pipe(Effect.mapError(usage));
    const meta =
      `1 pack=${design.pack}` +
      (design.archetype ? ` archetype=${design.archetype}` : "") +
      (isInteractive ? " interactive=viz" : "");
    const html = page
      ? bundle(
          starterHtml(
            "",
            meta,
            htmlEscape(spec.title),
            `<main>${figure}</main>`,
            !hasLayoutChunk(design.archetype),
          ),
        )[0]
      : figure;
    const path = Option.getOrElse(output, () => "-");
    if (path !== "-") yield* writeOutput(path, html);
    if (json)
      yield* printJson({
        ok: true,
        input,
        output: path,
        inputBytes: byteLength(raw),
        outputBytes: byteLength(html),
        ...(path === "-" ? { html } : {}),
      });
    else if (path === "-") yield* out(html);
  }),
).pipe(Command.withDescription("Render a JSON chart as a static or interactive figure or page"));

// Program

export const root = Command.make(PROG).pipe(
  Command.withDescription("Bundle, check, browse, and solve Pressbed UI pages offline."),
  Command.withSubcommands([
    initCommand,
    bundleCommand,
    chartCommand,
    checkCommand("verify"),
    checkCommand("check"),
    visualCommand,
    catalogCommand,
    tokensCommand,
  ]),
);

const reportUsage = Effect.fn("reportUsage")(function* (usage: UsageError) {
  const stdio = yield* Stdio.Stdio;
  const args = yield* stdio.args;
  yield* warn(`${PROG}: ${usage.message}`);
  if (args.includes("--json")) yield* printJson({ ok: false, error: usage.message });
});

/** Run the command with the arguments of the `Stdio` service. The result is the exit code. */
export const execute = root.pipe(
  Command.run({ version: UI_VERSION }),
  Effect.as(0),
  Effect.catchTags({
    UsageError: (usage) => reportUsage(usage).pipe(Effect.as(2)),
    CheckFailed: () => Effect.succeed(1),
  }),
  Effect.catchIf(CliError.isCliError, () => Effect.succeed(2)),
);
