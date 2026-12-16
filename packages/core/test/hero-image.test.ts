import { assert, describe, it } from "@effect/vitest";
import {
  HERO_INDEX_VERSION,
  MAX_HERO_DATA_URI_BYTES,
  extractHtmlHero,
  extractMarkdownHero,
  isSafeHeroUrl,
  resolveSiteHero,
} from "../src/hero-image.ts";

describe("hero-image constants", () => {
  it("exports the index version and data URI limit", () => {
    assert.strictEqual(HERO_INDEX_VERSION, 1);
    assert.strictEqual(MAX_HERO_DATA_URI_BYTES, 65_536);
  });
});

describe("isSafeHeroUrl", () => {
  it("accepts safe https, http, protocol-relative, data image and Pressbed paths", () => {
    assert.strictEqual(
      isSafeHeroUrl("  https://cdn.example.com/a.png?x=1  "),
      "https://cdn.example.com/a.png?x=1",
    );
    assert.strictEqual(isSafeHeroUrl("http://example.com/b.jpg"), "http://example.com/b.jpg");
    assert.strictEqual(isSafeHeroUrl("//cdn.example.com/c.png"), "https://cdn.example.com/c.png");
    assert.strictEqual(isSafeHeroUrl("data:image/png;base64,AAAA"), "data:image/png;base64,AAAA");
    assert.strictEqual(
      isSafeHeroUrl("data:image/svg+xml;charset=utf-8,abc"),
      "data:image/svg+xml;charset=utf-8,abc",
    );
    assert.strictEqual(isSafeHeroUrl("/f/abc/cover.png"), "/f/abc/cover.png");
    assert.strictEqual(isSafeHeroUrl("/d/abc/v/1/preview.png"), "/d/abc/v/1/preview.png");
    assert.strictEqual(isSafeHeroUrl("/assets/hero.webp"), "/assets/hero.webp");
  });

  it("rejects unsafe schemes, malformed URLs, control chars and traversal", () => {
    assert.isUndefined(isSafeHeroUrl(""));
    assert.isUndefined(isSafeHeroUrl("   "));
    assert.isUndefined(isSafeHeroUrl("javascript:alert(1)"));
    assert.isUndefined(isSafeHeroUrl("JAVASCRIPT:alert(1)"));
    assert.isUndefined(isSafeHeroUrl("vbscript:msgbox(1)"));
    assert.isUndefined(isSafeHeroUrl("file:///etc/passwd"));
    assert.isUndefined(isSafeHeroUrl("blob:https://example.com/id"));
    assert.isUndefined(isSafeHeroUrl("about:blank"));
    assert.isUndefined(isSafeHeroUrl("https://"));
    assert.isUndefined(isSafeHeroUrl("https://exa mple.com/"));
    assert.isUndefined(isSafeHeroUrl("https://example.com/a\nb.png"));
    assert.isUndefined(isSafeHeroUrl("https:\\example.com\\a.png"));
    assert.isUndefined(isSafeHeroUrl("/f/../etc/passwd"));
    assert.isUndefined(isSafeHeroUrl("/f/a/../../etc/passwd"));
    assert.isUndefined(isSafeHeroUrl("data:image/png;base64,AA AA"));
    assert.isUndefined(isSafeHeroUrl("data:image/html;base64,AAAA"));
    assert.isUndefined(isSafeHeroUrl("hero.jpg"));
  });

  it("rejects oversized and unsafe data URIs and accepts a data URI at the limit", () => {
    const prefix = "data:image/png;base64,";
    const atLimit = `${prefix}${"A".repeat(MAX_HERO_DATA_URI_BYTES - prefix.length)}`;
    const overLimit = `${prefix}${"A".repeat(MAX_HERO_DATA_URI_BYTES - prefix.length + 1)}`;
    assert.strictEqual(isSafeHeroUrl(atLimit), atLimit);
    assert.isUndefined(isSafeHeroUrl(overLimit));
    assert.isUndefined(isSafeHeroUrl("data:image/png;base64,AAAA<script>"));
  });

  it("accepts and normalizes clean relative paths only when allowed", () => {
    assert.strictEqual(isSafeHeroUrl("hero.jpg", { allowRelative: true }), "hero.jpg");
    assert.strictEqual(isSafeHeroUrl("./images/og.png", { allowRelative: true }), "images/og.png");
    assert.strictEqual(
      isSafeHeroUrl("assets/cover.webp", { allowRelative: true }),
      "assets/cover.webp",
    );
    assert.isUndefined(isSafeHeroUrl("hero.jpg", {}));
    assert.isUndefined(isSafeHeroUrl("../hero.png", { allowRelative: true }));
    assert.isUndefined(isSafeHeroUrl("/other/x.png", { allowRelative: true }));
  });
});

