import { assert, describe, it } from "@effect/vitest";
import { Schema } from "effect";
import * as fc from "fast-check";
import { golden } from "./support/golden.ts";
import {
  addViewToken,
  addViewTokens,
  chromeBarHtml,
  findBodyInsert,
  injectChromeBar,
  makeLinksOpenable,
  previewDocument,
  pyQuote,
} from "../src/html-rewriters.ts";

/**
 * Differential test against the frozen Python rewriter answers (`fixtures/golden/rewriters.json`,
 * recorded at tag `pre-prune-2026-12`). The corpus is 1,000 cases from seed 20261129. Other
 * values of `PRESSBED_FUZZ_RUNS` or `PRESSBED_FUZZ_SEED` have no frozen answers.
 */
const RUNS = Number(process.env["PRESSBED_FUZZ_RUNS"] ?? "1000");
const SEED = Number(process.env["PRESSBED_FUZZ_SEED"] ?? "20261129");
const CHUNK = 500;
const TIMEOUT_MS = 60_000 + RUNS * 20;

const Output = Schema.Struct({
  preview: Schema.String,
  links: Schema.String,
  tokens: Schema.String,
  bodyInsert: Schema.Tuple([Schema.Finite, Schema.Boolean]),
  inject: Schema.NullOr(Schema.String),
});
const Oracle = Schema.Struct({
  docs: Schema.Array(Output),
  hrefs: Schema.Array(Schema.NullOr(Schema.String)),
});
const decodeOracle = Schema.decodeUnknownSync(Schema.fromJsonString(Oracle));
const encodeDocs = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const FRAGMENTS: ReadonlyArray<string> = [
  "<!doctype html>",
  "<!DOCTYPE html PUBLIC>",
  "<html>",
  "<html lang=en>",
  "</html>",
  "<head>",
  "</head>",
  "<body>",
  "<body class=x>",
  "</body>",
  "<title>",
  "</title>",
  "<title>Plan</title>",
  '<meta property="og:title" content="old">',
  "<meta name='twitter:card' content=x>",
  '<meta name="TWITTER:image" content="y">',
  '<meta name="pressbed-chrome" content="off">',
  '<meta name="tailplan-chrome" content=" OFF ">',
  '<meta name="pressbed-chrome" content="on">',
  '<meta name="viewport" content="width=device-width">',
  "<p>",
  "</p>",
  "<div>",
  "</div>",
  "<a href=a.html>",
  '<a href="b.html?x=1#h">',
  "<a href='/abs'>",
  '<a href="https://e.test/" rel="author" target="_self">',
  '<a href=x rel=a REL=b rel="c">',
  "<a href>",
  "<a name=x>",
  "<a href=x/>",
  "<a\nhref=x\n>",
  "<A HREF=Up.html>",
  "<a href=&#106;.html>",
  "</a>",
  "<script>",
  "</script>",
  "<style>",
  "</style>",
  "<textarea>",
  "</textarea>",
  "<noscript>",
  "</noscript>",
  "<template>",
  "</template>",
  "<svg>",
  "</svg>",
  "<br>",
  "<br/>",
  "<![CDATA[",
  "]]>",
  "<!--",
  "-->",
  "<!x>",
  "<?pi?>",
  "&amp;",
  "&nbsp;",
  "&#32;",
  "&#x20;",
  "&bogus;",
  "&",
  "<",
  ">",
  "/",
  "=",
  '"',
  "'",
  " ",
  "\n",
  "\t",
  "x",
  "é",
  "😀",
  "</",
  "</>",
];

const htmlArb: fc.Arbitrary<string> = fc
  .array(
    fc.oneof(
      { weight: 8, arbitrary: fc.constantFrom(...FRAGMENTS) },
      { weight: 1, arbitrary: fc.string({ maxLength: 8 }) },
      { weight: 1, arbitrary: fc.string({ maxLength: 4, unit: "grapheme" }) },
    ),
    { minLength: 1, maxLength: 24 },
  )
  .map((parts) => parts.join(""));

