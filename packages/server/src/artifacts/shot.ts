/// <reference lib="dom" />
/**
 * The capture helper, served at `/_/shot.js` and bundled to one browser IIFE.
 *
 * It runs inside the sandboxed frame and answers one kind of request: a `pressbed:shot` message
 * from the Artifact Shell (`event.source` is the parent window) that carries the shell's one-time
 * nonce and a `MessagePort`. The helper draws the page, a canvas, an SVG or a slide deck into
 * pixels, re-encodes them through `OffscreenCanvas` so only decoded pixels remain, and posts the
 * bytes back on that port with the nonce echoed:
 *
 *   one picture:   { nonce, mime, bytes }
 *   a slide deck:  { nonce, captures: [{ mime, bytes }, ...] }
 *   a refusal:     { nonce, error }
 *
 * The helper holds no secret and judges nothing: the shell compares the nonce, and the visual
 * save machine validates and re-encodes every picture again. It starts no network request (a
 * page may load only what `ARTIFACT_SANDBOX_CSP` allows, and this file loads nothing).
 *
 * A page may call `window.pressbedShot.register({ target, slides })` to pick what is captured:
 * `target()` returns the element to draw (a canvas, an SVG or any element) and `slides` has
 * `count()` and `show(index)` so a deck can be walked one slide at a time.
 */
import { SHOT } from "./protocol.ts";

type Mime = "image/png" | "image/jpeg";

interface Slides {
  readonly count: () => number;
  readonly show: (index: number) => unknown;
}

interface Registration {
  readonly target?: () => unknown;
  readonly slides?: Slides;
}

interface Picture {
  readonly mime: Mime;
  readonly bytes: ArrayBuffer;
}

type Attempt<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

/** The same caps as the visual save machine: a bigger picture would be refused there anyway. */
const MAX_SIDE = 8192;
const MAX_PIXELS = 16_000_000;
const MAX_SLIDES = 200;
const NONCE = /^[A-Za-z0-9_-]{16,64}$/u;
const SVG_NS = "http://www.w3.org/2000/svg";
const XHTML_NS = "http://www.w3.org/1999/xhtml";
const SETTLE_MS = 60;

let registration: Registration = {};
let busy = false;

const ok = <T>(value: T): Attempt<T> => ({ ok: true, value });
const refuse = (error: string): Attempt<never> => ({ ok: false, error });

/** Run `work`. A throw or a rejection (a tainted canvas, an odd page) becomes a refusal. No `try` is needed. */
const guarded = <T>(work: () => Promise<Attempt<T>>): Promise<Attempt<T>> =>
  Promise.resolve()
    .then(work)
    .then(
      (value) => value,
      () => refuse("capture failed"),
    );

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });

/** Two frames and a short pause, so a slide that was just shown has painted. */
const settle = (): Promise<void> =>
  new Promise<void>((resolve) => {
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        resolve();
      });
    });
  }).then(() => sleep(SETTLE_MS));

const isMime = (value: unknown): value is Mime => value === "image/png" || value === "image/jpeg";

const sizeOf = (element: Element): { readonly width: number; readonly height: number } => {
  if (element instanceof HTMLCanvasElement) {
    return { width: element.width, height: element.height };
  }
  if (element === document.documentElement) {
    return {
      width: Math.max(element.scrollWidth, window.innerWidth),
      height: Math.max(element.scrollHeight, window.innerHeight),
    };
  }
  const box = element.getBoundingClientRect();
  return { width: Math.ceil(box.width), height: Math.ceil(box.height) };
};

/** A scale that keeps the picture inside the side and pixel caps. */
const scaleFor = (width: number, height: number): number => {
  const wanted = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
  const bySide = MAX_SIDE / Math.max(width, height);
  const byArea = Math.sqrt(MAX_PIXELS / (width * height));
  return Math.min(wanted, bySide, byArea);
};

const loadImage = (url: string): Promise<HTMLImageElement | undefined> =>
  new Promise((resolve) => {
    const image = new Image();
    image.onload = () => {
      resolve(image);
    };
    image.onerror = () => {
      resolve(undefined);
    };
    image.src = url;
  });

