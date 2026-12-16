// @vitest-environment happy-dom
import { describe, expect, it } from "@effect/vitest";
import {
  CANVAS_PATH,
  addSlide,
  changedFiles,
  deckFromFiles,
  deleteSlide,
  duplicateSlide,
  isSlideName,
  moveSlide,
  parseDeck,
  serializeDeck,
  setNotes,
  starterDeck,
  type Deck,
} from "../src/slides/deck.ts";
import { sanitizeSlideHtml } from "../src/slides/sanitize.ts";

const three = (): Deck => {
  const two = addSlide(addSlide(starterDeck("Talk")).deck).deck;
  return two;
};

describe("deck defaults", () => {
  it("puts a new slide at 1280 × 720 to the right of the last one, 80 apart", () => {
    const first = addSlide(starterDeck("Talk"));
    const second = addSlide(first.deck);
    expect(first.deck.boards[first.name]).toEqual({ x: 1360, y: 0, w: 1280, h: 720 });
    expect(second.deck.boards[second.name]).toEqual({ x: 2720, y: 0, w: 1280, h: 720 });
    expect(second.deck.order).toEqual(["Slide", "Slide-2", "Slide-3"]);
  });

  it("keeps 1280 × 720 for a slide added after an odd-sized one", () => {
    const odd: Deck = {
      ...starterDeck("Talk"),
      boards: { Slide: { x: 0, y: 0, w: 640, h: 400 } },
    };
    const added = addSlide(odd);
    expect(added.deck.boards[added.name]).toEqual({ x: 720, y: 0, w: 1280, h: 720 });
  });

  it("inserts the new slide after the one asked for but places it at the right edge", () => {
    const deck = three();
    const added = addSlide(deck, { after: "Slide" });
    expect(added.deck.order).toEqual(["Slide", added.name, "Slide-2", "Slide-3"]);
    expect(added.deck.boards[added.name]?.x).toBe(4080);
  });
});

describe("changes to a deck", () => {
  it("refuses to delete the last slide", () => {
    expect(deleteSlide(starterDeck("Talk"), "Slide")).toBeUndefined();
  });

  it("drops the slide, its notes and its body", () => {
    const deck = setNotes(three(), "Slide-2", "say hi");
    const smaller = deck === undefined ? undefined : deleteSlide(deck, "Slide-2");
    expect(smaller?.order).toEqual(["Slide", "Slide-3"]);
    expect(smaller?.notes).toEqual({});
    expect(smaller !== undefined && "Slide-2" in smaller.slides).toBe(false);
  });

  it("makes no move past either end", () => {
    const deck = three();
    expect(moveSlide(deck, "Slide", -1)).toBeUndefined();
    expect(moveSlide(deck, "Slide-3", 1)).toBeUndefined();
    expect(moveSlide(deck, "Slide", 1)?.order).toEqual(["Slide-2", "Slide", "Slide-3"]);
  });

  it("copies the slide and its notes right after it, under a new name", () => {
    const noted = setNotes(three(), "Slide-2", "say hi");
    const copy = noted === undefined ? undefined : duplicateSlide(noted, "Slide-2");
    expect(copy?.deck.order).toEqual(["Slide", "Slide-2", "Slide-2-copy", "Slide-3"]);
    expect(copy?.deck.notes["Slide-2-copy"]).toBe("say hi");
    expect(copy?.deck.slides["Slide-2-copy"]).toBe(copy?.deck.slides["Slide-2"]);
  });

  it("treats empty notes as no notes, and the same notes as no change", () => {
    const deck = three();
    expect(setNotes(deck, "Slide", "")).toBeUndefined();
    const noted = setNotes(deck, "Slide", "x");
    expect(noted === undefined ? undefined : setNotes(noted, "Slide", "x")).toBeUndefined();
    expect(noted === undefined ? undefined : setNotes(noted, "Slide", "")?.notes).toEqual({});
  });

  it("round-trips through its text", () => {
    const deck = three();
    expect(parseDeck(serializeDeck(deck))).toEqual(deck);
    expect(parseDeck("not json")).toBeUndefined();
  });
});

