/**
 * Turn source files into the pages of a share.
 *
 * `prepareSources` renders Markdown and text through the Pressbed themes, stamps Pigment UI into
 * opted-in pages, and checks every page with the Pressbed HTML validator, so a public share obeys
 * the same safety rules as a private draft.
 *
 * `neutralizeLinks` is for Mode 1 (E2EE) only. The page runs in an opaque, sandboxed `srcdoc`
 * frame, so a link cannot navigate. It rewrites in-page `#id` links to `about:srcdoc#id`, lifts
 * external links out of the HTML into the encrypted archive, and removes every other `href`.
 */
import { Array as Arr, Effect, Order, Predicate } from "effect";
import { parse } from "parse5";
import type { DefaultTreeAdapterMap, Token } from "parse5";
import { MAX_PAGES_PER_UPLOAD, validateHtmlDetailed } from "@pressbed/core/html-validator";
import { pagePathProblem } from "@pressbed/core/schemas";
import { render } from "@pressbed/themes/render";
import { bundle, isOptedIn } from "@pressbed/ui/bundler";
import { PrepError } from "./schema.ts";
import type { ExternalLink } from "./schema.ts";

export interface SourcePage {
  /** A relative path such as `index.html` or `notes/a.md`. */
  readonly path: string;
  readonly content: string;
}

export interface PrepOptions {
  readonly entry?: string | undefined;
  readonly theme?: string | undefined;
  /** Use this title in place of the first page title, such as the title of a server draft. */
  readonly titleOverride?: string | undefined;
}

export interface PreparedDoc {
  readonly entry: string;
  readonly pages: Readonly<Record<string, string>>;
  readonly externalLinks: ReadonlyArray<ExternalLink>;
  readonly title: string;
}

const prepFail = (message: string) => new PrepError({ message });

const extensionOf = (path: string): string => {
  const dot = path.lastIndexOf(".");
  return dot === -1 ? "" : path.slice(dot).toLowerCase();
};

const htmlPathOf = (path: string): string =>
  `${path.slice(0, path.length - extensionOf(path).length)}.html`;

/** How each source extension renders. `html` passes through as it is. */
const SOURCE_FORMATS = new Map<string, "html" | "markdown" | "text">([
  [".html", "html"],
  [".htm", "html"],
  [".md", "markdown"],
  [".markdown", "markdown"],
  [".txt", "text"],
]);

const renderPage = (
  source: SourcePage,
  theme: string | undefined,
): Effect.Effect<string, PrepError> => {
  const format = SOURCE_FORMATS.get(extensionOf(source.path));
  if (format === undefined) {
    return Effect.fail(prepFail(`${source.path} is not HTML, Markdown or text.`));
  }
  if (format === "html") return Effect.succeed(source.content);
  return render(source.content, { format, filename: source.path, theme }).pipe(
    Effect.map((rendered) => rendered.doc),
    Effect.mapError((failure) => prepFail(`Could not render ${source.path}: ${failure.message}`)),
  );
};

const byPath = Order.mapInput(Order.String, (source: SourcePage) => source.path);

export const prepareSources = (
  sources: ReadonlyArray<SourcePage>,
  options: PrepOptions = {},
): Effect.Effect<PreparedDoc, PrepError> =>
  Effect.gen(function* () {
    if (sources.length === 0) return yield* prepFail("There is nothing to publish.");
    if (sources.length > MAX_PAGES_PER_UPLOAD) {
      return yield* prepFail(`A share holds at most ${MAX_PAGES_PER_UPLOAD} pages.`);
    }
    const pages: Record<string, string> = {};
    const titles: Array<string | null> = [];
    for (const source of Arr.sort(sources, byPath)) {
      const path = htmlPathOf(source.path);
      const problem = pagePathProblem(path);
      if (problem !== undefined) return yield* prepFail(problem);
      if (path in pages) return yield* prepFail(`Two sources become the page ${path}.`);
      const rendered = yield* renderPage(source, options.theme);
      const doc = isOptedIn(rendered) ? bundle(rendered, "standalone")[0] : rendered;
      const verdict = validateHtmlDetailed(doc);
      if (!verdict.ok) {
        return yield* prepFail(`${path} failed validation: ${verdict.errors.join(" ")}`);
      }
      pages[path] = doc;
      titles.push(verdict.title);
    }
    const names = Object.keys(pages);
    const requested = options.entry === undefined ? undefined : htmlPathOf(options.entry);
    const entry = requested ?? (names.includes("index.html") ? "index.html" : (names[0] ?? ""));
    if (!(entry in pages)) return yield* prepFail(`The entry page ${entry} is not in the share.`);
    // The override, else the first page title, else the entry path.
    const title = [options.titleOverride?.trim(), ...titles].find(Predicate.isTruthy) ?? entry;
    return { entry, pages, externalLinks: [], title };
  });

