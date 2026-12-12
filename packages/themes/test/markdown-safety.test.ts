/** Untrusted Markdown must never become a script, an unsafe link or a raw tag. */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { markdownToBody } from "../src/markdown.ts";
import { render } from "../src/render.ts";

describe("markdown safety", () => {
  it("links only absolute http and https destinations", () => {
    const body = markdownToBody(
      "[ok](https://example.test/a?x=1&y=2) [js](javascript:alert(1)) [data](data:text/html,x) " +
        "[vb](vbscript:x) [rel](/path) [mail](mailto:a@example.test) [host](javascript://example.test/x)",
    );
    assert.strictEqual(
      body,
      '<p><a href="https://example.test/a?x=1&amp;y=2" target="_blank" rel="noopener noreferrer">ok</a> ' +
        "[js](javascript:alert(1)) [data](data:text/html,x) [vb](vbscript:x) [rel](/path) " +
        "[mail](mailto:a@example.test) [host](javascript://example.test/x)</p>",
    );
  });

  it("escapes raw HTML and entities as text", () => {
    assert.strictEqual(
      markdownToBody("<script>alert(1)</script> & <img src=x onerror=1>\n\n&lt;b&gt; stays text."),
      "<p>&lt;script&gt;alert(1)&lt;/script&gt; &amp; &lt;img src=x onerror=1&gt;</p>\n" +
        "<p>&amp;lt;b&amp;gt; stays text.</p>",
    );
  });

  it.effect("rejects a brief source that is not http or https", () =>
    Effect.gen(function* () {
      const fault = yield* render("---\nkicker: x\nsource: javascript:alert(1)\n---\n\n# t\n", {
        layout: "brief",
      }).pipe(Effect.flip);
      assert.strictEqual(fault.message, "Source must be an absolute http or https URL");
    }),
  );
});
