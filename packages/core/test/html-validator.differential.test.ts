import { assert, describe, it } from "@effect/vitest";
import { Schema } from "effect";
import * as fc from "fast-check";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { validateHtmlDetailed } from "../src/html-validator.ts";

/**
 * Differential fuzz against the Python validator. The default run is 1,000 cases. The proof pack
 * sets `PRESSBED_FUZZ_RUNS=10000` (or more). `PRESSBED_FUZZ_SEED` makes a failure repeatable.
 */
const REPO_ROOT = join(import.meta.dirname, "..", "..", "..");
const ORACLE = join(import.meta.dirname, "support", "py_validator_oracle.py");
const RUNS = Number(process.env["PRESSBED_FUZZ_RUNS"] ?? "1000");
const SEED = Number(process.env["PRESSBED_FUZZ_SEED"] ?? "20261129");
const CHUNK = 500;
const TIMEOUT_MS = 60_000 + RUNS * 20;

const Verdict = Schema.Struct({
  ok: Schema.Boolean,
  codes: Schema.Array(Schema.String),
  title: Schema.NullOr(Schema.String),
  hasScripts: Schema.Boolean,
});
const decodeVerdicts = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Verdict)));
const encodeDocs = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

const FRAGMENTS: ReadonlyArray<string> = [
  "<!doctype html>",
  "<html>",
  "</html>",
  "<head>",
  "</head>",
  "<body>",
  "</body>",
  "<title>",
  "</title>",
  "<title>Plan</title>",
  '<meta name="viewport" content="width=device-width, initial-scale=1">',
  '<meta http-equiv="refresh" content="0;url=/">',
  "<p>",
  "</p>",
  "<div>",
  "</div>",
  "<span>",
  "</span>",
  "<b>",
  "</b>",
  "<a href=/x>",
  '<a href="javascript:alert(1)">',
  '<a href="&#106;avascript:alert(1)">',
  "</a>",
  "<script>",
  "</script>",
  "<script src=x>",
  '<script type="application/json">',
  '<script type="text/x-evil">',
  "alert(1)",
  "<style>",
  "</style>",
  "body{background:url(https://example.test/a.png)}",
  "body{background:url(javascript:alert(1))}",
  "body{background:\\75rl(javascript:alert(1))}",
  "ur/**/l(javascript:alert(1))",
  "<noscript>",
  "</noscript>",
  "<select>",
  "</select>",
  "<option>",
  "<optgroup>",
  "<button>",
  "<selectedcontent>",
  "<textarea>",
  "</textarea>",
  "<xmp>",
  "</xmp>",
  "<iframe>",
  "</iframe>",
  "<noembed>",
  "<noframes>",
  "<plaintext>",
  "<template>",
  "</template>",
  "<svg>",
  "</svg>",
  "<math>",
  "</math>",
  "<mtext>",
  "</mtext>",
  "<mglyph>",
  "<malignmark>",
  "<annotation-xml encoding=text/html>",
  "</annotation-xml>",
  "<foreignObject>",
  "</foreignObject>",
  "<desc>",
  "<table>",
  "</table>",
  "<tr>",
  "<td>",
  "<th>",
  "<tbody>",
  "<caption>",
  "<colgroup>",
  "<img src=x onerror=alert(1)>",
  '<img src="https://img.example.test/a.png" alt="">',
  '<img srcset="a.png 1x, https://cdn.example.test/b.png 2x">',
  '<img srcset="a.png 1x" srcset="https://cdn.example.test/z.png 1x">',
  '<p onclick="a()" onclick="b()">',
  "<p onclick=alert(1)>",
  '<link rel="stylesheet" href="https://example.test/a.css">',
  '<link rel="import" href="a.html">',
  "<![CDATA[",
  "]]>",
  "<!--",
  "-->",
  "--!>",
  "<!-- -->",
  "<!-- --!>",
  "<!x>",
  "<?pi?>",
  "<br>",
  "<br/>",
  "<p/>",
  "<script/>",
  "<svg/>",
  "<li>",
  "<ul>",
  "<ol>",
  "<h1>",
  "</h1>",
  "<h2>",
  "<font color=x>",
  "<center>",
  "<scr",
  "ipt>",
  "</scr",
  "&lt;script&gt;",
  "&#x3c;script&#x3e;",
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
  "<<",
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

const askPython = (docs: ReadonlyArray<string>): ReturnType<typeof decodeVerdicts> => {
  const run = spawnSync("python3", ["-I", ORACLE, REPO_ROOT], {
    input: encodeDocs(docs),
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  assert.strictEqual(run.status, 0, run.stderr);
  return decodeVerdicts(run.stdout);
};

describe("html validator differential fuzz", () => {
  it(
    `matches Python on ${RUNS} generated documents with no bypass`,
    () => {
      const docs = fc.sample(htmlArb, { numRuns: RUNS, seed: SEED });
      assert.strictEqual(docs.length, RUNS);
      const mismatches: Array<string> = [];
      let rejectedByPython = 0;
      const bypasses: Array<string> = [];
      const stricter: Array<string> = [];
      for (let start = 0; start < docs.length; start += CHUNK) {
        const chunk = docs.slice(start, start + CHUNK);
        const verdicts = askPython(chunk);
        chunk.forEach((doc, offset) => {
          const python = verdicts[offset];
          if (python === undefined) {
            mismatches.push(`no verdict for ${JSON.stringify(doc)}`);
            return;
          }
          // The CPython-port reading alone must match Python exactly.
          const result = validateHtmlDetailed(doc, { parse5: false });
          // The full validator (with the parse5 reading) may only be stricter.
          const full = validateHtmlDetailed(doc);
          if (!python.ok) {
            rejectedByPython += 1;
          }
          const codes = [
            ...new Set(result.issues.map((issue) => `${issue.level}:${issue.code}`)),
          ].sort();
          const fullCodes = new Set(full.issues.map((issue) => `${issue.level}:${issue.code}`));
          if ((!python.ok && full.ok) || python.codes.some((code) => !fullCodes.has(code))) {
            bypasses.push(JSON.stringify(doc));
          }
          if (python.ok && !full.ok) {
            stricter.push(JSON.stringify(doc));
          }
          const same =
            python.ok === result.ok &&
            JSON.stringify(python.codes) === JSON.stringify(codes) &&
            python.title === result.title &&
            python.hasScripts === result.hasScripts;
          if (!same) {
            mismatches.push(
              `${JSON.stringify(doc)}\n  python ${JSON.stringify(python)}\n  ts     ${JSON.stringify(
                {
                  ok: result.ok,
                  codes,
                  title: result.title,
                  hasScripts: result.hasScripts,
                },
              )}`,
            );
          }
        });
      }
      assert.isAbove(rejectedByPython, RUNS / 20, "the corpus must reject some pages");
      if (process.env["PRESSBED_FUZZ_VERBOSE"] !== undefined) {
        console.log(`parse5 stricter on ${stricter.length} of ${RUNS}:`, stricter.slice(0, 5));
      }
      assert.deepStrictEqual(bypasses.slice(0, 5), [], `bypasses: ${bypasses.length}`);
      assert.deepStrictEqual(
        mismatches.slice(0, 5),
        [],
        `mismatches: ${mismatches.length} of ${RUNS} (seed ${SEED})`,
      );
    },
    TIMEOUT_MS,
  );
});
