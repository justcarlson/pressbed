import { assert, describe, it } from "@effect/vitest";
import { validateHtmlDetailed } from "@pressbed/core/html-validator";
import { scanPages } from "@pressbed/public-share/scanner";
import { Effect, Result } from "effect";

import { inlineCss, newCssBudget } from "../src/html-edit.ts";
import { buildPostplanHtml } from "../src/postplan-export.ts";
import type { ExportInput } from "../src/site-export.ts";

const enc = new TextEncoder();
const file = (path: string, body: string) => ({ path, bytes: enc.encode(body) });

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Roadmap</title>
<base href="/c/lease-token/">
<script src="/_/rt.js"></script>
<script src="/_/shot.js"></script>
<link rel="stylesheet" href="app.css">
<link rel="icon" href="favicon.ico">
<link rel="stylesheet" href="https://cdn.example.net/x.css">
</head><body><h1>Roadmap</h1><p>From {{SOURCE}}</p>
<img src="logo.png" alt="logo">
<script src="app.js"></script>
<script src="https://cdn.example.net/lib.js"></script>
</body></html>`;

/** `count` stylesheets that each import every other one: a cycle-safe walk still takes `count!` paths. */
const allToAll = (count: number): ExportInput => {
  const names = Array.from({ length: count }, (_, i) => `s${i}.css`);
  const sheets = names.map((name, i) =>
    file(
      name,
      names
        .filter((other) => other !== name)
        .map((other) => `@import "${other}";`)
        .join("") + `.c${i}{color:#${String(i).repeat(3)}}`,
    ),
  );
  return {
    title: "Graph",
    files: [
      file(
        "index.html",
        `<!doctype html><html lang="en"><head><title>g</title><link rel="stylesheet" href="s0.css"></head><body><p>x</p></body></html>`,
      ),
      ...sheets,
    ],
    docs: [],
  };
};

const base: ExportInput = {
  title: "Roadmap",
  files: [
    file("index.html", PAGE),
    file("app.css", "h1{color:#123}"),
    file("app.js", "document.title += '!'; // </script> in a comment"),
    file("logo.png", "PNGDATA"),
    file("_comments/t1.json", '{"text":"reviewer secret"}'),
    file("_chats/c1.jsonl", '{"text":"chat secret"}'),
    file("users/me/notes.md", "user secret"),
    file("_snapshot/v1/index.html", "<p>snapshot secret</p>"),
  ],
  docs: [
    { path: "notes.md", body: "public note" },
    { path: "_hidden.md", body: "hidden doc secret" },
  ],
};

const build = (input: ExportInput): string => {
  const result = buildPostplanHtml(input);
  assert.isTrue(Result.isSuccess(result), Result.isFailure(result) ? result.failure.reason : "");
  return Result.isSuccess(result) ? result.success : "";
};

const publicScan = (html: string) =>
  Effect.result(scanPages({ "index.html": html }, { mode: "public" }));

