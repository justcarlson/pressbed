// @vitest-environment happy-dom
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { initPbCharts, initPbDecks } from "../src/viz/chart-runtime.ts";
import { renderPlotFigure, type PlotSpec } from "../src/viz/plot-adapter.ts";

const q = <T extends Element>(parent: ParentNode, selector: string): T => {
  const node = parent.querySelector<T>(selector);
  assert.isNotNull(node, `Expected ${selector}`);
  return node!;
};

const qAll = <T extends Element>(parent: ParentNode, selector: string): Array<T> => [
  ...parent.querySelectorAll<T>(selector),
];

const buttonByText = (parent: ParentNode, text: string): HTMLButtonElement => {
  const match = qAll<HTMLButtonElement>(parent, "button").find(
    (node) => node.textContent?.trim() === text,
  );
  assert.isDefined(match, `Expected button ${text}`);
  return match!;
};

const resetDom = (): void => {
  document.body.replaceChildren();
  document.documentElement.removeAttribute("style");
  delete document.documentElement.dataset.pbChartBooted;
  delete document.documentElement.dataset.uiMode;
  window.location.hash = "";
};

const mount = (html: string): HTMLElement => {
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.append(root);
  return root;
};

const dispatchKey = (target: EventTarget, key: string): KeyboardEvent => {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
};

const dispatchWheel = (target: EventTarget, deltaY: number): WheelEvent => {
  const event = new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
};

const baseRows = (
  values: readonly [number, number, number] = [40, 55, 48],
  second: readonly [number, number, number] = [28, 34, 42],
) => [
  { id: "n1", label: "Q1", x: 1, y: values[0], series: "North" },
  { id: "n2", label: "Q2", x: 2, y: values[1], series: "North" },
  { id: "n3", label: "Q3", x: 3, y: values[2], series: "North" },
  { id: "s1", label: "Q1", x: 1, y: second[0], series: "South" },
  { id: "s2", label: "Q2", x: 2, y: second[1], series: "South" },
  { id: "s3", label: "Q3", x: 3, y: second[2], series: "South" },
];

const multiLineSpec = (
  id: string,
  values: readonly [number, number, number] = [40, 55, 48],
  second: readonly [number, number, number] = [28, 34, 42],
): PlotSpec => ({
  id,
  title: `Revenue ${id}`,
  interactive: true,
  data: baseRows(values, second),
  marks: [{ type: "line" }],
});

const timeLineSpec = (id: string, values: readonly [number, number, number]): PlotSpec => ({
  id,
  title: `Time ${id}`,
  xScale: "time",
  interactive: true,
  syncGroup: "stocks",
  data: [
    { id: "a1", label: "Jan", x: "2026-01-05", y: values[0], series: "North" },
    { id: "a2", label: "Feb", x: "2026-02-05", y: values[1], series: "North" },
    { id: "a3", label: "Mar", x: "2026-03-05", y: values[2], series: "North" },
    { id: "b1", label: "Jan", x: "2026-01-05", y: values[0] / 2, series: "South" },
    { id: "b2", label: "Feb", x: "2026-02-05", y: values[1] / 2, series: "South" },
    { id: "b3", label: "Mar", x: "2026-03-05", y: values[2] / 2, series: "South" },
  ],
  marks: [{ type: "line" }],
});

const frameSpec: PlotSpec = {
  id: "frames",
  title: "Frame scrubber",
  interactive: true,
  data: [],
  marks: [{ type: "line" }],
  frames: [
    {
      id: "fy25",
      label: "FY25",
      data: [
        { id: "a", label: "Q1", x: 1, y: 10 },
        { id: "b", label: "Q2", x: 2, y: 20 },
      ],
    },
    {
      id: "fy26",
      label: "FY26",
      data: [
        { id: "a", label: "Q1", x: 1, y: 300 },
        { id: "b", label: "Q2", x: 2, y: 600 },
      ],
    },
  ],
};

const waterfallSpec: PlotSpec = {
  id: "deck-bridge",
  title: "FY26 bridge",
  interactive: true,
  format: { kind: "currency", currencyCode: "USD", compact: true },
  data: [
    { id: "start", label: "FY25", x: "FY25", y: 100, role: "start" },
    { id: "volume", label: "Volume", x: "Volume", y: 20, role: "delta" },
    { id: "price", label: "Price", x: "Price", y: -10, role: "delta" },
    { id: "end", label: "FY26", x: "FY26", y: 110, role: "total" },
  ],
  steps: [{ label: "Start", datumCount: 1 }, { label: "Drivers", datumCount: 3 }, { label: "End" }],
  marks: [{ type: "waterfall" }],
};

const deckHtml = (figures: ReadonlyArray<string>): string =>
  `<div data-slot="deck" data-pb-deck="1">${figures
    .map((figure) => `<section data-slot="slide">${figure}</section>`)
    .join("")}</div>`;

