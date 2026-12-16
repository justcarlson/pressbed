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
  readonly uploads: Array<File>;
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
  const uploads: Array<File> = [];
  const ports: DocPorts = {
    canEdit,
    edit: (html) => edits.push(html),
    undo: () => undefined,
    redo: () => undefined,
    upload: (file) => {
      uploads.push(file);
      return Promise.resolve("img/up.png");
    },
    report: (state) => reports.push(state),
    openLink: (url) => links.push(url),
    ask: () => null,
  };
  return { controller: createDocController(host, ports), edits, reports, links, uploads };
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
    click(controller.root.querySelector("li") ?? controller.root, 12);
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
    // The box sits inside the left padding of the item, so a click on it has a positive offset.
    click(item ?? controller.root, 12);
    expect(item?.getAttribute("data-todo")).toBe("done");
    click(item ?? controller.root, 12);
    expect(item?.getAttribute("data-todo")).toBe("");
    expect(edits).toHaveLength(2);
    expect(edits[0]).toContain('data-todo="done"');
  });

  it("ignores a click on the text of the item, past the padding that holds the box", () => {
    const { controller, edits } = make();
    controller.replace('<ul><li data-todo="">buy milk</li></ul>');
    click(controller.root.querySelector("li") ?? controller.root, 40);
    expect(edits).toEqual([]);
    // Left of the item is outside it.
    click(controller.root.querySelector("li") ?? controller.root, -8);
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

  const dropOf = (file: File): Event => {
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", { value: { files: [file] } });
    return event;
  };

  const pasteOf = (data: Readonly<Record<string, string>>, files: Array<File> = []): Event => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: { getData: (type: string) => data[type] ?? "", files },
    });
    return event;
  };

  const MEDIA = '<figure class="media size-medium"><img src="img/a.png"></figure><p>a</p>';

  it("takes no dropped picture and no pasted text", () => {
    const { controller, edits, uploads } = make(false);
    controller.replace("<p>a</p>");
    const picture = new File(["x"], "a.png", { type: "image/png" });
    const drop = dropOf(picture);
    controller.root.dispatchEvent(drop);
    // The browser must not open the file in place of the page either.
    expect(drop.defaultPrevented).toBe(true);
    const paste = pasteOf({ "text/html": "<b>x</b>", "text/plain": "x" });
    controller.root.dispatchEvent(paste);
    controller.root.dispatchEvent(pasteOf({}, [picture]));
    expect(uploads).toEqual([]);
    expect(edits).toEqual([]);
    expect(controller.html()).toBe("<p>a</p>");
  });

  it("makes no edit when the browser reports input or a checklist box is pressed", () => {
    const { controller, edits } = make(false);
    controller.replace('<ul><li data-todo="">buy milk</li></ul>');
    const before = controller.html();
    controller.root.dispatchEvent(new Event("input", { bubbles: true }));
    click(controller.root.querySelector("li") ?? controller.root, 12);
    expect(edits).toEqual([]);
    expect(controller.html()).toBe(before);
    expect(controller.seq()).toBe(0);
  });

  it("leaves Tab and Enter to the browser and changes nothing", () => {
    const { controller, edits } = make(false);
    controller.replace("<pre>a\n</pre>");
    caretTo(controller.root, 2);
    const before = controller.html();
    for (const init of [
      { key: "Tab", code: "Tab" },
      { key: "Enter", code: "Enter" },
    ]) {
      const event = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
      controller.root.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    }
    expect(controller.html()).toBe(before);
    expect(edits).toEqual([]);
  });

  it("cannot select, restyle or remove a picture", () => {
    const { controller, edits } = make(false);
    controller.replace(MEDIA);
    click(controller.root.querySelector("img") ?? controller.root);
    expect(controller.selectedMedia()).toBeNull();
    controller.restyle("delete");
    controller.restyle("small");
    expect(controller.root.querySelector("figure")).not.toBeNull();
    expect(controller.root.querySelector("figure.size-small")).toBeNull();
    expect(edits).toEqual([]);
  });

  it("restyles a picture for a writer, so the guard is not the cause", () => {
    const { controller, edits } = make();
    controller.replace(MEDIA);
    click(controller.root.querySelector("img") ?? controller.root);
    expect(controller.selectedMedia()).not.toBeNull();
    controller.restyle("small");
    expect(controller.root.querySelector("figure.size-small")).not.toBeNull();
    expect(edits).toHaveLength(1);
  });

  it("shows no hint on an empty line", () => {
    const empty = (canEdit: boolean): boolean | undefined => {
      const { controller } = make(canEdit);
      controller.replace("<p><br></p>");
      const line = controller.root.querySelector("p");
      document.getSelection()?.collapse(line, 0);
      document.dispatchEvent(new Event("selectionchange"));
      const node = controller.root.parentElement?.querySelector<HTMLElement>("#hint");
      return node === null || node === undefined ? undefined : node.hidden === true;
    };
    expect(empty(true)).toBe(false);
    expect(empty(false)).toBe(true);
  });
});

