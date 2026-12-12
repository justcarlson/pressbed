/**
 * Safety invariants of the draft HTML validator and rewriters, over generated documents.
 *
 * The contract: an external script or a `javascript:` / `vbscript:` URL fails validation; a frame
 * or object that could load `data:text/html` fails; inline script and `on*` handlers set
 * `hasScripts`, which switches the draft CSP to `'unsafe-inline'` only for that draft. The
 * rewriters run on accepted drafts and on untrusted titles, URLs and tokens, so their output must
 * stay accepted and script-free. Any fuzz input must return a verdict, never throw.
 */
import { assert, describe, it } from "@effect/vitest";
import * as fc from "fast-check";
import { draftContentSecurityPolicy, validateHtmlDetailed } from "../src/html-validator.ts";
import {
  addViewToken,
  addViewTokens,
  chromeBarHtml,
  injectChromeBar,
  makeLinksOpenable,
  previewDocument,
} from "../src/html-rewriters.ts";

const RUNS = 150;
const SEED = 20261209;
const run = <T>(arb: fc.Arbitrary<T>, seed: number) => fc.sample(arb, { numRuns: RUNS, seed });

// --- Generators --------------------------------------------------------------------------------

const escapeText = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const wordArb = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9 .,!?-]{0,15}$/);
const textArb = fc.string({ maxLength: 24 }).map(escapeText);
const safeHrefArb = fc.constantFrom(
  "https://example.test/a",
  "page.html",
  "sub/page.html?q=1#top",
  "#section",
  "/abs",
  "mailto:a@example.test",
);
const containerArb = fc.constantFrom("div", "section", "p", "span", "em", "strong", "li", "b");

/** A well-formed tree of safe elements with escaped text. Children are a list of HTML strings. */
const safeTree = (child: fc.Arbitrary<string>): fc.Arbitrary<string> =>
  fc.letrec<{ node: string }>((tie) => ({
    node: fc.oneof(
      { depthSize: "small", withCrossShrink: true },
      textArb,
      fc.tuple(safeHrefArb, wordArb).map(([href, word]) => `<a href="${href}">${word}</a>`),
      child,
      fc
        .tuple(containerArb, fc.array(tie("node"), { maxLength: 4 }))
        .map(([tag, kids]) => `<${tag}>${kids.join("")}</${tag}>`),
    ),
  })).node;

const page = (title: string, body: string): string =>
  '<!doctype html><html><head><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width, initial-scale=1">' +
  `<title>${escapeText(title)}</title></head><body>${body}</body></html>`;

const safeBodyArb = safeTree(textArb);
const safePageArb = fc.tuple(wordArb, safeBodyArb).map(([title, body]) => page(title, body));

/** Put `payload` somewhere inside a safe body. */
const withPayload = (payload: fc.Arbitrary<string>): fc.Arbitrary<string> =>
  fc
    .tuple(safeBodyArb, payload, safeBodyArb)
    .map(([before, bad, after]) => page("t", `${before}<div>${bad}</div>${after}`));

const randomCase = (word: string): fc.Arbitrary<string> =>
  fc
    .array(fc.boolean(), { minLength: word.length, maxLength: word.length })
    .map((flags) => [...word].map((ch, i) => (flags[i] ? ch.toUpperCase() : ch)).join(""));

/** `javascript:` or `vbscript:` with mixed case, leading space or control bytes, or an entity. */
const unsafeUrlArb = fc
  .tuple(
    fc.constantFrom("javascript", "vbscript"),
    fc.constantFrom("", " ", "\t", "\u0001", "\n "),
    fc.boolean(),
  )
  .chain(([scheme, lead, entity]) =>
    randomCase(scheme).map((cased) => {
      const first = cased.charCodeAt(0);
      const head = entity ? `&#${first};${cased.slice(1)}` : cased;
      return `${lead}${head}:alert(1)`;
    }),
  );

const quote = (value: string) => `"${value.replaceAll('"', "&quot;")}"`;

const EVENTS = [
  "onclick",
  "onerror",
  "onload",
  "onmouseover",
  "onfocus",
  "ontoggle",
  "onanimationstart",
  "onpointerdown",
];

// --- Properties --------------------------------------------------------------------------------

describe("validator never throws", () => {
  it("returns a verdict for arbitrary strings, soups and non-strings", () => {
    const soup = fc
      .array(
        fc.oneof(
          fc.constantFrom(
            "<script>",
            "</script>",
            "<!--",
            "-->",
            "<![CDATA[",
            "<svg>",
            "<math>",
            "<noscript>",
            "<template>",
            "<style>",
            "<textarea>",
            "<a href=",
            '"',
            "'",
            "&#",
            "<select>",
            "<plaintext>",
          ),
          fc.string({ maxLength: 8 }),
        ),
        { maxLength: 24 },
      )
      .map((parts) => parts.join(""));
    for (const doc of [...run(fc.string({ maxLength: 200 }), SEED), ...run(soup, SEED + 1)]) {
      const result = validateHtmlDetailed(doc);
      assert.isBoolean(result.ok);
      assert.strictEqual(result.ok, result.errors.length === 0);
      assert.deepStrictEqual(validateHtmlDetailed(doc), result, "deterministic");
    }
    for (const value of [null, undefined, 1, {}, [], "", "   "]) {
      assert.isFalse(validateHtmlDetailed(value).ok);
    }
  });
});

