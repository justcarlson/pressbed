/* oxlint-disable executor/no-json-parse,executor/no-try-catch-or-throw -- browser-only runtime parsing inline data-viz-data JSON */
import type { PlotDatum, PlotSpec, PlotMark } from "./plot-adapter.ts";
import { createExploreController, observeStageLifecycle, probeFigureTheme } from "./pb-viz.ts";
import {
  computeBollinger,
  computeDrawdown,
  computeEma,
  computeRsi,
  computeSma,
  computeVwap,
  computeWaterfallSpans,
  normalizeSeries,
} from "./finance-math.ts";
import {
  formatFinanceDelta,
  formatFinanceValue as format,
  formatTimeFull,
  type NumberFormatConfig,
} from "./finance-format.ts";

const { min, max, abs, round } = Math;

type Root = Document | HTMLElement;
type Stop = () => void;
type Figure = HTMLElement & { stepCount?: number; setStep?: (n: number) => void };
const charts = 'figure[data-slot="viz"][data-pb-chart]';
const slideSelector = '[data-slot="slide"]';
const deckSelector = '[data-slot="deck"]';
const hooks = (node: HTMLElement | SVGElement) => node.dataset;
const bounds = (el: Element) => el.getBoundingClientRect();
const first = <T extends Element = HTMLElement>(parent: ParentNode, selector: string) =>
  parent.querySelector<T>(selector);
const all = <T extends Element = HTMLElement>(parent: ParentNode, selector: string) =>
  Array.from(parent.querySelectorAll<T>(selector));
const clamp = (n: number, high: number, low = 0) => max(low, min(n, high));
const attr = (node: Element, name: string, value: string | boolean | number | undefined) => {
  if (value === false || value === undefined) node.removeAttribute(name);
  else node.setAttribute(name, String(value));
};
const pressed = (node: Element, state: boolean) => attr(node, "aria-pressed", String(state));
const html = <T extends keyof HTMLElementTagNameMap>(tag: T, hook?: string, text = "") => {
  const node = document.createElement(tag);
  if (hook) attr(node, "data-" + hook, "");
  node.textContent = text;
  return node;
};
const button = (parent: Element, label: string, click?: Stop) => {
  const node = html("button", "", label);
  node.type = "button";
  if (click) node.addEventListener("click", click);
  parent.append(node);
  return node;
};
const eventScope = () => {
  const scope = new AbortController();
  const on = <T extends Event>(
    target: EventTarget,
    type: string,
    fn: (event: T) => void,
    capture = false,
  ) => {
    target.addEventListener(type, fn as EventListener, { capture, signal: scope.signal });
  };
  return { on, stop: () => scope.abort() };
};

const replay = (figure: Figure) => {
  hooks(figure).pbAnimState = "waiting";
  void bounds(figure);
  hooks(figure).pbAnimState = "play";
};

const buildSteps = (figure: Figure, count: number) => {
  let current = 1;
  figure.stepCount = max(
    1,
    count,
    ...all(figure, "[data-pb-step]").map((node) => Number(hooks(node).pbStep) || 0),
  );
  figure.setStep = (step) => {
    if (figure.stepCount === 1) return;
    current = step;
    hooks(figure).pbStepsActive = "true";
    for (const mark of all(figure, "[data-pb-step]")) {
      const hide = Number(hooks(mark).pbStep) > step;
      if (!hide && hooks(mark).pbStepHidden) {
        const display = mark.style.display;
        mark.style.display = "none";
        void bounds(mark);
        mark.style.display = display;
      }
      attr(mark, "data-pb-step-hidden", hide);
    }
  };
  return () => {
    if (hooks(figure).pbStepsActive) figure.setStep?.(current);
  };
};

