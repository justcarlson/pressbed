/**
 * Pure hero image extraction for HTML documents, Markdown documents and Pressbed Sites.
 *
 * The extractors scan text directly with no parser or network access, so a re-index can run
 * them over tens of thousands of documents quickly. All URLs pass through `isSafeHeroUrl`.
 */
import { Option } from "effect";
import { parseSrcsetUrls } from "./html-rules.ts";

export const HERO_INDEX_VERSION = 1;
export const MAX_HERO_DATA_URI_BYTES = 65_536;

export type HeroKind =
  | "og_image"
  | "twitter_image"
  | "link_image"
  | "img"
  | "video_poster"
  | "markdown"
  | "site_asset"
  | "poster"
  | "thumb"
  | "site_shot"
  | "zip_card"
  | "raw_image";

export interface HeroCandidate {
  readonly url: string;
  readonly kind: HeroKind;
  readonly width: number | null;
  readonly height: number | null;
}

interface HeroUrlOptions {
  readonly allowRelative?: boolean | undefined;
}

const HTTP_PREFIX_RE = /^https?:\/\//iu;
const SCHEME_PREFIX_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;
const DATA_IMAGE_URI_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif|avif|svg\+xml);[a-z0-9=;+._-]*,[^\s"'<>`\\]*$/iu;
const FRONTMATTER_KEYS: ReadonlyArray<string> = ["hero", "image", "cover", "og_image", "thumbnail"];
const ENTITY_MAP: ReadonlyMap<string, string> = new Map([
  ["&amp;", "&"],
  ["&quot;", '"'],
  ["&#39;", "'"],
  ["&apos;", "'"],
  ["&lt;", "<"],
  ["&gt;", ">"],
]);
const BLOCKED_SCHEMES: ReadonlyArray<string> = [
  "javascript:",
  "vbscript:",
  "file:",
  "blob:",
  "about:",
];

const parseUrl = Option.liftThrowable((value: string) => new URL(value));

const decodeEntities = (value: string): string =>
  !value.includes("&")
    ? value
    : value.replace(/&(?:amp|quot|#39|apos|lt|gt);/giu, (match) => {
        return ENTITY_MAP.get(match.toLowerCase()) ?? match;
      });

const hasControlChar = (value: string): boolean => {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
};

const isSafeHttpUrl = (value: string): boolean => {
  const parsed = parseUrl(value);
  if (Option.isNone(parsed)) return false;
  const url = parsed.value;
  return (url.protocol === "http:" || url.protocol === "https:") && url.hostname.length > 0;
};

const splitSuffix = (value: string): readonly [path: string, suffix: string] => {
  let cut = -1;
  for (let index = 0; index < value.length; index++) {
    const char = value.charAt(index);
    if (char === "?" || char === "#") {
      cut = index;
      break;
    }
  }
  return cut < 0 ? [value, ""] : [value.slice(0, cut), value.slice(cut)];
};

const hasParentSegment = (path: string): boolean => path.split("/").includes("..");

const normalizeRelativePath = (value: string): string | undefined => {
  const [rawPath, suffix] = splitSuffix(value);
  const output: Array<string> = [];
  for (const segment of rawPath.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      const last = output[output.length - 1];
      if (last !== undefined && last !== "..") {
        output.pop();
      } else {
        output.push("..");
      }
      continue;
    }
    output.push(segment);
  }
  if (output.length === 0) return undefined;
  const normalized = output.join("/");
  if (normalized === "." || normalized === "..") return undefined;
  return `${normalized}${suffix}`;
};

/** Validate and normalize one hero image URL. Returns `undefined` when the URL is unsafe. */
const isSafeHeroUrlInternal = (
  raw: string,
  options: HeroUrlOptions | undefined,
  allowParentSegments: boolean,
): string | undefined => {
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (hasControlChar(trimmed)) return undefined;
  if (trimmed.includes("\\")) return undefined;
  const lower = trimmed.toLowerCase();
  if (BLOCKED_SCHEMES.some((scheme) => lower.startsWith(scheme))) return undefined;

  if (trimmed.startsWith("//")) {
    const protocolRelative = `https:${trimmed}`;
    return isSafeHttpUrl(protocolRelative) ? protocolRelative : undefined;
  }

  if (lower.startsWith("data:")) {
    if (raw.length > MAX_HERO_DATA_URI_BYTES || trimmed.length > MAX_HERO_DATA_URI_BYTES) {
      return undefined;
    }
    return DATA_IMAGE_URI_RE.test(trimmed) ? trimmed : undefined;
  }

  if (HTTP_PREFIX_RE.test(trimmed)) {
    return isSafeHttpUrl(trimmed) ? trimmed : undefined;
  }

  if (trimmed.startsWith("/f/") || trimmed.startsWith("/d/") || trimmed.startsWith("/assets/")) {
    const [path] = splitSuffix(trimmed);
    return hasParentSegment(path) ? undefined : trimmed;
  }

  if (options?.allowRelative === true) {
    if (
      trimmed.startsWith("/") ||
      trimmed.startsWith("?") ||
      trimmed.startsWith("#") ||
      SCHEME_PREFIX_RE.test(trimmed)
    ) {
      return undefined;
    }
    const normalized = normalizeRelativePath(trimmed);
    if (normalized === undefined) return undefined;
    const [normalizedPath] = splitSuffix(normalized);
    if (!allowParentSegments && (normalizedPath === ".." || normalizedPath.startsWith("../"))) {
      return undefined;
    }
    return normalized;
  }

  return undefined;
};

