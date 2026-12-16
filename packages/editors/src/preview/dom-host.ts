/// <reference lib="dom" />
/**
 * The page side of the preview scheduler: it makes and removes the iframes. Each frame is made
 * from `previewFrameAttrs`, so an address that is not a same-origin `/s/...` path gets no frame.
 */
import { Effect, Option, Predicate, type Scope } from "effect";

import { createPreviewFrame, previewFrameAttrs, releasePreviewFrame } from "./frame.ts";
import type { PreviewCard, PreviewHost } from "./machine.ts";

const canFocus = (value: unknown): value is { focus: () => void; blur: () => void } =>
  Predicate.hasProperty(value, "focus") &&
  Predicate.isFunction(value.focus) &&
  Predicate.hasProperty(value, "blur") &&
  Predicate.isFunction(value.blur);

export interface DomPreviewHost extends PreviewHost {
  /** How many frames the page holds now. */
  readonly frameCount: () => number;
  /** Report each focus move into a frame as a theft, until the scope ends. */
  readonly watchFocus: Effect.Effect<void, never, Scope.Scope>;
}

interface Options {
  /** Where the frame of `cardId` goes. `null`: the card is not in the page. */
  readonly container: (cardId: string) => Element | null;
  readonly onLoad: (cardId: string) => void;
  readonly onSteal: (cardId: string) => void;
}

export const makeDomPreviewHost = (doc: Document, options: Options): DomPreviewHost => {
  const frames = new Map<string, HTMLIFrameElement>();
  const focusBefore = new Map<string, Element>();

  const mount = (card: PreviewCard): Effect.Effect<void> =>
    Effect.sync(() => {
      const attrs = previewFrameAttrs(card.url);
      const parent = options.container(card.cardId);
      if (frames.has(card.cardId) || Option.isNone(attrs) || parent === null) {
        return;
      }
      const frame = createPreviewFrame(doc, attrs.value);
      frame.addEventListener("load", () => {
        options.onLoad(card.cardId);
      });
      if (doc.activeElement !== null) {
        focusBefore.set(card.cardId, doc.activeElement);
      }
      frames.set(card.cardId, frame);
      parent.append(frame);
    });

  const blank = (cardId: string): Effect.Effect<void> =>
    Effect.sync(() => {
      const frame = frames.get(cardId);
      if (frame !== undefined) {
        releasePreviewFrame(frame);
        frames.delete(cardId);
      }
      focusBefore.delete(cardId);
    });

  const restoreFocus = (cardId: string): Effect.Effect<void> =>
    Effect.sync(() => {
      const target = focusBefore.get(cardId);
      if (canFocus(target)) {
        target.focus();
      } else if (canFocus(doc.activeElement)) {
        doc.activeElement.blur();
      }
    });

  const watchFocus = Effect.acquireRelease(
    Effect.sync(() => {
      const view = doc.defaultView;
      const onBlur = () => {
        for (const [cardId, frame] of frames) {
          if (doc.activeElement === frame) {
            options.onSteal(cardId);
          }
        }
      };
      view?.addEventListener("blur", onBlur);
      return () => view?.removeEventListener("blur", onBlur);
    }),
    (stop) => Effect.sync(stop),
  ).pipe(Effect.asVoid);

  return { mount, blank, restoreFocus, frameCount: () => frames.size, watchFocus };
};