// --- Shared edit plumbing ---------------------------------------------------------------------

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

const isElement = (node: Node): node is Element => "tagName" in node;

const childrenOf = (node: Node): ReadonlyArray<Node> => {
  const own = "childNodes" in node ? node.childNodes : [];
  const content = "content" in node ? node.content.childNodes : [];
  return [...content, ...own];
};

const textOf = (node: Node): string =>
  childrenOf(node)
    .map((child) => ("value" in child && !isElement(child) ? child.value : textOf(child)))
    .join("");

const attrValue = (node: Element, name: string): string | undefined =>
  node.attrs.find((attr) => attr.name === name)?.value;

const LINK_TAGS = new Set(["a", "area"]);
const LISTED_SCHEME_RE = /^(?:https?:|mailto:|tel:)/iu;
const FRAGMENT_RE = /^#[^\s"'<>]+$/u;
const MAX_LABEL = 160;

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

const editAt = (location: Token.Location, text: string): Edit => ({
  start: location.startOffset,
  end: location.endOffset,
  text,
});

/** Parse `html`, let `collect` list the edits, and apply them from the end backwards. */
const rewriteHtml = (html: string, collect: (document: Node, edits: Edit[]) => void): string => {
  const edits: Edit[] = [];
  collect(parse(html, { sourceCodeLocationInfo: true }), edits);
  let out = html;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return out;
};

const attrEscape = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

const labelOf = (element: Element, href: string): string => {
  const text = textOf(element).replace(/\s+/gu, " ").trim();
  return (text === "" ? href : text).slice(0, MAX_LABEL);
};

/**
 * Every link attribute of an `<a>` or `<area>`: `href`, and `xlink:href` on an SVG `<a>`. Parse5
 * gives the second the name `href` and the prefix `xlink`. Each `name` is as written in the
 * source and each `value` is trimmed. The plain one comes first, because a browser reads `href`
 * before `xlink:href`.
 */
const hrefAttrsOf = (node: Element) =>
  node.attrs
    .filter((attr) => attr.name === "href")
    .flatMap((attr) => {
      const name = attr.prefix ? `${attr.prefix}:href` : "href";
      const location = node.sourceCodeLocation?.attrs?.[name];
      return location === undefined ? [] : [{ name, value: attr.value.trim(), location }];
    })
    .sort((a, b) => Number(b.name === "href") - Number(a.name === "href"));

// --- Mode 1 link handling ---------------------------------------------------------------------

const collectEdits = (node: Node, links: Map<string, ExternalLink>, edits: Edit[]): void => {
  if (isElement(node) && LINK_TAGS.has(node.tagName)) {
    let extracted = false;
    for (const { name, value, location } of hrefAttrsOf(node)) {
      if (FRAGMENT_RE.test(value)) {
        edits.push(editAt(location, `${name}="about:srcdoc${attrEscape(value)}"`));
      } else if (LISTED_SCHEME_RE.test(value) && !extracted) {
        extracted = true;
        if (!links.has(value)) links.set(value, { label: labelOf(node, value), href: value });
        edits.push(editAt(location, `data-pb-ext="${[...links.keys()].indexOf(value)}"`));
      } else {
        edits.push(editAt(location, ""));
      }
    }
  }
  for (const child of childrenOf(node)) collectEdits(child, links, edits);
};

/** Apply the Mode 1 link rules to every page. The input is not changed. */
export const neutralizeLinks = (doc: PreparedDoc): PreparedDoc => {
  // External links are shared across pages.
  const links = new Map<string, ExternalLink>(doc.externalLinks.map((link) => [link.href, link]));
  const pages: Record<string, string> = {};
  for (const path of Object.keys(doc.pages).sort()) {
    pages[path] = rewriteHtml(doc.pages[path] ?? "", (document, edits) =>
      collectEdits(document, links, edits),
    );
  }
  return { ...doc, pages, externalLinks: [...links.values()] };
};

// --- Mode 2 page handling ---------------------------------------------------------------------

