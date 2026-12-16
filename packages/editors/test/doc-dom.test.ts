// @vitest-environment happy-dom
import { describe, expect, it } from "@effect/vitest";
import {
  caretAt,
  caretTo,
  closestWithin,
  headingOf,
  rangeFromPoint,
  readDocHtml,
  type PointDocument,
} from "../src/doc/dom.ts";

const ZERO = String.fromCharCode(0x200b);

const host = (html: string, attach = true): HTMLElement => {
  const root = document.createElement("article");
  root.innerHTML = html;
  if (attach) {
    document.body.append(root);
  }
  return root;
};

describe("readDocHtml", () => {
  it("turns a loaded embed back into its play button", () => {
    const root = host('<figure data-embed="vimeo" data-id="1"><iframe></iframe></figure>', false);
    const html = readDocHtml(root);
    expect(html).not.toContain("iframe");
    expect(html).toContain('class="embed-button"');
    expect(html).toContain("Play on Vimeo");
  });

  it("drops the selection mark and zero-width spaces", () => {
    const root = host(
      `<figure class="size-wide media-selected"><img src="img/a.png"></figure><p>a${ZERO}b</p>`,
    );
    const html = readDocHtml(root);
    expect(html).not.toContain("media-selected");
    expect(html).toContain("size-wide");
    expect(html).toContain("<p>ab</p>");
  });

  it("does not change the live page", () => {
    const root = host('<figure class="media-selected"></figure>');
    readDocHtml(root);
    expect(root.querySelector(".media-selected")).not.toBeNull();
  });
});

describe("headingOf", () => {
  it("reads the first title as plain text", () => {
    expect(headingOf("<p>x</p><h1>Fish &amp; <b>chips</b></h1><h1>Two</h1>")).toBe("Fish & chips");
    expect(headingOf("<p>none</p>")).toBe("");
  });
});

describe("caret", () => {
  it("counts characters and puts the caret back", () => {
    const root = host("<p>hello</p><p>world</p>");
    caretTo(root, 8);
    expect(caretAt(root)).toBe(8);
    caretTo(root, -1);
    expect(caretAt(root)).toBe(8);
  });

  it("is -1 outside the root", () => {
    const root = host("<p>a</p>");
    const other = host("<p>b</p>");
    caretTo(other, 1);
    expect(caretAt(root)).toBe(-1);
  });
});

describe("closestWithin", () => {
  it("never answers with the root or anything outside it", () => {
    const root = host("<ul><li>x</li></ul>");
    const text = root.querySelector("li")?.firstChild;
    expect(closestWithin(root, text, "li")?.tagName).toBe("LI");
    expect(closestWithin(root, text, "article")).toBeNull();
    expect(closestWithin(root, null, "li")).toBeNull();
  });
});

describe("rangeFromPoint", () => {
  const text = document.createTextNode("abcdef");

  it("uses caretPositionFromPoint when that is all there is (Firefox)", () => {
    const stand: PointDocument = {
      caretPositionFromPoint: () => ({ offsetNode: text, offset: 3 }),
      createRange: () => document.createRange(),
    };
    const range = rangeFromPoint(stand, 1, 2);
    expect(range?.startContainer).toBe(text);
    expect(range?.startOffset).toBe(3);
    expect(range?.collapsed).toBe(true);
  });

  it("falls back to caretRangeFromPoint when that is all there is (older WebKit and Blink)", () => {
    const given = document.createRange();
    const stand: PointDocument = {
      caretRangeFromPoint: () => given,
      createRange: () => document.createRange(),
    };
    expect(rangeFromPoint(stand, 1, 2)).toBe(given);
  });

  it("falls back when the standard lookup finds nothing", () => {
    const given = document.createRange();
    const stand: PointDocument = {
      caretPositionFromPoint: () => null,
      caretRangeFromPoint: () => given,
      createRange: () => document.createRange(),
    };
    expect(rangeFromPoint(stand, 0, 0)).toBe(given);
  });

  it("is null when neither lookup exists", () => {
    expect(rangeFromPoint({ createRange: () => document.createRange() }, 0, 0)).toBeNull();
  });
});
