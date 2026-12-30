/* oxlint-disable executor/no-json-parse,executor/no-try-catch-or-throw -- verify validates inline data JSON and reports parse failures */
/**
 * Offline page check: unsafe markup is an error; lint, bundler warnings, and stale stamps are warnings.
 */
import { parseFragment } from "parse5";
import { createHash } from "node:crypto";
import {
  CSS_TOKEN_RE,
  META_KEYS,
  UI_VERSION,
  Parser,
  SvgGraphicTracker,
  bundle,
  scan,
  stripStamp,
  type BundleMeta,
  type Target,
} from "./bundler.ts";
import type { InteractionProfile } from "./contract.ts";
import { PB_INTERACTIVE_RUNTIME_SHA256 } from "./interactive-runtime-bundle.ts";
import { lint } from "./lint.ts";
import type { LintIssue } from "./lint.ts";
import { validatePlotSpecJson } from "./viz/plot-adapter.ts";
import { PB_CHART_RUNTIME_SHA256 } from "./viz/chart-runtime-bundle.ts";
import { REFERENCE_CUBE_RUNTIME_SHA256 } from "./viz/reference-cube.ts";

export const PROG = "pressbed-ui";

/** Independently trusted SHA-256 digests of Pressbed-shipped viz runtime bundles. */
export const TRUSTED_VIZ_DIGESTS: ReadonlySet<string> = new Set([
  REFERENCE_CUBE_RUNTIME_SHA256,
  PB_CHART_RUNTIME_SHA256,
  PB_INTERACTIVE_RUNTIME_SHA256,
]);

export interface VerifyOptions {
  /** Independently trusted runtime SHA-256 digests accepted in `interactive=viz` or `app` mode. */
  readonly trustedVizDigests?: ReadonlySet<string> | undefined;
  /** Allow external http:, https:, or protocol-relative // asset URLs. */
  readonly allowExternalAssets?: boolean | undefined;
  /** Allow sandboxed inline author scripts when `interactive=app` is declared. */
  readonly allowCustomJs?: boolean | undefined;
}

type ScriptRecord = {
  readonly attrs: ReadonlyMap<string, string>;
  readonly line: number;
  readonly insideViz: boolean;
  readonly insideTemplate: boolean;
  readonly errorIndex: number;
  body: string;
};

type TemplateRecord = {
  readonly line: number;
  readonly insideViz: boolean;
  body: string;
};

type FigureFrame = {
  readonly isViz: boolean;
  readonly templateDepth: number;
  hasPlotSpec: boolean;
  plotSpecLine: number;
  hasRenderedSvg: boolean;
};

