/**
 * Scan an HTML page and stamp a tree-shaken Pigment style block into it.
 *
 * The scanner reads the page with the CPython-faithful tokenizer in `html-parser.ts`.
 * The block goes before the first author style, so unlayered author CSS wins.
 * A page opts in with `<meta name="pressbed-ui">` or the legacy `<meta name="tailplan-ui">`.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Effect, Option, Predicate, Schema } from "effect";
import { flattenSingleHtml } from "./postplan-flatten.ts";
import { listDir, readText, UI_DIR } from "./assets.ts";
import * as S from "./color/solve.ts";
import * as T from "./color/tokens.ts";
import * as C from "./contract.ts";
import { HtmlParser, RCDATA_CONTENT_ELEMENTS, VOID_ELEMENTS, type Attrs } from "./html-parser.ts";
import { PY_SPACE, htmlEscape, pyRound, pyStrip } from "./py.ts";
import {
  PB_INTERACTIVE_RUNTIME_JS,
  PB_INTERACTIVE_RUNTIME_SHA256,
} from "./interactive-runtime-bundle.ts";
import { PB_CHART_RUNTIME_JS, PB_CHART_RUNTIME_SHA256 } from "./viz/chart-runtime-bundle.ts";
import { decodePlotJsonEffect, renderPlotFigurePartsEffect } from "./viz/plot-adapter.ts";

export const UI_VERSION = "1.1.0";
export const MAX_HTML_BYTES = 512 * 1024;
/**
 * `postplan` is `standalone` flattened to one self-contained file: external links go, and the
 * page carries a meta CSP that lets nothing load from outside.
 */
export const TARGETS = ["standalone", "t3-embed", "postplan"] as const;
export type Target = (typeof TARGETS)[number];

/** The meta names that opt a page in: the Pressbed name and the legacy Tailplan name. */
export const UI_META_NAMES: ReadonlyArray<string> = ["pressbed-ui", "tailplan-ui"];

export const CSS_FILES = ["layers.css", "reset.css", "density.css", "base.css", "print.css"];
const TOKENS_AFTER = "reset.css";

