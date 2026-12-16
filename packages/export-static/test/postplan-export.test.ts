import { assert, describe, it } from "@effect/vitest";
import { validateHtmlDetailed } from "@pressbed/core/html-validator";
import { scanPages } from "@pressbed/public-share/scanner";
import { Effect, Result } from "effect";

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

  it("refuses an artifact whose files are not a page", () => {
    const result = buildPostplanHtml({ title: "T", files: [file("a.png", "x")], docs: [] });
    assert.isTrue(Result.isFailure(result));
  });
});
