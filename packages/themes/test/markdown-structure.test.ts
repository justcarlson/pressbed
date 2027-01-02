// @vitest-environment happy-dom
import { assert, it } from "@effect/vitest";
import { markdownToBody } from "../src/markdown.ts";

const parse = (markdown: string): HTMLElement => {
  const root = document.createElement("div");
  root.innerHTML = markdownToBody(markdown);
  return root;
};

for (const indent of ["  ", "    "]) {
  it(`keeps ordered and unordered siblings inside the parent at ${indent.length} spaces`, () => {
    const root = parse(
      [
        "- Beds",
        indent + "- Herbs",
        indent.repeat(2) + "1. Sow",
        indent.repeat(3) + "1. Water",
        indent.repeat(2) + "2. Thin",
        indent + "- Greens",
        "- Paths",
      ].join("\n"),
    );
    const labels = (selector: string) =>
      Array.from(root.querySelectorAll(selector), (li) => li.firstChild?.textContent?.trim());
    assert.deepStrictEqual(labels(":scope > ul > li"), ["Beds", "Paths"]);
    assert.deepStrictEqual(labels("li > ul > li"), ["Herbs", "Greens"]);
    assert.deepStrictEqual(labels("ul > li > ol > li"), ["Sow", "Thin"]);
    assert.deepStrictEqual(labels("ol > li > ol > li"), ["Water"]);
  });
}

it("limits nested lists to 16 levels without losing deeper items", () => {
  const lines = Array.from({ length: 40 }, (_, i) => "  ".repeat(i) + "- Item " + i);
  const root = parse(lines.join("\n"));
  assert.lengthOf(root.querySelectorAll("ul"), 16);
  assert.lengthOf(root.querySelectorAll("li"), lines.length);
  assert.include(root.textContent, "Item 39");
});

it("keeps wrapped text and nested tasks in their item and stops at a new block", () => {
  const root = parse("1. Sow  \n   by hand\n\n    - [x] Water\n2. Thin\n\n## Notes");
  assert.strictEqual(
    root.querySelector("ol > li > br")?.nextSibling?.textContent?.trim(),
    "by hand",
  );
  assert.isNotNull(root.querySelector("ol > li > ul > li input:checked"));
  assert.strictEqual(root.lastElementChild?.textContent, "Notes");

  const tabbed = parse("- Beds\n\t- Herbs\n\t  by hand\n\t\tin spring");
  assert.strictEqual(tabbed.querySelector("li > ul > li")?.textContent, "Herbs by hand in spring");
});

it("preserves hard breaks inside paragraphs while folding soft wraps and escaping HTML", () => {
  assert.strictEqual(
    markdownToBody("**Bed** A  \r\nB   \nC\\\n<seed>\n& soil  \n\nNext  \n"),
    "<p><strong>Bed</strong> A<br>B<br>C<br>&lt;seed&gt; &amp; soil</p>\n<p>Next</p>",
  );
});

it("keeps inline formatting across breaks and folds newlines inside code spans", () => {
  assert.strictEqual(
    markdownToBody("**first  \nsecond**\n`one  \ntwo`\\\\\nnext"),
    "<p><strong>first<br>second</strong> <code>one two</code>\\ next</p>",
  );
  assert.strictEqual(
    markdownToBody("one \\\\\ntwo `three\\\nfour`"),
    "<p>one \\ two <code>three\\ four</code></p>",
  );
});

it("renders disabled, labelled task checkboxes and leaves link syntax alone", () => {
  const root = parse("- [x] Sow\n- [X] **Water**\n- [ ] Thin\n- [x](https://example.org)");
  const boxes = root.querySelectorAll<HTMLInputElement>('li input[type="checkbox"]:disabled');
  assert.deepStrictEqual(
    Array.from(boxes, (box) => [box.checked, box.closest("label")?.textContent?.trim()]),
    [
      [true, "Sow"],
      [true, "Water"],
      [false, "Thin"],
    ],
  );
  assert.strictEqual(root.querySelector("li a")?.textContent, "x");
});

it("adds deterministic, collision-free slug ids to headings", () => {
  const root = parse(
    [
      "# Main Title",
      "## Café & Plan",
      "### Details (`v2`)",
      "## Details",
      "### Details",
      "> ## Details",
      "## !!!",
    ].join("\n\n"),
  );
  const headings = Array.from(root.querySelectorAll("h1, h2, h3"), (el) => [
    el.tagName.toLowerCase(),
    el.id,
    el.textContent,
  ]);
  assert.deepStrictEqual(headings, [
    ["h1", "main-title", "Main Title"],
    ["h2", "cafe-plan", "Café & Plan"],
    ["h3", "details-v2", "Details (v2)"],
    ["h2", "details", "Details"],
    ["h3", "details-2", "Details"],
    ["h2", "details-3", "Details"],
    ["h2", "section", "!!!"],
  ]);
});
