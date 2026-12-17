/**
 * The card picture: a flat monochrome motif per artifact type, the same on server and browser. It
 * draws from the artifact's id alone, so a card never changes between renders. No grid pattern, no
 * crop marks and no file name: just a few quiet shapes that hint at the kind of artifact.
 */
import type { Html } from "effect/ui/html";
import type { Item, Msg } from "./model.ts";

type H = Html.H<Msg>;

/** A small stable hash of the id (FNV-1a). */
const hashOf = (text: string): number => {
  let value = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    value = Math.imul(value ^ text.charCodeAt(index), 16777619) >>> 0;
  }
  return value;
};

/** `count` widths between `min` and `max` percent, from the id. */
const widths = (seed: number, count: number, min: number, max: number): ReadonlyArray<number> =>
  Array.from({ length: count }, (_, index) => {
    const step = (Math.imul(seed ^ (index + 1), 2654435761) >>> 0) % (max - min + 1);
    return min + step;
  });

const bar = (h: H, key: string, width: number, extra = "") =>
  h.span.key(key).class("pb-g-bar", extra).attr("style", `width:${width}%`);

type Motif = (h: H, seed: number) => ReturnType<H["span"]["class"]>;

const MOTIFS: Readonly<Record<string, Motif>> = {
  sheet: (h) =>
    h.span
      .class("pb-g-motif pb-g-m-sheet")
      .children(
        Array.from({ length: 24 }, (_, index) =>
          h.span.key(`c${index}`).class("pb-g-cell", index < 6 ? "is-head" : ""),
        ),
      ),
  design: (h) =>
    h.span
      .class("pb-g-motif pb-g-m-design")
      .children(
        h.span.class("pb-g-art a1"),
        h.span.class("pb-g-art a2"),
        h.span.class("pb-g-art a3"),
      ),
  slides: (h, seed) =>
    h.span
      .class("pb-g-motif pb-g-m-slides")
      .children(
        h.span
          .class("pb-g-slide")
          .children(bar(h, "t", 44 + (seed % 20), "is-title"), bar(h, "s", 62), bar(h, "u", 48)),
        h.span
          .class("pb-g-strip")
          .children(h.span.class("pb-g-pip"), h.span.class("pb-g-pip"), h.span.class("pb-g-pip")),
      ),
  whiteboard: (h) =>
    h.span
      .class("pb-g-motif pb-g-m-board")
      .children(
        h.span.class("pb-g-note n1"),
        h.span.class("pb-g-note n2"),
        h.span.class("pb-g-note n3"),
        h.span.class("pb-g-link l1"),
        h.span.class("pb-g-link l2"),
      ),
  page: (h, seed) =>
    h.span
      .class("pb-g-motif pb-g-m-page")
      .children(
        h.span.class("pb-g-nav"),
        bar(h, "h", 52 + (seed % 20), "is-title"),
        ...widths(seed, 3, 60, 92).map((width, index) => bar(h, `p${index}`, width)),
        h.span.class("pb-g-hero"),
      ),
};

const docMotif: Motif = (h, seed) =>
  h.span
    .class("pb-g-motif pb-g-m-doc")
    .children(
      bar(h, "t", 38 + (seed % 22), "is-title"),
      ...widths(seed, 6, 54, 96).map((width, index) => bar(h, `l${index}`, width)),
    );

const motifOf = (h: H, item: Item) => (MOTIFS[item.type] ?? docMotif)(h, hashOf(item.id));

/** The picture area of a card, with the type label in its corner. */
export const Thumb = (h: H, item: Item) =>
  h.span
    .class("pb-g-thumb")
    .attr("aria-hidden", "true")
    .children(motifOf(h, item), h.span.class("pb-g-tbadge").children(item.type));
