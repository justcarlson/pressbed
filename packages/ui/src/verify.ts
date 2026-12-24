/* oxlint-disable executor/no-json-parse,executor/no-try-catch-or-throw -- verify validates inline data JSON and reports parse failures */
/**
 * Offline page check: unsafe markup is an error; lint, bundler warnings, and stale stamps are warnings.
 */
import { parseFragment } from "parse5";
import { createHash } from "node:crypto";
import {
  CSS_TOKEN_RE,
  META_KEYS,
  TARGETS,
  UI_VERSION,
  Parser,
  bundle,
  scan,
  stripStamp,
} from "./bundler.ts";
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
]);

export interface VerifyOptions {
  /** Independently trusted runtime SHA-256 digests accepted in `interactive=viz` mode. */
  readonly trustedVizDigests?: ReadonlySet<string> | undefined;
}

type Profile = "static" | "viz";
type ScriptRecord = {
  readonly attrs: ReadonlyMap<string, string>;
  readonly line: number;
  readonly insideViz: boolean;
  readonly errorIndex: number;
  body: string;
};

const JS_URL_RE = /^(?:javascript|vbscript):/iu;
// Browsers drop control characters and spaces from a URL scheme, so java&#9;script: still runs.
// C0 controls and space: every code point below `!`.
const URL_JUNK_RE = /[^!-\u{10FFFF}]+/gu;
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

const scriptElementIssue = (line: number): LintIssue => ({
  code: "ui-script",
  message: "The page has a script element.",
  fix: "Remove it. Pressbed UI needs no JavaScript.",
  line,
});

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

/** Find script, form, event handler, and javascript: URL use in real markup. */
class SafetyParser extends Parser {
  readonly errors: Array<LintIssue> = [];
  private readonly profile: Profile;
  private readonly trustedDigests: ReadonlySet<string>;
  private readonly figureStack: Array<boolean> = [];
  private openScript: ScriptRecord | undefined = undefined;
  private bundleCount = 0;

  constructor(profile: Profile, trustedDigests: ReadonlySet<string>) {
    super();
    this.profile = profile;
    this.trustedDigests = trustedDigests;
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
      insideViz: this.figureStack.some((isViz) => isViz),
      errorIndex,
      body: "",
    };
  }

  private bundleIssues(
    attrs: ReadonlyMap<string, string>,
    body: string,
    line: number,
  ): Array<LintIssue> {
    this.bundleCount += 1;
    if (this.bundleCount > 1) {
      return [
        issueAt(
          "ui-viz-multiple-bundles",
          "The page has more than one viz bundle.",
          "Keep one data-pb-viz-bundle script.",
          line,
        ),
      ];
    }
    const issues: Array<LintIssue> = [];
    const expected = attrs.get("data-pb-viz-sha256");
    const hash = createHash("sha256").update(body, "utf8").digest("hex");
    if (expected === undefined || !SHA256_RE.test(expected) || expected !== hash) {
      issues.push(
        issueAt(
          "ui-viz-bundle-hash",
          "The viz bundle hash does not match.",
          "Rebuild the bundle so data-pb-viz-sha256 matches the script.",
          line,
        ),
      );
    } else if (!this.trustedDigests.has(hash)) {
      issues.push(
        issueAt(
          "ui-viz-bundle-untrusted",
          "The viz bundle digest is not in the trusted runtime manifest.",
          "Use a certified Pressbed viz runtime bundle or pass its independently verified digest.",
          line,
        ),
      );
    }
    if (UNSAFE_RUNTIME_RES.some((pattern) => pattern.test(body))) {
      issues.push(
        issueAt(
          "ui-viz-unsafe-runtime",
          "The viz bundle uses a forbidden runtime API.",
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
    if (isData) {
      if (!record.insideViz) return [scriptElementIssue(record.line)];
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
    const isBundle =
      !hasSrc &&
      attrs.has("data-pb-viz-bundle") &&
      keys.every((key) => key === "data-pb-viz-bundle" || key === "data-pb-viz-sha256");
    if (isBundle) return this.bundleIssues(attrs, record.body, record.line);
    return [scriptElementIssue(record.line)];
  }

  private finishScript(record: ScriptRecord): void {
    const issues = this.classifyScript(record);
    this.errors.splice(record.errorIndex, 1, ...issues);
  }

  finish(): void {
    if (this.openScript !== undefined) {
      const record = this.openScript;
      this.openScript = undefined;
      this.finishScript(record);
    }
  }

  protected override start(tag: string, attrs: ReadonlyMap<string, string>, closed: boolean): void {
    if (tag === "figure" && !closed) {
      this.figureStack.push(attrs.get("data-slot") === "viz");
    }
    if (tag === "script" && this.profile === "viz") {
      this.startScript(attrs);
    } else if (tag === "script") {
      this.add(
        "ui-script",
        "The page has a script element.",
        "Remove it. Pressbed UI needs no JavaScript.",
      );
    } else if (tag === "form") {
      this.add(
        "ui-form",
        "The page has a form element.",
        "Remove it. Use native inputs without a form.",
      );
    }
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
    if (tag === "figure") this.figureStack.pop();
    if (tag === "script" && this.openScript !== undefined) {
      const record = this.openScript;
      this.openScript = undefined;
      this.finishScript(record);
    }
  }

  protected override data(data: string): void {
    if (this.openScript !== undefined) this.openScript.body += data;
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
  return { code: "ui-attribute", message, fix: `Run "${PROG} tokens" for the valid values.` };
};

const isChartFragment = (source: string) => {
  const fragment = source.trim();
  if (!fragment.startsWith('<figure data-slot="viz" data-viz-tier="2"')) return false;
  const { childNodes } = parseFragment(fragment);
  return childNodes.length === 1 && childNodes[0]?.nodeName === "figure";
};

/** Return the verify report for one page: errors, warnings, and the scanned features. */
export const verifyHtml = (source: string, options?: VerifyOptions): VerifyReport => {
  const warnings: Array<LintIssue> = lint(source).map((item) => ({ ...item }));
  // stripStamp parses the page, so a stamp in a comment or a code sample does not count.
  const unstamped = stripStamp(source);
  const stamped = unstamped !== source;
  const features = scan(unstamped);
  const targets = stamped ? TARGETS : TARGETS.slice(0, 1);
  const outputs = targets.map((target) => bundle(source, target));
  // The bundler checks the meta tag and the root attributes, so its warnings cover more than scan.
  const first = outputs[0];
  const chartFragment = isChartFragment(source);
  const resolvedProfile: Profile =
    first?.[1].uiInteractive === "viz" || (chartFragment && source.includes('data-pb-chart="1"'))
      ? "viz"
      : "static";
  const trusted = options?.trustedVizDigests ?? TRUSTED_VIZ_DIGESTS;
  const parser = new SafetyParser(resolvedProfile, trusted);
  parser.parse(source);
  parser.finish();
  const errors = parser.errors;
  for (const message of new Set(first === undefined ? [] : first[1].warnings))
    warnings.push(bundlerWarning(message));
  // A chart fragment inherits its host page’s opt-in when inserted.
  if (!features.optedIn && !chartFragment) {
    warnings.push({
      code: "ui-not-opted-in",
      message: "The page has no pressbed-ui meta tag, so it gets no Pressbed UI CSS.",
      fix: 'Add <meta name="pressbed-ui" content="1"> to the head.',
    });
  }
  const matched = outputs.find(([out]) => out === source);
  if (
    matched?.[1].target === "t3-embed" &&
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
  if (stamped && matched === undefined) {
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
