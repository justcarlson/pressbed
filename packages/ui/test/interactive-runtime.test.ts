// @vitest-environment happy-dom
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { initPbInteractive } from "../src/interactive-runtime.ts";
import {
  PB_INTERACTIVE_RUNTIME_BYTES,
  PB_INTERACTIVE_RUNTIME_JS,
  PB_INTERACTIVE_RUNTIME_SHA256,
} from "../src/interactive-runtime-bundle.ts";

const mount = (html: string): HTMLElement => {
  document.body.replaceChildren();
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.append(root);
  return root;
};

describe("interactive runtime bundle", () => {
  it.effect("matches SHA-256, stays under 6 KiB, and contains no forbidden APIs", () =>
    Effect.sync(() => {
      assert.strictEqual(
        createHash("sha256").update(PB_INTERACTIVE_RUNTIME_JS, "utf8").digest("hex"),
        PB_INTERACTIVE_RUNTIME_SHA256,
      );
      assert.strictEqual(
        Buffer.byteLength(PB_INTERACTIVE_RUNTIME_JS, "utf8"),
        PB_INTERACTIVE_RUNTIME_BYTES,
      );
      assert.isAtMost(PB_INTERACTIVE_RUNTIME_BYTES, 6 * 1024);
      assert.notMatch(
        PB_INTERACTIVE_RUNTIME_JS,
        /\b(?:new\s+Function\b|(?:eval|fetch|import)\s*\(|(?:XMLHttpRequest|WebSocket|EventSource|sendBeacon|localStorage|sessionStorage|indexedDB)\b|document\s*\.\s*cookie\b)|https?:\/\//u,
      );
    }),
  );
});

describe("declarative tabs", () => {
  it.effect("wires ARIA roles and switches panels on click and keyboard nav", () =>
    Effect.sync(() => {
      const root = mount(
        "<div data-pb-tabs>" +
          '<div><button data-pb-tab="a">A</button><button data-pb-tab="b">B</button><button data-pb-tab="c">C</button></div>' +
          '<div data-pb-panel="a">Panel A</div>' +
          '<div data-pb-panel="b" hidden>Panel B</div>' +
          '<div data-pb-panel="c" hidden>Panel C</div>' +
          "</div>",
      );
      initPbInteractive(root);
      const tabs = [...root.querySelectorAll<HTMLButtonElement>("[data-pb-tab]")];
      const panels = [...root.querySelectorAll<HTMLElement>("[data-pb-panel]")];
      assert.strictEqual(tabs[0]?.parentElement?.getAttribute("role"), "tablist");
      assert.strictEqual(tabs[0]?.getAttribute("role"), "tab");
      assert.strictEqual(tabs[0]?.getAttribute("aria-selected"), "true");
      assert.strictEqual(tabs[1]?.getAttribute("aria-selected"), "false");
      assert.strictEqual(tabs[0]?.getAttribute("aria-controls"), panels[0]?.id);
      assert.strictEqual(panels[0]?.getAttribute("aria-labelledby"), tabs[0]?.id);
      assert.isFalse(panels[0]?.hidden);
      assert.isTrue(panels[1]?.hidden);

      tabs[0]?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      assert.strictEqual(tabs[1]?.getAttribute("aria-selected"), "true");
      assert.isFalse(panels[1]?.hidden);
      assert.isTrue(panels[0]?.hidden);
      assert.strictEqual(document.activeElement, tabs[1]);

      tabs[1]?.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
      assert.strictEqual(tabs[2]?.getAttribute("aria-selected"), "true");
      assert.isFalse(panels[2]?.hidden);

      tabs[2]?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      assert.strictEqual(tabs[0]?.getAttribute("aria-selected"), "true");

      tabs[0]?.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      assert.strictEqual(tabs[2]?.getAttribute("aria-selected"), "true");

      tabs[2]?.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
      assert.strictEqual(tabs[0]?.getAttribute("aria-selected"), "true");

      tabs[1]?.click();
      assert.strictEqual(tabs[1]?.getAttribute("aria-selected"), "true");
      assert.isFalse(panels[1]?.hidden);
    }),
  );

  it.effect("keeps nav.css radio panel hiding scoped away from data-pb-tabs", () =>
    Effect.sync(() => {
      const navCss = readFileSync(
        join(import.meta.dirname, "..", "assets", "primitives", "nav.css"),
        "utf8",
      );
      const tabRules = [...navCss.matchAll(/^\s*:where\((.+)\)\s*\{([^}]+)\}\s*$/gmu)].map(
        ([, sel, body]) => ({
          sel: sel ?? "",
          body: (body ?? "").trim(),
        }),
      );
      const radioDisplayRules = tabRules.filter(
        (rule) =>
          rule.sel.includes('[data-slot="tab-panel"]') &&
          rule.body.includes("display:") &&
          !rule.sel.includes("[data-pb-tabs]"),
      );
      assert.deepStrictEqual(radioDisplayRules, []);
      assert.isTrue(
        tabRules.some(
          (rule) =>
            rule.sel === '[data-slot="tabs"][data-pb-tabs] > [data-slot="tab-panel"][hidden]' &&
            rule.body === "display: none;",
        ),
      );
      const root = mount(
        '<div id="pb" data-slot="tabs" data-pb-tabs>' +
          '<div data-slot="tab-list"><button data-pb-tab="a">A</button><button data-pb-tab="b">B</button></div>' +
          '<div data-slot="tab-panel" data-pb-panel="a">Panel A</div>' +
          '<div data-slot="tab-panel" data-pb-panel="b" hidden>Panel B</div>' +
          "</div>" +
          '<div id="css" data-slot="tabs">' +
          '<div data-slot="tab-list"><label data-slot="tab"><input type="radio" name="t" checked><span>1</span></label><label data-slot="tab"><input type="radio" name="t"><span>2</span></label></div>' +
          '<div data-slot="tab-panel">CSS A</div>' +
          '<div data-slot="tab-panel">CSS B</div>' +
          "</div>",
      );
      initPbInteractive(root);
      const tabs = [...root.querySelectorAll<HTMLButtonElement>("#pb [data-pb-tab]")];
      const panels = [...root.querySelectorAll<HTMLElement>("#pb [data-pb-panel]")];
      const cssPanels = [...root.querySelectorAll<HTMLElement>('#css [data-slot="tab-panel"]')];
      const hideRule = '[data-slot="tabs"]:not([data-pb-tabs]) > [data-slot="tab-panel"]';
      const pbHiddenRule = '[data-slot="tabs"][data-pb-tabs] > [data-slot="tab-panel"][hidden]';
      assert.isFalse(panels[0]!.matches(hideRule));
      assert.isFalse(panels[1]!.matches(hideRule));
      assert.isTrue(cssPanels[0]!.matches(hideRule));
      assert.isTrue(cssPanels[1]!.matches(hideRule));
      assert.isFalse(panels[0]!.matches(pbHiddenRule));
      assert.isTrue(panels[1]!.matches(pbHiddenRule));

      tabs[1]?.click();
      assert.isTrue(panels[0]?.hidden);
      assert.isFalse(panels[1]?.hidden);
      assert.isTrue(panels[0]!.matches(pbHiddenRule));
      assert.isFalse(panels[1]!.matches(pbHiddenRule));
    }),
  );
});

