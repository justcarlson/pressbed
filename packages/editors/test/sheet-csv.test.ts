// @vitest-environment happy-dom
import { assert, describe, it } from "@effect/vitest";
import {
  CSV_ERROR,
  MAX_CSV_BYTES,
  forScript,
  fromScriptText,
  parseCsv,
  readStaticCsv,
  toCsv,
  writeStaticCsv,
} from "../src/sheet/csv.ts";

const rowsOf = (text: string): ReadonlyArray<ReadonlyArray<string>> => {
  const result = parseCsv(text);
  assert.isTrue(result.ok, text);
  return result.ok ? result.rows : [];
};

const generator = (seed: number) => {
  let state = seed >>> 0;
  return (below: number): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % below;
  };
};

describe("parseCsv", () => {
  it("reads quoted commas, quotes and line breaks, and CRLF or LF ends", () => {
    assert.deepEqual(rowsOf('a,"b,c","say ""hi"""\r\n"x\ny",2,\n'), [
      ["a", "b,c", 'say "hi"'],
      ["x\ny", "2", ""],
    ]);
  });

  it("drops a byte order mark and trailing blank lines, and pads short rows", () => {
    assert.deepEqual(rowsOf("﻿a,b,c\n1\n\n\n"), [
      ["a", "b", "c"],
      ["1", "", ""],
    ]);
  });

  it("treats a quote inside an unquoted field as text", () => {
    assert.deepEqual(rowsOf('5" pipe,b'), [['5" pipe', "b"]]);
  });

  it("refuses more than 26 columns on any row, not only the first", () => {
    const wide = Array.from({ length: 27 }, (_, i) => String(i)).join(",");
    for (const text of [wide, `a,b\n${wide}`, `a\n${wide}\nc`]) {
      const result = parseCsv(text);
      assert.isFalse(result.ok, text);
      assert.strictEqual(result.ok ? "" : result.message, CSV_ERROR);
    }
    const exactly = Array.from({ length: 26 }, (_, i) => String(i)).join(",");
    assert.isTrue(parseCsv(exactly).ok);
  });

  it("refuses an empty file, too many rows and too many bytes", () => {
    assert.isFalse(parseCsv("").ok);
    assert.isFalse(parseCsv("\n\n").ok);
    assert.isFalse(parseCsv(`${"a\n".repeat(5001)}`).ok);
    assert.isFalse(parseCsv("a".repeat(MAX_CSV_BYTES + 1)).ok);
  });
});

describe("toCsv", () => {
  it("quotes a field that holds a comma, a quote or a line break", () => {
    assert.strictEqual(toCsv([["a,b", 'q"', "l\nl", "plain"]]), '"a,b","q""","l\nl",plain');
  });

  it("round-trips random tables, any text, through write and read", () => {
    const glyphs = ["a", " ", ",", '"', "\n", "\r\n", "=", "é", "\\", "</script>", "-1"];
    for (let seed = 1; seed <= 200; seed += 1) {
      const next = generator(seed);
      const width = next(5) + 1;
      const table = Array.from({ length: next(5) + 1 }, () =>
        Array.from({ length: width }, () =>
          Array.from({ length: next(4) }, () => glyphs[next(glyphs.length)] ?? "").join(""),
        ),
      );
      // A last row of only empty fields is a blank line: the reader drops it by design.
      const last = table[table.length - 1] ?? [];
      if (last.every((cell) => cell === "")) {
        continue;
      }
      const normalized = table.map((row) => row.map((cell) => cell.replaceAll("\r\n", "\n")));
      const back = rowsOf(toCsv(table));
      assert.deepEqual(
        back.map((row) => row.map((cell) => cell.replaceAll("\r\n", "\n"))),
        normalized,
        `seed ${seed}`,
      );
    }
  });

  it("guards a text that a spreadsheet would run, but not a number", () => {
    const out = toCsv([["=1+1", "+cmd", "-2", "@x", "-5.5", "ok"]], { guard: true });
    assert.strictEqual(out, "'=1+1,'+cmd,-2,'@x,-5.5,ok");
    assert.strictEqual(toCsv([["=1+1"]]), "=1+1");
  });

  it("guards a number that a spreadsheet would still read as a formula", () => {
    // A tab, a return or a plus sign in front of a number is trimmed by a spreadsheet, which then
    // runs it. Only a bare negative number is safe.
    for (const field of ["\t+1", "\r-1", "\t1", "\r1", "+1", "-1\r", "-"]) {
      const out = toCsv([[field]], { guard: true });
      assert.isTrue(out.replace(/^"/u, "").startsWith("'"), JSON.stringify(field));
    }
    for (const field of ["-42.5", "-7", "-.5", "-1e3"]) {
      assert.strictEqual(toCsv([[field]], { guard: true }), field);
    }
  });
});

describe("the #csv data block", () => {
  it("reads back exactly what it wrote, with script-breaking text in it", () => {
    const rows = [
      ["</script><script>alert(1)</script>", "<!-- not a comment", "back\\slash", "\\/ and \\\\"],
      ["a", "b", "c", "d"],
    ];
    const doc = document.implementation.createHTMLDocument("t");
    writeStaticCsv(doc, rows);
    const html = doc.documentElement.outerHTML;
    assert.strictEqual(doc.querySelectorAll("script").length, 1);
    assert.notInclude(html.slice(html.indexOf('id="csv"')), "</script><script>");
    assert.deepEqual(readStaticCsv(doc), rows);
  });

  it("escapes with a reversible mapping", () => {
    for (const text of ["", "</", "<!--", "\\", "\\\\</", "a\\!b", "\\/"]) {
      assert.strictEqual(fromScriptText(forScript(text)), text);
    }
  });

  it("is absent when the page has no #csv block", () => {
    assert.isUndefined(readStaticCsv(document.implementation.createHTMLDocument("t")));
  });
});