describe("pb-chart runtime hydration and interaction", () => {
  it.effect(
    "hydrates HUD, toolbar, crosshair overlay, legend buttons and restores on teardown",
    () =>
      Effect.sync(() => {
        resetDom();
        const root = mount(renderPlotFigure(multiLineSpec("hydrate")));
        const figure = q<HTMLElement>(root, "figure");
        const stop = initPbCharts(root);

        assert.strictEqual(figure.dataset.pbAnimState, "play");
        const hud = q<HTMLElement>(figure, "[data-pb-hud]");
        const items = qAll<HTMLElement>(hud, "[data-pb-hud-item]");
        assert.isAtLeast(items.length, 3);
        const hudText = hud.textContent ?? "";
        assert.include(hudText, "Q3");
        assert.include(hudText, "North");
        assert.include(hudText, "South");
        assert.include(hudText, "48");
        assert.include(hudText, "42");

        const toolbar = q<HTMLElement>(figure, "[data-pb-toolbar]");
        assert.isNotNull(buttonByText(toolbar, "Log"));
        assert.isNotNull(buttonByText(toolbar, "Reset"));
        assert.isNotNull(buttonByText(toolbar, "Explore"));
        const explore = buttonByText(toolbar, "Explore");
        assert.strictEqual(explore.getAttribute("aria-pressed"), "false");
        const done = buttonByText(toolbar, "Done");
        assert.isTrue(done.hidden);

        const stage = q<HTMLElement>(figure, "[data-pb-stage]");
        assert.strictEqual(stage.getAttribute("tabindex"), "0");
        const svg = q<SVGSVGElement>(figure, "svg.pb-plot");
        const overlay = q<SVGGElement>(svg, "[data-pb-overlay]");
        assert.strictEqual(overlay.getAttribute("pointer-events"), "none");
        assert.isNotNull(q(overlay, '[data-pb-crosshair="x"]'));
        assert.isNotNull(q(overlay, '[data-pb-crosshair="y"]'));
        assert.isNotNull(q(overlay, "[data-pb-focus-dot]"));
        assert.strictEqual(q(overlay, '[data-pb-crosshair="x"]').getAttribute("display"), "none");

        const legend = q<HTMLElement>(figure, "[data-viz-legend]");
        const legendButtons = qAll<HTMLButtonElement>(legend, "button[data-pb-legend-btn]");
        assert.lengthOf(legendButtons, 2);
        assert.deepStrictEqual(
          legendButtons.map((btn) => btn.dataset.pbLayer),
          ["mark-0-0", "mark-0-1"],
        );
        assert.deepStrictEqual(
          legendButtons.map((btn) => btn.textContent?.trim()),
          ["North", "South"],
        );
        for (const btn of legendButtons)
          assert.strictEqual(btn.getAttribute("aria-pressed"), "true");

        stop();
        assert.isNull(figure.querySelector("[data-pb-toolbar]"));
        assert.isNull(svg.querySelector("[data-pb-overlay]"));
        assert.lengthOf(qAll(figure, "[data-pb-legend-btn]"), 0);
        assert.lengthOf(qAll(figure, "[data-viz-legend] > span[data-pb-layer]"), 2);
        assert.isUndefined(figure.dataset.pbAnimState);
        assert.isNull(figure.querySelector("[data-viz-announcer]"));
        root.remove();
      }),
  );

  it.effect("steps keyboard focus across points and announces each value", () =>
    Effect.sync(() => {
      resetDom();
      const root = mount(renderPlotFigure(multiLineSpec("keys")));
      const figure = q<HTMLElement>(root, "figure");
      const stop = initPbCharts(root);
      const stage = q<HTMLElement>(figure, "[data-pb-stage]");
      const svg = q<SVGSVGElement>(figure, "svg.pb-plot");
      const announcer = q<HTMLElement>(figure, "[data-viz-announcer]");
      const hud = q<HTMLElement>(figure, "[data-pb-hud]");
      const vertical = q(svg, '[data-pb-crosshair="x"]');
      const dot = q(svg, "[data-pb-focus-dot]");

      const right = dispatchKey(stage, "ArrowRight");
      assert.isTrue(right.defaultPrevented);
      assert.notStrictEqual(vertical.getAttribute("display"), "none");
      assert.include(announcer.textContent ?? "", "Q1");
      assert.include(announcer.textContent ?? "", "40");
      assert.include(announcer.textContent ?? "", "28");
      assert.strictEqual(announcer.textContent, "Q1, North 40, South 28");
      assert.include(hud.textContent ?? "", "North");
      assert.include(hud.textContent ?? "", "South");
      assert.isNotNaN(Number(dot.getAttribute("cx")));

      const firstActive = q<SVGElement>(svg, "[data-viz-id][data-pb-active]");
      assert.strictEqual(firstActive.getAttribute("data-pb-active"), "true");

      assert.isTrue(dispatchKey(stage, "ArrowRight").defaultPrevented);
      assert.include(announcer.textContent ?? "", "Q2");
      assert.include(announcer.textContent ?? "", "55");
      assert.include(announcer.textContent ?? "", "34");

      assert.isTrue(dispatchKey(stage, "End").defaultPrevented);
      assert.include(announcer.textContent ?? "", "Q3");
      assert.include(announcer.textContent ?? "", "48");
      assert.include(announcer.textContent ?? "", "42");

      assert.isTrue(dispatchKey(stage, "ArrowLeft").defaultPrevented);
      assert.include(announcer.textContent ?? "", "Q2");

      assert.isTrue(dispatchKey(stage, "Home").defaultPrevented);
      assert.include(announcer.textContent ?? "", "Q1");
      assert.include(announcer.textContent ?? "", "40");

      assert.isTrue(dispatchKey(stage, "Enter").defaultPrevented);
      assert.isNotNull(q(svg, '[data-viz-id="s1"][data-pb-dimmed="true"]'));
      assert.isNull(svg.querySelector('[data-viz-id="n1"][data-pb-dimmed="true"]'));

      stop();
      root.remove();
    }),
  );

  it.effect("toggles legend series visibility and dims hidden layers", () =>
    Effect.sync(() => {
      resetDom();
      const root = mount(renderPlotFigure(multiLineSpec("legend")));
      const figure = q<HTMLElement>(root, "figure");
      const stop = initPbCharts(root);
      const svg = q<SVGSVGElement>(figure, "svg.pb-plot");
      const buttons = qAll<HTMLButtonElement>(figure, "[data-pb-legend-btn]");
      const northButton = buttons[0]!;
      const northLayer = q<SVGGElement>(svg, '[data-mark="line"][data-pb-layer="mark-0-0"]');
      const southLayer = q<SVGGElement>(svg, '[data-mark="line"][data-pb-layer="mark-0-1"]');
      const announcer = q<HTMLElement>(figure, "[data-viz-announcer]");
      const hud = q<HTMLElement>(figure, "[data-pb-hud]");

      northButton.click();
      assert.strictEqual(northButton.getAttribute("aria-pressed"), "false");
      assert.strictEqual(northLayer.getAttribute("data-pb-hidden"), "true");
      assert.isNull(southLayer.getAttribute("data-pb-hidden"));
      assert.strictEqual(announcer.textContent, "North hidden");
      assert.notInclude(hud.textContent ?? "", "North");
      assert.include(hud.textContent ?? "", "South");

      northButton.click();
      assert.strictEqual(northButton.getAttribute("aria-pressed"), "true");
      assert.isNull(northLayer.getAttribute("data-pb-hidden"));
      assert.strictEqual(announcer.textContent, "North shown");
      assert.include(hud.textContent ?? "", "North");

      stop();
      root.remove();
    }),
  );

  it.effect("guards wheel zoom behind Explore mode and exits on Escape", () =>
    Effect.sync(() => {
      resetDom();
      const root = mount(renderPlotFigure(multiLineSpec("explore")));
      const figure = q<HTMLElement>(root, "figure");
      const stop = initPbCharts(root);
      const stage = q<HTMLElement>(figure, "[data-pb-stage]");
      const svg = q<SVGSVGElement>(figure, "svg.pb-plot");
      const toolbar = q<HTMLElement>(figure, "[data-pb-toolbar]");
      const trigger = buttonByText(toolbar, "Explore");
      const done = buttonByText(toolbar, "Done");
      const before = svg.innerHTML;

      const outside = dispatchWheel(stage, -100);
      assert.isFalse(outside.defaultPrevented);
      assert.strictEqual(svg.innerHTML, before);

      trigger.click();
      assert.strictEqual(stage.dataset.exploring, "true");
      assert.strictEqual(stage.style.touchAction, "none");
      assert.strictEqual(trigger.getAttribute("aria-pressed"), "true");
      assert.isFalse(done.hidden);

      const inside = dispatchWheel(stage, -120);
      assert.isTrue(inside.defaultPrevented);
      assert.notStrictEqual(svg.innerHTML, before);

      const escape = dispatchKey(document, "Escape");
      assert.isTrue(escape.defaultPrevented);
      assert.isUndefined(stage.dataset.exploring);
      assert.strictEqual(stage.style.touchAction, "");
      assert.strictEqual(trigger.getAttribute("aria-pressed"), "false");
      assert.isTrue(done.hidden);

      const afterEscape = dispatchWheel(stage, -120);
      assert.isFalse(afterEscape.defaultPrevented);

      trigger.click();
      assert.strictEqual(stage.dataset.exploring, "true");
      done.click();
      assert.isUndefined(stage.dataset.exploring);

      stop();
      root.remove();
    }),
  );

  it.effect("synchronizes crosshair and HUD across a syncGroup without touching other charts", () =>
    Effect.sync(() => {
      resetDom();
      const a = renderPlotFigure(timeLineSpec("sync-a", [40, 55, 48]));
      const b = renderPlotFigure(timeLineSpec("sync-b", [61, 72, 83]));
      const c = renderPlotFigure(multiLineSpec("sync-c"));
      const root = mount(a + b + c);
      const stop = initPbCharts(root);
      const figures = qAll<HTMLElement>(root, "figure");
      const figureA = figures[0]!;
      const figureB = figures[1]!;
      const figureC = figures[2]!;
      const svgA = q<SVGSVGElement>(figureA, "svg.pb-plot");
      const svgB = q<SVGSVGElement>(figureB, "svg.pb-plot");
      const svgC = q<SVGSVGElement>(figureC, "svg.pb-plot");
      const hudA = q<HTMLElement>(figureA, "[data-pb-hud]");
      const hudB = q<HTMLElement>(figureB, "[data-pb-hud]");
      const hudC = q<HTMLElement>(figureC, "[data-pb-hud]");
      const initialC = hudC.textContent;

      const pointA = q<SVGCircleElement>(svgA, '[data-pb-pt][data-viz-id="a2"]');
      const pointB = q<SVGCircleElement>(svgB, '[data-pb-pt][data-viz-id="a2"]');
      const xA = Number(pointA.getAttribute("data-pb-x"));
      const yA = Number(pointA.getAttribute("data-pb-y"));
      const xB = Number(pointB.getAttribute("data-pb-x"));
      const yB = Number(pointB.getAttribute("data-pb-y"));

      svgA.dispatchEvent(
        new PointerEvent("pointermove", {
          clientX: xA,
          clientY: yA,
          bubbles: true,
          cancelable: true,
        }),
      );

      const crossA = q<SVGLineElement>(svgA, '[data-pb-crosshair="x"]');
      const crossB = q<SVGLineElement>(svgB, '[data-pb-crosshair="x"]');
      const crossBY = q<SVGLineElement>(svgB, '[data-pb-crosshair="y"]');
      const crossC = q<SVGLineElement>(svgC, '[data-pb-crosshair="x"]');
      assert.notStrictEqual(crossA.getAttribute("display"), "none");
      assert.strictEqual(Number(crossA.getAttribute("x1")), xA);
      assert.notStrictEqual(crossB.getAttribute("display"), "none");
      assert.strictEqual(Number(crossB.getAttribute("x1")), xB);
      assert.strictEqual(Number(crossBY.getAttribute("y1")), yB);
      assert.strictEqual(crossC.getAttribute("display"), "none");

      assert.include(hudA.textContent ?? "", "2026-02-05");
      assert.include(hudA.textContent ?? "", "55");
      assert.include(hudB.textContent ?? "", "2026-02-05");
      assert.include(hudB.textContent ?? "", "72");
      assert.strictEqual(hudC.textContent, initialC);

      stop();
      root.remove();
    }),
  );

  it.effect("scrubs frames and Reset restores the initial frame", () =>
    Effect.sync(() => {
      resetDom();
      const root = mount(renderPlotFigure(frameSpec));
      const figure = q<HTMLElement>(root, "figure");
      const stop = initPbCharts(root);
      const svg = q<SVGSVGElement>(figure, "svg.pb-plot");
      const playback = q<HTMLElement>(figure, "[data-pb-playback]");
      assert.strictEqual(playback.parentElement, q(figure, "[data-pb-hud]").parentElement);
      const slider = q<HTMLInputElement>(playback, "input[data-pb-scrubber]");
      const label = q<HTMLElement>(playback, "[data-pb-frame]");
      assert.strictEqual(slider.type, "range");
      assert.strictEqual(slider.min, "0");
      assert.strictEqual(slider.max, "1");
      assert.strictEqual(slider.getAttribute("aria-label"), "Frame");
      assert.strictEqual(slider.value, "0");
      assert.strictEqual(label.textContent, "FY25");
      const initialText = svg.textContent ?? "";
      assert.include(initialText, "20");
      assert.notInclude(initialText, "600");

      slider.value = "1";
      slider.dispatchEvent(new Event("input", { bubbles: true }));
      assert.strictEqual(slider.value, "1");
      assert.strictEqual(label.textContent, "FY26");
      assert.notStrictEqual(svg.textContent, initialText);
      assert.include(svg.textContent ?? "", "600");

      const reset = buttonByText(q(figure, "[data-pb-toolbar]"), "Reset");
      reset.click();
      assert.strictEqual(slider.value, "0");
      assert.strictEqual(label.textContent, "FY25");
      assert.strictEqual(svg.textContent, initialText);

      stop();
      root.remove();
    }),
  );

  it.effect("restores the static poster before print and resumes the live view after print", () =>
    Effect.sync(() => {
      resetDom();
      const root = mount(renderPlotFigure(multiLineSpec("print")));
      const figure = q<HTMLElement>(root, "figure");
      const stop = initPbCharts(root);
      const svg = q<SVGSVGElement>(figure, "svg.pb-plot");
      assert.isNotNull(svg.querySelector("[data-pb-overlay]"));

      window.dispatchEvent(new Event("beforeprint"));
      assert.isNull(svg.querySelector("[data-pb-overlay]"));
      assert.isNull(svg.querySelector("[data-viz-id][data-pb-active]"));
      assert.isNotNull(svg.querySelector('[data-mark="line"]'));

      window.dispatchEvent(new Event("afterprint"));
      assert.isNotNull(svg.querySelector("[data-pb-overlay]"));
      assert.isNotNull(svg.querySelector('[data-pb-crosshair="x"]'));

      stop();
      root.remove();
    }),
  );
});