const HREFS = [
  "a.html",
  "/x",
  "#f",
  "?q=1",
  "b.html?x=1#h",
  "https://e.test/",
  "c d.html",
  "x\\y",
  "",
];

const ask = (docs: ReadonlyArray<string>): ReturnType<typeof decodeOracle> => {
  return decodeOracle(golden("rewriters", encodeDocs(docs)));
};

const bar = chromeBarHtml({
  base: "https://h.test",
  manage: false,
  draftId: "d",
  title: "T",
  version: 1,
  returnPath: "/p",
  shareUrl: "https://h.test/s",
});

const rewrite = (doc: string) => {
  const [offset, chromeOff] = findBodyInsert(doc);
  return {
    preview: previewDocument(doc, "T <&>", "https://i.test/a.png?x=1&y=2", "https://h.test/s"),
    links: makeLinksOpenable(doc),
    tokens: addViewTokens(doc, "tok123"),
    bodyInsert: [offset, chromeOff],
    inject: injectChromeBar(doc, bar) ?? null,
  };
};

const squash = (value: unknown): string =>
  JSON.stringify(value)
    .replaceAll(bar, "<BAR>")
    .replaceAll(/<head>\\n<meta property[^]*?<\/head>/g, "<PREVIEW>");

const describeMismatch = (
  doc: string,
  expected: Record<string, unknown> | undefined,
  actual: ReturnType<typeof rewrite>,
): string => {
  const keys = ["preview", "links", "tokens", "bodyInsert", "inject"] as const;
  const lines = keys.flatMap((key) =>
    JSON.stringify(expected?.[key]) === JSON.stringify(actual[key])
      ? []
      : [`  ${key}\n    python ${squash(expected?.[key])}\n    ts     ${squash(actual[key])}`],
  );
  return `${JSON.stringify(doc)}\n${lines.join("\n")}`;
};

describe("html rewriters differential fuzz", () => {
  it(
    `matches Python byte for byte on ${RUNS} generated documents`,
    () => {
      const docs = fc.sample(htmlArb, { numRuns: RUNS, seed: SEED });
      assert.strictEqual(docs.length, RUNS);
      const mismatches: Array<string> = [];
      let changed = 0;
      for (let start = 0; start < docs.length; start += CHUNK) {
        const chunk = docs.slice(start, start + CHUNK);
        const python = ask(chunk).docs;
        chunk.forEach((doc, offset) => {
          const raw = python[offset];
          // Python counts code points. This port counts UTF-16 units, so convert before comparing.
          // The frozen oracle carries the pre-fix bar CSS; swap only the bar payload at the
          // expected offset so insertion offsets and opt-outs stay checked byte for byte.
          const byteOffset =
            raw === undefined ? 0 : [...doc].slice(0, raw.bodyInsert[0]).join("").length;
          const expected =
            raw === undefined
              ? undefined
              : {
                  ...raw,
                  bodyInsert: [byteOffset, raw.bodyInsert[1]],
                  inject:
                    raw.inject === null
                      ? null
                      : doc.slice(0, byteOffset) + bar + doc.slice(byteOffset),
                };
          if (raw !== undefined && raw.inject !== null) {
            assert.strictEqual(
              raw.inject.slice(0, byteOffset),
              doc.slice(0, byteOffset),
              "frozen oracle prefix must match doc",
            );
            assert.isTrue(
              raw.inject.slice(byteOffset).startsWith("<tailplan-bar>"),
              "frozen oracle must splice the bar at bodyInsert",
            );
          }
          const actual = rewrite(doc);
          if (actual.links !== doc || actual.tokens !== doc) {
            changed += 1;
          }
          if (JSON.stringify(expected) !== JSON.stringify(actual)) {
            mismatches.push(describeMismatch(doc, expected, actual));
          }
        });
      }
      assert.isAbove(changed, RUNS / 50, "the corpus must exercise the anchor rewriters");
      assert.deepStrictEqual(
        mismatches.slice(0, 3),
        [],
        `mismatches: ${mismatches.length} of ${RUNS} (seed ${SEED})`,
      );
    },
    TIMEOUT_MS,
  );

  it("matches Python for view-token hrefs", () => {
    assert.deepStrictEqual(
      HREFS.map((href) => addViewToken(href, "tok") ?? null),
      [...ask([]).hrefs],
    );
  });
});

