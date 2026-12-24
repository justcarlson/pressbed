/**
 * Render Markdown, plain text or a brief to one themed HTML document.
 * A port of `render` and its helpers in `tailplan_themes/__init__.py`.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { Effect, Option, Predicate, Record } from "effect";
import { chunks, CSS_FILES } from "@pressbed/ui/bundler";
import * as Contract from "@pressbed/ui/contract";
import * as Solve from "@pressbed/ui/color/solve";
import * as Tokens from "@pressbed/ui/color/tokens";
import { unescape } from "@pressbed/ui/html-parser";
import { htmlEscape, pyStrip } from "@pressbed/ui/py";
import { dumps } from "@pressbed/ui/pyjson";
import { BriefError, briefToBody, extractDesignFrontMatter, plain } from "./brief.ts";
import {
  isDocumentType,
  isLayout,
  LAYOUTS,
  type LayoutId,
  MODES,
  need,
  type PaletteV1,
  pigmentFamilies,
  policy,
  rawPresets,
  readAsset,
  registry,
  renderEngine,
  type RenderEngine,
  resolveTypography,
  selectId,
  solvedSummary,
  THEMES_DIR,
  ThemeError,
  type Typography,
} from "./catalog.ts";
import { codePointSlice, markdownToBody, titleFromContent } from "./markdown.ts";

const fail = (message: string): ThemeError => new ThemeError({ message });

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

export interface Target {
  readonly kind: "v1" | "preset";
  readonly id: string;
  readonly preset: string | undefined;
  readonly pinned: Solve.Mode | undefined;
  readonly v1: PaletteV1 | undefined;
}

const pinMode = (mode: string): Solve.Mode | undefined =>
  mode === "light" ? "light" : mode === "dark" ? "dark" : undefined;

/** Resolve a theme name and an optional mode to a v1 palette or a Pigment family. */
export const resolveTarget = (
  theme: string,
  documentType: string,
  mode: string | undefined,
): Effect.Effect<Target, ThemeError> =>
  Effect.gen(function* () {
    if (Predicate.isNotUndefined(mode) && !MODES.some((known) => known === mode)) {
      return yield* fail("Mode must be auto, light, or dark");
    }
    if (!isDocumentType(documentType)) return yield* fail("Invalid theme or document type");
    const themes = yield* registry();
    const rules = yield* policy(themes);
    const ident = selectId(rules, theme, documentType);
    const families = pigmentFamilies();
    const palette = themes.get(ident);
    if (Predicate.isNotUndefined(palette)) {
      const alias = Record.get(Tokens.LEGACY_ALIASES, ident);
      if (Option.isSome(alias)) {
        const [preset, legacyMode] = alias.value;
        const free = mode === undefined || mode === "auto";
        let pinned: Solve.Mode | undefined;
        if (Option.isSome(Record.get(Tokens.THEME_ALIASES, ident)))
          pinned = free ? legacyMode : pinMode(mode);
        else if (mode === undefined) pinned = legacyMode;
        else if (mode === "auto") pinned = undefined;
        else pinned = pinMode(mode);
        return { kind: "preset", id: ident, preset, pinned, v1: palette };
      }
      if (Predicate.isNotUndefined(mode) && mode !== "auto" && mode !== palette.mode) {
        return yield* fail(`Custom theme ${ident} supports only ${palette.mode} mode`);
      }
      return { kind: "v1", id: ident, preset: undefined, pinned: palette.mode, v1: palette };
    }
    if (families.has(ident)) {
      const pinned = mode === undefined || mode === "auto" ? undefined : pinMode(mode);
      return { kind: "preset", id: ident, preset: ident, pinned, v1: undefined };
    }
    return yield* fail(`Unknown theme: ${ident}. List themes with tailplan themes --json`);
  });