const WS = `[${PY_SPACE}]`;
const CHUNK_RE = new RegExp(`/\\*${WS}*@chunk${WS}+(\\S+)${WS}+when=(\\S+)${WS}*\\*/`, "g");
// Strings and comments in one pass, so "/*" in a string and a quote in a comment stay safe.
export const CSS_TOKEN_RE = /("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\/\*.*?\*\//gs;
const HUE_RE = /^[0-9]{1,3}(?:\.[0-9]+)?$/;
const VIZ_VAR_RE =
  /--(?:(?:chart|viz|seq|div)-\p{Nd}|viz-(?:axis|label|grid|track|up|down|flat|up-soft|down-soft|crosshair|annotation|up-cb|down-cb|up-cb-soft|down-cb-soft)\b)/u;
const TP_HUE_SET_RE = new RegExp(`--tp-hue${WS}*:`);
// Slots whose CSS reads --chart-N / --viz-N. They need the viz tokens even without data-ui-viz.
const VIZ_SLOTS: ReadonlyArray<string> = [
  C.VIZ_SLOT,
  "progress",
  "chart",
  "chart-legend",
  "legend-item",
  "chart-meter",
  "chart-scale",
  "timeline-axis",
  "timeline-track",
  "timeline-legend",
  "timeline-bar",
  "timeline-seg",
  "timeline-item",
];
// Style tags in these elements do not style the page, or do not parse as HTML.
const INERT_TAGS: ReadonlyArray<string> = ["svg", "math", "template", "noscript"];
const HEAD_TAGS: ReadonlyArray<string> = [
  "title",
  "meta",
  "link",
  "style",
  "script",
  "base",
  "noscript",
  "template",
];
export const MODES = ["auto", "light", "dark"] as const;
type RootMode = (typeof MODES)[number];

const SEMVER_RE = /^([0-9]+)\.([0-9]+)\.([0-9]+)$/u;

/** Return true when `candidate` is a strictly newer 3-part semver than `current`. */
export const isNewerUiVersion = (candidate: string, current: string = UI_VERSION): boolean => {
  const next = SEMVER_RE.exec(candidate);
  const base = SEMVER_RE.exec(current);
  if (next === null || base === null) return false;
  for (let i = 1; i <= 3; i++) {
    const delta = Number(next[i]) - Number(base[i]);
    if (delta !== 0) return delta > 0;
  }
  return false;
};
/** The keys that a `pressbed-ui` meta tag may set. */
export const META_KEYS: ReadonlyArray<string> = [
  "theme",
  "surface",
  "accent",
  "seed",
  "hue",
  "viz",
  "mode",
  "contrast",
  "pack",
  "archetype",
  "interactive",
];
const HUE_VAR_SEL = '[data-ui-hue-var],[style*="--tp-hue"]';
const ISLAND_LIMIT = "([data-ui-theme],[data-ui-surface])";
const ROOT = "root";
const SCHEME: Readonly<Record<RootMode, string>> = {
  auto: "light dark",
  light: "light",
  dark: "dark",
};

const isRootMode = (value: string): value is RootMode => MODES.some((m) => m === value);
const isContrast = (value: string): value is S.Contrast => S.CONTRASTS.some((c) => c === value);

/** Return true for an ASCII hue from 0 to 360. */
export const isHue = (value: string): boolean => HUE_RE.test(value) && Number(value) <= 360;

/** Remove CSS comments and keep string literals. */
export const stripComments = (css: string): string =>
  css.replace(CSS_TOKEN_RE, (_all, str: string | undefined) => str ?? "");

const WS_RUN = new RegExp(`${WS}+`, "g");
const PUNCT_SPACE = new RegExp(`${WS}*([{};,>])${WS}*`, "g");
const COLON_SPACE = new RegExp(`:${WS}+`, "g");
// A private-use code point marks each masked string.
const MASK_RE = /\uE000(\d+)\uE000/g;

/** Remove comments and extra white space from CSS. String literals stay as they are. */
export const minify = (css: string): string => {
  const strings: Array<string> = [];
  const masked = css.replace(CSS_TOKEN_RE, (_all, str: string | undefined) => {
    if (Predicate.isUndefined(str)) return " ";
    strings.push(str);
    return `\uE000${strings.length - 1}\uE000`;
  });
  const squeezed = masked
    .replace(WS_RUN, " ")
    .replace(PUNCT_SPACE, "$1")
    .replace(COLON_SPACE, ":")
    .replaceAll(";}", "}");
  return pyStrip(squeezed).replace(MASK_RE, (_all, index: string) => strings[Number(index)] ?? "");
};

// Chunks.

export type Condition =
  | { readonly kind: "always" }
  | { readonly kind: "standalone" }
  | { readonly kind: "island" }
  | { readonly kind: "slot" | "attr"; readonly values: ReadonlyArray<string> }
  | { readonly kind: "meta"; readonly key: string; readonly values: ReadonlyArray<string> };

export const parseCondition = (condition: string): Option.Option<Condition> => {
  if (condition === "always" || condition === "standalone" || condition === "island") {
    return Option.some({ kind: condition });
  }
  const at = condition.indexOf(":");
  if (at < 0) return Option.none();
  const kind = condition.slice(0, at);
  const value = condition.slice(at + 1);
  if ((kind === "slot" || kind === "attr") && value.length > 0) {
    return Option.some({ kind, values: value.split("|") });
  }
  if (kind === "meta") {
    const eq = value.indexOf("=");
    if (eq <= 0) return Option.none();
    const key = value.slice(0, eq).toLowerCase();
    const rawValues = value
      .slice(eq + 1)
      .split("|")
      .filter((v) => v.length > 0);
    if (rawValues.length > 0) return Option.some({ kind: "meta", key, values: rawValues });
  }
  return Option.none();
};

export interface Chunk {
  readonly file: string;
  readonly id: string;
  readonly condition: Condition;
  readonly css: string;
}

const cssDirFiles = (dirName: string): ReadonlyArray<string> => {
  const dir = join(UI_DIR, dirName);
  if (!existsSync(dir)) return [];
  return listDir(dir)
    .filter((name) => name.endsWith(".css"))
    .map((name) => join(dir, name));
};

/** CSS asset files in exact 10-layer cascade order. */
const cssFiles = (): ReadonlyArray<string> => [
  join(UI_DIR, "css", "layers.css"),
  join(UI_DIR, "css", "reset.css"),
  ...cssDirFiles("packs"),
  join(UI_DIR, "css", "density.css"),
  join(UI_DIR, "css", "base.css"),
  ...cssDirFiles("primitives"),
  ...cssDirFiles("blocks"),
  ...cssDirFiles("layouts"),
  ...cssDirFiles("wireframes"),
  join(UI_DIR, "css", "print.css"),
];

let chunkCache: ReadonlyArray<Chunk> | undefined;

/**
 * Return each chunk in cascade order. A file with no chunk marker is one chunk
 * that always loads, named for its file stem.
 */
export const chunks = (): ReadonlyArray<Chunk> => {
  if (Predicate.isNotUndefined(chunkCache)) return chunkCache;
  const out: Array<Chunk> = [];
  for (const path of cssFiles()) {
    const file = path.slice(path.lastIndexOf("/") + 1);
    const text = readText(path);
    const marks = Array.from(text.matchAll(CHUNK_RE));
    if (marks.length === 0) {
      out.push({
        file,
        id: file.replace(/\.css$/, ""),
        condition: { kind: "always" },
        css: minify(text),
      });
    }
    marks.forEach((mark, i) => {
      const stop = marks[i + 1]?.index ?? text.length;
      // A condition the scanner cannot read means a broken checkout, so it is a defect.
      const condition = Option.getOrThrow(parseCondition(mark[2] ?? ""));
      out.push({
        file,
        id: mark[1] ?? "",
        condition,
        css: minify(text.slice(mark.index + mark[0].length, stop)),
      });
    });
  }
  chunkCache = out;
  return out;
};

// Features.

type Ctx = readonly [kind: T.Kind, value: string];
type CtxKey = Ctx | typeof ROOT;
type AccentRef = readonly [kind: string, value: string, spec: string | number];
type Modifier = readonly [ctx: CtxKey, kind: string, value: string, spec: string | number];
type ContrastEntry = readonly [ctx: CtxKey, accent: AccentRef | undefined, contrast: S.Contrast];

interface Frame {
  readonly tag: string;
  readonly ctx: CtxKey;
  readonly accent: AccentRef | undefined;
  readonly contrast: S.Contrast | undefined;
}

/** What the scanner found in a page. */
export class Features {
  rootAttrs = new Map<string, string>();
  meta = new Map<string, string>();
  optedIn = false;
  slots = new Map<string, number>();
  slotCount = 0;
  attrs = new Set<string>();
  contexts: Array<Ctx> = [];
  modifiers: Array<Modifier> = [];
  contrasts: Array<ContrastEntry> = [];
  modes = new Set<string>();
  attrKinds = new Set<string>();
  tpHueInline = false;
  tpHueSheet = false;
  hueVar = false;
  tables = false;
  meters = false;
  vizNeeded = false;
  pbChartNeeded = false;
  pbInteractiveNeeded = false;
  hasOtherVizBundle = false;
  hasOtherInteractiveBundle = false;
  customCss: Array<string> = [];
  themeColor = false;
  warnings: Array<string> = [];
  seeds: Array<string> = [];
  firstStyle: number | undefined = undefined;
  headEnd: number | undefined = undefined;
  headOpen: number | undefined = undefined;
  htmlOpen: number | undefined = undefined;
  bodyEnd: number | undefined = undefined;
}

const SPLIT_META = new RegExp(`[${PY_SPACE};,]+`);

const parseMeta = (content: string): ReadonlyArray<readonly [string, string]> =>
  pyStrip(content)
    .split(SPLIT_META)
    .flatMap((part) => {
      const at = part.indexOf("=");
      return at < 0
        ? []
        : [[pyStrip(part.slice(0, at)).toLowerCase(), pyStrip(part.slice(at + 1))] as const];
    });

const sameCtx = (a: CtxKey, b: CtxKey): boolean =>
  a === ROOT || b === ROOT ? a === b : a[0] === b[0] && a[1] === b[1];

const sameAccent = (a: AccentRef | undefined, b: AccentRef | undefined): boolean =>
  Predicate.isUndefined(a) || Predicate.isUndefined(b)
    ? Predicate.isUndefined(a) && Predicate.isUndefined(b)
    : a[0] === b[0] && a[1] === b[1] && a[2] === b[2];

// Parser base.

/** An HTML parser that treats title and textarea as RCDATA on every Python version. */
export class Parser extends HtmlParser {
  private rcdata: string | undefined = undefined;

  protected override setCdataMode(elem: string, escapable: boolean): void {
    // In RCDATA, a <style> or <script> is text. It must not start a CDATA run.
    if (Predicate.isNotUndefined(this.rcdata) && elem !== this.rcdata) return;
    super.setCdataMode(elem, escapable);
  }

  /** Return the offset just after the current start tag. */
  protected afterTag(): number {
    return this.tokenStart + (this.getStartTagText() ?? "").length;
  }

  protected override handleStartTag(tag: string, attrs: Attrs): void {
    if (Predicate.isUndefined(this.rcdata)) {
      this.start(tag, toAttrMap(attrs), false);
      if (RCDATA_CONTENT_ELEMENTS.includes(tag)) this.rcdata = tag;
    }
  }

  protected override handleStartEndTag(tag: string, attrs: Attrs): void {
    if (Predicate.isUndefined(this.rcdata)) this.start(tag, toAttrMap(attrs), true);
  }

  protected override handleEndTag(tag: string): void {
    if (Predicate.isNotUndefined(this.rcdata)) {
      if (tag !== this.rcdata) return;
      this.rcdata = undefined;
    }
    this.end(tag);
  }

  protected override handleData(data: string): void {
    if (Predicate.isUndefined(this.rcdata)) this.data(data);
  }

  protected start(_tag: string, _attrs: ReadonlyMap<string, string>, _closed: boolean): void {}
  protected end(_tag: string): void {}
  protected data(_data: string): void {}
}

const toAttrMap = (attrs: Attrs): ReadonlyMap<string, string> =>
  new Map(attrs.map(([name, value]) => [name.toLowerCase(), value ?? ""] as const));

type Span = { readonly begin: number; readonly end: number; readonly closed: boolean };

/** The stamp attribute of either brand name. */
const hasStampAttr = (a: ReadonlyMap<string, string>): boolean =>
  a.has("data-pressbed-ui") || a.has("data-tailplan-ui");

/** Read the semver stamp from a Pigment style block, when one is present. */
class StampVersionFinder extends Parser {
  version: string | undefined = undefined;

  protected override start(tag: string, a: ReadonlyMap<string, string>, _closed: boolean): void {
    if (this.version !== undefined || tag !== "style" || !hasStampAttr(a)) return;
    if (a.get("id") !== "tp-ui" && a.get("id") !== "pb-ui") return;
    const raw = pyStrip(a.get("data-tailplan-ui") ?? a.get("data-pressbed-ui") ?? "");
    if (SEMVER_RE.test(raw)) this.version = raw;
  }
}

/** Find the spans of a Pigment style block, stamped meta tags, and stamped pb-chart bundles. */
class StampFinder extends Parser {
  readonly spans: Array<Span> = [];
  private openStyle: number | undefined = undefined;
  private openScript: number | undefined = undefined;

  protected override start(tag: string, a: ReadonlyMap<string, string>, closed: boolean): void {
    if (tag === "style") {
      if ((a.get("id") === "tp-ui" || a.get("id") === "pb-ui") && hasStampAttr(a)) {
        if (closed) this.spans.push({ begin: this.tokenStart, end: this.afterTag(), closed: true });
        else this.openStyle = this.tokenStart;
      }
    } else if (tag === "meta" && hasStampAttr(a)) {
      this.spans.push({ begin: this.tokenStart, end: this.afterTag(), closed: true });
    } else if (
      tag === "script" &&
      ((a.has("data-pb-viz-bundle") && a.get("data-pb-viz-sha256") === PB_CHART_RUNTIME_SHA256) ||
        (a.has("data-pb-interactive-bundle") &&
          a.get("data-pb-viz-sha256") === PB_INTERACTIVE_RUNTIME_SHA256))
    ) {
      if (closed) this.spans.push({ begin: this.tokenStart, end: this.afterTag(), closed: true });
      else this.openScript = this.tokenStart;
    }
  }

  protected override end(tag: string): void {
    if (tag === "style" && Predicate.isNotUndefined(this.openStyle)) {
      this.spans.push({ begin: this.openStyle, end: this.tokenStart, closed: false });
      this.openStyle = undefined;
    } else if (tag === "script" && Predicate.isNotUndefined(this.openScript)) {
      this.spans.push({ begin: this.openScript, end: this.tokenStart, closed: false });
      this.openScript = undefined;
    }
  }
}

// Context and modifier validation.

const validContext = (kind: T.Kind, value: string): boolean =>
  kind === "theme" ? Option.isSome(T.resolveTheme(value)) : Object.hasOwn(T.surfaces(), value);

/** Return (selector value, solver spec) for a modifier attribute, or a warning. */
const modifier = (
  kind: string,
  value: string,
  warnings: Array<string>,
): readonly [string, string | number] | undefined => {
  if (kind === "accent") {
    if (Object.hasOwn(T.accents(), value)) return [value, value];
  } else if (kind === "viz") {
    if (Object.hasOwn(T.vizSets(), value)) return [value, value];
  } else if (kind === "seed") {
    if (S.isHex(value)) return [value.toLowerCase(), S.normalizeHex(value)];
  } else if (kind === "hue") {
    if (isHue(value)) return [value, Number(value)];
  }
  warnings.push(`Unknown data-ui-${kind}: ${value}`);
  return undefined;
};

const attrSelector = (kind: string, value: string): string =>
  `[data-ui-${kind}="${value}"${kind === "seed" ? " i" : ""}]`;

/** Return the preset id and pinned mode for a context key. */
const resolve = (ctx: Ctx): readonly [T.Kind, string, S.Mode | undefined] => {
  const [kind, value] = ctx;
  if (kind === "theme") {
    // Contexts are validated when they are collected, so a miss here is a defect.
    const [ident, pinned] = Option.getOrThrow(T.resolveTheme(value));
    return ["theme", ident, pinned];
  }
  return ["surface", value, undefined];
};

/**
 * Return selectors for one contrast value X and an optional accent A.
 *
 * In an island scope, a plain selector matches only descendants of the scope root.
 * The :scope forms reach the island root and its ancestors outside the scope.
 */
const contrastForms = (
  x: string,
  a: string | undefined,
  island: boolean,
): ReadonlyArray<string> => {
  if (Predicate.isUndefined(a)) return island ? [`:scope${x}`, x, `${x} :scope`] : [x];
  const forms = [x + a, `${x} ${a}`, `${a} ${x}`];
  if (island)
    forms.push(
      `:scope${x}${a}`,
      `:scope${x} ${a}`,
      `:scope${a} ${x}`,
      `${x} :scope${a}`,
      `${x} :scope ${a}`,
    );
  return forms;
};

// Scanner.

/** Collect the Pigment features that one page uses. */
export class Scanner extends Parser {
  readonly f = new Features();
  private readonly stack: Array<Frame> = [];
  private inStyle = false;
  private bodyStarted = false;
  private seenHtml = false;

  private top(): Frame {
    return (
      this.stack[this.stack.length - 1] ?? {
        tag: "",
        ctx: ROOT,
        accent: undefined,
        contrast: undefined,
      }
    );
  }

  private inInert(): boolean {
    return this.stack.some((fr) => INERT_TAGS.includes(fr.tag));
  }

  protected override start(tag: string, a: ReadonlyMap<string, string>, closed: boolean): void {
    const f = this.f;
    for (const key of a.keys()) f.attrs.add(key);
    const isRoot = tag === "html" && !this.seenHtml;
    if (isRoot) {
      this.seenHtml = true;
      f.htmlOpen = this.afterTag();
      f.rootAttrs = new Map(Array.from(a).filter(([k]) => k.startsWith("data-ui-")));
    } else if (tag === "head" && Predicate.isUndefined(f.headOpen)) {
      f.headOpen = this.afterTag();
    } else if (
      tag === "body" ||
      (!HEAD_TAGS.includes(tag) && tag !== "html" && tag !== "head" && !this.inInert())
    ) {
      this.bodyStarted = true;
    }
    if (tag === "meta") {
      const name = (a.get("name") ?? "").toLowerCase();
      if (UI_META_NAMES.includes(name)) {
        const content = a.get("content") ?? "";
        const lowered = pyStrip(content).toLowerCase();
        f.optedIn = lowered !== "0" && lowered !== "false";
        for (const [key, value] of parseMeta(content)) f.meta.set(key, value);
      } else if (name === "theme-color") {
        f.themeColor = true;
      }
    }
    const isSheet =
      tag === "style" ||
      (tag === "link" && (a.get("rel") ?? "").toLowerCase().includes("stylesheet"));
    if (Predicate.isUndefined(f.firstStyle) && isSheet && !this.bodyStarted && !this.inInert()) {
      f.firstStyle = this.tokenStart;
    }
    const style = a.get("style");
    if (Predicate.isNotUndefined(style) && style.length > 0) {
      f.customCss.push(style);
      const plain = stripComments(style);
      if (plain.includes("--tp-hue")) f.tpHueInline = true;
      if (VIZ_VAR_RE.test(plain)) f.vizNeeded = true;
    }
    if (a.has("data-ui-hue-var")) f.hueVar = true;
    if (
      a.get("class")?.split(/\s+/u).includes("dot-plot") ||
      ["dot-stem", "dot-plot"].includes(a.get("data-part") ?? "") ||
      a.has("data-viz-meter") ||
      a.has("data-viz-scale") ||
      a.has("data-viz-bar-track")
    ) {
      f.vizNeeded = true;
      f.meters = true;
    }
    if (tag === "table") f.tables = true;
    if (a.has("data-pb-chart") || a.has("data-pb-deck") || a.get("data-slot") === C.DECK_SLOT) {
      f.pbChartNeeded = true;
    }
    if (
      a.has("data-pb-tabs") ||
      a.has("data-pb-filter") ||
      a.has("data-pb-bind") ||
      a.has("data-pb-sort")
    ) {
      f.pbInteractiveNeeded = true;
    }
    if (
      tag === "script" &&
      a.has("data-pb-viz-bundle") &&
      a.get("data-pb-viz-sha256") !== PB_CHART_RUNTIME_SHA256
    ) {
      f.hasOtherVizBundle = true;
    }
    if (
      tag === "script" &&
      a.has("data-pb-interactive-bundle") &&
      a.get("data-pb-viz-sha256") !== PB_INTERACTIVE_RUNTIME_SHA256
    ) {
      f.hasOtherInteractiveBundle = true;
    }
    const slot = a.get("data-slot");
    if (Predicate.isNotUndefined(slot)) {
      f.slotCount += 1;
      f.slots.set(slot, (f.slots.get(slot) ?? 0) + 1);
      if (VIZ_SLOTS.includes(slot)) f.vizNeeded = true;
    }
    const parent = this.top();
    // The Composer checks the root attributes once, with the meta tag.
    const frame = isRoot ? parent : this.frame(tag, a, parent);
    if (tag === "style" && !closed) this.inStyle = true;
    if (!closed && !VOID_ELEMENTS.has(tag)) {
      this.stack.push({ tag, ctx: frame.ctx, accent: frame.accent, contrast: frame.contrast });
    }
  }

  private frame(tag: string, a: ReadonlyMap<string, string>, parent: Frame): Frame {
    const f = this.f;
    let ctx: CtxKey = parent.ctx;
    let accent = parent.accent;
    let contrast = parent.contrast;
    for (const kind of ["theme", "surface"] as const) {
      const value = a.get(`data-ui-${kind}`);
      if (Predicate.isUndefined(value)) continue;
      f.attrKinds.add(kind);
      if (!validContext(kind, value)) {
        f.warnings.push(`Unknown data-ui-${kind}: ${value}`);
        continue;
      }
      const next: Ctx = [kind, value];
      ctx = next;
      accent = undefined;
      if (!f.contexts.some((c) => sameCtx(c, next))) f.contexts.push(next);
    }
    let spec: AccentRef | undefined = undefined;
    for (const kind of ["accent", "seed", "hue", "viz"]) {
      const value = a.get(`data-ui-${kind}`);
      if (Predicate.isUndefined(value)) continue;
      const parsed = modifier(kind, value, f.warnings);
      if (Predicate.isUndefined(parsed)) continue;
      f.attrKinds.add(kind);
      if (kind === "viz") f.vizNeeded = true;
      if (kind === "seed") f.seeds.push(S.normalizeHex(value));
      const entry: Modifier = [ctx, kind, parsed[0], parsed[1]];
      if (
        !f.modifiers.some(
          (m) =>
            sameCtx(m[0], entry[0]) && m[1] === entry[1] && m[2] === entry[2] && m[3] === entry[3],
        )
      ) {
        f.modifiers.push(entry);
      }
      if (kind !== "viz") spec = [kind, parsed[0], parsed[1]];
    }
    if (Predicate.isNotUndefined(spec)) accent = spec;
    const contrastValue = a.get("data-ui-contrast");
    let explicit = false;
    if (Predicate.isNotUndefined(contrastValue)) {
      if (isContrast(contrastValue)) {
        f.attrKinds.add("contrast");
        contrast = contrastValue;
        explicit = true;
      } else {
        f.warnings.push(`Unknown data-ui-contrast: ${contrastValue}`);
      }
    }
    const mode = a.get("data-ui-mode");
    if (Predicate.isNotUndefined(mode)) {
      if (isRootMode(mode)) f.modes.add(mode);
      else f.warnings.push(`Unknown data-ui-mode: ${mode}`);
    }
    const changed = Predicate.isNotUndefined(spec) || explicit || !sameCtx(ctx, parent.ctx);
    if (Predicate.isNotUndefined(contrast) && changed) {
      const entry: ContrastEntry = [ctx, accent, contrast];
      const seen = f.contrasts.some(
        (c) => sameCtx(c[0], entry[0]) && sameAccent(c[1], entry[1]) && c[2] === entry[2],
      );
      if (!seen) f.contrasts.push(entry);
    }
    return { tag, ctx, accent, contrast };
  }

  protected override end(tag: string): void {
    if (tag === "head") {
      if (Predicate.isUndefined(this.f.headEnd)) this.f.headEnd = this.tokenStart;
      this.bodyStarted = true;
    }
    if (tag === "body" && Predicate.isUndefined(this.f.bodyEnd)) {
      this.f.bodyEnd = this.tokenStart;
    }
    if (tag === "style") this.inStyle = false;
    for (let i = this.stack.length - 1; i >= 0; i--) {
      if (this.stack[i]?.tag === tag) {
        this.stack.length = i;
        break;
      }
    }
  }

  protected override data(data: string): void {
    if (this.inStyle) {
      this.f.customCss.push(data);
      if (TP_HUE_SET_RE.test(data.replace(CSS_TOKEN_RE, " "))) this.f.tpHueSheet = true;
      if (VIZ_VAR_RE.test(stripComments(data))) this.f.vizNeeded = true;
    }
  }
}

// Composer.

/** Turn scanned features into the tp.tokens rules. */
export class Composer {
  readonly f: Features;
  readonly target: Target;
  readonly warnings: Array<string>;
  readonly rootAttrs: ReadonlyMap<string, string>;
  readonly rootCtx: Ctx;
  readonly explicitRootCtx: boolean;
  readonly rootPack: C.PackId | undefined;
  readonly rootArchetype: C.ArchetypeId | undefined;
  readonly resolvedPack: C.PackId | undefined;
  readonly resolvedArchetype: C.ArchetypeId | undefined;
  readonly rootInteractive: C.InteractionProfile;
  readonly rootAccent: AccentRef | undefined;
  readonly rootViz: string | undefined;
  readonly vizNeeded: boolean;
  readonly rootContrast: S.Contrast;
  readonly rootMode: RootMode;

  constructor(f: Features, target: Target) {
    this.f = f;
    this.target = target;
    this.warnings = [...f.warnings];
    for (const key of f.meta.keys()) {
      if (!META_KEYS.includes(key)) this.warnings.push(`Unknown pressbed-ui meta key: ${key}`);
    }
    const metaAttrs = new Map(
      Array.from(f.meta)
        .filter(([k]) => META_KEYS.includes(k))
        .map(([k, v]) => [`data-ui-${k}`, v] as const),
    );
    const root = new Map([...metaAttrs, ...f.rootAttrs]);
    this.rootAttrs = root;
    const rawPack = root.get("data-ui-pack");
    if (Predicate.isNotUndefined(rawPack)) {
      if (C.isPackId(rawPack)) this.rootPack = rawPack;
      else this.warnings.push(`Unknown root data-ui-pack: ${rawPack}`);
    }
    const rawArchetype = root.get("data-ui-archetype");
    if (Predicate.isNotUndefined(rawArchetype)) {
      if (C.isArchetypeId(rawArchetype)) this.rootArchetype = rawArchetype;
      else this.warnings.push(`Unknown root data-ui-archetype: ${rawArchetype}`);
    }
    if (Predicate.isNotUndefined(this.rootPack) && Predicate.isUndefined(this.rootArchetype)) {
      if (this.rootPack === "warm-editorial") {
        this.resolvedPack = "warm-editorial";
        this.resolvedArchetype = undefined;
      } else {
        const resolved = C.resolveDesignSelection({ explicitPack: this.rootPack });
        this.resolvedPack = resolved.pack;
        this.resolvedArchetype = resolved.archetype;
        this.warnings.push(...resolved.warnings);
      }
    } else if (
      Predicate.isNotUndefined(this.rootPack) ||
      Predicate.isNotUndefined(this.rootArchetype)
    ) {
      const resolved = C.resolveDesignSelection({
        explicitPack: this.rootPack,
        explicitArchetype: this.rootArchetype,
      });
      this.resolvedPack = resolved.pack;
      this.resolvedArchetype = resolved.archetype;
      this.warnings.push(...resolved.warnings);
    }
    const rawInteractive = root.get("data-ui-interactive");
    if (Predicate.isUndefined(rawInteractive)) {
      this.rootInteractive =
        f.optedIn && (f.pbChartNeeded || f.pbInteractiveNeeded) ? "viz" : "static";
    } else if (C.isInteractionProfile(rawInteractive)) {
      this.rootInteractive = rawInteractive;
    } else {
      this.warnings.push(`Unknown root data-ui-interactive: ${rawInteractive}`);
      this.rootInteractive = "static";
    }
    if (root.has("data-ui-theme") && root.has("data-ui-surface")) {
      this.warnings.push("Set theme or surface, not both.");
    }
    const sources = [
      { map: f.rootAttrs, isMeta: false },
      { map: metaAttrs, isMeta: true },
    ];
    let rootCtx: Ctx | undefined = undefined;
    for (const { map, isMeta } of sources) {
      for (const kind of ["theme", "surface"] as const) {
        const key = `data-ui-${kind}`;
        const value = map.get(key);
        if (Predicate.isUndefined(value) || (isMeta && f.rootAttrs.has(key))) continue;
        if (!validContext(kind, value))
          this.warnings.push(`Unknown root data-ui-${kind}: ${value}`);
        else if (Predicate.isUndefined(rootCtx)) rootCtx = [kind, value];
      }
    }
    this.explicitRootCtx = Predicate.isNotUndefined(rootCtx);
    if (Predicate.isUndefined(rootCtx) && Predicate.isNotUndefined(this.resolvedPack)) {
      const packTheme = C.PACKS[this.resolvedPack].defaultTheme;
      if (Option.isSome(T.resolveTheme(packTheme))) rootCtx = ["theme", packTheme];
    }
    this.rootCtx = rootCtx ?? ["theme", T.DEFAULT_THEME];
    let rootAccent: AccentRef | undefined = undefined;
    for (const { map, isMeta } of sources) {
      for (const kind of ["accent", "seed", "hue"]) {
        const key = `data-ui-${kind}`;
        const value = map.get(key);
        if (Predicate.isUndefined(value) || (isMeta && f.rootAttrs.has(key))) continue;
        const parsed = modifier(kind, value, this.warnings);
        if (Predicate.isNotUndefined(parsed) && Predicate.isUndefined(rootAccent)) {
          rootAccent = [kind, parsed[0], parsed[1]];
          const spec = parsed[1];
          if (kind === "seed" && Predicate.isString(spec) && !f.seeds.includes(spec))
            f.seeds.push(spec);
        }
      }
    }
    this.rootAccent = rootAccent;
    const viz = root.get("data-ui-viz");
    this.rootViz =
      Predicate.isNotUndefined(viz) && Object.hasOwn(T.vizSets(), viz) ? viz : undefined;
    if (Predicate.isNotUndefined(viz) && Predicate.isUndefined(this.rootViz)) {
      this.warnings.push(`Unknown root data-ui-viz: ${viz}`);
    }
    this.vizNeeded =
      f.vizNeeded || Predicate.isNotUndefined(this.rootViz) || this.rootInteractive === "viz";
    const contrast = root.get("data-ui-contrast") ?? "normal";
    if (isContrast(contrast)) {
      this.rootContrast = contrast;
    } else {
      this.warnings.push(`Unknown root data-ui-contrast: ${contrast}`);
      this.rootContrast = "normal";
    }
    const mode = root.get("data-ui-mode") ?? "auto";
    if (isRootMode(mode)) {
      this.rootMode = mode;
    } else {
      this.warnings.push(`Unknown root data-ui-mode: ${mode}`);
      this.rootMode = "auto";
    }
    if (f.tpHueSheet && !f.hueVar) {
      this.warnings.push("A style sheet sets --tp-hue. Add data-ui-hue-var to those elements.");
    }
  }

  /** Return the default viz palette id for the resolved root design. */
  defaultViz(kind: T.Kind, ident: string): string {
    if (!this.explicitRootCtx && Predicate.isNotUndefined(this.resolvedPack)) {
      return C.PACKS[this.resolvedPack].viz;
    }
    return T.contextViz(kind, ident);
  }

  /** Return the resolved design value for a `when=meta:<key>=<val>` predicate. */
  resolvedMeta(key: string): string | undefined {
    if (key === "pack") return this.resolvedPack;
    if (key === "archetype") return this.resolvedArchetype;
    if (key === "interactive") return this.rootInteractive;
    if (key === "mode") return this.rootMode;
    if (key === "contrast") return this.rootContrast;
    if (key === "theme") return this.rootCtx[0] === "theme" ? this.rootCtx[1] : undefined;
    if (key === "surface") return this.rootCtx[0] === "surface" ? this.rootCtx[1] : undefined;
    if (key === "accent" || key === "seed" || key === "hue") {
      return Predicate.isNotUndefined(this.rootAccent) && this.rootAccent[0] === key
        ? this.rootAccent[1]
        : undefined;
    }
    if (key === "viz") {
      if (!this.vizNeeded) return undefined;
      const [kind, ident] = this.ctx(ROOT);
      return this.rootViz ?? this.defaultViz(kind, ident);
    }
    return undefined;
  }

  /** Return (kind, ident, pinned, scope prelude) for a context key. */
  ctx(ctx: CtxKey): readonly [T.Kind, string, S.Mode | undefined, string | undefined] {
    const key = ctx === ROOT ? this.rootCtx : ctx;
    const [kind, ident, pinned] = resolve(key);
    const sel = ctx === ROOT ? undefined : `${attrSelector(ctx[0], ctx[1])}:not(:root)`;
    return [kind, ident, pinned, sel];
  }

  private hostAliasRule(): string {
    const [kind, ident] = this.ctx(ROOT);
    const style = T.contextStyle(kind, ident);
    const decls = [
      "--heading:var(--foreground)",
      "--text:var(--foreground)",
      "--surface:var(--muted)",
      "--code-background:var(--muted)",
      "--code-foreground:var(--foreground)",
      "--border-subtle:color-mix(in oklab,var(--border) 50%,var(--background))",
      "--border-strong:var(--border)",
      "--primary-ink:var(--primary)",
      "--primary-edge:var(--primary)",
      "--accent-surface:color-mix(in oklab,var(--background) 88%,var(--accent))",
      "--accent-border:color-mix(in oklab,var(--border) 60%,var(--accent))",
      "--destructive-surface:color-mix(in oklab,var(--background) 88%,var(--destructive))",
      "--warning:var(--chart-4,var(--primary))",
      "--warning-surface:color-mix(in oklab,var(--background) 88%,var(--warning))",
      "--success:var(--chart-2,var(--primary))",
      "--success-surface:color-mix(in oklab,var(--background) 88%,var(--success))",
      "--info:var(--chart-1,var(--primary))",
      "--info-surface:color-mix(in oklab,var(--background) 88%,var(--info))",
      `--line:${style.line}`,
    ];
    if (this.vizNeeded) {
      decls.push(
        ...T.vizAliasDecls(),
        "--viz-grid:color-mix(in oklab,var(--border) 85%,var(--foreground))",
        "--viz-axis:var(--muted-foreground,var(--foreground))",
        "--viz-track:color-mix(in oklab,var(--muted) 60%,var(--background))",
        "--viz-label:var(--foreground)",
        "--viz-up:var(--success)",
        "--viz-down:var(--destructive)",
        "--viz-flat:var(--muted-foreground,var(--foreground))",
        "--viz-up-soft:color-mix(in oklab,var(--background) 85%,var(--viz-up))",
        "--viz-down-soft:color-mix(in oklab,var(--background) 85%,var(--viz-down))",
        "--viz-crosshair:color-mix(in oklab,var(--foreground) 55%,var(--background))",
        "--viz-annotation:var(--primary)",
        "--viz-up-cb:var(--chart-1,var(--primary))",
        "--viz-down-cb:var(--chart-2,var(--destructive))",
        "--viz-up-cb-soft:color-mix(in oklab,var(--background) 85%,var(--viz-up-cb))",
        "--viz-down-cb-soft:color-mix(in oklab,var(--background) 85%,var(--viz-down-cb))",
        "--seq-1:color-mix(in oklab,var(--background) 82%,var(--chart-1))",
        "--seq-2:color-mix(in oklab,var(--background) 64%,var(--chart-1))",
        "--seq-3:color-mix(in oklab,var(--background) 44%,var(--chart-1))",
        "--seq-4:color-mix(in oklab,var(--background) 22%,var(--chart-1))",
        "--seq-5:var(--chart-1)",
        "--seq-ink-1:light-dark(#000000,#ffffff)",
        "--seq-ink-2:light-dark(#000000,#ffffff)",
        "--seq-ink-3:light-dark(#000000,#ffffff)",
        "--seq-ink-4:#000000",
        "--seq-ink-5:light-dark(#ffffff,#000000)",
        "--div-1:var(--chart-1)",
        "--div-2:color-mix(in oklab,var(--background) 48%,var(--chart-1))",
        "--div-3:var(--muted)",
        "--div-4:color-mix(in oklab,var(--background) 48%,var(--chart-2))",
        "--div-5:var(--chart-2)",
      );
    }
    return T.rule(":where(body)", decls);
  }

  contextRule(ctx: CtxKey): string {
    if (ctx === ROOT && this.target === "t3-embed") return this.hostAliasRule();
    const [kind, ident, pinned] = this.ctx(ctx);
    const accent = ctx === ROOT ? this.rootAccent : undefined;
    const viz = ctx === ROOT ? this.rootViz : undefined;
    const decls = this.contextDecls(kind, ident, pinned, accent, viz, ctx === ROOT);
    if (ctx === ROOT) {
      if (Predicate.isUndefined(pinned)) decls.unshift(`color-scheme:${SCHEME[this.rootMode]}`);
      return T.rule(":root", decls);
    }
    // Zero-specificity :not(:root), so a root attribute never takes island paint.
    return T.rule(`:where(:not(:root))${attrSelector(ctx[0], ctx[1])}`, decls);
  }

  private contextDecls(
    kind: T.Kind,
    ident: string,
    pinned: S.Mode | undefined,
    accent: AccentRef | undefined,
    viz: string | undefined,
    isRoot: boolean,
  ): Array<string> {
    const contrast = this.rootContrast;
    let decls = [...T.contextDecls(kind, ident, { pinned, contrast })];
    if (Predicate.isNotUndefined(accent)) {
      const extra = T.accentDecls(kind, ident, accent[2], { pinned, contrast });
      const names = new Set(extra.map((d) => d.split(":", 1)[0]));
      decls = [...decls.filter((d) => !names.has(d.split(":", 1)[0])), ...extra];
    }
    if (this.vizNeeded) {
      const defaultViz = isRoot ? this.defaultViz(kind, ident) : T.contextViz(kind, ident);
      decls.push(
        ...T.vizDecls(
          kind,
          ident,
          Predicate.isNotUndefined(viz) && viz.length > 0 ? viz : defaultViz,
          {
            pinned,
            contrast,
          },
        ),
      );
    }
    return decls;
  }

  private modifierRules(ctx: CtxKey): ReadonlyArray<string> {
    const out: Array<string> = [];
    const [ckind, ident, pinned, sel] = this.ctx(ctx);
    for (const [entryCtx, kind, value, spec] of this.f.modifiers) {
      if (!sameCtx(entryCtx, ctx)) continue;
      const attr = attrSelector(kind, value);
      const selector = Predicate.isUndefined(sel) ? attr : `:scope${attr},${attr}`;
      if (kind === "viz") {
        out.push(
          T.rule(
            selector,
            T.vizDecls(ckind, ident, String(spec), { pinned, contrast: this.rootContrast }),
          ),
        );
      } else {
        out.push(
          T.rule(
            selector,
            T.accentDecls(ckind, ident, spec, { pinned, contrast: this.rootContrast }),
          ),
        );
      }
    }
    return out;
  }

  /** Return the contrast entries to emit, in document order. */
  private contrastEntries(): ReadonlyArray<ContrastEntry> {
    const entries = [...this.f.contrasts];
    // Later rules win at equal specificity, so a nested override comes after its region.
    return entries.some(([, , c]) => c !== this.rootContrast) ? entries : [];
  }

  private contrastRules(ctx: CtxKey): ReadonlyArray<string> {
    const out: Array<string> = [];
    const [kind, ident, pinned, sel] = this.ctx(ctx);
    for (const [entryCtx, accent, contrast] of this.contrastEntries()) {
      if (!sameCtx(entryCtx, ctx)) continue;
      const x = attrSelector("contrast", contrast);
      const island = Predicate.isNotUndefined(sel);
      let inner: ReadonlyArray<string>;
      let spec: string | number | undefined;
      if (Predicate.isUndefined(accent)) {
        inner = contrastForms(x, undefined, island);
        spec =
          ctx === ROOT && Predicate.isNotUndefined(this.rootAccent)
            ? this.rootAccent[2]
            : undefined;
      } else {
        inner = contrastForms(x, attrSelector(accent[0], accent[1]), island);
        spec = accent[2];
      }
      out.push(
        T.rule(
          inner.join(","),
          T.contrastDecls(kind, ident, spec, pinned, contrast, this.vizNeeded),
        ),
      );
    }
    return out;
  }

  /**
   * Return the modifier and contrast rules for one context.
   * Rules sit in a donut scope when islands exist, so they stop at nested themes and surfaces.
   */
  scopedRules(ctx: CtxKey): string {
    const rules = [...this.modifierRules(ctx), ...this.contrastRules(ctx)].join("");
    if (rules.length === 0) return "";
    const [, , , sel] = this.ctx(ctx);
    if (Predicate.isUndefined(sel)) {
      return this.f.contexts.length > 0 ? `@scope (:root) to ${ISLAND_LIMIT}{${rules}}` : rules;
    }
    return `@scope (${sel}) to ${ISLAND_LIMIT}{${rules}}`;
  }

  modifierRuleList(): ReadonlyArray<string> {
    return [ROOT as CtxKey, ...this.f.contexts].flatMap((ctx) => this.modifierRules(ctx));
  }

  contrastRuleList(): ReadonlyArray<string> {
    return [ROOT as CtxKey, ...this.f.contexts].flatMap((ctx) => this.contrastRules(ctx));
  }

  hasEnvelope(): boolean {
    return this.f.tpHueInline || this.f.hueVar;
  }

  hueEnvelope(): string {
    if (!this.hasEnvelope()) return "";
    const [kind, ident] = this.ctx(ROOT);
    const primary = T.modeTokens(kind, ident, S.LIGHT)["primary"] ?? "";
    const hue = pyRound(S.hexToOklch(primary)[2]);
    // Never on :root: the envelope binds only to elements that opt in.
    return `${HUE_VAR_SEL}{${S.hueEnvelopeCss(hue)}}`;
  }

  modeRules(): ReadonlyArray<string> {
    const modes = new Set<string>(this.f.modes);
    if (this.f.pbChartNeeded) {
      modes.add("light");
      modes.add("dark");
    }
    const rules = MODES.filter((m) => modes.has(m)).map(
      (m) => `${attrSelector("mode", m)}{color-scheme:${SCHEME[m]}}`,
    );
    if (this.target !== "t3-embed") {
      const [, , rootPinned] = this.ctx(ROOT);
      const autoSelectors: Array<string> = [];
      if (this.rootMode === "auto" && Predicate.isUndefined(rootPinned)) {
        autoSelectors.push(":root:not([data-ui-mode])");
      }
      if (modes.has("auto")) autoSelectors.push('[data-ui-mode="auto"]');
      if (autoSelectors.length > 0) {
        const sel = autoSelectors.join(",");
        rules.push(
          `@media (prefers-color-scheme:light){${sel}{color-scheme:light}}`,
          `@media (prefers-color-scheme:dark){${sel}{color-scheme:dark}}`,
        );
      }
    }
    return rules;
  }

  hoverRule(): string {
    const selectors = [
      this.target === "t3-embed" ? ":where(body)" : ":root",
      ...["theme", "surface", "accent", "seed", "hue", "contrast"]
        .filter((k) => this.f.attrKinds.has(k))
        .map((k) => `[data-ui-${k}]`),
    ];
    if (this.hasEnvelope()) selectors.push(HUE_VAR_SEL);
    return T.rule(selectors.join(","), [
      "--primary-hover:color-mix(in oklab,var(--primary) 86%,var(--foreground))",
      "--primary-hover-ink:color-mix(in oklab,var(--primary-ink) 78%,var(--foreground))",
      "--accent-hover:color-mix(in oklab,var(--accent) 82%,var(--primary))",
    ]);
  }

  tokensCss(): string {
    const contexts: ReadonlyArray<CtxKey> = [ROOT, ...this.f.contexts];
    const rules = [
      this.contextRule(ROOT),
      ...this.f.contexts.map((ctx) => this.contextRule(ctx)),
      this.hueEnvelope(),
      ...contexts.map((ctx) => this.scopedRules(ctx)),
      ...this.modeRules(),
      this.hoverRule(),
    ];
    return `@layer tp.tokens{${rules.filter((r) => r.length > 0).join("")}}`;
  }

  wants(condition: Condition): boolean {
    if (condition.kind === "always") return true;
    if (condition.kind === "standalone") return this.target !== "t3-embed";
    if (condition.kind === "island") return this.f.contexts.length > 0 || this.f.modes.size > 0;
    if (condition.kind === "slot")
      return condition.values.some(
        (v) =>
          this.f.slots.has(v) || (v === "table" && this.f.tables) || (v === "viz" && this.f.meters),
      );
    if (condition.kind === "meta") {
      const resolved = this.resolvedMeta(condition.key);
      return Predicate.isNotUndefined(resolved) && condition.values.includes(resolved);
    }
    return condition.values.some((v) => this.f.attrs.has(v));
  }

  css(): string {
    const parts: Array<string> = [];
    for (const chunk of chunks()) {
      if (this.wants(chunk.condition)) parts.push(chunk.css);
      if (chunk.file === TOKENS_AFTER && chunk.id === "canvas") parts.push(this.tokensCss());
    }
    if (this.f.pbInteractiveNeeded) {
      parts.push("[data-pb-item][hidden],[data-pb-panel][hidden]{display:none!important}");
    }
    return parts.join("");
  }
}

const run = <P extends HtmlParser>(parser: P, html: string): P => {
  parser.parse(html);
  return parser;
};

/** Return the stamped Pigment UI version of a page, when it has one. */
export const extractStampVersion = (html: string): string | undefined =>
  run(new StampVersionFinder(), html).version;

/** Remove a Pigment style block and the meta tags it added. */
export const stripStamp = (html: string): string => {
  const { spans } = run(new StampFinder(), html);
  if (spans.length === 0) return html;
  const cuts = spans
    .map(({ begin, end, closed }) => [begin, closed ? end : html.indexOf(">", end) + 1] as const)
    .sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  const out: Array<string> = [];
  let at = 0;
  for (const [a, b] of cuts) {
    out.push(html.slice(at, a));
    at = b;
  }
  out.push(html.slice(at));
  return out.join("");
};

/** Return the features that one page uses. */
export const scan = (html: string): Features => run(new Scanner(), html).f;

/** Return true when a page has a pressbed-ui or tailplan-ui meta tag whose content is not 0 or false. */
export const isOptedIn = (html: string): boolean => scan(stripStamp(html)).optedIn;

export interface BundleMeta {
  readonly uiVersion: string;
  readonly target: Target;
  readonly uiTheme: string | null;
  readonly uiSurface: string | null;
  readonly uiPack: C.PackId | null;
  readonly uiArchetype: C.ArchetypeId | null;
  readonly uiInteractive: C.InteractionProfile;
  readonly uiAccent: string;
  readonly uiViz: string | null;
  readonly uiCssBytes: number;
  readonly customCssBytes: number;
  readonly uiSlotCount: number;
  readonly hasDarkMode: boolean;
  readonly sha256: string;
  readonly seeds: ReadonlyArray<string>;
  readonly warnings: ReadonlyArray<string>;
}

const DOCTYPE_RE = new RegExp(`^(?:${WS}|<!--.*?-->)*<!doctype[^>]*>`, "is");
const NO_FILES: ReadonlyMap<string, Uint8Array> = new Map();

const utf8Length = (text: string): number => Buffer.byteLength(text, "utf8");

const decodeJsonRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

const hasMarksKey = (raw: string): boolean => {
  const parsed = decodeJsonRecord(raw);
  if (Option.isSome(parsed)) return Object.hasOwn(parsed.value, "marks");
  return /"marks"\s*:/u.test(raw);
};

const SVG_GRAPHIC_TAGS: ReadonlySet<string> = new Set([
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
]);

const SVG_NON_REF_INERT_TAGS: ReadonlySet<string> = new Set([
  "clippath",
  "mask",
  "marker",
  "pattern",
  "title",
  "desc",
  "metadata",
]);

const SVG_INERT_TAGS: ReadonlySet<string> = new Set(["defs", "symbol", ...SVG_NON_REF_INERT_TAGS]);

const SVG_REF_CONTAINER_TAGS: ReadonlySet<string> = new Set(["symbol", "g", "svg"]);

interface SvgStackEntry {
  readonly tag: string;
  readonly id: string | undefined;
  readonly isDefs: boolean;
  readonly isInert: boolean;
  readonly isNonRefInert: boolean;
}

interface SvgRootState {
  readonly stack: Array<SvgStackEntry>;
  readonly renderableIds: Set<string>;
  readonly useRefs: Set<string>;
  readonly refDependents: Map<string, Set<string>>;
}

const markSvgIdRenderable = (root: SvgRootState, id: string): boolean => {
  if (root.renderableIds.has(id)) return false;
  const pending = [id];
  let matched = false;
  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined || root.renderableIds.has(current)) continue;
    root.renderableIds.add(current);
    if (root.useRefs.has(current)) matched = true;
    const dependents = root.refDependents.get(current);
    if (dependents !== undefined) {
      for (const dep of dependents) {
        if (!root.renderableIds.has(dep)) pending.push(dep);
      }
    }
  }
  return matched;
};

