/**
 * Range edits on an HTML page.
 *
 * The page is parsed with parse5 for source offsets only. Every change replaces a byte range of the
 * original text, so the rest of the page stays exactly as the author wrote it.
 */
import { parse } from "parse5";
import type { DefaultTreeAdapterMap } from "parse5";
import { Option } from "effect";
import { resolveRef } from "./paths.ts";

type Node = DefaultTreeAdapterMap["node"];
type Element = DefaultTreeAdapterMap["element"];

export interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

const isElement = (node: Node): node is Element => "tagName" in node;

const collect = (node: Node, into: Array<Element>): void => {
  if (isElement(node)) into.push(node);
  if ("content" in node) {
    for (const child of node.content.childNodes) collect(child, into);
  }
  if ("childNodes" in node) {
    for (const child of node.childNodes) collect(child, into);
  }
};

/** Replace each range, left to right. A range that overlaps an earlier one is dropped. */
export const applyEdits = (source: string, edits: ReadonlyArray<Edit>): string => {
  const ordered = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
  let out = "";
  let at = 0;
  for (const edit of ordered) {
    if (edit.start < at) continue;
    out += source.slice(at, edit.start) + edit.text;
    at = edit.end;
  }
  return out + source.slice(at);
};

export const attrOf = (element: Element, name: string): string | undefined =>
  element.attrs.find((attr) => attr.name === name)?.value;

/** The whole element, start tag to end tag, as a range. */
const rangeOf = (element: Element): readonly [number, number] | undefined => {
  const location = element.sourceCodeLocation;
  return location === undefined || location === null
    ? undefined
    : [location.startOffset, location.endOffset];
};

const MIME: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
};

const decoder = new TextDecoder();

const mimeOf = (path: string): string | undefined =>
  MIME[(path.split(".").pop() ?? "").toLowerCase()];

