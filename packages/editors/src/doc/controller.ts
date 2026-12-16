/// <reference lib="dom" />
/**
 * The `doc` writing surface: one `contentEditable` article, edited in place. The bar, the `/` menu,
 * the keys and the marks typed at the start of a line all run the same actions.
 *
 * The controller owns the DOM under its host and nothing else. History and saving belong to the
 * sync machine; the controller reports each change through `ports.edit` and takes a new document
 * back through `replace`.
 */
import { caretAt, caretTo, closestWithin, rangeFromPoint, readDocHtml } from "./dom.ts";
import {
  embedFigureHtml,
  embedLabel,
  embedSrc,
  parseEmbedUrl,
  type EmbedService,
} from "./embed.ts";
import { escapeHtml, linesToHtml, looksLikeMarkdown, markdownToHtml } from "./markdown.ts";
import { sanitizeDocHtml } from "./sanitize.ts";
import { tidyHtml } from "./tidy.ts";

/** What the bar shows about the caret. */
export interface DocReflect {
  /** The `data-cmd` names that are on. */
  readonly on: ReadonlyArray<string>;
  /** The paragraph style under the caret. */
  readonly block: string;
  readonly inCell: boolean;
  readonly media: boolean;
}

export type CellAction = "row+" | "col+" | "row-" | "col-";
export type MediaAction = "small" | "medium" | "wide" | "left" | "right" | "delete";

export interface DocPorts {
  readonly canEdit: boolean;
  /** The writing changed. `html` is the saved form. */
  readonly edit: (html: string) => void;
  readonly undo: () => void;
  readonly redo: () => void;
  /** Store a picture or video as a file of the artifact; resolves to its path under `project/`. */
  readonly upload: (file: File) => Promise<string | undefined>;
  readonly report: (state: DocReflect) => void;
  /** A link followed with Ctrl held. */
  readonly openLink: (url: string) => void;
  /** Ask for a link. `null` cancels. */
  readonly ask: (message: string, initial: string) => string | null;
}

export interface DocController {
  readonly root: HTMLElement;
  /** The saved form of the writing. */
  readonly html: () => string;
  /** Counts the edits made here; a caller that awaits uses it to see whether the writing moved. */
  readonly seq: () => number;
  /** Put a document under the caret. Skipped when `expectedSeq` is given and an edit came since. */
  readonly replace: (html: string, expectedSeq?: number) => void;
  readonly command: (name: string) => void;
  readonly reshape: (how: CellAction) => void;
  readonly restyle: (how: MediaAction) => void;
  readonly setCanEdit: (value: boolean) => void;
  readonly focus: () => void;
  readonly selectedMedia: () => HTMLElement | null;
  readonly dispose: () => void;
}

const ICON: Readonly<Record<string, string>> = {
  undo: "M3 6.5h6.5a3.5 3.5 0 0 1 0 7H6M3 6.5l3-3M3 6.5l3 3",
  redo: "M13 6.5H6.5a3.5 3.5 0 0 0 0 7H10M13 6.5l-3-3M13 6.5l-3 3",
  p: "M3 4h10M8 4v9",
  h1: "M2.5 4v8M7.5 4v8M2.5 8h5M10.5 6.5l2-1.5v7",
  h2: "M2.5 4v8M7.5 4v8M2.5 8h5M10.3 6.3a1.7 1.7 0 1 1 3 1.3L10.3 12h3.2",
  h3: "M2.5 4v8M7.5 4v8M2.5 8h5M10.3 5h3l-1.7 2.6a2 2 0 1 1-1.6 3.2",
  ul: "M6.5 4h7M6.5 8h7M6.5 12h7M3 4h.01M3 8h.01M3 12h.01",
  ol: "M7 4h6.5M7 8h6.5M7 12h6.5M2.5 3.5l1-.5v3M2.3 10.2c.6-.8 2.2-.5 1.6.7L2.3 13h2",
  todo: "M2.5 2.5h4v4h-4zM2.5 9.5h4v4h-4zM9 4.5h4.5M9 11.5h4.5M3.6 11.5l.8.8 1.2-1.5",
  blockquote: "M3 3.5v9M6.5 5h7M6.5 8h7M6.5 11h4.5",
  pre: "M5.5 5l-3 3 3 3M10.5 5l3 3-3 3",
  code: "M5 4.5L2 8l3 3.5M11 4.5L14 8l-3 3.5M9 3.5l-2 9",
  link: "M6.7 9.3a2.7 2.7 0 0 0 3.8 0l2.2-2.2a2.7 2.7 0 1 0-3.8-3.8l-.7.7M9.3 6.7a2.7 2.7 0 0 0-3.8 0L3.3 8.9a2.7 2.7 0 1 0 3.8 3.8l.7-.7",
  image: "M2.5 3.5h11v9h-11zM2.5 10.5l3-3 2.5 2.5 2-2 3.5 3.5M10.5 6h.01",
  embed: "M6 3.5l7 4.5-7 4.5z",
  table: "M2.5 3.5h11v9h-11zM2.5 6.5h11M2.5 9.5h11M6.2 3.5v9M9.8 3.5v9",
  hr: "M2.5 8h11M5 4.5h6M5 11.5h6",
};