/** Validate and normalize one hero image URL. Returns `undefined` when the URL is unsafe. */
export const isSafeHeroUrl = (raw: string, options?: HeroUrlOptions): string | undefined =>
  isSafeHeroUrlInternal(raw, options, false);

interface ParsedTag {
  readonly name: string;
  readonly attrs: ReadonlyMap<string, string>;
  readonly end: number;
}

const isTagSpace = (char: string): boolean =>
  char === " " || char === "\t" || char === "\n" || char === "\r" || char === "\f";

const isAsciiLetter = (char: string): boolean => {
  const code = char.charCodeAt(0);
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
};

const readTagName = (
  html: string,
  lt: number,
): { readonly name: string; readonly after: number } => {
  let index = lt + 1;
  const start = index;
  while (index < html.length) {
    const char = html.charAt(index);
    if (isTagSpace(char) || char === ">" || char === "/") break;
    index++;
  }
  return { name: html.slice(start, index).toLowerCase(), after: index };
};

const skipTagEnd = (html: string, from: number): number => {
  let index = from;
  let quote = "";
  while (index < html.length) {
    const char = html.charAt(index);
    if (quote !== "") {
      if (char === quote) quote = "";
      index++;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      index++;
      continue;
    }
    if (char === ">") return index + 1;
    index++;
  }
  return html.length;
};

const parseAttributes = (html: string, name: string, from: number): ParsedTag => {
  const attrs = new Map<string, string>();
  let index = from;
  while (index < html.length) {
    while (index < html.length && isTagSpace(html.charAt(index))) index++;
    if (index >= html.length) return { name, attrs, end: html.length };
    const char = html.charAt(index);
    if (char === ">") return { name, attrs, end: index + 1 };
    if (char === "/") {
      index++;
      continue;
    }
    const attrStart = index;
    while (index < html.length) {
      const current = html.charAt(index);
      if (isTagSpace(current) || current === "=" || current === ">" || current === "/") break;
      index++;
    }
    if (index === attrStart) {
      index++;
      continue;
    }
    const attrName = html.slice(attrStart, index).toLowerCase();
    while (index < html.length && isTagSpace(html.charAt(index))) index++;
    let value = "";
    if (html.charAt(index) === "=") {
      index++;
      while (index < html.length && isTagSpace(html.charAt(index))) index++;
      const quote = html.charAt(index);
      if (quote === '"' || quote === "'") {
        index++;
        const close = html.indexOf(quote, index);
        if (close < 0) {
          value = html.slice(index);
          index = html.length;
        } else {
          value = html.slice(index, close);
          index = close + 1;
        }
      } else {
        const valueStart = index;
        while (index < html.length) {
          const current = html.charAt(index);
          if (isTagSpace(current) || current === ">") break;
          index++;
        }
        value = html.slice(valueStart, index);
      }
    }
    if (!attrs.has(attrName)) attrs.set(attrName, value);
  }
  return { name, attrs, end: html.length };
};

const findClosingTag = (html: string, name: string, from: number): number => {
  let position = from;
  while (position < html.length) {
    const lt = html.indexOf("</", position);
    if (lt < 0) return -1;
    const candidate = html.slice(lt + 2, lt + 2 + name.length).toLowerCase();
    const after = html.charAt(lt + 2 + name.length);
    if (
      candidate === name &&
      (after === "" || isTagSpace(after) || after === ">" || after === "/")
    ) {
      return lt;
    }
    position = lt + 2;
  }
  return -1;
};

