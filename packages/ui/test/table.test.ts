import { existsSync } from "node:fs";
import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { chromium } from "playwright-core";
import { bundle } from "../src/bundler.ts";
import { SUPPORTED_PAIRINGS } from "../src/contract.ts";

const table = `<table><thead><tr><th>Plan</th><th data-align="end">USD</th></tr></thead>
<tbody><tr><th>Flex</th><td data-align="end">120</td></tr></tbody></table>`;

it.effect(
  "keeps table rules, hover and alignment after the pack and layout cascade",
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
      for (const meta of [
        ...SUPPORTED_PAIRINGS.map((p) => `pack=${p.pack} archetype=${p.archetype}`),
        "theme=warm-editorial",
      ]) {
        const html = (body: string) =>
          bundle(
            `<!doctype html><html><head><meta name="pressbed-ui" content="1 ${meta}"></head><body><main>${body}</main></body></html>`,
          )[0];
        const slots = table.replace("<table>", '<table data-slot="table">');
        yield* Effect.promise(() =>
          page.setContent(html(table + slots + `<div data-slot="table-wrap">${slots}</div>`)),
        );
        if (meta.includes("archetype=article")) {
          const widths = yield* Effect.promise(() =>
            page.locator("main > *").evaluateAll((els) => els.map((el) => el.clientWidth)),
          );
          assert.isAbove(widths[2]!, widths[0]!, meta);
        }
        for (const row of yield* Effect.promise(() => page.locator("tbody tr").all())) {
          yield* Effect.promise(() => row.hover());
          const styles = yield* Effect.promise(() =>
            row.evaluate((tr) => {
              const header = getComputedStyle(tr.closest("table")!.querySelector("thead th")!);
              const label = getComputedStyle(tr.children[0]!);
              const value = getComputedStyle(tr.children[1]!);
              return {
                rules: [header, label, value].map((s) => s.borderBottomStyle + s.borderBottomWidth),
                distinct: header.borderBottomColor !== value.borderBottomColor,
                alignment: [label.textAlign, value.textAlign],
                hover: value.backgroundColor,
                inset: label.paddingInlineStart,
                wrapped: Boolean(tr.closest('[data-slot="table-wrap"]')),
              };
            }),
          );
          assert.deepStrictEqual(styles.rules, ["solid1px", "solid1px", "solid1px"], meta);
          assert.isTrue(styles.distinct, meta);
          assert.deepStrictEqual(styles.alignment, ["start", "end"], meta);
          assert.notEqual(styles.hover, "rgba(0, 0, 0, 0)", meta);
          assert.equal(styles.inset === "0px", !styles.wrapped, meta);
        }
      }
    }),
  30000,
);
