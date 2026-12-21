/** Wave 1: t3-embed host token bridge and lint's generated-CSS-only skip. */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { bundle } from "../src/bundler.ts";
import { lint } from "../src/lint.ts";

const STYLE_RE = /<style id="tp-ui"[^>]*>([\s\S]*?)<\/style>/u;

const styleCss = (html: string): string => {
  const match = STYLE_RE.exec(html);
  const css = match?.[1] ?? "";
  assert.isAbove(css.length, 0, "expected a Pigment style block");
  return css;
};

const tokensLayer = (css: string): string => {
  const start = css.indexOf("@layer tp.tokens{");
  const end = css.indexOf("@layer tp.density", start);
  assert.isAbove(start, -1, "expected a tp.tokens layer");
  assert.isAbove(end, start, "expected a tp.density layer after tp.tokens");
  return css.slice(start, end);
};

const page = (extra = ""): string =>
  '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  `<meta name="pressbed-ui" content="1">${extra}<title>x</title></head>` +
  '<body><main><div data-slot="stat-strip"><div data-slot="stat"></div></div>' +
  '<aside data-ui-theme="nord"><p>North</p></aside></main></body></html>';

describe("t3-embed token bridge", () => {
  it.effect("leaves host shadcn tokens alone and aliases Pigment-only roles", () =>
    Effect.sync(() => {
      const [out, meta] = bundle(page(), "t3-embed");
      assert.strictEqual(meta.target, "t3-embed");
      const css = styleCss(out);
      const tokens = tokensLayer(css);
      assert.notInclude(out, '<meta name="theme-color"');
      assert.notInclude(tokens, ":root{");
      assert.notInclude(tokens, "color-scheme:");
      for (const declaration of [
        ":where(body){",
        "--heading:var(--foreground)",
        "--text:var(--foreground)",
        "--surface:var(--muted)",
        "--code-background:var(--muted)",
        "--code-foreground:var(--foreground)",
        "--border-subtle:color-mix(in oklab,var(--border) 50%,var(--background))",
        "--border-strong:var(--border)",
        "--primary-ink:var(--primary)",
        "--primary-edge:var(--primary)",
        "--accent-surface:color-mix(in oklab,var(--background) 88%,var(--accent))",
        "--accent-border:color-mix(in oklab,var(--border) 60%,var(--accent))",
        "--destructive-surface:color-mix(in oklab,var(--background) 88%,var(--destructive))",
        "--warning:var(--chart-4,var(--primary))",
        "--warning-surface:color-mix(in oklab,var(--background) 88%,var(--warning))",
        "--success:var(--chart-2,var(--primary))",
        "--success-surface:color-mix(in oklab,var(--background) 88%,var(--success))",
        "--info:var(--chart-1,var(--primary))",
        "--info-surface:color-mix(in oklab,var(--background) 88%,var(--info))",
        "--line:solid",
      ]) {
        assert.include(tokens, declaration);
      }
      assert.include(tokens, ":where(body),[data-ui-theme]{--primary-hover:");
      assert.notInclude(tokens, ":root,[data-ui-theme]{--primary-hover:");
    }),
  );

  it.effect("keeps typography, density, slots, and nested theme islands", () =>
    Effect.sync(() => {
      const [out] = bundle(page(), "t3-embed");
      const css = styleCss(out);
      const tokens = tokensLayer(css);
      assert.include(css, "@layer tp.density{");
      assert.include(css, "--tap:32px");
      assert.include(css, "@layer tp.base{");
      assert.include(css, "--font-serif:");
      assert.include(css, ':where([data-slot="stat-strip"])');
      assert.include(out, '<div data-slot="stat-strip">');
      assert.include(tokens, ':where(:not(:root))[data-ui-theme="nord"]{');
      assert.include(tokens, "--background:");
    }),
  );

  it.effect("keeps standalone root tokens and theme-color metadata", () =>
    Effect.sync(() => {
      const [out] = bundle(page(), "standalone");
      assert.include(out, ":root{color-scheme:light dark;--background:");
      assert.include(out, '<meta name="theme-color" media="(prefers-color-scheme: light)"');
      assert.notInclude(out, ":where(body){--heading:var(--foreground)");
    }),
  );

  it.effect(
    "bridges host-derived sequential and diverging ramps for t3-embed charts without overriding host chart colors",
    () =>
      Effect.sync(() => {
        const chartPage = page('<meta name="pressbed-ui" content="1 viz=okabe-ito">').replace(
          '<meta name="pressbed-ui" content="1">',
          "",
        );
        const [out] = bundle(chartPage, "t3-embed");
        const tokens = tokensLayer(styleCss(out));
        assert.include(tokens, "--seq-1:color-mix(in oklab,var(--background) 82%,var(--chart-1))");
        assert.include(tokens, "--seq-5:var(--chart-1)");
        assert.include(tokens, "--div-3:var(--muted)");
        assert.include(tokens, "--div-5:var(--chart-2)");
        assert.notInclude(tokens, ":root{");
        assert.notInclude(tokens, ":where(body){--chart-1:");
      }),
  );
});