const addSvgRefDependent = (root: SvgRootState, targetId: string, dependentId: string): void => {
  let set = root.refDependents.get(targetId);
  if (set === undefined) {
    set = new Set();
    root.refDependents.set(targetId, set);
  }
  set.add(dependentId);
};

const extractSvgFragmentRef = (
  attrs: ReadonlyMap<string, string> | undefined,
): string | undefined => {
  const raw = (attrs?.get("href") ?? attrs?.get("xlink:href") ?? "").trim();
  if (!raw.startsWith("#") || raw.length <= 1) return undefined;
  return raw.slice(1);
};

/** Tracks one scope per top-level SVG so only concrete primitives (or same-SVG `<use>` refs to them) count as rendered. */
export class SvgGraphicTracker {
  private root: SvgRootState | undefined = undefined;

  onStart(tag: string, closed: boolean, attrs?: ReadonlyMap<string, string>): boolean {
    if (tag === "svg" && this.root === undefined) {
      if (!closed) {
        this.root = {
          stack: [],
          renderableIds: new Set(),
          useRefs: new Set(),
          refDependents: new Map(),
        };
      }
      return false;
    }
    const root = this.root;
    if (root === undefined) return false;
    const idRaw = attrs?.get("id")?.trim();
    const id = idRaw !== undefined && idRaw.length > 0 ? idRaw : undefined;
    const isDefs = tag === "defs";
    const isInert = SVG_INERT_TAGS.has(tag);
    const isNonRefInert = SVG_NON_REF_INERT_TAGS.has(tag);
    const inInert = isInert || root.stack.some((entry) => entry.isInert);
    const inNonRefInert = isNonRefInert || root.stack.some((entry) => entry.isNonRefInert);
    const isGraphic = SVG_GRAPHIC_TAGS.has(tag);
    let matched = false;
    const visitAncestors = (visit: (ancestorId: string) => void): void => {
      // Walk outward across <g>/nested <svg>, stop before <defs> (never rendered via <use>) or after <symbol>.
      for (let i = root.stack.length - 1; i >= 0; i -= 1) {
        const entry = root.stack[i];
        if (entry === undefined) continue;
        if (entry.isDefs) break;
        if (entry.id !== undefined) visit(entry.id);
        if (entry.tag === "symbol") break;
      }
    };
    if (isGraphic) {
      if (!inInert) {
        matched = true;
      } else if (!inNonRefInert) {
        if (id !== undefined && markSvgIdRenderable(root, id)) matched = true;
        visitAncestors((ancestorId) => {
          if (markSvgIdRenderable(root, ancestorId)) matched = true;
        });
      }
    } else if (tag === "use") {
      const ref = extractSvgFragmentRef(attrs);
      if (ref !== undefined) {
        if (!inInert) {
          if (root.renderableIds.has(ref)) {
            matched = true;
          } else {
            root.useRefs.add(ref);
          }
        } else if (!inNonRefInert) {
          const refRenderable = root.renderableIds.has(ref);
          if (id !== undefined) {
            addSvgRefDependent(root, ref, id);
            if (refRenderable && markSvgIdRenderable(root, id)) matched = true;
          }
          visitAncestors((ancestorId) => {
            addSvgRefDependent(root, ref, ancestorId);
            if (refRenderable && markSvgIdRenderable(root, ancestorId)) matched = true;
          });
        }
      }
    }
    if (!closed && !VOID_ELEMENTS.has(tag)) {
      const refId =
        (isGraphic || SVG_REF_CONTAINER_TAGS.has(tag)) && !inNonRefInert ? id : undefined;
      root.stack.push({ tag, id: refId, isDefs, isInert, isNonRefInert });
    }
    return matched;
  }

