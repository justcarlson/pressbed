/* oxlint-disable executor/no-json-parse,executor/no-try-catch-or-throw -- browser-only runtime parsing inline data-viz-data JSON */
import type { PlotDatum, PlotSpec, PlotMark } from "./plot-adapter.ts";
import { createExploreController, observeStageLifecycle } from "./pb-viz.ts";
import {
  computeBollinger,
  computeDrawdown,
  computeEma,
  computeHeikinAshi,
  computeMacd,
  computeRsi,
  computeSma,
  computeVwap,
  computeWaterfallSpans,
  parseTimeValue,
  type HeikinAshiPoint,
  type MacdPoint,
  type WaterfallSpan,
} from "./finance-math.ts";
import {
  formatFinanceDelta,
  formatFinanceValue as format,
  formatTimeFull,
  type NumberFormatConfig,
} from "./finance-format.ts";

const num = Number;
const finite = num.isFinite;
const isNum = (v: unknown): v is number => typeof v === "number";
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
const ownAll = <T extends Element = HTMLElement>(figure: Element, selector: string) =>
  all<T>(figure, selector).filter((el) => el.closest('figure[data-slot="viz"]') === figure);
const own = <T extends Element = HTMLElement>(figure: Element, selector: string) =>
  ownAll<T>(figure, selector)[0] ?? null;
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