describe("declarative filters", () => {
  it.effect("filters items by text input, select, and toggle buttons inside matching group", () =>
    Effect.sync(() => {
      const root = mount(
        '<input data-pb-filter="models" type="search">' +
          '<select data-pb-filter="models"><option value="all">All</option><option value="open">Open</option><option value="closed">Closed</option></select>' +
          '<button data-pb-filter="models" data-pb-filter-value="all">All</button>' +
          '<button data-pb-filter="models" data-pb-filter-value="fast">Fast</button>' +
          '<button data-pb-filter="models" data-pb-filter-value="large">Large</button>' +
          '<ul data-pb-filter-group="models">' +
          '<li data-pb-item data-pb-tags="open fast">Alpha</li>' +
          '<li data-pb-item data-pb-tags="open large">Beta</li>' +
          '<li data-pb-item data-pb-tags="closed fast">Gamma</li>' +
          "</ul>" +
          '<div data-pb-filter-group="other"><p data-pb-item>Untouched</p></div>',
      );
      initPbInteractive(root);
      const items = [
        ...root.querySelectorAll<HTMLElement>('[data-pb-filter-group="models"] [data-pb-item]'),
      ];
      const other = root.querySelector<HTMLElement>(
        '[data-pb-filter-group="other"] [data-pb-item]',
      )!;
      const search = root.querySelector<HTMLInputElement>('input[data-pb-filter="models"]')!;
      const select = root.querySelector<HTMLSelectElement>('select[data-pb-filter="models"]')!;
      const fastBtn = root.querySelector<HTMLButtonElement>('button[data-pb-filter-value="fast"]')!;

      fastBtn.click();
      assert.strictEqual(fastBtn.getAttribute("aria-pressed"), "true");
      assert.deepStrictEqual(
        items.map((el) => el.hidden),
        [false, true, false],
      );

      select.value = "open";
      select.dispatchEvent(new Event("change", { bubbles: true }));
      assert.deepStrictEqual(
        items.map((el) => el.hidden),
        [false, true, true],
      );

      search.value = "alpha";
      search.dispatchEvent(new Event("input", { bubbles: true }));
      assert.deepStrictEqual(
        items.map((el) => el.hidden),
        [false, true, true],
      );

      search.value = "beta";
      search.dispatchEvent(new Event("input", { bubbles: true }));
      assert.deepStrictEqual(
        items.map((el) => el.hidden),
        [true, true, true],
      );

      fastBtn.click();
      assert.strictEqual(fastBtn.getAttribute("aria-pressed"), "false");
      search.value = "";
      search.dispatchEvent(new Event("input", { bubbles: true }));
      assert.deepStrictEqual(
        items.map((el) => el.hidden),
        [false, false, true],
      );
      assert.isFalse(other.hidden);
    }),
  );
});

