import { assert, describe, it } from "@effect/vitest";
import { draftContentSecurityPolicy, validateHtmlDetailed } from "../src/html-validator.ts";
import {
  analyzeDocumentToc,
  chromeBarHtml,
  injectDocumentChromeAndToc,
  standaloneTocHtml,
  tocShouldRender,
} from "../src/html-rewriters.ts";

const BAR_INPUT = {
  base: "https://pressbed.example.test",
  manage: true,
  draftId: "draft-123",
  title: "Q4 Architecture Report",
  version: 2,
  returnPath: "/d/draft-123",
  shareUrl: "https://pressbed.example.test/d/draft-123/share",
} as const;

describe("TOC outline extraction and deterministic ID splicing", () => {
  it("extracts h2/h3 hierarchy, reuses enclosing section ids, and deduplicates slugs", () => {
    const doc = [
      "<!doctype html><html><head><title>Report</title></head><body>",
      "<header><h2>Skipped header heading</h2></header>",
      "<nav><h2>Skipped nav heading</h2></nav>",
      "<aside><h2>Skipped aside heading</h2></aside>",
      "<details><summary>More</summary><h2>Skipped details heading</h2></details>",
      "<template><h2>Skipped template heading</h2></template>",
      "<svg><foreignObject><h2>Skipped svg heading</h2></foreignObject></svg>",
      "<math><mtext><h2>Skipped math heading</h2></mtext></math>",
      "<div hidden><h2>Skipped hidden heading</h2></div>",
      '<section id="evidence"><h2>Evidence</h2><h3>Methodology</h3></section>',
      '<h2 id="custom-id">Custom Section</h2>',
      "<h2>Methodology</h2>",
      '<h3>Key &amp; Notes <span aria-hidden="true">#</span></h3>',
      '<div id="methodology-2">Later existing id</div>',
      "</body></html>",
    ].join("\n");

    const analysis = analyzeDocumentToc(doc);
    assert.isTrue(tocShouldRender(analysis));
    assert.deepStrictEqual(analysis.headings, [
      { level: 2, id: "evidence", text: "Evidence" },
      { level: 3, id: "methodology", text: "Methodology" },
      { level: 2, id: "custom-id", text: "Custom Section" },
      { level: 2, id: "methodology-3", text: "Methodology" },
      { level: 3, id: "key-notes", text: "Key & Notes" },
    ]);

    const injected = injectDocumentChromeAndToc(doc, {
      bar: undefined,
      toc: true,
      includeScript: false,
    });
    assert.isTrue(injected.tocApplied);
    assert.isFalse(injected.chromeApplied);
    assert.isFalse(injected.scriptInjected);
    assert.include(injected.html, '<section id="evidence"><h2>Evidence</h2><h3 id="methodology">');
    assert.include(injected.html, '<h2 id="custom-id">Custom Section</h2>');
    assert.include(injected.html, '<h2 id="methodology-3">Methodology</h2>');
    assert.include(injected.html, '<h3 id="key-notes">Key &amp; Notes');
    assert.include(injected.html, "<pressbed-toc>");
  });

  it("omits TOC when fewer than 2 headings exist and leaves bytes untouched", () => {
    const doc = "<!doctype html><html><body><h1>Title</h1><h2>Only One</h2></body></html>";
    const result = injectDocumentChromeAndToc(doc, { toc: true, includeScript: true });
    assert.isFalse(result.tocApplied);
    assert.isFalse(result.scriptInjected);
    assert.strictEqual(result.html, doc);
  });

  it("omits TOC on slide decks ([data-slot=deck] and [data-pb-deck])", () => {
    const slotDeck =
      '<!doctype html><html><body><div data-slot="deck"><h2>Slide 1</h2><h2>Slide 2</h2></div></body></html>';
    const pbDeck =
      "<!doctype html><html><body><main data-pb-deck><h2>Slide 1</h2><h2>Slide 2</h2></main></body></html>";
    assert.isFalse(tocShouldRender(analyzeDocumentToc(slotDeck)));
    assert.isFalse(tocShouldRender(analyzeDocumentToc(pbDeck)));
    assert.strictEqual(injectDocumentChromeAndToc(slotDeck, { toc: true }).html, slotDeck);
  });

  it("respects pressbed-toc: off, pressbed-chrome: off, and explicit pressbed-toc: on", () => {
    const tocOff =
      '<!doctype html><html><head><meta name="pressbed-toc" content="off"></head>' +
      "<body><h2>One</h2><h2>Two</h2></body></html>";
    const barOnly = injectDocumentChromeAndToc(tocOff, { bar: BAR_INPUT, toc: true });
    assert.isTrue(barOnly.chromeApplied);
    assert.isFalse(barOnly.tocApplied);
    assert.isFalse(barOnly.scriptInjected);
    assert.include(barOnly.html, "<tailplan-bar>");
    assert.notInclude(barOnly.html, 'id="tp-toc-pop"');

    const legacyTocOff =
      '<!doctype html><html><head><meta name="tailplan-toc" content="off"></head>' +
      "<body><h2>One</h2><h2>Two</h2></body></html>";
    assert.isFalse(tocShouldRender(analyzeDocumentToc(legacyTocOff)));

    const chromeOff =
      '<!doctype html><html><head><meta name="pressbed-chrome" content="off"></head>' +
      "<body><h2>One</h2><h2>Two</h2></body></html>";
    const none = injectDocumentChromeAndToc(chromeOff, { bar: BAR_INPUT, toc: true });
    assert.isFalse(none.chromeApplied);
    assert.isFalse(none.tocApplied);
    assert.strictEqual(none.html, chromeOff);

    const chromeOffTocOn =
      '<!doctype html><html><head><meta name="pressbed-chrome" content="off">' +
      '<meta name="pressbed-toc" content="on"></head><body><h2>One</h2><h2>Two</h2></body></html>';
    const standalone = injectDocumentChromeAndToc(chromeOffTocOn, { bar: BAR_INPUT, toc: true });
    assert.isFalse(standalone.chromeApplied);
    assert.isTrue(standalone.tocApplied);
    assert.notInclude(standalone.html, "<tailplan-bar>");
    assert.include(standalone.html, "<pressbed-toc>");
  });

  it("integrates TOC into <tailplan-bar> (manage and view) and validates cleanly without JS", () => {
    const headings = [
      { level: 2 as const, id: "overview", text: "Overview" },
      { level: 3 as const, id: "metrics", text: "Metrics" },
    ];
    for (const manage of [true, false]) {
      const bar = chromeBarHtml({ ...BAR_INPUT, manage, toc: headings });
      assert.isTrue(bar.startsWith("<tailplan-bar>"));
      assert.include(bar, 'shadowrootmode="open"');
      assert.include(bar, 'popovertarget="tp-toc-pop"');
      assert.include(bar, "data-toc-rail hidden");
      if (!manage) {
        assert.include(bar, 'popovertarget="tp-bar-link"');
      }
      const doc = `<!doctype html><html><head><title>T</title></head><body>${bar}<h2 id="overview">Overview</h2><h3 id="metrics">Metrics</h3></body></html>`;
      const verdict = validateHtmlDetailed(doc);
      assert.isTrue(verdict.ok, verdict.errors.join("; "));
      assert.isFalse(verdict.hasScripts);
    }

    const pill = standaloneTocHtml(headings);
    assert.isTrue(pill.startsWith("<pressbed-toc>"));
    assert.include(pill, 'shadowrootmode="open"');
    assert.include(pill, 'popovertarget="tp-toc-pop"');
    const standaloneDoc = `<!doctype html><html><head><title>T</title></head><body>${pill}<h2 id="overview">Overview</h2><h3 id="metrics">Metrics</h3></body></html>`;
    const standaloneVerdict = validateHtmlDetailed(standaloneDoc);
    assert.isTrue(standaloneVerdict.ok, standaloneVerdict.errors.join("; "));
    assert.isFalse(standaloneVerdict.hasScripts);
  });

  it("replaces empty heading id attributes in place without creating duplicates", () => {
    const doc = [
      "<!doctype html><html><head><title>Empty IDs</title></head><body>",
      '<h2 id="">Empty ID Heading</h2>',
      '<h3 id="   " class="sub" id="">Whitespace ID</h3>',
      "</body></html>",
    ].join("\n");

    const injected = injectDocumentChromeAndToc(doc, {
      bar: undefined,
      toc: true,
      includeScript: false,
    });
    assert.isTrue(injected.tocApplied);
    assert.include(injected.html, '<h2 id="empty-id-heading">Empty ID Heading</h2>');
    assert.notInclude(injected.html, 'id=""');
    assert.include(injected.html, '<h3 id="whitespace-id" class="sub" >Whitespace ID</h3>');
    assert.include(injected.html, 'href="#empty-id-heading"');
    assert.include(injected.html, 'href="#whitespace-id"');
    assert.include(injected.html, ":host([data-toc-js]) .toc-list{scroll-target-group:none}");
    assert.include(
      injected.html,
      ":host(:not([data-toc-js])) .toc-link:target-current,.toc-link[aria-current=location]",
    );
  });

  it("reserves enclosing section anchor when first heading already has an explicit id", () => {
    const doc = [
      "<!doctype html><html><head><title>Section Anchor</title></head><body>",
      '<section id="overview"><h2 id="title">Overview</h2><h3>Details</h3></section>',
      "</body></html>",
    ].join("\n");

    const analysis = analyzeDocumentToc(doc);
    assert.deepStrictEqual(analysis.headings, [
      { level: 2, id: "title", text: "Overview" },
      { level: 3, id: "details", text: "Details" },
    ]);

    const injected = injectDocumentChromeAndToc(doc, {
      bar: undefined,
      toc: true,
      includeScript: false,
    });
    assert.include(
      injected.html,
      '<section id="overview"><h2 id="title">Overview</h2><h3 id="details">Details</h3></section>',
    );
    assert.include(injected.html, 'href="#title"');
    assert.include(injected.html, 'href="#details"');
    assert.notInclude(injected.html, 'href="#overview"');
  });
});

describe("draftContentSecurityPolicy nonce rules", () => {
  it("adds a per-request nonce to script-src only when allowInlineScripts is false", () => {
    const noNonce = draftContentSecurityPolicy(false);
    assert.include(noNonce, "script-src 'none'");
    assert.include(noNonce, "script-src-attr 'none'");

    const withNonce = draftContentSecurityPolicy(false, { scriptNonce: "AbCdEf1234567890" });
    assert.include(withNonce, "script-src 'nonce-AbCdEf1234567890'");
    assert.include(withNonce, "script-src-attr 'none'");
    assert.notInclude(withNonce, "script-src 'unsafe-inline'");

    const hostile = draftContentSecurityPolicy(false, { scriptNonce: "x' 'unsafe-inline" });
    assert.include(hostile, "script-src 'none'");
  });

  it("never adds a nonce token when allowInlineScripts is true (preserves unsafe-inline)", () => {
    const interactive = draftContentSecurityPolicy(true, { scriptNonce: "AbCdEf1234567890" });
    assert.include(interactive, "script-src 'unsafe-inline'");
    assert.include(interactive, "script-src-attr 'unsafe-inline'");
    assert.notInclude(interactive, "'nonce-");
    assert.include(interactive, "sandbox allow-scripts");
  });
});