/** Adapt a v1 hex palette into Pigment semantic, status and chart tokens. */
export const v1PigmentTokens = (palette: PaletteV1, withViz: boolean): Record<string, string> => {
  const t = palette.tokens;
  const mode = palette.mode;
  const bg = Solve.normalizeHex(need(t, "background"));
  const surface = Solve.normalizeHex(need(t, "surface"));
  const planes = [bg, surface];
  const toward = mode === Solve.LIGHT ? Solve.DARK : Solve.LIGHT;
  const text = Solve.normalizeHex(need(t, "text"));
  const border = Solve.normalizeHex(need(t, "border"));
  const solvedAccent = Solve.solveMode(need(t, "accent"), bg, surface, { mode, muted: surface });
  const mutedForeground = Solve.solveLightness(need(t, "muted"), planes, Solve.TEXT_TARGET, {
    toward,
  });
  const out: Record<string, string> = {
    background: bg,
    foreground: text,
    card: surface,
    "card-foreground": text,
    popover: surface,
    "popover-foreground": text,
    muted: surface,
    "muted-foreground": mutedForeground,
    secondary: surface,
    "secondary-foreground": text,
    border,
    "border-subtle": Solve.mixOklab(need(t, "border"), bg, 0.5),
    "border-strong": border,
    input: border,
    "code-background": Solve.normalizeHex(need(t, "code-background")),
    "code-foreground": Solve.normalizeHex(need(t, "code-text")),
    heading: Solve.normalizeHex(need(t, "heading")),
    text,
    surface,
    "code-text": Solve.normalizeHex(need(t, "code-text")),
    ...solvedAccent,
  };
  const statusL = mode === Solve.LIGHT ? 0.52 : 0.74;
  for (const [key, spec] of Object.entries(Tokens.primitives().status)) {
    const seed = Solve.oklchHex(statusL, spec.chroma, spec.hue);
    const soft = Solve.mixOklab(bg, seed, mode === Solve.LIGHT ? 0.12 : 0.2);
    out[`${key}-surface`] = soft;
    out[key] = Solve.solveLightness(seed, [bg, surface, soft], Solve.TEXT_TARGET, { toward });
  }
  if (withViz) {
    const viz = need(Tokens.vizSets(), Tokens.DEFAULT_VIZ);
    const colors = (mode === Solve.LIGHT ? viz.light : viz.dark) ?? [];
    const charts = colors.map((color) =>
      Solve.solveLightness(Solve.normalizeHex(color), planes, Solve.EDGE_TARGET, { toward }),
    );
    Tokens.spread(charts, planes).forEach((color, at) => {
      out[`chart-${at + 1}`] = color;
    });
  }
  return out;
};

/** The shared Pigment layers, reset, density and base chunks. */
export const uiBaseCss = (): string =>
  chunks()
    .filter(
      (chunk) =>
        CSS_FILES.includes(chunk.file) &&
        (chunk.condition.kind === "always" || chunk.condition.kind === "standalone"),
    )
    .map((chunk) => chunk.css)
    .join("");

const uiMetaChunkCss = (key: "pack" | "archetype", value: string): string =>
  chunks()
    .filter(
      (chunk) =>
        chunk.condition.kind === "meta" &&
        chunk.condition.key === key &&
        chunk.condition.values.includes(value),
    )
    .map((chunk) => chunk.css)
    .join("");

const presetOf = (target: Target): string => target.preset ?? target.id;

// In rendered documents reading.css owns the column widths and noninteractive task markers.
// Keep the archetype's typography, vertical spacing and grid placement.
const READING_LAYOUT = `@layer tp.layouts {
  main:has(> .table-wrap) { inline-size: revert-layer; max-inline-size: revert-layer; }
  main > :not(.table-wrap) { margin-inline: revert-layer; max-inline-size: revert-layer; }
  .task-list-item input { min-inline-size: 0; min-block-size: 0; }
}`;

/** The theme-color meta tags for a pinned or dual-mode theme. */
export const themeColorMetas = (target: Target): string => {
  if (Predicate.isNotUndefined(target.pinned)) {
    const color =
      Predicate.isNotUndefined(target.v1) && target.pinned === target.v1.mode
        ? need(target.v1.tokens, "background")
        : need(Tokens.neutralTokens("theme", presetOf(target), target.pinned), "background");
    return `<meta name="theme-color" content="${color}">`;
  }
  const colors = Tokens.themeColor("theme", presetOf(target));
  return (
    '<meta name="color-scheme" content="light dark">' +
    `<meta name="theme-color" media="(prefers-color-scheme: light)" content="${colors.light}">` +
    `<meta name="theme-color" media="(prefers-color-scheme: dark)" content="${colors.dark}">`
  );
};

/** The Pigment CSS token declarations for the resolved theme. */
export const tokenDecls = (target: Target, withViz: boolean): ReadonlyArray<string> => {
  if (target.kind === "v1" && Predicate.isNotUndefined(target.v1)) {
    const tokens = v1PigmentTokens(target.v1, withViz);
    return [
      `color-scheme:${target.pinned}`,
      ...Object.entries(tokens).map(([key, value]) => `--${key}:${value}`),
    ];
  }
  const decls = [
    ...Tokens.contextDecls("theme", presetOf(target), { pinned: target.pinned, withViz }),
  ];
  if (Predicate.isUndefined(target.pinned)) decls.unshift("color-scheme:light dark");
  return decls;
};