describe("html rewriters", () => {
  it("keeps every other byte of the page", () => {
    const doc = '<!doctype html>\r\n<p  class=a >é</p>\n<a  href="x.html"  >go</a>\n';
    assert.strictEqual(
      makeLinksOpenable(doc),
      '<!doctype html>\r\n<p  class=a >é</p>\n<a  href="x.html"   target="_blank" rel="noopener noreferrer">go</a>\n',
    );
    assert.strictEqual(makeLinksOpenable("<p>no links</p>"), "<p>no links</p>");
  });

  it("replaces duplicate rel attributes with one safe value", () => {
    assert.strictEqual(
      makeLinksOpenable('<a href=x rel="a" REL=b target=_self>t</a>'),
      '<a href=x rel="noopener noreferrer"  target=_self>t</a>',
    );
  });

  it("adds the view token to relative links only", () => {
    assert.strictEqual(addViewToken("a.html", "t"), "a.html?tv=t");
    assert.strictEqual(addViewToken("a.html?x=1#h", "t"), "a.html?x=1&tv=t#h");
    assert.isUndefined(addViewToken("/abs", "t"));
    assert.isUndefined(addViewToken("https://e.test/", "t"));
    assert.isUndefined(addViewToken("#frag", "t"));
    assert.isUndefined(addViewToken("x\\y", "t"));
    assert.strictEqual(addViewTokens('<a href="b.html">x</a>', "T"), '<a href="b.html?tv=T">x</a>');
  });

  it("finds the body insert and the chrome opt-out", () => {
    assert.deepStrictEqual(findBodyInsert("<body>x"), [6, false]);
    assert.deepStrictEqual(findBodyInsert("<p>x"), [0, false]);
    assert.deepStrictEqual(findBodyInsert("<title>a<p></title><p>"), [19, false]);
    assert.deepStrictEqual(findBodyInsert('<meta name="pressbed-chrome" content="off"><body>'), [
      49,
      true,
    ]);
    assert.isUndefined(injectChromeBar('<meta name="tailplan-chrome" content="off"><p>', bar));
    assert.strictEqual(injectChromeBar("<p>x</p>", "BAR"), "BAR<p>x</p>");
  });

  it("puts preview tags first in head and drops old ones", () => {
    const out = previewDocument(
      '<html><head><meta property="og:title" content="old"><title>x</title></head></html>',
      "T",
      "https://i/a.png",
      "https://h/s",
    );
    assert.notInclude(out, "old");
    assert.include(out, '<head>\n<meta property="og:type" content="article">');
    assert.include(previewDocument("<p>x</p>", "T", "i", "s"), "<head>\n<meta");
  });

  it("renders the bar for either element name", () => {
    const manage = chromeBarHtml({
      base: "https://h.test",
      manage: true,
      draftId: "a b",
      title: "<T>",
      version: 3,
      returnPath: "/r?x=1",
      shareUrl: "",
      element: "pressbed-bar",
    });
    assert.isTrue(manage.startsWith("<pressbed-bar>"));
    assert.isTrue(manage.endsWith("</pressbed-bar>"));
    assert.include(manage, "drafts/a%20b/share?return=%2Fr%3Fx%3D1");
    assert.include(manage, "&lt;T&gt;");
    assert.isTrue(bar.startsWith("<tailplan-bar>"));
  });

  it("quotes like Python urllib", () => {
    assert.strictEqual(pyQuote("a b/c!*'()~_.-"), "a%20b%2Fc%21%2A%27%28%29~_.-");
  });
});