/** The path of a command's 16-pixel icon. Paths are constants, so nothing here is user text. */
export const iconPath = (name: string): string => ICON[name] ?? "";

const iconSvg = (name: string): string =>
  `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${iconPath(name)}"/></svg>`;

/** `[key, name, mark typed at the start of a line]` */
export const BLOCKS: ReadonlyArray<readonly [string, string, string?]> = [
  ["p", "Text"],
  ["h1", "Title", "#"],
  ["h2", "Heading", "##"],
  ["h3", "Subheading", "###"],
  ["ul", "Bulleted list", "-"],
  ["ol", "Numbered list", "1."],
  ["todo", "Checklist", "[]"],
  ["blockquote", "Quote", ">"],
  ["pre", "Code", "```"],
  ["table", "Table"],
  ["image", "Picture / video"],
  ["embed", "YouTube / Vimeo"],
  ["hr", "Divider", "---"],
];

/** The name of a paragraph style, as the bar's select shows it. */
export const blockName = (key: string): string =>
  BLOCKS.find(([candidate]) => candidate === key)?.[1] ?? key;

const HINT: Readonly<Record<string, string>> = {
  H1: "Title",
  H2: "Heading",
  H3: "Subheading",
  P: "Write, or type / for a list, a table, a picture…",
};

const MARKS: Readonly<Record<string, string>> = {
  ...Object.fromEntries(
    BLOCKS.flatMap(([key, , mark]) => (mark === undefined ? [] : [[mark, key]])),
  ),
  "*": "ul",
};