/** Copy the computed style of `source` onto `copy`, node by node, so the clone looks the same alone. */
const inlineStyles = (source: Element, copy: Element): void => {
  const computed = window.getComputedStyle(source);
  if (copy instanceof HTMLElement || copy instanceof SVGElement) {
    let text = "";
    for (const name of computed) {
      text += `${name}:${computed.getPropertyValue(name)};`;
    }
    copy.setAttribute("style", text);
  }
  const from = Array.from(source.children);
  const to = Array.from(copy.children);
  from.forEach((child, index) => {
    const twin = to[index];
    if (twin !== undefined) {
      inlineStyles(child, twin);
    }
  });
};

/** A clone with no script, no frame, no handler, and every canvas turned into a still picture. */
const cleanClone = (element: Element): Element => {
  const copy = element.cloneNode(true) as Element;
  inlineStyles(element, copy);
  for (const doomed of Array.from(copy.querySelectorAll("script, iframe, object, embed, link"))) {
    doomed.remove();
  }
  for (const node of [copy, ...Array.from(copy.querySelectorAll("*"))]) {
    for (const name of node.getAttributeNames()) {
      if (name.startsWith("on")) {
        node.removeAttribute(name);
      }
    }
  }
  const live = Array.from(element.querySelectorAll("canvas"));
  Array.from(copy.querySelectorAll("canvas")).forEach((flat, index) => {
    const original = live[index];
    const still = document.createElementNS(XHTML_NS, "img");
    // A tainted canvas throws here; the whole capture then fails and says why.
    if (original !== undefined) {
      still.setAttribute("src", original.toDataURL("image/png"));
    }
    still.setAttribute("style", flat.getAttribute("style") ?? "");
    flat.replaceWith(still);
  });
  return copy;
};

/** An element as an SVG `foreignObject` picture. The page has no way to reach out from it. */
const elementImage = (
  element: Element,
  width: number,
  height: number,
): Promise<HTMLImageElement | undefined> => {
  const holder = document.createElementNS(SVG_NS, "svg");
  holder.setAttribute("xmlns", SVG_NS);
  holder.setAttribute("width", String(width));
  holder.setAttribute("height", String(height));
  const object = document.createElementNS(SVG_NS, "foreignObject");
  object.setAttribute("width", "100%");
  object.setAttribute("height", "100%");
  const body = cleanClone(element);
  body.setAttribute("xmlns", XHTML_NS);
  object.append(body);
  holder.append(object);
  const markup = new XMLSerializer().serializeToString(holder);
  return loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`);
};

const svgImage = (svg: SVGSVGElement, width: number, height: number) => {
  const copy = svg.cloneNode(true) as SVGSVGElement;
  copy.setAttribute("xmlns", SVG_NS);
  copy.setAttribute("width", String(width));
  copy.setAttribute("height", String(height));
  for (const doomed of Array.from(copy.querySelectorAll("script, foreignObject, image, use"))) {
    doomed.remove();
  }
  const markup = new XMLSerializer().serializeToString(copy);
  return loadImage(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`);
};

/** Draw `target` into a fresh canvas. */
const draw = async (target: Element, mime: Mime): Promise<Attempt<HTMLCanvasElement>> => {
  const { width, height } = sizeOf(target);
  if (!(width > 0 && height > 0)) {
    return refuse("nothing to capture");
  }
  const scale = scaleFor(width, height);
  const pixelsWide = Math.max(1, Math.floor(width * scale));
  const pixelsHigh = Math.max(1, Math.floor(height * scale));
  const canvas = document.createElement("canvas");
  canvas.width = pixelsWide;
  canvas.height = pixelsHigh;
  const context = canvas.getContext("2d");
  if (context === null) {
    return refuse("no 2d context");
  }
  if (mime === "image/jpeg") {
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, pixelsWide, pixelsHigh);
  }
  if (target instanceof HTMLCanvasElement) {
    context.drawImage(target, 0, 0, pixelsWide, pixelsHigh);
    return ok(canvas);
  }
  const image =
    target instanceof SVGSVGElement
      ? await svgImage(target, width, height)
      : await elementImage(target, width, height);
  if (image === undefined) {
    return refuse("the page could not be drawn");
  }
  context.drawImage(image, 0, 0, pixelsWide, pixelsHigh);
  return ok(canvas);
};

