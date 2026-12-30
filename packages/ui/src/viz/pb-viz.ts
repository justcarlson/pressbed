/**
 * pb-viz runtime bridge (Wave 4 · Slice 4B).
 *
 * Browser-only, zero-Node, zero-Effect TypeScript. Bundled minified it stays at or below 8 KiB:
 * live theme probing, sRGB → linear conversion, shared figure state, Explore-mode input lock,
 * stage lifecycle observers, and the `<figure data-slot="viz">` poster contract.
 */
export type Rgba = readonly [number, number, number, number];

const clamp = (value: number, min: number, max: number): number =>
  Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min;

/** Convert one 0..1 sRGB channel to linear light (Three.js / WebGL color space). */
export const srgbChannelToLinear = (c: number): number => {
  const v = clamp(c, 0, 1);
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
};

/** Convert 0..1 sRGB channels to linear light. */
export const rgbToLinear = (r: number, g: number, b: number): [number, number, number] => [
  srgbChannelToLinear(r),
  srgbChannelToLinear(g),
  srgbChannelToLinear(b),
];

const parseHex = (hex: string): Rgba => {
  if (!/^[0-9a-f]+$/u.test(hex) || ![3, 4, 6, 8].includes(hex.length)) return [0, 0, 0, 0];
  const full = hex.length < 5 ? [...hex].map((ch) => ch + ch).join("") : hex;
  const n = Number.parseInt(full.slice(0, 6), 16);
  return [
    (n >> 16) & 255,
    (n >> 8) & 255,
    n & 255,
    full.length === 8 ? Number.parseInt(full.slice(6), 16) / 255 : 1,
  ];
};

const parseComponent = (part: string, srgb: boolean): number =>
  clamp(
    part.endsWith("%")
      ? Number.parseFloat(part) * 2.55
      : Number.parseFloat(part) * (srgb ? 255 : 1),
    0,
    255,
  );

const parseAlpha = (part: string | undefined): number => {
  if (part === undefined) return 1;
  return clamp(part.endsWith("%") ? Number.parseFloat(part) / 100 : Number.parseFloat(part), 0, 1);
};

const splitArgs = (body: string): ReadonlyArray<string> =>
  body
    .replaceAll("/", " ")
    .split(/[\s,]+/u)
    .filter((part) => part.length > 0);

const parseFn = (body: string, srgb: boolean): Rgba => {
  const parts = splitArgs(body);
  return [
    parseComponent(parts[0] ?? "0", srgb),
    parseComponent(parts[1] ?? "0", srgb),
    parseComponent(parts[2] ?? "0", srgb),
    parseAlpha(parts[3]),
  ];
};

/** Parse a CSS color in hex, rgb()/rgba(), or color(srgb …) form into 0..255 RGB and 0..1 alpha. */
export const parseRgbColor = (cssColor: string): Rgba => {
  const source = cssColor.trim().toLowerCase();
  if (source === "transparent") return [0, 0, 0, 0];
  if (source.startsWith("#")) return parseHex(source.slice(1));
  const rgb = source.match(/^rgba?\(([^)]*)\)$/u);
  if (rgb !== null) return parseFn(rgb[1] ?? "", false);
  const srgb = source.match(/^color\(\s*srgb\s+([^)]*)\)$/u);
  if (srgb !== null) return parseFn(srgb[1] ?? "", true);
  return [0, 0, 0, 0];
};

export interface FigureTheme {
  readonly background: string;
  readonly foreground: string;
  readonly mutedForeground: string;
  readonly primary: string;
  readonly border: string;
  readonly viz: ReadonlyArray<string>;
  readonly fontFamily: string;
  readonly monoFamily: string;
  readonly colorScheme: "light" | "dark";
  readonly dark: boolean;
  readonly reducedMotion: boolean;
}

const listen = <E extends Event>(
  target: EventTarget,
  type: string,
  fn: (event: E) => void,
  options?: AddEventListenerOptions,
): (() => void) => {
  target.addEventListener(type, fn as EventListener, options);
  return () => target.removeEventListener(type, fn as EventListener, options);
};

