/**
 * The Pressbed rebrand in `tailplan_ui` (Wave 2): both meta names and both stamp spellings work,
 * and the messages say Pressbed. Every expectation below came from the Python code at the same commit.
 */
import { createHash } from "node:crypto";
import { assert, describe, it } from "@effect/vitest";
import { bundle, stripStamp } from "../src/bundler.ts";
import { verifyHtml } from "../src/verify.ts";

const sha = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

const page = (head: string): string =>
  `<!doctype html><html><head><meta charset="utf-8">${head}<title>t</title></head>` +
  "<body><main><p>hi</p></main></body></html>";

const PRESSBED = page('<meta name="pressbed-ui" content="1">');

describe("brand names in the bundler", () => {
  const cases: ReadonlyArray<readonly [string, string, string, ReadonlyArray<string>]> = [
    [
      "pressbed meta",
      PRESSBED,
      "2970e0a55ef5e3ca0bdd9bebc0760c7c2862fa7580294d21bb6b30eaf6cfe9ad",
      [],
    ],
    [
      "legacy meta",
      page('<meta name="tailplan-ui" content="1">'),
      "74e48040c0dc58efbf8a768d9fcabd8848cb5b466fac1dcbd4840f064651c308",
      [],
    ],
    [
      "unknown key",
      page('<meta name="pressbed-ui" content="1; bogus=1">'),
      "94056711c0980a77163c45d2b43070dbb7361e8536d8d615a6851fcade8f1e28",
      ["Unknown pressbed-ui meta key: bogus"],
    ],
    ["no meta", page(""), "8bb2adf5a97c4a48021966268d1a9e8c5cc5170949d01639840257861f35fd47", []],
  ];
  for (const [label, html, expectedSha, warnings] of cases) {
    it(`bundles ${label} like Python`, () => {
      const [out, meta] = bundle(html);
      assert.strictEqual(sha(out), expectedSha);
      assert.deepStrictEqual([...meta.warnings], [...warnings]);
    });
  }

  it("strips a stamp written with the Pressbed names", () => {
    const [stamped] = bundle(PRESSBED);
    const alt = stamped
      .replace('id="tp-ui" data-tailplan-ui', 'id="pb-ui" data-pressbed-ui')
      .replaceAll("data-tailplan-ui>", "data-pressbed-ui>");
    assert.notStrictEqual(alt, stamped);
    assert.strictEqual(stripStamp(alt), stripStamp(stamped));
    assert.strictEqual(
      sha(stripStamp(alt)),
      "41acf10980e76080b225e587277515cab82ec4c32a81ecb0a93cf34694d2e462",
    );
    assert.strictEqual(
      sha(bundle(alt)[0]),
      "2970e0a55ef5e3ca0bdd9bebc0760c7c2862fa7580294d21bb6b30eaf6cfe9ad",
    );
  });
});

describe("brand names in verify", () => {
  const report = (html: string) =>
    verifyHtml(html).warnings.map((item) => [item.code, item.message, item.fix]);

  it("names Pressbed when a page has no meta tag", () => {
    assert.deepStrictEqual(report(page("")), [
      [
        "ui-not-opted-in",
        "The page has no pressbed-ui meta tag, so it gets no Pressbed UI CSS.",
        'Add <meta name="pressbed-ui" content="1"> to the head.',
      ],
    ]);
  });

  it("names Pressbed for an unknown meta key", () => {
    assert.deepStrictEqual(report(page('<meta name="pressbed-ui" content="1; bogus=1">')), [
      [
        "ui-meta-key",
        "Unknown pressbed-ui meta key: bogus",
        "Use only these keys: theme, surface, accent, seed, hue, viz, mode, contrast.",
      ],
    ]);
  });

  it("accepts either meta name and skips generated pages", () => {
    assert.deepStrictEqual(report(PRESSBED), []);
    assert.deepStrictEqual(report(page('<meta name="tailplan-ui" content="1">')), []);
    assert.deepStrictEqual(
      report(page('<meta name="pressbed-theme" content="x"><meta name="pressbed-ui" content="1">')),
      [],
    );
  });

  it("says Pressbed UI in the script error", () => {
    const errors = verifyHtml(
      page('<meta name="pressbed-ui" content="1"><script>1</script>'),
    ).errors;
    assert.strictEqual(errors.length, 1);
    assert.strictEqual(errors[0]?.fix, "Remove it. Pressbed UI needs no JavaScript.");
  });
});
