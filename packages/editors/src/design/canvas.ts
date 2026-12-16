/// <reference lib="dom" />
/**
 * The canvas: boards and notes on an infinite plane that pans and zooms, with selection, drag,
 * resize, direct text edit, the side panel and the player. The controller holds a project and draws
 * it. A change the user makes is built as a new project and handed to `commit` once, when the
 * gesture ends; a project that comes back from the machine (undo, redo, a remote version) goes
 * through `load`. Without `canEdit` no gesture, key, paste or drop reaches `commit`.
 */
import { createArtboard, type Artboard } from "./artboard.ts";
import { make, on } from "./dom.ts";
import {
  renderInspector,
  VIEWER_TEXT,
  type InsertKind,
  type InspectorActions,
  type InspectorState,
} from "./inspector.ts";
import { createOutline } from "./outline.ts";
import { createPlayer, linkTarget } from "./play.ts";
import { viewPrefs, type ViewPrefs } from "./prefs.ts";
import {
  EMPTY_PROJECT,
  addBoard,
  addNote,
  nextBoard,
  patchBoard,
  patchNote,
  removeBoard,
  removeNote,
  setBoardHtml,
  type Project,
} from "./project.ts";
import { cleanCss } from "./sanitize.ts";
import { BLANK, stemOf, type Note } from "./schema.ts";
import { DESIGN_CSS } from "./styles.ts";
import {
  DRAG_SLOP,
  TINY,
  boundsOf,
  fitView,
  openView,
  toWorld,
  wheelView,
  zoomAround,
  type Viewport,
} from "./view.ts";

export interface CanvasDeps {
  readonly canEdit: boolean;
  /** The artifact is a slideshow: boards are slides. */
  readonly deck: boolean;
  /** The user changed the project. Called once per finished gesture. */
  readonly commit: (project: Project) => void;
  readonly undo: () => void;
  readonly redo: () => void;
  readonly openLink: (url: string) => void;
  readonly upload: (file: File) => Promise<string | undefined>;
  /** The selection changed. Never called for a viewer. */
  readonly choose: (prefs: ViewPrefs) => void;
  readonly confirm: (message: string) => boolean;
  readonly report: (state: { readonly zoom: number; readonly playing: boolean }) => void;
}

export interface DesignController {
  readonly view: HTMLElement;
  readonly panel: HTMLElement;
  /** Draw a project the user did not just make. */
  readonly load: (project: Project) => void;
  readonly project: () => Project;
  /** Counts the changes the user made, so a late answer can tell it was overtaken. */
  readonly seq: () => number;
  readonly command: (name: string) => void;
  /** What to capture: the selected board, every board for a PDF, else the whole view. */
  readonly pictures: (kind: string) => ReadonlyArray<HTMLElement>;
  /** The number of boards, and a way to bring board `index` forward for a capture. */
  readonly count: () => number;
  readonly show: (index: number) => void;
  readonly selected: () => { readonly kind: string; readonly name: string };
  readonly dispose: () => void;
}

type Selection =
  | { readonly kind: "none" }
  | { readonly kind: "board"; readonly name: string }
  | { readonly kind: "el"; readonly name: string; readonly el: Element }
  | { readonly kind: "note"; readonly id: string };

type Gesture =
  | {
      readonly kind: "pan";
      readonly x: number;
      readonly y: number;
      readonly view: Viewport;
      readonly board: string | undefined;
      /** The press landed on a link, which acts on its own click. */
      readonly link: boolean;
      /** The press landed on a part of a board an editor keeps selected. */
      readonly keep: boolean;
    }
  | {
      readonly kind: "board";
      readonly name: string;
      readonly x: number;
      readonly y: number;
      readonly ox: number;
      readonly oy: number;
    }
  | {
      readonly kind: "resize";
      readonly name: string;
      readonly x: number;
      readonly y: number;
      readonly w: number;
      readonly h: number;
    }
  | {
      readonly kind: "note";
      readonly id: string;
      readonly x: number;
      readonly y: number;
      readonly ox: number;
      readonly oy: number;
    }
  | { readonly kind: "pinch"; readonly distance: number; readonly view: Viewport };