describe("a saved document is data, not markup to trust", () => {
  it("drops a style sheet and a raw frame, and keeps the writing around them", () => {
    // happy-dom reports that it will not load the frame page while it parses; that is expected.
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { controller } = make();
    controller.replace(
      '<style>body{display:none}</style><h1>T</h1><iframe src="https://evil.example/"></iframe><p onclick="x()" style="color:red">a<script>x()</script></p>',
    );
    expect(controller.root.querySelector("style,iframe,script")).toBeNull();
    expect(controller.html()).toBe("<h1>T</h1><p>a</p>");
    controller.replace('<p><a href="javascript:alert(1)">x</a><a href="https://a.test/">y</a></p>');
    expect(controller.html()).toBe('<p>x<a href="https://a.test/">y</a></p>');
    quiet.mockRestore();
  });

  it("keeps a picture and a play button, and drops a path out of the artifact", () => {
    const { controller } = make();
    controller.replace(
      '<figure class="media size-wide"><img src="img/a.png" alt="A"><figcaption>cap</figcaption></figure>' +
        '<figure class="media"><img src="https://evil.example/x.png"></figure>' +
        '<figure><img src="img/../../x.png"></figure>' +
        '<figure class="media-embed size-medium" data-embed="vimeo" data-id="123456789"><button type="button" class="embed-button"><b>x</b></button><figcaption>v</figcaption></figure>' +
        '<figure data-embed="youtube" data-id="&quot;><script>"></figure>' +
        '<figure data-embed="evil" data-id="dQw4w9WgXcQ"></figure>',
    );
    const figures = Array.from(controller.root.querySelectorAll("figure"));
    expect(figures).toHaveLength(2);
    expect(figures[0]?.className).toBe("media size-wide");
    expect(figures[0]?.querySelector("img")?.getAttribute("src")).toBe("img/a.png");
    expect(figures[0]?.querySelector("figcaption")?.textContent).toBe("cap");
    expect(figures[1]?.getAttribute("data-embed")).toBe("vimeo");
    expect(figures[1]?.getAttribute("data-id")).toBe("123456789");
    expect(figures[1]?.querySelector(".embed-button")?.textContent).toContain("Play on Vimeo");
    expect(figures[1]?.querySelector("figcaption")?.textContent).toBe("v");
    expect(controller.html()).not.toContain("evil");
  });

  it("keeps a video of the artifact with controls and no other attribute", () => {
    const { controller } = make();
    controller.replace(
      '<figure class="media"><video src="media/m.mp4" autoplay onerror="x()"><source src="https://evil.example/"></video></figure>',
    );
    const video = controller.root.querySelector("video");
    expect(video?.getAttribute("src")).toBe("media/m.mp4");
    expect(video?.hasAttribute("controls")).toBe(true);
    expect(video?.hasAttribute("autoplay")).toBe(false);
    expect(video?.hasAttribute("onerror")).toBe(false);
    expect(video?.children).toHaveLength(0);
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