const JS_URL_RE = /^(?:javascript|vbscript):/iu;
// Browsers drop control characters and spaces from a URL scheme, so java&#9;script: still runs.
// C0 controls and space: every code point below `!`.
const URL_JUNK_RE = /[^!-\u{10FFFF}]+/gu;
const EXTERNAL_URL_RE = /^(?:https?:|\/\/)/iu;
const URL_ATTRS: ReadonlyArray<string> = ["href", "src", "action", "formaction", "xlink:href"];
const SHA256_RE = /^[0-9a-f]{64}$/u;
const UNSAFE_RUNTIME_RES: ReadonlyArray<RegExp> = [
  /\bnew\s+Function\b/u,
  /\beval\s*\(/u,
  /\bfetch\s*\(/u,
  /\bXMLHttpRequest\b/u,
  /\bWebSocket\b/u,
  /\bEventSource\b/u,
  /\bsendBeacon\b/u,
];
const UNSAFE_APP_SCRIPT_RES: ReadonlyArray<RegExp> = [
  ...UNSAFE_RUNTIME_RES,
  /\blocalStorage\b/u,
  /\bsessionStorage\b/u,
  /\bindexedDB\b/u,
  /\bdocument\s*\.\s*cookie\b/u,
  /\bimport\s*\(/u,
  /https?:\/\//iu,
];

const EXTERNAL_ASSET_FIX =
  "Inline assets as data: URIs or remove external URLs to keep the page offline.";

const scriptElementIssue = (line: number, attrs: ReadonlyMap<string, string>): LintIssue => {
  const isVizScript =
    attrs.has("data-viz-data") ||
    attrs.has("data-pb-viz-bundle") ||
    attrs.has("data-pb-interactive-bundle");
  return {
    code: "ui-script",
    message: "The page has a script element.",
    fix: isVizScript
      ? 'Add interactive=viz to <meta name="pressbed-ui"> or run pressbed ui bundle.'
      : "Remove the script, use Pressbed certified data-pb-* controls, or opt into sandboxed custom scripts with interactive=app and --allow-custom-js.",
    line,
  };
};

const issueAt = (code: string, message: string, fix: string, line: number): LintIssue => ({
  code,
  message,
  fix,
  line,
});

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

const isExternalAssetUrl = (raw: string): boolean => {
  const cleaned = raw.trim().replace(URL_JUNK_RE, "");
  return EXTERNAL_URL_RE.test(cleaned);
};

const srcsetHasExternalUrl = (srcset: string): boolean => {
  let i = 0;
  const n = srcset.length;
  while (i < n) {
    while (i < n && /[\s,]/u.test(srcset[i] ?? "")) i += 1;
    if (i >= n) break;
    const start = i;
    while (i < n && !/\s/u.test(srcset[i] ?? "")) i += 1;
    const rawUrl = srcset.slice(start, i);
    const hasTrailingComma = rawUrl.endsWith(",");
    const url = hasTrailingComma ? rawUrl.replace(/,+$/u, "") : rawUrl;
    if (isExternalAssetUrl(url)) return true;
    if (hasTrailingComma) continue;
    let inParens = false;
    while (i < n) {
      const ch = srcset[i] ?? "";
      i += 1;
      if (ch === "(") inParens = true;
      else if (ch === ")") inParens = false;
      else if (ch === "," && !inParens) break;
    }
  }
  return false;
};

const skipCssTrivia = (css: string, start: number): number => {
  let i = start;
  const n = css.length;
  while (i < n) {
    const ch = css[i] ?? "";
    if (/\s/u.test(ch)) {
      i += 1;
    } else if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      if (end < 0) return n;
      i = end + 2;
    } else {
      break;
    }
  }
  return i;
};

const readCssString = (css: string, start: number): readonly [value: string, next: number] => {
  const quote = css[start] ?? "";
  let i = start + 1;
  let value = "";
  const n = css.length;
  while (i < n) {
    const ch = css[i] ?? "";
    if (ch === "\\") {
      if (i + 1 < n) value += css[i + 1] ?? "";
      i += 2;
      continue;
    }
    if (ch === quote) return [value, i + 1];
    value += ch;
    i += 1;
  }
  return [value, n];
};

const readCssUrlOrImportTarget = (
  css: string,
  start: number,
  isImport: boolean,
): readonly [value: string, next: number] => {
  let i = skipCssTrivia(css, start);
  const n = css.length;
  if (isImport && css.slice(i, i + 4).toLowerCase() === "url(") {
    i = skipCssTrivia(css, i + 4);
  }
  const ch = css[i] ?? "";
  if (ch === '"' || ch === "'") return readCssString(css, i);
  const begin = i;
  while (i < n) {
    const cur = css[i] ?? "";
    if (/[\s);"']/u.test(cur)) break;
    i += 1;
  }
  return [css.slice(begin, i), i];
};

const cssHasExternalUrl = (css: string): boolean => {
  const n = css.length;
  let i = 0;
  while (i < n) {
    const ch = css[i] ?? "";
    if (ch === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      if (end < 0) return false;
      i = end + 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      [, i] = readCssString(css, i);
      continue;
    }
    if (ch === "@" && css.slice(i, i + 7).toLowerCase() === "@import") {
      const after = css[i + 7] ?? "";
      if (
        after.length > 0 &&
        (/[\s"'/]/u.test(after) || css.slice(i + 7, i + 11).toLowerCase() === "url(")
      ) {
        const [raw, next] = readCssUrlOrImportTarget(css, i + 7, true);
        if (isExternalAssetUrl(raw)) return true;
        i = next;
        continue;
      }
    }
    if (
      (ch === "u" || ch === "U") &&
      css.slice(i, i + 4).toLowerCase() === "url(" &&
      (i === 0 || !/[\w-]/u.test(css[i - 1] ?? ""))
    ) {
      const [raw, next] = readCssUrlOrImportTarget(css, i + 4, false);
      if (isExternalAssetUrl(raw)) return true;
      i = next;
      continue;
    }
    i += 1;
  }
  return false;
};

const hasPlotMarks = (body: string): boolean => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  return isPlainObject(parsed) && Object.hasOwn(parsed, "marks");
};

const isValidVizDataset = (attrs: ReadonlyMap<string, string>, body: string): boolean => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }
  if (!isPlainObject(parsed)) return false;
  if (attrs.get("id") === "pq-data" || Object.hasOwn(parsed, "proposals")) {
    const proposals = parsed["proposals"];
    const presets = parsed["presets"];
    if (!Array.isArray(proposals) || proposals.length === 0) return false;
    if (
      !proposals.every(
        (item) =>
          isPlainObject(item) &&
          isNonEmptyString(item["id"]) &&
          isNonEmptyString(item["short"]) &&
          isNonEmptyString(item["name"]) &&
          isNonEmptyString(item["category"]) &&
          typeof item["note"] === "string" &&
          isFiniteNumber(item["signatureBytes"]) &&
          isFiniteNumber(item["verifyMs"]) &&
          isFiniteNumber(item["maturity"]) &&
          isFiniteNumber(item["quantumSecurity"]) &&
          isFiniteNumber(item["efficiency"]),
      )
    ) {
      return false;
    }
    if (
      !Array.isArray(presets) ||
      !presets.every(
        (preset) =>
          isPlainObject(preset) &&
          isNonEmptyString(preset["id"]) &&
          isFiniteNumber(preset["maturity"]) &&
          isFiniteNumber(preset["quantumSecurity"]) &&
          isFiniteNumber(preset["efficiency"]),
      )
    ) {
      return false;
    }
    return true;
  }
  if (Object.hasOwn(parsed, "marks")) {
    return validatePlotSpecJson(body).ok;
  }
  if (Object.hasOwn(parsed, "rows")) {
    return Array.isArray(parsed["rows"]);
  }
  return Object.keys(parsed).length > 0;
};

/** Find script, form, event handler, javascript: URL, external asset, and unrendered viz issues. */
class SafetyParser extends Parser {
  readonly errors: Array<LintIssue> = [];
  private readonly profile: InteractionProfile;
  private readonly trustedDigests: ReadonlySet<string>;
  private readonly allowExternalAssets: boolean;
  private readonly allowCustomJs: boolean;
  private readonly figureStack: Array<FigureFrame> = [];
  private readonly svgTracker = new SvgGraphicTracker();
  private openScript: ScriptRecord | undefined = undefined;
  private openTemplate: TemplateRecord | undefined = undefined;
  private templateDepth = 0;
  private openStyle: { readonly line: number; body: string } | undefined = undefined;
  private vizBundleCount = 0;
  private interactiveBundleCount = 0;

  constructor(
    profile: InteractionProfile,
    trustedDigests: ReadonlySet<string>,
    allowExternalAssets: boolean,
    allowCustomJs: boolean,
  ) {
    super();
    this.profile = profile;
    this.trustedDigests = trustedDigests;
    this.allowExternalAssets = allowExternalAssets;
    this.allowCustomJs = allowCustomJs;
  }

  private add(code: string, message: string, fix: string): void {
    this.errors.push(issueAt(code, message, fix, this.getpos()[0]));
  }

  private reserve(line: number): number {
    const errorIndex = this.errors.length;
    this.errors.push({ code: "", message: "", fix: "", line });
    return errorIndex;
  }

  private startScript(attrs: ReadonlyMap<string, string>): void {
    const line = this.getpos()[0];
    const errorIndex = this.reserve(line);
    this.openScript = {
      attrs,
      line,
      insideViz: this.figureStack.some((frame) => frame.isViz),
      insideTemplate: this.templateDepth > 0,
      errorIndex,
      body: "",
    };
  }

  private markPlotSpec(line: number): void {
    for (let i = this.figureStack.length - 1; i >= 0; i -= 1) {
      const frame = this.figureStack[i];
      if (frame !== undefined && frame.isViz) {
        if (!frame.hasPlotSpec) {
          frame.hasPlotSpec = true;
          frame.plotSpecLine = line;
        }
        return;
      }
    }
  }

  private bundleIssues(
    attrs: ReadonlyMap<string, string>,
    body: string,
    line: number,
    kind: "viz" | "interactive",
  ): Array<LintIssue> {
    if (kind === "viz") {
      this.vizBundleCount += 1;
      if (this.vizBundleCount > 1) {
        return [
          issueAt(
            "ui-viz-multiple-bundles",
            "The page has more than one viz bundle.",
            "Keep one data-pb-viz-bundle script.",
            line,
          ),
        ];
      }
    } else {
      this.interactiveBundleCount += 1;
      if (this.interactiveBundleCount > 1) {
        return [
          issueAt(
            "ui-viz-multiple-bundles",
            "The page has more than one interactive runtime bundle.",
            "Keep one data-pb-interactive-bundle script.",
            line,
          ),
        ];
      }
    }
    const issues: Array<LintIssue> = [];
    const expected = attrs.get("data-pb-viz-sha256");
    const hash = createHash("sha256").update(body, "utf8").digest("hex");
    if (expected === undefined || !SHA256_RE.test(expected) || expected !== hash) {
      issues.push(
        issueAt(
          "ui-viz-bundle-hash",
          `The ${kind === "viz" ? "viz" : "interactive runtime"} bundle hash does not match.`,
          "Rebuild the bundle so data-pb-viz-sha256 matches the script.",
          line,
        ),
      );
    } else if (!this.trustedDigests.has(hash)) {
      issues.push(
        issueAt(
          "ui-viz-bundle-untrusted",
          `The ${kind === "viz" ? "viz" : "interactive runtime"} bundle digest is not in the trusted runtime manifest.`,
          "Use a certified Pressbed runtime bundle or pass its independently verified digest.",
          line,
        ),
      );
    }
    if (UNSAFE_RUNTIME_RES.some((pattern) => pattern.test(body))) {
      issues.push(
        issueAt(
          "ui-viz-unsafe-runtime",
          `The ${kind === "viz" ? "viz" : "interactive runtime"} bundle uses a forbidden runtime API.`,
          "Remove eval, Function, fetch, XMLHttpRequest, WebSocket, EventSource and sendBeacon.",
          line,
        ),
      );
    }
    return issues;
  }

  private classifyScript(record: ScriptRecord): Array<LintIssue> {
    const attrs = record.attrs;
    const keys = [...attrs.keys()];
    const hasSrc = attrs.has("src");
    const isData =
      !hasSrc &&
      (attrs.get("type") ?? "").trim().toLowerCase() === "application/json" &&
      attrs.has("data-viz-data") &&
      keys.every((key) => key === "type" || key === "data-viz-data" || key === "id");
    if (isData && record.insideViz && !record.insideTemplate && hasPlotMarks(record.body)) {
      this.markPlotSpec(record.line);
    }
    if (this.profile === "static") {
      return [scriptElementIssue(record.line, attrs)];
    }
    if (isData) {
      if (!record.insideViz) return [scriptElementIssue(record.line, attrs)];
      if (!isValidVizDataset(attrs, record.body)) {
        return [
          issueAt(
            "ui-viz-data-invalid",
            "The viz data script does not hold a valid dataset object.",
            "Put a valid JSON dataset object matching the figure schema in the data-viz-data script.",
            record.line,
          ),
        ];
      }
      return [];
    }
    const isVizBundle =
      !hasSrc &&
      attrs.has("data-pb-viz-bundle") &&
      keys.every((key) => key === "data-pb-viz-bundle" || key === "data-pb-viz-sha256");
    if (isVizBundle) return this.bundleIssues(attrs, record.body, record.line, "viz");
    const isInteractiveBundle =
      !hasSrc &&
      attrs.has("data-pb-interactive-bundle") &&
      keys.every((key) => key === "data-pb-interactive-bundle" || key === "data-pb-viz-sha256");
    if (isInteractiveBundle) {
      return this.bundleIssues(attrs, record.body, record.line, "interactive");
    }
    if (this.profile === "app" && !hasSrc) {
      if (!this.allowCustomJs) {
        return [
          issueAt(
            "ui-custom-js-unapproved",
            "Custom inline scripts in interactive=app require explicit approval.",
            "Pass --allow-custom-js (or { allowCustomJs: true }) or replace the script with Pressbed certified data-pb-* controls.",
            record.line,
          ),
        ];
      }
      if (UNSAFE_APP_SCRIPT_RES.some((pattern) => pattern.test(record.body))) {
        return [
          issueAt(
            "ui-app-unsafe-script",
            "The custom script uses a forbidden API or external URL.",
            "Remove eval, new Function, fetch, XMLHttpRequest, WebSocket, EventSource, sendBeacon, storage APIs, document.cookie, dynamic import(), and http(s) URLs.",
            record.line,
          ),
        ];
      }
      return [];
    }
    return [scriptElementIssue(record.line, attrs)];
  }

  private finishScript(record: ScriptRecord): void {
    const issues = this.classifyScript(record);
    this.errors.splice(record.errorIndex, 1, ...issues);
  }

  private checkExternalAssets(tag: string, attrs: ReadonlyMap<string, string>): void {
    if (this.allowExternalAssets) return;
    const style = attrs.get("style");
    if (style !== undefined && cssHasExternalUrl(style)) {
      this.add(
        "ui-external-asset",
        `The ${tag} element references an external CSS url().`,
        EXTERNAL_ASSET_FIX,
      );
    }
    if (tag === "link") {
      const relTokens = (attrs.get("rel") ?? "")
        .toLowerCase()
        .split(/\s+/u)
        .filter((token) => token.length > 0);
      const href = attrs.get("href");
      if (relTokens.includes("stylesheet") && href !== undefined && isExternalAssetUrl(href)) {
        this.add(
          "ui-external-asset",
          "The stylesheet link references an external URL.",
          EXTERNAL_ASSET_FIX,
        );
      }
    } else if (tag === "img" || tag === "source") {
      const src = attrs.get("src");
      const srcset = attrs.get("srcset");
      if (src !== undefined && isExternalAssetUrl(src)) {
        this.add(
          "ui-external-asset",
          `The ${tag} element references an external src URL.`,
          EXTERNAL_ASSET_FIX,
        );
      }
      if (srcset !== undefined && srcsetHasExternalUrl(srcset)) {
        this.add(
          "ui-external-asset",
          `The ${tag} element references an external srcset URL.`,
          EXTERNAL_ASSET_FIX,
        );
      }
    } else if (tag === "video") {
      const src = attrs.get("src");
      const poster = attrs.get("poster");
      if (src !== undefined && isExternalAssetUrl(src)) {
        this.add(
          "ui-external-asset",
          "The video element references an external src URL.",
          EXTERNAL_ASSET_FIX,
        );
      }
      if (poster !== undefined && isExternalAssetUrl(poster)) {
        this.add(
          "ui-external-asset",
          "The video element references an external poster URL.",
          EXTERNAL_ASSET_FIX,
        );
      }
    } else if (tag === "audio") {
      const src = attrs.get("src");
      if (src !== undefined && isExternalAssetUrl(src)) {
        this.add(
          "ui-external-asset",
          "The audio element references an external src URL.",
          EXTERNAL_ASSET_FIX,
        );
      }
    }
  }

  finish(): void {
    if (this.openScript !== undefined) {
      const record = this.openScript;
      this.openScript = undefined;
      this.finishScript(record);
    }
    if (this.openStyle !== undefined && !this.allowExternalAssets) {
      if (cssHasExternalUrl(this.openStyle.body)) {
        this.errors.push(
          issueAt(
            "ui-external-asset",
            "The style block references an external CSS url().",
            EXTERNAL_ASSET_FIX,
            this.openStyle.line,
          ),
        );
      }
      this.openStyle = undefined;
    }
    while (this.figureStack.length > 0) {
      const frame = this.figureStack.pop();
      if (frame !== undefined && frame.isViz && frame.hasPlotSpec && !frame.hasRenderedSvg) {
        this.errors.push(
          issueAt(
            "ui-viz-unrendered",
            "The viz figure contains a plot spec with no rendered SVG.",
            "Run pressbed ui bundle to compile inline data-viz-data charts into static SVG.",
            frame.plotSpecLine,
          ),
        );
      }
    }
  }

  protected override start(tag: string, attrs: ReadonlyMap<string, string>, closed: boolean): void {
    if (this.openTemplate !== undefined) return;
    if (tag === "template" && !closed) {
      if (this.templateDepth === 0 && attrs.has("data-viz-data")) {
        this.openTemplate = {
          line: this.getpos()[0],
          insideViz: this.figureStack.some((frame) => frame.isViz),
          body: "",
        };
      } else {
        this.templateDepth += 1;
      }
    } else if (tag === "figure" && !closed) {
      this.figureStack.push({
        isViz: attrs.get("data-slot") === "viz",
        templateDepth: this.templateDepth,
        hasPlotSpec: false,
        plotSpecLine: this.getpos()[0],
        hasRenderedSvg: false,
      });
    } else if (this.templateDepth === 0 && this.svgTracker.onStart(tag, closed, attrs)) {
      for (let i = this.figureStack.length - 1; i >= 0; i -= 1) {
        const frame = this.figureStack[i];
        if (frame !== undefined && frame.isViz) {
          frame.hasRenderedSvg = true;
          break;
        }
      }
    } else if (tag === "style" && !closed) {
      this.openStyle = { line: this.getpos()[0], body: "" };
    }
    if (tag === "script") {
      this.startScript(attrs);
    } else if (tag === "form") {
      this.add(
        "ui-form",
        "The page has a form element.",
        "Remove it. Use native inputs without a form.",
      );
    }
    this.checkExternalAssets(tag, attrs);
    for (const [name, value] of attrs) {
      if (name.startsWith("on")) {
        this.add(
          "ui-event-handler",
          `The ${tag} element has an ${name} attribute.`,
          "Remove the handler.",
        );
      } else if (URL_ATTRS.includes(name) && JS_URL_RE.test(value.replace(URL_JUNK_RE, ""))) {
        this.add(
          "ui-javascript-url",
          `The ${tag} element has a javascript: URL.`,
          "Use a real link.",
        );
      }
    }
  }

  protected override end(tag: string): void {
    if (tag === "template" && this.openTemplate !== undefined) {
      const tpl = this.openTemplate;
      this.openTemplate = undefined;
      if (tpl.insideViz && hasPlotMarks(tpl.body)) this.markPlotSpec(tpl.line);
      return;
    }
    if (this.openTemplate !== undefined) return;
    if (tag === "template" && this.templateDepth > 0) {
      while (
        this.figureStack.length > 0 &&
        (this.figureStack[this.figureStack.length - 1]?.templateDepth ?? -1) >= this.templateDepth
      ) {
        this.figureStack.pop();
      }
      this.templateDepth -= 1;
      return;
    }
    if (this.templateDepth === 0) this.svgTracker.onEnd(tag);
    if (tag === "style" && this.openStyle !== undefined) {
      const style = this.openStyle;
      this.openStyle = undefined;
      if (!this.allowExternalAssets && cssHasExternalUrl(style.body)) {
        this.errors.push(
          issueAt(
            "ui-external-asset",
            "The style block references an external CSS url().",
            EXTERNAL_ASSET_FIX,
            style.line,
          ),
        );
      }
    } else if (tag === "figure") {
      const top = this.figureStack[this.figureStack.length - 1];
      if (top !== undefined && top.templateDepth === this.templateDepth) {
        const frame = this.figureStack.pop();
        if (frame !== undefined && frame.isViz && frame.hasPlotSpec && !frame.hasRenderedSvg) {
          this.errors.push(
            issueAt(
              "ui-viz-unrendered",
              "The viz figure contains a plot spec with no rendered SVG.",
              "Run pressbed ui bundle to compile inline data-viz-data charts into static SVG.",
              frame.plotSpecLine,
            ),
          );
        }
      }
    }
    if (tag === "script" && this.openScript !== undefined) {
      const record = this.openScript;
      this.openScript = undefined;
      this.finishScript(record);
    }
  }

  protected override data(data: string): void {
    if (this.openScript !== undefined) this.openScript.body += data;
    if (this.openTemplate !== undefined) this.openTemplate.body += data;
    if (this.openStyle !== undefined) this.openStyle.body += data;
  }
}

export interface VerifyReport {
  readonly ok: boolean;
  readonly uiVersion: string;
  readonly optedIn: boolean;
  readonly bundled: boolean;
  readonly slotCount: number;
  readonly slots: Readonly<Record<string, number>>;
  readonly errors: ReadonlyArray<LintIssue>;
  readonly warnings: ReadonlyArray<LintIssue>;
}

const bundlerWarning = (message: string): LintIssue => {
  if (message.startsWith("Unknown pressbed-ui meta key:")) {
    return { code: "ui-meta-key", message, fix: `Use only these keys: ${META_KEYS.join(", ")}.` };
  }
  if (message.includes("--tp-hue")) {
    return {
      code: "ui-hue-var",
      message,
      fix: "Add data-ui-hue-var to the elements that the style sheet gives --tp-hue.",
    };
  }
  if (message === "Set theme or surface, not both.") {
    return {
      code: "ui-context-conflict",
      message,
      fix: "Choose either theme or surface on the root declaration, not both.",
    };
  }
  if (message.includes("does not support archetype")) {
    return {
      code: "ui-unsupported-pairing",
      message,
      fix: "Use one of the two supported packs listed in the warning.",
    };
  }
  if (message.startsWith("Inline chart spec failed to compile:")) {
    return {
      code: "ui-viz-compile",
      message,
      fix: "Fix the inline data-viz-data JSON spec and re-run pressbed ui bundle.",
    };
  }
  if (message.includes("512 KiB")) {
    return {
      code: "ui-size-limit",
      message,
      fix: "Reduce inline data, chart points, or embedded assets to stay within 512 KiB.",
    };
  }
  return { code: "ui-attribute", message, fix: `Run "${PROG} tokens" for the valid values.` };
};

const isChartFragment = (source: string) => {
  const fragment = source.trim();
  if (!fragment.startsWith('<figure data-slot="viz" data-viz-tier="2"')) return false;
  const { childNodes } = parseFragment(fragment);
  return childNodes.length === 1 && childNodes[0]?.nodeName === "figure";
};

export const orderedTargets = (source: string, stamped: boolean): ReadonlyArray<Target> => {
  if (!stamped) return ["standalone"];
  if (/Content-Security-Policy/iu.test(source)) return ["postplan", "standalone", "t3-embed"];
  if (source.includes("@layer tp.tokens{:where(body){")) {
    return ["t3-embed", "standalone", "postplan"];
  }
  return ["standalone", "t3-embed", "postplan"];
};

/** Return the verify report for one page: errors, warnings, and the scanned features. */
export const verifyHtml = (source: string, options?: VerifyOptions): VerifyReport => {
  const warnings: Array<LintIssue> = lint(source).map((item) => ({ ...item }));
  // stripStamp parses the page, so a stamp in a comment or a code sample does not count.
  const unstamped = stripStamp(source);
  const stamped = unstamped !== source;
  const features = scan(unstamped);
  const targets = orderedTargets(source, stamped);
  let firstMeta: BundleMeta | undefined = undefined;
  let matchedMeta: BundleMeta | undefined = undefined;
  for (const target of targets) {
    const [out, meta] = bundle(source, target);
    if (firstMeta === undefined) firstMeta = meta;
    if (out === source) {
      matchedMeta = meta;
      break;
    }
  }
  const activeMeta = matchedMeta ?? firstMeta;
  const chartFragment = isChartFragment(source);
  const resolvedProfile: InteractionProfile =
    activeMeta?.uiInteractive === "app"
      ? "app"
      : activeMeta?.uiInteractive === "viz" ||
          (chartFragment && source.includes('data-pb-chart="1"'))
        ? "viz"
        : "static";
  const trusted = options?.trustedVizDigests ?? TRUSTED_VIZ_DIGESTS;
  const parser = new SafetyParser(
    resolvedProfile,
    trusted,
    options?.allowExternalAssets === true,
    options?.allowCustomJs === true,
  );
  parser.parse(source);
  parser.finish();
  const errors = parser.errors;
  for (const message of new Set(activeMeta === undefined ? [] : activeMeta.warnings))
    warnings.push(bundlerWarning(message));
  // A chart fragment inherits its host page’s opt-in when inserted.
  if (!features.optedIn && !chartFragment) {
    warnings.push({
      code: "ui-not-opted-in",
      message: "The page has no pressbed-ui meta tag, so it gets no Pressbed UI CSS.",
      fix: 'Add <meta name="pressbed-ui" content="1"> to the head.',
    });
  }
  if (
    matchedMeta?.target === "t3-embed" &&
    features.customCss.some((css) =>
      /:root\b[^{}]*\{[^{}]*--(?:background|foreground|card|muted|border|primary|chart-[1-8])\s*:/iu.test(
        css.replace(CSS_TOKEN_RE, " "),
      ),
    )
  ) {
    warnings.push({
      code: "ui-embed-theme",
      message: "A :root theme overrides the T3 host colors.",
      fix: "Use the inherited color variables in the embedded page.",
    });
  }
  if (stamped && matchedMeta === undefined) {
    warnings.push({
      code: "ui-stale-bundle",
      message: "The Pressbed UI style block is out of date.",
      fix: `Run ${PROG} bundle FILE --in-place.`,
    });
  }
  return {
    ok: errors.length === 0 && warnings.length === 0,
    uiVersion: UI_VERSION,
    optedIn: features.optedIn,
    bundled: stamped,
    slotCount: features.slotCount,
    slots: Object.fromEntries([...features.slots].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
    errors,
    warnings,
  };
};