const INLINE: ReadonlyArray<readonly [RegExp, string]> = [
  [/\*\*([^*]+)\*\*$/u, "b"],
  [/(?<![*\w])\*([^*\s][^*]*)\*$/u, "i"],
  [/`([^`]+)`$/u, "code"],
];

/** With Ctrl held; `+` is Shift. */
const KEYS: Readonly<Record<string, string>> = {
  KeyK: "link",
  KeyE: "code",
  "+KeyX": "strikeThrough",
  "+Digit7": "ol",
  "+Digit8": "ul",
  "+Digit9": "todo",
};

const FORMAT_STATE = /^(bold|italic|underline|strikeThrough)$/u;
const MEDIA_FILE = /^(image|video)\//u;
const BLOCK_SELECTOR = "p,h1,h2,h3,li,blockquote,pre,td,th";
const EMBED_SERVICES: ReadonlyArray<EmbedService> = ["youtube", "vimeo"];

const serviceOf = (value: string | undefined): EmbedService | undefined =>
  EMBED_SERVICES.find((service) => service === value);

const make = (tag: string, html = "<br>"): HTMLElement => {
  const node = document.createElement(tag);
  node.innerHTML = html;
  return node;
};

const dialogHtml = `<form method="dialog" id="embed-form"><h2>Embed a video</h2><label for="embed-url">YouTube or Vimeo link</label><input id="embed-url" type="url" autocomplete="off" placeholder="https://"><p id="embed-error" role="alert" hidden></p><div class="row"><button type="button" id="embed-cancel" class="quiet">Cancel</button><button type="button" id="embed-add" class="go">Add</button></div></form>`;

export const createDocController = (host: HTMLElement, ports: DocPorts): DocController => {
  const owner = host.ownerDocument;
  const article = owner.createElement("article");
  article.id = "doc";
  const hintNode = owner.createElement("div");
  hintNode.id = "hint";
  hintNode.hidden = true;
  const menu = owner.createElement("div");
  menu.id = "menu";
  menu.hidden = true;
  const fileInput = owner.createElement("input");
  fileInput.id = "file";
  fileInput.type = "file";
  fileInput.multiple = true;
  fileInput.accept = "image/*,video/*";
  fileInput.hidden = true;
  const dialog = owner.createElement("dialog");
  dialog.id = "embed-dialog";
  dialog.innerHTML = dialogHtml;
  host.replaceChildren(article, hintNode, menu, fileInput, dialog);

  const urlInput = dialog.querySelector<HTMLInputElement>("#embed-url");
  const errorNode = dialog.querySelector<HTMLElement>("#embed-error");

  const doc = article;
  const aborter = new AbortController();
  const { signal } = aborter;
  const on = <K extends keyof HTMLElementEventMap>(
    target: HTMLElement,
    type: K,
    listener: (event: HTMLElementEventMap[K]) => void,
  ): void => target.addEventListener(type, listener, { signal });

  let canEdit = ports.canEdit;
  let editSeq = 0;
  let selected: HTMLElement | null = null;
  let pick = 0;
  let shutOn: Element | null = null;
  let embedRange: Range | null = null;

  const selection = (): Selection | null => owner.getSelection();
  const anchor = (): { readonly node: Node; readonly offset: number } | null => {
    const current = selection();
    return current === null || current.anchorNode === null
      ? null
      : { node: current.anchorNode, offset: current.anchorOffset };
  };
  const collapsed = (): boolean => selection()?.isCollapsed ?? true;
  const setRange = (range: Range): void => {
    const current = selection();
    current?.removeAllRanges();
    current?.addRange(range);
  };
  const collapseTo = (node: Node, offset: number): void => selection()?.collapse(node, offset);
  const into = (node: Node | null | undefined): void => {
    if (node !== null && node !== undefined) {
      collapseTo(node, 0);
    }
  };

  // oxlint-disable-next-line typescript/no-deprecated -- the editing commands are the only way to keep the browser's native caret and selection behaviour.
  const exec = (command: string, arg?: string): boolean => owner.execCommand(command, false, arg);
  const queryState = (command: string): boolean => {
    // oxlint-disable-next-line typescript/no-deprecated -- the same commands report the state of a mark.
    return owner.queryCommandState(command);
  };

  const html = (): string => readDocHtml(doc);

  const up = (query: string): Element | null => closestWithin(doc, anchor()?.node, query);
  const block = (): Element | null => up(BLOCK_SELECTOR);
  /** What stands between the start of the block and the caret. */
  const typed = (target: Element): Range => {
    const range = owner.createRange();
    range.selectNodeContents(target);
    const at = anchor();
    if (at !== null) {
      range.setEnd(at.node, at.offset);
    }
    return range;
  };
  const wipe = (range: Range): void => {
    setRange(range);
    if (!range.collapsed) {
      exec("delete");
    }
  };

  // ---- reporting

  const hint = (): void => {
    const target = block();
    const text = target === null ? undefined : HINT[target.tagName];
    const show =
      canEdit &&
      target !== null &&
      text !== undefined &&
      (target.textContent ?? "") === "" &&
      collapsed() &&
      target.parentNode === doc;
    hintNode.hidden = !show;
    if (!show || target === null || text === undefined) {
      return;
    }
    const rect = target.getBoundingClientRect();
    const style = owner.defaultView?.getComputedStyle(target);
    hintNode.textContent = text;
    hintNode.style.left = `${rect.left + (owner.defaultView?.scrollX ?? 0)}px`;
    hintNode.style.top = `${rect.top + (owner.defaultView?.scrollY ?? 0)}px`;
    hintNode.style.font = style?.font ?? "";
    hintNode.style.letterSpacing = style?.letterSpacing ?? "";
  };

  const STATE: Readonly<Record<string, () => Element | null>> = {
    ul: () => up("ul > li:not([data-todo])"),
    todo: () => up("li[data-todo]"),
    ol: () => up("ol"),
    code: () => up("code"),
    link: () => up("a"),
  };
  const COMMANDS = [
    "bold",
    "italic",
    "underline",
    "strikeThrough",
    "code",
    "link",
    "ul",
    "ol",
    "todo",
  ];

  const reflect = (): void => {
    const at = anchor();
    if (at === null || !doc.contains(at.node)) {
      return;
    }
    const lit = COMMANDS.filter((name) => {
      const probe = STATE[name];
      return probe === undefined ? FORMAT_STATE.test(name) && queryState(name) : probe() !== null;
    });
    ports.report({
      on: lit,
      block: up("h1,h2,h3,blockquote,pre")?.tagName.toLowerCase() ?? "p",
      inCell: up("td,th") !== null,
      media: selected !== null && selected.isConnected,
    });
    hint();
  };

  const changed = (): void => {
    editSeq += 1;
    ports.edit(html());
  };

  // ---- media selection

  const selectMedia = (figure: HTMLElement | null): void => {
    selected?.classList.remove("media-selected");
    selected = figure;
    selected?.classList.add("media-selected");
    reflect();
  };

  const restyle = (how: MediaAction): void => {
    if (!canEdit) {
      return;
    }
    const figure = selected;
    if (figure === null || !figure.isConnected) {
      selectMedia(null);
      return;
    }
    if (how === "delete") {
      figure.remove();
      selectMedia(null);
      changed();
      return;
    }
    figure.classList.remove("size-small", "size-medium", "align-left", "align-right");
    if (how === "small" || how === "medium") {
      figure.classList.add(`size-${how}`);
    } else if (how === "left" || how === "right") {
      figure.classList.add(`align-${how}`);
    }
    changed();
  };

  // ---- what can be done to the writing

  const list = (ordered = false): void => {
    exec(ordered ? "insertOrderedList" : "insertUnorderedList");
    const parent = up("ul,ol")?.parentNode;
    const at = anchor();
    if (parent instanceof HTMLElement && parent.tagName === "P" && at !== null) {
      parent.replaceWith(...parent.childNodes);
      collapseTo(at.node, at.offset);
    }
  };

  const setBlock = (tag: string): void => {
    const current = up("ul,ol");
    if (current !== null) {
      list(current.tagName === "OL");
    }
    exec("formatBlock", tag);
  };

  const listItems = (): ReadonlyArray<HTMLElement> =>
    Array.from(doc.querySelectorAll<HTMLElement>("ul > li")).filter(
      (item) => selection()?.containsNode(item, true) === true,
    );

  /** A checklist is a bulleted list whose items are tasks: `<li data-todo>`, and `data-todo="done"` once ticked. */
  const bullets = (todo: boolean): void => {
    if (up("ul") === null) {
      list();
    } else if (listItems().every((item) => item.hasAttribute("data-todo") === todo)) {
      list();
      return;
    }
    for (const item of listItems()) {
      if (todo) {
        if (!item.hasAttribute("data-todo")) {
          item.setAttribute("data-todo", "");
        }
      } else {
        item.removeAttribute("data-todo");
      }
    }
    changed();
  };

  const link = (): void => {
    const current = up("a");
    const url = ports.ask("Link to", current?.getAttribute("href") ?? "https://");
    if (url === null) {
      return;
    }
    if (current !== null) {
      selection()?.selectAllChildren(current);
    }
    if (!/^(https?|mailto):/u.test(url)) {
      exec("unlink");
      return;
    }
    if (collapsed()) {
      exec("insertHTML", `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`);
    } else {
      exec("createLink", url);
    }
  };

  const code = (): void => {
    const current = up("code");
    if (current !== null) {
      current.replaceWith(...current.childNodes);
      changed();
      return;
    }
    if (!collapsed()) {
      // Followed by something, or the browser drops the element.
      exec("insertHTML", `<code>${escapeHtml(selection()?.toString() ?? "")}</code>​`);
    }
  };

  const table = (): void => {
    const head = `<tr>${"<th><br></th>".repeat(3)}</tr>`;
    const body = `<tr>${"<td><br></td>".repeat(3)}</tr>`.repeat(2);
    exec("insertHTML", `<table data-new><tbody>${head}${body}</tbody></table>`);
    const created = doc.querySelector<HTMLTableElement>("table[data-new]");
    created?.removeAttribute("data-new");
    if (created !== null && created.nextElementSibling === null) {
      created.after(make("p"));
    }
    into(created?.rows[0]?.cells[0]);
  };

  const openEmbed = (): void => {
    const current = selection();
    embedRange =
      current !== null &&
      current.rangeCount > 0 &&
      current.anchorNode !== null &&
      doc.contains(current.anchorNode)
        ? current.getRangeAt(0).cloneRange()
        : null;
    if (errorNode !== null) {
      errorNode.hidden = true;
    }
    if (urlInput !== null) {
      urlInput.value = "";
    }
    dialog.showModal();
    urlInput?.focus();
  };

  const ACTS: Readonly<Record<string, () => void>> = {
    p: () => setBlock("p"),
    h1: () => setBlock("h1"),
    h2: () => setBlock("h2"),
    h3: () => setBlock("h3"),
    blockquote: () => setBlock("blockquote"),
    pre: () => setBlock("pre"),
    ul: () => bullets(false),
    todo: () => bullets(true),
    ol: () => list(true),
    link,
    code,
    table,
    hr: () => void exec("insertHTML", "<hr><p><br></p>"),
    image: () => fileInput.click(),
    embed: openEmbed,
  };

  const run = (name: string): void => {
    if (!canEdit) {
      return;
    }
    if (name === "undo" || name === "redo") {
      (name === "undo" ? ports.undo : ports.redo)();
      return;
    }
    doc.focus();
    const act = ACTS[name];
    if (act === undefined) {
      exec(name);
    } else {
      act();
    }
  };

  // A table grows and shrinks from the cell the caret is in.
  const reshape = (how: CellAction): void => {
    if (!canEdit) {
      return;
    }
    const cell = up("td,th");
    if (
      !(cell instanceof HTMLTableCellElement) ||
      !(cell.parentElement instanceof HTMLTableRowElement)
    ) {
      return;
    }
    const row = cell.parentElement;
    const target = cell.closest("table");
    if (target === null) {
      return;
    }
    const column = cell.cellIndex + (how === "col+" ? 1 : 0);
    const line = row.rowIndex + (how === "row+" ? 1 : 0);
    if (how === "row+") {
      row.after(make("tr", "<td><br></td>".repeat(row.cells.length)));
    } else if (how === "col+") {
      for (const each of Array.from(target.rows)) {
        const at = each.cells[cell.cellIndex];
        at?.after(make(at.tagName));
      }
    } else if (how === "row-") {
      row.remove();
    } else {
      for (const each of Array.from(target.rows)) {
        each.cells[cell.cellIndex]?.remove();
      }
    }
    const first = target.rows[0];
    if (target.rows.length === 0 || first === undefined || first.cells.length === 0) {
      target.remove();
    } else {
      // The caret goes to what was added, or stays where something was taken away.
      into(
        target.rows[Math.min(line, target.rows.length - 1)]?.cells[
          Math.min(column, first.cells.length - 1)
        ],
      );
    }
    changed();
  };

  // ---- the "/" menu: on a line that holds only a slash and a few letters

  const found = (): ReadonlyArray<(typeof BLOCKS)[number]> => {
    if (!canEdit) {
      return [];
    }
    const target = block();
    const match =
      target !== null && target.tagName === "P" && collapsed()
        ? /^\/([a-z ]*)$/iu.exec(target.textContent ?? "")
        : null;
    if (match === null) {
      shutOn = null;
    }
    if (match === null || shutOn === target) {
      return [];
    }
    const query = (match[1] ?? "").toLowerCase();
    return BLOCKS.filter(([, name]) => name.toLowerCase().includes(query));
  };

  const drawMenu = (): void => {
    const items = found();
    menu.hidden = items.length === 0;
    const target = block();
    if (items.length === 0 || target === null) {
      return;
    }
    pick = Math.min(pick, items.length - 1);
    menu.innerHTML = items
      .map(
        ([key, name, mark], index) =>
          `<button type="button" data-k="${key}" class="${index === pick ? "on" : ""}">${iconSvg(key)}<span>${name}</span>${mark === undefined ? "" : `<kbd>${escapeHtml(mark)}</kbd>`}</button>`,
      )
      .join("");
    const view = owner.defaultView;
    const rect = target.getBoundingClientRect();
    const scrollX = view?.scrollX ?? 0;
    const scrollY = view?.scrollY ?? 0;
    const height = menu.offsetHeight;
    const below = rect.bottom + scrollY + 4;
    const flip = rect.bottom + height + 8 > (view?.innerHeight ?? 0) && rect.top > height;
    menu.style.left = `${Math.max(8, Math.min(rect.left + scrollX, (view?.innerWidth ?? 0) - 240))}px`;
    menu.style.top = `${flip ? rect.top + scrollY - height - 4 : below}px`;
    menu.querySelector(".on")?.scrollIntoView?.({ block: "nearest" });
  };

  const choose = (key: string): void => {
    const target = block();
    if (!canEdit || target === null) {
      return;
    }
    const range = owner.createRange();
    range.selectNodeContents(target);
    wipe(range);
    run(key);
    drawMenu();
  };

  on(menu, "mousedown", (event) => {
    event.preventDefault();
    const button = event.target instanceof Element ? event.target.closest("button") : null;
    const key = button?.dataset["k"];
    if (key !== undefined) {
      choose(key);
    }
  });

  // ---- marks typed at the start of a line, as in Markdown: "# ", "- ", "1. ", "[] ", "> ", "``` ", "--- "

  /** A paragraph that so far holds only a mark becomes what the mark stands for. */
  const marked = (target: Element | null, only?: ReadonlyArray<string>): boolean => {
    if (!canEdit || target === null || target.tagName !== "P" || target.parentNode !== doc) {
      return false;
    }
    const text = typed(target).toString().replace(/ /gu, " ").trimEnd();
    const key =
      text === "" || (only !== undefined && !only.includes(text)) ? undefined : MARKS[text];
    if (key === undefined) {
      return false;
    }
    wipe(typed(target));
    run(key);
    return true;
  };

  on(doc, "input", (event) => {
    if (!canEdit) {
      return;
    }
    changed();
    const target = block();
    const at = anchor();
    const inputType = event instanceof InputEvent ? event.inputType : "";
    const data = event instanceof InputEvent ? event.data : null;
    if (inputType === "insertParagraph" && target?.tagName === "LI") {
      // After a task comes a task, not yet done.
      if (target.previousElementSibling?.hasAttribute("data-todo") === true) {
        target.setAttribute("data-todo", "");
      } else {
        target.removeAttribute("data-todo");
      }
    }
    if (inputType === "insertText" && data === " " && marked(target)) {
      return;
    }
    const text = at?.node;
    if (inputType === "insertText" && text instanceof Text && up("pre,code") === null) {
      // **bold**, *italic*, `code`: the closing mark turns the words.
      for (const [pattern, tag] of INLINE) {
        const match = pattern.exec(text.data.slice(0, at?.offset ?? 0));
        if (match === null) {
          continue;
        }
        const range = owner.createRange();
        range.setStart(text, match.index);
        range.setEnd(text, at?.offset ?? 0);
        setRange(range);
        // The caret lands after the words, not in them.
        exec("insertHTML", `<${tag}>${escapeHtml(match[1] ?? "")}</${tag}>​`);
        break;
      }
    }
    // There is always a line to write on after a table, a code block or a divider.
    if (doc.lastElementChild?.matches("table,pre,hr") === true) {
      doc.append(make("p"));
    }
    // The browser styles some edits by hand (a heading made "not bold", two lines joined); a
    // document has no such styling.
    const now = anchor();
    for (const stray of Array.from(doc.querySelectorAll<HTMLElement>("span,font,[style]"))) {
      if (stray.matches("span,font")) {
        stray.replaceWith(...stray.childNodes);
        if (now !== null) {
          collapseTo(now.node, now.offset);
        }
      } else {
        stray.removeAttribute("style");
      }
    }
    drawMenu();
    hint();
  });

  // The browser's own history is not used: the sync machine holds it.
  on(doc, "beforeinput", (event) => {
    if (!canEdit) {
      event.preventDefault();
    } else if (event.inputType === "historyUndo") {
      event.preventDefault();
      ports.undo();
    } else if (event.inputType === "historyRedo") {
      event.preventDefault();
      ports.redo();
    }
  });

  // ---- keys

  on(doc, "keydown", (event) => {
    if (!canEdit) {
      return undefined;
    }
    const mod = event.ctrlKey || event.metaKey;
    const target = block();
    const items = menu.hidden ? [] : found();
    const key = KEYS[`${event.shiftKey ? "+" : ""}${event.code}`];
    const stop = (action: () => void): void => {
      event.preventDefault();
      action();
    };
    const chosen = items[pick];
    if (items.length > 0) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        return stop(() => {
          pick = (pick + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length;
          drawMenu();
        });
      }
      if ((event.key === "Enter" || event.key === "Tab") && chosen !== undefined) {
        return stop(() => choose(chosen[0]));
      }
      if (event.key === "Escape") {
        return stop(() => {
          shutOn = target;
          drawMenu();
        });
      }
    }
    if (mod && !event.altKey && event.code === "KeyZ") {
      return stop(event.shiftKey ? ports.redo : ports.undo);
    }
    if (mod && !event.altKey && event.code === "KeyY") {
      return stop(ports.redo);
    }
    if (mod && event.altKey && /^Digit[0-3]$/u.test(event.code)) {
      const style = ["p", "h1", "h2", "h3"][Number(event.code.slice(5))];
      return stop(() => run(style ?? "p"));
    }
    if (mod && event.key === "s") {
      // The machine saves after its pause; Ctrl+S only keeps the browser from saving the page.
      return stop(() => undefined);
    }
    if (mod && !event.altKey && key !== undefined) {
      return stop(() => run(key));
    }
    if (event.key === "Tab") {
      const cell = up("td,th");
      const all =
        cell === null ? [] : Array.from(cell.closest("table")?.querySelectorAll("td,th") ?? []);
      return stop(() => {
        if (cell !== null) {
          const last = all.at(-1);
          if (!event.shiftKey && cell === last) {
            reshape("row+");
            const row = cell.parentElement?.nextElementSibling;
            into(row instanceof HTMLTableRowElement ? row.cells[0] : undefined);
            return;
          }
          into(all[all.indexOf(cell) + (event.shiftKey ? -1 : 1)]);
          return;
        }
        if (up("li") !== null) {
          exec(event.shiftKey ? "outdent" : "indent");
        } else if (up("pre") !== null) {
          exec("insertText", "  ");
        }
      });
    }
    if (target === null || mod || event.shiftKey || !collapsed()) {
      return;
    }
    const text = typed(target).toString();
    const empty = (target.textContent ?? "").trim() === "";
    const plain = /^(P|LI|TD|TH)$/u.test(target.tagName);
    if (event.key === "Enter") {
      if (marked(target, ["```", "---"])) {
        event.preventDefault();
        return;
      }
      if (target.tagName === "PRE") {
        return stop(() => {
          // Code is text, so its lines end in a newline; Enter on an empty last line leaves the block.
          const rest = (target.textContent ?? "").slice(text.length);
          // A last line shows only when a newline follows it.
          const newline = owner.createTextNode(rest === "" ? "\n\n" : "\n");
          if (text.trim() === "" || !text.endsWith("\n") || !/^\n?$/u.test(rest)) {
            selection()?.getRangeAt(0).insertNode(newline);
            collapseTo(newline, 1);
            changed();
            return;
          }
          const paragraph = make("p");
          target.textContent = (target.textContent ?? "").replace(/\n+$/u, "");
          target.after(paragraph);
          into(paragraph);
          changed();
        });
      }
      if (empty && !plain) {
        return stop(() => run("p"));
      }
    }
    if (event.key === "Backspace" && text === "" && !plain && (target.tagName !== "PRE" || empty)) {
      return stop(() => run("p"));
    }
    return undefined;
  });

  // ---- clicks: a task is ticked by its box, a link followed with Ctrl, a picture selected

  /** Where the box reaches when the item's padding cannot be measured. */
  const BOX_REACH = 30;

  /**
   * The box is drawn inside the left padding of the item, so a click on it lands between the edge
   * of the item and the end of that padding. Only a writer can tick it.
   */
  const onBox = (event: MouseEvent): boolean => {
    const { target } = event;
    if (!canEdit || !(target instanceof Element) || !target.matches("li[data-todo]")) {
      return false;
    }
    const padding = Number.parseFloat(
      owner.defaultView?.getComputedStyle(target).paddingLeft ?? "",
    );
    return event.offsetX >= 0 && event.offsetX < (padding > 0 ? padding : BOX_REACH);
  };

  on(doc, "mousedown", (event) => {
    if (onBox(event)) {
      event.preventDefault();
    }
  });

  const loadEmbed = (figure: HTMLElement | null): void => {
    const service = serviceOf(figure?.dataset["embed"]);
    const id = figure?.dataset["id"] ?? "";
    const src = service === undefined ? undefined : embedSrc(service, id);
    if (figure === null || service === undefined || src === undefined) {
      return;
    }
    const frame = owner.createElement("iframe");
    frame.src = src;
    frame.title = `${embedLabel(service)} video`;
    frame.allow = "accelerometer; autoplay; encrypted-media; picture-in-picture";
    frame.allowFullscreen = true;
    figure.replaceChildren(frame);
    if (canEdit) {
      selectMedia(figure);
    }
  };

  on(doc, "click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const anchorEl = target?.closest("a[href]");
    if (target !== null && onBox(event)) {
      target.setAttribute("data-todo", target.getAttribute("data-todo") === "" ? "done" : "");
      changed();
    } else if (
      anchorEl instanceof HTMLAnchorElement &&
      (event.ctrlKey || event.metaKey) &&
      /^(https?|mailto):/u.test(anchorEl.href)
    ) {
      ports.openLink(anchorEl.href);
    }
    const button = target?.closest(".embed-button");
    if (button !== null && button !== undefined) {
      loadEmbed(button.closest<HTMLElement>("[data-embed]"));
    } else if (canEdit) {
      selectMedia(target?.closest("figure") ?? null);
    }
  });

  // ---- the embed dialog

  const showEmbedError = (message: string): void => {
    if (errorNode !== null) {
      errorNode.textContent = message;
      errorNode.hidden = false;
    }
  };

  const addEmbed = (): void => {
    const parsed = parseEmbedUrl(urlInput?.value.trim() ?? "");
    if (parsed.kind === "error") {
      showEmbedError(parsed.message);
      return;
    }
    dialog.close();
    if (embedRange?.commonAncestorContainer.isConnected === true) {
      doc.focus();
      setRange(embedRange);
    } else {
      const paragraph = make("p");
      doc.append(paragraph);
      into(paragraph);
    }
    embedRange = null;
    exec("insertHTML", embedFigureHtml(parsed.service, parsed.id));
    changed();
  };

  dialog
    .querySelector("#embed-cancel")
    ?.addEventListener("click", () => dialog.close(), { signal });
  dialog.querySelector("#embed-add")?.addEventListener("click", addEmbed, { signal });
  urlInput?.addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Enter") {
        event.preventDefault();
        addEmbed();
      }
    },
    { signal },
  );

  // ---- pictures and video: each upload becomes a file of the artifact

  const insertMedia = (file: File, path: string): void => {
    const name = escapeHtml(path);
    const figure = file.type.startsWith("video/")
      ? `<figure class="media size-medium"><video src="${name}" controls preload="metadata" playsinline></video><figcaption></figcaption></figure><p><br></p>`
      : `<figure class="media size-medium"><img src="${name}" alt=""><figcaption></figcaption></figure><p><br></p>`;
    doc.focus();
    exec("insertHTML", figure);
    changed();
  };

  const pictures = async (files: ReadonlyArray<File>): Promise<void> => {
    for (const file of files) {
      if (!canEdit) {
        return;
      }
      if (MEDIA_FILE.test(file.type)) {
        const path = await ports.upload(file);
        if (path !== undefined) {
          insertMedia(file, path);
        }
      }
    }
  };

  fileInput.addEventListener(
    "change",
    () => {
      const files = Array.from(fileInput.files ?? []);
      void pictures(files).then(() => {
        fileInput.value = "";
      });
    },
    { signal },
  );

  on(doc, "drop", (event) => {
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (!files.some((file) => MEDIA_FILE.test(file.type))) {
      return;
    }
    event.preventDefault();
    if (!canEdit) {
      return;
    }
    const range = rangeFromPoint(owner, event.clientX, event.clientY);
    if (range !== null) {
      setRange(range);
    }
    void pictures(files);
  });

  // ---- paste: what comes from elsewhere is reduced to what a document holds

  on(doc, "paste", (event) => {
    const data = event.clipboardData;
    if (!canEdit) {
      event.preventDefault();
      return undefined;
    }
    if (data === null) {
      return;
    }
    const markup = data.getData("text/html");
    const text = data.getData("text/plain");
    const put = (content: string): void => {
      event.preventDefault();
      exec("insertHTML", content);
    };
    const files = Array.from(data.files);
    if (files.some((file) => file.type.startsWith("image/"))) {
      event.preventDefault();
      void pictures(files);
      return;
    }
    if (up("pre,code") !== null) {
      return put(escapeHtml(text));
    }
    const bare = text.trim();
    if (/^(https?:\/\/|mailto:)\S+$/u.test(bare)) {
      if (collapsed()) {
        return put(`<a href="${escapeHtml(bare)}">${escapeHtml(bare)}</a>`);
      }
      event.preventDefault();
      exec("createLink", bare);
      return;
    }
    if (markup !== "") {
      return put(tidyHtml(markup));
    }
    if (looksLikeMarkdown(text)) {
      return put(markdownToHtml(text));
    }
    if (/\n/u.test(bare)) {
      put(linesToHtml(bare));
    }
    return undefined;
  });

  // ---- the document comes and goes

  const onSelection = (): void => reflect();
  owner.addEventListener("selectionchange", onSelection, { signal });

  const applyEditable = (): void => {
    doc.contentEditable = canEdit ? "true" : "false";
  };
  applyEditable();
  if (canEdit) {
    exec("defaultParagraphSeparator", "p");
  }

  const replace = (next: string, expectedSeq?: number): void => {
    if (expectedSeq !== undefined && expectedSeq !== editSeq) {
      return;
    }
    if (next === html()) {
      return;
    }
    const at = caretAt(doc);
    // The figure that was selected is gone with the old content: forget it, and hide its tools.
    selectMedia(null);
    doc.innerHTML = sanitizeDocHtml(next);
    caretTo(doc, at);
    menu.hidden = true;
    hint();
    reflect();
  };

  return {
    root: doc,
    html,
    seq: () => editSeq,
    replace,
    command: run,
    reshape,
    restyle,
    setCanEdit: (value) => {
      canEdit = value;
      applyEditable();
    },
    focus: () => doc.focus(),
    selectedMedia: () => (selected !== null && selected.isConnected ? selected : null),
    dispose: () => {
      aborter.abort();
      host.replaceChildren();
    },
  };
};