const walkHtmlTags = (
  html: string,
  wanted: ReadonlySet<string>,
  visit: (tag: ParsedTag) => void,
): void => {
  let index = 0;
  while (index < html.length) {
    const lt = html.indexOf("<", index);
    if (lt < 0 || lt + 1 >= html.length) break;
    const next = html.charAt(lt + 1);
    if (next === "!") {
      if (html.startsWith("<!--", lt)) {
        const end = html.indexOf("-->", lt + 4);
        index = end < 0 ? html.length : end + 3;
      } else {
        const end = html.indexOf(">", lt + 2);
        index = end < 0 ? html.length : end + 1;
      }
      continue;
    }
    if (next === "?" || next === "/") {
      const end = html.indexOf(">", lt + 2);
      index = end < 0 ? html.length : end + 1;
      continue;
    }
    if (!isAsciiLetter(next)) {
      index = lt + 1;
      continue;
    }
    const { name, after } = readTagName(html, lt);
    if (name === "") {
      index = lt + 1;
      continue;
    }
    if (name === "script" || name === "style" || name === "template") {
      const close = findClosingTag(html, name, after);
      if (close < 0) {
        index = html.length;
      } else {
        const end = html.indexOf(">", close + 2 + name.length);
        index = end < 0 ? html.length : end + 1;
      }
      continue;
    }
    if (!wanted.has(name)) {
      index = skipTagEnd(html, after);
      continue;
    }
    const tag = parseAttributes(html, name, after);
    visit(tag);
    index = tag.end;
  }
};

const parseDimension = (raw: string | undefined): number | null => {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === "" || !/^\d+$/u.test(trimmed)) return null;
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isInteger(value) || value <= 0 || value > 20_000) return null;
  return value;
};

const attributeDimension = (attrs: ReadonlyMap<string, string>, key: string): number | null =>
  parseDimension(attrs.get(key));

const isTinyDimension = (width: number | null, height: number | null): boolean =>
  (width !== null && width <= 32) || (height !== null && height <= 32);

const isOgImageKey = (property: string, name: string): boolean =>
  property === "og:image" ||
  property === "og:image:secure_url" ||
  name === "og:image" ||
  name === "og:image:secure_url";

const isOgWidthKey = (property: string, name: string): boolean =>
  property === "og:image:width" || name === "og:image:width";

const isOgHeightKey = (property: string, name: string): boolean =>
  property === "og:image:height" || name === "og:image:height";

const isTwitterImageKey = (property: string, name: string): boolean =>
  property === "twitter:image" ||
  property === "twitter:image:src" ||
  name === "twitter:image" ||
  name === "twitter:image:src";

const HTML_HERO_TAGS: ReadonlySet<string> = new Set(["meta", "link", "img", "video"]);
const MD_HERO_TAGS: ReadonlySet<string> = new Set(["img"]);

const extractHtmlHeroInternal = (
  html: string,
  options: HeroUrlOptions | undefined,
  allowParentSegments: boolean,
): HeroCandidate | undefined => {
  const allowRelative = options?.allowRelative === true;
  const urlOptions: HeroUrlOptions = { allowRelative };
  const safeHeroUrl = (raw: string): string | undefined =>
    isSafeHeroUrlInternal(raw, urlOptions, allowParentSegments);
  let ogUrl: string | undefined;
  let ogWidth: number | null = null;
  let ogHeight: number | null = null;
  let twitterUrl: string | undefined;
  let linkUrl: string | undefined;
  let imgCandidate: HeroCandidate | undefined;
  let videoCandidate: HeroCandidate | undefined;

  walkHtmlTags(html, HTML_HERO_TAGS, (tag) => {
    if (tag.name === "meta") {
      const property = decodeEntities(tag.attrs.get("property") ?? "")
        .trim()
        .toLowerCase();
      const name = decodeEntities(tag.attrs.get("name") ?? "")
        .trim()
        .toLowerCase();
      const contentRaw = tag.attrs.get("content");
      if (contentRaw === undefined) return;
      const content = decodeEntities(contentRaw);
      if (ogUrl === undefined && isOgImageKey(property, name)) {
        const safe = safeHeroUrl(content);
        if (safe !== undefined) ogUrl = safe;
      } else if (ogWidth === null && isOgWidthKey(property, name)) {
        ogWidth = parseDimension(content);
      } else if (ogHeight === null && isOgHeightKey(property, name)) {
        ogHeight = parseDimension(content);
      } else if (twitterUrl === undefined && isTwitterImageKey(property, name)) {
        const safe = safeHeroUrl(content);
        if (safe !== undefined) twitterUrl = safe;
      }
      return;
    }
    if (tag.name === "link") {
      if (linkUrl !== undefined) return;
      const rel = decodeEntities(tag.attrs.get("rel") ?? "")
        .trim()
        .toLowerCase();
      if (!rel.split(/\s+/u).includes("image_src")) return;
      const href = tag.attrs.get("href");
      if (href === undefined) return;
      const safe = safeHeroUrl(decodeEntities(href));
      if (safe !== undefined) linkUrl = safe;
      return;
    }
    if (tag.name === "img") {
      if (imgCandidate !== undefined) return;
      const src = tag.attrs.get("src");
      let url = src === undefined ? undefined : safeHeroUrl(decodeEntities(src));
      if (url === undefined) {
        const srcset = tag.attrs.get("srcset");
        if (srcset !== undefined) {
          for (const candidate of parseSrcsetUrls(decodeEntities(srcset))) {
            const safe = safeHeroUrl(candidate);
            if (safe !== undefined) {
              url = safe;
              break;
            }
          }
        }
      }
      if (url === undefined) return;
      const width = attributeDimension(tag.attrs, "width");
      const height = attributeDimension(tag.attrs, "height");
      if (isTinyDimension(width, height)) return;
      imgCandidate = { url, kind: "img", width, height };
      return;
    }
    if (tag.name === "video") {
      if (videoCandidate !== undefined) return;
      const poster = tag.attrs.get("poster");
      if (poster === undefined) return;
      const safe = safeHeroUrl(decodeEntities(poster));
      if (safe === undefined) return;
      const width = attributeDimension(tag.attrs, "width");
      const height = attributeDimension(tag.attrs, "height");
      if (isTinyDimension(width, height)) return;
      videoCandidate = { url: safe, kind: "video_poster", width, height };
    }
  });

  if (ogUrl !== undefined) {
    return { url: ogUrl, kind: "og_image", width: ogWidth, height: ogHeight };
  }
  if (twitterUrl !== undefined) {
    return { url: twitterUrl, kind: "twitter_image", width: null, height: null };
  }
  if (linkUrl !== undefined) {
    return { url: linkUrl, kind: "link_image", width: null, height: null };
  }
  if (imgCandidate !== undefined) return imgCandidate;
  if (videoCandidate !== undefined) return videoCandidate;
  return undefined;
};