/** Bytes of a file as a `data:` URI for an image, or `undefined` when the extension is not one. */
const dataUri = (path: string, bytes: Uint8Array): string | undefined => {
  const mime = mimeOf(path);
  return mime === undefined
    ? undefined
    : `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
};

/** The length of `dataUri(path, bytes)`, without building it. 0 when the type has no `data:` form. */
const dataUriSize = (path: string, bytes: Uint8Array): number => {
  const mime = mimeOf(path);
  return mime === undefined
    ? 0
    : `data:${mime};base64,`.length + Math.ceil(bytes.byteLength / 3) * 4;
};

/** A script or style body that cannot close its own element. */
export const escapeScript = (code: string): string =>
  code.replaceAll(/<\/script/giu, "<\\/script").replaceAll("<!--", "<\\!--");
export const escapeStyle = (css: string): string => css.replaceAll(/<\/style/giu, "<\\/style");

export const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/** Escape JSON for a `<script>` body: `<` can never start `</script>` or `<!--`. */
export const embedJson = (value: unknown): string =>
  JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(" ", "\\u2028")
    .replaceAll(" ", "\\u2029");

const INJECTED = /(^|\/)(rt|shot)\.js$/u;

/** The deepest chain of `@import` rules that is followed. */
const MAX_IMPORT_DEPTH = 16;
/** Most `@import` rules followed for one page, whatever their shape. */
const MAX_IMPORT_EXPANSIONS = 256;
/** Most bytes of imported text and `data:` URIs that one page may gather from its stylesheets. */
const MAX_FLATTENED_CSS_BYTES = 2 * 1024 * 1024;

/**
 * What one flatten of a page may still spend, shared by every stylesheet of the page. A cycle-safe
 * walk still follows every distinct path, so a few files that all import each other would grow
 * factorially without it. Once a limit is crossed `exceeded` stays set and the walk stops; the
 * caller must then discard the output.
 */
export interface CssBudget {
  expansions: number;
  bytes: number;
  exceeded: boolean;
}

export const newCssBudget = (): CssBudget => ({
  expansions: MAX_IMPORT_EXPANSIONS,
  bytes: MAX_FLATTENED_CSS_BYTES,
  exceeded: false,
});

/** Take `expansions` and `bytes` from the budget. False once any limit is crossed. */
const spend = (budget: CssBudget, expansions: number, bytes: number): boolean => {
  if (budget.exceeded) return false;
  budget.expansions -= expansions;
  budget.bytes -= bytes;
  budget.exceeded = budget.expansions < 0 || budget.bytes < 0;
  return !budget.exceeded;
};

const CSS_IMPORT =
  /@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]*))\s*\)|"([^"]*)"|'([^']*)')([^;{}]*);/giu;
const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s'"]*))\s*\)/giu;
const SIMPLE_MEDIA = /^[\w\s,():.\-<>=/]+$/u;

/**
 * Flatten a stylesheet: each relative `@import` becomes the imported text (itself flattened, with
 * a guard against cycles), and each `url(...)` that names a file becomes a `data:` URI. A
 * reference that names no file of the export is removed, so the page never asks another host.
 */
export const inlineCss = (
  css: string,
  from: string,
  files: ReadonlyMap<string, Uint8Array>,
  seen: ReadonlySet<string> = new Set([from]),
  budget: CssBudget = newCssBudget(),
): string => {
  // Past the budget the output is discarded: do no more work for it.
  if (budget.exceeded) return "";
  const imported = css.replaceAll(
    CSS_IMPORT,
    (
      _rule,
      quoted1?: string,
      quoted2?: string,
      bare?: string,
      quoted3?: string,
      quoted4?: string,
      conditions?: string,
    ) => {
      const reference = quoted1 ?? quoted2 ?? bare ?? quoted3 ?? quoted4 ?? "";
      const target = resolveRef(from, reference);
      const bytes = target === undefined ? undefined : files.get(target);
      if (
        target === undefined ||
        bytes === undefined ||
        seen.has(target) ||
        seen.size >= MAX_IMPORT_DEPTH
      ) {
        return "";
      }
      if (!spend(budget, 1, bytes.byteLength)) return "";
      const body = inlineCss(
        decoder.decode(bytes),
        target,
        files,
        new Set([...seen, target]),
        budget,
      );
      const media = (conditions ?? "").trim();
      if (media === "") return body;
      // A media list stays a media list; a `supports()` or `layer()` condition drops the import.
      return SIMPLE_MEDIA.test(media) && !/supports|layer/iu.test(media)
        ? `@media ${media}{${body}}`
        : "";
    },
  );
  return imported.replaceAll(
    CSS_URL,
    (_call, quoted1?: string, quoted2?: string, bare?: string) => {
      const reference = (quoted1 ?? quoted2 ?? bare ?? "").trim();
      if (reference.startsWith("#") || /^data:/iu.test(reference)) return `url("${reference}")`;
      const target = resolveRef(from, reference);
      const bytes = target === undefined ? undefined : files.get(target);
      // Charge the encoded size before encoding: a repeated big file must stop at the cap.
      if (
        target === undefined ||
        bytes === undefined ||
        !spend(budget, 0, dataUriSize(target, bytes))
      ) {
        return 'url("")';
      }
      return `url("${dataUri(target, bytes) ?? ""}")`;
    },
  );
};

export interface RewriteOptions {
  /** A `Content-Security-Policy` for the page, added as a `<meta>` at the top of the head. */
  readonly csp: string;
  /**
   * The files of the export. When set, the page is flattened: styles, scripts and images that
   * resolve to a file are inlined, and every other external reference is removed.
   */
  readonly files?: ReadonlyMap<string, Uint8Array> | undefined;
  /** HTML added just before `</body>`. */
  readonly tail?: string | undefined;
  /** The stylesheet budget of the page. A caller that passes one must check `exceeded`. */
  readonly budget?: CssBudget | undefined;
}

const keepAttrs = (element: Element): string =>
  element.attrs
    .filter(
      (attr) => !["src", "integrity", "crossorigin", "defer", "async", "nonce"].includes(attr.name),
    )
    .map((attr) => ` ${attr.name}="${escapeHtml(attr.value)}"`)
    .join("");

/**
 * Scrub a page for export: drop the server's `rt.js` and `shot.js` scripts and every `<base>`,
 * blank `{{SOURCE}}`, add a meta CSP, and, when `files` is set, flatten it to one file.
 */
export const rewriteHtml = (html: string, from: string, options: RewriteOptions): string => {
  const source = html.replaceAll("{{SOURCE}}", "");
  const document = parse(source, { sourceCodeLocationInfo: true });
  const elements: Array<Element> = [];
  collect(document, elements);

  const edits: Array<Edit> = [];
  const flatten = options.files;
  // One budget for the whole page: every `<link>` and `<style>` draws on the same one.
  const budget = options.budget ?? newCssBudget();
  for (const element of elements) {
    const range = rangeOf(element);
    if (range === undefined) continue;
    const [start, end] = range;
    const remove = { start, end, text: "" } as const;
    const tag = element.tagName;
    if (tag === "base") {
      edits.push(remove);
    } else if (tag === "script") {
      const src = attrOf(element, "src");
      if (src === undefined) continue;
      const target = resolveRef(from, src);
      if (INJECTED.test((src.split(/[?#]/u)[0] ?? "").trim().toLowerCase())) {
        edits.push(remove);
      } else if (flatten !== undefined) {
        const bytes = target === undefined ? undefined : flatten.get(target);
        edits.push(
          bytes === undefined
            ? remove
            : {
                start,
                end,
                text: `<script${keepAttrs(element)}>${escapeScript(decoder.decode(bytes))}</script>`,
              },
        );
      }
    } else if (tag === "link" && flatten !== undefined) {
      const href = attrOf(element, "href") ?? "";
      const rel = (attrOf(element, "rel") ?? "").toLowerCase().split(/\s+/u);
      const target = resolveRef(from, href);
      const bytes = target === undefined ? undefined : flatten.get(target);
      const sheet = rel.includes("stylesheet") && !budget.exceeded ? bytes : undefined;
      if (sheet !== undefined) spend(budget, 0, sheet.byteLength);
      edits.push(
        sheet !== undefined
          ? {
              start,
              end,
              text: `<style>${escapeStyle(inlineCss(decoder.decode(sheet), target ?? from, flatten, undefined, budget))}</style>`,
            }
          : remove,
      );
    } else if (tag === "style" && flatten !== undefined) {
      const open = element.sourceCodeLocation?.startTag?.endOffset;
      const close = element.sourceCodeLocation?.endTag?.startOffset;
      if (open !== undefined && close !== undefined && close >= open && !budget.exceeded) {
        edits.push({
          start: open,
          end: close,
          text: escapeStyle(inlineCss(source.slice(open, close), from, flatten, undefined, budget)),
        });
      }
    } else if (tag === "img" && flatten !== undefined) {
      const src = attrOf(element, "src");
      const target = src === undefined ? undefined : resolveRef(from, src);
      const bytes = target === undefined ? undefined : flatten.get(target);
      const uri = target === undefined || bytes === undefined ? undefined : dataUri(target, bytes);
      const location = element.sourceCodeLocation?.attrs?.["src"];
      if (uri !== undefined && location !== undefined) {
        edits.push({ start: location.startOffset, end: location.endOffset, text: `src="${uri}"` });
      }
    }
  }

  const meta = `<meta http-equiv="Content-Security-Policy" content="${escapeHtml(options.csp)}">`;
  // A page that already carries this exact policy keeps it, so a second pass changes nothing.
  const present = elements.some(
    (element) =>
      element.tagName === "meta" &&
      (attrOf(element, "http-equiv") ?? "").toLowerCase() === "content-security-policy" &&
      attrOf(element, "content") === options.csp,
  );
  if (!present) edits.push({ ...insertionPoint(document, elements, source), text: meta });

  if (options.tail !== undefined) {
    const body = elements.find((element) => element.tagName === "body");
    const close = body?.sourceCodeLocation?.endTag?.startOffset;
    const at = close ?? source.length;
    edits.push({ start: at, end: at, text: options.tail });
  }
  return applyEdits(source, edits);
};

/** Where a `<meta>` goes: after `<head>`, else after the doctype, else after `<html>`, else first. */
const insertionPoint = (
  document: DefaultTreeAdapterMap["document"],
  elements: ReadonlyArray<Element>,
  source: string,
): { readonly start: number; readonly end: number } => {
  const head = elements.find((element) => element.tagName === "head");
  const headEnd = head?.sourceCodeLocation?.startTag?.endOffset;
  if (headEnd !== undefined) return { start: headEnd, end: headEnd };
  const doctype = document.childNodes.find((node) => node.nodeName === "#documentType");
  const doctypeEnd = Option.fromNullishOr(doctype?.sourceCodeLocation).pipe(
    Option.map((location) => location.endOffset),
  );
  if (Option.isSome(doctypeEnd)) return { start: doctypeEnd.value, end: doctypeEnd.value };
  const html = elements.find((element) => element.tagName === "html");
  const htmlEnd = html?.sourceCodeLocation?.startTag?.endOffset;
  if (htmlEnd !== undefined) return { start: htmlEnd, end: htmlEnd };
  const first = source.search(/\S/u);
  const at = first < 0 ? 0 : first;
  return { start: at, end: at };
};