describe("lint generated CSS skipping", () => {
  it.effect("still reports authored violations on generated theme pages", () =>
    Effect.sync(() => {
      for (const name of ["pressbed-theme", "tailplan-theme"]) {
        const html = [
          '<!doctype html><html lang="en"><head>',
          '<meta name="pressbed-ui" content="1">',
          `<meta name="${name}" content="{}">`,
          "<style>@media (max-width: 640px){p{white-space:nowrap;text-overflow:ellipsis}}</style>",
          "</head><body>",
          '<div data-slot="buttn">x</div>',
          '<svg role="img"><path/><path/><path/></svg>',
          "</body></html>",
        ].join("\n");
        assert.deepStrictEqual(
          lint(html).map((item) => ({ code: item.code, line: item.line })),
          [
            { code: "ui-unknown-slot", line: 6 },
            { code: "ui-breakpoint", line: 4 },
            { code: "ui-nowrap-ellipsis", line: 4 },
            { code: "ui-chart-unlinked", line: 7 },
            { code: "ui-chart-no-label", line: 7 },
            { code: "ui-chart-unscaled", line: 7 },
          ],
          name,
        );
      }
    }),
  );

  it.effect("skips generated head style by signature even after an authored style", () =>
    Effect.sync(() => {
      const generated =
        "@layer tp.reset,tp.tokens,tp.density,tp.base,tp.primitives,tp.blocks,tp.wireframes;" +
        "@layer tp.tokens{:root{color-scheme:light}}" +
        "@layer tp.blocks { @media screen and (max-width: 640px){body{margin:0}} }";
      const html = [
        '<!doctype html><html lang="en"><head>',
        '<meta name="pressbed-ui" content="1">',
        '<meta name="tailplan-theme" content="{}">',
        "<style>:root { color-scheme: light dark; } @media (max-width: 640px){p{white-space:nowrap;text-overflow:ellipsis}}</style>",
        `<style>${generated}</style>`,
        "</head><body>",
        '<div data-slot="buttn">x</div>',
        '<svg role="img"><path/><path/><path/></svg>',
        "</body></html>",
      ].join("\n");
      assert.deepStrictEqual(
        lint(html).map((item) => ({ code: item.code, line: item.line })),
        [
          { code: "ui-unknown-slot", line: 7 },
          { code: "ui-breakpoint", line: 4 },
          { code: "ui-nowrap-ellipsis", line: 4 },
          { code: "ui-chart-unlinked", line: 8 },
          { code: "ui-chart-no-label", line: 8 },
          { code: "ui-chart-unscaled", line: 8 },
        ],
      );
    }),
  );

  it.effect("skips style blocks marked as generated themes", () =>
    Effect.sync(() => {
      const html = [
        '<!doctype html><html lang="en"><head>',
        '<meta name="pressbed-ui" content="1">',
        "<style data-pressbed-theme>@media (max-width: 640px){p{color:red}}</style>",
        "<style data-tailplan-theme>:root { color-scheme: dark; } @media (max-width: 640px){p{color:red}}</style>",
        "<style>@media (max-width: 640px){p{margin:0}}</style>",
        '</head><body><div data-slot="buttn">x</div></body></html>',
      ].join("\n");
      assert.deepStrictEqual(
        lint(html).map((item) => ({ code: item.code, line: item.line })),
        [
          { code: "ui-unknown-slot", line: 6 },
          { code: "ui-breakpoint", line: 5 },
        ],
      );
    }),
  );

  it.effect(
    "skips the legacy generated head style without hiding authored color-scheme styles",
    () =>
      Effect.sync(() => {
        const legacy =
          ":root { color-scheme: light dark; --font-heading: serif; --font-body: sans-serif; }\n" +
          ".table-cell-label { display: none; }\n" +
          "@media screen and (max-width: 640px){p{color:red}}";
        const cleanLegacy =
          '<html><head><meta name="pressbed-theme" content="{}">' +
          `<style>${legacy}</style>` +
          "</head><body><p>x</p></body></html>";
        assert.deepStrictEqual(lint(cleanLegacy), []);

        const authoredBeforeLegacy = [
          '<html><head><meta name="tailplan-theme" content="{}">',
          "<style>:root { color-scheme: light dark; } @media (max-width: 640px){p{color:red}}</style>",
          `<style>${legacy}</style>`,
          "</head><body><p>x</p></body></html>",
        ].join("\n");
        assert.deepStrictEqual(
          lint(authoredBeforeLegacy).map((item) => ({ code: item.code, line: item.line })),
          [{ code: "ui-breakpoint", line: 2 }],
        );
      }),
  );

  it.effect("reports the canonical breakpoint fix", () =>
    Effect.sync(() => {
      const issues = lint(
        "<html><head><style>@media (max-width: 640px){p{margin:0}}</style></head><body></body></html>",
      );
      assert.strictEqual(issues.length, 1);
      assert.strictEqual(issues[0]?.code, "ui-breakpoint");
      assert.strictEqual(issues[0]?.fix, "Use 480px, 700px, or 1024px (or a @container query).");
    }),
  );
});
