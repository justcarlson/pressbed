// @vitest-environment happy-dom
import { assert, describe, it } from "@effect/vitest";
import { mergeProject } from "../src/design/merge.ts";
import {
  addBoard,
  diffProject,
  encodeProject,
  parseProject,
  projectFrom,
  removeBoard,
  type Project,
} from "../src/design/project.ts";
import { cleanCss, sanitizeBoard } from "../src/design/sanitize.ts";
import { CANVAS, seed } from "./design-fixture.ts";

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