/** The private Pressbed chrome: the top bar a draft reader gets. A public page never carries it. */
const CHROME_TAGS = new Set(["tailplan-bar", "pressbed-bar"]);
const EXECUTABLE_TYPES = new Set(["", "text/javascript", "application/javascript", "module"]);
const EVENT_ATTR_RE = /^on[a-z]+$/iu;
/** A value that is never an internal page link: empty, query or fragment only, `//host`, or a scheme. */
const NOT_INTERNAL_RE = /^(?:$|[?#]|\/\/|[a-z][a-z0-9+.-]*:)/iu;

export interface PublicPrepNote {
  readonly page: string;
  readonly what: "chrome" | "script" | "event-handler";
}

export interface PublicPrepResult {
  readonly pages: Readonly<Record<string, string>>;
  /** The bundle path of each source page. The entry page is always `index.html`. */
  readonly outputPaths: Readonly<Record<string, string>>;
  /** Output paths (e.g. `index.html`) that retain executable inline scripts. */
  readonly scriptedPages: ReadonlySet<string>;
  /** Allowed clean relative navigation targets per scripted output path. */
  readonly allowedNavs: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly notes: ReadonlyArray<PublicPrepNote>;
}

/** The clean URL of a bundle path, relative to the bundle root: `a/b.html` is `a/b`, `a/index.html` is `a/`. */
const cleanUrlOf = (outPath: string): string => {
  const suffix = /(?:^|\/)index\.html$/u.test(outPath) ? "index.html" : ".html";
  return outPath.slice(0, outPath.length - suffix.length);
};

const dirOf = (path: string): string => path.slice(0, Math.max(path.lastIndexOf("/"), 0));

const segments = (path: string): string[] => path.split("/").filter((part) => part !== "");

const normalizeJoin = (dir: string, relative: string): string | undefined => {
  const parts = segments(dir);
  for (const part of segments(relative)) {
    if (part !== "..") {
      if (part !== ".") parts.push(part);
    } else if (parts.pop() === undefined) return undefined;
  }
  return parts.join("/");
};

/** The shortest relative URL from the folder `fromDir` to the clean URL `target`. */
const relativeUrl = (fromDir: string, target: string): string => {
  const from = segments(fromDir);
  const to = segments(target);
  let common = 0;
  while (common < from.length && from[common] === to[common]) common += 1;
  const joined = [...from.slice(common).map(() => ".."), ...to.slice(common)].join("/");
  if (joined === "") return "./";
  // A folder target (`""` or `a/`) keeps its trailing slash.
  return /(?:^|\/)$/u.test(target) ? `${joined}/` : joined;
};

/** An internal `.html` link as an extensionless clean URL. Other links stay as they are. */
const rewriteInternal = (
  value: string,
  page: string,
  outputs: Readonly<Record<string, string>>,
): string | undefined => {
  if (NOT_INTERNAL_RE.test(value)) return undefined;
  const cut = value.search(/[?#]|$/u);
  const pathPart = value.slice(0, cut);
  const resolved = normalizeJoin(dirOf(page), pathPart);
  if (resolved === undefined) return undefined;
  const key = pathPart.endsWith("/") ? `${resolved}/index.html`.replace(/^\//u, "") : resolved;
  const target = [key, `${key}.html`, `${key}/index.html`]
    .map((candidate) => outputs[candidate])
    .find(Predicate.isNotUndefined);
  if (target === undefined) return undefined;
  return relativeUrl(dirOf(outputs[page] ?? page), cleanUrlOf(target)) + value.slice(cut);
};

interface PublicEditCtx {
  readonly html: string;
  readonly page: string;
  readonly outputs: Readonly<Record<string, string>>;
  readonly keepScripts: boolean;
  readonly edits: Edit[];
  readonly notes: PublicPrepNote[];
  readonly navs: Set<string>;
}

const removeAs = (ctx: PublicEditCtx, location: Token.Location, what: PublicPrepNote["what"]) => {
  ctx.edits.push(editAt(location, ""));
  ctx.notes.push({ page: ctx.page, what });
};

/** Why a whole element leaves a public page, or `undefined` when it stays. */
const removedAs = (node: Element, keepScripts: boolean): PublicPrepNote["what"] | undefined => {
  if (CHROME_TAGS.has(node.tagName)) return "chrome";
  if (node.tagName !== "script") return undefined;
  const type = (attrValue(node, "type") ?? "").trim().toLowerCase();
  const executable = !keepScripts && EXECUTABLE_TYPES.has(type);
  return attrValue(node, "src") !== undefined || executable ? "script" : undefined;
};

/** What an external link needs: a `_blank` target and `noopener noreferrer`. `undefined` is fine. */
const BLANK_TARGET_FIXES: ReadonlyArray<
  readonly [string, (value: string | undefined) => string | undefined]
> = [
  ["target", (value) => (value?.trim().toLowerCase() === "_blank" ? undefined : "_blank")],
  [
    "rel",
    (value) => {
      const tokens = (value ?? "").split(/\s+/u).filter((token) => token !== "");
      const lower = new Set(tokens.map((token) => token.toLowerCase()));
      const missing = ["noopener", "noreferrer"].filter((token) => !lower.has(token));
      return missing.length === 0 ? undefined : [...tokens, ...missing].join(" ");
    },
  ],
];

const ensureBlankTarget = (node: Element, ctx: PublicEditCtx): void => {
  const where = node.sourceCodeLocation;
  const startTag = where?.startTag;
  if (startTag === undefined) return;
  const extra: string[] = [];
  for (const [name, fix] of BLANK_TARGET_FIXES) {
    const current = attrValue(node, name);
    const fixed = fix(current);
    if (fixed === undefined) continue;
    const text = `${name}="${attrEscape(fixed)}"`;
    const location = where?.attrs?.[name];
    if (current === undefined) extra.push(text);
    else if (location !== undefined) ctx.edits.push(editAt(location, text));
  }
  if (extra.length === 0) return;
  const selfClosing = ctx.html.slice(startTag.startOffset, startTag.endOffset).endsWith("/>");
  const closeAt = startTag.endOffset - (selfClosing ? 2 : 1);
  ctx.edits.push({ start: closeAt, end: closeAt, text: ` ${extra.join(" ")}` });
};

const publicLinkEdits = (node: Element, ctx: PublicEditCtx): void => {
  const hrefs = hrefAttrsOf(node);
  // With scripts kept, the first internal link also names its target for the sandbox runner.
  let navPending = ctx.keepScripts;
  for (const { name, value, location } of hrefs) {
    const rewritten = rewriteInternal(value, ctx.page, ctx.outputs);
    if (rewritten === undefined) continue;
    const escaped = attrEscape(rewritten);
    const navAttr = navPending ? ` data-pb-nav="${escaped}"` : "";
    if (navPending) ctx.navs.add(rewritten);
    navPending = false;
    ctx.edits.push(editAt(location, `${name}="${escaped}"${navAttr}`));
  }
  if (ctx.keepScripts && hrefs.some((href) => LISTED_SCHEME_RE.test(href.value))) {
    ensureBlankTarget(node, ctx);
  }
};

const publicEdits = (node: Node, ctx: PublicEditCtx): void => {
  if (isElement(node)) {
    const where = node.sourceCodeLocation ?? undefined;
    const removed = removedAs(node, ctx.keepScripts);
    if (removed !== undefined && where !== undefined) return removeAs(ctx, where, removed);
    const handlers = ctx.keepScripts ? [] : node.attrs.filter((a) => EVENT_ATTR_RE.test(a.name));
    for (const attr of handlers) {
      const location = where?.attrs?.[attr.name];
      if (location !== undefined) removeAs(ctx, location, "event-handler");
    }
    if (LINK_TAGS.has(node.tagName)) publicLinkEdits(node, ctx);
  }
  for (const child of childrenOf(node)) publicEdits(child, ctx);
};

/**
 * Prepare the pages of a Mode 2 (true public) share. Each page loses the private Pressbed chrome
 * and external scripts, and its internal `.html` links become extensionless clean URLs. When
 * `preserveScripts` is false (default), executable inline scripts and `on*` handlers are stripped.
 * When `preserveScripts` is true, validated inline scripts stay so the bundle can wrap them in
 * the cross-origin sandbox shell. The entry page moves to `index.html`.
 */
export const preparePublicPages = (
  doc: PreparedDoc,
  options: { readonly preserveScripts?: boolean | undefined } = {},
): Effect.Effect<PublicPrepResult, PrepError> =>
  Effect.gen(function* () {
    if (doc.entry !== "index.html" && "index.html" in doc.pages) {
      return yield* prepFail(
        "A page named index.html and a different entry page cannot share one bundle.",
      );
    }
    const outputs: Record<string, string> = {};
    for (const path of Object.keys(doc.pages))
      outputs[path] = path === doc.entry ? "index.html" : path;
    const pages: Record<string, string> = {};
    const notes: PublicPrepNote[] = [];
    const scriptedPages = new Set<string>();
    const allowedNavs: Record<string, ReadonlyArray<string>> = {};
    for (const page of Object.keys(doc.pages).sort()) {
      const html = doc.pages[page] ?? "";
      const keepScripts = options.preserveScripts === true && validateHtmlDetailed(html).hasScripts;
      const navs = new Set<string>();
      const out = rewriteHtml(html, (document, edits) =>
        publicEdits(document, { html, page, outputs, keepScripts, edits, notes, navs }),
      );
      const verdict = validateHtmlDetailed(out);
      if (!verdict.ok)
        return yield* prepFail(
          `${page} failed validation after cleaning: ${verdict.errors.join(" ")}`,
        );
      const outPath = outputs[page] ?? page;
      pages[outPath] = out;
      if (keepScripts && verdict.hasScripts) {
        scriptedPages.add(outPath);
        allowedNavs[outPath] = [...navs].sort();
      }
    }
    return { pages, outputPaths: outputs, scriptedPages, allowedNavs, notes };
  });

/** The clean URL path of a bundle page, such as `a/b` for `a/b.html`. Exported for the CLI output. */
export const cleanPathOf = cleanUrlOf;
