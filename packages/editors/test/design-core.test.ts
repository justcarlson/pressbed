// @vitest-environment happy-dom
import { assert, describe, it } from "@effect/vitest";
import { createArtboard } from "../src/design/artboard.ts";
import { mergeProject } from "../src/design/merge.ts";
import {
  addBoard,
  patchBoard,
  diffProject,
  encodeProject,
  parseProject,
  projectFrom,
  removeBoard,
  type Project,
} from "../src/design/project.ts";
import { cleanCss, sanitizeBoard } from "../src/design/sanitize.ts";
import { BETA, CANVAS, seed } from "./design-fixture.ts";

const base = (): Project => {
  const files = seed();
  return projectFrom(files.get("project/canvas.json"), {
    "A.html": files.get("project/A.html"),
    "B.html": files.get("project/B.html"),
  });
};

const render = (html: string): HTMLElement => {
  const host = document.createElement("div");
  host.appendChild(sanitizeBoard(html));
  return host;
};

describe("sanitizeBoard (E41)", () => {
  it("drops script, handlers, script links and frames", () => {
    const host = render(
      '<h1 onclick="x()">Hi</h1><script>alert(1)</script><a href="javascript:alert(1)">a</a>' +
        '<img src="x" onerror="alert(1)"><iframe></iframe>' +
        '<a href=" jav&#x09;ascript:alert(1)">b</a><svg><script>alert(1)</script></svg>',
    );
    assert.isNull(host.querySelector("script"));
    assert.isNull(host.querySelector("iframe"));
    for (const el of host.querySelectorAll("*")) {
      for (const attr of el.getAttributeNames()) {
        assert.notMatch(attr, /^on/iu);
      }
      assert.notMatch(el.getAttribute("href") ?? "", /script:/iu);
    }
    assert.strictEqual(host.querySelector("h1")?.textContent, "Hi");
  });

  it("keeps plain markup and styles", () => {
    const host = render('<div style="color: red"><p>one</p><b>two</b></div>');
    assert.strictEqual(host.querySelectorAll("p, b").length, 2);
  });

  it("strips imports and remote urls from css", () => {
    const css = cleanCss(
      '@import url("https://x.test/a.css"); a { background: url(https://x.test/a.png) }',
    );
    assert.notInclude(css, "@import");
    assert.notInclude(css, "x.test");
  });

  it("drops a link to a stylesheet, fonts included (R1-2)", () => {
    const host = render(
      '<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter">' +
        '<link rel="stylesheet" href="style.css"><p>kept</p>',
    );
    assert.isNull(host.querySelector("link"));
    assert.strictEqual(host.querySelector("p")?.textContent, "kept");
  });

  // Each of these loads something once a browser has read the escapes and comments.
  const BYPASSES: ReadonlyArray<string> = [
    "@imp@import;ort url(https://x.test/a.css);",
    "@\\69 mport url(https://x.test/a.css);",
    "a{background:u\\rl(https://x.test/a.png)}",
    'a{background:url("\\68 ttps://x.test/a.png")}',
    'a{background:url(/*x*/"https://x.test/a.png")}',
    'a{background:image-set("https://x.test/a.png" 1x)}',
    'a{background:-webkit-image-set("https://x.test/a.png" 1x)}',
    "a{background:url(/api/secret)}",
    "a{background:url(../index.html)}",
    "a{background:url(//x.test/a.png)}",
    // A decoded backslash starts an escape of its own (R2-1).
    "@\\\\69 mport url(https://x.test/a.css);",
    "a{background:u\\\\72 l(https://x.test/a.png)}",
    'a{background:\\\\69 mage-set("https://x.test/a.png" 1x)}',
    "@\\5c 69 mport url(https://x.test/a.css);",
    "a{background:u\\5c 72 l(https://x.test/a.png)}",
    "a{background:\\5c 5c 5c 69 mage-set(https://x.test/a.png 1x)}",
  ];

  for (const css of BYPASSES) {
    it(`cleanCss leaves nothing that loads from ${JSON.stringify(css)} (R1-3)`, () => {
      const clean = cleanCss(css);
      assert.notMatch(clean, /@import|image-set|x\.test|\/api\/secret|\.\.\//iu);
      assert.notMatch(clean, /url\(\s*["']?(?:\/|[a-z][a-z0-9+.-]*:)/iu);
    });
  }

  it("cleanCss keeps a fragment and a relative picture", () => {
    const clean = cleanCss("a{fill:url(#g);background:url(img/a.png)}");
    assert.include(clean, 'url("#g")');
    assert.include(clean, 'url("img/a.png")');
  });

  it("an escaped paint value cannot point outside the graphic (R1-3)", () => {
    const host = render(
      '<svg><rect fill="u\\rl(https://x.test/a)"/><rect fill="url(#g)"/>' +
        '<rect fill="url(/api/secret)"/></svg>',
    );
    const fills = Array.from(host.querySelectorAll("rect"), (el) => el.getAttribute("fill"));
    assert.deepEqual(fills, [null, "url(#g)", null]);
  });
});

describe("artboard serialize (C4)", () => {
  it("keeps text beside the elements", () => {
    const art = createArtboard("T.html", document.createElement("div"));
    art.mount("before<b>bold</b> between <i>it</i>after");
    const out = art.serialize();
    for (const part of ["before", " between ", "after", "<b>bold</b>"]) {
      assert.include(out, part);
    }
  });
});

describe("a name that is on every object (R1-5)", () => {
  const text = JSON.stringify({
    canvas: {
      boards: { "A.html": { x: 0, y: 0, w: 100, h: 100 } },
      order: ["toString", "A.html"],
      notes: {},
    },
    boards: { "A.html": "<p>a</p>", toString: "x", constructor: "y" },
  });

  it("is not a board of the canvas", () => {
    const project = parseProject(text);
    assert.deepEqual([...project.canvas.order], ["A.html"]);
    assert.deepEqual(Object.keys(project.files), ["A.html"]);
  });

  it("is not a board to merge or to write", () => {
    const project = parseProject(text);
    const merged = mergeProject({ base: project, local: project, remote: project });
    assert.deepEqual([...merged.project.canvas.order], ["A.html"]);
    assert.deepEqual(diffProject(project, parseProject(encodeProject(project))), {});
  });
});

describe("mergeProject", () => {
  const edit = (project: Project, name: string, html: string): Project => ({
    ...project,
    files: { ...project.files, [name]: html },
  });

  it("takes the remote where the page changed nothing", () => {
    const merged = mergeProject({
      base: base(),
      local: base(),
      remote: edit(base(), "B.html", "<h1>Theirs</h1>"),
    });
    assert.strictEqual(merged.project.files["B.html"], "<h1>Theirs</h1>");
    assert.deepEqual(merged.copies, []);
  });

  it("keeps both sides of a clash, the page's as a copy", () => {
    const merged = mergeProject({
      base: base(),
      local: edit(base(), "A.html", "<h1>Mine</h1>"),
      remote: edit(base(), "A.html", "<h1>Theirs</h1>"),
    });
    assert.deepEqual(merged.copies, ["A-mine.html"]);
    assert.strictEqual(merged.project.files["A.html"], "<h1>Theirs</h1>");
    assert.strictEqual(merged.project.files["A-mine.html"], "<h1>Mine</h1>");
    assert.strictEqual(merged.project.canvas.boards["A-mine.html"]?.title, "A (my edit)");
  });

  it("keeps a board the page added and one the remote added", () => {
    const board = { x: 0, y: 700, w: 400, h: 300 };
    const local = addBoard(base(), "C.html", board, "<p>c</p>");
    const remote = addBoard(base(), "D.html", board, "<p>d</p>");
    const merged = mergeProject({ base: base(), local, remote });
    assert.sameMembers([...merged.project.canvas.order], ["A.html", "B.html", "C.html", "D.html"]);
  });

  it("honours a board the page removed", () => {
    const merged = mergeProject({
      base: base(),
      local: removeBoard(base(), "B.html"),
      remote: base(),
    });
    assert.deepEqual([...merged.project.canvas.order], ["A.html"]);
  });

  it("does not delete a board the remote changed since the base (R1-4)", () => {
    const html = mergeProject({
      base: base(),
      local: removeBoard(base(), "B.html"),
      remote: edit(base(), "B.html", "<h1>Theirs</h1>"),
    });
    assert.strictEqual(html.project.files["B.html"], "<h1>Theirs</h1>");
    assert.include([...html.project.canvas.order], "B.html");

    const moved = base();
    const meta = mergeProject({
      base: base(),
      local: removeBoard(base(), "B.html"),
      remote: patchBoard(moved, "B.html", { x: 900 }),
    });
    assert.strictEqual(meta.project.canvas.boards["B.html"]?.x, 900);
    assert.strictEqual(meta.project.files["B.html"], BETA);
  });

  it("keeps the remote's place for the original and the page's for the copy (R1-4)", () => {
    const merged = mergeProject({
      base: base(),
      local: patchBoard(edit(base(), "A.html", "<h1>Mine</h1>"), "A.html", {
        x: 50,
        title: "Mine",
      }),
      remote: patchBoard(edit(base(), "A.html", "<h1>Theirs</h1>"), "A.html", {
        x: 900,
        title: "Theirs",
      }),
    });
    assert.deepEqual(merged.copies, ["A-mine.html"]);
    assert.deepEqual(
      [merged.project.canvas.boards["A.html"]?.x, merged.project.canvas.boards["A.html"]?.title],
      [900, "Theirs"],
    );
    const copy = merged.project.canvas.boards["A-mine.html"];
    assert.strictEqual(copy?.x, 50);
    assert.strictEqual(copy?.title, "Mine (my edit)");
  });

  it("keeps the page's file for a board the remote no longer has (R1-4)", () => {
    const merged = mergeProject({
      base: base(),
      local: patchBoard(base(), "B.html", { x: 700 }),
      remote: removeBoard(base(), "B.html"),
    });
    assert.strictEqual(merged.project.canvas.boards["B.html"]?.x, 700);
    assert.strictEqual(merged.project.files["B.html"], BETA);
  });
});

describe("diffProject (E35)", () => {
  it("writes nothing when nothing changed, even after a remove and a restore", () => {
    const committed = base();
    const restored = parseProject(encodeProject(committed));
    assert.deepEqual(diffProject(committed, restored), {});
    const gone = parseProject(encodeProject(removeBoard(committed, "B.html")));
    assert.strictEqual(diffProject(committed, gone)["project/B.html"], null);
    // Undone, the page holds the committed project again and the diff is empty.
    assert.deepEqual(diffProject(committed, committed), {});
  });

  it("names a new board and the canvas, and removes a gone board with null once", () => {
    const next = addBoard(
      removeBoard(base(), "B.html"),
      "C.html",
      CANVAS.boards["A.html"] ?? { x: 0, y: 0, w: 1, h: 1 },
      "<p>c</p>",
    );
    const writes = diffProject(base(), next);
    assert.strictEqual(writes["project/B.html"], null);
    assert.strictEqual(writes["project/C.html"], "<p>c</p>");
    assert.isString(writes["project/canvas.json"]);
  });
});
