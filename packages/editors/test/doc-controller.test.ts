// @vitest-environment happy-dom
import { describe, expect, it, vi } from "@effect/vitest";
import {
  createDocController,
  type DocController,
  type DocPorts,
  type DocReflect,
} from "../src/doc/controller.ts";
import { caretTo } from "../src/doc/dom.ts";

interface Made {
  readonly controller: DocController;
  readonly edits: Array<string>;
  readonly reports: Array<DocReflect>;
  readonly links: Array<string>;
}

// happy-dom has no editing commands; the controller only needs them to exist.
const shimCommands = (): void => {
  Object.defineProperty(document, "execCommand", { value: () => true, configurable: true });
  Object.defineProperty(document, "queryCommandState", {
    value: () => false,
    configurable: true,
  });
};

const make = (canEdit = true): Made => {
  shimCommands();
  const host = document.createElement("div");
  document.body.append(host);
  const edits: Array<string> = [];
  const reports: Array<DocReflect> = [];
  const links: Array<string> = [];
  const ports: DocPorts = {
    canEdit,
    edit: (html) => edits.push(html),
    undo: () => undefined,
    redo: () => undefined,
    upload: () => Promise.resolve(undefined),
    report: (state) => reports.push(state),
    openLink: (url) => links.push(url),
    ask: () => null,
  };
  return { controller: createDocController(host, ports), edits, reports, links };
};

const click = (target: Element, offsetX = 10): void => {
  const event = new MouseEvent("click", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "offsetX", { value: offsetX });
  target.dispatchEvent(event);
};

describe("replace", () => {
  it("puts a new document in and skips one that matches", () => {
    const { controller } = make();
    controller.replace("<h1>One</h1>");
    expect(controller.html()).toBe("<h1>One</h1>");
    controller.replace("<h1>One</h1>");
    expect(controller.html()).toBe("<h1>One</h1>");
  });

  it("leaves the writing alone when an edit came while the caller waited", () => {
    const { controller } = make();
    controller.replace('<ul><li data-todo="">x</li></ul>');
    const seq = controller.seq();
    // A checklist toggle is an edit made here: it moves the count.
    click(controller.root.querySelector("li") ?? controller.root, -5);
    expect(controller.seq()).toBe(seq + 1);
    const before = controller.html();
    controller.replace("<p>remote</p>", seq);
    expect(controller.html()).toBe(before);
    controller.replace("<p>remote</p>", seq + 1);
    expect(controller.html()).toBe("<p>remote</p>");
  });

  it("forgets the selected picture when a remote version replaces the page", () => {
    const { controller, reports, edits } = make();
    controller.replace('<figure class="media size-medium"><img src="img/a.png"></figure><p>a</p>');
    caretTo(controller.root, 0);
    click(controller.root.querySelector("img") ?? controller.root);
    expect(controller.selectedMedia()?.tagName).toBe("FIGURE");
    expect(reports.at(-1)?.media).toBe(true);

    const old = controller.root.querySelector("figure");
    expect(old?.classList.contains("media-selected")).toBe(true);
    controller.replace('<figure class="media size-medium"><img src="img/a.png"></figure><p>b</p>');
    // The old picture is let go, not just left behind in the page that was swapped out.
    expect(old?.classList.contains("media-selected")).toBe(false);
    expect(controller.selectedMedia()).toBeNull();
    expect(controller.root.querySelector(".media-selected")).toBeNull();
    expect(reports.at(-1)?.media).toBe(false);

    // The picture tools now do nothing: no edit reaches the machine.
    controller.restyle("wide");
    controller.restyle("delete");
    expect(edits).toEqual([]);
    expect(controller.html()).toContain('<img src="img/a.png">');
  });
});

describe("checklist", () => {
  it("toggles an item from its box and reports the edit", () => {
    const { controller, edits } = make();
    controller.replace('<ul><li data-todo="">buy milk</li></ul>');
    const item = controller.root.querySelector("li");
    expect(item).not.toBeNull();
    click(item ?? controller.root, -8);
    expect(item?.getAttribute("data-todo")).toBe("done");
    click(item ?? controller.root, -8);
    expect(item?.getAttribute("data-todo")).toBe("");
    expect(edits).toHaveLength(2);
    expect(edits[0]).toContain('data-todo="done"');
  });

  it("ignores a click on the text of the item", () => {
    const { controller, edits } = make();
    controller.replace('<ul><li data-todo="">buy milk</li></ul>');
    click(controller.root.querySelector("li") ?? controller.root, 12);
    expect(edits).toEqual([]);
  });
});

describe("embed", () => {
  const embed = (service: string, id: string): string =>
    `<figure data-embed="${service}" data-id="${id}"><button type="button" class="embed-button"><b>▶</b></button></figure>`;

  it("loads only a frame on an allowlisted host", () => {
    // happy-dom reports that it will not fetch the frame page; that is expected here.
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { controller } = make();
    controller.replace(embed("youtube", "dQw4w9WgXcQ"));
    click(controller.root.querySelector(".embed-button") ?? controller.root);
    const frame = controller.root.querySelector("iframe");
    expect(frame?.src).toBe("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1");
    // The saved form is the play button again, never the frame.
    expect(controller.html()).not.toContain("iframe");
    quiet.mockRestore();
  });

  it("refuses a service or an id that is not on the list", () => {
    const { controller } = make();
    controller.replace(embed("evil", "dQw4w9WgXcQ"));
    click(controller.root.querySelector(".embed-button") ?? controller.root);
    expect(controller.root.querySelector("iframe")).toBeNull();
    controller.replace(embed("youtube", '"><script>'));
    click(controller.root.querySelector(".embed-button") ?? controller.root);
    expect(controller.root.querySelector("iframe")).toBeNull();
  });
});

describe("view only", () => {
  it("cannot be edited and ignores commands", () => {
    const { controller, edits } = make(false);
    controller.replace("<p>a</p>");
    expect(controller.root.getAttribute("contenteditable")).toBe("false");
    controller.command("h1");
    expect(edits).toEqual([]);
    controller.setCanEdit(true);
    expect(controller.root.getAttribute("contenteditable")).not.toBe("false");
  });
});

describe("links", () => {
  it("opens a link only with Ctrl held and only for web or mail addresses", () => {
    const { controller, links } = make();
    controller.replace(
      '<p><a href="https://example.com/">web</a><a href="javascript:alert(1)">bad</a></p>',
    );
    const [web, bad] = Array.from(controller.root.querySelectorAll("a"));
    const press = (target: Element | undefined, ctrlKey: boolean): void => {
      target?.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey }));
    };
    press(web, false);
    press(bad, true);
    expect(links).toEqual([]);
    press(web, true);
    expect(links).toEqual(["https://example.com/"]);
  });
});