describe("validator accepts safe pages", () => {
  it("passes every safe tree with no errors, no scripts and the escaped title", () => {
    for (const [title, body] of run(fc.tuple(wordArb, safeBodyArb), SEED + 2)) {
      const result = validateHtmlDetailed(page(title, body));
      assert.deepStrictEqual(result.errors, [], body);
      assert.isTrue(result.ok);
      assert.isFalse(result.hasScripts);
      assert.strictEqual(result.title, title.trim().replace(/\s+/g, " "));
    }
  });
});

describe("validator catches script vectors anywhere in the tree", () => {
  it("rejects a javascript: or vbscript: URL in href, src or action", () => {
    const arb = withPayload(
      fc
        .tuple(
          unsafeUrlArb,
          fc.constantFrom(
            (url: string) => `<a href=${quote(url)}>x</a>`,
            (url: string) => `<img alt="" src=${quote(url)}>`,
            (url: string) => `<area alt="" href=${quote(url)}>`,
            (url: string) => `<form action=${quote(url)}></form>`,
          ),
        )
        .map(([url, wrap]) => wrap(url)),
    );
    for (const doc of run(arb, SEED + 3)) {
      assert.isFalse(validateHtmlDetailed(doc).ok, doc);
    }
  });

  it("rejects any external script source", () => {
    const arb = withPayload(
      fc
        .constantFrom("x.js", "https://cdn.example.test/a.js", "//evil.test/a.js", "data:,1")
        .map((src) => `<script src=${quote(src)}></script>`),
    );
    for (const doc of run(arb, SEED + 4)) {
      const result = validateHtmlDetailed(doc);
      assert.isFalse(result.ok, doc);
    }
  });

  it("rejects frames and objects that could load data:text/html", () => {
    const arb = withPayload(
      fc
        .tuple(
          fc.constantFrom(
            (url: string) => `<iframe src=${quote(url)}></iframe>`,
            (url: string) => `<object data=${quote(url)}></object>`,
            (url: string) => `<embed src=${quote(url)}>`,
            (url: string) => `<frame src=${quote(url)}>`,
          ),
          randomCase("data:text/html"),
        )
        .map(([wrap, scheme]) => wrap(`${scheme},<script>alert(1)</script>`)),
    );
    for (const doc of run(arb, SEED + 5)) {
      assert.isFalse(validateHtmlDetailed(doc).ok, doc);
    }
  });

  it("flags inline script and on* handlers so the draft CSP must opt in", () => {
    const inline = fc.oneof(
      fc.constant("<script>alert(1)</script>"),
      fc
        .tuple(fc.constantFrom(...EVENTS), fc.constantFrom("div", "img", "details", "svg"))
        .chain(([event, tag]) =>
          randomCase(event).map((name) => `<${tag} ${name}="alert(1)"></${tag}>`),
        ),
    );
    for (const doc of run(withPayload(inline), SEED + 6)) {
      const result = validateHtmlDetailed(doc);
      assert.isTrue(!result.ok || result.hasScripts, doc);
    }
    const strict = draftContentSecurityPolicy(false);
    assert.include(strict, "script-src 'none'");
    assert.include(strict, "script-src-attr 'none'");
  });
});

describe("rewriters keep safe pages safe", () => {
  const verdict = (doc: string) => {
    const result = validateHtmlDetailed(doc);
    return { ok: result.ok, hasScripts: result.hasScripts, errors: result.errors };
  };
  const clean = { ok: true, hasScripts: false, errors: [] };
  const hostileArb = fc.oneof(
    fc.string({ maxLength: 40 }),
    fc.constantFrom(
      '"><script>alert(1)</script>',
      "' onmouseover='alert(1)",
      "javascript:alert(1)",
      "</title><script>alert(1)</script>",
      "<img src=x onerror=alert(1)>",
    ),
  );

  it("makeLinksOpenable is idempotent and stays clean", () => {
    for (const doc of run(safePageArb, SEED + 7)) {
      const once = makeLinksOpenable(doc);
      assert.strictEqual(makeLinksOpenable(once), once);
      assert.deepStrictEqual(verdict(once), clean, once);
    }
  });

  it("addViewTokens stays clean for any token text", () => {
    for (const [doc, token] of run(fc.tuple(safePageArb, hostileArb), SEED + 8)) {
      const out = addViewTokens(doc, token);
      assert.deepStrictEqual(verdict(out), clean, out);
    }
  });

  it("addViewToken never returns a URL with a scheme or an absolute path", () => {
    const hrefArb = fc.oneof(fc.string({ maxLength: 30 }), unsafeUrlArb, safeHrefArb);
    for (const [href, token] of run(fc.tuple(hrefArb, wordArb), SEED + 9)) {
      const out = addViewToken(href, token) ?? "relative";
      assert.notMatch(out, /^[a-zA-Z][a-zA-Z0-9+.-]*:/, href);
      assert.notMatch(out, /^[/\\#?]/, href);
    }
  });

  it("the chrome bar and preview tags stay clean for hostile titles and URLs", () => {
    const arb = fc.tuple(safePageArb, hostileArb, hostileArb, hostileArb, fc.boolean());
    for (const [doc, title, url, id, manage] of run(arb, SEED + 10)) {
      const bar = chromeBarHtml({
        base: "https://pressbed.example.test",
        manage,
        draftId: id,
        title,
        version: 3,
        returnPath: url,
        shareUrl: url,
        element: "pressbed-bar",
      });
      const injected = injectChromeBar(doc, bar);
      assert.isDefined(injected);
      assert.deepStrictEqual(verdict(injected ?? ""), clean, injected);
      const preview = previewDocument(doc, title, url, url);
      assert.deepStrictEqual(verdict(preview), clean, preview);
    }
  });
});
