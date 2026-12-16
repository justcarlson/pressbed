/// <reference lib="dom" />
/**
 * The live preview frame: the one iframe that a gallery card may show, and the rules for it.
 * The page inside runs untrusted artifact script, so the frame gets the least it can have: a
 * sandbox with scripts only (no same-origin, no top navigation, no popups, no forms, no
 * downloads), no tab stop, no focus (`inert`), no feature policy, no referrer, and only a
 * same-origin `/s/...` address.
 */
import { Option } from "effect";

/** At most this many live frames exist at one time. */
export const PREVIEW_CONCURRENCY = 4;
/** A card that left the view keeps its frame this long before the slot is free. */
export const PREVIEW_HOLD_MS = 4000;
/** After a frame loads, nothing else mounts or swaps for this long, so focus stays on the page. */
export const PREVIEW_FOCUS_GUARD_MS = 250;

const BASE = "https://preview.invalid";
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$/iu;
const PREVIEW_PATH = /^\/s\/[A-Za-z0-9._~%/-]+$/u;
/** An encoded slash, backslash or NUL would move the path after the server decodes it. */
const ENCODED_SEPARATOR = /%2f|%5c|%00/iu;
/** `Option.none` for a malformed escape. */
const decodePath = Option.liftThrowable((path: string) => decodeURIComponent(path));

/** The exact attributes of a live preview frame. */
export interface PreviewFrameAttrs {
  readonly src: string;
  readonly sandbox: "allow-scripts";
  readonly tabindex: "-1";
  readonly loading: "lazy";
  readonly inert: "";
  readonly allow: "";
  readonly referrerpolicy: "no-referrer";
}

/**
 * The attributes for `url`, or nothing when `url` is not a same-origin `/s/...` address. A
 * scheme, a host, `//`, a backslash, a dot segment and `about:` are all refused.
 */
export const previewFrameAttrs = (url: string): Option.Option<PreviewFrameAttrs> => {
  if (
    !PREVIEW_PATH.test(url) ||
    url.includes("//") ||
    ENCODED_SEPARATOR.test(url) ||
    !URL.canParse(url, BASE)
  ) {
    return Option.none();
  }
  const parsed = new URL(url, BASE);
  // The server decodes the path, so the rules hold for the decoded path too.
  const decoded = decodePath(parsed.pathname);
  if (Option.isNone(decoded)) {
    return Option.none();
  }
  const dotted = [...url.split("/"), ...decoded.value.split("/")].some((part) =>
    DOT_SEGMENT.test(part),
  );
  if (
    parsed.origin !== BASE ||
    !parsed.pathname.startsWith("/s/") ||
    !decoded.value.startsWith("/s/") ||
    decoded.value.includes("//") ||
    decoded.value.includes("\\") ||
    dotted
  ) {
    return Option.none();
  }
  return Option.some({
    src: `${parsed.pathname}${parsed.search}`,
    sandbox: "allow-scripts",
    tabindex: "-1",
    loading: "lazy",
    inert: "",
    allow: "",
    referrerpolicy: "no-referrer",
  });
};

/** Build the iframe element. It is not attached yet. */
export const createPreviewFrame = (doc: Document, attrs: PreviewFrameAttrs): HTMLIFrameElement => {
  const frame = doc.createElement("iframe");
  frame.setAttribute("sandbox", attrs.sandbox);
  frame.setAttribute("tabindex", attrs.tabindex);
  frame.setAttribute("loading", attrs.loading);
  frame.setAttribute("inert", attrs.inert);
  frame.setAttribute("allow", attrs.allow);
  frame.setAttribute("referrerpolicy", attrs.referrerpolicy);
  frame.setAttribute("aria-hidden", "true");
  frame.setAttribute("src", attrs.src);
  return frame;
};

/** Blank the frame first, so its page stops, and then take it out of the document. */
export const releasePreviewFrame = (frame: HTMLIFrameElement): void => {
  frame.setAttribute("src", "about:blank");
  frame.remove();
};
