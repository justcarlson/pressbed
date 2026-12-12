import { describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { neutralizeLinks, preparePublicPages, prepareSources } from "../src/html-prep.ts";
import type { PreparedDoc } from "../src/html-prep.ts";

const page = (body: string): string =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>T</title></head><body>${body}</body></html>`;

const doc = (pages: Record<string, string>): PreparedDoc => ({
  entry: "index.html",
  pages,
  externalLinks: [],
  title: "T",
});

describe("prepareSources", () => {
  it.effect("renders Markdown to a themed page and keeps HTML as it is", () =>
    Effect.gen(function* () {
      const out = yield* prepareSources([
        { path: "notes.md", content: "# Heading\n\nSome *text*." },
        { path: "index.html", content: page("<p>Hello</p>") },
      ]);
      expect(Object.keys(out.pages)).toEqual(["index.html", "notes.html"]);
      expect(out.entry).toBe("index.html");
      expect(out.pages["notes.html"]).toContain("<h1");
      expect(out.pages["index.html"]).toContain("<p>Hello</p>");
    }),
  );

  it.effect("uses the first page as the entry when there is no index", () =>
    Effect.gen(function* () {
      const out = yield* prepareSources([
        { path: "b.html", content: page("<p>b</p>") },
        { path: "a.html", content: page("<p>a</p>") },
      ]);
      expect(out.entry).toBe("a.html");
      expect(out.title).toBe("T");
    }),
  );

  it.effect("rejects an empty share, a bad path, a clash and a missing entry", () =>
    Effect.gen(function* () {
      expect((yield* Effect.flip(prepareSources([]))).message).toContain("nothing");
      const bad = yield* Effect.flip(prepareSources([{ path: "../x.html", content: page("x") }]));
      expect(bad.message).toContain("Page path");
      const clash = yield* Effect.flip(
        prepareSources([
          { path: "a.md", content: "# a" },
          { path: "a.html", content: page("x") },
        ]),
      );
      expect(clash.message).toContain("Two sources");
      const missing = yield* Effect.flip(
        prepareSources([{ path: "a.html", content: page("x") }], { entry: "zzz.html" }),
      );
      expect(missing.message).toContain("zzz.html");
    }),
  );

  it.effect("rejects a page the Pressbed validator blocks", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(
        prepareSources([
          { path: "a.html", content: page('<iframe src="https://x.example.test"></iframe>') },
        ]),
      );
      expect(failure.message).toContain("failed validation");
    }),
  );

  it.effect("rejects an unknown file type", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(prepareSources([{ path: "a.bin", content: "x" }]));
      expect(failure.message).toContain("not HTML");
    }),
  );
});

describe("neutralizeLinks", () => {
  it("rewrites in-page fragments to about:srcdoc", () => {
    const out = neutralizeLinks(
      doc({ "index.html": page('<a href="#sec-1">Go</a><h2 id="sec-1">S</h2>') }),
    );
    expect(out.pages["index.html"]).toContain('<a href="about:srcdoc#sec-1">Go</a>');
  });

  it("moves external links into the archive and removes the href", () => {
    const out = neutralizeLinks(
      doc({
        "index.html": page(
          '<a href="https://docs.example.test/a?x=1&amp;y=2">Docs <b>now</b></a> <a href="https://docs.example.test/a?x=1&amp;y=2">again</a> <a href="mailto:team@example.test">Mail</a>',
        ),
      }),
    );
    const html = out.pages["index.html"] ?? "";
    expect(html).not.toContain("docs.example.test");
    expect(html).not.toContain("team@example.test");
    expect(html).toContain('data-pb-ext="0"');
    expect(html).toContain('data-pb-ext="1"');
    expect(out.externalLinks).toEqual([
      { label: "Docs now", href: "https://docs.example.test/a?x=1&y=2" },
      { label: "Mail", href: "mailto:team@example.test" },
    ]);
  });

  it("reuses one index for a repeated link and shares links across pages", () => {
    const out = neutralizeLinks(
      doc({
        "a.html": page('<a href="https://one.example.test">1</a>'),
        "b.html": page(
          '<a href="https://two.example.test">2</a><a href="https://one.example.test">1</a>',
        ),
      }),
    );
    expect(out.externalLinks.map((link) => link.href)).toEqual([
      "https://one.example.test",
      "https://two.example.test",
    ]);
    expect(out.pages["b.html"]).toContain('data-pb-ext="1"');
    expect(out.pages["b.html"]).toContain('data-pb-ext="0"');
  });

  it("removes relative, javascript and bare-hash hrefs and leaves other elements alone", () => {
    const out = neutralizeLinks(
      doc({
        "index.html": page(
          '<a href="other.html">p</a><a href="javascript:alert(1)">j</a><a href="#">top</a><a>no href</a><img src="x.png" alt="">',
        ),
      }),
    );
    const html = out.pages["index.html"] ?? "";
    expect(html).not.toContain("other.html");
    expect(html).not.toContain("javascript:");
    expect(html).not.toMatch(/href=/u);
    expect(html).toContain('<img src="x.png" alt="">');
    expect(out.externalLinks).toEqual([]);
  });

  it("rewrites an SVG <a xlink:href> fragment to about:srcdoc", () => {
    const out = neutralizeLinks(
      doc({
        "index.html": page(
          '<svg xmlns:xlink="http://www.w3.org/1999/xlink"><a xlink:href="#sec-1"><text>Go</text></a></svg><h2 id="sec-1">S</h2>',
        ),
      }),
    );
    expect(out.pages["index.html"]).toContain('<a xlink:href="about:srcdoc#sec-1">');
  });

  it("moves an SVG <a xlink:href> external link into the archive", () => {
    const out = neutralizeLinks(
      doc({
        "index.html": page(
          '<svg xmlns:xlink="http://www.w3.org/1999/xlink"><a xlink:href="https://docs.example.test/svg"><text>Chart docs</text></a></svg>',
        ),
      }),
    );
    const html = out.pages["index.html"] ?? "";
    expect(html).not.toContain("docs.example.test");
    expect(html).not.toContain("xlink:href");
    expect(html).toContain('data-pb-ext="0"');
    expect(out.externalLinks).toEqual([
      { label: "Chart docs", href: "https://docs.example.test/svg" },
    ]);
  });

  it("handles both href and xlink:href on one SVG <a>, and drops other xlink targets", () => {
    const out = neutralizeLinks(
      doc({
        "index.html": page(
          '<svg><a href="https://one.example.test" xlink:href="https://two.example.test"><text>x</text></a><a xlink:href="javascript:alert(1)"><text>j</text></a><a xlink:href="other.html"><text>o</text></a></svg>',
        ),
      }),
    );
    const html = out.pages["index.html"] ?? "";
    expect(html).not.toContain("example.test");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("other.html");
    expect(html).not.toMatch(/href=/u);
    expect(out.externalLinks.map((link) => link.href)).toEqual(["https://one.example.test"]);
  });

  it("does not change its input", () => {
    const input = doc({ "index.html": page('<a href="https://x.example.test">x</a>') });
    const before = input.pages["index.html"];
    neutralizeLinks(input);
    expect(input.pages["index.html"]).toBe(before);
    expect(input.externalLinks).toEqual([]);
  });
});

describe("preparePublicPages links", () => {
  it.effect("rewrites an SVG <a xlink:href> to an internal page as a clean URL", () =>
    Effect.gen(function* () {
      const out = yield* preparePublicPages(
        doc({
          "index.html": page(
            '<svg xmlns:xlink="http://www.w3.org/1999/xlink"><a xlink:href="other.html#part"><text>o</text></a><a href="other.html"><text>p</text></a><a xlink:href="https://e.example.test/x.html"><text>e</text></a></svg>',
          ),
          "other.html": page("<p>other</p>"),
        }),
      );
      const html = out.pages["index.html"] ?? "";
      expect(html).toContain('xlink:href="other#part"');
      expect(html).toContain('<a href="other">');
      expect(html).toContain('xlink:href="https://e.example.test/x.html"');
      expect(html).not.toContain("other.html");
    }),
  );
});