  onEnd(tag: string): void {
    const root = this.root;
    if (root === undefined) return;
    if (tag === "svg" && !root.stack.some((entry) => entry.tag === "svg")) {
      this.root = undefined;
      return;
    }
    for (let i = root.stack.length - 1; i >= 0; i -= 1) {
      if (root.stack[i]?.tag === tag) {
        root.stack.length = i;
        return;
      }
    }
  }
}

/** Return true when `html` contains an `<svg>` with a visible graphic primitive outside inert containers. */
export const hasRenderedSvgGraphics = (html: string): boolean => {
  if (!/<svg\b/iu.test(html)) return false;
  let found = false;
  const tracker = new SvgGraphicTracker();
  class GraphicFinder extends Parser {
    protected override start(tag: string, a: ReadonlyMap<string, string>, closed: boolean): void {
      if (!found && tracker.onStart(tag, closed, a)) found = true;
    }
    protected override end(tag: string): void {
      if (!found) tracker.onEnd(tag);
    }
  }
  new GraphicFinder().parse(html);
  return found;
};

interface FigureRange {
  readonly kind: "figcaption" | "svg" | "spec";
  readonly begin: number;
  readonly end: number;
  readonly openEnd?: number;
  readonly specIndex?: number;
  readonly captionAttrs?: ReadonlyMap<string, string>;
  readonly captionSelfClosing?: boolean;
}

