import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { lint } from "../src/lint.ts";

const page = (
  css: string,
  body = "<main><p>Text</p></main>",
  htmlAttrs = "",
  bodyAttrs = "",
): string =>
  `<!doctype html><html lang="en" data-ui-mode="light"${htmlAttrs ? ` ${htmlAttrs}` : ""}><head><meta charset="utf-8"><style>${css}</style></head><body${bodyAttrs ? ` ${bodyAttrs}` : ""}>${body}</body></html>`;

const htmlOnly = (body: string): string =>
  `<!doctype html><html lang="en" data-ui-mode="light"><head><meta charset="utf-8"></head><body>${body}</body></html>`;

const pureSpace = (html: string) => lint(html).filter((i) => i.code === "ui-pure-space");

describe("pure-space lint precision (A2–A4)", () => {
  describe("A2: longhand border properties", () => {
    for (const [label, css] of [
      [
        "card border-left-style + border-left-width",
        ".card { border-left-style: solid; border-left-width: 4px; }",
      ],
      ["note border-left-width alone", ".note { border-left-width: 4px; }"],
      ["note border-left-style alone", ".note { border-left-style: solid; }"],
      [
        "callout border-inline-start-width + style",
        ".callout { border-inline-start-width: 3px; border-inline-start-style: solid; }",
      ],
      ["div border-inline-start-width alone", "div { border-inline-start-width: 2px; }"],
      ["div border-inline-start-style alone", "div { border-inline-start-style: solid; }"],
      ["panel border-width + border-style", ".panel { border-width: 1px; border-style: solid; }"],
      ["card border-width alone", ".card { border-width: 1px; }"],
      ["card border-style alone", ".card { border-style: solid; }"],
      ["card border-top-width", ".card { border-top-width: 1px; }"],
      ["panel border-right-width", ".panel { border-right-width: 1px; }"],
      ["card border-bottom-width", ".card { border-bottom-width: 1px; }"],
      ["callout border-block-width", ".callout { border-block-width: 1px; }"],
      ["aside border-inline-width", ".aside { border-inline-width: 1px; }"],
      ["note 4-value border-width with left edge", ".note { border-width: 0 0 0 4px; }"],
      ["note 4-value border-style with left edge", ".note { border-style: none none none solid; }"],
      ["table all-sides border-width + style", "table { border-width: 1px; border-style: solid; }"],
      ["table right vertical border-right-width", "table td { border-right-width: 1px; }"],
      [
        "table bottom hairline plus left border still fails",
        "table { border-width: 0 0 1px 0; border-style: solid; border-left-width: 4px; }",
      ],
      [
        "card border-left-width with single transparent top",
        ".card { border-left: 4px solid red; border-top: 1px solid transparent; }",
      ],
      [
        "panel comma selector bypass attempt",
        "button, .card { border-width: 1px; border-style: solid; }",
      ],
      ["card arrow comma bypass attempt", ".arrow::after, .card { border-left: 4px solid red; }"],
      [
        "diagram scope does not hide card border",
        "[data-diagram] .card { border-left: 4px solid red; }",
      ],
      [
        "diagram scope does not hide card accent bar",
        "[data-diagram] .card::before { width: 4px; background: var(--primary); }",
      ],
      [
        "border-left shorthand after border-left-width 0",
        ".note { border-left-width: 0; border-left: 4px solid red; }",
      ],
      [
        "border-left shorthand 0 width overridden by border-left-width 4px (S13)",
        ".card { border-left: 0 solid currentColor; border-left-width: 4px; }",
      ],
      [
        "border shorthand 0 width overridden by border-width 4px (S13)",
        ".card { border: 0 solid currentColor; border-width: 4px; }",
      ],
      [
        "important border-left shorthand not overridden by non-important width 0 (S13)",
        ".card { border-left: 4px solid currentColor !important; border-left-width: 0; }",
      ],
      [
        "border-left none overridden by border-left-style solid uses medium width (S13)",
        ".card { border-left: none; border-left-style: solid; }",
      ],
      [
        "border-left width reset to initial uses medium width (S13)",
        ".card { border-left: 4px solid; border-left-width: initial; }",
      ],
      [
        "border-left width reset to unset uses medium width (S13)",
        ".card { border-left: 4px solid; border-left-width: unset; }",
      ],
      [
        "important with whitespace before keyword not overridden by width 0 (S13)",
        ".card { border-left: 4px solid currentColor ! important; border-left-width: 0; }",
      ],
      [
        "direction rtl with border-inline-start-width 0 leaves left border active (S10)",
        ".card { direction: rtl; border-left: 4px solid red; border-inline-start-width: 0; }",
      ],
    ] as const) {
      it.effect(`flags ${label}`, () =>
        Effect.sync(() => {
          assert.lengthOf(pureSpace(page(css)), 1, label);
        }),
      );
    }

    it.effect("flags inline longhand left borders on content elements", () =>
      Effect.sync(() => {
        assert.lengthOf(
          pureSpace(
            htmlOnly('<div style="border-left-width: 4px; border-left-style: solid">x</div>'),
          ),
          1,
        );
        assert.lengthOf(pureSpace(htmlOnly('<p style="border-inline-start-width: 3px">x</p>')), 1);
      }),
    );

    for (const [label, css] of [
      ["zero border-left-width", ".note { border-left-width: 0; }"],
      ["zero px border-left-width", ".note { border-left-width: 0px; }"],
      ["none border-left-style", ".note { border-left-style: none; }"],
      ["hidden border-inline-start-style", ".note { border-inline-start-style: hidden; }"],
      ["unset and initial resets", ".card { border-width: unset; border-style: initial; }"],
      ["panel zero all-sides border", ".panel { border-width: 0px; border-style: none; }"],
      ["table bottom hairline width", "table td { border-bottom-width: 1px; }"],
      ["table 4-value bottom hairline", "table { border-width: 0 0 1px 0; border-style: solid; }"],
      ["header bottom hairline", "header { border-bottom-width: 1px; }"],
      ["hr top hairline", "hr { border-top-width: 1px; }"],
      ["section bottom hairline", "section { border-bottom-width: 1px; }"],
      ["heading bottom hairline", "h2 { border-bottom-width: 1px; }"],
      ["card header bottom hairline", ".card header { border-bottom-width: 1px; }"],
      ["separator slot hairline", '[data-slot="separator"] { border-top-width: 1px; }'],
      ["zero border-left shorthand with solid", ".note { border-left: 0 solid transparent; }"],
      [
        "border-left-style solid paired with width 0",
        ".note { border-left-style: solid; border-left-width: 0; }",
      ],
      [
        "border-left-style solid paired with width 0px",
        ".note { border-left-style: solid; border-left-width: 0px; }",
      ],
      [
        "border-left-style solid paired with width 0rem",
        ".note { border-left-style: solid; border-left-width: 0rem; }",
      ],
      [
        "border-left-style solid paired with width 0em",
        ".note { border-left-style: solid; border-left-width: 0em; }",
      ],
      [
        "border-left-width 4px paired with style none",
        ".note { border-left-width: 4px; border-left-style: none; }",
      ],
      [
        "border-left-width 4px paired with style hidden",
        ".note { border-left-width: 4px; border-left-style: hidden; }",
      ],
      [
        "border-inline-start-style solid paired with width 0",
        ".note { border-inline-start-style: solid; border-inline-start-width: 0; }",
      ],
      [
        "border-left-style solid paired with border-width 0",
        ".note { border-left-style: solid; border-width: 0; }",
      ],
      [
        "border-style solid paired with border-width 0",
        ".card { border-style: solid; border-width: 0; }",
      ],
      [
        "border-style none paired with border-width 1px",
        ".card { border-style: none; border-width: 1px; }",
      ],
      [
        "border-left shorthand overridden by border-left-width 0",
        ".note { border-left: 4px solid red; border-left-width: 0; }",
      ],
      [
        "border-left-style solid paired with border-inline-start-width 0 (S10)",
        ".card { border-left-style: solid; border-inline-start-width: 0; }",
      ],
      [
        "border-left-style solid paired with two-value border-inline-width 0 0 (S10)",
        ".card { border-left-style: solid; border-inline-width: 0 0; }",
      ],
      [
        "border-block-width 0 0 disables block border edges (S10)",
        ".card { border-block-style: solid; border-block-width: 0 0; }",
      ],
      [
        "border-inline-style none none disables inline border edges (S10)",
        ".card { border-inline-width: 4px; border-inline-style: none none; }",
      ],
      [
        "border-block-style none none disables block border edges (S10)",
        ".card { border-block-width: 4px; border-block-style: none none; }",
      ],
      [
        "direction rtl with border-inline-end-width 0 clears left border (S10)",
        ".card { direction: rtl; border-left: 4px solid red; border-inline-end-width: 0; }",
      ],
    ] as const) {
      it.effect(`allows ${label}`, () =>
        Effect.sync(() => {
          assert.deepStrictEqual(lint(page(css)), [], label);
        }),
      );
    }

    it.effect(
      "respects html dir=rtl, body dir override, data-dir exclusion, and direction:initial (S10)",
      () =>
        Effect.sync(() => {
          const leftWithInlineEnd = ".card { border-left: 4px solid; border-inline-end-width: 0; }";
          assert.lengthOf(
            pureSpace(
              page(
                ".card { border-left: 4px solid; border-inline-start-width: 0; }",
                "<main><p>Text</p></main>",
                'dir="rtl"',
              ),
            ),
            1,
          );
          // S10control: <html dir="rtl"> resolves inline-end to left, clearing border-left.
          assert.deepStrictEqual(
            lint(page(leftWithInlineEnd, "<main><p>Text</p></main>", 'dir="rtl"')),
            [],
          );
          // S10: <body dir="ltr"> overrides <html dir="rtl">, leaving left border active.
          assert.lengthOf(
            pureSpace(
              page(leftWithInlineEnd, "<main><p>Text</p></main>", 'dir="rtl"', 'dir="ltr"'),
            ),
            1,
          );
          // S10data: data-dir="rtl" is not the HTML dir attribute.
          assert.lengthOf(
            pureSpace(page(leftWithInlineEnd, "<main><p>Text</p></main>", 'data-dir="rtl"')),
            1,
          );
          // S10initial: direction: initial resets inherited direction to ltr.
          assert.lengthOf(
            pureSpace(
              page(
                ".card { direction: initial; border-left: 4px solid; border-inline-end-width: 0; }",
                "<main><p>Text</p></main>",
                'dir="rtl"',
              ),
            ),
            1,
          );
          // direction: unset inherits document RTL.
          assert.deepStrictEqual(
            lint(
              page(
                ".card { direction: unset; border-left: 4px solid; border-inline-end-width: 0; }",
                "<main><p>Text</p></main>",
                'dir="rtl"',
              ),
            ),
            [],
          );
        }),
    );
  });

  describe("A3: utility border and shadow classes", () => {
    for (const [label, css] of [
      [".border width", ".border { border-width: 1px; }"],
      [".border-2 width", ".border-2 { border-width: 2px; }"],
      [".border-4 width", ".border-4 { border-width: 4px; }"],
      [".border-l shorthand", ".border-l { border-left: 1px solid currentColor; }"],
      [".border-l-4 longhand", ".border-l-4 { border-left-width: 4px; border-left-style: solid; }"],
      [".border-s-4 longhand", ".border-s-4 { border-inline-start-width: 4px; }"],
      [".border-solid style", ".border-solid { border-style: solid; }"],
      [".shadow box-shadow", ".shadow { box-shadow: 0 2px 8px rgba(0, 0, 0, 0.1); }"],
      [".shadow-md box-shadow", ".shadow-md { box-shadow: 0 4px 12px rgba(0, 0, 0, 0.12); }"],
      [
        ".drop-shadow filter",
        ".drop-shadow-md { filter: drop-shadow(0 4px 3px rgba(0, 0, 0, 0.1)); }",
      ],
      [".ring box-shadow", ".ring { box-shadow: 0 0 0 2px currentColor; }"],
      [".ring-2 box-shadow", ".ring-2 { box-shadow: 0 0 0 2px var(--primary); }"],
      [
        "utility border-l-4 with stray transparent top",
        ".border-l-4 { border-left-width: 4px; border-left-style: solid; border-top-color: transparent; }",
      ],
    ] as const) {
      it.effect(`flags CSS utility ${label}`, () =>
        Effect.sync(() => {
          assert.lengthOf(pureSpace(page(css)), 1, label);
        }),
      );
    }

    for (const [label, css] of [
      [".shadow-none", ".shadow-none { box-shadow: none; }"],
      [".border-0", ".border-0 { border-width: 0px; }"],
      [".ring-2:focus", ".ring-2:focus { box-shadow: 0 0 0 2px currentColor; }"],
      [".ring-2:focus-visible", ".ring-2:focus-visible { box-shadow: 0 0 0 2px currentColor; }"],
      [".ring:active", ".ring:active { box-shadow: 0 0 0 2px currentColor; }"],
      [".focus\\:ring-2", ".focus\\:ring-2 { box-shadow: 0 0 0 2px currentColor; }"],
    ] as const) {
      it.effect(`allows CSS utility reset or interaction ${label}`, () =>
        Effect.sync(() => {
          assert.deepStrictEqual(lint(page(css)), [], label);
        }),
      );
    }

    for (const [label, body] of [
      ["div.border", '<div class="border p-4">Box</div>'],
      ["section.border-l-4", '<section class="border-l-4">Note</section>'],
      ["article.shadow", '<article class="shadow">Card</article>'],
      ["aside.shadow-lg", '<aside class="shadow-lg">Side</aside>'],
      ["blockquote.border-s-2", '<blockquote class="border-s-2">Quote</blockquote>'],
      ["p.border-2", '<p class="border-2">Para</p>'],
      ["header.shadow-sm", '<header class="shadow-sm">Head</header>'],
      ["footer.border", '<footer class="border">Foot</footer>'],
      ["li.border-l", '<li class="border-l">Item</li>'],
      ["dl.drop-shadow-md", '<dl class="drop-shadow-md"><dt>A</dt><dd>1</dd></dl>'],
      ["div.ring-2", '<div class="ring-2">Ring</div>'],
      ["div containing button", '<div class="border"><button>OK</button></div>'],
    ] as const) {
      it.effect(`flags HTML content element ${label}`, () =>
        Effect.sync(() => {
          assert.lengthOf(pureSpace(htmlOnly(body)), 1, label);
        }),
      );
    }

    it.effect("still flags utility class when defined both unprefixed and focus-visible", () =>
      Effect.sync(() => {
        const both = page(
          ".ring-2 { box-shadow: 0 0 0 2px currentColor; } .ring-2:focus-visible { box-shadow: 0 0 0 3px red; }",
          '<div class="ring-2">Always ringed</div>',
        );
        assert.lengthOf(pureSpace(both), 1);

        const mixed = page(
          ".ring-2:focus-visible { box-shadow: 0 0 0 2px currentColor; }",
          '<div class="ring-2 border">Mixed</div>',
        );
        assert.lengthOf(pureSpace(mixed), 1);

        const negatedFocus = page(
          ".ring-2:not(:focus-visible) { box-shadow: 0 0 0 2px currentColor; }",
          '<div class="ring-2">Not focused</div>',
        );
        assert.lengthOf(pureSpace(negatedFocus), 1);

        const negatedPlusWhereFocus = page(
          ".ring-2:not(:focus-visible) { box-shadow: 0 0 0 2px red; } .ring-2:where(:focus-visible) { box-shadow: 0 0 0 3px blue; }",
          '<div class="ring-2">Not focused with where focus rule</div>',
        );
        assert.lengthOf(pureSpace(negatedPlusWhereFocus), 1);

        const mixedIs = page(
          ".ring-2:is(:focus-visible, :hover) { box-shadow: 0 0 0 2px currentColor; }",
          '<div class="ring-2">Hoverable</div>',
        );
        assert.lengthOf(pureSpace(mixedIs), 1);

        const mixedWhere = page(
          ".ring-2:where(.wrapper:focus-visible *, .plain) { box-shadow: 0 0 0 2px currentColor; }",
          '<div class="wrapper" tabindex="0"><div class="ring-2">Mixed where</div></div>',
        );
        assert.lengthOf(pureSpace(mixedWhere), 1);

        const hasNotFocus = page(
          ".card:has(:not(:focus-visible)) { box-shadow: 0 0 0 3px blue; }",
          '<div class="card"><a href="#summary">View</a></div>',
        );
        assert.lengthOf(pureSpace(hasNotFocus), 1);

        const hasMixedStatic = page(
          ".card:has(:focus-visible, .static) { box-shadow: 0 0 0 3px blue; }",
          '<div class="card"><a href="#summary">View</a></div>',
        );
        assert.lengthOf(pureSpace(hasMixedStatic), 1);

        const hasMixedAnchor = page(
          ".card:has(:focus-visible, a) { box-shadow: 0 0 0 3px blue; }",
          '<div class="card"><a href="#summary">View</a></div>',
        );
        assert.lengthOf(pureSpace(hasMixedAnchor), 1);

        const notHasFocus = page(
          ".card:not(:has(:focus-visible)) { box-shadow: 0 0 0 3px blue; }",
          '<div class="card"><a href="#summary">View</a></div>',
        );
        assert.lengthOf(pureSpace(notHasFocus), 1);

        const hasSelectAlone = page(
          ".card.ring-2:has(select) { box-shadow: 0 0 0 2px red; }",
          '<div class="card ring-2"><select aria-label="Region"><option>North</option></select></div>',
        );
        assert.lengthOf(pureSpace(hasSelectAlone), 1);

        const hasSelectPairedFocus = page(
          ".card.ring-2:has(select) { box-shadow: 0 0 0 2px red; } .card.ring-2:has(select:focus-visible) { box-shadow: 0 0 0 3px blue; }",
          '<div class="card ring-2"><select aria-label="Region"><option>North</option></select></div>',
        );
        assert.lengthOf(pureSpace(hasSelectPairedFocus), 1);

        const hasSelectNegatedPairedFocus = page(
          ".card.ring-2:has(select:not(:focus-visible)) { box-shadow: 0 0 0 2px red; } .card.ring-2:has(select:focus-visible) { box-shadow: 0 0 0 3px blue; }",
          '<div class="card ring-2"><select aria-label="Region"><option>North</option></select></div>',
        );
        assert.lengthOf(pureSpace(hasSelectNegatedPairedFocus), 1);

        const notButton = page(
          ".card:not(button) { border: 1px solid red; }",
          '<div class="card">Plain</div>',
        );
        assert.lengthOf(pureSpace(notButton), 1);

        const isMixedInstrument = page(
          ".card:is(select, .panel) { border: 1px solid red; }",
          '<div class="card">Plain</div>',
        );
        assert.lengthOf(pureSpace(isMixedInstrument), 1);

        const whereMixedInstrument = page(
          ".card:where(input, div) { box-shadow: 0 0 0 2px red; }",
          '<div class="card">Plain</div>',
        );
        assert.lengthOf(pureSpace(whereMixedInstrument), 1);

        const ancestorHasSelect = page(
          ".wrapper:has(select) .card { border: 1px solid red; }",
          '<div class="wrapper"><select aria-label="Region"><option>North</option></select><div class="card">Plain</div></div>',
        );
        assert.lengthOf(pureSpace(ancestorHasSelect), 1);

        const isInstrumentAndCard = page(
          ":is(button, .card) { box-shadow: 0 0 0 2px blue; }",
          '<button type="button">OK</button><div class="card" tabindex="0">Card</div>',
        );
        assert.lengthOf(pureSpace(isInstrumentAndCard), 1);

        const isInstrumentAndHasSelect = page(
          ":is(button, .card:has(select)) { box-shadow: 0 0 0 2px blue; }",
          '<button type="button">OK</button><div class="card"><select aria-label="Region"><option>North</option></select></div>',
        );
        assert.lengthOf(pureSpace(isInstrumentAndHasSelect), 1);

        const whereInstrumentAndNegatedFocus = page(
          ":where(button, .ring-2:not(:focus-visible)) { box-shadow: 0 0 0 2px blue; }",
          '<button type="button">OK</button><div class="ring-2" tabindex="0">Ring</div>',
        );
        assert.lengthOf(pureSpace(whereInstrumentAndNegatedFocus), 1);

        for (const [label, css, body] of [
          [
            "button + .ring-2 (S9)",
            "button + .ring-2 { box-shadow: 0 0 0 2px red; }",
            '<button type="button">OK</button><div class="ring-2" tabindex="0">Ring</div>',
          ],
          [
            "button ~ .card (S9)",
            "button ~ .card { border: 1px solid red; }",
            '<button type="button">OK</button><div class="card" tabindex="0">Card</div>',
          ],
          [
            ":is(button + .card, .card:focus-visible) (S9)",
            ":is(button + .card, .card:focus-visible) { box-shadow: 0 0 0 2px red; }",
            '<button type="button">OK</button><div class="card" tabindex="0">Card</div>',
          ],
          [
            ":where(button ~ .ring-2, .ring-2:focus-visible) (S9)",
            ":where(button ~ .ring-2, .ring-2:focus-visible) { box-shadow: 0 0 0 2px red; }",
            '<button type="button">OK</button><div class="ring-2" tabindex="0">Ring</div>',
          ],
          [
            ":is(button, .card:focus-visible) + .card (S9)",
            ":is(button, .card:focus-visible) + .card { box-shadow: 0 0 0 2px red; }",
            '<button type="button">OK</button><div class="card" tabindex="0">Card</div>',
          ],
          [
            '[data-slot="viz"] + .card (S9)',
            '[data-slot="viz"] + .card { border: 1px solid red; }',
            '<figure data-slot="viz"></figure><div class="card">Card</div>',
          ],
          [
            '.card:is([aria-label="Select a plan"], :focus-visible) (S18)',
            '.card:is([aria-label="Select a plan"], :focus-visible) { box-shadow: 0 0 0 2px red; }',
            '<section tabindex="0" aria-label="Select a plan" class="card">Plan</section>',
          ],
          [
            ':where([aria-label="Select a plan"], .card:focus-visible) (S18)',
            ':where([aria-label="Select a plan"], .card:focus-visible) { box-shadow: 0 0 0 2px red; }',
            '<section tabindex="0" aria-label="Select a plan" class="card">Plan</section>',
          ],
          [
            '.card[aria-label="Select a plan"] (S18)',
            '.card[aria-label="Select a plan"] { border: 1px solid red; }',
            '<section aria-label="Select a plan" class="card">Plan</section>',
          ],
          [
            '.card[title="chart"] (S18)',
            '.card[title="chart"] { border: 1px solid red; }',
            '<section title="chart" class="card">Plan</section>',
          ],
          [
            '.card[data-name="button"] (S18)',
            '.card[data-name="button"] { border: 1px solid red; }',
            '<section data-name="button" class="card">Plan</section>',
          ],
        ] as const) {
          assert.lengthOf(pureSpace(page(css, body)), 1, label);
        }
      }),
    );

    for (const [label, html] of [
      ["button instrument", htmlOnly('<button class="border shadow-md">OK</button>')],
      ["input instrument", htmlOnly('<input class="border" type="text">')],
      ["select instrument", htmlOnly('<select class="border"><option>A</option></select>')],
      ["textarea instrument", htmlOnly('<textarea class="border"></textarea>')],
      ["dialog instrument", htmlOnly('<dialog class="shadow-lg">Open</dialog>')],
      ["meter instrument", htmlOnly('<meter class="border" value="0.5"></meter>')],
      [
        "table and descendants",
        htmlOnly(
          '<table class="border"><tr><th><div class="border">H</div></th><td><p class="shadow">V</p></td></tr></table>',
        ),
      ],
      [
        "viz slot subtree",
        htmlOnly('<figure data-slot="viz"><div class="border shadow">Chart</div></figure>'),
      ],
      [
        "diagram attr subtree",
        htmlOnly('<div data-diagram><div class="border shadow">Node</div></div>'),
      ],
      [
        "focus and active variants",
        htmlOnly('<div class="focus:ring-2 focus-visible:ring active:shadow">Item</div>'),
      ],
      [
        "zero/none resets",
        htmlOnly('<div class="border-0 shadow-none ring-0 border-b border-solid">Item</div>'),
      ],
      [
        "explicitly reset utility class in style",
        page(".border { border-width: 0; border-style: none; }", '<div class="border">Clean</div>'),
      ],
      [
        "focus-visible-only utility class used in HTML",
        page(
          ".ring-2:focus-visible { box-shadow: 0 0 0 2px currentColor; }",
          '<div class="ring-2">Focusable</div>',
        ),
      ],
      [
        "focus-and-active-only utility class used in HTML",
        page(
          ".ring-2:focus, .ring-2:active { box-shadow: 0 0 0 2px currentColor; }",
          '<div class="ring-2">Interactive</div>',
        ),
      ],
      [
        "scoped focus-visible utility class used in HTML (S9)",
        page(
          "main .ring-2:focus-visible { box-shadow: 0 0 0 2px currentColor; }",
          '<div class="ring-2">Scoped focus</div>',
        ),
      ],
      [
        "element-qualified focus-visible utility class used in HTML (S9)",
        page(
          "div.ring-2:focus-visible { box-shadow: 0 0 0 2px currentColor; }",
          '<div class="ring-2">Typed focus</div>',
        ),
      ],
      [
        "where(:focus-visible) utility class used in HTML (S9)",
        page(
          ".ring-2:where(:focus-visible) { box-shadow: 0 0 0 2px currentColor; }",
          '<div class="ring-2">Where focus</div>',
        ),
      ],
      [
        "is(:focus-visible, :active) utility class used in HTML (S9)",
        page(
          ".ring-2:is(:focus-visible, :active) { box-shadow: 0 0 0 2px currentColor; }",
          '<div class="ring-2">Is focus or active</div>',
        ),
      ],
      [
        "where(.wrapper:focus-visible *) utility class used in HTML (S9)",
        page(
          ".ring-2:where(.wrapper:focus-visible *) { box-shadow: 0 0 0 2px currentColor; }",
          '<div class="wrapper" tabindex="0"><div class="ring-2">Where wrapper focus</div></div>',
        ),
      ],
      [
        "where(.wrapper:focus-visible .card) descendant selector (S9)",
        page(
          ":where(.wrapper:focus-visible .card) { box-shadow: 0 0 0 3px blue; }",
          '<div class="wrapper" tabindex="0"><div class="card">Where descendant focus</div></div>',
        ),
      ],
      [
        "card:is(.wrapper:focus-visible *) wrapper selector (S9)",
        page(
          ".card:is(.wrapper:focus-visible *) { box-shadow: 0 0 0 3px blue; }",
          '<div class="wrapper" tabindex="0"><div class="card">Is wrapper focus</div></div>',
        ),
      ],
      [
        "card:has(:focus-visible) selector (S9)",
        page(
          ".card:has(:focus-visible) { box-shadow: 0 0 0 3px blue; }",
          '<div class="card"><a href="#summary">View</a></div>',
        ),
      ],
      [
        "card:has(> input:focus-visible) selector (S9)",
        page(
          ".card:has(> input:focus-visible) { box-shadow: 0 0 0 3px blue; }",
          '<div class="card"><input type="text"></div>',
        ),
      ],
      [
        "nested :is(:has(:focus-visible), :active) selector (S9)",
        page(
          ".card:is(:has(:focus-visible), :active) { box-shadow: 0 0 0 3px blue; }",
          '<div class="card"><a href="#summary">View</a></div>',
        ),
      ],
      [
        ":is(button, .card:focus-visible) unified exemption (S9)",
        page(
          ":is(button, .card:focus-visible) { box-shadow: 0 0 0 2px blue; }",
          '<button type="button">OK</button><div class="card" tabindex="0">Card</div>',
        ),
      ],
      [
        ":where(button, .card:focus-visible) unified exemption (S9)",
        page(
          ":where(button, .card:focus-visible) { box-shadow: 0 0 0 2px blue; }",
          '<button type="button">OK</button><div class="card" tabindex="0">Card</div>',
        ),
      ],
      [
        ".card:is(button, :focus-visible) and .card:where(button, :focus-visible) (S9)",
        page(
          ".card:is(button, :focus-visible) { box-shadow: 0 0 0 2px blue; } .card:where(button, :focus-visible) { border: 1px solid blue; }",
          '<button class="card" type="button">OK</button><div class="card" tabindex="0">Card</div>',
        ),
      ],
      [
        ":is(select, .wrapper:focus-visible .card) unified exemption (S9)",
        page(
          ":is(select, .wrapper:focus-visible .card) { box-shadow: 0 0 0 2px blue; }",
          '<select aria-label="Region"><option>North</option></select><div class="wrapper" tabindex="0"><div class="card">Card</div></div>',
        ),
      ],
      [
        ":is(button, .ring-2:focus-visible) utility exemption (S9)",
        page(
          ":is(button, .ring-2:focus-visible) { box-shadow: 0 0 0 2px blue; }",
          '<button type="button">OK</button><div class="ring-2" tabindex="0">Ring</div>',
        ),
      ],
      [
        ".ring-2:where(button, :focus-visible) utility exemption (S9)",
        page(
          ".ring-2:where(button, :focus-visible) { box-shadow: 0 0 0 2px blue; }",
          '<button class="ring-2" type="button">OK</button><div class="ring-2" tabindex="0">Ring</div>',
        ),
      ],
      ["box-shadow none on card", page(".card { box-shadow: none; }")],
    ] as const) {
      it.effect(`allows HTML ${label}`, () =>
        Effect.sync(() => {
          assert.deepStrictEqual(lint(html), [], label);
        }),
      );
    }
  });

  describe("A4: CSS-triangle and bespoke diagram primitives", () => {
    for (const [label, css] of [
      [
        ".arrow::after CSS triangle with transparent sides",
        ".arrow::after { border-left: 8px solid currentColor; border-top: 5px solid transparent; border-bottom: 5px solid transparent; }",
      ],
      [
        "width: 0; height: 0; border-left triangle",
        ".tip::after { width: 0; height: 0; border-left: 8px solid currentColor; }",
      ],
      [
        "inline-size: 0; block-size: 0 logical triangle",
        ".tip { inline-size: 0; block-size: 0; border-inline-start: 6px solid currentColor; border-block: 4px solid transparent; }",
      ],
      [
        "border-width + border-color transparent triangle",
        ".tri { border-width: 6px 0 6px 8px; border-style: solid; border-color: transparent transparent transparent currentColor; }",
      ],
      [
        "[data-diagram] connector arrowhead",
        "[data-diagram] .connector::after { border-left: 8px solid currentColor; border-top: 4px solid transparent; border-bottom: 4px solid transparent; }",
      ],
      [
        "[data-diagram] vertical edge line",
        "[data-diagram] .edge { border-left: 2px solid currentColor; }",
      ],
      [
        '[data-slot="diagram"] node primitive',
        '[data-slot="diagram"] .node { border: 1px solid var(--border); }',
      ],
      [
        ".diagram child connector",
        ".diagram > .step-line { border-left-width: 2px; border-left-style: solid; }",
      ],
      [
        ".chevron::before arrowhead pseudo-element",
        ".chevron::before { border-left: 2px solid currentColor; border-bottom: 2px solid currentColor; }",
      ],
      [".caret::after pseudo-element", ".caret::after { border-left: 5px solid currentColor; }"],
      [
        ".triangle shape class",
        ".triangle { border-left: 8px solid currentColor; border-top: 5px solid transparent; border-bottom: 5px solid transparent; }",
      ],
      [
        ".card .arrow::after nested arrowhead",
        ".card .arrow::after { border-left: 8px solid currentColor; border-top: 5px solid transparent; border-bottom: 5px solid transparent; }",
      ],
    ] as const) {
      it.effect(`allows ${label}`, () =>
        Effect.sync(() => {
          assert.deepStrictEqual(lint(page(css)), [], label);
        }),
      );
    }

    it.effect("still flags panel pseudo-element accent bars and zero-box shadows", () =>
      Effect.sync(() => {
        assert.lengthOf(
          pureSpace(page(".card::before { width: 4px; background: var(--primary); }")),
          1,
        );
        assert.lengthOf(
          pureSpace(page(".card::before { width: 0; height: 0; box-shadow: 0 2px 8px red; }")),
          1,
        );
      }),
    );

    it.effect("preserves instrument exemptions", () =>
      Effect.sync(() => {
        for (const css of [
          "button { border: 1px solid var(--border); }",
          "input { border-width: 1px; border-style: solid; }",
          "select { border: 1px solid var(--border); }",
          "textarea { border: 1px solid var(--border); }",
          ".card:focus { box-shadow: 0 0 0 2px var(--primary); }",
          ".chart .bar { border-left: 2px solid var(--chart-1); }",
          ".chart .axis { border-left: 1px solid var(--border); }",
          "dialog .inner { border-left: 4px solid var(--primary); }",
          'figure[data-slot="viz"] rect { border-left: 4px solid var(--primary); }',
          "[data-pb-chart] .hud { border-left: 4px solid var(--primary); }",
          '[role="dialog"] .inner { border-left: 4px solid var(--primary); }',
          "[data-pb-deck] .slide { border-left: 4px solid var(--primary); }",
          '[data-viz-tier="2"] .bar { border-left: 4px solid var(--primary); }',
          '[role="tablist"] .tab { border-left: 4px solid var(--primary); }',
          '[role~="dialog"] .inner { border-left: 4px solid var(--primary); }',
          '[data-slot~="viz"] .bar { border-left: 4px solid var(--primary); }',
          "button:focus-visible + .card { box-shadow: 0 0 0 2px var(--primary); }",
          '.card:is([aria-label="Select a plan"]:focus-visible, :active) { box-shadow: 0 0 0 2px var(--primary); }',
          ".card:is(select, button) { border: 1px solid var(--border); }",
          ":is(dialog, .chart) .inner { border-left: 4px solid var(--primary); }",
          '[data-slot="viz"] .mark { border-left: 4px solid var(--primary); }',
        ]) {
          assert.deepStrictEqual(lint(page(css)), [], css);
        }
        // Confirm each non-instrument subject genuinely triggers ui-pure-space without an instrument selector.
        for (const bare of [
          "figure rect { border-left: 4px solid var(--primary); }",
          ".hud { border-left: 4px solid var(--primary); }",
          ".inner { border-left: 4px solid var(--primary); }",
          ".slide { border-left: 4px solid var(--primary); }",
          ".bar { border-left: 4px solid var(--primary); }",
          ".tab { border-left: 4px solid var(--primary); }",
          ".mark { border-left: 4px solid var(--primary); }",
        ]) {
          assert.lengthOf(pureSpace(page(bare)), 1, bare);
        }
        // S20: table[data-slot="table"] is not blanket-exempted; horizontal hairlines remain allowed.
        assert.lengthOf(pureSpace(page('table[data-slot="table"] { border: 4px solid red; }')), 1);
        assert.lengthOf(
          pureSpace(page('table[data-slot="table"] { box-shadow: 0 2px 8px rgba(0,0,0,.2); }')),
          1,
        );
        assert.deepStrictEqual(
          lint(page('table[data-slot="table"] td { border-bottom: 1px solid var(--border); }')),
          [],
        );
        // S21: unrelated ~= attributes must still warn.
        assert.lengthOf(
          pureSpace(
            page('[aria-label~="Select"] .card { border-left: 4px solid var(--primary); }'),
          ),
          1,
        );
        assert.lengthOf(
          pureSpace(page('[title~="chart"] .card { border-left: 4px solid var(--primary); }')),
          1,
        );
      }),
    );
  });
});