const probeColor = (el: HTMLElement, property: string, fallback?: string): string => {
  const computed = getComputedStyle(el);
  const direct = computed.getPropertyValue(property).trim();
  if (typeof document === "undefined") return direct || "rgb(0, 0, 0)";
  const probe = document.createElement("span");
  probe.style.cssText = `position:absolute;visibility:hidden;pointer-events:none;color:var(${property}${fallback === undefined ? "" : `, var(${fallback})`})`;
  el.appendChild(probe);
  const live = getComputedStyle(probe).color;
  probe.remove();
  if (live.length > 0 && live !== "transparent" && live !== "rgba(0, 0, 0, 0)") return live;
  return direct || "rgb(0, 0, 0)";
};

const matchMediaQuery = (query: string): MediaQueryList | undefined =>
  typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(query)
    : undefined;

/** Resolve live computed pack colors, viz aliases, fonts and light/dark state for a figure. */
export const probeFigureTheme = (el: HTMLElement): FigureTheme => {
  const computed = getComputedStyle(el);
  const background = probeColor(el, "--background");
  const viz: Array<string> = [];
  for (let index = 1; index <= 8; index++) {
    viz.push(probeColor(el, `--viz-${index}`, `--chart-${index}`));
  }
  const [r, g, b] = parseRgbColor(background);
  const dark =
    0.2126 * srgbChannelToLinear(r / 255) +
      0.7152 * srgbChannelToLinear(g / 255) +
      0.0722 * srgbChannelToLinear(b / 255) <
    0.3;
  const mono = computed.getPropertyValue("--mono").trim();
  return {
    background,
    foreground: probeColor(el, "--foreground"),
    mutedForeground: probeColor(el, "--muted-foreground"),
    primary: probeColor(el, "--primary"),
    border: probeColor(el, "--border"),
    viz,
    fontFamily: computed.fontFamily,
    monoFamily: mono.length > 0 ? mono : "ui-monospace, SFMono-Regular, Menlo, monospace",
    colorScheme: dark ? "dark" : "light",
    dark,
    reducedMotion: matchMediaQuery("(prefers-reduced-motion: reduce)")?.matches === true,
  };
};

export interface VizStore<T> {
  get(): T;
  set(next: T | ((previous: T) => T)): T;
  subscribe(listener: (value: T) => void): () => void;
}