interface VizFigureFrame {
  readonly isViz: boolean;
  readonly begin: number;
  readonly openEnd: number;
  readonly attrs: ReadonlyMap<string, string>;
  hasSvg: boolean;
  readonly specs: Array<string>;
  readonly childStack: Array<string>;
  openCaption:
    | {
        readonly begin: number;
        readonly openEnd: number;
        readonly depth: number;
        readonly attrs: ReadonlyMap<string, string>;
      }
    | undefined;
  openSvg: { readonly begin: number; readonly depth: number } | undefined;
  readonly ranges: Array<FigureRange>;
}

interface Replacement {
  readonly begin: number;
  readonly end: number;
  readonly html: string;
}

const mergeFigureAttrs = (
  authorAttrs: ReadonlyMap<string, string>,
  compiledAttrs: ReadonlyArray<readonly [string, string]>,
): ReadonlyArray<readonly [string, string]> => {
  const compiledMap = new Map(compiledAttrs);
  const authorClass = authorAttrs.get("class") ?? "";
  const compiledClass = compiledMap.get("class") ?? "";
  const mergedClass =
    authorClass.length > 0 || compiledClass.length > 0
      ? Array.from(
          new Set(`${authorClass} ${compiledClass}`.split(/\s+/u).filter((tok) => tok.length > 0)),
        ).join(" ")
      : "";
  const merged = new Map<string, string>();
  for (const [key, value] of authorAttrs) {
    merged.set(key, key === "class" ? mergedClass : value);
  }
  for (const [key, value] of compiledAttrs) {
    if (key === "class") {
      if (mergedClass.length > 0 && !merged.has("class")) merged.set("class", mergedClass);
      continue;
    }
    if (key === "id") {
      if (!(merged.get("id") ?? "").trim()) merged.set("id", value);
      continue;
    }
    if (!merged.has(key)) merged.set(key, value);
  }
  return Array.from(merged.entries());
};