/** Extract the highest-priority hero image from an HTML document. */
export const extractHtmlHero = (
  html: string,
  options?: HeroUrlOptions,
): HeroCandidate | undefined => extractHtmlHeroInternal(html, options, false);

const stripYamlQuotes = (value: string): string => {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed.charAt(0);
    const last = trimmed.charAt(trimmed.length - 1);
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1).trim();
    }
  }
  return trimmed;
};

const readFrontmatter = (
  markdown: string,
): { readonly values: ReadonlyMap<string, string>; readonly bodyStart: number } | undefined => {
  const bom = markdown.startsWith("\uFEFF") ? 1 : 0;
  if (markdown.slice(bom, bom + 3) !== "---") return undefined;
  const firstBreak = markdown.indexOf("\n", bom + 3);
  if (firstBreak < 0) return undefined;
  if (markdown.slice(bom, firstBreak).trim() !== "---") return undefined;
  const values = new Map<string, string>();
  let cursor = firstBreak + 1;
  let closed = false;
  let bodyStart = markdown.length;
  while (cursor <= markdown.length) {
    let lineEnd = markdown.indexOf("\n", cursor);
    if (lineEnd < 0) lineEnd = markdown.length;
    const rawLine = markdown.slice(cursor, lineEnd);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const nextCursor = lineEnd < markdown.length ? lineEnd + 1 : markdown.length;
    const trimmed = line.trim();
    if (trimmed === "---" || trimmed === "...") {
      closed = true;
      bodyStart = nextCursor;
      break;
    }
    if (trimmed !== "" && !trimmed.startsWith("#")) {
      const match = /^\s*([A-Za-z0-9_-]+)\s*:\s*(.*?)\s*$/u.exec(line);
      if (match !== null) {
        const key = (match[1] ?? "").toLowerCase();
        const value = match[2] ?? "";
        if (!values.has(key)) values.set(key, value);
      }
    }
    if (lineEnd >= markdown.length) break;
    cursor = nextCursor;
  }
  if (!closed) return undefined;
  return { values, bodyStart };
};