/** The color scheme and CSS declarations for `TAILPLAN_RENDER_ENGINE=legacy`. */
export const legacyVariables = (
  target: Target,
  fonts: Typography,
  withViz: boolean,
): readonly [scheme: string, variables: string] => {
  const palette = target.v1;
  if (Predicate.isNotUndefined(palette) && target.pinned === palette.mode) {
    const adapted = v1PigmentTokens(palette, withViz);
    const merged: Record<string, string> = { ...adapted, ...palette.tokens, ...fonts.tokens };
    merged["foreground"] = need(palette.tokens, "text");
    merged["card"] = need(palette.tokens, "surface");
    merged["muted-foreground"] = need(adapted, "muted-foreground");
    merged["muted"] = need(palette.tokens, "surface");
    merged["code-foreground"] = need(palette.tokens, "code-text");
    merged["primary-ink"] = need(palette.tokens, "accent");
    merged["primary-edge"] = need(palette.tokens, "accent");
    merged["ring"] = need(palette.tokens, "accent");
    return [
      palette.mode,
      Object.entries(merged)
        .map(([key, value]) => `--${key}: ${value}`)
        .join("; "),
    ];
  }
  const decls = [
    ...tokenDecls(target, withViz),
    ...Object.entries(fonts.tokens).map(([key, value]) => `--${key}:${value}`),
  ];
  return [
    target.pinned ?? "light dark",
    decls.filter((decl) => !decl.startsWith("color-scheme:")).join("; "),
  ];
};

const canonical = (value: unknown): string => dumps(value, { sortKeys: true, compact: true });

/** The metadata that a document stores so a later render can be checked against it. */
export const frozenMetadata = (
  target: Target,
  fonts: Typography,
  layout: LayoutId,
  css: string,
  documentType: string,
  selection: string,
  engine: RenderEngine,
): Record<string, unknown> => {
  const fontsSha = sha256(canonical(fonts));
  const typography = { ...fonts, sha256: fontsSha };
  const rendererVersion = engine === "ui" ? 5 : 4;
  const renderedMode = target.pinned ?? "auto";
  const layoutVersion = need(LAYOUTS, layout).version;
  const layoutSha = sha256(css);
  const palette = target.v1;
  const useV1 =
    target.kind === "v1" ||
    (engine === "legacy" && Predicate.isNotUndefined(palette) && target.pinned === palette.mode);
  if (useV1 && Predicate.isNotUndefined(palette)) {
    return {
      id: palette.id,
      version: palette.version,
      schemaVersion: 1,
      sha256: sha256(canonical(palette)),
      mode: palette.mode,
      engine,
      tokens: { ...palette.tokens },
      source: { ...palette.source },
      typography,
      layout,
      layoutVersion,
      layoutSha256: layoutSha,
      rendererVersion,
      documentType,
      selection,
    };
  }
  const presetId = presetOf(target);
  const raw = need(Object.fromEntries(rawPresets()), presetId);
  const solvedTokens = solvedSummary(presetId, target.pinned ?? Solve.LIGHT);
  const darkTokens = Predicate.isUndefined(target.pinned)
    ? solvedSummary(presetId, Solve.DARK)
    : undefined;
  const digestInput = {
    id: target.id,
    preset: raw,
    mode: renderedMode,
    tokens: solvedTokens,
    ...(Predicate.isNotUndefined(darkTokens) ? { darkTokens } : {}),
  };
  const rawSource = raw["source"];
  const rawVersion = raw["version"];
  const presetSource: Record<string, unknown> = Predicate.isObject(rawSource) ? rawSource : {};
  const source = Predicate.isNotUndefined(palette) ? { ...palette.source } : { ...presetSource };
  const version = Predicate.isNotUndefined(palette) ? palette.version : rawVersion;
  const schemaVersion = Predicate.isNotUndefined(palette) && target.pinned === palette.mode ? 1 : 2;
  return {
    id: target.id,
    version,
    schemaVersion,
    sha256: sha256(canonical(digestInput)),
    mode: renderedMode,
    engine,
    tokens: solvedTokens,
    source,
    typography,
    layout,
    layoutVersion,
    layoutSha256: layoutSha,
    rendererVersion,
    documentType,
    selection,
    ...(Predicate.isNotUndefined(darkTokens) ? { darkTokens } : {}),
  };
};