const formatFigureAttrs = (attrs: ReadonlyArray<readonly [string, string]>): string =>
  attrs.map(([k, v]) => (v.length === 0 ? k : `${k}="${htmlEscape(v)}"`)).join(" ");

class InlineChartCompiler extends Parser {
  private readonly html: string;
  private readonly stack: Array<VizFigureFrame> = [];
  private readonly svgTracker = new SvgGraphicTracker();
  private templateDepth = 0;
  private openSpec:
    | {
        readonly frame: VizFigureFrame;
        readonly tag: "script" | "template";
        readonly begin: number;
        readonly specIndex: number;
        body: string;
      }
    | undefined = undefined;
  readonly replacements: Array<Replacement> = [];
  readonly warnings: Array<string> = [];

  constructor(html: string) {
    super();
    this.html = html;
  }

  private endOffset(): number {
    const closeBracket = this.html.indexOf(">", this.tokenStart);
    return closeBracket >= 0 ? closeBracket + 1 : this.tokenStart;
  }

  protected override start(tag: string, a: ReadonlyMap<string, string>, closed: boolean): void {
    if (this.openSpec !== undefined) return;
    if (this.templateDepth > 0) {
      if (tag === "template" && !closed) this.templateDepth += 1;
      return;
    }
    const currentFrame = this.stack[this.stack.length - 1];
    if (tag === "template" && !closed) {
      if (currentFrame !== undefined && currentFrame.isViz && a.has("data-viz-data")) {
        this.openSpec = {
          frame: currentFrame,
          tag: "template",
          begin: this.tokenStart,
          specIndex: currentFrame.specs.length,
          body: "",
        };
        return;
      }
      this.templateDepth += 1;
      return;
    }
    if (this.svgTracker.onStart(tag, closed, a)) {
      for (let i = this.stack.length - 1; i >= 0; i -= 1) {
        const current = this.stack[i];
        if (current !== undefined && current.isViz) {
          current.hasSvg = true;
          break;
        }
      }
    }
    if (tag === "figure" && !closed) {
      const parent = this.stack[this.stack.length - 1];
      if (parent !== undefined) parent.childStack.push("figure");
      this.stack.push({
        isViz: a.get("data-slot") === C.VIZ_SLOT,
        begin: this.tokenStart,
        openEnd: this.afterTag(),
        attrs: a,
        hasSvg: false,
        specs: [],
        childStack: [],
        openCaption: undefined,
        openSvg: undefined,
        ranges: [],
      });
      return;
    }
    const frame = this.stack[this.stack.length - 1];
    if (frame === undefined) return;
    if (frame.isViz && !closed) {
      const isJsonScript =
        tag === "script" &&
        !a.has("src") &&
        (a.get("type") ?? "").trim().toLowerCase() === "application/json" &&
        a.has("data-viz-data");
      const isTemplate = tag === "template" && a.has("data-viz-data");
      if (isJsonScript || isTemplate) {
        this.openSpec = {
          frame,
          tag: isJsonScript ? "script" : "template",
          begin: this.tokenStart,
          specIndex: frame.specs.length,
          body: "",
        };
        return;
      }
    }
    if (frame.isViz) {
      if (
        tag === "figcaption" &&
        frame.childStack.length === 0 &&
        frame.openCaption === undefined
      ) {
        if (closed) {
          const openEnd = this.afterTag();
          frame.ranges.push({
            kind: "figcaption",
            begin: this.tokenStart,
            end: openEnd,
            openEnd,
            captionAttrs: a,
            captionSelfClosing: true,
          });
        } else {
          frame.openCaption = {
            begin: this.tokenStart,
            openEnd: this.afterTag(),
            depth: frame.childStack.length,
            attrs: a,
          };
        }
      } else if (tag === "svg" && frame.openSvg === undefined && frame.openCaption === undefined) {
        if (closed) {
          frame.ranges.push({ kind: "svg", begin: this.tokenStart, end: this.afterTag() });
        } else {
          frame.openSvg = { begin: this.tokenStart, depth: frame.childStack.length };
        }
      }
    }
    if (!closed && !VOID_ELEMENTS.has(tag)) frame.childStack.push(tag);
  }

