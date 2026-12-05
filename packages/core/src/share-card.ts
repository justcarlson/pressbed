/**
 * Canonical Open Graph and Twitter share-card metadata for Pressbed draft pages.
 *
 * Wraps the unchanged `HtmlRewriters.previewDocument` so the 1,000 frozen Python parity goldens
 * remain byte-identical, while adding optional `og:description` and `twitter:description` tags
 * whenever a draft carries a non-empty description.
 */
import { htmlEscape, pyStrip } from "@pressbed/ui/py";
import { Schema } from "effect";
import { previewDocument } from "./html-rewriters.ts";
import { PyHtmlParser } from "./py-html-parser.ts";
import type { Attrs } from "./py-html-parser.ts";

export const ShareCard = Schema.Struct({
  title: Schema.String,
  url: Schema.String,
  imageUrl: Schema.String,
  description: Schema.optional(Schema.String),
});
export type ShareCard = typeof ShareCard.Type;

/** Locate the byte offset right after the first real `<head>` start tag, ignoring scripts. */
class FirstHeadFinder extends PyHtmlParser {
  headEnd: number | undefined = undefined;

  constructor() {
    super({ convertCharrefs: false });
  }

  protected override handleStartTag(tag: string, _attrs: Attrs): void {
    if (tag === "head" && this.headEnd === undefined) {
      this.headEnd = this.tokenStart + (this.getStartTagText() ?? "").length;
    }
  }
}

const buildBaseTags = (title: string, imageUrl: string, url: string): string => {
  const tags: ReadonlyArray<readonly [string, string]> = [
    ["og:type", "article"],
    ["og:site_name", "Pressbed"],
    ["og:title", title],
    ["og:url", url],
    ["og:image", imageUrl],
    ["og:image:secure_url", imageUrl],
    ["og:image:type", "image/png"],
    ["og:image:width", "1200"],
    ["og:image:height", "630"],
    ["og:image:alt", title],
    ["twitter:card", "summary_large_image"],
    ["twitter:title", title],
    ["twitter:image", imageUrl],
    ["twitter:image:alt", title],
  ];
  return `\n${tags
    .map(
      ([key, value]) =>
        `<meta ${key.startsWith("twitter:") ? "name" : "property"}="${key}" content="${htmlEscape(value)}">`,
    )
    .join("\n")}\n`;
};

const buildTagsWithDescription = (
  title: string,
  imageUrl: string,
  url: string,
  description: string,
): string => {
  const tags: ReadonlyArray<readonly [string, string]> = [
    ["og:type", "article"],
    ["og:site_name", "Pressbed"],
    ["og:title", title],
    ["og:description", description],
    ["og:url", url],
    ["og:image", imageUrl],
    ["og:image:secure_url", imageUrl],
    ["og:image:type", "image/png"],
    ["og:image:width", "1200"],
    ["og:image:height", "630"],
    ["og:image:alt", title],
    ["twitter:card", "summary_large_image"],
    ["twitter:title", title],
    ["twitter:description", description],
    ["twitter:image", imageUrl],
    ["twitter:image:alt", title],
  ];
  return `\n${tags
    .map(
      ([key, value]) =>
        `<meta ${key.startsWith("twitter:") ? "name" : "property"}="${key}" content="${htmlEscape(value)}">`,
    )
    .join("\n")}\n`;
};

/**
 * Strip author-set `og:*` and `twitter:*` meta tags and inject canonical share-card metadata at
 * the start of `<head>`. Emits `og:description` and `twitter:description` only when
 * `card.description` is present and non-empty.
 */
export const injectShareCard = (doc: string, card: ShareCard): string => {
  const base = previewDocument(doc, card.title, card.imageUrl, card.url);
  const description = card.description === undefined ? "" : pyStrip(card.description);
  if (description === "") {
    return base;
  }
  const finder = new FirstHeadFinder();
  finder.parse(base);
  if (finder.headEnd === undefined) {
    return base;
  }
  const expected = buildBaseTags(card.title, card.imageUrl, card.url);
  if (!base.startsWith(expected, finder.headEnd)) {
    return base;
  }
  const withDescription = buildTagsWithDescription(
    card.title,
    card.imageUrl,
    card.url,
    description,
  );
  return (
    base.slice(0, finder.headEnd) + withDescription + base.slice(finder.headEnd + expected.length)
  );
};