/** Reactive shared state store linking sliders, filters, marks and inspectors by stable ID. */
export const createVizStore = <T>(initial: T): VizStore<T> => {
  let value = initial;
  const listeners = new Set<(next: T) => void>();
  return {
    get: () => value,
    set: (next) => {
      const resolved = typeof next === "function" ? (next as (prev: T) => T)(value) : next;
      if (Object.is(resolved, value)) return value;
      value = resolved;
      for (const listener of listeners) listener(value);
      return value;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};

export interface ExploreOptions {
  readonly trigger?: HTMLElement;
  readonly done?: HTMLElement;
  readonly onExploreChange?: (exploring: boolean) => void;
  readonly onOrbit?: (dx: number, dy: number) => void;
  readonly onZoom?: (factor: number) => void;
  readonly onPointer?: (x: number, y: number, phase: "down" | "move" | "up") => void;
}

export interface ExploreController {
  readonly exploring: boolean;
  enter(): void;
  exit(): void;
  toggle(): void;
  handleKey(event: KeyboardEvent): void;
  destroy(): void;
}

/** Explore mode: outside it wheel/touch scroll and browser zoom are never prevented. */
export const createExploreController = (
  stage: HTMLElement,
  options: ExploreOptions = {},
): ExploreController => {
  let exploring = false;
  let dragging = false;
  let pointerId = -1;
  let lastX = 0;
  let lastY = 0;

  const apply = (next: boolean): void => {
    if (next === exploring) return;
    exploring = next;
    if (exploring) stage.setAttribute("data-exploring", "true");
    else stage.removeAttribute("data-exploring");
    stage.style.touchAction = exploring ? "none" : "";
    options.trigger?.setAttribute("aria-pressed", exploring ? "true" : "false");
    if (options.done !== undefined) options.done.hidden = !exploring;
    options.onExploreChange?.(exploring);
  };

  const onWheel = (event: WheelEvent): void => {
    if (!exploring) return;
    event.preventDefault();
    options.onZoom?.(Math.exp(-event.deltaY * 0.0025));
  };
  const onPointerDown = (event: PointerEvent): void => {
    if (!exploring) return;
    event.preventDefault();
    dragging = true;
    pointerId = event.pointerId;
    lastX = event.clientX;
    lastY = event.clientY;
    options.onPointer?.(event.clientX, event.clientY, "down");
  };
  const onPointerMove = (event: PointerEvent): void => {
    if (!exploring || !dragging || event.pointerId !== pointerId) return;
    event.preventDefault();
    options.onOrbit?.(event.clientX - lastX, event.clientY - lastY);
    lastX = event.clientX;
    lastY = event.clientY;
    options.onPointer?.(event.clientX, event.clientY, "move");
  };
  const onPointerUp = (event: PointerEvent): void => {
    if (!dragging || event.pointerId !== pointerId) return;
    dragging = false;
    pointerId = -1;
    if (exploring) options.onPointer?.(event.clientX, event.clientY, "up");
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Escape" && exploring) {
      event.preventDefault();
      apply(false);
    }
  };

  const offs: Array<() => void> = [
    listen<WheelEvent>(stage, "wheel", onWheel, { passive: false }),
    listen<PointerEvent>(stage, "pointerdown", onPointerDown),
    listen<PointerEvent>(stage, "pointermove", onPointerMove),
    listen<PointerEvent>(stage, "pointerup", onPointerUp),
    listen<PointerEvent>(stage, "pointercancel", onPointerUp),
    listen<KeyboardEvent>(stage, "keydown", onKeyDown),
  ];
  if (typeof document !== "undefined") {
    offs.push(listen<KeyboardEvent>(document, "keydown", onKeyDown));
  }
  if (options.trigger !== undefined) {
    offs.push(listen(options.trigger, "click", () => apply(!exploring)));
  }
  if (options.done !== undefined) {
    offs.push(listen(options.done, "click", () => apply(false)));
  }

  return {
    get exploring() {
      return exploring;
    },
    enter: () => apply(true),
    exit: () => apply(false),
    toggle: () => apply(!exploring),
    handleKey: onKeyDown,
    destroy: () => {
      apply(false);
      for (const off of offs) off();
    },
  };
};

export interface StageSize {
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
}

export interface StageLifecycleCallbacks {
  readonly onResize?: (size: StageSize) => void;
  readonly onVisibilityChange?: (visible: boolean) => void;
  readonly onReducedMotionChange?: (reduced: boolean) => void;
  readonly onColorSchemeChange?: (dark: boolean) => void;
  readonly onPrintChange?: (printing: boolean) => void;
  readonly onPosterRestore?: () => void;
  readonly onContextLost?: () => void;
  readonly onContextRestored?: () => void;
  readonly onOrbit?: (dx: number, dy: number) => void;
  readonly onZoom?: (factor: number) => void;
  readonly onReset?: () => void;
  readonly onEscape?: () => void;
  readonly onKey?: (key: string, event: KeyboardEvent) => void;
}

export interface StageLifecycle {
  readonly announce: (text: string) => void;
  readonly dpr: () => number;
  readonly destroy: () => void;
}

const ANNOUNCER_STYLE =
  "position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0";

const ensureAnnouncer = (figure: HTMLElement): HTMLElement => {
  const existing =
    Array.from(figure.querySelectorAll<HTMLElement>("[data-viz-announcer]")).find(
      (el) =>
        !figure.matches('figure[data-slot="viz"]') ||
        el.closest('figure[data-slot="viz"]') === figure,
    ) ?? null;
  if (existing !== null) return existing;
  const node = document.createElement("span");
  node.setAttribute("data-viz-announcer", "");
  node.setAttribute("aria-live", "polite");
  node.setAttribute("aria-atomic", "true");
  node.setAttribute("style", ANNOUNCER_STYLE);
  figure.appendChild(node);
  return node;
};

/** Wire Resize/Intersection observers, theme/media listeners, print and context-loss hooks. */
export const observeStageLifecycle = (
  figure: HTMLElement,
  stage: HTMLElement,
  callbacks: StageLifecycleCallbacks = {},
): StageLifecycle => {
  const offs: Array<() => void> = [];
  let dpr = 1;

  const measure = (): void => {
    dpr = typeof window === "undefined" ? 1 : Math.min(window.devicePixelRatio || 1, 2);
    const rect = stage.getBoundingClientRect();
    callbacks.onResize?.({
      width: rect.width > 0 ? rect.width : stage.clientWidth,
      height: rect.height > 0 ? rect.height : stage.clientHeight,
      dpr,
    });
  };
  measure();

  if (typeof ResizeObserver !== "undefined") {
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    offs.push(() => observer.disconnect());
  } else if (typeof window !== "undefined") {
    offs.push(listen(window, "resize", measure));
  }

  if (typeof IntersectionObserver !== "undefined") {
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry !== undefined) callbacks.onVisibilityChange?.(entry.isIntersecting);
    });
    observer.observe(stage);
    offs.push(() => observer.disconnect());
  }

  const listenMedia = (query: string, handler: (matches: boolean) => void): void => {
    const media = matchMediaQuery(query);
    if (media !== undefined) {
      offs.push(listen<MediaQueryListEvent>(media, "change", (event) => handler(event.matches)));
    }
  };
  listenMedia("(prefers-reduced-motion: reduce)", (reduced) =>
    callbacks.onReducedMotionChange?.(reduced),
  );
  listenMedia("(prefers-color-scheme: dark)", (dark) => callbacks.onColorSchemeChange?.(dark));

  if (typeof window !== "undefined") {
    const print = (on: boolean) => (): void => {
      callbacks.onPrintChange?.(on);
      callbacks.onPosterRestore?.();
    };
    offs.push(
      listen(window, "beforeprint", print(true)),
      listen(window, "afterprint", print(false)),
    );
  }

  const lost = (event: Event): void => {
    event.preventDefault();
    callbacks.onContextLost?.();
    callbacks.onPosterRestore?.();
  };
  const restored = (): void => {
    callbacks.onContextRestored?.();
  };
  const targets: Array<EventTarget> = [stage];
  if (typeof stage.querySelectorAll === "function") {
    targets.push(...stage.querySelectorAll("canvas"));
  }
  for (const target of targets) {
    offs.push(
      listen(target, "webglcontextlost", lost),
      listen(target, "webglcontextrestored", restored),
    );
  }

  const announcer = typeof document !== "undefined" ? ensureAnnouncer(figure) : undefined;
  const announce = (text: string): void => {
    if (announcer !== undefined) announcer.textContent = text;
  };

  const arrows: Readonly<Record<string, readonly [number, number]>> = {
    ArrowLeft: [-1, 0],
    ArrowRight: [1, 0],
    ArrowUp: [0, -1],
    ArrowDown: [0, 1],
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    const key = event.key;
    callbacks.onKey?.(key, event);
    const arrow = arrows[key];
    if (arrow !== undefined) {
      callbacks.onOrbit?.(arrow[0], arrow[1]);
      event.preventDefault();
      return;
    }
    if (key === "+" || key === "=") {
      callbacks.onZoom?.(1.25);
      event.preventDefault();
      return;
    }
    if (key === "-") {
      callbacks.onZoom?.(0.8);
      event.preventDefault();
      return;
    }
    if (key === "r" || key === "R") {
      callbacks.onReset?.();
      event.preventDefault();
      return;
    }
    if (key === "Escape") callbacks.onEscape?.();
  };
  offs.push(listen<KeyboardEvent>(stage, "keydown", onKeyDown));

  return {
    announce,
    dpr: () => dpr,
    destroy: () => {
      for (const off of offs) off();
      offs.length = 0;
    },
  };
};