  protected override data(data: string): void {
    if (this.openSpec !== undefined) this.openSpec.body += data;
  }

  protected override end(tag: string): void {
    if (this.openSpec !== undefined) {
      if (tag === this.openSpec.tag) {
        this.openSpec.frame.specs.push(this.openSpec.body);
        this.openSpec.frame.ranges.push({
          kind: "spec",
          begin: this.openSpec.begin,
          end: this.endOffset(),
          specIndex: this.openSpec.specIndex,
        });
        this.openSpec = undefined;
      }
      return;
    }
    if (this.templateDepth > 0) {
      if (tag === "template") this.templateDepth -= 1;
      return;
    }
    this.svgTracker.onEnd(tag);
    if (this.stack.length === 0) return;
    if (tag === "figure") {
      const frame = this.stack.pop();
      const parent = this.stack[this.stack.length - 1];
      if (parent !== undefined) {
        const idx = parent.childStack.lastIndexOf("figure");
        if (idx >= 0) parent.childStack.length = idx;
      }
      if (frame === undefined || !frame.isViz || frame.hasSvg) return;
      const specIndex = frame.specs.findIndex(hasMarksKey);
      if (specIndex < 0) return;
      const specJson = frame.specs[specIndex] ?? "";
      const closeBracket = this.html.indexOf(">", this.tokenStart);
      if (closeBracket < 0) return;
      const end = closeBracket + 1;
      const result = Effect.runSync(
        decodePlotJsonEffect(specJson).pipe(
          Effect.flatMap(renderPlotFigurePartsEffect),
          Effect.map((parts) => ({ ok: true as const, parts })),
          Effect.catchTags({
            PlotSpecDecodeError: (error) =>
              Effect.succeed({ ok: false as const, message: error.message }),
            PlotRenderError: (error) =>
              Effect.succeed({ ok: false as const, message: error.message }),
          }),
        ),
      );
      if (result.ok) {
        const mergedAttrs = mergeFigureAttrs(frame.attrs, result.parts.attrs);
        const captionRanges = frame.ranges
          .filter((r) => r.kind === "figcaption")
          .sort((a, b) => a.begin - b.begin);
        const removeRanges = frame.ranges
          .filter(
            (r) =>
              r.kind === "figcaption" ||
              r.kind === "svg" ||
              (r.kind === "spec" && r.specIndex === specIndex),
          )
          .sort((a, b) => a.begin - b.begin || b.end - a.end);
        const siblingParts: Array<string> = [];
        let cursor = frame.openEnd;
        for (const r of removeRanges) {
          if (r.begin < cursor) continue;
          siblingParts.push(this.html.slice(cursor, r.begin));
          cursor = Math.max(cursor, r.end);
        }
        siblingParts.push(this.html.slice(cursor, this.tokenStart));
        const siblings = siblingParts.join("").trim();
        let figcaption = result.parts.figcaption;
        let body = result.parts.body;
        if (captionRanges.length > 0) {
          const first = captionRanges[0];
          const existingId = first?.captionAttrs?.get("id")?.trim() ?? "";
          const figId =
            mergedAttrs.find(([k]) => k === "id")?.[1]?.trim() ||
            result.parts.attrs.find(([k]) => k === "id")?.[1]?.trim() ||
            "plot";
          const effectiveCaptionId = existingId.length > 0 ? existingId : `${figId}-caption`;
          const escapedId = htmlEscape(effectiveCaptionId);
          figcaption = captionRanges
            .map((r, i) => {
              if (i !== 0 || existingId.length > 0) return this.html.slice(r.begin, r.end);
              const openEnd = r.openEnd;
              if (openEnd !== undefined && openEnd > r.begin && openEnd <= r.end) {
                if (!r.captionAttrs?.has("id")) {
                  const insertAt = r.captionSelfClosing ? openEnd - 2 : openEnd - 1;
                  return `${this.html.slice(r.begin, insertAt)} id="${escapedId}"${this.html.slice(insertAt, r.end)}`;
                }
                const attrs = new Map(r.captionAttrs);
                attrs.set("id", effectiveCaptionId);
                const patchedOpen = `<figcaption ${formatFigureAttrs(Array.from(attrs.entries()))}${r.captionSelfClosing ? "/>" : ">"}`;
                return `${patchedOpen}${this.html.slice(openEnd, r.end)}`;
              }
              const attrs = new Map(r.captionAttrs);
              attrs.set("id", effectiveCaptionId);
              return `<figcaption ${formatFigureAttrs(Array.from(attrs.entries()))}${r.captionSelfClosing ? "/>" : ">"}`;
            })
            .join("");
          body = body.replace(/<svg\b[^>]*\baria-labelledby="[^"]*"[^>]*>/iu, (svgOpen) =>
            svgOpen.replace(/\baria-labelledby="[^"]*"/iu, `aria-labelledby="${escapedId}"`),
          );
        }
        const html =
          `<figure ${formatFigureAttrs(mergedAttrs)}>` +
          `${figcaption}${body}${siblings}${result.parts.data}${result.parts.table}` +
          `</figure>`;
        this.replacements.push({ begin: frame.begin, end, html });
      } else {
        this.warnings.push(`Inline chart spec failed to compile: ${result.message}`);
      }
      return;
    }
    const frame = this.stack[this.stack.length - 1];
    if (frame === undefined) return;
    const idx = frame.childStack.lastIndexOf(tag);
    if (idx >= 0) frame.childStack.length = idx;
    if (
      frame.openCaption !== undefined &&
      tag === "figcaption" &&
      frame.childStack.length <= frame.openCaption.depth
    ) {
      frame.ranges.push({
        kind: "figcaption",
        begin: frame.openCaption.begin,
        end: this.endOffset(),
        openEnd: frame.openCaption.openEnd,
        captionAttrs: frame.openCaption.attrs,
        captionSelfClosing: false,
      });
      frame.openCaption = undefined;
    }
    if (
      frame.openSvg !== undefined &&
      tag === "svg" &&
      frame.childStack.length <= frame.openSvg.depth
    ) {
      frame.ranges.push({ kind: "svg", begin: frame.openSvg.begin, end: this.endOffset() });
      frame.openSvg = undefined;
    }
  }
}

