/**
 * A standards-based second reading of a page, built on parse5 (the WHATWG tree builder).
 *
 * The CPython-port validator reads a page the way the Python service reads it. A browser builds a
 * tree by the HTML5 rules. This module parses the page that way (scripting off and on, with source
 * locations) and runs the security checks on the tree. Each finding reuses an existing issue code
 * and message, and the validator adds it only when it is new. So this layer can make the verdict
 * stricter. It cannot change a verdict that already rejects a page.
 */
import { parse } from "parse5";
import type { DefaultTreeAdapterMap, ParserError } from "parse5";
import { Predicate } from "effect";
import {
  BLOCKED_TAGS_WITH_FIX,
  EMBED_FIX,
  SECURITY_SENSITIVE_ATTRIBUTES,
  URL_ATTRIBUTES,
  cssHasUnsafeUrl,
  hasUnsafeScheme,
  parseSrcsetUrls,
} from "./html-rules.ts";
import { IssueList } from "./html-validator.ts";
import type { Issue } from "./html-validator.ts";
import type { Pos } from "@pressbed/ui/html-parser";

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

const isElement = (node: Node): node is Element => "tagName" in node;

const NAME_BREAK = /[\s/>="'<]/u;

/** The attribute name that ends at `end`: the duplicate-attribute error points there. */
const nameBefore = (doc: string, end: number): string => {
  let start = end;
  while (start > 0 && !NAME_BREAK.test(doc.charAt(start - 1))) {
    start -= 1;
  }
  return doc.slice(start, end).toLowerCase();
};

const locationOf = (element: Element): Pos | undefined => {
  const location = element.sourceCodeLocation;
  return Predicate.isNullish(location) ? undefined : [location.startLine, location.startCol - 1];
};

const childrenOf = (node: Node): ReadonlyArray<Node> => {
  const own = "childNodes" in node ? node.childNodes : [];
  const content = "content" in node ? node.content.childNodes : [];
  return [...content, ...own];
};

const textOf = (element: Element): string =>
  element.childNodes.map((child) => ("value" in child ? child.value : "")).join("");

const inspectElement = (element: Element, issues: IssueList): void => {
  const tag = element.tagName.toLowerCase();
  const pos = locationOf(element);
  const attrs = new Map(
    element.attrs.map((attr) => [
      `${attr.prefix === undefined || attr.prefix === "" ? "" : `${attr.prefix}:`}${attr.name}`.toLowerCase(),
      attr.value,
    ]),
  );
  const blockedFix = BLOCKED_TAGS_WITH_FIX.get(tag);
  if (Predicate.isNotUndefined(blockedFix)) {
    issues.error("blocked-tag", `Blocked "${tag}" tag.`, { fix: blockedFix, pos });
  }
  if (tag === "script" && ["src", "href", "xlink:href"].some((name) => attrs.has(name))) {
    issues.error("external-script", "External script sources are not allowed.", {
      fix: "Inline the code in a script block.",
      pos,
    });
  }
  if (attrs.has("srcdoc")) {
    issues.error("srcdoc", 'Blocked "srcdoc" attribute.', { fix: EMBED_FIX, pos });
  }
  if (tag === "meta" && attrs.get("http-equiv")?.trim().toLowerCase() === "refresh") {
    issues.error("meta-refresh", "Blocked meta refresh tag found.", {
      fix: "Use a normal link.",
      pos,
    });
  }
  if (
    cssHasUnsafeUrl(attrs.get("style") ?? "") ||
    (tag === "style" && cssHasUnsafeUrl(textOf(element)))
  ) {
    issues.error("unsafe-css", "Blocked unsafe CSS URL found.", { pos });
  }
  for (const [name, value] of attrs) {
    if (URL_ATTRIBUTES.has(name) && hasUnsafeScheme(value)) {
      issues.error("unsafe-url", `Blocked unsafe URL in "${name}" attribute.`, {
        fix: "Use an https link, or an event listener in a script block.",
        pos,
      });
    }
    if (
      (name === "srcset" || name === "imagesrcset") &&
      parseSrcsetUrls(value).some(hasUnsafeScheme)
    ) {
      issues.error("unsafe-url", `Blocked unsafe URL in "${name}" attribute.`, {
        fix: "Use an https link, or an event listener in a script block.",
        pos,
      });
    }
  }
};

const readOnce = (doc: string, scriptingEnabled: boolean, issues: IssueList): void => {
  const parseErrors: Array<ParserError> = [];
  const tree = parse(doc, {
    scriptingEnabled,
    sourceCodeLocationInfo: true,
    onParseError: (error) => parseErrors.push(error),
  });
  for (const error of parseErrors) {
    if (
      error.code === "duplicate-attribute" &&
      SECURITY_SENSITIVE_ATTRIBUTES.has(nameBefore(doc, error.startOffset))
    ) {
      issues.error("duplicate-attr", "Blocked duplicate security-sensitive attribute found.", {
        pos: [error.startLine, error.startCol - 1],
      });
    }
  }
  const stack: Array<Node> = [tree];
  while (stack.length > 0) {
    const node = stack.pop();
    if (Predicate.isUndefined(node)) {
      break;
    }
    if (isElement(node)) {
      inspectElement(node, issues);
    }
    // A loop, not a spread: a flat page with ~130k children would overflow the call stack.
    for (const child of childrenOf(node)) {
      stack.push(child);
    }
  }
};

/** Read the page with the WHATWG tree builder, scripting off and on. Errors only. */
export const parse5Reading = (doc: string): ReadonlyArray<Issue> => {
  const issues = new IssueList();
  readOnce(doc, false, issues);
  readOnce(doc, true, issues);
  return issues.items();
};