const buildSteps = (figure: Figure, count: number, update: (step: number) => void) => {
  let current = Infinity;
  figure.stepCount = max(
    1,
    count,
    ...ownAll(figure, "[data-pb-step]").map((node) => num(hooks(node).pbStep) || 0),
  );
  const apply = () => {
    const step = hooks(figure).pbStepsActive ? current : Infinity;
    if (step !== Infinity)
      for (const mark of ownAll(figure, "[data-pb-step]")) {
        const hide = num(hooks(mark).pbStep) > step;
        if (!hide && hooks(mark).pbStepHidden) {
          const display = mark.style.display;
          mark.style.display = "none";
          void bounds(mark);
          mark.style.display = display;
        }
        attr(mark, "data-pb-step-hidden", hide);
      }
    update(step);
  };
  figure.setStep = (step) => {
    if (figure.stepCount === 1) return;
    current = step;
    hooks(figure).pbStepsActive = "true";
    apply();
  };
  return apply;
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
      const currentMode = hooks(doc).uiMode;
      const scheme = getComputedStyle(doc).colorScheme.trim();
      const dark =
        currentMode === "dark" ||
        ((!currentMode || currentMode === "auto") &&
          (scheme === "dark" ||
            (scheme !== "light" &&
              window.matchMedia?.("(prefers-color-scheme: dark)").matches === true)));
      const next = dark ? "light" : "dark";
      hooks(doc).uiMode = next;
      doc.style.colorScheme = next;
    },
    f: () => {
      const change = document.fullscreenElement
        ? document.exitFullscreen?.()
        : doc.requestFullscreen?.();
      const unavailable = () => {
        live.textContent = "Fullscreen unavailable";
      };
      if (change) void change.then(undefined, unavailable);
      else unavailable();
    },
    escape: () => {
      if (controls.dataset.deckMoreOpen) {
        setMore(false);
        more.focus();
        return;
      }
      delete state.deckBlackout;
      if (overview()) grid();
    },
  };
  const compact = window.matchMedia?.("(max-width: 700px)");
  const tray = html("div", "deck-tray");
  const deckButton = (
    name: string,
    hint: string,
    click: Stop | undefined,
    short: string,
    extra = false,
  ) => {
    const control = button(extra ? tray : controls, name, click);
    attr(control, "aria-label", hint);
    control.title = hint;
    if (extra) attr(control, "data-deck-extra", "");
    if (compact) {
      const caption = () => {
        control.textContent = compact.matches ? short : name;
      };
      on(compact, "change", caption);
      caption();
    }
  };
  deckButton("Prev", "Previous slide", prev, "‹");
  controls.append(counter, dots);
  for (const _slide of slides) dots.append(html("span"));
  deckButton("Next", "Next slide", next, "›");
  for (const name of ["Replay", "Theme", "Grid", "HUD", "Fullscreen"]) {
    const key = name.charAt(0);
    const extra = name !== "Replay" && name !== "Theme";
    deckButton(`${name} ${key}`, `${name} (${key})`, actions[key.toLowerCase()], name, extra);
  }
  const more = button(controls, "⋯", () => setMore(!controls.dataset.deckMoreOpen));
  const setMore = (open: boolean) => {
    attr(controls, "data-deck-more-open", open);
    attr(more, "aria-expanded", String(open));
  };
  attr(more, "data-deck-more", "");
  attr(more, "aria-label", "More deck controls");
  setMore(false);
  if (compact) on(compact, "change", () => setMore(false));
  controls.append(tray);
  deck.append(controls, progress, veil, live);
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
    if (key === " " && target.closest?.("button")) return;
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
      const target = event.target as HTMLElement;
      if (target !== more && controls.dataset.deckMoreOpen) setMore(false);
      const slide = target.closest<HTMLElement>(slideSelector);
      if (
        slide &&
        state.deckHud === "hidden" &&
        window.matchMedia?.("(pointer: coarse)").matches &&
        !target.closest("button, a, input, [data-pb-stage]")
      )
        delete state.deckHud;
      if (!slide || !overview()) return;
      event.preventDefault();
      event.stopPropagation();
      show(slides.indexOf(slide));
    },
    true,
  );
  let touch: Touch | undefined;
  on<TouchEvent>(deck, "touchstart", (event) => {
    const target = event.target as Element;
    const plot = target.closest("[data-plot-scroll]");
    touch =
      target.closest('input, select, textarea, [data-pb-playback], [data-exploring="true"]') ||
      (plot && plot.scrollWidth > plot.clientWidth) ||
      event.touches.length !== 1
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
  marks: PlotMark[];
  seriesIndex: number;
  step: number;
  prev?: number | undefined;
  span?: WaterfallSpan | undefined;
  ha?: HeikinAshiPoint | undefined;
};
const percent = { kind: "percentChange" } as const;
const lines = /^(line|sparkline|area|step)$/u;
const candles = /^(candlestick|ohlc|heikinAshi)$/u;
const financialBar = /^(waterfall|variance|bullet)X?$/u;
const reference = /^(rule|band)[XY]$/u;
const derived = /^(sma|ema|vwap|bollinger|volume|drawdown|rsi|macd)$/u;
const isCandle = (m: PlotMark) => candles.test(m.type);
const isRef = (m: PlotMark) => reference.test(m.type);
const hasBar = (d: PlotDatum) => [d.open, d.high, d.low, d.close].every((v) => v !== undefined);
const eligible = (m: PlotMark, d: PlotDatum) => !isCandle(m) || hasBar(d);
const directPrice = (d: PlotDatum, candle = false) =>
  (candle && hasBar(d) ? d.close : undefined) ?? d.p50 ?? d.median ?? d.y;
const price = (d: PlotDatum) => d.close ?? d.p50 ?? d.median ?? d.y;
const matches = (m: PlotMark, d: PlotDatum) => m.series === undefined || m.series === d.series;
const isRight = (m?: PlotMark) => m?.axis === "right";
const layerName = (spec: PlotSpec, m: PlotMark, pane: number, index: number) =>
  (pane < 0 ? "mark-" + spec.marks.indexOf(m) : "pane-" + pane) +
  "-" +
  (m.series !== undefined || m.type === "event" ? 0 : index);
const markStep = (spec: PlotSpec, m: PlotMark, pane = -1) =>
  m.step ??
  (spec.steps?.findIndex((s) =>
    pane < 0 ? s.marks?.includes(spec.marks.indexOf(m)) : s.subPanes?.includes(pane),
  ) ?? -1) + 1;
const timed = (spec: PlotSpec) => spec.xScale === "time" || spec.xScale === "tradingTime";
const pointsFor = (spec: PlotSpec, rows: Rows, svg?: SVGSVGElement) => {
  const hits = new Map<number | string, SVGElement>();
  if (svg) {
    for (const node of all<SVGElement>(svg, "[data-viz-id],[data-pb-pt]")) {
      const { pbIndex, vizId } = hooks(node);
      hits.set(pbIndex === undefined ? vizId! : num(pbIndex), node);
    }
  }
  const steps = spec.steps ?? [];
  const staged = steps.some((s) => s.datumCount !== undefined);
  // Poster layer numbers follow the first occurrence of each series, before sorting.
  const series = new Map<PlotDatum["series"], Pick<Point, "marks" | "seriesIndex">>();
  const direct = spec.marks.filter((m) => !isRef(m) && !derived.test(m.type) && m.type !== "event");
  const data = rows.map((d, index): Point => {
    let group = series.get(d.series);
    if (!group) {
      group = { marks: direct.filter((m) => matches(m, d)), seriesIndex: series.size };
      series.set(d.series, group);
    }
    const pointMarks = group.marks.filter((m) => eligible(m, d));
    const hit = hits.get(index) ?? hits.get(d.id);
    const get = (name: string) => hit?.getAttribute(name);
    const at = (axis: string, size: string) =>
      num(
        get("data-pb-" + axis) ??
          get("c" + axis) ??
          get(axis + "1") ??
          num(get(axis) ?? NaN) + num(get(size)) / 2,
      );
    const ts = timed(spec) ? parseTimeValue(d.x ?? d.label) : undefined;
    return {
      d,
      index,
      marks: pointMarks,
      seriesIndex: group.seriesIndex,
      step: staged
        ? steps.findIndex((s, i) => i === steps.length - 1 || index < (s.datumCount ?? 0)) + 1
        : 0,
      ts,
      key: ts ?? d.x ?? d.label,
      value: directPrice(d, pointMarks.some(isCandle)),
      x: at("x", "width"),
      y: at("y", "height"),
      layer: hit?.closest<SVGElement>("[data-pb-layer]")?.dataset.pbLayer ?? d.series ?? "",
    };
  });
  const flipped = spec.marks.some((m) => !isRef(m) && m.type.endsWith("X"));
  if (!flipped && data.every((p) => isNum(p.key)))
    return data.sort((a, b) => num(a.key) - num(b.key));
  const order = new Map<Point["key"], number>();
  for (const p of data) {
    if (!order.has(p.key)) order.set(p.key, order.size);
  }
  return data.sort((a, b) => order.get(a.key)! - order.get(b.key)!);
};

const groupSeries = (points: Point[]) => {
  const groups: Point[][] = [];
  for (const p of points) (groups[p.seriesIndex] ??= []).push(p);
  return groups.filter(Boolean);
};

type Indicator = {
  label: string;
  values: (number | null)[];
  macd: MacdPoint[];
  pane: number;
  mark: PlotMark;
};
// Prepare each full series once, before slicing the visible window. Source indices
// stay stable across sorting, indicator warm-up, timeframe changes and deck steps.
const indicators = (spec: PlotSpec, points: Point[]) => {
  const { normalize } = spec;
  const result: Indicator[] = [];
  const panes: PlotMark[] = [...(spec.subPanes ?? [])];
  if (spec.marks.some((m) => m.showVolume) && !panes.some((m) => m.type === "volume"))
    panes.push({ type: "volume" });
  for (const group of groupSeries(points)) {
    const rawRows = group.map((p) => p.d);
    const raw = rawRows.map((d) => price(d));
    const yRaw = rawRows.map((d) => directPrice(d));
    const base = (a: (number | undefined)[]) => a.find((v) => v && finite(v));
    const rawBase = base(raw);
    const candleBase = base(rawRows.map((d) => (hasBar(d) ? d.close : 0))) ?? rawBase;
    const yBase = base(yRaw);
    const norm = (v: number, base: number | undefined) =>
      base && normalize !== "none"
        ? normalize === "base100"
          ? (v / base) * 100
          : ((v - base) / abs(base)) * 100
        : v;
    const spans = spec.marks.some((m) => m.type.startsWith("waterfall") && matches(m, group[0]!.d))
      ? computeWaterfallSpans(rawRows)
      : undefined;
    const values = raw.map((v) => norm(v, rawBase));
    const barPts = group.filter((p) => hasBar(p.d));
    const ha =
      barPts.length && spec.marks.some((m) => m.type === "heikinAshi" && matches(m, group[0]!.d))
        ? computeHeikinAshi(
            barPts.map(({ d }) => ({
              open: d.open!,
              high: d.high!,
              low: d.low!,
              close: d.close!,
            })),
          )
        : undefined;
    if (ha)
      barPts.forEach((p, idx) => {
        const b = ha[idx]!;
        p.ha = {
          open: norm(b.open, candleBase),
          high: norm(b.high, candleBase),
          low: norm(b.low, candleBase),
          close: norm(b.close, candleBase),
        };
      });
    let prevClose: number | undefined;
    group.forEach((p, i) => {
      const bar = hasBar(p.d);
      if (normalize !== "none") {
        const d = { ...p.d };
        for (const k of ["open", "high", "low", "close"] as const) {
          const v = d[k];
          if (v !== undefined) d[k] = norm(v, bar ? candleBase : rawBase);
        }
        d.y = norm(d.y, yBase);
        if (d.y2 !== undefined) d.y2 = norm(d.y2, yBase);
        p.d = d;
      }
      p.value = p.marks.some(isCandle) ? norm(raw[i]!, candleBase) : norm(yRaw[i]!, yBase);
      p.prev = bar ? prevClose : group[i - 1]?.d.close;
      if (bar) prevClose = p.d.close;
      p.span = spans?.[i];
    });
    for (const mark of [...spec.marks, ...panes]) {
      if (!matches(mark, group[0]!.d)) continue;
      const { type, period, fast, slow } = mark;
      const add = (
        label: string,
        series: readonly (number | null)[],
        macd?: readonly MacdPoint[],
      ) => {
        let item = result.find((a) => a.mark === mark && a.label === label);
        if (!item) {
          item = { label, values: [], macd: [], pane: panes.indexOf(mark), mark };
          result.push(item);
        }
        group.forEach(({ index }, i) => {
          item.values[index] = series[i]!;
          if (macd) item.macd[index] = macd[i]!;
        });
      };
      if (type === "sma") add("SMA", computeSma(values, period ?? 20));
      if (type === "ema") add("EMA", computeEma(values, period ?? 20));
      if (type === "vwap")
        add(
          "VWAP",
          computeVwap(
            rawRows.map((d, i) => ({
              open: d.open ?? raw[i]!,
              high: d.high ?? raw[i]!,
              low: d.low ?? raw[i]!,
              close: raw[i]!,
              volume: d.volume,
            })),
          ).map((v) => (isNum(v) ? norm(v, rawBase) : null)),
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
          group.map(({ d, index }) => d.volume ?? spec.data[index]!.y),
        );
      if (type === "drawdown") add("DD", computeDrawdown(raw));
      if (type === "rsi") add("RSI", computeRsi(raw, period));
      if (type === "macd") {
        const macd = computeMacd(raw, fast, slow, mark.signal);
        add(
          "MACD",
          macd.map((point) => point.macd),
          macd,
        );
      }
    }
  }
  return result;
};

type AxisFormat = (right: boolean) => NumberFormatConfig | undefined;
const readout = (
  hud: HTMLElement,
  p: Point,
  visible: Point[],
  spec: PlotSpec,
  extras: Indicator[],
  axisFormat: AxisFormat,
  shown: (mark: PlotMark, point: Point, pane?: number) => boolean,
) => {
  const { d, ts } = p;
  const marks = p.marks.filter((m) => shown(m, p));
  const candle = marks.find(isCandle);
  const config = axisFormat(isRight(candle ?? marks[0]));
  const atKey = visible.filter((point) => point.key === p.key);
  const show = (n: number | undefined | null) => format(n ?? NaN, config);
  const items: HTMLElement[] = [];
  const add = (label: string, value: string, change?: number) => {
    const item = html("span", "pb-hud-item");
    if (change !== undefined) hooks(item).pbSign = change > 0 ? "up" : change < 0 ? "down" : "flat";
    if (label) item.append(html("span", "", label), " ");
    item.append(html("span", "", value));
    items.push(item);
  };
  const date = ts !== undefined ? formatTimeFull(ts, ts % 86400000 !== 0) : d.label;
  add("", d.row === undefined ? date : `${d.row} · ${d.x}`);
  if (d.row !== undefined) {
    add("", show(d.y), d.y);
  } else if (p.span) {
    add("Delta", formatFinanceDelta(d.y, config), d.y);
    add("Cum", show(p.span.end));
  } else if (d.open !== undefined && d.close !== undefined && candle) {
    const prev = p.prev ?? d.open;
    const delta = d.close - prev;
    add("O", show(d.open));
    add("H", show(d.high));
    add("L", show(d.low));
    add("C", show(d.close));
    add(
      "Change",
      formatFinanceDelta(delta, config) +
        (config === percent || !prev
          ? ""
          : " (" + format((delta / abs(prev)) * 100, percent) + ")"),
      delta,
    );
    if (d.volume !== undefined && !extras.some((a) => a.label === "Vol" && matches(a.mark, d)))
      add("Vol", format(d.volume, { kind: "compact" }));
  } else if (d.p50 !== undefined) {
    for (const key of ["p10", "p50", "p90"] as const) add(key, show(d[key]));
  } else if (d.median !== undefined) {
    add("Med", show(d.median));
    add("Q1–Q3", show(d.q1) + "–" + show(d.q3));
  } else if (d.target !== undefined) {
    add("Actual", show(d.y));
    add("Target", show(d.target));
  } else if (spec.marks.some((mark) => mark.type === "treemap")) {
    add("Weight", format(d.size ?? abs(d.y)));
    add("Change", format(d.change ?? d.y, percent), d.change ?? d.y);
  } else {
    const histogram = spec.marks.some((mark) => mark.type === "histogram");
    for (const point of atKey) {
      const pointMarks = point.marks.filter((m) => shown(m, point));
      for (const right of new Set(pointMarks.map(isRight))) {
        const axisMarks = pointMarks.filter((m) => isRight(m) === right);
        const value = directPrice(point.d, axisMarks.some(isCandle));
        add(
          histogram
            ? (spec.xLabel ?? "Value")
            : (point.d.series ?? (right ? spec.yRight?.label : spec.yLabel) ?? "Value"),
          format(value, histogram ? (spec.xFormat ?? config) : axisFormat(right)),
          histogram ? value : undefined,
        );
      }
    }
  }
  const volumes = new Set<Point>();
  for (const { label, values, pane, mark } of extras) {
    for (const point of atKey) {
      if (!matches(mark, point.d) || !shown(mark, point, pane)) continue;
      if (label === "Vol") {
        if (volumes.has(point)) continue;
        volumes.add(point);
      }
      const name =
        !mark.series && atKey.length > 1 && point.d.series ? point.d.series + " " + label : label;
      add(
        name,
        format(
          values[point.index] ?? NaN,
          label === "Vol"
            ? { kind: "compact" }
            : label === "DD"
              ? percent
              : pane >= 0 || label === "RSI"
                ? undefined
                : axisFormat(isRight(mark)),
        ),
      );
    }
  }
  hud.replaceChildren(...items.flatMap((item, i) => (i ? [" ", item] : [item])));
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

const fanBands = [
  ["p5", "p95", 0.1],
  ["p10", "p90", 0.16],
  ["p25", "p75", 0.28],
] as const;

const isGroupedBar = (type: string) =>
  type === "bar" || type === "barX" || type.startsWith("bullet") || type.startsWith("variance");
const isBarMark = (type: string) => isGroupedBar(type) || type.startsWith("waterfall");

const pushFanDomain = (d: PlotDatum, domain: number[]) => {
  for (const [loKey, hiKey] of fanBands) {
    if (d[loKey] !== undefined) domain.push(d[loKey]!);
    if (d[hiKey] !== undefined) domain.push(d[hiKey]!);
  }
};

const drawFan = (group: SVGElement, data: Point[], y: (v: number) => number, color: string) => {
  for (const [loKey, hiKey, opacity] of fanBands)
    drawBand(
      group,
      data,
      y,
      color,
      (d) => d[hiKey],
      (d) => d[loKey],
      opacity,
    );
};

const drawBand = (
  parent: SVGElement,
  data: Point[],
  y: (v: number) => number,
  color: string,
  hi: (d: PlotDatum) => number | undefined = (d) => directPrice(d),
  lo: (d: PlotDatum) => number | undefined = (d) => d.y2,
  opacity = 0.18,
) => {
  let up: string[] = [];
  let loPts: string[] = [];
  let step = 0;
  let prev: Point | undefined;
  let prevUp = "";
  let prevLo = "";
  const flush = () => {
    if (up.length)
      draw(parent, "path", {
        d: "M" + up.join("L") + "L" + loPts.reverse().join("L") + "Z",
        "data-pb-step": step || undefined,
        fill: color,
        "fill-opacity": opacity,
        stroke: "none",
      });
    up = [];
    loPts = [];
  };
  for (const p of data) {
    const hv = hi(p.d);
    const lv = lo(p.d);
    if (hv === undefined || lv === undefined) continue;
    const a = y(hv);
    const b = y(lv);
    if (!finite(a) || !finite(b)) continue;
    const next = max(p.step, prev?.step ?? 0);
    if (!prev || step !== next) {
      flush();
      step = next;
      if (prevUp) {
        up.push(prevUp);
        loPts.push(prevLo);
      }
    }
    prevUp = p.x + "," + a;
    prevLo = p.x + "," + b;
    up.push(prevUp);
    loPts.push(prevLo);
    prev = p;
  }
  flush();
};

const drawCandle = (
  group: SVGElement,
  id: Attributes,
  cx: number,
  half: number,
  bar: Pick<HeikinAshiPoint, "open" | "high" | "low" | "close">,
  y: (v: number) => number,
  ink: string,
  ohlc: boolean,
) => {
  const g = draw(group, "g", id);
  const open = y(bar.open);
  const close = y(bar.close);
  draw(g, "line", { x1: cx, y1: y(bar.high), x2: cx, y2: y(bar.low), stroke: ink });
  if (ohlc) {
    draw(g, "line", { x1: cx - half, y1: open, x2: cx, y2: open, stroke: ink });
    draw(g, "line", { x1: cx, y1: close, x2: cx + half, y2: close, stroke: ink });
  } else {
    const top = min(open, close);
    draw(g, "rect", {
      x: cx - half,
      y: top,
      width: half * 2,
      height: max(1, abs(close - open)),
      fill: bar.close > bar.open ? "var(--viz-up-soft)" : ink,
      stroke: ink,
    });
  }
};

const xBounds = (spec: PlotSpec, keys: Point["key"][], zoomed: boolean, numericX: boolean) => {
  if (!numericX) return [0, 1] as const;
  const toX = (v: number) => (timed(spec) ? (parseTimeValue(v) ?? v) : v);
  if (!zoomed && spec.xDomain) return [toX(spec.xDomain[0]), toX(spec.xDomain[1])] as const;
  const refs = zoomed
    ? []
    : spec.marks.flatMap((m) =>
        isRef(m) && m.type.endsWith("X")
          ? (m.range ?? (m.value !== undefined ? [m.value] : [])).map(toX)
          : [],
      );
  return [min(num(keys[0]), ...refs), max(num(keys.at(-1)), ...refs)] as const;
};

const xMapper = (
  spec: PlotSpec,
  keys: Point["key"][],
  box: Box,
  flipped: boolean,
  padded: boolean,
  zoomed: boolean,
) => {
  const { left, right, top, bottom } = box;
  const span = flipped ? bottom - top : right - left;
  const trading = spec.xScale === "tradingTime";
  const logX = spec.xScale === "log";
  const numericX = !flipped && !trading && keys.every(isNum);
  const [xMin, xMax] = xBounds(spec, keys, zoomed, numericX);
  const slots = new Map(keys.map((key, i) => [key, i]));
  const coordX = (v: number) => (logX ? Math.log(v) : v);
  const loX = numericX ? coordX(xMin) : xMin;
  const hiX = numericX ? coordX(xMax) : xMax;
  const spacing =
    keys.length > 1
      ? min(...keys.slice(1).map((k, i) => coordX(num(k)) - coordX(num(keys[i]))))
      : hiX - loX;
  const pad = padded ? spacing / 2 : 0;
  return (key: Point["key"]) => {
    if (numericX && isNum(key)) {
      const ratio = hiX > loX ? (coordX(key) - loX + pad) / (hiX - loX + 2 * pad) : 0.5;
      return left + ratio * span;
    }
    let slot = slots.get(key);
    if (slot === undefined) {
      const n = num(key);
      if ((!trading || zoomed) && n < num(keys[0])) return left - 1;
      if (zoomed && n > num(keys.at(-1))) return right + 1;
      slot = trading ? keys.filter((k) => num(k) < n).length : keys.findIndex((k) => k > key);
      if (slot < 1 && !trading) return right + 1;
    }
    return (flipped ? top : left) + ((slot + 0.5) / max(1, keys.length)) * span;
  };
};

type Box = { left: number; right: number; top: number; bottom: number; height: number };
/** Redraw in the poster's coordinate system, keeping the SVG and its event targets stable. */
const renderInteractiveView = (
  svg: SVGSVGElement,
  spec: PlotSpec,
  points: Point[],
  keys: Point["key"][],
  box: Box,
  extras: Indicator[],
  log: boolean,
  axisFormat: AxisFormat,
  sameNorm = true,
  zoomed = false,
) => {
  const { left, right, top, bottom, height } = box;
  const series = groupSeries(points);
  const { marks, yRight } = spec;
  const normalized = spec.normalize !== "none";
  const flipped = marks.some(
    (m) => (financialBar.test(m.type) || m.type === "barX") && m.type.endsWith("X"),
  );
  const bars = marks.filter(
    (m) => financialBar.test(m.type) || m.type === "bar" || m.type === "barX",
  );
  const dual = yRight || marks.some(isRight);
  const span = flipped ? bottom - top : right - left;
  const width = span / max(1, keys.length);
  const padded =
    spec.xScale === "tradingTime" ||
    bars.length > 0 ||
    extras.some((a) => a.macd.length > 0 || a.label === "Vol") ||
    marks.some(isCandle);
  const x = xMapper(spec, keys, box, flipped, padded, zoomed);
  const panes = extras.filter((a) => a.pane >= 0);
  const overlays = extras.filter((a) => a.pane < 0);
  svg.replaceChildren();
  const text = (g: SVGElement, x: number, y: number, label: string, anchor = "middle") => {
    draw(g, "text", {
      x,
      y,
      "data-viz-tick": "",
      "text-anchor": anchor,
      fill: "var(--viz-label)",
    }).textContent = label;
  };
  const line = (
    g: SVGElement,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    stroke: string,
    dash?: string,
    flip = false,
  ) =>
    draw(g, "line", {
      ...(flip ? { x1: y1, y1: x1, x2: y2, y2: x2 } : { x1, y1, x2, y2 }),
      stroke,
      "stroke-dasharray": dash,
    });
  const rect = (
    g: SVGElement,
    a: number,
    b: number,
    c: number,
    d: number,
    fill: string,
    flip = false,
  ): SVGElement => {
    if (flip) return rect(g, b, a, d, c, fill);
    return draw(g, "rect", {
      x: min(a, c),
      y: min(b, d),
      width: abs(c - a),
      height: abs(d - b),
      fill,
    });
  };
  const direction = (n: number) => (n < 0 ? "var(--viz-down)" : "var(--viz-up)");
  const axis = (secondary: boolean) => {
    const logarithmic = secondary ? !normalized && yRight?.scale === "log" : log;
    const scale = (v: number) => (logarithmic ? Math.log(v) : v);
    const domain: number[] = [];
    const hasCandleAxis = marks.some((m) => isCandle(m) && isRight(m) === secondary);
    for (const p of points) {
      const { d, index, span } = p;
      const axisMarks = p.marks.filter((m) => isRight(m) === secondary);
      if (axisMarks.some((m) => m.type === "heikinAshi") && p.ha) domain.push(p.ha.low, p.ha.high);
      if (axisMarks.some((m) => m.type === "candlestick" || m.type === "ohlc"))
        domain.push(d.low ?? d.close!, d.high ?? d.close!);
      if (axisMarks.some((m) => !isCandle(m))) {
        const yVal = directPrice(d);
        domain.push(span?.start ?? yVal, span?.end ?? yVal);
        if (d.y2 !== undefined) domain.push(d.y2);
        pushFanDomain(d, domain);
        if (!span && d.target !== undefined) domain.push(d.target, ...(d.ranges ?? []));
      }
      for (const a of overlays)
        if (isRight(a.mark) === secondary) {
          const v = a.values[index];
          const macd = a.macd[index];
          if (isNum(v)) domain.push(v);
          if (macd) domain.push(0, macd.signal ?? 0, macd.histogram ?? 0);
        }
    }
    for (const m of marks) {
      if (isRef(m) && m.type.endsWith(flipped ? "X" : "Y") && isRight(m) === secondary)
        domain.push(...(m.range ?? (m.value !== undefined ? [m.value] : [])));
    }
    if (spec.frames && !bars.length && !dual && !normalized) {
      for (const f of spec.frames)
        for (const d of f.data) domain.push(directPrice(d, hasCandleAxis));
    }
    const zeroBar = bars.some((m) => isRight(m) === secondary);
    if (zeroBar) domain.push(0);
    const limits = secondary ? yRight?.domain : spec.yDomain;
    const numbers = domain.filter((n) => !logarithmic || n > 0).map(scale);
    const [low, high] =
      sameNorm && limits && (!logarithmic || limits[0] > 0)
        ? [
            scale(zeroBar && !logarithmic ? min(0, limits[0]) : limits[0]),
            scale(zeroBar && !logarithmic ? max(0, limits[1]) : limits[1]),
          ]
        : numbers.length
          ? [min(...numbers), max(...numbers)]
          : [0, 1];
    const ticks = draw(svg, "g", { "data-pb-axis": secondary ? "right" : "left" });
    const fmt = axisFormat(secondary);
    if (secondary && yRight?.label) text(ticks, right + 6, top - 10, yRight.label, "start");
    for (let i = 0; i <= 4; i++) {
      const cy = top + ((bottom - top) * i) / 4;
      const value = high - ((high - low) * i) / 4;
      const label = format(logarithmic ? Math.exp(value) : value, fmt);
      if (flipped) text(ticks, right - ((right - left) * i) / 4, height - 8, label);
      else {
        if (!secondary)
          draw(ticks, "line", { x1: left, x2: right, y1: cy, y2: cy, "data-viz-grid": "" });
        text(ticks, secondary ? right + 6 : left - 6, cy + 4, label, secondary ? "start" : "end");
      }
    }
    return (v: number) => {
      const f = (scale(v) - low) / (high - low || 1);
      return flipped ? left + f * (right - left) : bottom - f * (bottom - top);
    };
  };
  const yLeft = axis(false);
  const yRightScale = dual ? axis(true) : yLeft;
  const days = (num(keys.at(-1)) - num(keys[0])) / 86400000;
  const count = min(keys.length - 1, max(1, Math.floor((right - left) / 90)));
  for (let i = 0; i <= count; i++) {
    const key = keys[round(((keys.length - 1) * i) / (count || 1))]!;
    const label = timed(spec) ? formatTimeFull(num(key), true) : "";
    if (flipped) text(svg, left - 6, x(key) + 4, String(key), "end");
    else
      text(
        svg,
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
    const position = x(p.key);
    const m0 = p.marks[0];
    const focusVal =
      p.span?.end ??
      (m0?.type === "heikinAshi" && p.ha
        ? p.ha.close
        : directPrice(p.d, Boolean(m0 && isCandle(m0))));
    const value = (isRight(m0) ? yRightScale : yLeft)(focusVal);
    p.x = flipped ? value : position;
    p.y = flipped ? position : value;
  }
  const path = (
    parent: SVGElement,
    data: Point[],
    value: (p: Point) => number | null | undefined,
    color: string,
    mark: PlotMark,
    dashed = false,
  ) => {
    const area = mark.type === "area";
    let d = "";
    let step = 0;
    let start = 0;
    let previous: Point | undefined;
    let last = "";
    const finish = () => {
      if (!d) return;
      if (area) d += "L" + previous!.x + "," + bottom + "H" + start + "Z";
      draw(parent, "path", {
        d,
        "data-pb-step": step || undefined,
        fill: area ? color : "none",
        "fill-opacity": 0.18,
        stroke: color,
        "stroke-width": 2,
        "stroke-dasharray": dashed && "6 3",
      });
    };
    for (const p of data) {
      const n = value(p);
      if (!finite(n)) continue;
      // Share the boundary vertex, but reveal an edge only once both ends are visible.
      const next = max(p.step, previous?.step ?? 0);
      if (!previous || step !== next) {
        finish();
        step = next;
        start = previous?.x ?? p.x;
        d = last;
      }
      const xy = p.x + "," + n;
      d += !d
        ? "M" + xy
        : mark.type !== "step"
          ? "L" + xy
          : mark.curve === "step-before"
            ? "V" + n + "H" + p.x
            : "H" + p.x + "V" + n;
      previous = p;
      last = "M" + xy;
    }
    finish();
  };
  let colorIndex = 0;
  const layer = (mark: PlotMark, index = 0, parent: SVGElement = svg, pane = -1) => {
    const name = layerName(spec, mark, pane, index);
    const color = "var(--viz-" + ((colorIndex++ % 8) + 1) + ")";
    const group = draw(parent, "g", {
      "data-pb-layer": name,
      "data-mark": mark.type,
      "data-pb-axis-side": mark.axis ?? "left",
      "data-pb-step": markStep(spec, mark, pane) || undefined,
      fill: color,
    });
    return { group, color };
  };
  const annotation = "var(--viz-annotation)";
  const drawReference = (m: PlotMark, y: (value: number) => number) => {
    const vertical = m.type.endsWith("X");
    const position =
      vertical && !flipped ? (v: number) => x(timed(spec) ? parseTimeValue(v)! : v) : y;
    const [start, end] = m.range ?? [m.value!, m.value!];
    const a = position(start),
      b = position(end);
    const low = vertical ? left : top,
      high = vertical ? right : bottom;
    if (!(max(a, b) >= low && min(a, b) <= high)) return;
    const { group } = layer(m);
    const from = clamp(a, high, low),
      to = clamp(b, high, low);
    const l = vertical ? from : left,
      t = vertical ? top : from;
    const r = vertical ? to : right,
      z = vertical ? bottom : to;
    if (m.range) attr(rect(group, l, t, r, z, annotation), "opacity", 0.14);
    else line(group, l, t, r, z, annotation, "4 3");
    if (m.label && m.annotate !== false)
      text(
        group,
        vertical ? (l + r) / 2 : right - 6,
        vertical ? top + 12 : (t + z) / 2 - 4,
        m.label,
        vertical ? "middle" : "end",
      );
  };
  for (const m of marks) {
    const { type } = m;
    const y = isRight(m) ? yRightScale : yLeft;
    if (isRef(m)) {
      drawReference(m, y);
      continue;
    }
    if (derived.test(type)) continue;
    const flagged =
      type === "event" && spec.data.some((d) => matches(m, d) && (d.badge || d.eventKind));
    const matched = series.filter((data) => matches(m, data[0]!.d));
    const grouped = isGroupedBar(type);
    const slotSpan = (width * 0.76) / (grouped ? max(1, matched.length) : 1);
    for (const [order, data] of matched.entries()) {
      const { group, color } = layer(m, data[0]!.seriesIndex);
      if (lines.test(type)) path(group, data, (p) => y(directPrice(p.d)), color, m);
      if (type.endsWith("Band")) drawBand(group, data, y, color);
      if (type === "fan") {
        drawFan(group, data, y, color);
        path(group, data, (p) => y(p.d.p50 ?? p.d.y), color, m);
      }
      for (const [j, p] of data.entries()) {
        const { d, x: cx, span } = p;
        const val = directPrice(d, isCandle(m));
        const cy = y(val);
        const id = { "data-viz-id": d.id, "data-pb-step": p.step || undefined };
        if (type === "dot" || type === "scatter")
          draw(group, "circle", { ...id, cx, cy, r: m.radius ?? 4 });
        if (type === "event" && (!flagged || d.badge || d.eventKind)) {
          const g = draw(group, "g", id);
          const label = d.badge || d.eventKind || d.label;
          const half = label.length * 4 + 7;
          const center = clamp(cx, right - half, left + half);
          attr(
            line(group, cx, top, cx, bottom, annotation, "2 2"),
            "data-pb-step",
            p.step || undefined,
          );
          set(rect(g, center - half, top - 20, center + half, top, "var(--background)"), {
            rx: 10,
            stroke: annotation,
          });
          text(g, center, top - 6, label);
        }
        if (isBarMark(type)) {
          const pos = x(p.key) + (grouped ? (order - (matched.length - 1) / 2) * slotSpan : 0);
          const half = min(flipped ? 16 : 36, (slotSpan * 0.88) / 2);
          const g = draw(group, "g", id);
          const start = log ? bottom : y(span?.start ?? 0);
          const end = y(span?.end ?? val);
          const bullet = type.startsWith("bullet");
          const signed = type.startsWith("variance") || span?.role === "delta";
          const block = (edge: number, w: number, ink: string) =>
            rect(g, pos - w, start, pos + w, edge, ink, flipped);
          if (span && j) {
            const prev = data[j - 1]!;
            const level = y(prev.span!.end);
            line(
              g,
              x(prev.key) + half,
              level,
              pos - half,
              level,
              "var(--viz-axis)",
              "3 3",
              flipped,
            );
          }
          if (bullet) {
            for (const n of d.ranges ?? []) attr(block(y(n), half, color), "opacity", 0.16);
            block(end, half / 2, color);
            const target = y(d.target!);
            attr(
              line(
                g,
                pos - half,
                target,
                pos + half,
                target,
                "var(--foreground)",
                undefined,
                flipped,
              ),
              "stroke-width",
              3,
            );
          } else block(end, half, signed ? direction(d.y) : color);
          if (type !== "bar" && spec.directLabels !== false) {
            const fmt = axisFormat(isRight(m));
            const label =
              d.valueLabel ?? (signed ? formatFinanceDelta(d.y, fmt) : format(p.value, fmt));
            text(
              g,
              flipped ? min(end + 4, right - label.length * 8) : pos,
              flipped ? pos + 4 : end - 4,
              label,
              flipped ? "start" : "middle",
            );
          }
        }
        if (hasBar(d) && isCandle(m)) {
          const bar =
            type === "heikinAshi" && p.ha
              ? p.ha
              : { open: d.open!, high: d.high!, low: d.low!, close: d.close! };
          drawCandle(
            group,
            id,
            cx,
            min(16, width * 0.3),
            bar,
            y,
            direction(bar.close - bar.open),
            type === "ohlc",
          );
        }
      }
    }
  }
  for (const { mark, pane, values, macd, label } of extras) {
    const sub = pane >= 0;
    const parent = sub
      ? draw(svg, "g", {
          "data-pb-pane": mark.type,
          "data-pb-pane-index": pane,
          "data-pb-step": markStep(spec, mark, pane) || undefined,
        })
      : svg;
    const domain = points.flatMap(({ index }) => [
      values[index] ?? 0,
      macd[index]?.signal ?? 0,
      macd[index]?.histogram ?? 0,
    ]);
    const floor = min(0, ...domain);
    const ceiling = max(0, ...domain);
    const h = (height - 28 - bottom) / (panes.length || 1);
    const edge = bottom + (pane + 1) * h;
    const y = sub
      ? (v: number) => edge - ((v - floor) / (ceiling - floor || 1)) * (h - 14)
      : isRight(mark)
        ? yRightScale
        : yLeft;
    if (sub) text(parent, left - 6, edge - h / 2, label, "end");
    for (const data of series) {
      if (!matches(mark, data[0]!.d)) continue;
      const { group, color } = layer(mark, data[0]!.seriesIndex, parent, pane);
      const volume = label === "Vol";
      if (volume || macd.length)
        for (const { index, x, step } of data) {
          const v = volume ? values[index] : macd[index]?.histogram;
          if (isNum(v))
            attr(
              rect(
                group,
                x - width * 0.3,
                y(0),
                x + width * 0.3,
                y(v),
                volume ? color : direction(v),
              ),
              "data-pb-step",
              step || undefined,
            );
        }
      if (!volume) path(group, data, (p) => y(values[p.index] ?? NaN), color, mark);
      if (macd.length)
        path(group, data, (p) => y(macd[p.index]?.signal ?? NaN), "var(--viz-2)", mark, true);
    }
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
  const stage = own(figure, "[data-pb-stage],[data-plot-scroll]") ?? figure;
  const oldStyle = stage.getAttribute("style");
  const oldTab = stage.getAttribute("tabindex");
  const wasStage = stage.hasAttribute("data-pb-stage");
  set(stage, { "data-pb-stage": "", tabindex: 0 });
  const before = stage === figure ? svg : stage;
  const oldHud = own(figure, "[data-pb-hud]");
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
    fill: "var(--primary)",
    stroke: "var(--background)",
  });
  const brush = draw(overlay, "rect", {
    "data-pb-brush": "",
    hidden: "",
    display: "none",
    y: top,
    height: height - 28 - top,
  });
  let reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  const time = timed(spec);
  let rows = spec.data;
  let normalize = spec.normalize ?? "none";
  const prepare = () => {
    const view = { ...spec, data: rows, normalize };
    const data = pointsFor(spec, rows, rows === spec.data ? poster : undefined);
    const extras = indicators(view, data);
    // Inherit the sorted numeric/time order, or the original category order.
    const keys = [...new Set(data.map((p) => p.key))];
    return { view, data, extras, keys };
  };
  let { view, data, extras, keys } = prepare();
  const refresh = () => {
    ({ view, data, extras, keys } = prepare());
  };
  let start = 0;
  let end = keys.length - 1;
  let log = spec.yScale === "log";
  let points = data;
  let currentStep = Infinity;
  let visible = data;
  let ordered: Point[] = [];
  let current: Point | undefined;
  let pinned: string | undefined;
  const axisFormat: AxisFormat = (right) =>
    normalize === "percentChange"
      ? percent
      : normalize === "base100"
        ? { kind: "number", decimals: 1 }
        : right
          ? spec.yRight?.format
          : (spec.format ?? (spec.marks.some(isCandle) ? { kind: "currency" } : undefined));
  const hidden = new Set<string>();
  const shown = (m: PlotMark, p: Point, pane = -1) =>
    markStep(spec, m, pane) <= currentStep && !hidden.has(layerName(spec, m, pane, p.seriesIndex));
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
      readout(hud, p, visible, spec, extras, axisFormat, shown);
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
    if (log && normalize !== "none") {
      normalize = "none";
      refresh();
    }
    render();
  });
  const rebase = button(toolbar, "", () => {
    normalize = normalize === "percentChange" ? "none" : "percentChange";
    log = false;
    refresh();
    render();
  });
  let dynamic = false;
  const render = () => {
    for (const [btn, i] of rangeButtons) pressed(btn, start === i && end === keys.length - 1);
    pressed(scale, log);
    scale.textContent = log ? "Linear" : "Log";
    pressed(rebase, normalize === "percentChange");
    rebase.textContent = normalize === "percentChange" ? "Value" : "% Change";
    const windowKeys = keys.slice(start, end + 1);
    const subset = new Set(windowKeys);
    points = data.filter((p) => subset.has(p.key)).map((p) => ({ ...p }));
    const full =
      !start &&
      end === keys.length - 1 &&
      initialLog === log &&
      initialMode === normalize &&
      rows === spec.data;
    points.forEach((p, i) => {
      if (!finite(p.x)) p.x = left + ((right - left) * i) / (points.length - 1 || 1);
      if (!finite(p.y)) p.y = (top + bottom) / 2;
    });
    if (full) {
      if (dynamic) restore();
    } else if (
      spec.marks.every(
        (m) =>
          isRef(m) ||
          derived.test(m.type) ||
          lines.test(m.type) ||
          isCandle(m) ||
          financialBar.test(m.type) ||
          /^(bar|barX|dot|scatter|event|areaBand|confidenceBand|fan)$/u.test(m.type),
      ) &&
      (line ||
        extras.length ||
        spec.marks.some(
          (m) =>
            isCandle(m) ||
            financialBar.test(m.type) ||
            /^(bar|barX|dot|scatter|areaBand|confidenceBand|fan)$/u.test(m.type),
        ))
    ) {
      renderInteractiveView(
        svg,
        view,
        points,
        windowKeys,
        box,
        extras,
        log,
        axisFormat,
        initialMode === normalize,
        start > 0 || end < keys.length - 1,
      );
    } else {
      // Keep specialized poster shapes and their labels together when brushing.
      restore();
      const xs = points.length ? points.map((p) => p.x) : [left, right];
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
    style();
    applySteps();
  };
  const windowRange = (from: number, to: number) => {
    start = clamp(from, keys.length - 1);
    end = clamp(to, keys.length - 1, start);
    render();
  };
  const last = num(keys.at(-1));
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
      const i = months === -1 ? 0 : keys.findIndex((k) => num(k) >= since);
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
            refresh();
            windowRange(0, keys.length - 1);
          },
        )
      : undefined;
  const legend: Stop[] = [];
  if (options.legendToggle !== false) {
    for (const span of ownAll(figure, "[data-viz-legend] > span[data-pb-layer]")) {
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
      attr(btn, "data-pb-step", hooks(span).pbStep);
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
    pinned = undefined;
    hidden.clear();
    for (const btn of ownAll(figure, "[data-pb-legend-btn]")) pressed(btn, true);
    log = initialLog;
    normalize = initialMode;
    refresh();
    windowRange(0, keys.length - 1);
  };
  button(toolbar, "Reset", reset);
  const applySteps = buildSteps(figure, spec.steps?.length ?? 0, (step) => {
    currentStep = step;
    visible = points.filter(
      (p) =>
        p.step <= step &&
        spec.marks.some((m) => !isRef(m) && eligible(m, p.d) && matches(m, p.d) && shown(m, p)),
    );
    ordered = groupSeries(visible).flat();
    focus(undefined, false);
  });
  on<CustomEvent>(figure, "pb:step", (e) => figure.setStep?.(num(e.detail?.step ?? e.detail)));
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
  const announcer = own(figure, "[data-viz-announcer]");
  let saved: Node[] | undefined;
  const fitSlide = () => {
    const body = slide && first(slide, "[data-slide-body]");
    if (
      body &&
      body.clientHeight > 0 &&
      window.innerWidth > 900 &&
      window.innerHeight > 780 &&
      window.innerWidth > window.innerHeight
    ) {
      const overhead = max(0, figure.offsetHeight - stage.clientHeight);
      const room = body.clientHeight - overhead - 16;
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
        const i = current ? ordered.indexOf(current) : key === "ArrowRight" ? -1 : ordered.length;
        const n =
          key === "Home"
            ? 0
            : key === "End"
              ? ordered.length - 1
              : i + (key === "ArrowRight" ? 1 : -1);
        focus(ordered[clamp(n, ordered.length - 1)]);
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
    life.destroy();
    explore.destroy();
    player?.destroy();
    handlers.delete(receive);
    if (group && !handlers.size) groups.delete(group);
    if (!announcer) own(figure, "[data-viz-announcer]")?.remove();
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
    const svg = own<SVGSVGElement>(
      figure,
      "[data-plot-scroll] svg,svg[data-pb-plot-box],:scope > svg",
    );
    const source = own<HTMLTemplateElement>(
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
    const data = spec.frames?.[0]?.data ?? spec.data;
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