describe("extractHtmlHero", () => {
  it("follows the priority order og:image > twitter:image > link image_src > img > video poster", () => {
    const all =
      "<html><head>" +
      '<meta property="og:image" content="https://example.com/og.png">' +
      '<meta name="twitter:image" content="https://example.com/twitter.png">' +
      '<link rel="image_src" href="https://example.com/link.png">' +
      "</head><body>" +
      '<img src="https://example.com/img.png" width="1200" height="630">' +
      '<video poster="https://example.com/poster.png"></video>' +
      "</body></html>";
    assert.deepStrictEqual(extractHtmlHero(all), {
      url: "https://example.com/og.png",
      kind: "og_image",
      width: null,
      height: null,
    });
    assert.deepStrictEqual(
      extractHtmlHero(
        all.replace('<meta property="og:image" content="https://example.com/og.png">', ""),
      ),
      {
        url: "https://example.com/twitter.png",
        kind: "twitter_image",
        width: null,
        height: null,
      },
    );
    assert.deepStrictEqual(
      extractHtmlHero(
        all
          .replace('<meta property="og:image" content="https://example.com/og.png">', "")
          .replace('<meta name="twitter:image" content="https://example.com/twitter.png">', ""),
      ),
      {
        url: "https://example.com/link.png",
        kind: "link_image",
        width: null,
        height: null,
      },
    );
    assert.deepStrictEqual(
      extractHtmlHero(
        all
          .replace('<meta property="og:image" content="https://example.com/og.png">', "")
          .replace('<meta name="twitter:image" content="https://example.com/twitter.png">', "")
          .replace('<link rel="image_src" href="https://example.com/link.png">', ""),
      ),
      {
        url: "https://example.com/img.png",
        kind: "img",
        width: 1200,
        height: 630,
      },
    );
    assert.deepStrictEqual(
      extractHtmlHero(
        '<video poster="https://example.com/poster.png" width="640" height="360"></video>',
      ),
      {
        url: "https://example.com/poster.png",
        kind: "video_poster",
        width: 640,
        height: 360,
      },
    );
  });

  it("reads og:image by name, secure_url, width and height", () => {
    const html =
      "<head>" +
      '<meta property="og:image:width" content="1200">' +
      '<meta name="og:image:height" content="630">' +
      '<meta name="og:image:secure_url" content="https://example.com/secure.png?x=1&amp;y=2">' +
      "</head>";
    assert.deepStrictEqual(extractHtmlHero(html), {
      url: "https://example.com/secure.png?x=1&y=2",
      kind: "og_image",
      width: 1200,
      height: 630,
    });
  });

  it("supports twitter:image:src, link rel tokens and srcset fallback", () => {
    assert.deepStrictEqual(
      extractHtmlHero('<meta property="twitter:image:src" content="https://example.com/t.png">'),
      { url: "https://example.com/t.png", kind: "twitter_image", width: null, height: null },
    );
    assert.deepStrictEqual(
      extractHtmlHero('<link rel="alternate image_src" href="https://example.com/l.png">'),
      { url: "https://example.com/l.png", kind: "link_image", width: null, height: null },
    );
    assert.deepStrictEqual(
      extractHtmlHero(
        '<img srcset="https://example.com/small.png 480w, https://example.com/large.png 1200w" width="1200" height="630">',
      ),
      { url: "https://example.com/small.png", kind: "img", width: 1200, height: 630 },
    );
  });

  it("skips tracking pixels and tiny icons until a meaningful image appears", () => {
    const html =
      '<img src="https://example.com/1x1.png" width="1" height="1">' +
      '<img src="https://example.com/icon.png" width="16" height="16">' +
      '<img src="https://example.com/spacer.png" height="24">' +
      '<img aria-hidden="true" src="https://example.com/decoration.png" width="32" height="32">' +
      '<img src="https://example.com/hero.jpg" width="1200" height="630">';
    assert.deepStrictEqual(extractHtmlHero(html), {
      url: "https://example.com/hero.jpg",
      kind: "img",
      width: 1200,
      height: 630,
    });
  });

  it("ignores fake tags inside scripts, styles, templates and comments", () => {
    const html =
      '<script>const x = \'<meta property="og:image" content="https://example.com/fake-script.png"><img src="https://example.com/fake-script-img.png">\';</script>' +
      "<style>.a { background: url(https://example.com/fake-css.png); }</style>" +
      '<!-- <meta property="og:image" content="https://example.com/fake-comment.png"> <img src="https://example.com/fake-comment-img.png"> -->' +
      '<template><img src="https://example.com/fake-template.png"></template>' +
      '<meta name="og:image" content="https://example.com/real.png">';
    assert.deepStrictEqual(extractHtmlHero(html), {
      url: "https://example.com/real.png",
      kind: "og_image",
      width: null,
      height: null,
    });
  });

  it("rejects unsafe URLs and falls through to the next safe source", () => {
    const html =
      '<meta property="og:image" content="javascript:alert(1)">' +
      '<meta name="twitter:image" content="file:///etc/passwd">' +
      '<link rel="image_src" href="blob:https://example.com/id">' +
      '<img src="https://example.com/hero.png?a=1&amp;b=2" width="1200" height="630">';
    assert.deepStrictEqual(extractHtmlHero(html), {
      url: "https://example.com/hero.png?a=1&b=2",
      kind: "img",
      width: 1200,
      height: 630,
    });
    const oversized = `data:image/png;base64,${"A".repeat(MAX_HERO_DATA_URI_BYTES + 1)}`;
    assert.isUndefined(extractHtmlHero(`<img src="${oversized}">`));
    assert.deepStrictEqual(extractHtmlHero('<img src="data:image/png;base64,AAAA">'), {
      url: "data:image/png;base64,AAAA",
      kind: "img",
      width: null,
      height: null,
    });
    assert.deepStrictEqual(extractHtmlHero('<img src="/f/abc/cover.png">'), {
      url: "/f/abc/cover.png",
      kind: "img",
      width: null,
      height: null,
    });
  });

  it("returns undefined when no image is present", () => {
    assert.isUndefined(extractHtmlHero(""));
    assert.isUndefined(extractHtmlHero("<html><body><p>No hero</p></body></html>"));
  });
});

