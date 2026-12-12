/** A callout kind must be an own key of the callout table. */
import { assert, describe, it } from "@effect/vitest";
import { markdownToBody, titleFromContent } from "../src/markdown.ts";

describe("callout kinds", () => {
  const plain = (kind: string, rest = "") =>
    `<blockquote>\n<p>[!${kind}]${rest} body</p>\n</blockquote>`;

  it("treats Object.prototype names as plain quotes", () => {
    assert.strictEqual(markdownToBody("> [!constructor]\n> body", true), plain("constructor"));
    assert.strictEqual(
      markdownToBody("> [!Constructor] Hi\n> body", true),
      plain("Constructor", " Hi"),
    );
    assert.strictEqual(markdownToBody("> [!toString]\n> body", true), plain("toString"));
  });

  it("still renders a real callout", () => {
    assert.strictEqual(
      markdownToBody("> [!note]\n> x", true),
      '<aside class="callout callout-note"><p class="callout-title">Notes</p>\n<p>x</p>\n</aside>',
    );
  });
});

describe("title from file name", () => {
  it("names an untitled document after its file", () => {
    assert.strictEqual(titleFromContent("notes-v2.md", "no heading"), "Notes V2");
  });
});