describe("a deck from the files of an artifact", () => {
  const canvas = (value: object): string => JSON.stringify(value);

  it("keeps the saved order, adds a forgotten board by its place, and drops bad names", () => {
    const deck = deckFromFiles(
      canvas({
        title: "T",
        order: ["B", "ghost", "B", "../evil"],
        boards: {
          A: { x: 1500, y: 0, w: 1280, h: 720 },
          B: { x: 0, y: 0, w: 1280, h: 720 },
          C: { x: 800, y: 0, w: 1280, h: 720 },
          "../evil": { x: 0, y: 0, w: 1, h: 1 },
        },
        notes: { B: "n", gone: "x", C: "" },
      }),
      (name) => `<p>${name}</p>`,
    );
    expect(deck?.order).toEqual(["B", "C", "A"]);
    expect(deck?.notes).toEqual({ B: "n" });
    expect(deck?.slides.C).toBe("<p>C</p>");
  });

  it("is not a deck when the canvas is not", () => {
    expect(deckFromFiles("{", () => "")).toBeUndefined();
    expect(deckFromFiles(canvas({ boards: { A: { x: "1" } } }), () => "")).toBeUndefined();
  });

  it("writes only the files that changed", () => {
    const before = three();
    const edited = { ...before, slides: { ...before.slides, "Slide-2": "<h1>New</h1>" } };
    expect(Object.keys(changedFiles(before, edited))).toEqual(["project/Slide-2.html"]);
    const moved = moveSlide(before, "Slide", 1) ?? before;
    expect(Object.keys(changedFiles(before, moved))).toEqual([CANVAS_PATH]);
    expect(Object.keys(changedFiles(undefined, before)).slice().sort()).toEqual(
      [CANVAS_PATH, "project/Slide-2.html", "project/Slide-3.html", "project/Slide.html"]
        .slice()
        .sort(),
    );
  });

  it("allows only plain file names for a slide", () => {
    expect(isSlideName("Slide-2")).toBe(true);
    for (const bad of ["", "../x", "a/b", ".hidden", "canvas", "a..b", "x."]) {
      expect(isSlideName(bad)).toBe(false);
    }
  });
});

describe("a slide from an artifact is data, not markup to trust", () => {
  const clean = (html: string): string => sanitizeSlideHtml(html);

  it("drops scripts, embeds, styles and forms with what is inside them", () => {
    const out = clean(
      '<h1>Hi</h1><script>alert(1)</script><embed src="x"><style>*{}</style><form><input></form><object data="x"></object><p>ok</p>',
    );
    expect(out).toBe("<h1>Hi</h1><p>ok</p>");
  });

  it("strips event handlers and unsafe addresses", () => {
    const out = clean(
      '<p onclick="x()" class="big" style="color:red">a</p><a href="javascript:alert(1)">bad</a><a href="https://ok.example/x">good</a><img src="https://evil/x.png" onerror="x()"><img src="img/a.png" onerror="x()">',
    );
    expect(out).not.toMatch(/onclick|onerror|javascript|evil/u);
    expect(out).toContain('<p class="big" style="color:red">a</p>');
    expect(out).toContain("bad");
    expect(out).toContain('<a href="https://ok.example/x"');
    expect(out).toContain('<img src="img/a.png">');
  });

  it("keeps a safe style, and drops the declarations that load or run", () => {
    const out = clean(
      '<div style="color: #fff; background: url(https://evil/x); width: expression(alert(1)); margin: 0">x</div>',
    );
    expect(out).toContain('style="color: #fff; margin: 0"');
    expect(out).not.toMatch(/url|expression|evil/u);
  });

  it("keeps plain SVG shapes and drops the ones that load or script", () => {
    const out = clean(
      '<svg viewBox="0 0 10 10" onload="x()"><rect x="1" y="1" width="5" height="5" fill="#f00"></rect><script>x()</script><foreignObject><p>x</p></foreignObject><image href="https://evil/a.png"></image><use href="#a"></use><circle r="2" fill="url(https://evil/a)"></circle></svg>',
    );
    expect(out).toContain("<svg");
    expect(out).toContain("<rect");
    expect(out).not.toMatch(/onload|script|foreignObject|image|evil|<use/iu);
  });

  it("does not turn an unknown element into markup", () => {
    expect(clean("<blink>x</blink><marquee>y</marquee>")).toBe("xy");
  });
});
