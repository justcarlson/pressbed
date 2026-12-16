export { SlidesEditor, AttachSlides } from "./ui.ts";
export { slidesEntryHtml } from "./page.ts";
export { startSlidesSession, VERSION_EVENT } from "./session.ts";
export type { SlidesFact, SlidesSession } from "./session.ts";
export { mountSlides, SWIPE_PX, SHOT_HOLD_MS } from "./controller.ts";
export type { SlidesAction, SlidesController, SlidesReflect } from "./controller.ts";
export {
  SLIDE_W,
  SLIDE_H,
  addSlide,
  deleteSlide,
  duplicateSlide,
  moveSlide,
  starterDeck,
} from "./deck.ts";
export type { Deck } from "./deck.ts";
export { sanitizeSlideHtml } from "./sanitize.ts";