const MAX_INLINE_CHART_PASSES = 32;

const compileInlineCharts = (
  html: string,
): { readonly html: string; readonly warnings: ReadonlyArray<string> } => {
  if (!html.includes("data-viz-data")) return { html, warnings: [] };
  let current = html;
  let warnings: ReadonlyArray<string> = [];
  for (let pass = 0; pass < MAX_INLINE_CHART_PASSES; pass += 1) {
    const compiler = run(new InlineChartCompiler(current), current);
    warnings = compiler.warnings;
    if (compiler.replacements.length === 0) break;
    // Compile innermost figures first so nested viz figures settle in one bundle() call.
    const innermost = compiler.replacements.filter(
      (a) =>
        !compiler.replacements.some(
          (b) =>
            a !== b && a.begin <= b.begin && b.end <= a.end && (a.begin < b.begin || a.end > b.end),
        ),
    );
    const sorted = [...innermost].sort((a, b) => a.begin - b.begin);
    const out: Array<string> = [];
    let cursor = 0;
    for (const item of sorted) {
      if (item.begin < cursor) continue;
      out.push(current.slice(cursor, item.begin), item.html);
      cursor = item.end;
    }
    out.push(current.slice(cursor));
    const next = out.join("");
    if (next === current) break;
    current = next;
    if (innermost.length === compiler.replacements.length) break;
  }
  return { html: current, warnings };
};

/**
 * Stamp the Pigment style block into a page.
 * The function returns the new page and a metadata record. A second run gives the same page.
 */
export const bundle = (
  html: string,
  target: Target = "standalone",
): readonly [string, BundleMeta] => {
  const compiled = compileInlineCharts(stripStamp(html));
  const source = compiled.html;
  const features = scan(source);
  const composer = new Composer(features, target);
  composer.warnings.push(...compiled.warnings);
  const css = composer.css();
  const style = `<style id="tp-ui" data-tailplan-ui="${UI_VERSION}">${css}</style>`;
  const [kind, ident, pinned] = composer.ctx(ROOT);
  let metas = "";
  if (target !== "t3-embed" && !features.themeColor) {
    const colors = T.themeColor(kind, ident);
    const forced =
      pinned ??
      (composer.rootMode === "light" ? S.LIGHT : composer.rootMode === "dark" ? S.DARK : undefined);
    for (const mode of S.MODES) {
      metas +=
        `<meta name="theme-color" media="(prefers-color-scheme: ${mode})" ` +
        `content="${colors[forced ?? mode]}" data-tailplan-ui>`;
    }
  }
  const anchor = features.firstStyle ?? features.headEnd ?? features.headOpen ?? features.htmlOpen;
  const doctype = DOCTYPE_RE.exec(source);
  const at = anchor ?? (doctype === null ? 0 : doctype[0].length);
  const injectedHead = metas + style;
  let stamped = source.slice(0, at) + injectedHead + source.slice(at);
  const runtimeTags: Array<string> = [];
  if (composer.rootInteractive === "viz" || composer.rootInteractive === "app") {
    if (features.pbChartNeeded && !features.hasOtherVizBundle) {
      runtimeTags.push(
        `<script data-pb-viz-bundle data-pb-viz-sha256="${PB_CHART_RUNTIME_SHA256}">${PB_CHART_RUNTIME_JS}</script>`,
      );
    }
    if (features.pbInteractiveNeeded && !features.hasOtherInteractiveBundle) {
      runtimeTags.push(
        `<script data-pb-interactive-bundle data-pb-viz-sha256="${PB_INTERACTIVE_RUNTIME_SHA256}">${PB_INTERACTIVE_RUNTIME_JS}</script>`,
      );
    }
  }
  if (runtimeTags.length > 0) {
    const bodyAt = Predicate.isNotUndefined(features.bodyEnd)
      ? features.bodyEnd + (features.bodyEnd >= at ? injectedHead.length : 0)
      : stamped.length;
    stamped = stamped.slice(0, bodyAt) + runtimeTags.join("") + stamped.slice(bodyAt);
  }
  const out = target === "postplan" ? flattenSingleHtml(stamped, "index.html", NO_FILES) : stamped;
  const outBytes = utf8Length(out);
  if (outBytes > MAX_HTML_BYTES) {
    composer.warnings.push(
      `Bundled HTML is ${outBytes} bytes, exceeding the ${MAX_HTML_BYTES}-byte (512 KiB) limit.`,
    );
  }
  const rootAccent = composer.rootAccent;
  let uiAccent: string;
  if (Predicate.isNotUndefined(rootAccent)) {
    uiAccent = rootAccent[1];
  } else if (kind === "theme") {
    uiAccent = T.presets().get(ident)?.accentName ?? ident;
  } else {
    uiAccent = T.surfaces()[ident]?.accent ?? ident;
  }
  const custom = features.customCss.join("");
  const meta: BundleMeta = {
    uiVersion: UI_VERSION,
    target,
    uiTheme: composer.rootCtx[0] === "theme" ? composer.rootCtx[1] : null,
    uiSurface: composer.rootCtx[0] === "surface" ? composer.rootCtx[1] : null,
    uiPack: composer.resolvedPack ?? null,
    uiArchetype: composer.resolvedArchetype ?? null,
    uiInteractive: composer.rootInteractive,
    uiAccent,
    uiViz: composer.vizNeeded ? (composer.rootViz ?? composer.defaultViz(kind, ident)) : null,
    uiCssBytes: utf8Length(css),
    customCssBytes: utf8Length(custom),
    uiSlotCount: features.slotCount,
    hasDarkMode: pinned !== S.LIGHT && composer.rootMode !== "light",
    sha256: createHash("sha256").update(out, "utf8").digest("hex"),
    seeds: Array.from(new Set(features.seeds)).sort(),
    warnings: Array.from(new Set(composer.warnings)),
  };
  return [out, meta];
};
