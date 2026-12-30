import { existsSync } from "node:fs";
import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { chromium } from "playwright-core";
import { bundle } from "../src/bundler.ts";

const doc = (meta: string, body: string): string =>
  `<!doctype html><html lang="en"><head>` +
  `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
  `<meta name="pressbed-ui" content="${meta}"><title>Interactive browser</title></head>` +
  `<body><main>${body}</main></body></html>`;

const boxState = (el: Element) => {
  const style = getComputedStyle(el);
  const rect = el.getBoundingClientRect();
  return {
    display: style.display,
    height: rect.height,
    hidden: (el as HTMLElement).hidden,
  };
};

it.effect(
  "hides declarative tab panels, keeps radio tabs working, and hides filtered card items in Chromium",
  () =>
    Effect.gen(function* () {
      const browser = yield* Effect.acquireRelease(
        Effect.promise(() =>
          chromium.launch({
            executablePath:
              process.env["PRESSBED_CHROMIUM"] ||
              (existsSync("/usr/bin/chromium") ? "/usr/bin/chromium" : "/usr/bin/google-chrome"),
          }),
        ),
        (b) => Effect.promise(() => b.close()),
      );
      const page = yield* Effect.promise(() => browser.newPage());

      const [interactiveHtml, interactiveMeta] = bundle(
        doc(
          "1",
          "<style>#pb-flex [data-pb-panel]{display:flex}</style>" +
            '<div id="pb-default" data-slot="tabs" data-pb-tabs>' +
            '<div data-slot="tab-list"><button data-pb-tab="a">A</button><button data-pb-tab="b">B</button></div>' +
            '<div data-slot="tab-panel" data-pb-panel="a">Default A</div>' +
            '<div data-slot="tab-panel" data-pb-panel="b" hidden>Default B</div>' +
            "</div>" +
            '<div id="pb-flex" data-slot="tabs" data-pb-tabs>' +
            '<div data-slot="tab-list"><button data-pb-tab="a">A</button><button data-pb-tab="b">B</button></div>' +
            '<div data-slot="tab-panel" data-pb-panel="a">Flex A</div>' +
            '<div data-slot="tab-panel" data-pb-panel="b" hidden>Flex B</div>' +
            "</div>" +
            '<div><button data-pb-filter="regions" data-pb-filter-value="south">South</button></div>' +
            '<div data-pb-filter-group="regions">' +
            '<div id="north-card" data-slot="card" data-pb-item data-pb-tags="north"><div data-slot="card-content">North</div></div>' +
            '<div id="south-card" data-slot="card" data-pb-item data-pb-tags="south"><div data-slot="card-content">South</div></div>' +
            "</div>",
        ),
      );
      assert.strictEqual(interactiveMeta.uiInteractive, "viz");

      yield* Effect.promise(() => page.setContent(interactiveHtml));

      const defA1 = yield* Effect.promise(() =>
        page.locator('#pb-default [data-pb-panel="a"]').evaluate(boxState),
      );
      const defB1 = yield* Effect.promise(() =>
        page.locator('#pb-default [data-pb-panel="b"]').evaluate(boxState),
      );
      assert.notStrictEqual(defA1.display, "none");
      assert.isAbove(defA1.height, 0);
      assert.strictEqual(defB1.display, "none");
      assert.strictEqual(defB1.height, 0);

      yield* Effect.promise(() => page.locator('#pb-default [data-pb-tab="b"]').click());
      const defA2 = yield* Effect.promise(() =>
        page.locator('#pb-default [data-pb-panel="a"]').evaluate(boxState),
      );
      const defB2 = yield* Effect.promise(() =>
        page.locator('#pb-default [data-pb-panel="b"]').evaluate(boxState),
      );
      assert.strictEqual(defA2.display, "none");
      assert.strictEqual(defA2.height, 0);
      assert.notStrictEqual(defB2.display, "none");
      assert.isAbove(defB2.height, 0);

      const panelA1 = yield* Effect.promise(() =>
        page.locator('#pb-flex [data-pb-panel="a"]').evaluate(boxState),
      );
      const panelB1 = yield* Effect.promise(() =>
        page.locator('#pb-flex [data-pb-panel="b"]').evaluate(boxState),
      );
      assert.strictEqual(panelA1.display, "flex");
      assert.isAbove(panelA1.height, 0);
      assert.strictEqual(panelB1.display, "none");
      assert.strictEqual(panelB1.height, 0);

      yield* Effect.promise(() => page.locator('#pb-flex [data-pb-tab="b"]').click());
      const panelA2 = yield* Effect.promise(() =>
        page.locator('#pb-flex [data-pb-panel="a"]').evaluate(boxState),
      );
      const panelB2 = yield* Effect.promise(() =>
        page.locator('#pb-flex [data-pb-panel="b"]').evaluate(boxState),
      );
      assert.strictEqual(panelA2.display, "none");
      assert.strictEqual(panelA2.height, 0);
      assert.strictEqual(panelB2.display, "flex");
      assert.isAbove(panelB2.height, 0);

      const northBefore = yield* Effect.promise(() =>
        page.locator("#north-card").evaluate(boxState),
      );
      const southBefore = yield* Effect.promise(() =>
        page.locator("#south-card").evaluate(boxState),
      );
      assert.strictEqual(northBefore.display, "flex");
      assert.isAbove(northBefore.height, 0);
      assert.strictEqual(southBefore.display, "flex");
      assert.isAbove(southBefore.height, 0);

      yield* Effect.promise(() => page.locator('button[data-pb-filter-value="south"]').click());
      const northAfter = yield* Effect.promise(() =>
        page.locator("#north-card").evaluate(boxState),
      );
      const southAfter = yield* Effect.promise(() =>
        page.locator("#south-card").evaluate(boxState),
      );
      assert.isTrue(northAfter.hidden);
      assert.strictEqual(northAfter.display, "none");
      assert.strictEqual(northAfter.height, 0);
      assert.isFalse(southAfter.hidden);
      assert.strictEqual(southAfter.display, "flex");
      assert.isAbove(southAfter.height, 0);

      const [radioHtml, radioMeta] = bundle(
        doc(
          "1",
          '<div id="css" data-slot="tabs">' +
            '<div data-slot="tab-list">' +
            '<label data-slot="tab"><input type="radio" name="t" checked><span>One</span></label>' +
            '<label data-slot="tab"><input type="radio" name="t"><span>Two</span></label>' +
            "</div>" +
            '<div id="css-panel-1" data-slot="tab-panel">CSS A</div>' +
            '<div id="css-panel-2" data-slot="tab-panel">CSS B</div>' +
            "</div>",
        ),
      );
      assert.strictEqual(radioMeta.uiInteractive, "static");
      assert.notInclude(radioHtml, "data-pb-interactive-bundle");

      yield* Effect.promise(() => page.setContent(radioHtml));
      const css1Before = yield* Effect.promise(() =>
        page.locator("#css-panel-1").evaluate(boxState),
      );
      const css2Before = yield* Effect.promise(() =>
        page.locator("#css-panel-2").evaluate(boxState),
      );
      assert.notStrictEqual(css1Before.display, "none");
      assert.isAbove(css1Before.height, 0);
      assert.strictEqual(css2Before.display, "none");
      assert.strictEqual(css2Before.height, 0);

      yield* Effect.promise(() => page.locator('#css [data-slot="tab"]').nth(1).click());
      const css1After = yield* Effect.promise(() =>
        page.locator("#css-panel-1").evaluate(boxState),
      );
      const css2After = yield* Effect.promise(() =>
        page.locator("#css-panel-2").evaluate(boxState),
      );
      assert.strictEqual(css1After.display, "none");
      assert.strictEqual(css1After.height, 0);
      assert.notStrictEqual(css2After.display, "none");
      assert.isAbove(css2After.height, 0);
    }),
  30000,
);
