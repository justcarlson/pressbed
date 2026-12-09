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
import { Effect } from "effect";
import { parse } from "parse5";
import type { DefaultTreeAdapterMap } from "parse5";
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

const htmlPathOf = (path: string): string => {
  const ext = extensionOf(path);
  return ext === "" ? `${path}.html` : `${path.slice(0, path.length - ext.length)}.html`;
};

const renderPage = (
  source: SourcePage,
  theme: string | undefined,
): Effect.Effect<string, PrepError> => {
  const ext = extensionOf(source.path);
  if (ext === ".html" || ext === ".htm") return Effect.succeed(source.content);
  if (ext === ".md" || ext === ".markdown" || ext === ".txt") {
    return render(source.content, {
      format: ext === ".txt" ? "text" : "markdown",
      filename: source.path,
      theme,
    }).pipe(
      Effect.map((rendered) => rendered.doc),
      Effect.mapError((failure) => prepFail(`Could not render ${source.path}: ${failure.message}`)),
    );
  }
  return Effect.fail(prepFail(`${source.path} is not HTML, Markdown or text.`));
};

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
    let firstTitle = "";
    for (const source of [...sources].sort((a, b) =>
      a.path < b.path ? -1 : a.path > b.path ? 1 : 0,
    )) {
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
      if (firstTitle === "" && verdict.title !== null) firstTitle = verdict.title;
    }
    const names = Object.keys(pages);
    const requested = options.entry === undefined ? undefined : htmlPathOf(options.entry);
    const entry = requested ?? (names.includes("index.html") ? "index.html" : (names[0] ?? ""));
    if (!(entry in pages)) return yield* prepFail(`The entry page ${entry} is not in the share.`);
    const override = options.titleOverride?.trim() ?? "";
    const title = override !== "" ? override : firstTitle === "" ? entry : firstTitle;
    return { entry, pages, externalLinks: [], title };
  });

// --- Mode 1 link handling ---------------------------------------------------------------------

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

const LINK_TAGS = new Set(["a", "area"]);
const LISTED_SCHEME_RE = /^(?:https?:|mailto:|tel:)/iu;
const FRAGMENT_RE = /^#[^\s"'<>]*$/u;
const MAX_LABEL = 160;

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

const attrEscape = (value: string): string =>
  value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

const labelOf = (element: Element, href: string): string => {
  const text = textOf(element).replace(/\s+/gu, " ").trim();
  return (text === "" ? href : text).slice(0, MAX_LABEL);
};

interface HrefAttr {
  /** The name as written in the source: `href` or `xlink:href`. */
  readonly name: string;
  readonly value: string;
  readonly start: number;
  readonly end: number;
}

/**
 * Every link attribute of an `<a>` or `<area>`: `href`, and `xlink:href` on an SVG `<a>`. Parse5
 * gives the second the name `href` and the prefix `xlink`. The plain one comes first, because a
 * browser reads `href` before `xlink:href`.
 */
const hrefAttrsOf = (node: Element): ReadonlyArray<HrefAttr> => {
  const found: HrefAttr[] = [];
  for (const attr of node.attrs) {
    if (attr.name !== "href") continue;
    const name = attr.prefix === undefined || attr.prefix === "" ? "href" : `${attr.prefix}:href`;
    const location = node.sourceCodeLocation?.attrs?.[name];
    if (location === undefined) continue;
    found.push({ name, value: attr.value, start: location.startOffset, end: location.endOffset });
  }
  return found.sort((a, b) => Number(b.name === "href") - Number(a.name === "href"));
};

const collectEdits = (node: Node, links: Map<string, ExternalLink>, edits: Edit[]): void => {
  if (isElement(node) && LINK_TAGS.has(node.tagName)) {
    let extracted = false;
    for (const href of hrefAttrsOf(node)) {
      const value = href.value.trim();
      const span = { start: href.start, end: href.end };
      if (FRAGMENT_RE.test(value) && value.length > 1) {
        edits.push({ ...span, text: `${href.name}="about:srcdoc${attrEscape(value)}"` });
      } else if (LISTED_SCHEME_RE.test(value) && !extracted) {
        extracted = true;
        const known = links.get(value);
        const index = known === undefined ? links.size : [...links.keys()].indexOf(value);
        if (known === undefined) links.set(value, { label: labelOf(node, value), href: value });
        edits.push({ ...span, text: `data-pb-ext="${index}"` });
      } else {
        edits.push({ ...span, text: "" });
      }
    }
  }
  for (const child of childrenOf(node)) collectEdits(child, links, edits);
};

