/**
 * Offline page check: unsafe markup is an error; lint, bundler warnings, and stale stamps are warnings.
 */
import { META_KEYS, TARGETS, UI_VERSION, Parser, bundle, scan, stripStamp } from "./bundler.ts";
import { lint } from "./lint.ts";
import type { LintIssue } from "./lint.ts";

export const PROG = "pressbed-ui";

const JS_URL_RE = /^(?:javascript|vbscript):/iu;
// Browsers drop control characters and spaces from a URL scheme, so java&#9;script: still runs.
// C0 controls and space: every code point below `!`.
const URL_JUNK_RE = /[^!-\u{10FFFF}]+/gu;
const URL_ATTRS: ReadonlyArray<string> = ["href", "src", "action", "formaction", "xlink:href"];

/** Find script, form, event handler, and javascript: URL use in real markup. */
class SafetyParser extends Parser {
  readonly errors: Array<LintIssue> = [];

  private add(code: string, message: string, fix: string): void {
    this.errors.push({ code, message, fix, line: this.getpos()[0] });
  }

  protected override start(
    tag: string,
    attrs: ReadonlyMap<string, string>,
    _closed: boolean,
  ): void {
    if (tag === "script")
      this.add(
        "ui-script",
        "The page has a script element.",
        "Remove it. Pressbed UI needs no JavaScript.",
      );
    else if (tag === "form")
      this.add(
        "ui-form",
        "The page has a form element.",
        "Remove it. Use native inputs without a form.",
      );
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

/** Return the verify report for one page: errors, warnings, and the scanned features. */
export const verifyHtml = (source: string): VerifyReport => {
  const parser = new SafetyParser();
  parser.parse(source);
  const errors = parser.errors;
  const warnings: Array<LintIssue> = lint(source).map((item) => ({ ...item }));
  // stripStamp parses the page, so a stamp in a comment or a code sample does not count.
  const unstamped = stripStamp(source);
  const stamped = unstamped !== source;
  const features = scan(unstamped);
  const targets = stamped ? TARGETS : TARGETS.slice(0, 1);
  const outputs = targets.map((target) => bundle(source, target));
  // The bundler checks the meta tag and the root attributes, so its warnings cover more than scan.
  const first = outputs[0];
  for (const message of new Set(first === undefined ? [] : first[1].warnings))
    warnings.push(bundlerWarning(message));
  if (!features.optedIn) {
    warnings.push({
      code: "ui-not-opted-in",
      message: "The page has no pressbed-ui meta tag, so it gets no Pressbed UI CSS.",
      fix: 'Add <meta name="pressbed-ui" content="1"> to the head.',
    });
  }
  if (stamped && !outputs.some(([out]) => out === source)) {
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
