import { assert, describe, it } from "@effect/vitest";
import { Schema } from "effect";
import { previewDocument } from "../src/html-rewriters.ts";
import { ShareCard, injectShareCard } from "../src/share-card.ts";

const decodeShareCard = Schema.decodeUnknownSync(ShareCard);

describe("ShareCard", () => {
  it("matches previewDocument byte-for-byte when description is absent or blank", () => {
    const doc =
      '<!doctype html><html><head><meta property="og:title" content="Spoofed"><title>Plan</title></head><body><p>Hi</p></body></html>';
    const expected = previewDocument(
      doc,
      "Plan <&>",
      "https://h.test/d/abc123def456/v/1/preview.png",
      "https://h.test/d/plan",
    );
    const withoutDesc = decodeShareCard({
      title: "Plan <&>",
      url: "https://h.test/d/plan",
      imageUrl: "https://h.test/d/abc123def456/v/1/preview.png",
    });
    const blankDesc = decodeShareCard({
      title: "Plan <&>",
      url: "https://h.test/d/plan",
      imageUrl: "https://h.test/d/abc123def456/v/1/preview.png",
      description: "   \n\t  ",
    });
    assert.strictEqual(injectShareCard(doc, withoutDesc), expected);
    assert.strictEqual(injectShareCard(doc, blankDesc), expected);
    assert.notInclude(expected, "og:description");
    assert.notInclude(expected, "twitter:description");
  });

  it("injects escaped description tags, strips author OG/Twitter tags, and ignores script text", () => {
    const doc =
      '<!doctype html><html><script>const fake = "<head>";</script>' +
      '<head lang="en">' +
      '<meta name="pressbed-chrome" content="off">' +
      '<meta property="og:description" content="Author spoof">' +
      '<meta name="TWITTER:IMAGE" content="broken-relative.png">' +
      "<title>Q4 Roadmap</title></head><body><p>Body</p></body></html>";
    const card = decodeShareCard({
      title: "Q4 Roadmap",
      url: "https://h.test/d/q4-roadmap",
      imageUrl: "https://h.test/d/abc123def456/v/2/preview.png",
      description: 'Plan & "goals" <2026>',
    });
    const out = injectShareCard(doc, card);
    assert.notInclude(out, "Author spoof");
    assert.notInclude(out, "broken-relative.png");
    assert.include(out, '<meta name="pressbed-chrome" content="off">');
    assert.include(
      out,
      '<meta property="og:description" content="Plan &amp; &quot;goals&quot; &lt;2026&gt;">',
    );
    assert.include(
      out,
      '<meta name="twitter:description" content="Plan &amp; &quot;goals&quot; &lt;2026&gt;">',
    );
    assert.include(out, '<script>const fake = "<head>";</script><head lang="en">\n<meta');
  });

  it("creates a head element with description tags when the document has no head", () => {
    const out = injectShareCard("<p>Fragment</p>", {
      title: "Fragment",
      url: "https://h.test/d/frag",
      imageUrl: "https://h.test/d/frag/v/1/preview.png",
      description: "Short note",
    });
    assert.isTrue(out.startsWith('<head>\n<meta property="og:type" content="article">'));
    assert.include(out, '<meta property="og:description" content="Short note">');
    assert.include(out, '<meta name="twitter:description" content="Short note">');
    assert.isTrue(out.endsWith("</head><p>Fragment</p>"));
  });
});