/** Rewrite one page. External links are added to `links`, which is shared across pages. */
const neutralizePage = (html: string, links: Map<string, ExternalLink>): string => {
  const document = parse(html, { sourceCodeLocationInfo: true });
  const edits: Edit[] = [];
  collectEdits(document, links, edits);
  let out = html;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return out;
};

/** Apply the Mode 1 link rules to every page. The input is not changed. */
export const neutralizeLinks = (doc: PreparedDoc): PreparedDoc => {
  const links = new Map<string, ExternalLink>(doc.externalLinks.map((link) => [link.href, link]));
  const pages: Record<string, string> = {};
  for (const path of Object.keys(doc.pages).sort()) {
    pages[path] = neutralizePage(doc.pages[path] ?? "", links);
  }
  return { ...doc, pages, externalLinks: [...links.values()] };
};

// --- Mode 2 page handling ---------------------------------------------------------------------

/** The private Pressbed chrome: the top bar a draft reader gets. A public page never carries it. */
const CHROME_TAGS = new Set(["tailplan-bar", "pressbed-bar"]);
const EXECUTABLE_TYPES = new Set(["", "text/javascript", "application/javascript", "module"]);
const EVENT_ATTR_RE = /^on[a-z]+$/iu;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/iu;

export interface PublicPrepNote {
  readonly page: string;
  readonly what: "chrome" | "script" | "event-handler";
}

export interface PublicPrepOptions {
  /** Keep validated inline scripts so the page can run inside the cross-origin sandbox runner. */
  readonly preserveScripts?: boolean | undefined;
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
  if (outPath === "index.html") return "";
  if (outPath.endsWith("/index.html"))
    return outPath.slice(0, outPath.length - "index.html".length);
  return outPath.slice(0, outPath.length - ".html".length);
};

const dirOf = (path: string): string =>
  path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";