describe("declarative bindings and safe expressions", () => {
  it.effect("formats bound outputs and evaluates arithmetic expressions without eval", () =>
    Effect.sync(() => {
      const root = mount(
        '<input data-pb-bind="price" value="100">' +
          '<input data-pb-bind="qty" value="3">' +
          '<select data-pb-bind="rate"><option value="0.1" selected>10%</option><option value="0.25">25%</option></select>' +
          '<span id="raw" data-pb-out="qty"></span>' +
          '<span id="num" data-pb-out="price" data-pb-format="number"></span>' +
          '<span id="cur" data-pb-out="price" data-pb-format="currency"></span>' +
          '<span id="pct" data-pb-out="rate" data-pb-format="percent"></span>' +
          '<span id="tot" data-pb-expr="price * qty * (1 + rate)" data-pb-format="currency"></span>' +
          '<span id="neg" data-pb-expr="-(qty - 5)"></span>' +
          '<span id="div0" data-pb-expr="price / 0"></span>' +
          '<span id="unsafe" data-pb-expr="eval(1)"></span>',
      );
      initPbInteractive(root);
      assert.strictEqual(root.querySelector("#raw")?.textContent, "3");
      assert.strictEqual(root.querySelector("#num")?.textContent, "100");
      assert.strictEqual(root.querySelector("#cur")?.textContent, "$100.00");
      assert.strictEqual(root.querySelector("#pct")?.textContent, "10%");
      assert.strictEqual(root.querySelector("#tot")?.textContent, "$330.00");
      assert.strictEqual(root.querySelector("#neg")?.textContent, "2");
      assert.strictEqual(root.querySelector("#div0")?.textContent, "—");
      assert.strictEqual(root.querySelector("#unsafe")?.textContent, "—");

      const price = root.querySelector<HTMLInputElement>('input[data-pb-bind="price"]')!;
      price.value = "200";
      price.dispatchEvent(new Event("input", { bubbles: true }));
      const rate = root.querySelector<HTMLSelectElement>('select[data-pb-bind="rate"]')!;
      rate.value = "0.25";
      rate.dispatchEvent(new Event("change", { bubbles: true }));
      assert.strictEqual(root.querySelector("#pct")?.textContent, "25%");
      assert.strictEqual(root.querySelector("#tot")?.textContent, "$750.00");
    }),
  );

  it.effect("drives both filtering and live bindings from a single input or select control", () =>
    Effect.sync(() => {
      const root = mount(
        '<input id="q" data-pb-filter="region" data-pb-bind="q" type="search">' +
          '<select id="reg" data-pb-filter="region" data-pb-bind="region">' +
          '<option value="all" selected>All</option>' +
          '<option value="north">North</option>' +
          '<option value="south">South</option>' +
          "</select>" +
          '<span id="out-q" data-pb-out="q"></span>' +
          '<span id="out-reg" data-pb-out="region"></span>' +
          '<ul data-pb-filter-group="region">' +
          '<li data-pb-item data-pb-tags="north">Alpha North</li>' +
          '<li data-pb-item data-pb-tags="south">Beta South</li>' +
          '<li data-pb-item data-pb-tags="north">Gamma North</li>' +
          "</ul>",
      );
      initPbInteractive(root);
      initPbInteractive(root);

      const q = root.querySelector<HTMLInputElement>("#q")!;
      const reg = root.querySelector<HTMLSelectElement>("#reg")!;
      const items = [...root.querySelectorAll<HTMLElement>("[data-pb-item]")];

      assert.strictEqual(root.querySelector("#out-reg")?.textContent, "all");

      reg.value = "north";
      reg.dispatchEvent(new Event("change", { bubbles: true }));
      assert.strictEqual(root.querySelector("#out-reg")?.textContent, "north");
      assert.deepStrictEqual(
        items.map((el) => el.hidden),
        [false, true, false],
      );

      q.value = "gamma";
      q.dispatchEvent(new Event("input", { bubbles: true }));
      assert.strictEqual(root.querySelector("#out-q")?.textContent, "gamma");
      assert.deepStrictEqual(
        items.map((el) => el.hidden),
        [true, true, false],
      );
    }),
  );
});