describe("postplan export", () => {
  it("makes one standalone page with nothing external", () => {
    const html = build(base);
    assert.notInclude(html, "<base");
    assert.notInclude(html, "rt.js");
    assert.notInclude(html, "shot.js");
    assert.notInclude(html, "{{SOURCE}}");
    assert.notInclude(html, "cdn.example.net");
    assert.notMatch(html, /<script[^>]*\ssrc=/u);
    assert.notMatch(html, /<link[^>]*\shref=/u);
    assert.include(html, "h1{color:#123}");
    assert.include(html, "document.title += '!'");
    assert.include(html, "data:image/png;base64,");
    assert.include(html, "window.CANVI_STATIC=");
    assert.include(html, "public note");
  });

  it("carries no comment, chat, user note, snapshot or private doc", () => {
    const html = build(base);
    for (const secret of [
      "reviewer secret",
      "chat secret",
      "user secret",
      "snapshot secret",
      "hidden doc secret",
    ]) {
      assert.notInclude(html, secret);
    }
  });

  it.effect("passes the HTML validator and the public-share scan", () =>
    Effect.gen(function* () {
      const html = build(base);
      const verdict = validateHtmlDetailed(html);
      assert.deepStrictEqual(verdict.errors, []);
      assert.isTrue(verdict.ok);
      const scan = yield* publicScan(html);
      assert.isTrue(Result.isSuccess(scan), Result.isFailure(scan) ? String(scan.failure) : "");
    }),
  );

  it.effect("also passes for an artifact with no page, through the reader", () =>
    Effect.gen(function* () {
      const html = build({ title: "Docs", files: [], docs: [{ path: "a.md", body: "# A" }] });
      assert.isTrue(validateHtmlDetailed(html).ok);
      assert.isTrue(Result.isSuccess(yield* publicScan(html)));
    }),
  );

  it.effect("is blocked by the public scan when user content holds a credential", () =>
    Effect.gen(function* () {
      const leaked = {
        ...base,
        files: [
          file("index.html", "<!doctype html><title>t</title><p>key AKIAIOSFODNN7EXAMPLE</p>"),
        ],
      };
      const scan = yield* publicScan(build(leaked));
      assert.isTrue(Result.isFailure(scan));
    }),
  );

  it.effect("is blocked by the public scan when user content holds a tailnet URL", () =>
    Effect.gen(function* () {
      const leaked = {
        ...base,
        docs: [{ path: "n.md", body: "see https://example-host.tail1234.ts.net/doc" }],
      };
      const scan = yield* publicScan(build(leaked));
      assert.isTrue(Result.isFailure(scan));
    }),
  );

  it("flattens @import and url() inside a stylesheet, resolved against its folder", () => {
    const html = build({
      title: "T",
      docs: [],
      files: [
        file(
          "index.html",
          '<!doctype html><title>t</title><link rel="stylesheet" href="styles/app.css"><style>@import "styles/tokens.css"; i{background:url(img/bg.png)}</style><p>x</p>',
        ),
        file(
          "styles/app.css",
          '@import "./tokens.css";\n@import url("./loop.css");\nbody{background:url("../img/bg.png")}\n@font-face{font-family:F;src:url(../fonts/f.woff2)}\nb{background:url("https://cdn.example.net/x.png")}',
        ),
        file("styles/tokens.css", ":root{--ink:#123}\n@import 'app.css';"),
        file("styles/loop.css", '@import "app.css";\nem{color:red}'),
        file("img/bg.png", "PNGDATA"),
        file("fonts/f.woff2", "FONTDATA"),
      ],
    });
    assert.include(html, ":root{--ink:#123}");
    assert.include(html, "em{color:red}");
    assert.notInclude(html, "@import");
    assert.notInclude(html, "cdn.example.net");
    assert.notMatch(html, /url\("(?!data:|"\))/u);
    assert.include(html, "data:image/png;base64,");
    assert.include(html, "data:font/woff2;base64,");
    assert.strictEqual(html.split("--ink:#123").length, 3);
  });

  it("exports the configured entry page, not a helper page or index.html", () => {
    const files = [
      file("a-helper.html", "<!doctype html><title>h</title><p>HELPER</p>"),
      file("app.html", "<!doctype html><title>a</title><p>APP</p>"),
      file("index.html", "<!doctype html><title>i</title><p>INDEX</p>"),
    ];
    const withEntry = build({ title: "T", docs: [], files, entry: "app.html" });
    assert.include(withEntry, "APP");
    assert.notInclude(withEntry, "HELPER");
    const withoutHome = build({
      title: "T",
      docs: [],
      files: files.slice(0, 2),
      entry: "app.html",
    });
    assert.include(withoutHome, "APP");
    assert.notInclude(withoutHome, "HELPER");
    assert.include(build({ title: "T", docs: [], files }), "INDEX");
    assert.include(build({ title: "T", docs: [], files, entry: "missing.html" }), "INDEX");
  });

  it("stops an all-to-all @import graph before its paths multiply", () => {
    // Ten sheets that import each other have about 10! ways through; a flatten that follows each
    // one would run for minutes and fill memory. The page gets one fixed budget instead.
    const started = performance.now();
    const result = buildPostplanHtml(allToAll(10));
    const elapsed = performance.now() - started;
    assert.isTrue(Result.isFailure(result));
    assert.include(Result.isFailure(result) ? result.failure.reason : "", "import too much");
    assert.isBelow(elapsed, 100);
  });

  it("flattens a small import graph, cycles included", () => {
    const result = buildPostplanHtml(allToAll(3));
    assert.isTrue(Result.isSuccess(result));
    if (Result.isSuccess(result)) {
      for (const name of ["c0", "c1", "c2"]) {
        assert.include(result.success, `.${name}{`);
      }
      assert.notInclude(result.success, "@import");
    }
  });

  it("stops encoding images once the stylesheet budget is spent", () => {
    // A 1 MiB image used by 5000 rules would be 5000 base64 copies. Each copy is charged before it
    // is built, so the walk stops at the second one and the page is refused.
    const files = new Map([["big.png", new Uint8Array(1024 * 1024)]]);
    const budget = newCssBudget();
    const started = performance.now();
    const out = inlineCss(
      "a{background:url(big.png)}".repeat(5000),
      "a.css",
      files,
      undefined,
      budget,
    );
    const elapsed = performance.now() - started;
    assert.isTrue(budget.exceeded);
    assert.isBelow(out.length, 4 * 1024 * 1024, "no more than the budget is encoded");
    assert.isBelow(elapsed, 500);
  });

  it("refuses a page whose repeated images pass the budget", () => {
    const rules = "a{background:url(big.png)}".repeat(5000);
    const files = [
      file("index.html", `<!doctype html><title>g</title><style>${rules}</style><p>x</p>`),
      { path: "big.png", bytes: new Uint8Array(1024 * 1024) },
    ];
    const result = buildPostplanHtml({ title: "T", files, docs: [] });
    assert.isTrue(Result.isFailure(result));
    assert.include(Result.isFailure(result) ? result.failure.reason : "", "import too much");
  });

  it("caps the bytes that one page gathers from its stylesheets", () => {
    const big = "a".repeat(600 * 1024);
    const files = [
      file(
        "index.html",
        `<!doctype html><title>g</title><link rel="stylesheet" href="a.css"><link rel="stylesheet" href="a.css">` +
          `<link rel="stylesheet" href="a.css"><link rel="stylesheet" href="a.css"><p>x</p>`,
      ),
      file("a.css", `/*${big}*/`),
    ];
    assert.isTrue(Result.isFailure(buildPostplanHtml({ title: "T", files, docs: [] })));
  });

  it("refuses an artifact whose files are not a page", () => {
    const result = buildPostplanHtml({ title: "T", files: [file("a.png", "x")], docs: [] });
    assert.isTrue(Result.isFailure(result));
  });
});
