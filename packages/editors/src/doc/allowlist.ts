/// <reference lib="dom" />
/** Shared tag-renaming, attribute copying and walking for the document allowlist sanitizers. */

export const SWAP: Readonly<Record<string, string>> = {
  STRONG: "B",
  EM: "I",
  STRIKE: "S",
  DEL: "S",
  H4: "H3",
  H5: "H3",
  H6: "H3",
};

export const SAFE_HREF = /^(https?|mailto):/iu;
const NUMERIC_OR_DONE = /^(\d*|done)$/u;

/** The tag that a saved element becomes, before the caller's keep and style rules. */
export const swappedTag = (element: Element, block: string): string => {
  const swapped = SWAP[element.tagName] ?? element.tagName;
  return swapped === "DIV" && element.querySelector(block) === null ? "P" : swapped;
};

/** True when an anchor has an address a document may keep. */
export const safeHref = (element: Element): boolean =>
  SAFE_HREF.test((element.getAttribute("href") ?? "").trim());

/** Copy the attributes a kept element keeps: safe href and the numeric table/todo attributes. */
export const copyCommonAttrs = (from: Element, to: Element, tag: string): void => {
  if (tag === "A") {
    to.setAttribute("href", (from.getAttribute("href") ?? "").trim());
  }
  for (const name of ["colspan", "rowspan", "data-todo"]) {
    const value = from.getAttribute(name);
    if (value !== null && NUMERIC_OR_DONE.test(value)) {
      to.setAttribute(name, value);
    }
  }
};

export interface WalkRules {
  readonly drop: RegExp;
  /** Rebuild a kept element. `undefined` removes it, and its contents with it. */
  readonly rebuild: (child: Element, tag: string) => Element | undefined;
  /** The tag that an element becomes. An empty string unwraps it. */
  readonly tagFor: (element: Element, parent: Element) => string;
  /** Handle an element before the drop rule; `true` means it was handled. */
  readonly special?: (child: Element) => boolean;
}

/** Walk a parsed body and apply an allowlist's rules in place. */
export const walkAllowlist = (node: Element, rules: WalkRules): Element => {
  // A snapshot: the loop removes and replaces children as it goes.
  for (const child of Array.from(node.childNodes)) {
    if (child.nodeType !== 1 && child.nodeType !== 3) {
      child.remove();
      continue;
    }
    if (!(child instanceof Element)) {
      continue;
    }
    if (rules.special?.(child) === true) {
      continue;
    }
    if (rules.drop.test(child.tagName)) {
      child.remove();
      continue;
    }
    walkAllowlist(child, rules);
    const tag = rules.tagFor(child, node);
    if (tag === "") {
      child.replaceWith(...child.childNodes);
      continue;
    }
    const clean = rules.rebuild(child, tag);
    if (clean === undefined) {
      child.remove();
    } else {
      child.replaceWith(clean);
    }
  }
  return node;
};