describe("declarative sortable tables", () => {
  it.effect(
    "sorts numeric and text columns, keeps blanks last, and stays idempotent on re-init",
    () =>
      Effect.sync(() => {
        const root = mount(
          "<table data-pb-sort>" +
            "<thead><tr><th>Name</th><th>Cost</th><th data-pb-sort-none>Notes</th></tr></thead>" +
            "<tbody>" +
            "<tr><td>Charlie</td><td>$1,200</td><td>c</td></tr>" +
            "<tr><td>Alpha</td><td>$50</td><td>a</td></tr>" +
            "<tr><td>Bravo</td><td></td><td>b</td></tr>" +
            "<tr><td>Delta</td><td>\u2212$10</td><td>d</td></tr>" +
            "</tbody></table>",
        );
        initPbInteractive(root);
        initPbInteractive(root);

        const headers = [...root.querySelectorAll<HTMLTableCellElement>("th")];
        assert.strictEqual(headers[0]?.getAttribute("aria-sort"), "none");
        assert.isNull(headers[2]?.querySelector("button"));
        assert.strictEqual(headers[0]?.querySelectorAll("button").length, 1);

        const costBtn = headers[1]?.querySelector<HTMLButtonElement>("button");
        assert.isNotNull(costBtn);
        costBtn?.click();
        assert.strictEqual(headers[1]?.getAttribute("aria-sort"), "ascending");
        const names = () =>
          [...root.querySelectorAll<HTMLTableRowElement>("tbody tr")].map(
            (tr) => tr.cells[0]?.textContent,
          );
        assert.deepStrictEqual(names(), ["Delta", "Alpha", "Charlie", "Bravo"]);

        costBtn?.click();
        assert.strictEqual(headers[1]?.getAttribute("aria-sort"), "descending");
        assert.deepStrictEqual(names(), ["Charlie", "Alpha", "Delta", "Bravo"]);

        const nameBtn = headers[0]?.querySelector<HTMLButtonElement>("button");
        assert.isNotNull(nameBtn);
        nameBtn?.click();
        assert.strictEqual(headers[1]?.getAttribute("aria-sort"), "none");
        assert.strictEqual(headers[0]?.getAttribute("aria-sort"), "ascending");
        assert.deepStrictEqual(names(), ["Alpha", "Bravo", "Charlie", "Delta"]);
      }),
  );
});