export interface MountVizContext {
  readonly figure: HTMLElement;
  readonly stage: HTMLElement | null;
  readonly poster: Element | null;
  markReady(): void;
  fail(): void;
  restorePoster(): void;
  announce(text: string): void;
}

export interface MountVizHandle {
  readonly announce: (text: string) => void;
  readonly restorePoster: () => void;
  readonly isReady: () => boolean;
  readonly destroy: () => void;
}

/** Keep the static poster visible until the runtime paints its first frame; restore on failure. */
export const mountVizFigure = (
  figure: HTMLElement,
  mountFn: (context: MountVizContext) => void | (() => void) | Promise<void>,
): MountVizHandle => {
  const poster = figure.querySelector("[data-viz-poster], svg");
  const stage = figure.querySelector<HTMLElement>("[data-viz-stage], [data-viz-mount]");
  const offs: Array<() => void> = [];
  let ready = false;
  let wantedReady = false;
  let destroyed = false;
  let prePrintReady = false;
  let prePrintState = "pending";
  const reduced = (): boolean =>
    matchMediaQuery("(prefers-reduced-motion: reduce)")?.matches === true;

  const setPosterVisible = (visible: boolean): void => {
    if (poster === null) return;
    if (visible) {
      poster.removeAttribute("hidden");
      if ("style" in poster) (poster as HTMLElement).style.display = "";
    } else {
      poster.setAttribute("hidden", "");
      if ("style" in poster) (poster as HTMLElement).style.display = "none";
    }
  };
  const showPoster = (state: string): void => {
    setPosterVisible(true);
    figure.dataset.vizState = state;
    figure.dataset.vizReady = "false";
  };
  const markReady = (): void => {
    if (destroyed) return;
    wantedReady = true;
    if (reduced()) {
      showPoster("reduced-motion");
      return;
    }
    ready = true;
    setPosterVisible(false);
    figure.dataset.vizState = "ready";
    figure.dataset.vizReady = "true";
  };
  const restorePosterState = (state: string): void => {
    ready = false;
    showPoster(state);
  };

  const announcer = typeof document !== "undefined" ? ensureAnnouncer(figure) : undefined;
  const announce = (text: string): void => {
    if (announcer !== undefined) announcer.textContent = text;
  };
  const context: MountVizContext = {
    figure,
    stage,
    poster,
    markReady,
    fail: () => restorePosterState("error"),
    restorePoster: () => restorePosterState("poster"),
    announce,
  };

  if (typeof document !== "undefined") {
    const media = matchMediaQuery("(prefers-reduced-motion: reduce)");
    if (media !== undefined) {
      offs.push(
        listen<MediaQueryListEvent>(media, "change", (event) => {
          if (event.matches) restorePosterState("reduced-motion");
          else if (wantedReady) markReady();
        }),
      );
    }
    if (typeof window !== "undefined") {
      offs.push(
        listen(window, "beforeprint", () => {
          prePrintReady = ready;
          prePrintState = figure.dataset.vizState ?? "pending";
          restorePosterState("print");
        }),
        listen(window, "afterprint", () => {
          if (prePrintReady && !reduced()) markReady();
          else restorePosterState(prePrintState);
        }),
      );
    }
    const lost = (event: Event): void => {
      event.preventDefault();
      restorePosterState("context-lost");
    };
    const targets: Array<EventTarget> = [figure];
    if (typeof figure.querySelectorAll === "function") {
      targets.push(...figure.querySelectorAll("canvas"));
    }
    for (const target of targets) offs.push(listen(target, "webglcontextlost", lost));
  }

  showPoster("pending");
  if (reduced()) showPoster("reduced-motion");
  const result = mountFn(context);
  if (typeof result === "function") {
    offs.push(result);
  } else if (result !== undefined) {
    result.then(undefined, () => restorePosterState("error"));
  }
  return {
    announce,
    restorePoster: () => restorePosterState("poster"),
    isReady: () => ready,
    destroy: () => {
      destroyed = true;
      for (const off of offs) off();
      offs.length = 0;
    },
  };
};
