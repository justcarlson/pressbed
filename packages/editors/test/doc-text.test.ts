// @vitest-environment happy-dom
import { describe, expect, it } from "@effect/vitest";
import {
  EMBED_HOSTS,
  embedFigureHtml,
  embedSrc,
  isEmbedId,
  parseEmbedUrl,
} from "../src/doc/embed.ts";
import {
  escapeHtml,
  inlineMarkdown,
  linesToHtml,
  looksLikeMarkdown,
  markdownToHtml,
} from "../src/doc/markdown.ts";
import { tidyHtml } from "../src/doc/tidy.ts";

describe("markdown", () => {
  it("makes headings, capped at three levels", () => {
    expect(markdownToHtml("# One\n## Two\n###### Six")).toBe(
      "<h1>One</h1><h2>Two</h2><h3>Six</h3>",
    );
  });

  it("joins the lines of a paragraph and splits on a blank line", () => {
    expect(markdownToHtml("a\nb\n\nc")).toBe("<p>a b</p><p>c</p>");
  });

  it("reads marks inside a line", () => {
    expect(inlineMarkdown("**b** *i* `c` [x](https://a.test/p)")).toBe(
      '<b>b</b> <i>i</i> <code>c</code> <a href="https://a.test/p">x</a>',
    );
  });

  it("makes bulleted, numbered and checklist items", () => {
    expect(markdownToHtml("- a\n- b")).toBe("<ul><li>a</li><li>b</li></ul>");
    expect(markdownToHtml("1. a\n2) b")).toBe("<ol><li>a</li><li>b</li></ol>");
    expect(markdownToHtml("- [ ] open\n- [x] shut")).toBe(
      '<ul><li data-todo="">open</li><li data-todo="done">shut</li></ul>',
    );
  });

  it("makes code blocks, rules and quotes", () => {
    expect(markdownToHtml("```\n<b>x</b>\n```")).toBe("<pre>&#60;b&#62;x&#60;/b&#62;</pre>");
    expect(markdownToHtml("---")).toBe("<hr>");
    expect(markdownToHtml("> hi")).toBe("<blockquote>hi</blockquote>");
  });

  it("makes a table from a header, a rule and rows", () => {
    expect(markdownToHtml("| a | b |\n|---|---|\n| 1 | 2 |")).toBe(
      "<table><tbody><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr></tbody></table>",
    );
  });

  it("escapes markup and refuses a script link", () => {
    expect(markdownToHtml("<script>alert(1)</script>")).toBe(
      "<p>&#60;script&#62;alert(1)&#60;/script&#62;</p>",
    );
    expect(inlineMarkdown("[x](javascript:alert(1))")).not.toContain("<a ");
    expect(escapeHtml('a"b')).toBe("a&#34;b");
  });

  it("tells Markdown from plain text", () => {
    expect(looksLikeMarkdown("# Title")).toBe(true);
    expect(looksLikeMarkdown("some **bold** words")).toBe(true);
    expect(looksLikeMarkdown("just words\nand more words")).toBe(false);
    expect(linesToHtml("a\n\nb")).toBe("<p>a</p><p>b</p>");
  });
});