describe("extractMarkdownHero", () => {
  it("reads frontmatter hero and image keys with quotes", () => {
    const doc =
      '---\ntitle: Note\nhero: "https://example.com/hero.png"\nimage: https://example.com/image.png\n---\n\nBody';
    assert.deepStrictEqual(extractMarkdownHero(doc), {
      url: "https://example.com/hero.png",
      kind: "markdown",
      width: null,
      height: null,
    });
    assert.deepStrictEqual(
      extractMarkdownHero("---\nimage: 'https://example.com/image.png'\n---\n"),
      {
        url: "https://example.com/image.png",
        kind: "markdown",
        width: null,
        height: null,
      },
    );
  });

  it("falls back to body images and skips fenced code blocks", () => {
    const doc =
      "# Title\n\n" +
      "```html\n" +
      "![fake](https://example.com/fake.png)\n" +
      '<img src="https://example.com/fake-html.png">\n' +
      "```\n\n" +
      "~~~\n" +
      "![fake2](https://example.com/fake2.png)\n" +
      "~~~\n\n" +
      '![Alt text](https://example.com/real.png "Title")\n';
    assert.deepStrictEqual(extractMarkdownHero(doc), {
      url: "https://example.com/real.png",
      kind: "markdown",
      width: null,
      height: null,
    });
  });

  it("reads inline HTML images and skips unsafe Markdown images", () => {
    const doc =
      "![bad](javascript:alert(1))\n\n" +
      '<img alt="Hero" src="https://example.com/inline.png?a=1&amp;b=2">';
    assert.deepStrictEqual(extractMarkdownHero(doc), {
      url: "https://example.com/inline.png?a=1&b=2",
      kind: "markdown",
      width: null,
      height: null,
    });
    assert.isUndefined(extractMarkdownHero("---\nhero: javascript:alert(1)\n---\n\nNo images."));
  });
});

describe("resolveSiteHero", () => {
  it("resolves relative paths against the entry directory", () => {
    const available = new Set(["docs/images/hero.jpg", "hero.png"]);
    assert.deepStrictEqual(
      resolveSiteHero(
        '<img src="./images/hero.jpg" width="1200" height="630">',
        "docs/index.html",
        available,
      ),
      { assetPath: "docs/images/hero.jpg", kind: "site_asset", width: 1200, height: 630 },
    );
    assert.deepStrictEqual(
      resolveSiteHero(
        '<meta property="og:image" content="../hero.png">',
        "docs/index.html",
        available,
      ),
      { assetPath: "hero.png", kind: "site_asset", width: null, height: null },
    );
    assert.isUndefined(
      resolveSiteHero('<img src="../../etc/passwd">', "docs/index.html", available),
    );
    assert.isUndefined(
      resolveSiteHero('<img src="images/missing.jpg">', "docs/index.html", available),
    );
  });

  it("passes through absolute and Pressbed-hosted URLs", () => {
    assert.deepStrictEqual(
      resolveSiteHero(
        '<meta property="og:image" content="https://example.com/og.png">',
        "docs/index.html",
        new Set(["docs/index.html"]),
      ),
      { url: "https://example.com/og.png", kind: "og_image", width: null, height: null },
    );
    assert.deepStrictEqual(
      resolveSiteHero(
        '<img src="/f/abc/cover.png">',
        "docs/index.html",
        new Set(["docs/index.html"]),
      ),
      { url: "/f/abc/cover.png", kind: "img", width: null, height: null },
    );
    assert.isUndefined(resolveSiteHero("<p>No hero</p>", "index.html", new Set(["index.html"])));
  });
});
