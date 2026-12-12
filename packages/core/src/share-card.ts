/**
 * Canonical Open Graph and Twitter share-card metadata for Pressbed draft pages.
 *
 * `HtmlRewriters.previewDocument` writes the tags, so the 1,000 frozen Python parity goldens stay
 * byte-identical. A non-empty `card.description` adds `og:description` and `twitter:description`.
 */
import { pyStrip } from "@pressbed/ui/py";
import { Schema } from "effect";
import { previewDocument } from "./html-rewriters.ts";

export const ShareCard = Schema.Struct({
  title: Schema.String,
  url: Schema.String,
  imageUrl: Schema.String,
  description: Schema.optional(Schema.String),
});
export type ShareCard = typeof ShareCard.Type;

/**
 * Strip author-set `og:*` and `twitter:*` meta tags and inject canonical share-card metadata at
 * the start of `<head>`. Emits `og:description` and `twitter:description` only when
 * `card.description` is present and non-empty.
 */
export const injectShareCard = (doc: string, card: ShareCard): string =>
  previewDocument(doc, card.title, card.imageUrl, card.url, pyStrip(card.description ?? ""));