const mountDeck = (deck: HTMLElement): Stop => {
  const slides = all(deck, slideSelector);
  const state = deck.dataset;
  const hash = window.location.hash;
  if (/^#(?:obs|present)\b|obs=1/u.test(hash)) state.deckHud = "hidden";
  state.deckReady = "true";
  const unmount = initPbCharts(deck);
  const { on, stop } = eventScope();
  const controls = html("div", "deck-controls");
  const counter = html("span", "deck-counter");
  const dots = html("span", "deck-dots");
  const progress = html("div", "deck-progress");
  const veil = html("div", "deck-blackout-veil");
  const live = html("span", "deck-announcer");
  attr(live, "aria-live", "polite");
  live.style.cssText =
    "position:absolute;clip-path:inset(50%);width:1px;height:1px;overflow:hidden";
  const figures = slides.map((slide) => all<Figure>(slide, charts + ",figure[data-pb-animate]"));
  const counts = figures.map((group) => max(1, ...group.map((f) => f.stepCount ?? 1)));
  let current = 0;
  let step = 1;
  const active = () => figures[current]!;
  const overview = () => state.deckOverview === "open";
  const pad = (n: number) => String(n).padStart(2, "0");
  const update = () => {
    const count = counts[current]!;
    for (const chart of active()) chart.setStep?.(step);
    counter.textContent = pad(current + 1) + " / " + pad(slides.length);
    progress.style.inlineSize = ((current + step / count) / slides.length) * 100 + "%";
    live.textContent =
      "Slide " + counter.textContent + (count > 1 ? ", step " + step + " of " + count : "");
    [...dots.children].forEach((dot, i) => attr(dot, "aria-current", i === current));
  };
  const show = (index: number, backward = false) => {
    if (!slides[index]) return;
    delete state.deckOverview;
    current = index;
    step = backward ? counts[index]! : 1;
    slides.forEach((slide, i) => {
      const visible = current === i;
      attr(slide, "data-slide-active", visible);
      attr(slide, "aria-hidden", String(!visible));
      for (const f of figures[i]!) hooks(f).pbAnimState = "waiting";
      if (!visible && slide.contains(document.activeElement))
        (document.activeElement as HTMLElement)?.blur();
    });
    update();
    active().forEach(replay);
  };
  const move = (delta: number) => {
    const n = step + delta;
    if (!overview() && n >= 1 && n <= counts[current]!) {
      step = n;
      update();
      return;
    }
    show(current + delta, delta < 0);
  };
  const revealAll = () => {
    for (const f of figures.flat()) {
      delete hooks(f).pbAnimState;
      delete hooks(f).pbStepsActive;
    }
  };
  const grid = () => {
    if (overview()) {
      show(current);
      return;
    }
    state.deckOverview = "open";
    for (const slide of slides) attr(slide, "aria-hidden", "false");
    revealAll();
  };
  const doc = document.documentElement;
  const prev = () => move(-1);
  const next = () => move(1);
  const actions: Record<string, Stop> = {
    arrowleft: prev,
    pageup: prev,
    arrowright: next,
    pagedown: next,
    " ": next,
    home: () => show(0),
    end: () => show(slides.length - 1),
    r: () => active().forEach((f) => f.dispatchEvent(new CustomEvent("pb:replay"))),
    g: grid,
    o: grid,
    h: () => attr(deck, "data-deck-hud", state.deckHud !== "hidden" && "hidden"),
    b: () => attr(deck, "data-deck-blackout", state.deckBlackout !== "true"),
    t: () => {
      const next =
        (hooks(doc).uiMode || getComputedStyle(doc).colorScheme) === "dark" ? "light" : "dark";
      hooks(doc).uiMode = next;
      doc.style.colorScheme = next;
    },
    f: () => {
      const change = document.fullscreenElement
        ? document.exitFullscreen?.()
        : doc.requestFullscreen?.();
      void change?.then(undefined, () => {
        live.textContent = "Fullscreen unavailable";
      });
    },
    escape: () => {
      delete state.deckBlackout;
      if (overview()) grid();
    },
  };
  button(controls, "Prev", prev);
  controls.append(counter, dots);
  for (const _slide of slides) dots.append(html("span"));
  button(controls, "Next", next);
  for (const name of ["Replay R", "Theme T", "Grid G", "HUD H", "Fullscreen F"]) {
    button(controls, name, actions[name.slice(-1).toLowerCase()]);
  }
  deck.append(controls, progress, veil, live);
  state.deckReady = "true";
  show(clamp(Number(/^#(?:slide-)?(\d+)/u.exec(hash)?.[1] ?? 1) - 1, slides.length - 1));
  on<KeyboardEvent>(window, "keydown", (e) => {
    const target = e.target as HTMLElement;
    if (
      e.defaultPrevented ||
      e.ctrlKey ||
      e.altKey ||
      e.metaKey ||
      target.closest?.("input,textarea,select,[contenteditable=true]")
    )
      return;
    const key = e.key.toLowerCase();
    if (target.closest?.("[data-pb-stage]") && key.startsWith("arrow")) return;
    const action = /^[1-9]$/u.test(key)
      ? () => show(Number(key) - 1)
      : Object.hasOwn(actions, key) && actions[key];
    if (action) {
      e.preventDefault();
      action();
    }
  });
  on(
    deck,
    "click",
    (event) => {
      const slide = (event.target as HTMLElement).closest<HTMLElement>(slideSelector);
      if (!slide || !overview()) return;
      event.preventDefault();
      event.stopPropagation();
      show(slides.indexOf(slide));
    },
    true,
  );
  let touch: Touch | undefined;
  on<TouchEvent>(deck, "touchstart", (event) => {
    touch =
      (event.target as HTMLElement).closest('[data-exploring="true"]') || event.touches.length !== 1
        ? undefined
        : event.touches[0];
  });
  on<TouchEvent>(deck, "touchend", (event) => {
    const end = event.changedTouches[0];
    if (!touch || !end) return;
    const dx = touch.clientX - end.clientX;
    if (abs(dx) > max(50, abs(touch.clientY - end.clientY))) move(Math.sign(dx));
    touch = undefined;
  });
  return () => {
    unmount();
    stop();
    for (const node of [controls, progress, veil, live]) node.remove();
    for (const key of ["deckReady", "deckHud", "deckOverview", "deckBlackout"]) delete state[key];
    for (const slide of slides) {
      slide.removeAttribute("aria-hidden");
      delete hooks(slide).slideActive;
    }
    revealAll();
  };
};

/** Upgrade decks and release only charts mounted by this call on teardown. */
export const initPbDecks = (root: Root = document): Stop => {
  const stops = all(root, deckSelector)
    .filter((deck) => !hooks(deck).deckReady && first(deck, slideSelector))
    .map(mountDeck);
  return () => stops.forEach((stop) => stop());
};

type SyncMessage = { sourceId: Figure; ts: number | undefined; label: string; index: number };
type SyncHandler = (message: SyncMessage) => void;
const groups = new Map<string, Set<SyncHandler>>();
type Rows = readonly PlotDatum[];
type Point = {
  d: PlotDatum;
  index: number;
  key: string | number;
  ts: number | undefined;
  value: number;
  x: number;
  y: number;
  layer: string;
};
const percent = { kind: "percentChange" } as const;
const price = (d: PlotDatum) => d.close ?? d.p50 ?? d.median ?? d.y;
const lines = /^(line|sparkline|area|step)$/u;
const candles = /^(candlestick|ohlc|heikinAshi)$/u;
const timed = (spec: PlotSpec) => spec.xScale === "time" || spec.xScale === "tradingTime";
const pointsFor = (rows: Rows, time: boolean, svg?: SVGSVGElement) => {
  const ids = new Map(rows.map((d, i) => [d.id, i]));
  const hits = new Map<number, SVGElement>();
  if (svg) {
    for (const node of all<SVGElement>(svg, "[data-viz-id],[data-pb-pt]")) {
      const index = ids.get(hooks(node).vizId ?? "") ?? Number(hooks(node).pbIndex);
      if (!hits.has(index) || node.hasAttribute("data-pb-pt")) hits.set(index, node);
    }
  }
  return rows.map((d, index): Point => {
    const hit = hits.get(index);
    const get = (name: string) => hit?.getAttribute(name);
    const at = (axis: string, size: string) =>
      Number(
        get("data-pb-" + axis) ??
          get("c" + axis) ??
          get(axis + "1") ??
          Number(get(axis) ?? NaN) + Number(get(size)) / 2,
      );
    // Posters already carry canonical UTC milliseconds, including trading dates.
    const ts = hit?.dataset.pbTs
      ? Number(hit.dataset.pbTs)
      : time
        ? typeof d.x === "number"
          ? d.x
          : Date.parse(d.x ?? d.label)
        : undefined;
    return {
      d,
      index,
      ts,
      key: ts ?? d.x ?? d.label,
      value: price(d),
      x: at("x", "width"),
      y: at("y", "height"),
      layer: hit?.closest<SVGElement>("[data-pb-layer]")?.dataset.pbLayer ?? d.series ?? "",
    };
  });
};

type Indicator = {
  label: string;
  values: readonly (number | null)[];
  pane: boolean;
  mark: PlotMark;
};
const indicators = (spec: PlotSpec, rows: Rows) => {
  const result: Indicator[] = [];
  const values = rows.map(price);
  const panes: PlotMark[] = [...(spec.subPanes ?? [])];
  if (spec.marks.some((m) => m.showVolume) && !panes.some((m) => m.type === "volume"))
    panes.unshift({ type: "volume" });
  for (const mark of [...spec.marks, ...panes]) {
    const { type, period, fast, slow } = mark;
    const add = (label: string, series: Indicator["values"], pane = false) => {
      result.push({ label, values: series, pane, mark });
    };
    if (type === "sma") add("SMA", computeSma(values, period ?? 20));
    if (type === "ema") add("EMA", computeEma(values, period ?? 20));
    if (type === "vwap")
      add(
        "VWAP",
        computeVwap(
          rows.map((d, i) => {
            const close = values[i]!;
            return {
              open: close,
              high: d.high ?? close,
              low: d.low ?? close,
              close,
              volume: d.volume,
            };
          }),
        ),
      );
    if (type === "bollinger") {
      const bands = computeBollinger(values, period, mark.stdDev);
      for (const key of ["lower", "middle", "upper"] as const)
        add(
          "BB " + key,
          bands.map((b) => b[key]),
        );
    }
    if (type === "volume")
      add(
        "Vol",
        rows.map((d) => d.volume ?? d.y),
        true,
      );
    if (type === "drawdown") add("DD", computeDrawdown(values), true);
    if (type === "rsi") add("RSI", computeRsi(values, period), true);
    if (type === "macd") {
      // Only the MACD line is read here. The poster owns the signal and histogram.
      const long = computeEma(values, slow ?? 26);
      add(
        "MACD",
        computeEma(values, fast ?? 12).map((v, i) =>
          v === null || long[i] === null ? null : v - long[i]!,
        ),
        true,
      );
    }
  }
  return result;
};

const readout = (
  hud: HTMLElement,
  p: Point,
  visible: Point[],
  spec: PlotSpec,
  rows: Rows,
  extras: Indicator[],
  config: NumberFormatConfig | undefined,
) => {
  const { d, ts, index } = p;
  const show = (n: number | undefined | null) => format(n ?? NaN, config);
  const items: HTMLElement[] = [];
  const add = (label: string, value: string, change?: number) => {
    const item = html("span", "pb-hud-item");
    if (change !== undefined) hooks(item).pbSign = change > 0 ? "up" : change < 0 ? "down" : "flat";
    item.append(html("span", "", label), " ", html("span", "", value));
    items.push(item);
  };
  const date = ts !== undefined ? formatTimeFull(ts, ts % 86400000 !== 0) : d.label;
  add("", date);
  const primaryOscillator = spec.marks.some(
    (mark) => mark.type === "drawdown" || mark.type === "rsi" || mark.type === "macd",
  );
  if (primaryOscillator && !spec.marks.some((mark) => candles.test(mark.type))) {
    // Primary oscillator mark already reports its computed series via extras below.
  } else if (
    d.open !== undefined &&
    d.close !== undefined &&
    spec.marks.some((mark) => candles.test(mark.type))
  ) {
    const prev = rows[index - 1]?.close ?? d.open;
    const delta = d.close - prev;
    add("O", show(d.open));
    add("H", show(d.high));
    add("L", show(d.low));
    add("C", show(d.close));
    add(
      "Change",
      formatFinanceDelta(delta, config) + " (" + format((delta / abs(prev)) * 100, percent) + ")",
      delta,
    );
    if (d.volume !== undefined) add("Vol", format(d.volume, { kind: "compact" }));
  } else if (d.p50 !== undefined) {
    for (const key of ["p10", "p50", "p90"] as const) add(key, show(d[key]));
  } else if (d.median !== undefined) {
    add("Med", show(d.median));
    add("Q1–Q3", show(d.q1) + "–" + show(d.q3));
  } else if (d.target !== undefined) {
    add("Actual", show(d.y));
    add("Target", show(d.target));
  } else if (d.row !== undefined) {
    add(d.row + " × " + d.x + " =", show(d.y));
  } else if (spec.marks.some((mark) => mark.type === "treemap")) {
    add("Weight", format(d.size ?? abs(d.y)));
    add("Change", format(d.change ?? d.y, percent), d.change ?? d.y);
  } else if (d.role || spec.marks.some((mark) => mark.type.startsWith("waterfall"))) {
    add("Delta", formatFinanceDelta(d.y, config), d.y);
    add("Cum", show(computeWaterfallSpans(rows)[index]?.end));
  } else {
    for (const point of visible) {
      if (point.key === p.key) add(point.d.series ?? spec.yLabel ?? "Value", show(point.value));
    }
  }
  for (const { label, values, pane } of extras) {
    if (label === "Vol") continue;
    add(label, format(values[index] ?? NaN, label === "DD" ? percent : pane ? undefined : config));
  }
  hud.replaceChildren(...items);
};

type Attributes = Record<string, string | number | boolean | undefined>;
const set = (el: Element, attrs: Attributes) => {
  for (const [key, value] of Object.entries(attrs)) attr(el, key, value);
};
const draw = (parent: SVGElement, tag: string, attrs: Attributes) => {
  const node = document.createElementNS(parent.namespaceURI, tag) as SVGElement;
  set(node, attrs);
  parent.append(node);
  return node;
};

type Box = { left: number; right: number; top: number; bottom: number; height: number };
/** Redraw in the poster's coordinate system, keeping the SVG and its event targets stable. */
const renderInteractiveView = (
  svg: SVGSVGElement,
  spec: PlotSpec,
  points: Point[],
  series: Point[][],
  box: Box,
  extras: Indicator[],
  log: boolean,
  config?: NumberFormatConfig,
) => {
  const { left, right, top, bottom, height } = box;
  const keys = [...new Set(points.map((p) => p.key))];
  const slots = new Map(keys.map((key, i) => [key, i]));
  const bar = spec.marks.some((m) => candles.test(m.type) || m.type === "bar");
  const width = (right - left) / max(1, keys.length);
  const gap = bar || keys.length === 1 ? width / 2 : 0;
  const x = (key: Point["key"]) => {
    const linear = typeof key === "number" && spec.xScale !== "tradingTime";
    const start = Number(keys[0]);
    const ratio = linear
      ? (key - start) / (Number(keys.at(-1)) - start || 1)
      : slots.get(key)! / (keys.length - 1 || 1);
    return left + gap + ratio * (right - left - 2 * gap);
  };
  const panes = extras.filter((a) => a.pane);
  const overlays = extras.filter((a) => !a.pane);
  const scale = (v: number) => (log ? Math.log(v) : v);
  const domain = points.flatMap((p) => [
    p.value,
    p.d.high ?? p.value,
    p.d.low ?? p.value,
    ...overlays.map((a) => a.values[p.index] ?? p.value),
  ]);
  if (spec.frames && config?.kind !== "percentChange") {
    for (const f of spec.frames) for (const d of f.data) domain.push(price(d));
  }
  if (spec.marks.some((m) => m.type === "bar") && !log) domain.push(0);
  const numbers = domain.filter((n) => !log || n > 0).map(scale);
  const low = min(...numbers);
  const high = max(...numbers);
  const y = (n: number) => bottom - ((scale(n) - low) / (high - low || 1)) * (bottom - top);
  svg.replaceChildren();
  const tick = (cx: number, cy: number, text: string, anchor = "middle") => {
    draw(svg, "text", {
      x: cx,
      y: cy,
      "data-viz-tick": "",
      "text-anchor": anchor,
      fill: "var(--viz-label)",
    }).textContent = text;
  };
  for (let i = 0; i <= 4; i++) {
    const cy = top + ((bottom - top) * i) / 4;
    const value = high - ((high - low) * i) / 4;
    draw(svg, "line", { x1: left, x2: right, y1: cy, y2: cy, "data-viz-grid": "" });
    tick(left - 6, cy + 4, format(log ? Math.exp(value) : value, config), "end");
  }
  const days = (Number(keys.at(-1)) - Number(keys[0])) / 86400000;
  const count = min(keys.length - 1, max(1, Math.floor((right - left) / 90)));
  for (let i = 0; i <= count; i++) {
    const key = keys[round(((keys.length - 1) * i) / (count || 1))]!;
    const label = timed(spec) ? formatTimeFull(Number(key), true) : "";
    tick(
      clamp(x(key), right - 24, left + 24),
      height - 8,
      !label
        ? String(key)
        : days < 1
          ? label.slice(11, 16)
          : days < 120
            ? label.slice(5, 10)
            : label.slice(0, 7),
    );
  }
  for (const p of points) {
    p.x = x(p.key);
    p.y = y(p.value);
  }
  const path = (
    parent: SVGElement,
    data: Point[],
    value: (p: Point) => number | null | undefined,
    color: string,
    area = false,
  ) => {
    let d = "";
    for (const p of data) {
      const n = value(p);
      if (Number.isFinite(n)) d += (d ? "L" : "M") + p.x + "," + n;
    }
    if (area && d) d += "L" + data.at(-1)!.x + "," + bottom + "H" + data[0]!.x + "Z";
    draw(parent, "path", {
      d,
      fill: area ? color : "none",
      "fill-opacity": 0.18,
      stroke: color,
      "stroke-width": 2,
    });
  };
  let colorIndex = 0;
  const layer = (mark: PlotMark, index = 0) => {
    const n = spec.marks.indexOf(mark);
    const name =
      (n < 0 ? "pane-" + panes.findIndex((p) => p.mark === mark) : "mark-" + n) + "-" + index;
    const color = "var(--viz-" + ((colorIndex++ % 8) + 1) + ")";
    const group = draw(svg, "g", {
      "data-pb-layer": name,
      "data-mark": mark.type,
      "data-pb-step": mark.step,
      fill: color,
    });
    return { group, color };
  };
  for (const m of spec.marks) {
    if (extras.some((a) => a.mark === m)) continue;
    for (const [i, data] of series.entries()) {
      if (m.series && m.series !== data[0]?.d.series) continue;
      const { group, color } = layer(m, m.series ? 0 : i);
      const { type } = m;
      if (lines.test(type)) path(group, data, (p) => p.y, color, type === "area");
      for (const p of data) {
        const { d, x: cx, y: cy } = p;
        const id = { "data-viz-id": d.id };
        if (type === "dot" || type === "scatter")
          draw(group, "circle", { ...id, cx, cy, r: m.radius ?? 4 });
        if (type === "bar") {
          const zero = log ? bottom : y(0);
          draw(group, "rect", {
            ...id,
            x: cx - width * 0.35,
            width: width * 0.7,
            y: min(cy, zero),
            height: abs(cy - zero),
          });
        }
        if (d.open !== undefined && d.close !== undefined && candles.test(type)) {
          const open = y(d.open);
          const ink = d.close >= d.open ? "var(--viz-up)" : "var(--viz-down)";
          draw(group, "line", {
            ...id,
            x1: cx,
            x2: cx,
            y1: y(d.high!),
            y2: y(d.low!),
            stroke: ink,
          });
          draw(group, "rect", {
            ...id,
            x: cx - width * 0.3,
            y: min(open, cy),
            width: width * 0.6,
            height: max(1, abs(open - cy)),
            fill: ink,
          });
        }
      }
    }
  }
  for (const a of extras) {
    const { group, color } = layer(a.mark);
    const value = (p: Point) => a.values[p.index];
    const values = points.map((p) => value(p) ?? 0);
    const floor = min(0, ...values);
    const ceiling = max(0, ...values);
    const h = (height - 28 - bottom) / (panes.length || 1);
    const edge = bottom + (panes.indexOf(a) + 1) * h;
    const position = (p: Point) => {
      const v = value(p);
      if (v === undefined || v === null) return null;
      return a.pane ? edge - ((v - floor) / (ceiling - floor || 1)) * (h - 14) : y(v);
    };
    if (a.pane) tick(left - 6, edge - h / 2, a.label, "end");
    if (a.label === "Vol") {
      for (const p of points) {
        const cy = position(p) ?? edge;
        draw(group, "rect", { x: p.x - width * 0.3, width: width * 0.6, y: cy, height: edge - cy });
      }
    } else path(group, points, position, color);
  }
};

const playback = (
  frames: NonNullable<PlotSpec["frames"]>,
  parent: HTMLElement,
  reduced: () => boolean,
  paint: (rows: Rows) => void,
) => {
  const bar = html("div", "pb-playback");
  const label = html("span", "pb-frame");
  const slider = html("input", "pb-scrubber");
  const last = frames.length - 1;
  set(slider, { type: "range", min: 0, max: last, "aria-label": "Frame" });
  let index = 0;
  let speed = 1;
  let running = false;
  let animation = 0;
  const cancel = () => window.cancelAnimationFrame(animation);
  const pause = () => {
    running = false;
    cancel();
    play.textContent = "Play";
  };
  const move = (to: number, animate = false) => {
    cancel();
    const previous = frames[index]!.data;
    index = clamp(to, last);
    const frame = frames[index]!;
    slider.value = String(index);
    label.textContent = frame.label;
    const start = window.performance.now();
    const tick = (now: number) => {
      const t = clamp(((now - start) * speed) / 380, 1);
      if (t < 1) {
        if (!reduced())
          paint(
            frame.data.map((d, i) => ({
              ...d,
              y: d.y + ((previous[i]?.y ?? d.y) - d.y) * (1 - t) ** 3,
            })),
          );
        animation = window.requestAnimationFrame(tick);
        return;
      }
      paint(frame.data);
      if (running && index < last) move(index + 1, true);
      else pause();
    };
    if (animate && (running || !reduced())) {
      if (reduced()) paint(frame.data);
      animation = window.requestAnimationFrame(tick);
    } else paint(frame.data);
  };
  const toggle = () => {
    if (running) {
      pause();
      move(index);
      return;
    }
    if (index === last) move(0);
    running = true;
    play.textContent = "Pause";
    move(index + 1, true);
  };
  const play = button(bar, "Play", toggle);
  for (const delta of [-1, 1]) {
    const step = button(bar, delta < 0 ? "‹" : "›", () => {
      pause();
      move(index + delta, true);
    });
    attr(step, "aria-label", delta < 0 ? "Previous frame" : "Next frame");
  }
  slider.oninput = () => {
    pause();
    move(Number(slider.value));
  };
  bar.append(slider, label);
  const rate = button(bar, "1x", () => {
    speed = 3 - speed;
    rate.textContent = speed + "x";
  });
  parent.after(bar);
  const reset = () => {
    pause();
    index = 0;
    slider.value = "0";
    label.textContent = frames[0]!.label;
  };
  reset();
  return {
    toggle,
    pause,
    reset,
    destroy: () => {
      pause();
      bar.remove();
    },
  };
};

const mountChart = (figure: Figure, svg: SVGSVGElement, spec: PlotSpec): Stop => {
  const { on, stop } = eventScope();
  const state = figure.dataset;
  const options = typeof spec.interactive === "object" ? spec.interactive : {};
  const slide = figure.closest<HTMLElement>(slideSelector);
  const anim = state.pbAnimTrigger;
  // Keep the original nodes out of the live DOM. No string reparsing or HTML sinks.
  const poster = svg.cloneNode(true) as SVGSVGElement;
  const restore = () => svg.replaceChildren(...(poster.cloneNode(true) as Element).childNodes);
  const stage = first(figure, "[data-pb-stage],[data-plot-scroll]") ?? figure;
  const oldStyle = stage.getAttribute("style");
  const oldTab = stage.getAttribute("tabindex");
  const wasStage = stage.hasAttribute("data-pb-stage");
  set(stage, { "data-pb-stage": "", tabindex: 0 });
  const before = stage === figure ? svg : stage;
  const oldHud = first(figure, "[data-pb-hud]");
  const hud = oldHud ?? html("div", "pb-hud");
  const hudChildren = [...hud.childNodes];
  const toolbar = html("div", "pb-toolbar");
  if (!oldHud) before.before(hud);
  if (spec.interactive !== false) hud.before(toolbar);
  const [vx = 0, vy = 0, vw = 640, vh = 360] =
    svg.getAttribute("viewBox")?.split(/[ ,]+/u).map(Number) ?? [];
  const [left = 0, top = 0, right = vw, bottom = vh - 28, height = vh] =
    hooks(svg).pbPlotBox?.split(",").map(Number) ?? [];
  const box = { left, top, right, bottom, height };
  const overlay = draw(svg, "g", {
    "data-pb-overlay": "",
    "pointer-events": "none",
    "aria-hidden": "true",
  });
  const vertical = draw(overlay, "line", { "data-pb-crosshair": "x", y1: top, y2: height - 28 });
  const horizontal = draw(overlay, "line", { "data-pb-crosshair": "y", x1: left, x2: right });
  const dot = draw(overlay, "circle", {
    "data-pb-focus-dot": "",
    r: 4,
    stroke: "var(--background)",
  });
  const brush = draw(overlay, "rect", {
    "data-pb-brush": "",
    hidden: "",
    display: "none",
    y: top,
    height: height - 28 - top,
  });
  let reduced = false;
  const theme = () => {
    const tokens = probeFigureTheme(figure);
    reduced = tokens.reducedMotion;
    attr(dot, "fill", tokens.primary);
  };
  theme();
  const observer = new MutationObserver(theme);
  observer.observe(document.documentElement, {
    attributes: true,
  });
  const time = timed(spec);
  let rows = spec.data;
  let data = pointsFor(rows, time, svg);
  let extras = indicators(spec, rows);
  const keysFor = () => [...new Set(data.map((p) => p.key))].sort((a, b) => Number(a) - Number(b));
  let keys = keysFor();
  let start = 0;
  let end = keys.length - 1;
  let log = spec.yScale === "log";
  let normalize = spec.normalize ?? "none";
  let visible = data;
  let current: Point | undefined;
  let pinned: string | undefined;
  let config: NumberFormatConfig | undefined;
  const hidden = new Set<string>();
  const group = state.pbSyncGroup ?? spec.syncGroup ?? options.syncGroup;
  const handlers = groups.get(group ?? "") ?? new Set<SyncHandler>();
  const selection = (p: Point) => p.d.series ?? p.d.id;

  const style = () => {
    const selected = data.find((p) => selection(p) === pinned);
    const ids = new Map(data.map((p) => [p.d.id, selection(p)]));
    for (const node of all<SVGElement>(svg, "[data-pb-layer],[data-viz-id]")) {
      const { pbLayer, vizId } = node.dataset;
      attr(node, "data-pb-hidden", !!pbLayer && hidden.has(pbLayer));
      attr(
        node,
        "data-pb-dimmed",
        !!selected &&
          (vizId ? ids.get(vizId) !== pinned : !!selected.d.series && selected.layer !== pbLayer),
      );
    }
  };
  const focus = (point?: Point, sync = true) => {
    current = point;
    const p = point ?? visible.at(-1);
    const active = !!point && options.crosshair !== false;
    for (const node of [vertical, horizontal, dot]) attr(node, "display", !active && "none");
    if (p) {
      if (active) {
        set(vertical, { x1: p.x, x2: p.x });
        set(horizontal, { y1: p.y, y2: p.y });
        set(dot, { cx: p.x, cy: p.y });
      }
      readout(hud, p, visible, spec, rows, extras, config);
    } else hud.replaceChildren();
    for (const el of all<SVGElement>(svg, "[data-viz-id]")) {
      const selected = hooks(el).vizId === point?.d.id;
      if (!selected && !hooks(el).pbActive) continue;
      attr(el, "data-pb-active", selected);
      attr(el, "filter", selected && "brightness(1.25)");
    }
    if (sync)
      for (const receive of handlers)
        receive({
          sourceId: figure,
          ts: point?.ts,
          index: point?.index ?? -1,
          label: point?.d.label ?? "",
        });
  };
  const nearest = (distance: (p: Point) => number) =>
    visible.reduce<Point | undefined>(
      (best, p) => (!best || distance(p) < distance(best) ? p : best),
      undefined,
    );
  const receive: SyncHandler = ({ sourceId, ts, index, label }) => {
    if (sourceId === figure) return;
    const match =
      ts !== undefined && time
        ? nearest((p) => abs(p.ts! - ts))
        : (visible.find((p) => p.d.label === label) ?? nearest((p) => abs(p.index - index)));
    focus(index === -1 ? undefined : match, false);
  };
  if (group) {
    groups.set(group, handlers);
    handlers.add(receive);
  }

  const initialLog = log;
  const initialMode = normalize;
  const rangeButtons = new Map<HTMLButtonElement, number>();
  const scale = button(toolbar, "", () => {
    log = !log;
    if (log) normalize = "none";
    render();
  });
  const rebase = button(toolbar, "", () => {
    normalize = normalize === "percentChange" ? "none" : "percentChange";
    log = false;
    render();
  });
  let dynamic = false;
  const render = () => {
    for (const [btn, i] of rangeButtons) pressed(btn, start === i && end === keys.length - 1);
    pressed(scale, log);
    scale.textContent = log ? "Linear" : "Log";
    pressed(rebase, normalize === "percentChange");
    rebase.textContent = normalize === "percentChange" ? "Value" : "% Change";
    config =
      normalize === "percentChange"
        ? percent
        : (spec.format ?? (rows[0]?.open !== undefined ? { kind: "currency" } : undefined));
    const subset = new Set(keys.slice(start, end + 1));
    const points = data.filter((p) => subset.has(p.key)).map((p) => ({ ...p }));
    if (time) points.sort((a, b) => a.ts! - b.ts!);
    const series = [...new Set(points.map((p) => p.d.series))].map((name) =>
      points.filter((p) => p.d.series === name),
    );
    for (const group of series) {
      const values = normalizeSeries(
        group.map((p) => p.value),
        normalize,
      );
      group.forEach((p, i) => {
        p.value = values[i]!;
      });
    }
    const full =
      !start &&
      end === keys.length - 1 &&
      initialLog === log &&
      initialMode === normalize &&
      rows === spec.data;
    if (full) {
      if (dynamic) restore();
      points.forEach((p, i) => {
        if (!Number.isFinite(p.x)) p.x = left + ((right - left) * i) / (points.length - 1 || 1);
        if (!Number.isFinite(p.y)) p.y = (top + bottom) / 2;
      });
    } else if (
      line ||
      spec.marks.some((m) => candles.test(m.type) || /^(bar|dot|scatter)$/u.test(m.type))
    ) {
      renderInteractiveView(svg, spec, points, series, box, extras, log, config);
    } else {
      // Keep specialized poster shapes and their labels together when brushing.
      restore();
      const xs = points.map((p) => p.x);
      const x = min(...xs) - 20;
      const w = max(...xs) - x + 20;
      const nodes = [...svg.childNodes];
      draw(svg, "svg", { viewBox: [x, 0, w, vh].join(" "), preserveAspectRatio: "none" }).append(
        ...nodes,
      );
      for (const p of points) p.x = ((p.x - x) * vw) / w;
    }
    dynamic = !full;
    // The poster keeps hit points in a separate, invisible group. Link visible
    // marks to those rows as well, so spotlighting a bar affects the bar itself.
    for (const group of all<SVGElement>(svg, "[data-mark]")) {
      const children = all<SVGElement>(group, ":scope > g,:scope > circle");
      const linked = points.filter((p) => p.layer === hooks(group).pbLayer);
      if (children.length === linked.length)
        children.forEach((el, i) => {
          hooks(el).vizId = linked[i]!.d.id;
        });
    }
    svg.append(overlay);
    applySteps();
    visible = points.filter((p) => !hidden.has(p.layer));
    style();
    focus(undefined, false);
  };
  const windowRange = (from: number, to: number) => {
    start = clamp(from, keys.length - 1);
    end = clamp(to, keys.length - 1, start);
    render();
  };
  const last = Number(keys.at(-1));
  const periods = options.timeframes;
  if (time && periods !== false) {
    const date = new Date(last);
    for (const [name, months] of Object.entries({
      "1M": 1,
      "3M": 3,
      "6M": 6,
      YTD: 0,
      "1Y": 12,
      ALL: -1,
    })) {
      const since = months
        ? Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - months, date.getUTCDate())
        : Date.UTC(date.getUTCFullYear(), 0);
      const i = months === -1 ? 0 : keys.findIndex((k) => Number(k) >= since);
      if (
        months === -1
          ? !rangeButtons.size
          : i <= 0 || (Array.isArray(periods) && !periods.includes(name))
      )
        continue;
      const btn = button(toolbar, name, () => windowRange(i, keys.length - 1));
      scale.before(btn);
      rangeButtons.set(btn, i);
    }
  }
  const line = spec.marks.some((m) => lines.test(m.type));
  if (
    !(options.scaleToggle ?? (line || rows[0]?.open !== undefined)) ||
    rows.some((d) => (d.low ?? price(d)) <= 0)
  )
    scale.remove();
  if (!(options.rebaseToggle ?? (line && new Set(rows.map((d) => d.series)).size > 1)))
    rebase.remove();
  const trigger = button(toolbar, "Explore");
  const done = button(toolbar, "Done");
  pressed(trigger, false);
  done.hidden = true;
  const coords = (x: number, y: number) => {
    const rect = bounds(svg);
    return {
      x: vx + ((x - rect.left) * vw) / (rect.width || vw),
      y: vy + ((y - rect.top) * vh) / (rect.height || vh),
    };
  };
  let origin = 0;
  let offset = 0;
  let dragged = false;
  const explore = createExploreController(stage, {
    trigger,
    done,
    onExploreChange: (enabled) => {
      if (enabled) stage.focus({ preventScroll: true });
      set(brush, { hidden: "", display: "none" });
      done.style.display = enabled ? "" : "none";
    },
    onZoom: (factor) => {
      const size = clamp(round((end - start + 1) / factor), keys.length, 2);
      const from = clamp(round((start + end + 1 - size) / 2), keys.length - size);
      windowRange(from, from + size - 1);
    },
    onPointer: (cx, cy, phase) => {
      const x = clamp(coords(cx, cy).x, right, left);
      if (phase === "down") {
        origin = x;
        offset = start;
        dragged = false;
      }
      const width = abs(x - origin);
      if (width >= 4) dragged = true;
      const size = end - start;
      if (size < keys.length - 1) {
        const from = clamp(
          offset + round(((origin - x) * size) / (right - left)),
          keys.length - 1 - size,
        );
        if (from !== start) windowRange(from, from + size);
        return;
      }
      const edge = min(origin, x);
      if (phase === "up") {
        set(brush, { hidden: "", display: "none" });
        if (dragged) {
          const a = nearest((p) => abs(p.x - edge));
          const b = nearest((p) => abs(p.x - edge - width));
          if (a && b && a.key !== b.key) windowRange(keys.indexOf(a.key), keys.indexOf(b.key));
        }
        return;
      }
      set(brush, { x: edge, width, hidden: false, display: false });
    },
  });
  done.style.display = "none";
  if (options.zoom === false) {
    trigger.remove();
    done.remove();
  }
  const spotlight = (p?: Point) => {
    pinned = p && selection(p) !== pinned ? selection(p) : undefined;
    style();
  };
  on<PointerEvent>(svg, "pointermove", (event) => {
    const { x, y } = coords(event.clientX, event.clientY);
    // Poster coordinates are rounded to hundredths. Use Y only to break X ties.
    const best = nearest((p) => abs(p.x - x) + abs(p.y - y) * 1e-7);
    if (best !== current) focus(best);
  });
  on(svg, "pointerleave", () => focus());
  on(svg, "click", (event) => {
    if (dragged) {
      dragged = false;
      return;
    }
    const el = (event.target as SVGElement).closest<SVGElement>("[data-viz-id],[data-pb-layer]");
    spotlight(
      visible.find((p) => p.d.id === el?.dataset.vizId) ??
        current ??
        visible.find((p) => p.layer === el?.dataset.pbLayer),
    );
  });

  const frames = spec.frames;
  const player =
    frames && frames.length > 1 && options.playback !== false
      ? playback(
          frames,
          hud,
          () => reduced,
          (next) => {
            rows = next;
            data = pointsFor(rows, time);
            extras = indicators(spec, rows);
            keys = keysFor();
            windowRange(0, keys.length - 1);
          },
        )
      : undefined;
  const legend: Stop[] = [];
  if (options.legendToggle !== false) {
    for (const span of all(figure, "[data-viz-legend] > span[data-pb-layer]")) {
      const name = hooks(span).pbLayer!;
      const btn = button(span.parentElement!, "", () => {
        if (hidden.has(name)) hidden.delete(name);
        else hidden.add(name);
        pressed(btn, !hidden.has(name));
        render();
        life.announce(btn.textContent + (hidden.has(name) ? " hidden" : " shown"));
      });
      hooks(btn).pbLegendBtn = "";
      hooks(btn).pbLayer = name;
      pressed(btn, true);
      btn.append(...span.childNodes);
      span.replaceWith(btn);
      legend.push(() => {
        span.append(...btn.childNodes);
        btn.replaceWith(span);
      });
    }
  }

  const reset = () => {
    player?.reset();
    rows = spec.data;
    data = pointsFor(rows, time, poster);
    extras = indicators(spec, rows);
    keys = keysFor();
    pinned = undefined;
    hidden.clear();
    for (const btn of all(figure, "[data-pb-legend-btn]")) pressed(btn, true);
    log = initialLog;
    normalize = initialMode;
    windowRange(0, keys.length - 1);
  };
  button(toolbar, "Reset", reset);
  const applySteps = buildSteps(figure, spec.steps?.length ?? 0);
  on<CustomEvent>(figure, "pb:step", (e) => figure.setStep?.(Number(e.detail?.step ?? e.detail)));
  for (const target of [figure, slide, window]) {
    if (target)
      on(target, "pb:replay", (event) => {
        if (event.target === target) replay(figure);
      });
  }
  let waiting = false;
  if (anim === "viewport" && typeof IntersectionObserver !== "undefined") {
    const rect = bounds(figure);
    waiting = rect.top >= window.innerHeight || rect.bottom <= 0;
  }
  state.pbAnimState = waiting || slide || anim === "manual" ? "waiting" : "play";
  const announcer = first(figure, "[data-viz-announcer]");
  let saved: Node[] | undefined;
  const fitSlide = () => {
    const body = slide && first(slide, "[data-slide-body]");
    if (body && body.clientHeight > 0 && window.innerWidth > 700 && window.innerHeight > 480) {
      const overhead = max(0, figure.offsetHeight - stage.clientHeight);
      const room = body.clientHeight - overhead - 28;
      const targetWidth = (max(room, 140) * vw) / vh;
      stage.style.maxWidth = targetWidth + "px";
      stage.style.marginInline = "auto";
    } else if (slide) {
      stage.style.maxWidth = "";
    }
  };
  const life = observeStageLifecycle(figure, stage, {
    onResize: fitSlide,
    onVisibilityChange: (visible) => {
      if (visible && waiting && !slide) {
        waiting = false;
        replay(figure);
      }
    },
    onReducedMotionChange: (value) => {
      reduced = value;
    },
    onColorSchemeChange: theme,
    onPrintChange: (printing) => {
      if (printing && !saved) {
        player?.pause();
        saved = [...svg.childNodes];
        restore();
      } else if (!printing && saved) {
        svg.replaceChildren(...saved);
        saved = undefined;
      }
    },
    onReset: () => {
      reset();
      replay(figure);
    },
    onKey: (key, e) => {
      if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) {
        const i = current ? visible.indexOf(current) : key === "ArrowRight" ? -1 : visible.length;
        const n =
          key === "Home"
            ? 0
            : key === "End"
              ? visible.length - 1
              : i + (key === "ArrowRight" ? 1 : -1);
        focus(visible[clamp(n, visible.length - 1)]);
        life.announce(
          all(hud, "[data-pb-hud-item]")
            .map((node) => node.textContent?.trim().replace(/^C /u, "Close "))
            .join(", "),
        );
      } else if (key === "Enter") spotlight(current ?? visible.at(-1));
      else if (key === " " && player && !slide) player.toggle();
      else return;
      e.preventDefault();
    },
  });
  render();
  fitSlide();
  if (slide && typeof window.requestAnimationFrame === "function") {
    window.requestAnimationFrame(fitSlide);
  }
  return () => {
    stop();
    observer.disconnect();
    life.destroy();
    explore.destroy();
    player?.destroy();
    handlers.delete(receive);
    if (group && !handlers.size) groups.delete(group);
    if (!announcer) first(figure, "[data-viz-announcer]")?.remove();
    toolbar.remove();
    if (oldHud) hud.replaceChildren(...hudChildren);
    else hud.remove();
    for (const undo of legend) undo();
    delete figure.setStep;
    delete figure.stepCount;
    delete state.pbStepsActive;
    delete state.pbAnimState;
    attr(stage, "tabindex", oldTab ?? false);
    attr(stage, "style", oldStyle ?? false);
    if (!wasStage) delete hooks(stage).pbStage;
    restore();
  };
};

/** Bind charts with a valid local payload. The returned function restores their posters. */
export const initPbCharts = (root: Root = document): Stop => {
  const stops: Stop[] = [];
  for (const figure of all<Figure>(root, charts)) {
    const svg = first<SVGSVGElement>(
      figure,
      "[data-plot-scroll] svg,svg[data-pb-plot-box],:scope > svg",
    );
    const source = first<HTMLTemplateElement>(
      figure,
      'script[type="application/json"][data-viz-data],template[data-viz-data]',
    );
    if (!svg || !source || figure.setStep) continue;
    let spec: PlotSpec;
    try {
      spec = JSON.parse(source.content?.textContent ?? source.textContent ?? "");
    } catch {
      continue;
    }
    if (!Array.isArray(spec?.data) || !Array.isArray(spec.marks)) continue;
    const data = spec.data.length ? spec.data : spec.frames?.[0]?.data;
    if (data?.length) stops.push(mountChart(figure, svg, { ...spec, data }));
  }
  return () => stops.forEach((stop) => stop());
};

const boot = () => {
  const state = document.documentElement.dataset;
  if (state.pbChartBooted) return;
  state.pbChartBooted = "true";
  initPbCharts();
  initPbDecks();
};
if (typeof document !== "undefined") {
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", boot, { once: true });
  else boot();
}