export interface RenderOptions {
  readonly format?: string | undefined;
  readonly filename?: string | undefined;
  readonly theme?: string | undefined;
  readonly documentType?: string | undefined;
  readonly layout?: string | undefined;
  readonly typography?: string | undefined;
  readonly mode?: string | undefined;
  readonly pack?: string | undefined;
  readonly archetype?: string | undefined;
  readonly savedDesign?:
    | {
        readonly pack: Contract.PackId;
        readonly archetype?: Contract.ArchetypeId | undefined;
        readonly hasPackField?: boolean | undefined;
      }
    | undefined;
}

export interface Rendered {
  readonly doc: string;
  readonly frozen: Record<string, unknown>;
}

/** Render content to a themed HTML document and the metadata that it carries. */
export const render = (
  content: string,
  options: RenderOptions = {},
): Effect.Effect<Rendered, ThemeError> =>
  Effect.gen(function* () {
    const format = options.format ?? "markdown";
    const filename = options.filename ?? "document.md";
    const theme = options.theme ?? "auto";
    const documentType = options.documentType ?? "document";
    const layout = options.layout ?? "reading";
    if (pyStrip(content) === "") return yield* fail("Content must be a nonempty string");
    if (format !== "markdown" && format !== "text")
      return yield* fail("Format must be markdown or text");
    if (!isLayout(layout)) return yield* fail("Unknown layout. Supported layouts: reading, brief");
    if (layout === "brief" && format !== "markdown")
      return yield* fail("The brief layout requires Markdown content");
    const engine = yield* renderEngine;
    const layoutParts = yield* Effect.forEach(need(LAYOUTS, layout).css, (name) =>
      readAsset(join(THEMES_DIR, name)),
    );
    const layoutCss = layoutParts.join("\n");
    const fonts = yield* resolveTypography(options.typography);
    const withViz = layout === "brief";

    let rawBody: string;
    let bodyClass = "";
    let fileLabel = "";
    let frontMatterFields: ReadonlyMap<string, string> = new Map();
    let titleSource = content;
    let briefTitle: string | undefined;
    if (layout === "brief") {
      const brief = yield* briefToBody(content).pipe(
        Effect.mapError((fault: BriefError) => fail(fault.message)),
      );
      briefTitle = brief.title;
      rawBody = brief.body;
      frontMatterFields = brief.fields;
    } else if (format === "markdown") {
      const extracted = extractDesignFrontMatter(content);
      frontMatterFields = extracted.fields;
      titleSource = extracted.body;
      rawBody = markdownToBody(extracted.body);
      fileLabel = `<div class="meta">${htmlEscape(filename)}</div>`;
    } else {
      rawBody = `<div class="plain-text">${htmlEscape(content)}</div>`;
      fileLabel = `<div class="meta">${htmlEscape(filename)}</div>`;
    }

    const declaredPack = options.pack ?? frontMatterFields.get("pack");
    const declaredArchetype = options.archetype ?? frontMatterFields.get("archetype");
    const effectiveMode = options.mode ?? frontMatterFields.get("mode");
    const implicitDocument = options.documentType === undefined;
    if (Predicate.isNotUndefined(declaredPack) && !Contract.isPackId(declaredPack)) {
      return yield* fail(
        `Unknown pack: ${declaredPack}. Supported packs: ${Contract.PACK_IDS.join(", ")}`,
      );
    }
    if (Predicate.isNotUndefined(declaredArchetype) && !Contract.isArchetypeId(declaredArchetype)) {
      return yield* fail(
        `Unknown archetype: ${declaredArchetype}. Supported archetypes: ${Contract.ARCHETYPE_IDS.join(", ")}`,
      );
    }

    let resolvedPack: Contract.PackId | undefined =
      Predicate.isNotUndefined(declaredPack) && Contract.isPackId(declaredPack)
        ? declaredPack
        : undefined;
    let resolvedArchetype: Contract.ArchetypeId | undefined =
      Predicate.isNotUndefined(declaredArchetype) && Contract.isArchetypeId(declaredArchetype)
        ? declaredArchetype
        : undefined;

    let inheritedSavedTheme: string | undefined;
    if (resolvedPack === "warm-editorial") {
      // Preserve explicit legacy warm-editorial pack without coercing it to a launch pack.
    } else if (
      theme === "auto" ||
      Predicate.isNotUndefined(resolvedPack) ||
      Predicate.isNotUndefined(resolvedArchetype)
    ) {
      if (
        options.savedDesign !== undefined &&
        (options.savedDesign.pack === "warm-editorial" ||
          options.savedDesign.archetype === undefined) &&
        Predicate.isUndefined(resolvedPack) &&
        Predicate.isUndefined(resolvedArchetype) &&
        theme === "auto" &&
        implicitDocument
      ) {
        inheritedSavedTheme = options.savedDesign.pack;
        if (options.savedDesign.hasPackField === true) {
          resolvedPack = options.savedDesign.pack;
        }
      } else {
        const savedDesign =
          options.savedDesign !== undefined &&
          options.savedDesign.pack !== "warm-editorial" &&
          options.savedDesign.archetype !== undefined
            ? { pack: options.savedDesign.pack, archetype: options.savedDesign.archetype }
            : undefined;
        const resolved = Contract.resolveDesignSelection({
          explicitPack: resolvedPack,
          explicitArchetype: resolvedArchetype,
          savedDesign,
          intent: Contract.isSelectionIntent(documentType) ? documentType : undefined,
          implicitDocument,
        });
        resolvedPack = resolved.pack;
        resolvedArchetype = resolved.archetype;
      }
    }

    const effectiveTheme =
      theme !== "auto"
        ? theme
        : inheritedSavedTheme !== undefined
          ? inheritedSavedTheme
          : Predicate.isNotUndefined(resolvedPack)
            ? resolvedPack
            : theme;
    const target = yield* resolveTarget(effectiveTheme, documentType, effectiveMode);
    if (Predicate.isUndefined(resolvedPack) && Contract.isLaunchPackId(target.id)) {
      resolvedPack = target.id;
    }
    const baseFrozen = frozenMetadata(
      target,
      fonts,
      layout,
      layoutCss,
      documentType,
      effectiveTheme,
      engine,
    );
    const frozen: Record<string, unknown> = {
      ...baseFrozen,
      ...(Predicate.isNotUndefined(resolvedPack) ? { pack: resolvedPack } : {}),
      ...(Predicate.isNotUndefined(resolvedArchetype) ? { archetype: resolvedArchetype } : {}),
    };

    let title = titleFromContent(filename, titleSource);
    const bodyMode = target.pinned ?? "auto";
    if (layout === "brief") {
      title = codePointSlice(
        Predicate.isNotUndefined(briefTitle) && briefTitle !== ""
          ? unescape(plain(briefTitle))
          : title,
        100,
      );
      bodyClass = ` class="brief" data-mode="${bodyMode}"`;
    }
    const body = rawBody
      .replaceAll(
        '<div class="table-wrap">',
        '<div class="table-wrap" tabindex="0" role="region" aria-label="Table">',
      )
      .replaceAll("<pre>", '<pre tabindex="0" role="region" aria-label="Code block">');

    let styleCss: string;
    if (engine === "ui") {
      const tokenRule = `@layer tp.tokens{${Tokens.rule(":root", tokenDecls(target, withViz))}}`;
      const packChunk =
        Predicate.isNotUndefined(resolvedPack) && Contract.isLaunchPackId(resolvedPack)
          ? uiMetaChunkCss("pack", resolvedPack)
          : "";
      const archetypeChunk =
        layout === "reading" && packChunk !== "" && Predicate.isNotUndefined(resolvedArchetype)
          ? uiMetaChunkCss("archetype", resolvedArchetype)
          : "";
      const fontDecls = Object.entries(fonts.tokens)
        .map(([key, value]) => `--${key}: ${value}`)
        .join("; ");
      const blocksLayer =
        packChunk !== "" && Predicate.isUndefined(options.typography)
          ? `@layer tp.blocks { body { padding-bottom: 0; }\n${layoutCss}\n}`
          : `@layer tp.blocks { :root { ${fontDecls}; } body { padding-bottom: 0; }\n${layoutCss}\n}`;
      styleCss =
        uiBaseCss() +
        tokenRule +
        packChunk +
        "\n" +
        blocksLayer +
        (archetypeChunk !== "" ? `\n${archetypeChunk}\n${READING_LAYOUT}` : "");
    } else {
      const [scheme, variables] = legacyVariables(target, fonts, withViz);
      styleCss = `:root { color-scheme: ${scheme}; ${variables}; }\n${layoutCss}`;
    }

    const metadata = htmlEscape(canonical(frozen));
    const doc =
      '<!doctype html>\n<html lang="en"><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">' +
      themeColorMetas(target) +
      `<meta name="tailplan-theme" content="${metadata}">` +
      `<title>${htmlEscape(title)}</title><style>${styleCss}</style></head>` +
      `<body${bodyClass}><main>${fileLabel}${body}</main></body></html>\n`;
    return { doc, frozen };
  });