describe("pb-chart deck runtime", () => {
  it.effect("activates the current slide, waits inactive slides and wires deck controls", () =>
    Effect.sync(() => {
      resetDom();
      const root = mount(
        deckHtml([
          renderPlotFigure(multiLineSpec("deck-a")),
          renderPlotFigure(multiLineSpec("deck-b", [11, 22, 33], [5, 7, 9])),
        ]),
      );
      const deck = q<HTMLElement>(root, '[data-slot="deck"]');
      const stop = initPbDecks(root);
      const slides = qAll<HTMLElement>(deck, '[data-slot="slide"]');
      const figureA = q<HTMLElement>(slides[0]!, "figure");
      const figureB = q<HTMLElement>(slides[1]!, "figure");

      assert.strictEqual(deck.dataset.deckReady, "true");
      assert.strictEqual(slides[0]!.getAttribute("data-slide-active"), "true");
      assert.strictEqual(slides[0]!.getAttribute("aria-hidden"), "false");
      assert.isNull(slides[1]!.getAttribute("data-slide-active"));
      assert.strictEqual(slides[1]!.getAttribute("aria-hidden"), "true");
      assert.strictEqual(figureA.dataset.pbAnimState, "play");
      assert.strictEqual(figureB.dataset.pbAnimState, "waiting");

      const controls = q<HTMLElement>(deck, "[data-deck-controls]");
      for (const name of ["Prev", "Next", "Replay R", "Theme T", "Grid G", "HUD H", "Fullscreen F"])
        assert.isNotNull(buttonByText(controls, name), name);
      const counter = q<HTMLElement>(deck, "[data-deck-counter]");
      const announcer = q<HTMLElement>(deck, "[data-deck-announcer]");
      const dots = qAll<HTMLElement>(deck, "[data-deck-dots] > span");
      const progress = q<HTMLElement>(deck, "[data-deck-progress]");
      assert.strictEqual(counter.textContent, "01 / 02");
      assert.strictEqual(announcer.textContent, "Slide 01 / 02");
      assert.strictEqual(announcer.getAttribute("aria-live"), "polite");
      assert.lengthOf(dots, 2);
      assert.strictEqual(dots[0]!.getAttribute("aria-current"), "true");
      assert.isNull(dots[1]!.getAttribute("aria-current"));
      assert.strictEqual(progress.style.inlineSize, "50%");
      assert.isNotNull(deck.querySelector("[data-deck-blackout-veil]"));

      buttonByText(controls, "Next").click();
      assert.isNull(slides[0]!.getAttribute("data-slide-active"));
      assert.strictEqual(slides[0]!.getAttribute("aria-hidden"), "true");
      assert.strictEqual(slides[1]!.getAttribute("data-slide-active"), "true");
      assert.strictEqual(slides[1]!.getAttribute("aria-hidden"), "false");
      assert.strictEqual(figureA.dataset.pbAnimState, "waiting");
      assert.strictEqual(figureB.dataset.pbAnimState, "play");
      assert.strictEqual(counter.textContent, "02 / 02");
      assert.strictEqual(announcer.textContent, "Slide 02 / 02");
      assert.strictEqual(dots[1]!.getAttribute("aria-current"), "true");
      assert.isNull(dots[0]!.getAttribute("aria-current"));

      buttonByText(controls, "Prev").click();
      assert.strictEqual(slides[0]!.getAttribute("data-slide-active"), "true");
      assert.strictEqual(figureA.dataset.pbAnimState, "play");
      assert.strictEqual(figureB.dataset.pbAnimState, "waiting");

      stop();
      assert.isNull(deck.querySelector("[data-deck-controls]"));
      assert.isUndefined(deck.dataset.deckReady);
      assert.isUndefined(slides[0]!.dataset.slideActive);
      assert.isNull(slides[0]!.getAttribute("aria-hidden"));
      assert.isUndefined(figureA.dataset.pbAnimState);
      assert.isNull(figureA.querySelector("[data-pb-toolbar]"));
      root.remove();
    }),
  );

  it.effect("advances and reverses a 3-step waterfall with deck arrow keys", () =>
    Effect.sync(() => {
      resetDom();
      const root = mount(deckHtml([renderPlotFigure(waterfallSpec)]));
      const deck = q<HTMLElement>(root, '[data-slot="deck"]');
      const stop = initPbDecks(root);
      const figure = q<HTMLElement>(deck, "figure");
      const announcer = q<HTMLElement>(deck, "[data-deck-announcer]");
      const progress = q<HTMLElement>(deck, "[data-deck-progress]");
      const stepNodes = (step: number) => qAll<SVGGElement>(figure, `[data-pb-step="${step}"]`);
      const hidden = (step: number) =>
        stepNodes(step).every((node) => node.getAttribute("data-pb-step-hidden") === "true");
      const visible = (step: number) =>
        stepNodes(step).every((node) => node.getAttribute("data-pb-step-hidden") === null);

      assert.isAbove(stepNodes(1).length, 0);
      assert.isAbove(stepNodes(2).length, 0);
      assert.isAbove(stepNodes(3).length, 0);
      assert.isTrue(visible(1));
      assert.isTrue(hidden(2));
      assert.isTrue(hidden(3));
      assert.strictEqual(figure.dataset.pbStepsActive, "true");
      assert.strictEqual(announcer.textContent, "Slide 01 / 01, step 1 of 3");
      assert.closeTo(Number.parseFloat(progress.style.inlineSize), 33.33, 0.1);

      const forward1 = dispatchKey(window, "ArrowRight");
      assert.isTrue(forward1.defaultPrevented);
      assert.isTrue(visible(2));
      assert.isTrue(hidden(3));
      assert.strictEqual(announcer.textContent, "Slide 01 / 01, step 2 of 3");
      assert.closeTo(Number.parseFloat(progress.style.inlineSize), 66.67, 0.1);

      const forward2 = dispatchKey(window, "ArrowRight");
      assert.isTrue(forward2.defaultPrevented);
      assert.isTrue(visible(3));
      assert.isFalse(hidden(2));
      assert.strictEqual(announcer.textContent, "Slide 01 / 01, step 3 of 3");
      assert.strictEqual(progress.style.inlineSize, "100%");

      const overflow = dispatchKey(window, "ArrowRight");
      assert.isTrue(overflow.defaultPrevented);
      assert.strictEqual(announcer.textContent, "Slide 01 / 01, step 3 of 3");
      assert.isTrue(visible(3));

      const backward1 = dispatchKey(window, "ArrowLeft");
      assert.isTrue(backward1.defaultPrevented);
      assert.isTrue(visible(2));
      assert.isTrue(hidden(3));
      assert.strictEqual(announcer.textContent, "Slide 01 / 01, step 2 of 3");

      const backward2 = dispatchKey(window, "ArrowLeft");
      assert.isTrue(backward2.defaultPrevented);
      assert.isTrue(visible(1));
      assert.isTrue(hidden(2));
      assert.isTrue(hidden(3));
      assert.strictEqual(announcer.textContent, "Slide 01 / 01, step 1 of 3");

      const underflow = dispatchKey(window, "ArrowLeft");
      assert.isTrue(underflow.defaultPrevented);
      assert.strictEqual(announcer.textContent, "Slide 01 / 01, step 1 of 3");
      assert.isTrue(visible(1));

      stop();
      root.remove();
    }),
  );

  it.effect("starts with the deck HUD hidden for #obs and lets H toggle it back", () =>
    Effect.sync(() => {
      resetDom();
      window.location.hash = "#obs";
      const root = mount(
        deckHtml([
          renderPlotFigure(multiLineSpec("obs-a")),
          renderPlotFigure(multiLineSpec("obs-b")),
        ]),
      );
      const deck = q<HTMLElement>(root, '[data-slot="deck"]');
      const stop = initPbDecks(root);
      assert.strictEqual(deck.dataset.deckHud, "hidden");

      assert.isTrue(dispatchKey(window, "h").defaultPrevented);
      assert.isUndefined(deck.dataset.deckHud);
      assert.isTrue(dispatchKey(window, "h").defaultPrevented);
      assert.strictEqual(deck.dataset.deckHud, "hidden");

      stop();
      root.remove();
      window.location.hash = "";
    }),
  );

  it.effect("handles H, G, B, T, R, numeric slide jumps and Escape shortcuts", () =>
    Effect.sync(() => {
      resetDom();
      document.documentElement.dataset.uiMode = "light";
      document.documentElement.style.colorScheme = "light";
      const root = mount(
        deckHtml([
          renderPlotFigure(multiLineSpec("shortcut-a")),
          renderPlotFigure(multiLineSpec("shortcut-b", [11, 22, 33], [5, 7, 9])),
        ]),
      );
      const deck = q<HTMLElement>(root, '[data-slot="deck"]');
      const stop = initPbDecks(root);
      const slides = qAll<HTMLElement>(deck, '[data-slot="slide"]');
      const figureA = q<HTMLElement>(slides[0]!, "figure");
      const figureB = q<HTMLElement>(slides[1]!, "figure");
      const announcer = q<HTMLElement>(deck, "[data-deck-announcer]");
      const doc = document.documentElement;

      assert.isTrue(dispatchKey(window, "h").defaultPrevented);
      assert.strictEqual(deck.dataset.deckHud, "hidden");
      assert.isTrue(dispatchKey(window, "H").defaultPrevented);
      assert.isUndefined(deck.dataset.deckHud);

      const gridKey = dispatchKey(window, "g");
      assert.isTrue(gridKey.defaultPrevented);
      assert.strictEqual(deck.dataset.deckOverview, "open");
      assert.strictEqual(slides[0]!.getAttribute("aria-hidden"), "false");
      assert.strictEqual(slides[1]!.getAttribute("aria-hidden"), "false");
      assert.isUndefined(figureA.dataset.pbAnimState);
      assert.isUndefined(figureB.dataset.pbAnimState);

      const escapeGrid = dispatchKey(window, "Escape");
      assert.isTrue(escapeGrid.defaultPrevented);
      assert.isUndefined(deck.dataset.deckOverview);
      assert.strictEqual(slides[0]!.getAttribute("data-slide-active"), "true");
      assert.strictEqual(figureA.dataset.pbAnimState, "play");
      assert.strictEqual(figureB.dataset.pbAnimState, "waiting");

      assert.isTrue(dispatchKey(window, "G").defaultPrevented);
      assert.strictEqual(deck.dataset.deckOverview, "open");
      slides[1]!.click();
      assert.isUndefined(deck.dataset.deckOverview);
      assert.strictEqual(slides[1]!.getAttribute("data-slide-active"), "true");
      assert.strictEqual(slides[0]!.getAttribute("aria-hidden"), "true");
      assert.strictEqual(figureB.dataset.pbAnimState, "play");
      assert.strictEqual(figureA.dataset.pbAnimState, "waiting");
      assert.strictEqual(announcer.textContent, "Slide 02 / 02");

      assert.isTrue(dispatchKey(window, "b").defaultPrevented);
      assert.strictEqual(deck.dataset.deckBlackout, "true");
      assert.isTrue(dispatchKey(window, "Escape").defaultPrevented);
      assert.isUndefined(deck.dataset.deckBlackout);
      assert.isTrue(dispatchKey(window, "b").defaultPrevented);
      assert.strictEqual(deck.dataset.deckBlackout, "true");
      assert.isTrue(dispatchKey(window, "b").defaultPrevented);
      assert.isUndefined(deck.dataset.deckBlackout);

      assert.isTrue(dispatchKey(window, "t").defaultPrevented);
      assert.strictEqual(doc.dataset.uiMode, "dark");
      assert.strictEqual(doc.style.colorScheme, "dark");
      assert.isTrue(dispatchKey(window, "T").defaultPrevented);
      assert.strictEqual(doc.dataset.uiMode, "light");
      assert.strictEqual(doc.style.colorScheme, "light");

      figureA.dataset.pbAnimState = "manual";
      figureB.dataset.pbAnimState = "manual";
      assert.isTrue(dispatchKey(window, "r").defaultPrevented);
      assert.strictEqual(figureA.dataset.pbAnimState, "manual");
      assert.strictEqual(figureB.dataset.pbAnimState, "play");

      const slideOne = dispatchKey(window, "1");
      assert.isTrue(slideOne.defaultPrevented);
      assert.strictEqual(slides[0]!.getAttribute("data-slide-active"), "true");
      assert.strictEqual(figureA.dataset.pbAnimState, "play");
      assert.strictEqual(figureB.dataset.pbAnimState, "waiting");

      const slideTwo = dispatchKey(window, "2");
      assert.isTrue(slideTwo.defaultPrevented);
      assert.strictEqual(slides[1]!.getAttribute("data-slide-active"), "true");
      assert.strictEqual(slides[0]!.getAttribute("aria-hidden"), "true");
      assert.strictEqual(figureB.dataset.pbAnimState, "play");
      assert.strictEqual(figureA.dataset.pbAnimState, "waiting");
      assert.strictEqual(announcer.textContent, "Slide 02 / 02");

      figureA.dataset.pbAnimState = "manual";
      figureB.dataset.pbAnimState = "manual";
      assert.isTrue(dispatchKey(window, "r").defaultPrevented);
      assert.strictEqual(figureA.dataset.pbAnimState, "manual");
      assert.strictEqual(figureB.dataset.pbAnimState, "play");

      stop();
      root.remove();
    }),
  );

  it.effect(
    "computes per-series sorted indicators, normalizes OHLC/overlays, and preserves dual-axis, rules, events, and MACD on timeframe zoom",
    () =>
      Effect.sync(() => {
        resetDom();
        const monthly = [10, 20, 30, 40].map((y, i) => ({
          id: `m${i}`,
          label: `M${i}`,
          x: `2026-0${i + 1}-01`,
          y,
        }));

        const multiSeriesSpec: PlotSpec = {
          id: "per-series-sma",
          title: "Per-series SMA",
          interactive: true,
          xScale: "time",
          data: [
            ...monthly.map((d) => ({ ...d, series: "A" })),
            ...monthly.map((d) => ({ ...d, id: `${d.id}B`, series: "B", y: d.y * 10 })),
          ].sort((a, b) => String(a.x).localeCompare(String(b.x))),
          marks: [{ type: "line" }, { type: "sma", period: 2, series: "A" }],
        };
        const rootA = mount(renderPlotFigure(multiSeriesSpec));
        const stopA = initPbCharts(rootA);
        const hudA = q<HTMLElement>(rootA, "[data-pb-hud]").textContent ?? "";
        assert.include(hudA, "SMA 35");
        assert.notInclude(hudA, "220");
        stopA();
        rootA.remove();

        const normOhlcSpec: PlotSpec = {
          id: "norm-ohlc",
          title: "Normalized OHLC",
          interactive: true,
          xScale: "time",
          normalize: "percentChange",
          data: monthly.map((d) => ({
            ...d,
            open: d.y - 1,
            low: d.y - 2,
            high: d.y + 1,
            close: d.y,
          })),
          marks: [{ type: "candlestick" }, { type: "sma", period: 2 }],
        };
        const rootB = mount(renderPlotFigure(normOhlcSpec));
        const stopB = initPbCharts(rootB);
        const hudB = q<HTMLElement>(rootB, "[data-pb-hud]").textContent ?? "";
        assert.include(hudB, "+300.00%");
        assert.include(hudB, "+250.00%");
        buttonByText(q(rootB, "[data-pb-toolbar]"), "1M").click();
        assert.include(q<HTMLElement>(rootB, "[data-pb-hud]").textContent ?? "", "+300.00%");
        stopB();
        rootB.remove();

        const dualSpec: PlotSpec = {
          id: "dual-zoom",
          title: "Price vs Yield",
          interactive: true,
          xScale: "time",
          format: { kind: "currency", currencyCode: "USD" },
          yRight: { label: "Yield", format: { kind: "percent" } },
          data: [
            ...monthly.map((d) => ({ ...d, series: "Price" })),
            ...monthly.map((d) => ({ ...d, id: `${d.id}Y`, series: "Yield", y: d.y / 10 })),
          ].sort((a, b) => String(a.x).localeCompare(String(b.x))),
          marks: [
            { type: "line", series: "Price" },
            { type: "line", series: "Yield", axis: "right" },
          ],
        };
        const rootC = mount(renderPlotFigure(dualSpec));
        const stopC = initPbCharts(rootC);
        const hudC = q<HTMLElement>(rootC, "[data-pb-hud]").textContent ?? "";
        assert.include(hudC, "$40.00");
        assert.include(hudC, "4%");
        assert.notInclude(hudC, "$4.00");
        buttonByText(q(rootC, "[data-pb-toolbar]"), "1M").click();
        const svgC = q<SVGSVGElement>(rootC, "svg.pb-plot");
        assert.include(svgC.textContent ?? "", "Yield");
        assert.include(svgC.textContent ?? "", "4%");
        assert.include(svgC.textContent ?? "", "$40.00");
        stopC();
        rootC.remove();

        const macdEventSpec: PlotSpec = {
          id: "macd-event",
          title: "MACD & Events",
          interactive: true,
          xScale: "time",
          data: monthly.map((d, i) => ({
            ...d,
            y: [100, 150, 250, 400][i] ?? d.y,
            ...(i === 2 ? { badge: "EPS" } : {}),
          })),
          marks: [
            { type: "line" },
            { type: "ruleY", value: 350, label: "Target" },
            { type: "event" },
          ],
          subPanes: [{ type: "macd", fast: 1, slow: 2, signal: 2 }],
        };
        const rootD = mount(renderPlotFigure(macdEventSpec));
        const stopD = initPbCharts(rootD);
        buttonByText(q(rootD, "[data-pb-toolbar]"), "1M").click();
        const svgD = q<SVGSVGElement>(rootD, "svg.pb-plot");
        assert.include(svgD.textContent ?? "", "Target");
        assert.include(svgD.textContent ?? "", "EPS");
        const macdGroup = q<SVGGElement>(svgD, '[data-pb-pane] [data-mark="macd"]');
        assert.strictEqual(macdGroup.querySelectorAll("path").length, 2);
        assert.isAtLeast(macdGroup.querySelectorAll("rect").length, 1);
        stopD();
        rootD.remove();
      }),
  );

  it.effect(
    "renders waterfall frames, preserves numeric year time coordinates, and scopes step-build HUD to revealed bars",
    () =>
      Effect.sync(() => {
        resetDom();
        const baseWf = [
          { id: "a", label: "A", y: 20, role: "start" as const },
          { id: "b", label: "B", y: 10, role: "delta" as const },
        ];
        const wfFrames: PlotSpec = {
          id: "wf-frames",
          title: "Waterfall frames",
          interactive: true,
          data: [],
          marks: [{ type: "waterfall" }],
          frames: [
            { id: "f1", label: "F1", data: baseWf },
            { id: "f2", label: "F2", data: baseWf.map((d) => ({ ...d, y: d.y * 10 })) },
          ],
        };
        const rootWf = mount(renderPlotFigure(wfFrames));
        const stopWf = initPbCharts(rootWf);
        const scrubberWf = q<HTMLInputElement>(rootWf, "input[data-pb-scrubber]");
        scrubberWf.value = "1";
        scrubberWf.dispatchEvent(new Event("input", { bubbles: true }));
        const svgWf = q<SVGSVGElement>(rootWf, "svg.pb-plot");
        assert.notInclude(svgWf.getAttribute("viewBox") ?? "", "NaN");
        assert.include(svgWf.textContent ?? "", "300");
        assert.include(q<HTMLElement>(rootWf, "[data-pb-hud]").textContent ?? "", "300");
        stopWf();
        rootWf.remove();

        const yearFrames: PlotSpec = {
          id: "year-frames",
          title: "Year frames",
          interactive: true,
          xScale: "time",
          data: [],
          marks: [{ type: "line" }],
          frames: [
            {
              id: "y1",
              label: "Base",
              data: [
                { id: "a", label: "2025", x: 2025, y: 10 },
                { id: "b", label: "2026", x: 2026, y: 20 },
              ],
            },
            {
              id: "y2",
              label: "Upside",
              data: [
                { id: "a", label: "2025", x: 2025, y: 20 },
                { id: "b", label: "2026", x: 2026, y: 40 },
              ],
            },
          ],
        };
        const rootYr = mount(renderPlotFigure(yearFrames));
        const stopYr = initPbCharts(rootYr);
        const scrubberYr = q<HTMLInputElement>(rootYr, "input[data-pb-scrubber]");
        scrubberYr.value = "1";
        scrubberYr.dispatchEvent(new Event("input", { bubbles: true }));
        const hudYr = q<HTMLElement>(rootYr, "[data-pb-hud]").textContent ?? "";
        assert.include(hudYr, "2026-01-01");
        assert.notInclude(hudYr, "1970");
        stopYr();
        rootYr.remove();

        const stepWf: PlotSpec = {
          id: "step-hud-scope",
          title: "Bridge steps",
          interactive: true,
          data: [
            { id: "a", label: "Base", y: 142, role: "start" },
            { id: "b", label: "Growth", y: 32, role: "delta" },
            { id: "c", label: "FY26", y: 174, role: "total" },
          ],
          marks: [{ type: "waterfall" }],
          steps: [{ datumCount: 1 }, { datumCount: 2 }, {}],
        };
        const rootStep = mount(deckHtml([renderPlotFigure(stepWf)]));
        const stopStepCharts = initPbCharts(rootStep);
        const stopStepDeck = initPbDecks(rootStep);
        const hudStep = () => q<HTMLElement>(rootStep, "[data-pb-hud]").textContent ?? "";
        assert.include(hudStep(), "Base");
        assert.notInclude(hudStep(), "FY26");
        dispatchKey(window, "ArrowRight");
        assert.include(hudStep(), "Growth");
        assert.notInclude(hudStep(), "FY26");
        dispatchKey(window, "ArrowRight");
        assert.include(hudStep(), "FY26");
        stopStepDeck();
        stopStepCharts();
        rootStep.remove();
      }),
  );

  it.effect(
    "sorts numeric X series for indicators/Log redraw, keeps drawdown raw when rebased, separates right-axis overlays and rebased ratio axes, preserves label-only events/yDomain on zoom, and keeps step splits/volume gating on redraw",
    () =>
      Effect.sync(() => {
        resetDom();

        const unsortedNumeric: PlotSpec = {
          id: "unsorted-num",
          title: "Numeric X",
          interactive: true,
          xScale: "linear",
          data: [
            { id: "x2", label: "X2", x: 2, y: 20 },
            { id: "x1", label: "X1", x: 1, y: 10 },
            { id: "x3", label: "X3", x: 3, y: 30 },
          ],
          marks: [{ type: "line" }, { type: "sma", period: 2 }],
        };
        const rootNum = mount(renderPlotFigure(unsortedNumeric));
        const stopNum = initPbCharts(rootNum);
        assert.include(q<HTMLElement>(rootNum, "[data-pb-hud]").textContent ?? "", "SMA 25");
        buttonByText(q(rootNum, "[data-pb-toolbar]"), "Log").click();
        const logPath =
          q<SVGPathElement>(rootNum, '[data-mark="line"] path').getAttribute("d") ?? "";
        assert.notInclude(logPath, "L-");
        stopNum();
        rootNum.remove();

        const rebasedDd: PlotSpec = {
          id: "rebased-dd",
          title: "Rebased drawdown",
          interactive: true,
          xScale: "time",
          normalize: "percentChange",
          data: [
            { id: "d0", label: "M0", x: "2026-01-01", y: 100 },
            { id: "d1", label: "M1", x: "2026-02-01", y: 110 },
            { id: "d2", label: "M2", x: "2026-03-01", y: 120 },
            { id: "d3", label: "M3", x: "2026-04-01", y: 108 },
          ],
          marks: [{ type: "line" }],
          subPanes: [{ type: "drawdown" }],
        };
        const rootDd = mount(renderPlotFigure(rebasedDd));
        const stopDd = initPbCharts(rootDd);
        const ddHud = q<HTMLElement>(rootDd, "[data-pb-hud]").textContent ?? "";
        assert.include(ddHud, "−10.00%");
        assert.notInclude(ddHud, "−60.00%");
        stopDd();
        rootDd.remove();

        const rightSmaSpec: PlotSpec = {
          id: "right-sma",
          title: "Right SMA overlay",
          interactive: true,
          xScale: "time",
          format: { kind: "currency" },
          yRight: { label: "SMA", format: { kind: "number" } },
          data: [10, 20, 30, 40].map((y, i) => ({
            id: `rs${i}`,
            label: `M${i}`,
            x: `2026-0${i + 1}-01`,
            y,
          })),
          marks: [{ type: "line" }, { type: "sma", period: 2, axis: "right" }],
        };
        const rootRs = mount(renderPlotFigure(rightSmaSpec));
        const stopRs = initPbCharts(rootRs);
        buttonByText(q(rootRs, "[data-pb-toolbar]"), "1M").click();
        const leftTicks = qAll(rootRs, '[data-pb-axis="left"] text')
          .map((el) => el.textContent ?? "")
          .join(" ");
        assert.include(leftTicks, "$40.00");
        assert.notInclude(leftTicks, "$1.00");
        stopRs();
        rootRs.remove();

        const ratioDual: PlotSpec = {
          id: "ratio-dual",
          title: "Ratio dual rebase",
          interactive: true,
          xScale: "time",
          format: { kind: "currency" },
          yRight: { label: "Yield", format: { kind: "percent", scale: "ratio" } },
          data: [
            { id: "p0", label: "M0", x: "2026-01-01", y: 10, series: "Price" },
            { id: "y0", label: "M0", x: "2026-01-01", y: 0.02, series: "Yield" },
            { id: "p1", label: "M1", x: "2026-04-01", y: 40, series: "Price" },
            { id: "y1", label: "M1", x: "2026-04-01", y: 0.04, series: "Yield" },
          ],
          marks: [
            { type: "line", series: "Price" },
            { type: "line", series: "Yield", axis: "right" },
          ],
        };
        const rootRd = mount(renderPlotFigure(ratioDual));
        const stopRd = initPbCharts(rootRd);
        buttonByText(q(rootRd, "[data-pb-toolbar]"), "% Change").click();
        const rdHud = q<HTMLElement>(rootRd, "[data-pb-hud]").textContent ?? "";
        assert.include(rdHud, "+100.00%");
        assert.notInclude(rdHud, "10,000%");
        stopRd();
        rootRd.remove();

        const eventAndTarget: PlotSpec = {
          id: "event-target",
          title: "Event and domain",
          interactive: true,
          xScale: "time",
          yDomain: [0, 100],
          data: [
            { id: "p0", label: "M0", x: "2026-01-01", y: 10, series: "Price" },
            { id: "p1", label: "M1", x: "2026-02-01", y: 20, series: "Price" },
            { id: "p2", label: "M2", x: "2026-03-01", y: 30, series: "Price" },
            { id: "p3", label: "M3", x: "2026-04-01", y: 40, series: "Price" },
            { id: "e1", label: "Earnings", x: "2026-03-01", y: 30, series: "Events" },
          ],
          marks: [
            { type: "line", series: "Price" },
            { type: "event", series: "Events" },
            { type: "ruleY", value: 50, label: "Target" },
          ],
        };
        const rootEt = mount(renderPlotFigure(eventAndTarget));
        const stopEt = initPbCharts(rootEt);
        buttonByText(q(rootEt, "[data-pb-toolbar]"), "1M").click();
        assert.include(q<SVGSVGElement>(rootEt, "svg.pb-plot").textContent ?? "", "Earnings");
        assert.strictEqual(qAll(rootEt, '[data-mark="ruleY"] line').length, 1);
        stopEt();
        rootEt.remove();

        const stagedLine: PlotSpec = {
          id: "staged-line-log",
          title: "Staged line",
          interactive: true,
          xScale: "time",
          data: [10, 20, 30, 40].map((y, i) => ({
            id: `sl${i}`,
            label: `M${i}`,
            x: `2026-0${i + 1}-01`,
            y,
          })),
          marks: [{ type: "line" }],
          steps: [{ datumCount: 2 }, { datumCount: 4 }],
        };
        const rootSl = mount(deckHtml([renderPlotFigure(stagedLine)]));
        const stopSlCharts = initPbCharts(rootSl);
        const stopSlDeck = initPbDecks(rootSl);
        buttonByText(q(rootSl, "[data-pb-toolbar]"), "Log").click();
        const segs = qAll<SVGPathElement>(rootSl, '[data-mark="line"] path');
        assert.lengthOf(segs, 2);
        assert.isNull(segs[0]!.closest('[data-pb-step-hidden="true"]'));
        assert.isNotNull(segs[1]!.closest('[data-pb-step-hidden="true"]'));
        stopSlDeck();
        stopSlCharts();
        rootSl.remove();

        const stagedVol: PlotSpec = {
          id: "staged-vol-live",
          title: "Staged volume",
          interactive: true,
          xScale: "time",
          data: [10, 20, 30, 40].map((y, i) => ({
            id: `sv${i}`,
            label: `M${i}`,
            x: `2026-0${i + 1}-01`,
            y,
            open: y - 1,
            low: y - 2,
            high: y + 1,
            close: y,
            volume: 1_234_567,
          })),
          marks: [{ type: "candlestick" }],
          subPanes: [{ type: "volume" }],
          steps: [{ marks: [0] }, { subPanes: [0] }],
        };
        const rootSv = mount(deckHtml([renderPlotFigure(stagedVol)]));
        const stopSvCharts = initPbCharts(rootSv);
        const stopSvDeck = initPbDecks(rootSv);
        assert.notInclude(q<HTMLElement>(rootSv, "[data-pb-hud]").textContent ?? "", "Vol");
        dispatchKey(window, "ArrowRight");
        assert.include(q<HTMLElement>(rootSv, "[data-pb-hud]").textContent ?? "", "Vol");
        stopSvDeck();
        stopSvCharts();
        rootSv.remove();

        const horizWf: PlotSpec = {
          id: "horiz-wf-order",
          title: "Horizontal waterfall order",
          interactive: true,
          data: [
            { id: "b", label: "Base", x: 2, y: 100, role: "start" },
            { id: "a", label: "Gain", x: 1, y: 20, role: "delta" },
            { id: "c", label: "Costs", x: 3, y: -10, role: "delta" },
          ],
          marks: [{ type: "waterfallX" }],
        };
        const rootHw = mount(renderPlotFigure(horizWf));
        const stopHw = initPbCharts(rootHw);
        assert.include(q<HTMLElement>(rootHw, "[data-pb-hud]").textContent ?? "", "Cum 110");
        stopHw();
        rootHw.remove();

        const normDomain: PlotSpec = {
          id: "norm-domain-zoom",
          title: "Normalized explicit domain",
          interactive: true,
          xScale: "time",
          normalize: "percentChange",
          yDomain: [0, 30],
          data: [
            { id: "n0", label: "M0", x: "2026-01-01", y: 100 },
            { id: "n1", label: "M1", x: "2026-02-01", y: 110 },
            { id: "n2", label: "M2", x: "2026-03-01", y: 120 },
            { id: "n3", label: "M3", x: "2026-04-01", y: 108 },
          ],
          marks: [{ type: "line" }, { type: "ruleY", value: 25, label: "Target" }],
        };
        const rootNd = mount(renderPlotFigure(normDomain));
        const stopNd = initPbCharts(rootNd);
        buttonByText(q(rootNd, "[data-pb-toolbar]"), "1M").click();
        assert.include(q<SVGSVGElement>(rootNd, "svg.pb-plot").textContent ?? "", "Target");
        assert.strictEqual(qAll(rootNd, '[data-mark="ruleY"] line').length, 1);
        stopNd();
        rootNd.remove();

        const sharedOrderBarX: PlotSpec = {
          id: "shared-order-barx",
          title: "Shared category order",
          interactive: true,
          normalize: "percentChange",
          marks: [{ type: "barX" }],
          data: [
            { id: "a1", label: "Base", x: 2, y: 100, series: "Actual" },
            { id: "a2", label: "YoY", x: 1, y: 130, series: "Actual" },
            { id: "a3", label: "Now", x: 3, y: 110, series: "Actual" },
            { id: "f2", label: "YoY", x: 1, y: 150, series: "Forecast" },
            { id: "f1", label: "Base", x: 2, y: 100, series: "Forecast" },
            { id: "f3", label: "Now", x: 3, y: 120, series: "Forecast" },
          ],
        };
        const rootBx = mount(renderPlotFigure(sharedOrderBarX));
        const stopBx = initPbCharts(rootBx);
        const bxHud = q<HTMLElement>(rootBx, "[data-pb-hud]").textContent ?? "";
        assert.include(bxHud, "Forecast +20.00%");
        assert.notInclude(bxHud, "−20.00%");
        stopBx();
        rootBx.remove();

        const frameLinearRef: PlotSpec = {
          id: "frame-linear-ref",
          title: "Linear xDomain and rules",
          interactive: true,
          xDomain: [0, 50],
          marks: [
            { type: "line" },
            { type: "ruleX", value: 40, label: "Due" },
            { type: "ruleY", value: 50, label: "Goal" },
          ],
          data: [
            { id: "a", label: "Q1", x: 10, y: 100 },
            { id: "b", label: "Q2", x: 20, y: 300 },
          ],
          frames: [
            {
              id: "f1",
              label: "F1",
              data: [
                { id: "a", label: "Q1", x: 10, y: 10 },
                { id: "b", label: "Q2", x: 20, y: 30 },
              ],
            },
            {
              id: "f2",
              label: "F2",
              data: [
                { id: "a", label: "Q1", x: 10, y: 10 },
                { id: "b", label: "Q2", x: 20, y: 30 },
              ],
            },
          ],
        };
        const rootFl = mount(renderPlotFigure(frameLinearRef));
        const stopFl = initPbCharts(rootFl);
        assert.include(q<HTMLElement>(rootFl, "[data-pb-hud]").textContent ?? "", "30");
        assert.notInclude(q<HTMLElement>(rootFl, "[data-pb-hud]").textContent ?? "", "300");
        const scrubFl = q<HTMLInputElement>(rootFl, "input[data-pb-scrubber]");
        scrubFl.value = "1";
        scrubFl.dispatchEvent(new Event("input", { bubbles: true }));
        const flText = q<SVGSVGElement>(rootFl, "svg.pb-plot").textContent ?? "";
        assert.include(flText, "Due");
        assert.include(flText, "Goal");
        stopFl();
        rootFl.remove();

        const barWithClose: PlotSpec = {
          id: "bar-with-close",
          title: "Bar uses y not close",
          interactive: true,
          marks: [{ type: "bar" }],
          data: [],
          frames: [
            {
              id: "f1",
              label: "F1",
              data: [
                { id: "a", label: "Q1", x: 10, y: 10, open: 10, low: 10, high: 30, close: 30 },
                { id: "b", label: "Q2", x: 20, y: 30, open: 10, low: 10, high: 30, close: 10 },
              ],
            },
            {
              id: "f2",
              label: "F2",
              data: [
                { id: "a", label: "Q1", x: 10, y: 10, open: 10, low: 10, high: 30, close: 30 },
                { id: "b", label: "Q2", x: 20, y: 30, open: 10, low: 10, high: 30, close: 10 },
              ],
            },
          ],
        };
        const rootBc = mount(renderPlotFigure(barWithClose));
        const stopBc = initPbCharts(rootBc);
        const bcHud = q<HTMLElement>(rootBc, "[data-pb-hud]").textContent ?? "";
        assert.include(bcHud, "30");
        assert.notInclude(bcHud, "$");
        stopBc();
        rootBc.remove();

        const barPlusSma: PlotSpec = {
          id: "bar-plus-sma",
          title: "Bar with SMA keeps y",
          interactive: true,
          marks: [{ type: "bar" }, { type: "sma", period: 2 }],
          data: [],
          frames: [
            {
              id: "f1",
              label: "F1",
              data: [
                { id: "a", label: "Q1", x: 10, y: 10, close: 30 },
                { id: "b", label: "Q2", x: 20, y: 30, close: 10 },
              ],
            },
            {
              id: "f2",
              label: "F2",
              data: [
                { id: "a", label: "Q1", x: 10, y: 10, close: 30 },
                { id: "b", label: "Q2", x: 20, y: 30, close: 10 },
              ],
            },
          ],
        };
        const rootBs = mount(renderPlotFigure(barPlusSma));
        const stopBs = initPbCharts(rootBs);
        const bsBefore = qAll<SVGRectElement>(rootBs, '[data-mark="bar"] rect').map((r) =>
          Number(r.getAttribute("height")),
        );
        const scrubBs = q<HTMLInputElement>(rootBs, "input[data-pb-scrubber]");
        scrubBs.value = "1";
        scrubBs.dispatchEvent(new Event("input", { bubbles: true }));
        const bsAfter = qAll<SVGRectElement>(rootBs, '[data-mark="bar"] rect').map((r) =>
          Number(r.getAttribute("height")),
        );
        assert.isBelow(bsBefore[0]!, bsBefore[1]!);
        assert.isBelow(bsAfter[0]!, bsAfter[1]!);
        stopBs();
        rootBs.remove();

        const lineDdClose: PlotSpec = {
          id: "line-dd-close",
          title: "Line with drawdown uses close",
          interactive: true,
          xScale: "time",
          marks: [{ type: "line" }],
          subPanes: [{ type: "drawdown" }],
          data: [
            { id: "d1", label: "M1", x: "2026-01-01", y: 10, close: 30 },
            { id: "d2", label: "M2", x: "2026-02-01", y: 20, close: 10 },
          ],
        };
        const rootLd = mount(renderPlotFigure(lineDdClose));
        const stopLd = initPbCharts(rootLd);
        assert.include(q<HTMLElement>(rootLd, "[data-pb-hud]").textContent ?? "", "−66.67%");
        stopLd();
        rootLd.remove();

        const refXAndMixed: PlotSpec = {
          id: "refx-no-xdomain",
          title: "RuleX outside keys without xDomain",
          interactive: true,
          marks: [{ type: "line" }, { type: "ruleX", value: 40, label: "Due" }],
          data: [],
          frames: [
            {
              id: "f1",
              label: "F1",
              data: [
                { id: "a", label: "Q1", x: 10, y: 10 },
                { id: "b", label: "Q2", x: 20, y: 30 },
              ],
            },
            {
              id: "f2",
              label: "F2",
              data: [
                { id: "a", label: "Q1", x: 10, y: 10 },
                { id: "b", label: "Q2", x: 20, y: 30 },
              ],
            },
          ],
        };
        const rootRx = mount(renderPlotFigure(refXAndMixed));
        const stopRx = initPbCharts(rootRx);
        const scrubRx = q<HTMLInputElement>(rootRx, "input[data-pb-scrubber]");
        scrubRx.value = "1";
        scrubRx.dispatchEvent(new Event("input", { bubbles: true }));
        assert.include(q<SVGSVGElement>(rootRx, "svg.pb-plot").textContent ?? "", "Due");
        stopRx();
        rootRx.remove();

        const mixedOrdFrames: PlotSpec = {
          id: "mixed-ord-frames",
          title: "Mixed ordinal keys",
          interactive: true,
          marks: [{ type: "line" }],
          data: [],
          frames: [
            {
              id: "f1",
              label: "F1",
              data: [
                { id: "a", label: "Jan", x: "Jan", y: 10 },
                { id: "b", label: "2", x: 2, y: 20 },
                { id: "c", label: "Mar", x: "Mar", y: 30 },
              ],
            },
            {
              id: "f2",
              label: "F2",
              data: [
                { id: "a", label: "Jan", x: "Jan", y: 15 },
                { id: "b", label: "2", x: 2, y: 25 },
                { id: "c", label: "Mar", x: "Mar", y: 35 },
              ],
            },
          ],
        };
        const rootMo = mount(renderPlotFigure(mixedOrdFrames));
        const stopMo = initPbCharts(rootMo);
        const scrubMo = q<HTMLInputElement>(rootMo, "input[data-pb-scrubber]");
        scrubMo.value = "1";
        scrubMo.dispatchEvent(new Event("input", { bubbles: true }));
        const moPath = q<SVGPathElement>(rootMo, '[data-mark="line"] path').getAttribute("d") ?? "";
        assert.notInclude(moPath, "NaN");
        stopMo();
        rootMo.remove();

        const normVwap: PlotSpec = {
          id: "norm-vwap-frames",
          title: "Normalized VWAP",
          interactive: true,
          normalize: "percentChange",
          marks: [{ type: "line" }, { type: "vwap" }],
          data: [],
          frames: [
            {
              id: "f1",
              label: "F1",
              data: [
                {
                  id: "a",
                  label: "Q1",
                  x: 1,
                  y: 100,
                  open: 100,
                  high: 100,
                  low: 100,
                  close: 100,
                  volume: 100,
                },
                {
                  id: "b",
                  label: "Q2",
                  x: 2,
                  y: 120,
                  open: 120,
                  high: 200,
                  low: 120,
                  close: 120,
                  volume: 300,
                },
              ],
            },
            {
              id: "f2",
              label: "F2",
              data: [
                {
                  id: "a",
                  label: "Q1",
                  x: 1,
                  y: 100,
                  open: 100,
                  high: 100,
                  low: 100,
                  close: 100,
                  volume: 100,
                },
                {
                  id: "b",
                  label: "Q2",
                  x: 2,
                  y: 120,
                  open: 120,
                  high: 200,
                  low: 120,
                  close: 120,
                  volume: 300,
                },
              ],
            },
          ],
        };
        const rootVw = mount(renderPlotFigure(normVwap));
        const stopVw = initPbCharts(rootVw);
        const vwHud = q<HTMLElement>(rootVw, "[data-pb-hud]").textContent ?? "";
        assert.notInclude(vwHud, "+250");
        assert.include(vwHud, "+35.00%");
        stopVw();
        rootVw.remove();

        const candlePlusLine: PlotSpec = {
          id: "candle-plus-line-frames",
          title: "Candle plus line",
          interactive: true,
          marks: [{ type: "candlestick" }, { type: "line" }],
          data: [],
          frames: [
            {
              id: "f1",
              label: "F1",
              data: [
                { id: "a", label: "Q1", x: 1, y: 10, open: 10, high: 30, low: 10, close: 30 },
                { id: "b", label: "Q2", x: 2, y: 30, open: 10, high: 30, low: 10, close: 10 },
              ],
            },
            {
              id: "f2",
              label: "F2",
              data: [
                { id: "a", label: "Q1", x: 1, y: 10, open: 10, high: 30, low: 10, close: 30 },
                { id: "b", label: "Q2", x: 2, y: 30, open: 10, high: 30, low: 10, close: 10 },
              ],
            },
          ],
        };
        const rootCl = mount(renderPlotFigure(candlePlusLine));
        const stopCl = initPbCharts(rootCl);
        const beforeCl =
          q<SVGPathElement>(rootCl, '[data-mark="line"] path').getAttribute("d") ?? "";
        const scrubCl = q<HTMLInputElement>(rootCl, "input[data-pb-scrubber]");
        scrubCl.value = "1";
        scrubCl.dispatchEvent(new Event("input", { bubbles: true }));
        const afterCl =
          q<SVGPathElement>(rootCl, '[data-mark="line"] path').getAttribute("d") ?? "";
        assert.strictEqual(afterCl, beforeCl);
        stopCl();
        rootCl.remove();

        const singletonRef: PlotSpec = {
          id: "singleton-ref-x",
          title: "Singleton with ruleX",
          interactive: true,
          marks: [{ type: "dot" }, { type: "ruleX", value: 40, label: "Due" }],
          data: [],
          frames: [
            { id: "f1", label: "F1", data: [{ id: "a", label: "Q1", x: 10, y: 10 }] },
            { id: "f2", label: "F2", data: [{ id: "a", label: "Q1", x: 10, y: 10 }] },
          ],
        };
        const rootSr = mount(renderPlotFigure(singletonRef));
        const stopSr = initPbCharts(rootSr);
        const scrubSr = q<HTMLInputElement>(rootSr, "input[data-pb-scrubber]");
        scrubSr.value = "1";
        scrubSr.dispatchEvent(new Event("input", { bubbles: true }));
        const dotX = Number(
          q<SVGCircleElement>(rootSr, '[data-mark="dot"] circle').getAttribute("cx"),
        );
        const refX = Number(
          q<SVGLineElement>(rootSr, '[data-mark="ruleX"] line').getAttribute("x1"),
        );
        assert.isBelow(dotX, refX);
        stopSr();
        rootSr.remove();

        const yearRuleFrames: PlotSpec = {
          id: "year-rule-frames",
          title: "Year ruleX on time scale",
          interactive: true,
          xScale: "time",
          marks: [{ type: "line" }, { type: "ruleX", value: 2027, label: "Horizon" }],
          data: [],
          frames: [
            {
              id: "f1",
              label: "F1",
              data: [
                { id: "a", label: "2025", x: 2025, y: 10 },
                { id: "b", label: "2026", x: 2026, y: 20 },
              ],
            },
            {
              id: "f2",
              label: "F2",
              data: [
                { id: "a", label: "2025", x: 2025, y: 15 },
                { id: "b", label: "2026", x: 2026, y: 25 },
              ],
            },
          ],
        };
        const rootYrRef = mount(renderPlotFigure(yearRuleFrames));
        const stopYrRef = initPbCharts(rootYrRef);
        const scrubYrRef = q<HTMLInputElement>(rootYrRef, "input[data-pb-scrubber]");
        scrubYrRef.value = "1";
        scrubYrRef.dispatchEvent(new Event("input", { bubbles: true }));
        assert.include(q<SVGSVGElement>(rootYrRef, "svg.pb-plot").textContent ?? "", "Horizon");
        stopYrRef();
        rootYrRef.remove();

        const candleDualFrames: PlotSpec = {
          id: "candle-dual-frames",
          title: "Left candle + right yield",
          interactive: true,
          yRight: { label: "Yield", format: { kind: "percent", scale: "ratio" } },
          marks: [{ type: "candlestick" }, { type: "line", axis: "right" }],
          data: [],
          frames: [
            {
              id: "f1",
              label: "F1",
              data: [
                {
                  id: "a",
                  label: "Q1",
                  x: 1,
                  y: 0.01,
                  open: 1000,
                  high: 1010,
                  low: 990,
                  close: 1000,
                },
                {
                  id: "b",
                  label: "Q2",
                  x: 2,
                  y: 0.02,
                  open: 1000,
                  high: 2010,
                  low: 990,
                  close: 2000,
                },
              ],
            },
            {
              id: "f2",
              label: "F2",
              data: [
                {
                  id: "a",
                  label: "Q1",
                  x: 1,
                  y: 0.01,
                  open: 1000,
                  high: 1010,
                  low: 990,
                  close: 1000,
                },
                {
                  id: "b",
                  label: "Q2",
                  x: 2,
                  y: 0.02,
                  open: 1000,
                  high: 2010,
                  low: 990,
                  close: 2000,
                },
              ],
            },
          ],
        };
        const rootCd = mount(renderPlotFigure(candleDualFrames));
        const stopCd = initPbCharts(rootCd);
        const scrubCd = q<HTMLInputElement>(rootCd, "input[data-pb-scrubber]");
        scrubCd.value = "1";
        scrubCd.dispatchEvent(new Event("input", { bubbles: true }));
        const rightTicks = qAll(rootCd, '[data-pb-axis="right"] text')
          .map((e) => e.textContent ?? "")
          .join(" ");
        assert.include(rightTicks, "2%");
        assert.notInclude(rightTicks, "2,000%");
        stopCd();
        rootCd.remove();

        const soloBarFrames: PlotSpec = {
          id: "solo-bar-centered",
          title: "Solo bar centered",
          interactive: true,
          marks: [{ type: "bar" }],
          data: [],
          frames: [
            { id: "f1", label: "F1", data: [{ id: "a", label: "Q1", x: 10, y: 10 }] },
            { id: "f2", label: "F2", data: [{ id: "a", label: "Q1", x: 10, y: 10 }] },
          ],
        };
        const rootSb = mount(renderPlotFigure(soloBarFrames));
        const stopSb = initPbCharts(rootSb);
        const sbBefore = Number(
          q<SVGRectElement>(rootSb, '[data-mark="bar"] rect').getAttribute("x"),
        );
        const scrubSb = q<HTMLInputElement>(rootSb, "input[data-pb-scrubber]");
        scrubSb.value = "1";
        scrubSb.dispatchEvent(new Event("input", { bubbles: true }));
        const sbAfter = Number(
          q<SVGRectElement>(rootSb, '[data-mark="bar"] rect').getAttribute("x"),
        );
        assert.strictEqual(sbAfter, sbBefore);
        stopSb();
        rootSb.remove();

        const reversedDual: PlotSpec = {
          id: "reversed-dual-focus",
          title: "Right line before candle",
          interactive: true,
          format: { kind: "currency" },
          yRight: { label: "Yield", format: { kind: "percent" } },
          marks: [{ type: "line", axis: "right" }, { type: "candlestick" }],
          data: [],
          frames: [
            {
              id: "f1",
              label: "F1",
              data: [
                {
                  id: "a",
                  label: "Q1",
                  x: 10,
                  y: 1,
                  open: 1000,
                  high: 1010,
                  low: 990,
                  close: 1000,
                },
                {
                  id: "b",
                  label: "Q2",
                  x: 20,
                  y: 2,
                  open: 1000,
                  high: 2010,
                  low: 990,
                  close: 2000,
                },
              ],
            },
            {
              id: "f2",
              label: "F2",
              data: [
                {
                  id: "a",
                  label: "Q1",
                  x: 10,
                  y: 1,
                  open: 1000,
                  high: 1010,
                  low: 990,
                  close: 1000,
                },
                {
                  id: "b",
                  label: "Q2",
                  x: 20,
                  y: 2,
                  open: 1000,
                  high: 2010,
                  low: 990,
                  close: 2000,
                },
              ],
            },
          ],
        };
        const rootRev = mount(renderPlotFigure(reversedDual));
        const stopRev = initPbCharts(rootRev);
        const scrubRev = q<HTMLInputElement>(rootRev, "input[data-pb-scrubber]");
        scrubRev.value = "1";
        scrubRev.dispatchEvent(new Event("input", { bubbles: true }));
        dispatchKey(q(rootRev, "[data-pb-stage]"), "End");
        const focusCy = Number(q(rootRev, "[data-pb-focus-dot]").getAttribute("cy"));
        assert.isAtLeast(focusCy, 0);
        assert.isAtMost(focusCy, 360);
        stopRev();
        rootRev.remove();

        const weekendTrading: PlotSpec = {
          id: "weekend-trading-band",
          title: "Weekend tradingTime band",
          interactive: true,
          xScale: "tradingTime",
          marks: [
            { type: "candlestick" },
            { type: "bandX", range: [1767398400, 1767484800], label: "Weekend" },
          ],
          data: [],
          frames: [
            {
              id: "f1",
              label: "F1",
              data: [
                {
                  id: "a",
                  label: "Fri",
                  x: "2026-01-02",
                  y: 100,
                  open: 100,
                  high: 110,
                  low: 95,
                  close: 105,
                },
                {
                  id: "b",
                  label: "Mon",
                  x: "2026-01-05",
                  y: 110,
                  open: 105,
                  high: 115,
                  low: 100,
                  close: 110,
                },
              ],
            },
            {
              id: "f2",
              label: "F2",
              data: [
                {
                  id: "a",
                  label: "Fri",
                  x: "2026-01-02",
                  y: 100,
                  open: 100,
                  high: 110,
                  low: 95,
                  close: 105,
                },
                {
                  id: "b",
                  label: "Mon",
                  x: "2026-01-05",
                  y: 110,
                  open: 105,
                  high: 115,
                  low: 100,
                  close: 110,
                },
              ],
            },
          ],
        };
        const rootWt = mount(renderPlotFigure(weekendTrading));
        const stopWt = initPbCharts(rootWt);
        const scrubWt = q<HTMLInputElement>(rootWt, "input[data-pb-scrubber]");
        scrubWt.value = "1";
        scrubWt.dispatchEvent(new Event("input", { bubbles: true }));
        assert.strictEqual(
          Number(q<SVGRectElement>(rootWt, '[data-mark="bandX"] rect').getAttribute("width")),
          0,
        );
        stopWt();
        rootWt.remove();

        const logXSpec: PlotSpec = {
          id: "log-x-redraw",
          title: "Log X redraw",
          interactive: true,
          xScale: "log",
          marks: [{ type: "line" }],
          data: [
            { id: "a", label: "1", x: 1, y: 10 },
            { id: "b", label: "10", x: 10, y: 20 },
            { id: "c", label: "100", x: 100, y: 40 },
          ],
        };
        const rootLx = mount(renderPlotFigure(logXSpec));
        const stopLx = initPbCharts(rootLx);
        buttonByText(q(rootLx, "[data-pb-toolbar]"), "Log").click();
        const lxCoords = (q(rootLx, '[data-mark="line"] path').getAttribute("d") ?? "")
          .replace(/^M/u, "")
          .split("L")
          .map((pair) => Number(pair.split(",")[0]));
        assert.lengthOf(lxCoords, 3);
        const midRatio = (lxCoords[1]! - lxCoords[0]!) / (lxCoords[2]! - lxCoords[0]!);
        assert.approximately(midRatio, 0.5, 0.02);
        stopLx();
        rootLx.remove();

        const bandSpec: PlotSpec = {
          id: "band-redraw",
          title: "Line with confidenceBand",
          interactive: true,
          xScale: "time",
          marks: [{ type: "confidenceBand" }, { type: "line" }],
          data: [
            { id: "b0", label: "Jan", x: "2026-01-01", y: 120, y2: 80 },
            { id: "b1", label: "Feb", x: "2026-02-01", y: 130, y2: 90 },
            { id: "b2", label: "Mar", x: "2026-03-01", y: 150, y2: 110 },
            { id: "b3", label: "Apr", x: "2026-04-01", y: 160, y2: 120 },
          ],
        };
        const rootBand = mount(renderPlotFigure(bandSpec));
        const stopBand = initPbCharts(rootBand);
        buttonByText(q(rootBand, "[data-pb-toolbar]"), "Log").click();
        assert.isNotNull(rootBand.querySelector('[data-mark="confidenceBand"] path'));
        stopBand();
        rootBand.remove();

        const ohlcSpec: PlotSpec = {
          id: "ohlc-redraw",
          title: "OHLC ticks redraw",
          interactive: true,
          xScale: "time",
          marks: [{ type: "ohlc" }],
          data: [
            {
              id: "o0",
              label: "D1",
              x: "2026-01-01",
              y: 100,
              open: 95,
              high: 110,
              low: 90,
              close: 100,
            },
            {
              id: "o1",
              label: "D2",
              x: "2026-02-01",
              y: 115,
              open: 100,
              high: 120,
              low: 98,
              close: 115,
            },
            {
              id: "o2",
              label: "D3",
              x: "2026-03-01",
              y: 110,
              open: 115,
              high: 125,
              low: 105,
              close: 110,
            },
          ],
        };
        const rootOhlc = mount(renderPlotFigure(ohlcSpec));
        const stopOhlc = initPbCharts(rootOhlc);
        buttonByText(q(rootOhlc, "[data-pb-toolbar]"), "Log").click();
        assert.isNull(rootOhlc.querySelector('[data-mark="ohlc"] rect'));
        assert.strictEqual(qAll(rootOhlc, '[data-mark="ohlc"] line').length, 9);
        stopOhlc();
        rootOhlc.remove();

        const haSpec: PlotSpec = {
          id: "ha-redraw",
          title: "Heikin-Ashi redraw",
          interactive: true,
          xScale: "time",
          marks: [{ type: "heikinAshi" }],
          data: [
            {
              id: "h0",
              label: "D1",
              x: "2026-01-01",
              y: 110,
              open: 100,
              high: 120,
              low: 90,
              close: 110,
            },
            {
              id: "h1",
              label: "D2",
              x: "2026-02-01",
              y: 130,
              open: 110,
              high: 140,
              low: 100,
              close: 130,
            },
            {
              id: "h2",
              label: "D3",
              x: "2026-03-01",
              y: 125,
              open: 130,
              high: 135,
              low: 115,
              close: 125,
            },
          ],
        };
        const rootHa = mount(renderPlotFigure(haSpec));
        const stopHa = initPbCharts(rootHa);
        const rawCloseBody = qAll<SVGRectElement>(rootHa, '[data-mark="heikinAshi"] rect')[0]!;
        const initialY = Number(rawCloseBody.getAttribute("y"));
        buttonByText(q(rootHa, "[data-pb-toolbar]"), "1M").click();
        const redrawnHaRects = qAll<SVGRectElement>(rootHa, '[data-mark="heikinAshi"] rect');
        assert.isAbove(redrawnHaRects.length, 0);
        // HA bar 2 has open=(105+105)/2=105, close=(110+140+100+130)/4=120 (positive -> soft up fill).
        assert.strictEqual(redrawnHaRects[0]!.getAttribute("fill"), "var(--viz-up-soft)");
        assert.isAbove(initialY, 0);
        stopHa();
        rootHa.remove();

        const groupedBarsSpec: PlotSpec = {
          id: "grouped-bar-redraw",
          title: "Grouped bars redraw",
          interactive: true,
          xScale: "time",
          marks: [{ type: "bar" }],
          data: [
            { id: "a0", label: "Jan", x: "2026-01-01", y: 100, series: "Actual" },
            { id: "b0", label: "Jan", x: "2026-01-01", y: 120, series: "Plan" },
            { id: "a1", label: "Feb", x: "2026-02-01", y: 140, series: "Actual" },
            { id: "b1", label: "Feb", x: "2026-02-01", y: 130, series: "Plan" },
            { id: "a2", label: "Mar", x: "2026-03-01", y: 160, series: "Actual" },
            { id: "b2", label: "Mar", x: "2026-03-01", y: 150, series: "Plan" },
          ],
        };
        const rootGb = mount(renderPlotFigure(groupedBarsSpec));
        const stopGb = initPbCharts(rootGb);
        buttonByText(q(rootGb, "[data-pb-toolbar]"), "1M").click();
        const gbRects = qAll<SVGRectElement>(rootGb, '[data-mark="bar"] rect');
        assert.isAtLeast(gbRects.length, 2);
        const xs = new Set(gbRects.map((r) => r.getAttribute("x")));
        assert.isAbove(xs.size, 1);
        stopGb();
        rootGb.remove();

        const lineFanSpec: PlotSpec = {
          id: "line-fan-redraw",
          title: "Line plus forecast fan",
          interactive: true,
          xScale: "time",
          marks: [
            { type: "line", series: "History" },
            { type: "fan", series: "Forecast" },
          ],
          data: [
            { id: "h0", label: "Jan", x: "2026-01-01", y: 100, series: "History" },
            { id: "h1", label: "Feb", x: "2026-02-01", y: 112, series: "History" },
            {
              id: "f1",
              label: "Mar",
              x: "2026-03-01",
              y: 120,
              p10: 105,
              p25: 112,
              p50: 120,
              p75: 128,
              p90: 138,
              series: "Forecast",
            },
            {
              id: "f2",
              label: "Apr",
              x: "2026-04-01",
              y: 132,
              p10: 110,
              p25: 120,
              p50: 132,
              p75: 145,
              p90: 160,
              series: "Forecast",
            },
          ],
        };
        const rootLf = mount(renderPlotFigure(lineFanSpec));
        const stopLf = initPbCharts(rootLf);
        buttonByText(q(rootLf, "[data-pb-toolbar]"), "Log").click();
        const fanPaths = qAll(rootLf, '[data-mark="fan"] path');
        assert.isAtLeast(fanPaths.length, 3);
        stopLf();
        rootLf.remove();
      }),
  );

  it.effect("scopes interactive chart lookups to the owning figure when nested (S15)", () =>
    Effect.sync(() => {
      resetDom();
      const innerHtml = renderPlotFigure({
        id: "inner-chart",
        title: "Monthly cost",
        interactive: true,
        data: [
          { id: "c", label: "May", x: "May", y: 888 },
          { id: "d", label: "June", x: "June", y: 999 },
        ],
        marks: [{ type: "bar" }],
      });
      const outerHtml = renderPlotFigure({
        id: "outer-chart",
        title: "Share by region",
        interactive: true,
        data: [
          { id: "a", label: "North", x: "North", y: 42 },
          { id: "b", label: "South", x: "South", y: 28 },
        ],
        marks: [{ type: "bar" }],
      });
      // Place inner figure before outer's data-viz-data so descendant querySelector would hit inner first.
      const nested = outerHtml.replace(
        /<(?:script|template)\b[^>]*\bdata-viz-data\b/u,
        `${innerHtml}$&`,
      );
      assert.notStrictEqual(nested, outerHtml);
      const root = mount(nested);
      const outer = q<HTMLElement>(root, "#outer-chart");
      const inner = q<HTMLElement>(root, "#inner-chart");
      const stop = initPbCharts(root);

      const outerStage = q<HTMLElement>(outer, ":scope > [data-pb-stage]");
      const outerHud = q<HTMLElement>(outer, ":scope > [data-pb-hud]");
      const innerStage = q<HTMLElement>(inner, ":scope > [data-pb-stage]");
      const innerHud = q<HTMLElement>(inner, ":scope > [data-pb-hud]");

      dispatchKey(outerStage, "Home");
      assert.include(outerHud.textContent ?? "", "North");
      assert.include(outerHud.textContent ?? "", "42");
      assert.notInclude(outerHud.textContent ?? "", "May");
      assert.notInclude(outerHud.textContent ?? "", "888");

      dispatchKey(outerStage, "End");
      assert.include(outerHud.textContent ?? "", "South");
      assert.include(outerHud.textContent ?? "", "28");
      assert.notInclude(outerHud.textContent ?? "", "June");
      assert.notInclude(outerHud.textContent ?? "", "999");

      dispatchKey(innerStage, "Home");
      assert.include(innerHud.textContent ?? "", "May");
      assert.include(innerHud.textContent ?? "", "888");

      stop();
      root.remove();
    }),
  );
});