describe("embed", () => {
  it("accepts YouTube and Vimeo links only", () => {
    expect(parseEmbedUrl("https://youtu.be/dQw4w9WgXcQ")).toEqual({
      kind: "ok",
      service: "youtube",
      id: "dQw4w9WgXcQ",
    });
    expect(parseEmbedUrl("https://www.youtube.com/watch?v=dQw4w9WgXcQ")).toEqual({
      kind: "ok",
      service: "youtube",
      id: "dQw4w9WgXcQ",
    });
    expect(parseEmbedUrl("https://www.youtube.com/shorts/abcdefghijk")).toEqual({
      kind: "ok",
      service: "youtube",
      id: "abcdefghijk",
    });
    expect(parseEmbedUrl("https://vimeo.com/123456789")).toEqual({
      kind: "ok",
      service: "vimeo",
      id: "123456789",
    });
  });

  it("refuses other hosts, other schemes and bad ids", () => {
    for (const bad of [
      "http://youtu.be/dQw4w9WgXcQ",
      "https://evil.test/watch?v=dQw4w9WgXcQ",
      "https://youtube.com.evil.test/watch?v=dQw4w9WgXcQ",
      "https://notyoutube.com/watch?v=dQw4w9WgXcQ",
      "https://vimeo.com/abc",
      "https://www.youtube.com/watch?v=a",
      "javascript:alert(1)",
      "data:text/html,x",
    ]) {
      expect(parseEmbedUrl(bad).kind).toBe("error");
    }
    expect(parseEmbedUrl("not a url")).toEqual({
      kind: "error",
      message: "Enter a YouTube or Vimeo URL.",
    });
  });

  it("frames only the two allowlisted hosts", () => {
    expect(EMBED_HOSTS).toEqual({
      youtube: "https://www.youtube-nocookie.com",
      vimeo: "https://player.vimeo.com",
    });
    expect(embedSrc("youtube", "dQw4w9WgXcQ")).toBe(
      "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1",
    );
    expect(embedSrc("vimeo", "123456789")).toBe("https://player.vimeo.com/video/123456789");
    expect(embedSrc("youtube", "../../x")).toBeUndefined();
    expect(embedSrc("vimeo", "dQw4w9WgXcQ")).toBeUndefined();
    expect(isEmbedId("vimeo", "12345")).toBe(false);
  });

  it("saves an embed as a play button with no frame", () => {
    const html = embedFigureHtml("youtube", "dQw4w9WgXcQ");
    expect(html).toContain('data-embed="youtube"');
    expect(html).toContain("embed-button");
    expect(html).not.toContain("<iframe");
  });
});

describe("tidy", () => {
  it("strips script, style and frames with their content", () => {
    const out = tidyHtml(
      '<p>a</p><script>alert(1)</script><style>p{}</style><object data="https://x.test"></object><img src=x onerror=alert(1)>',
    );
    expect(out).toBe("<p>a</p>");
  });

  it("strips event handlers and style attributes", () => {
    const out = tidyHtml('<p onclick="x()" style="color:red" class="c" id="i">hi</p>');
    expect(out).toBe("<p>hi</p>");
  });

  it("keeps a safe link and unwraps a javascript: link", () => {
    expect(tidyHtml('<a href="https://a.test/x" onclick="x()">ok</a>')).toBe(
      '<a href="https://a.test/x">ok</a>',
    );
    expect(tidyHtml('<a href="javascript:alert(1)">bad</a>')).toBe("bad");
    expect(tidyHtml('<a href=" JavaScript:alert(1)">bad</a>')).toBe("bad");
    expect(tidyHtml('<a href="data:text/html,x">bad</a>')).toBe("bad");
  });

  it("maps other tags to the ones a document holds", () => {
    expect(tidyHtml("<strong>b</strong><em>i</em><del>s</del>")).toBe("<b>b</b><i>i</i><s>s</s>");
    expect(tidyHtml("<h5>x</h5>")).toBe("<h3>x</h3>");
    expect(tidyHtml("<div>a</div><div><p>b</p></div>")).toBe("<p>a</p><p>b</p>");
    expect(tidyHtml('<span style="font-weight:700">x</span> y')).toBe("<b>x</b> y");
    expect(tidyHtml('<b style="font-weight:normal">x</b>')).toBe("x");
  });

  it("keeps a checklist state and table spans, and nothing else", () => {
    expect(tidyHtml('<ul><li data-todo="done" data-x="1">a</li></ul>')).toBe(
      '<ul><li data-todo="done">a</li></ul>',
    );
    expect(tidyHtml('<ul><li data-todo="javascript:1">a</li></ul>')).toBe("<ul><li>a</li></ul>");
    expect(tidyHtml('<table><tbody><tr><td colspan="2">a</td></tr></tbody></table>')).toBe(
      '<table><tbody><tr><td colspan="2">a</td></tr></tbody></table>',
    );
  });

  it("drops form controls, svg and comments", () => {
    expect(tidyHtml('<!-- c --><svg onload="x()"><circle/></svg><button>b</button><p>k</p>')).toBe(
      "<p>k</p>",
    );
  });
});