const normalizeJoin = (dir: string, relative: string): string | undefined => {
  const parts = dir === "" ? [] : dir.split("/");
  for (const part of relative.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return undefined;
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/");
};

/** The shortest relative URL from the folder `fromDir` to the clean URL `target`. */
const relativeUrl = (fromDir: string, target: string): string => {
  const from = fromDir === "" ? [] : fromDir.split("/");
  const to = target.split("/");
  const trailing = target === "" || target.endsWith("/");
  const toParts = to.filter((part) => part !== "");
  let common = 0;
  while (common < from.length && common < toParts.length && from[common] === toParts[common])
    common += 1;
  const up = from.slice(common).map(() => "..");
  const down = toParts.slice(common);
  const joined = [...up, ...down].join("/");
  if (joined === "") return "./";
  return trailing ? `${joined}/` : joined;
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

const ensureBlankTarget = (node: Element, ctx: PublicEditCtx): void => {
  const where = node.sourceCodeLocation;
  const startTag = where?.startTag;
  if (startTag === undefined) return;
  const targetAttr = node.attrs.find((a) => a.name === "target");
  const relAttr = node.attrs.find((a) => a.name === "rel");
  const extra: string[] = [];

  if (targetAttr === undefined) {
    extra.push('target="_blank"');
  } else if (targetAttr.value.trim().toLowerCase() !== "_blank") {
    const loc = where?.attrs?.["target"];
    if (loc !== undefined) {
      ctx.edits.push({ start: loc.startOffset, end: loc.endOffset, text: 'target="_blank"' });
    }
  }

  if (relAttr === undefined) {
    extra.push('rel="noopener noreferrer"');
  } else {
    const tokens = relAttr.value.split(/\s+/u).filter((t) => t !== "");
    const lower = new Set(tokens.map((t) => t.toLowerCase()));
    const merged = [...tokens];
    if (!lower.has("noopener")) merged.push("noopener");
    if (!lower.has("noreferrer")) merged.push("noreferrer");
    if (merged.length !== tokens.length) {
      const loc = where?.attrs?.["rel"];
      if (loc !== undefined) {
        ctx.edits.push({
          start: loc.startOffset,
          end: loc.endOffset,
          text: `rel="${attrEscape(merged.join(" "))}"`,
        });
      }
    }
  }

  if (extra.length > 0) {
    const closeAt = ctx.html.slice(startTag.startOffset, startTag.endOffset).endsWith("/>")
      ? startTag.endOffset - 2
      : startTag.endOffset - 1;
    ctx.edits.push({ start: closeAt, end: closeAt, text: ` ${extra.join(" ")}` });
  }
};

const publicEdits = (node: Node, ctx: PublicEditCtx): void => {
  if (isElement(node)) {
    const where = node.sourceCodeLocation ?? undefined;
    if (CHROME_TAGS.has(node.tagName) && where !== undefined) {
      ctx.edits.push({ start: where.startOffset, end: where.endOffset, text: "" });
      ctx.notes.push({ page: ctx.page, what: "chrome" });
      return;
    }
    if (node.tagName === "script" && where !== undefined) {
      const type = (node.attrs.find((attr) => attr.name === "type")?.value ?? "")
        .trim()
        .toLowerCase();
      const external = node.attrs.some((attr) => attr.name === "src");
      if (external || (!ctx.keepScripts && EXECUTABLE_TYPES.has(type))) {
        ctx.edits.push({ start: where.startOffset, end: where.endOffset, text: "" });
        ctx.notes.push({ page: ctx.page, what: "script" });
        return;
      }
    }
    if (!ctx.keepScripts) {
      for (const attr of node.attrs) {
        const location = where?.attrs?.[attr.name];
        if (location !== undefined && EVENT_ATTR_RE.test(attr.name)) {
          ctx.edits.push({ start: location.startOffset, end: location.endOffset, text: "" });
          ctx.notes.push({ page: ctx.page, what: "event-handler" });
        }
      }
    }
    if (LINK_TAGS.has(node.tagName)) {
      let hasExternal = false;
      let addedNav = false;
      for (const href of hrefAttrsOf(node)) {
        const trimmed = href.value.trim();
        const rewritten = rewriteInternal(trimmed, ctx.page, ctx.outputs);
        if (rewritten !== undefined) {
          const escaped = attrEscape(rewritten);
          const navAttr = ctx.keepScripts && !addedNav ? ` data-pb-nav="${escaped}"` : "";
          if (ctx.keepScripts && !addedNav) {
            addedNav = true;
            ctx.navs.add(rewritten);
          }
          ctx.edits.push({
            start: href.start,
            end: href.end,
            text: `${href.name}="${escaped}"${navAttr}`,
          });
        } else if (ctx.keepScripts && LISTED_SCHEME_RE.test(trimmed)) {
          hasExternal = true;
        }
      }
      if (hasExternal) ensureBlankTarget(node, ctx);
    }
  }
  for (const child of childrenOf(node)) publicEdits(child, ctx);
};

/** An internal `.html` link as an extensionless clean URL. Other links stay as they are. */
const rewriteInternal = (
  value: string,
  page: string,
  outputs: Readonly<Record<string, string>>,
): string | undefined => {
  if (value === "" || value.startsWith("#") || value.startsWith("//") || SCHEME_RE.test(value))
    return undefined;
  const cut = value.search(/[?#]/u);
  const pathPart = cut === -1 ? value : value.slice(0, cut);
  const tail = cut === -1 ? "" : value.slice(cut);
  if (pathPart === "") return undefined;
  const resolved = normalizeJoin(dirOf(page), pathPart);
  if (resolved === undefined) return undefined;
  const key = pathPart.endsWith("/") ? `${resolved}/index.html`.replace(/^\//u, "") : resolved;
  const target = outputs[key] ?? outputs[`${key}.html`] ?? outputs[`${key}/index.html`];
  if (target === undefined) return undefined;
  const clean = cleanUrlOf(target);
  const outDir = dirOf(outputs[page] ?? page);
  return relativeUrl(outDir, clean) + tail;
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
  options: PublicPrepOptions = {},
): Effect.Effect<PublicPrepResult, PrepError> =>
  Effect.gen(function* () {
    const outputs: Record<string, string> = {};
    for (const path of Object.keys(doc.pages))
      outputs[path] = path === doc.entry ? "index.html" : path;
    if (doc.entry !== "index.html" && "index.html" in doc.pages) {
      return yield* prepFail(
        "A page named index.html and a different entry page cannot share one bundle.",
      );
    }
    const pages: Record<string, string> = {};
    const notes: PublicPrepNote[] = [];
    const scriptedPages = new Set<string>();
    const allowedNavs: Record<string, ReadonlyArray<string>> = {};
    for (const page of Object.keys(doc.pages).sort()) {
      const html = doc.pages[page] ?? "";
      const keepScripts = options.preserveScripts === true && validateHtmlDetailed(html).hasScripts;
      const edits: Edit[] = [];
      const navs = new Set<string>();
      publicEdits(parse(html, { sourceCodeLocationInfo: true }), {
        html,
        page,
        outputs,
        keepScripts,
        edits,
        notes,
        navs,
      });
      let out = html;
      for (const edit of edits.sort((a, b) => b.start - a.start)) {
        out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
      }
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