const extractMarkdownImageUrl = (line: string, from: number): string | undefined => {
  let position = from;
  while (position < line.length) {
    const start = line.indexOf("![", position);
    if (start < 0) return undefined;
    const closeBracket = line.indexOf("]", start + 2);
    if (closeBracket < 0) return undefined;
    if (line.charAt(closeBracket + 1) !== "(") {
      position = start + 2;
      continue;
    }
    let index = closeBracket + 2;
    while (index < line.length && isTagSpace(line.charAt(index))) index++;
    let destination = "";
    if (line.charAt(index) === "<") {
      index++;
      const close = line.indexOf(">", index);
      if (close < 0) return undefined;
      destination = line.slice(index, close);
      index = close + 1;
    } else {
      const destStart = index;
      while (index < line.length) {
        const char = line.charAt(index);
        if (isTagSpace(char) || char === ")") break;
        index++;
      }
      destination = line.slice(destStart, index);
    }
    const closeParen = line.indexOf(")", index);
    if (closeParen < 0) return undefined;
    const safe = isSafeHeroUrl(destination);
    if (safe !== undefined) return safe;
    position = closeParen + 1;
  }
  return undefined;
};

const extractInlineHtmlImageUrl = (line: string): string | undefined => {
  if (!line.includes("<")) return undefined;
  let found: string | undefined;
  walkHtmlTags(line, MD_HERO_TAGS, (tag) => {
    if (found !== undefined) return;
    const src = tag.attrs.get("src");
    if (src === undefined) return;
    found = isSafeHeroUrl(decodeEntities(src));
  });
  return found;
};

/** Extract the hero image from Markdown frontmatter or body content. */
export const extractMarkdownHero = (markdown: string): HeroCandidate | undefined => {
  if (markdown === "") return undefined;
  const frontmatter = readFrontmatter(markdown);
  if (frontmatter !== undefined) {
    for (const key of FRONTMATTER_KEYS) {
      const raw = frontmatter.values.get(key);
      if (raw === undefined) continue;
      const safe = isSafeHeroUrl(stripYamlQuotes(raw));
      if (safe !== undefined) {
        return { url: safe, kind: "markdown", width: null, height: null };
      }
    }
  }
  const body = frontmatter === undefined ? markdown : markdown.slice(frontmatter.bodyStart);
  const lines = body.split(/\r?\n/u);
  let fenceChar = "";
  let fenceLength = 0;
  for (const line of lines) {
    const fenceOpen = /^\s{0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fenceOpen !== null) {
      const marker = fenceOpen[1] ?? "";
      const rest = (fenceOpen[2] ?? "").trim();
      if (fenceChar === "") {
        fenceChar = marker.charAt(0);
        fenceLength = marker.length;
        continue;
      }
      if (marker.charAt(0) === fenceChar && marker.length >= fenceLength && rest === "") {
        fenceChar = "";
        fenceLength = 0;
        continue;
      }
    }
    if (fenceChar !== "") continue;
    const markdownUrl = extractMarkdownImageUrl(line, 0);
    if (markdownUrl !== undefined) {
      return { url: markdownUrl, kind: "markdown", width: null, height: null };
    }
    const htmlUrl = extractInlineHtmlImageUrl(line);
    if (htmlUrl !== undefined) {
      return { url: htmlUrl, kind: "markdown", width: null, height: null };
    }
  }
  return undefined;
};

const isAbsoluteHeroUrl = (url: string): boolean => {
  const lower = url.toLowerCase();
  return (
    lower.startsWith("http://") ||
    lower.startsWith("https://") ||
    lower.startsWith("data:") ||
    url.startsWith("/f/") ||
    url.startsWith("/d/") ||
    url.startsWith("/assets/")
  );
};

const resolveSitePath = (baseDir: string, relativePath: string): string | undefined => {
  const combined = baseDir === "" ? relativePath : `${baseDir}/${relativePath}`;
  const output: Array<string> = [];
  for (const segment of combined.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      if (output.length === 0) return undefined;
      output.pop();
      continue;
    }
    output.push(segment);
  }
  return output.length === 0 ? undefined : output.join("/");
};

/** Resolve an entry page's hero image against the site's available asset paths. */
export const resolveSiteHero = (
  entryHtml: string,
  entryPath: string,
  availablePaths: ReadonlySet<string>,
):
  | {
      readonly assetPath: string;
      readonly kind: "site_asset";
      readonly width: number | null;
      readonly height: number | null;
    }
  | HeroCandidate
  | undefined => {
  const candidate = extractHtmlHeroInternal(entryHtml, { allowRelative: true }, true);
  if (candidate === undefined) return undefined;
  if (isAbsoluteHeroUrl(candidate.url)) return candidate;
  const [relativePath] = splitSuffix(candidate.url);
  const slash = entryPath.lastIndexOf("/");
  const baseDir = slash < 0 ? "" : entryPath.slice(0, slash);
  const resolved = resolveSitePath(baseDir, relativePath);
  if (resolved === undefined || !availablePaths.has(resolved)) return undefined;
  return {
    assetPath: resolved,
    kind: "site_asset",
    width: candidate.width,
    height: candidate.height,
  };
};