const ZOOM_STEP = 1.25;
const PREVIEW = "preview";
const MIN_BOARD = 40;

const round = (value: number): number => Math.round(value * 100) / 100;

export const createDesignController = (host: HTMLElement, deps: CanvasDeps): DesignController => {
  const doc = host.ownerDocument;
  const body = doc.body;
  const { canEdit } = deps;

  const style = make(doc, "style", { id: "design-css" }, DESIGN_CSS);
  doc.head.appendChild(style);
  const view = make(doc, "div", { id: "view" });
  const world = make(doc, "div", { id: "world" });
  const pick = make(doc, "div", { id: "pick" });
  const hint = make(doc, "div", { id: "hint", hidden: canEdit }, VIEWER_TEXT);
  view.append(world, pick, hint);
  const panel = make(doc, "div", { id: "panel" });
  host.append(view, panel);
  body.classList.add("canvas");
  body.classList.toggle("readonly", !canEdit);
  const preview =
    body.classList.contains(PREVIEW) || doc.documentElement.classList.contains(PREVIEW);

  const outline = createOutline({ pick, view, active: canEdit && !preview });

  let project: Project = EMPTY_PROJECT;
  let counter = 0;
  let viewport: Viewport = { zoom: 1, px: 0, py: 0 };
  let selection: Selection = { kind: "none" };
  let gesture: Gesture | undefined;
  let opened = "";
  let didOpen = false;
  let editing: HTMLElement | undefined;
  let orderKey = "";
  const boards = new Map<string, Artboard>();
  const notes = new Map<string, HTMLElement>();
  const pointers = new Map<number, { x: number; y: number }>();
  const captured = new Set<number>();

  const keyOf = (v: Viewport): string => [v.zoom, v.px, v.py].join();
  const size = (): { readonly width: number; readonly height: number } => ({
    width: view.clientWidth || 1000,
    height: view.clientHeight || 700,
  });

  // ---- drawing

  const noteElement = (id: string, note: Note): HTMLElement => {
    const existing = notes.get(id);
    const el = existing ?? make(doc, "div", { "data-note": id });
    if (existing === undefined) {
      notes.set(id, el);
      world.appendChild(el);
    }
    const title = note.kind === "title1";
    el.className = title ? "title1" : `note ${note.fill ?? "yellow"}`;
    if (el !== editing) {
      el.textContent = note.text;
    }
    el.style.left = `${note.x}px`;
    el.style.top = `${note.y}px`;
    el.style.width = !title && note.w !== undefined ? `${note.w}px` : title ? "" : "220px";
    el.style.transform = note.s === undefined ? "" : `scale(${note.s})`;
    return el;
  };

  const layout = (): void => {
    world.style.transform = `translate(${viewport.px}px, ${viewport.py}px) scale(${viewport.zoom})`;
    for (const [name, art] of boards) {
      const board = project.canvas.boards[name];
      if (board !== undefined) {
        art.place(board, viewport.zoom, TINY);
      }
    }
    deps.report({ zoom: viewport.zoom, playing: player.playing() });
    outline.update();
  };

  const selectionOf = (): { readonly el: Element; readonly watch: Node } | undefined => {
    if (selection.kind === "board") {
      const art = boards.get(selection.name);
      return art === undefined ? undefined : { el: art.wrap, watch: art.root };
    }
    if (selection.kind === "el") {
      const art = boards.get(selection.name);
      return art === undefined ? undefined : { el: selection.el, watch: art.root };
    }
    if (selection.kind === "note") {
      const el = notes.get(selection.id);
      return el === undefined ? undefined : { el, watch: el };
    }
    return undefined;
  };

  const inspectorState = (): InspectorState => {
    if (!canEdit) {
      return { kind: "view" };
    }
    if (selection.kind === "board") {
      const board = project.canvas.boards[selection.name];
      return board === undefined
        ? { kind: "none" }
        : {
            kind: "board",
            title: board.title ?? stemOf(selection.name),
            w: board.w,
            h: board.h,
          };
    }
    if (selection.kind === "el") {
      const { el } = selection;
      const styles =
        el instanceof HTMLElement
          ? Object.fromEntries(
              Array.from(el.style, (property) => [property, el.style.getPropertyValue(property)]),
            )
          : {};
      return {
        kind: "el",
        tag: el.localName,
        text: el.children.length === 0 ? (el.textContent ?? "") : "",
        styles,
      };
    }
    const note = selection.kind === "note" ? project.canvas.notes[selection.id] : undefined;
    return note === undefined ? { kind: "none" } : { kind: "note", note };
  };

  const refresh = (): void => {
    if (selection.kind === "board" && !Object.hasOwn(project.canvas.boards, selection.name)) {
      selection = { kind: "none" };
    }
    if (selection.kind === "el" && !selection.el.isConnected) {
      selection = { kind: "board", name: selection.name };
    }
    if (selection.kind === "note" && !Object.hasOwn(project.canvas.notes, selection.id)) {
      selection = { kind: "none" };
    }
    const target = selectionOf();
    outline.track(target?.el, target?.watch);
    renderInspector(panel, inspectorState(), actions);
  };

  const sync = (): void => {
    dropDetached();
    for (const [name, art] of boards) {
      if (!Object.hasOwn(project.canvas.boards, name)) {
        art.wrap.remove();
        boards.delete(name);
      }
    }
    for (const name of project.canvas.order) {
      const board = project.canvas.boards[name];
      if (board === undefined) {
        continue;
      }
      const art = boards.get(name) ?? createArtboard(name, world);
      boards.set(name, art);
      art.mount(project.files[name] ?? BLANK);
    }
    // Board removal and `mount` can detach the element being edited, so look again before the reorder.
    dropDetached();
    const key = project.canvas.order.join("\n");
    if (key !== orderKey) {
      orderKey = key;
      for (const name of project.canvas.order) {
        const wrap = boards.get(name)?.wrap;
        if (wrap !== undefined && editing === undefined) {
          world.appendChild(wrap);
        }
      }
    }
    for (const [id, el] of notes) {
      if (!Object.hasOwn(project.canvas.notes, id)) {
        el.remove();
        notes.delete(id);
      }
    }
    dropDetached();
    for (const [id, note] of Object.entries(project.canvas.notes)) {
      noteElement(id, note);
    }
    layout();
    refresh();
  };

  const fitOpen = (): void => {
    const { width, height } = size();
    const next = openView(project.canvas, width, height);
    if (next !== undefined) {
      viewport = next;
      opened = keyOf(next);
      layout();
    }
  };

  /** Make a change the user made the project, and tell the owner once. */
  const apply = (next: Project): void => {
    project = next;
    counter += 1;
    sync();
    deps.commit(next);
  };

  // ---- selection

  const choose = (next: Selection): void => {
    selection = next;
    refresh();
    if (!canEdit) {
      return;
    }
    if (next.kind === "board") {
      deps.choose(viewPrefs(next.name, "board", boards.get(next.name)?.label.textContent ?? ""));
    } else if (next.kind === "el") {
      deps.choose(viewPrefs(next.name, next.el.localName, next.el.textContent ?? ""));
    } else if (next.kind === "note") {
      deps.choose(viewPrefs(`note:${next.id}`, "note", project.canvas.notes[next.id]?.text ?? ""));
    }
  };

  const commitBoard = (name: string): void => {
    const art = boards.get(name);
    if (art === undefined) {
      return;
    }
    const html = art.serialize();
    if (html !== art.text()) {
      art.adopt(html);
      apply(setBoardHtml(project, name, html));
    }
  };

  const selectedName = (): string | undefined =>
    selection.kind === "board" || selection.kind === "el" ? selection.name : undefined;

  // ---- what the panel can do

  const insertNode = (kind: Exclude<InsertKind, "image">): Element => {
    if (kind === "text") {
      return make(doc, "p", {}, "Text");
    }
    if (kind === "link") {
      return make(doc, "a", { href: "https://", rel: "noopener noreferrer" }, "Link");
    }
    return make(
      doc,
      "div",
      { style: "padding:16px;background:var(--muted);border-radius:8px" },
      "Box",
    );
  };

  const placeNode = (name: string, node: Element): void => {
    const art = boards.get(name);
    if (art === undefined) {
      return;
    }
    if (selection.kind === "el" && selection.el.isConnected) {
      selection.el.after(node);
    } else {
      art.root.appendChild(node);
    }
    commitBoard(name);
    choose({ kind: "el", name, el: node });
  };

  const insertImage = (name: string, file: File): void => {
    void deps.upload(file).then((path) => {
      if (path !== undefined) {
        placeNode(name, make(doc, "img", { src: path, alt: "" }));
      }
    });
  };

  const pickImage = (name: string): void => {
    const input = make(doc, "input", { type: "file", accept: "image/*" });
    on(input, "change", () => {
      const file = input.files?.item(0);
      if (file !== null && file !== undefined) {
        insertImage(name, file);
      }
    });
    input.click();
  };

  const withElement = (run: (name: string, el: Element) => void): void => {
    if (canEdit && selection.kind === "el") {
      run(selection.name, selection.el);
    }
  };

  const actions: InspectorActions = {
    retitle: (title) => {
      if (canEdit && selection.kind === "board") {
        apply(patchBoard(project, selection.name, { title }));
      }
    },
    resize: (w, h) => {
      if (canEdit && selection.kind === "board") {
        apply(
          patchBoard(project, selection.name, {
            w: Math.max(MIN_BOARD, w),
            h: Math.max(MIN_BOARD, h),
          }),
        );
      }
    },
    removeBoard: () => {
      if (canEdit && selection.kind === "board") {
        const { name } = selection;
        if (deps.confirm(`Delete the artboard ${name}?`)) {
          apply(removeBoard(project, name));
        }
      }
    },
    note: (patch, drop) => {
      if (canEdit && selection.kind === "note") {
        apply(patchNote(project, selection.id, patch, drop));
      }
    },
    removeNote: () => {
      if (canEdit && selection.kind === "note") {
        apply(removeNote(project, selection.id));
      }
    },
    text: (value) =>
      withElement((name, el) => {
        el.textContent = value;
        commitBoard(name);
      }),
    style: (property, value) =>
      withElement((name, el) => {
        if (el instanceof HTMLElement || el instanceof SVGElement) {
          if (value.trim() === "") {
            el.style.removeProperty(property);
          } else {
            el.style.setProperty(property, cleanCss(value));
          }
          commitBoard(name);
        }
      }),
    insert: (kind) => {
      const name = selectedName();
      if (!canEdit || name === undefined) {
        return;
      }
      if (kind === "image") {
        pickImage(name);
      } else {
        placeNode(name, insertNode(kind));
      }
    },
    move: (delta) =>
      withElement((name, el) => {
        const sibling = delta < 0 ? el.previousElementSibling : el.nextElementSibling;
        if (sibling !== null && !sibling.hasAttribute("data-fixed")) {
          if (delta < 0) {
            sibling.before(el);
          } else {
            sibling.after(el);
          }
          commitBoard(name);
        }
      }),
    duplicate: () =>
      withElement((name, el) => {
        const copy = el.cloneNode(true);
        if (copy instanceof Element) {
          el.after(copy);
          commitBoard(name);
          choose({ kind: "el", name, el: copy });
        }
      }),
    removeElement: () =>
      withElement((name, el) => {
        el.remove();
        commitBoard(name);
        choose({ kind: "board", name });
      }),
    selectParent: () => selectParent(),
  };

  function selectParent(): void {
    if (selection.kind === "el") {
      const parent = selection.el.parentElement;
      choose(
        parent === null
          ? { kind: "board", name: selection.name }
          : { kind: "el", name: selection.name, el: parent },
      );
    } else if (selection.kind !== "none") {
      choose({ kind: "none" });
    }
  }

  // ---- direct edit

  /** A redraw can replace the element being edited; its blur never comes, so the slot would stay taken. */
  const dropDetached = (): void => {
    if (editing !== undefined && !editing.isConnected) {
      editing = undefined;
    }
  };

  const editText = (target: HTMLElement, done: (changed: boolean) => void): void => {
    dropDetached();
    if (!canEdit || editing !== undefined) {
      return;
    }
    const before = target.textContent;
    editing = target;
    target.setAttribute("contenteditable", "plaintext-only");
    target.focus();
    const finish = (): void => {
      target.removeEventListener("blur", finish);
      target.removeAttribute("contenteditable");
      // A newer edit may own the slot already.
      if (editing === target) {
        editing = undefined;
      }
      done(target.textContent !== before);
    };
    target.addEventListener("blur", finish);
  };

  // ---- what an event hit

  const hit = (event: Event) => {
    const path = event.composedPath().filter((node): node is Element => node instanceof Element);
    const inner = path.find(
      (el) => el.getRootNode() instanceof ShadowRoot && !el.hasAttribute("data-fixed"),
    );
    const wrap = path.find((el) => el.classList.contains("board") && el.hasAttribute("data-name"));
    return {
      inner,
      handle: path.some((el) => el.classList.contains("handle")),
      label: path.some((el) => el.classList.contains("label")),
      board: wrap?.getAttribute("data-name") ?? undefined,
      note: path.find((el) => el.hasAttribute("data-note"))?.getAttribute("data-note") ?? undefined,
      link: path.find((el) => el.localName === "a" && el.hasAttribute("href")),
    };
  };

  // ---- gestures

  const startGesture = (event: PointerEvent): Gesture => {
    const target = hit(event);
    const here = { x: event.clientX, y: event.clientY };
    if (canEdit && target.handle && target.board !== undefined) {
      const board = project.canvas.boards[target.board];
      if (board !== undefined) {
        choose({ kind: "board", name: target.board });
        return { kind: "resize", name: target.board, ...here, w: board.w, h: board.h };
      }
    }
    if (canEdit && target.note !== undefined) {
      const note = project.canvas.notes[target.note];
      if (note !== undefined) {
        choose({ kind: "note", id: target.note });
        return { kind: "note", id: target.note, ...here, ox: note.x, oy: note.y };
      }
    }
    if (canEdit && target.board !== undefined) {
      const board = project.canvas.boards[target.board];
      if (target.inner !== undefined) {
        choose({ kind: "el", name: target.board, el: target.inner });
      } else if (board !== undefined) {
        choose({ kind: "board", name: target.board });
        return { kind: "board", name: target.board, ...here, ox: board.x, oy: board.y };
      }
    }
    return {
      kind: "pan",
      ...here,
      view: viewport,
      board: target.board,
      link: target.link !== undefined,
      keep: canEdit && target.board !== undefined && target.inner !== undefined,
    };
  };

  /** Capture only a real drag, so a plain click keeps the target it hit. */
  const capture = (pointerId: number): void => {
    if (typeof view.setPointerCapture === "function" && !captured.has(pointerId)) {
      captured.add(pointerId);
      view.setPointerCapture(pointerId);
    }
  };

  const onDown = (event: PointerEvent): void => {
    if (event.button !== 0 || player.playing()) {
      return;
    }
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (pointers.size === 2) {
      capture(event.pointerId);
      const [one, two] = Array.from(pointers.values());
      gesture =
        one === undefined || two === undefined
          ? undefined
          : { kind: "pinch", distance: Math.hypot(one.x - two.x, one.y - two.y), view: viewport };
      // A second finger ends any drag without a change; the boards go back to the project.
      sync();
      return;
    }
    gesture = startGesture(event);
  };

  const moved = (g: { readonly x: number; readonly y: number }, event: PointerEvent): number =>
    Math.hypot(event.clientX - g.x, event.clientY - g.y);

  const onMove = (event: PointerEvent): void => {
    if (!pointers.has(event.pointerId) || gesture === undefined) {
      return;
    }
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const g = gesture;
    if (g.kind !== "pinch" && moved(g, event) >= DRAG_SLOP) {
      capture(event.pointerId);
    }
    const frame = view.getBoundingClientRect();
    if (g.kind === "pinch") {
      const [one, two] = Array.from(pointers.values());
      if (one !== undefined && two !== undefined) {
        const distance = Math.hypot(one.x - two.x, one.y - two.y);
        viewport = zoomAround(
          g.view,
          distance / Math.max(1, g.distance),
          (one.x + two.x) / 2 - frame.left,
          (one.y + two.y) / 2 - frame.top,
        );
        layout();
      }
    } else if (g.kind === "pan") {
      viewport = {
        ...viewport,
        px: g.view.px + event.clientX - g.x,
        py: g.view.py + event.clientY - g.y,
      };
      layout();
    } else if (g.kind === "board") {
      const art = boards.get(g.name);
      if (art !== undefined && moved(g, event) >= DRAG_SLOP) {
        art.wrap.style.left = `${g.ox + (event.clientX - g.x) / viewport.zoom}px`;
        art.wrap.style.top = `${g.oy + (event.clientY - g.y) / viewport.zoom}px`;
        outline.update();
      }
    } else if (g.kind === "resize") {
      const art = boards.get(g.name);
      if (art !== undefined && moved(g, event) >= DRAG_SLOP) {
        art.wrap.style.width = `${Math.max(MIN_BOARD, g.w + (event.clientX - g.x) / viewport.zoom)}px`;
        art.wrap.style.height = `${Math.max(MIN_BOARD, g.h + (event.clientY - g.y) / viewport.zoom)}px`;
        outline.update();
      }
    } else {
      const el = notes.get(g.id);
      if (el !== undefined && moved(g, event) >= DRAG_SLOP) {
        el.style.left = `${g.ox + (event.clientX - g.x) / viewport.zoom}px`;
        el.style.top = `${g.oy + (event.clientY - g.y) / viewport.zoom}px`;
        outline.update();
      }
    }
  };

  /** The gesture ended where `event` is. One change at most, and only a drag past the slop. */
  const finish = (event: PointerEvent, cancelled: boolean): void => {
    const g = gesture;
    pointers.delete(event.pointerId);
    captured.delete(event.pointerId);
    if (pointers.size > 0 || g === undefined) {
      return;
    }
    gesture = undefined;
    if (g.kind === "pinch") {
      return;
    }
    const dragged = !cancelled && g.kind !== "pan" && moved(g, event) >= DRAG_SLOP;
    const dx = (event.clientX - g.x) / viewport.zoom;
    const dy = (event.clientY - g.y) / viewport.zoom;
    if (g.kind === "board" && dragged) {
      apply(patchBoard(project, g.name, { x: round(g.ox + dx), y: round(g.oy + dy) }));
    } else if (g.kind === "resize" && dragged) {
      apply(
        patchBoard(project, g.name, {
          w: round(Math.max(MIN_BOARD, g.w + dx)),
          h: round(Math.max(MIN_BOARD, g.h + dy)),
        }),
      );
    } else if (g.kind === "note" && dragged) {
      apply(patchNote(project, g.id, { x: round(g.ox + dx), y: round(g.oy + dy) }));
    } else if (g.kind === "pan" && !cancelled && moved(g, event) < DRAG_SLOP) {
      clicked(g);
    } else {
      sync();
    }
  };

  /**
   * A press that moved nothing. A viewer's click on a board starts the player, unless it hit a link,
   * which has its own click. An editor's click on a board part keeps its selection; the empty canvas clears it.
   */
  const clicked = (g: Extract<Gesture, { readonly kind: "pan" }>): void => {
    if (!canEdit) {
      if (g.board !== undefined && !g.link) {
        player.start(g.board);
      }
    } else if (!g.keep) {
      choose({ kind: "none" });
    }
  };

  const onUp = (event: PointerEvent): void => finish(event, false);
  const onCancel = (event: PointerEvent): void => finish(event, true);

  const onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    const frame = view.getBoundingClientRect();
    viewport = wheelView(viewport, {
      deltaX: event.deltaX,
      deltaY: event.deltaY,
      zoom: event.ctrlKey || event.metaKey,
      x: event.clientX - frame.left,
      y: event.clientY - frame.top,
    });
    layout();
  };

  const onClick = (event: MouseEvent): void => {
    event.preventDefault();
    const target = hit(event);
    if (target.link === undefined || canEdit) {
      return;
    }
    const href = target.link.getAttribute("href") ?? "";
    const name = linkTarget(href, listing());
    if (name !== undefined) {
      player.start(name);
    } else if (/^https?:\/\//iu.test(href)) {
      deps.openLink(href);
    }
  };

  const onDblClick = (event: MouseEvent): void => {
    if (!canEdit) {
      return;
    }
    const target = hit(event);
    if (target.note !== undefined) {
      const el = notes.get(target.note);
      const id = target.note;
      if (el !== undefined) {
        editText(el, (changed) => {
          if (changed) {
            apply(patchNote(project, id, { text: el.textContent ?? "" }));
          }
        });
      }
    } else if (target.board !== undefined && target.inner instanceof HTMLElement) {
      const name = target.board;
      editText(target.inner, (changed) => {
        if (changed) {
          commitBoard(name);
        }
      });
    }
  };

  // ---- keys, paste and drop

  const onKey = (event: KeyboardEvent): void => {
    dropDetached();
    if (editing !== undefined) {
      if (event.key === "Escape") {
        editing.blur();
      }
      return;
    }
    const origin = event.target;
    if (
      origin instanceof HTMLInputElement ||
      origin instanceof HTMLTextAreaElement ||
      origin instanceof HTMLSelectElement
    ) {
      return;
    }
    if (player.key(event)) {
      return;
    }
    const mod = event.ctrlKey || event.metaKey;
    const lower = event.key.toLowerCase();
    if (event.key === "Escape") {
      selectParent();
    } else if (mod && canEdit && lower === "z") {
      event.preventDefault();
      if (event.shiftKey) {
        deps.redo();
      } else {
        deps.undo();
      }
    } else if (mod && canEdit && lower === "y") {
      event.preventDefault();
      deps.redo();
    } else if (canEdit && (event.key === "Delete" || event.key === "Backspace")) {
      removeSelection(event);
    }
  };

  const removeSelection = (event: Event): void => {
    if (selection.kind === "el") {
      event.preventDefault();
      actions.removeElement();
    } else if (selection.kind === "board") {
      event.preventDefault();
      actions.removeBoard();
    } else if (selection.kind === "note") {
      event.preventDefault();
      actions.removeNote();
    }
  };

  const takeFiles = (files: FileList | null | undefined): void => {
    const name = selectedName() ?? project.canvas.order[0];
    const file = files?.item(0);
    if (canEdit && name !== undefined && file !== null && file !== undefined) {
      insertImage(name, file);
    }
  };
  const onPaste = (event: ClipboardEvent): void => {
    dropDetached();
    if (canEdit && editing === undefined) {
      takeFiles(event.clipboardData?.files);
    }
  };
  const onDrop = (event: DragEvent): void => {
    event.preventDefault();
    takeFiles(event.dataTransfer?.files);
  };
  const onDragOver = (event: DragEvent): void => event.preventDefault();

  // ---- commands

  const listing = () =>
    project.canvas.order.flatMap((name) => {
      const board = project.canvas.boards[name];
      return board === undefined
        ? []
        : [{ name, title: board.title ?? stemOf(name), w: board.w, h: board.h }];
    });

  const player = createPlayer({
    parent: host,
    boards: listing,
    nodes: (name) => Array.from(boards.get(name)?.root.childNodes ?? []),
    openLink: deps.openLink,
    deck: deps.deck,
    changed: (playing) => {
      body.classList.toggle("playing", playing);
      deps.report({ zoom: viewport.zoom, playing });
    },
  });

  const noteId = (): string => {
    let id = `n${Date.now().toString(36)}`;
    for (let n = 2; Object.hasOwn(project.canvas.notes, id); n += 1) {
      id = `n${Date.now().toString(36)}${n}`;
    }
    return id;
  };

  const centre = (): { readonly x: number; readonly y: number } => ({
    x: size().width / 2,
    y: size().height / 2,
  });

  const command = (name: string): void => {
    if (name === "play") {
      player.start(selectedName());
    } else if (name === "zoom-in" || name === "zoom-out") {
      const at = centre();
      viewport = zoomAround(viewport, name === "zoom-in" ? ZOOM_STEP : 1 / ZOOM_STEP, at.x, at.y);
      layout();
    } else if (name === "fit") {
      const all = boundsOf(project.canvas);
      if (all !== undefined) {
        viewport = fitView(all, size().width, size().height);
        layout();
      }
    } else if (canEdit && name === "add-board") {
      const made = nextBoard(project, selectedName(), deps.deck);
      apply(addBoard(project, made.name, made.board, BLANK));
      choose({ kind: "board", name: made.name });
    } else if (canEdit && name === "add-note") {
      const at = toWorld(viewport, 80, 80);
      const id = noteId();
      apply(
        addNote(project, id, {
          x: round(at.x),
          y: round(at.y),
          w: 220,
          s: Math.max(1, Number((1.25 / viewport.zoom).toFixed(1))),
          text: "Note",
          fill: "yellow",
        }),
      );
      choose({ kind: "note", id });
    } else if (canEdit && name === "undo") {
      deps.undo();
    } else if (canEdit && name === "redo") {
      deps.redo();
    }
  };

  // ---- wiring

  view.addEventListener("pointerdown", onDown);
  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onCancel);
  view.addEventListener("wheel", onWheel, { passive: false });
  view.addEventListener("click", onClick);
  view.addEventListener("dblclick", onDblClick);
  doc.addEventListener("keydown", onKey);
  if (canEdit) {
    doc.addEventListener("paste", onPaste);
    view.addEventListener("dragover", onDragOver);
    view.addEventListener("drop", onDrop);
  }
  // Fit again as the view settles, until the user moves it.
  const resize =
    typeof ResizeObserver === "undefined"
      ? undefined
      : new ResizeObserver(() => {
          if (didOpen && keyOf(viewport) === opened) {
            fitOpen();
          }
          outline.update();
        });
  resize?.observe(view);

  return {
    view,
    panel,
    load: (next) => {
      project = next;
      sync();
      if (!didOpen && next.canvas.order.length > 0) {
        didOpen = true;
        fitOpen();
      }
    },
    project: () => project,
    seq: () => counter,
    command,
    pictures: (kind) => {
      const selected = selectedName();
      const wraps = project.canvas.order.flatMap((name) => {
        const wrap = boards.get(name)?.wrap;
        return wrap === undefined ? [] : [wrap];
      });
      if (kind === "pdf") {
        return wraps.length === 0 ? [view] : wraps;
      }
      const one = selected === undefined ? undefined : boards.get(selected)?.wrap;
      return [one ?? view];
    },
    count: () => project.canvas.order.length,
    show: (index) => {
      const name = project.canvas.order[index];
      if (name !== undefined) {
        selection = { kind: "board", name };
        refresh();
      }
    },
    selected: () => ({
      kind: selection.kind,
      name:
        selection.kind === "note" ? selection.id : selection.kind === "none" ? "" : selection.name,
    }),
    dispose: () => {
      view.removeEventListener("pointerdown", onDown);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      doc.removeEventListener("keydown", onKey);
      doc.removeEventListener("paste", onPaste);
      resize?.disconnect();
      outline.dispose();
      player.dispose();
      style.remove();
      body.classList.remove("canvas", "readonly", "playing");
    },
  };
};