/** Re-encode through `OffscreenCanvas`: the bytes that leave hold decoded pixels and nothing else. */
const encode = async (source: HTMLCanvasElement, mime: Mime): Promise<Attempt<Picture>> => {
  const flat = new OffscreenCanvas(source.width, source.height);
  const context = flat.getContext("2d");
  if (context === null) {
    return refuse("no 2d context");
  }
  if (mime === "image/jpeg") {
    context.fillStyle = "#ffffff";
    context.fillRect(0, 0, source.width, source.height);
  }
  context.drawImage(source, 0, 0);
  const blob = await flat.convertToBlob({ type: mime, quality: 0.92 });
  if (blob.type !== mime) {
    return refuse("the browser cannot encode this format");
  }
  return ok({ mime, bytes: await blob.arrayBuffer() });
};

const targetElement = async (): Promise<Element> => {
  const chosen: unknown = registration.target?.();
  const resolved: unknown = chosen instanceof Promise ? await chosen : chosen;
  return resolved instanceof Element ? resolved : document.documentElement;
};

const takeOne = async (mime: Mime): Promise<Attempt<Picture>> => {
  await settle();
  const drawn = await draw(await targetElement(), mime);
  return drawn.ok ? encode(drawn.value, mime) : drawn;
};

const takeSlides = async (mime: Mime, wanted: number): Promise<Attempt<ReadonlyArray<Picture>>> => {
  const slides = registration.slides;
  if (slides === undefined) {
    return refuse("this page has no slides to capture");
  }
  const total = Math.min(MAX_SLIDES, Math.max(0, Math.floor(slides.count())), wanted);
  const pictures: Array<Picture> = [];
  for (let index = 0; index < total; index += 1) {
    await slides.show(index);
    const picture = await takeOne(mime);
    if (!picture.ok) {
      return picture;
    }
    pictures.push(picture.value);
  }
  return ok(pictures);
};

interface Request {
  readonly nonce: string;
  readonly mime: Mime;
  readonly slides: number | undefined;
}

/** A well-formed request, or `undefined`. */
const readRequest = (data: unknown): Request | undefined => {
  if (typeof data !== "object" || data === null) {
    return undefined;
  }
  const { type, nonce, mime, slides } = data as Record<string, unknown>;
  if (type !== SHOT || typeof nonce !== "string" || !NONCE.test(nonce)) {
    return undefined;
  }
  const count =
    typeof slides === "number" && Number.isInteger(slides) && slides > 0 ? slides : undefined;
  return { nonce, mime: isMime(mime) ? mime : "image/png", slides: count };
};

const answer = async (request: Request, port: MessagePort): Promise<void> => {
  const { nonce, mime } = request;
  if (request.slides === undefined) {
    const one = await guarded(() => takeOne(mime));
    if (one.ok) {
      port.postMessage({ nonce, mime: one.value.mime, bytes: one.value.bytes }, [one.value.bytes]);
    } else {
      port.postMessage({ nonce, error: one.error });
    }
    return;
  }
  const many = await guarded(() => takeSlides(mime, request.slides ?? 0));
  if (many.ok) {
    port.postMessage(
      { nonce, captures: many.value },
      many.value.map((picture) => picture.bytes),
    );
  } else {
    port.postMessage({ nonce, error: many.error });
  }
};

window.addEventListener("message", (event: MessageEvent) => {
  const port = event.ports[0];
  if (event.source !== window.parent || port === undefined) {
    return;
  }
  const request = readRequest(event.data);
  if (request === undefined) {
    return;
  }
  if (busy) {
    port.postMessage({ nonce: request.nonce, error: "busy" });
    return;
  }
  busy = true;
  void answer(request, port).then(() => {
    busy = false;
    port.close();
  });
});

const register = (next: Registration): void => {
  registration = { ...next };
};

Object.defineProperty(window, "pressbedShot", {
  value: Object.freeze({ ready: true, register }),
  enumerable: false,
  configurable: false,
});
