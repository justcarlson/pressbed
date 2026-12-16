/// <reference lib="dom" />
/**
 * The board in the DOM: a `#view` that clips, a `#world` that pans and zooms, and in it one
 * element per shape and one SVG for the arrows and the strokes. The controller reads the store and
 * draws it; a gesture shows a local preview and, when it ends, hands one command to the store.
 *
 * Rules the controller keeps:
 * - Only the primary button acts. A secondary or middle press does nothing, and a cancelled
 *   pointer puts the preview back without a write.
 * - A person who may not edit can pan, zoom and fit, and nothing else: no write, no change to the
 *   shapes on the screen.
 * - Showing a comment moves the world, never the scroll of `#view`.
 */
import {
  DRAG_MIN,
  type Box,
  type Point,
  type View,
  boundsOf,
  boxOf,
  byId,
  centerOn,
  clampZoom,
  endsOf,
  fitView,
  inCorner,
  lineBetween,
  pathBox,
  resized,
  toWorld,
  zoomAt,
} from "./geometry.ts";
import { addCommand, deleteCommand, patchCommand } from "./commands.ts";
import {
  FILLS,
  type Fill,
  type Shape,
  fillOf,
  isArrow,
  isNode,
  isPath,
  newShapeId,
} from "./shapes.ts";
import type { BoardStore } from "./store.ts";

const SVG = "http://www.w3.org/2000/svg";

export const HINT_EDIT = "Drag to move, double-click to write, drag the corner to resize.";
export const HINT_VIEW = "View only";

/** What the bar needs to know. */
export interface BoardReflect {
  readonly canEdit: boolean;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly selected: "none" | "node" | "other";
  readonly fill: Fill | "";
  readonly pen: boolean;
  /** The first end of an arrow that is waiting for its second. */
  readonly arrowing: boolean;
  readonly arrowFrom: boolean;
  readonly hint: string;
}

/** What the bar may ask for. */
export type BoardAction =
  | "add-note"
  | "add-box"
  | "add-text"
  | "arrow"
  | "pen"
  | "delete"
  | "fit"
  | "undo"
  | "redo"
  | `fill-${Fill}`;

export interface ShowTarget {
  readonly id?: string | undefined;
  readonly text?: string | undefined;
}

export interface BoardController {
  readonly act: (action: BoardAction) => void;
  readonly fit: () => void;
  /** Bring a shape to the center and mark it. `false` when no shape matches. */
  readonly showComment: (target: ShowTarget) => boolean;
  /** The elements a picture of the board may use. */
  readonly pictures: () => ReadonlyArray<Element>;
  readonly view: () => View;
  readonly selection: () => string | undefined;
  readonly destroy: () => void;
}

type Gesture =
  | { readonly kind: "pan"; readonly from: Point; readonly view: View }
  | {
      readonly kind: "move";
      readonly id: string;
      readonly from: Point;
      readonly box: Box;
      moved: boolean;
    }
  | { readonly kind: "resize"; readonly id: string; readonly from: Point; readonly box: Box }
  | { readonly kind: "draw"; readonly points: Array<number> };

interface Preview {
  readonly id: string;
  readonly box: Partial<Box>;
}

const isElement = (value: unknown): value is Element =>
  typeof value === "object" && value !== null && "nodeType" in value && value.nodeType === 1;

const px = (value: number): string => `${Math.round(value * 100) / 100}px`;

const editingAttr = "contenteditable";

const isEditable = (target: Element | null): boolean =>
  target !== null && target.closest(`[${editingAttr}]`) !== null;

const isField = (target: Element | null): boolean =>
  target !== null && target.closest("input, select, textarea, [contenteditable]") !== null;

const svgEl = (doc: Document, name: string): SVGElement => doc.createElementNS(SVG, name);

export interface BoardPorts {
  readonly report: (state: BoardReflect) => void;
  readonly random?: () => number;
}

export const mountBoard = (
  host: HTMLElement,
  store: BoardStore,
  ports: BoardPorts,
): BoardController => {
  const doc = host.ownerDocument;
  const view = doc.createElement("div");
  view.id = "view";
  view.tabIndex = 0;
  const world = doc.createElement("div");
  world.id = "world";
  const layer = svgEl(doc, "svg");
  const defs = svgEl(doc, "defs");
  const marker = svgEl(doc, "marker");
  marker.setAttribute("id", "head");
  marker.setAttribute("viewBox", "0 0 10 10");
  marker.setAttribute("refX", "9");
  marker.setAttribute("refY", "5");
  marker.setAttribute("markerWidth", "8");
  marker.setAttribute("markerHeight", "8");
  marker.setAttribute("orient", "auto-start-reverse");
  const tip = svgEl(doc, "path");
  tip.setAttribute("d", "M0 0 L10 5 L0 10 z");
  tip.setAttribute("fill", "currentColor");
  marker.append(tip);
  defs.append(marker);
  layer.append(defs);
  world.append(layer);
  view.append(world);
  host.append(view);

  const state = {
    view: { x: 0, y: 0, zoom: 1 } as View,
    selected: undefined as string | undefined,
    from: undefined as string | undefined,
    arrowing: false,
    pen: false,
    autoFit: true,
    gesture: undefined as Gesture | undefined,
    preview: undefined as Preview | undefined,
    stroke: undefined as SVGElement | undefined,
    editing: undefined as
      | { readonly id: string; readonly el: HTMLElement; readonly was: string }
      | undefined,
    shown: undefined as string | undefined,
  };
  const pointers = new Map<number, Point>();
  let pinch: { readonly distance: number; readonly view: View } | undefined;
  const nodes = new Map<string, HTMLElement>();
  const lines = new Map<string, SVGElement>();

  const size = (): { readonly w: number; readonly h: number } => {
    const rect = view.getBoundingClientRect();
    return {
      w: view.clientWidth > 0 ? view.clientWidth : rect.width,
      h: view.clientHeight > 0 ? view.clientHeight : rect.height,
    };
  };

  const shapes = (): ReadonlyMap<string, Shape> => store.shapes();

  const selectedShape = (): Shape | undefined =>
    state.selected === undefined ? undefined : shapes().get(state.selected);

  const reflect = (): BoardReflect => {
    const shape = selectedShape();
    const canEdit = store.canEdit();
    return {
      canEdit,
      canUndo: canEdit && store.canUndo(),
      canRedo: canEdit && store.canRedo(),
      selected: shape === undefined ? "none" : isNode(shape.data) ? "node" : "other",
      fill: shape !== undefined && isNode(shape.data) ? fillOf(shape.data) : "",
      pen: state.pen,
      arrowing: state.arrowing,
      arrowFrom: state.arrowing && state.from !== undefined,
      hint: canEdit ? HINT_EDIT : HINT_VIEW,
    };
  };

  let last = "";
  const tell = (): void => {
    const now = reflect();
    const key = JSON.stringify(now);
    if (key !== last) {
      last = key;
      ports.report(now);
    }
  };

  const applyView = (next: View): void => {
    state.view = next;
    world.style.transform = `translate(${px(next.x)}, ${px(next.y)}) scale(${next.zoom})`;
  };

  const boxFor = (shape: Shape): Box | undefined => {
    if (!isNode(shape.data)) {
      return undefined;
    }
    const base = boxOf(shape.data);
    const preview = state.preview;
    return preview !== undefined && preview.id === shape.id ? { ...base, ...preview.box } : base;
  };

  const line = (id: string): SVGElement => {
    const found = lines.get(id);
    if (found !== undefined) {
      return found;
    }
    return svgEl(doc, "line");
  };

  const drawNode = (shape: Shape, el: HTMLElement | undefined): HTMLElement => {
    const node = el ?? doc.createElement("div");
    const data = shape.data;
    if (!isNode(data)) {
      return node;
    }
    const box = boxFor(shape) ?? boxOf(data);
    const fill = fillOf(data);
    const classes = ["shape", data.kind === "note" ? "note" : data.kind];
    // A note starts yellow and a text starts with no fill: neither needs a class for that.
    const plain =
      (data.kind === "note" && fill === "yellow") ||
      (data.kind === "text" && data.fill === undefined);
    if (!plain) {
      classes.push(fill);
    }
    if (state.selected === shape.id) {
      classes.push("sel");
    }
    if (state.from === shape.id) {
      classes.push("from");
    }
    if (state.shown === shape.id) {
      classes.push("picked");
    }
    node.className = classes.join(" ");
    node.setAttribute("data-id", shape.id);
    node.style.left = px(box.x);
    node.style.top = px(box.y);
    node.style.width = px(box.w);
    node.style.height = px(box.h);
    if (state.editing?.id !== shape.id && node.textContent !== data.text) {
      node.textContent = data.text;
    }
    return node;
  };

  const render = (): void => {
    const all = shapes();
    // Nodes.
    for (const [id, el] of nodes) {
      const shape = all.get(id);
      if (shape === undefined || !isNode(shape.data)) {
        el.remove();
        nodes.delete(id);
      }
    }
    for (const shape of all.values()) {
      if (isNode(shape.data)) {
        const el = drawNode(shape, nodes.get(shape.id));
        if (!nodes.has(shape.id)) {
          nodes.set(shape.id, el);
          world.append(el);
        }
      }
    }
    // Arrows and strokes.
    const index = byId(all.values());
    for (const [id, el] of lines) {
      const shape = all.get(id);
      if (
        shape === undefined ||
        isNode(shape.data) ||
        (isArrow(shape.data) && endsOf(shape.data, index) === undefined)
      ) {
        el.remove();
        lines.delete(id);
      }
    }
    for (const shape of all.values()) {
      const data = shape.data;
      if (isArrow(data)) {
        const ends = endsOf(data, index);
        if (ends === undefined) {
          continue;
        }
        const from =
          state.preview?.id === data.from ? { ...ends[0], ...state.preview.box } : ends[0];
        const to = state.preview?.id === data.to ? { ...ends[1], ...state.preview.box } : ends[1];
        const geometry = lineBetween(from, to);
        const el = line(shape.id);
        el.setAttribute("x1", String(geometry.x1));
        el.setAttribute("y1", String(geometry.y1));
        el.setAttribute("x2", String(geometry.x2));
        el.setAttribute("y2", String(geometry.y2));
        el.setAttribute("marker-end", "url(#head)");
        el.setAttribute("data-id", shape.id);
        el.setAttribute("class", state.selected === shape.id ? "sel" : "");
        el.style.pointerEvents = "stroke";
        if (!lines.has(shape.id)) {
          lines.set(shape.id, el);
          layer.append(el);
        }
      } else if (isPath(data)) {
        const el = lines.get(shape.id) ?? svgEl(doc, "path");
        el.setAttribute("d", pathOf(data.points));
        el.setAttribute("data-id", shape.id);
        el.setAttribute("fill", "none");
        el.setAttribute("stroke", "currentColor");
        el.setAttribute("stroke-width", "3");
        el.setAttribute("stroke-linecap", "round");
        el.setAttribute("stroke-linejoin", "round");
        el.setAttribute("class", state.selected === shape.id ? "sel" : "");
        el.style.pointerEvents = "stroke";
        if (!lines.has(shape.id)) {
          lines.set(shape.id, el);
          layer.append(el);
        }
      }
    }
    // The first snapshot with something to show fits the view once.
    if (state.autoFit) {
      const next = fitView(boundsOf([...all.values()]), size());
      if (next !== undefined) {
        applyView(next);
        state.autoFit = false;
      }
    }
    tell();
  };

  const pathOf = (points: ReadonlyArray<number>): string => {
    const parts: Array<string> = [];
    for (let index = 0; index + 1 < points.length; index += 2) {
      parts.push(`${index === 0 ? "M" : "L"}${points[index]} ${points[index + 1]}`);
    }
    return parts.join(" ");
  };

  const select = (id: string | undefined): void => {
    state.selected = id;
    state.shown = undefined;
    render();
  };

  const manual = (): void => {
    state.autoFit = false;
  };

  const abort = (): void => {
    state.gesture = undefined;
    state.preview = undefined;
    if (state.stroke !== undefined) {
      state.stroke.remove();
      state.stroke = undefined;
    }
    pinch = undefined;
  };

  const screenPoint = (event: { readonly clientX: number; readonly clientY: number }): Point => {
    const rect = view.getBoundingClientRect();
    return { x: event.clientX - rect.left, y: event.clientY - rect.top };
  };

  const worldPoint = (event: { readonly clientX: number; readonly clientY: number }): Point =>
    toWorld(state.view, screenPoint(event));

  const shapeIdAt = (target: Element | null): string | undefined => {
    const hit = target?.closest("[data-id]");
    return hit === null || hit === undefined || !view.contains(hit)
      ? undefined
      : (hit.getAttribute("data-id") ?? undefined);
  };

  const center = (): Point => {
    const { w, h } = size();
    return toWorld(state.view, { x: w / 2, y: h / 2 });
  };

  const add = (kind: "note" | "box" | "text", text = ""): void => {
    const spot = center();
    const offset = (shapes().size % 5) * 24;
    const id = newShapeId(ports.random);
    const made = store.dispatch(
      addCommand(id, {
        kind,
        x: Math.round(spot.x - 90 + offset),
        y: Math.round(spot.y - 40 + offset),
        text,
      }),
    );
    if (made) {
      manual();
      state.arrowing = false;
      state.from = undefined;
      select(id);
    }
  };

  const remove = (): void => {
    if (!store.canEdit() || state.selected === undefined) {
      return;
    }
    const command = deleteCommand(shapes(), state.selected, store.raws());
    if (command !== undefined && store.dispatch(command)) {
      state.selected = undefined;
      render();
    }
  };

  const recolor = (fill: Fill): void => {
    const shape = selectedShape();
    if (shape === undefined || !isNode(shape.data)) {
      return;
    }
    const command = patchCommand(shapes(), shape.id, { fill });
    if (command !== undefined) {
      store.dispatch(command);
    }
  };

  const fit = (): void => {
    manual();
    const next = fitView(boundsOf([...shapes().values()]), size());
    if (next !== undefined) {
      applyView(next);
    }
  };

  const stopEditing = (commit: boolean): void => {
    const editing = state.editing;
    if (editing === undefined) {
      return;
    }
    state.editing = undefined;
    const text = (editing.el.textContent ?? "").trim();
    editing.el.removeAttribute(editingAttr);
    if (commit && text !== editing.was) {
      const command = patchCommand(shapes(), editing.id, { text });
      if (command !== undefined) {
        store.dispatch(command);
      }
    }
    editing.el.textContent = commit ? text : editing.was;
    render();
  };

  const startEditing = (id: string): void => {
    const el = nodes.get(id);
    const shape = shapes().get(id);
    if (!store.canEdit() || el === undefined || shape === undefined || !isNode(shape.data)) {
      return;
    }
    stopEditing(true);
    state.editing = { id, el, was: shape.data.text };
    el.setAttribute(editingAttr, "plaintext-only");
    el.focus({ preventScroll: true });
  };

  // ---- pointers ----

  /**
   * Take the pointer only once a drag, resize, stroke or pan really starts. A press that may still
   * become a double click must keep its own target: a captured pointer retargets the click and the
   * double click to the board, and a shape could not be edited in a real browser.
   */
  const capture = (event: PointerEvent): void => {
    if (typeof view.setPointerCapture === "function" && Number.isFinite(event.pointerId)) {
      view.setPointerCapture(event.pointerId);
    }
  };

  const onDown = (event: PointerEvent): void => {
    if (event.button !== 0) {
      return;
    }
    const target = isElement(event.target) ? event.target : null;
    if (isEditable(target)) {
      return;
    }
    stopEditing(true);
    pointers.set(event.pointerId, screenPoint(event));
    if (pointers.size === 2) {
      // Two fingers: pan and zoom. A shape drag in progress is put back, and nothing is written.
      abort();
      render();
      const [a, b] = [...pointers.values()];
      if (a !== undefined && b !== undefined) {
        pinch = { distance: Math.hypot(a.x - b.x, a.y - b.y), view: state.view };
      }
      manual();
      return;
    }
    if (pointers.size > 2 || pinch !== undefined) {
      return;
    }
    const id = shapeIdAt(target);
    const shape = id === undefined ? undefined : shapes().get(id);
    const canEdit = store.canEdit();

    if (state.arrowing && canEdit) {
      if (shape !== undefined && isNode(shape.data)) {
        if (state.from === undefined) {
          state.from = shape.id;
          render();
        } else if (state.from !== shape.id) {
          store.dispatch(
            addCommand(newShapeId(ports.random), { kind: "arrow", from: state.from, to: shape.id }),
          );
          state.from = undefined;
          state.arrowing = false;
          render();
        }
      } else {
        state.from = undefined;
        render();
      }
      return;
    }
    if (shape !== undefined) {
      const wasSelected = state.selected === shape.id;
      select(shape.id);
      if (canEdit && isNode(shape.data)) {
        const box = boxOf(shape.data);
        const el = nodes.get(shape.id);
        const rect = el?.getBoundingClientRect();
        const local =
          rect === undefined
            ? undefined
            : {
                x: (event.clientX - rect.left) / state.view.zoom,
                y: (event.clientY - rect.top) / state.view.zoom,
              };
        const resizing =
          wasSelected && local !== undefined && inCorner(local.x, local.y, box.w, box.h);
        state.gesture = resizing
          ? { kind: "resize", id: shape.id, from: screenPoint(event), box }
          : { kind: "move", id: shape.id, from: screenPoint(event), box, moved: false };
      }
      return;
    }
    if (canEdit && state.pen) {
      const spot = worldPoint(event);
      state.gesture = { kind: "draw", points: [round1(spot.x), round1(spot.y)] };
      capture(event);
      const stroke = svgEl(doc, "path");
      stroke.setAttribute("fill", "none");
      stroke.setAttribute("stroke", "currentColor");
      stroke.setAttribute("stroke-width", "3");
      stroke.setAttribute("d", pathOf(state.gesture.points));
      layer.append(stroke);
      state.stroke = stroke;
      return;
    }
    select(undefined);
    state.from = undefined;
    state.gesture = { kind: "pan", from: screenPoint(event), view: state.view };
  };

  const round1 = (value: number): number => Math.round(value * 10) / 10;

  const onMove = (event: PointerEvent): void => {
    if (!pointers.has(event.pointerId)) {
      return;
    }
    const now = screenPoint(event);
    pointers.set(event.pointerId, now);
    if (pinch !== undefined && pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      if (a !== undefined && b !== undefined && pinch.distance > 0) {
        const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        const factor = Math.hypot(a.x - b.x, a.y - b.y) / pinch.distance;
        applyView(zoomAt(pinch.view, factor, mid));
      }
      return;
    }
    const gesture = state.gesture;
    if (gesture === undefined) {
      return;
    }
    if (gesture.kind === "draw") {
      const spot = worldPoint(event);
      const lastX = gesture.points.at(-2);
      const lastY = gesture.points.at(-1);
      if (
        lastX === undefined ||
        lastY === undefined ||
        Math.hypot(spot.x - lastX, spot.y - lastY) >= 2 / state.view.zoom
      ) {
        gesture.points.push(round1(spot.x), round1(spot.y));
        state.stroke?.setAttribute("d", pathOf(gesture.points));
      }
      return;
    }
    const dx = now.x - gesture.from.x;
    const dy = now.y - gesture.from.y;
    if (gesture.kind === "pan") {
      capture(event);
      manual();
      applyView({ ...gesture.view, x: gesture.view.x + dx, y: gesture.view.y + dy });
    } else if (gesture.kind === "move") {
      if (!gesture.moved && Math.hypot(dx, dy) < DRAG_MIN) {
        return;
      }
      if (!gesture.moved) {
        capture(event);
      }
      gesture.moved = true;
      state.preview = {
        id: gesture.id,
        box: {
          x: Math.round(gesture.box.x + dx / state.view.zoom),
          y: Math.round(gesture.box.y + dy / state.view.zoom),
        },
      };
      render();
    } else {
      capture(event);
      state.preview = {
        id: gesture.id,
        box: resized(gesture.box, dx / state.view.zoom, dy / state.view.zoom),
      };
      render();
    }
  };

  const onUp = (event: PointerEvent): void => {
    if (!pointers.has(event.pointerId)) {
      return;
    }
    pointers.delete(event.pointerId);
    if (pinch !== undefined) {
      if (pointers.size === 0) {
        pinch = undefined;
      }
      return;
    }
    const gesture = state.gesture;
    state.gesture = undefined;
    const preview = state.preview;
    state.preview = undefined;
    if (state.stroke !== undefined) {
      state.stroke.remove();
      state.stroke = undefined;
    }
    if (gesture === undefined || !store.canEdit()) {
      render();
      return;
    }
    if ((gesture.kind === "move" || gesture.kind === "resize") && preview !== undefined) {
      const { x, y, w, h } = preview.box;
      const patch =
        gesture.kind === "move" && x !== undefined && y !== undefined
          ? { x, y }
          : w !== undefined && h !== undefined
            ? { w, h }
            : {};
      const command = patchCommand(shapes(), gesture.id, patch);
      if (command !== undefined) {
        store.dispatch(command);
      }
    } else if (gesture.kind === "draw" && gesture.points.length >= 4) {
      const id = newShapeId(ports.random);
      store.dispatch(addCommand(id, { kind: "path", points: gesture.points }));
    }
    render();
  };

  const onCancel = (event: PointerEvent): void => {
    pointers.delete(event.pointerId);
    abort();
    render();
  };

  const onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    manual();
    if (event.ctrlKey || event.metaKey) {
      applyView(zoomAt(state.view, Math.exp(-event.deltaY * 0.01), screenPoint(event)));
    } else {
      applyView({ ...state.view, x: state.view.x - event.deltaX, y: state.view.y - event.deltaY });
    }
  };

  const onDouble = (event: MouseEvent): void => {
    let id = shapeIdAt(isElement(event.target) ? event.target : null);
    if (id === undefined && typeof doc.elementFromPoint === "function") {
      // A captured pointer or a layer on top retargets the event: hit-test the point itself.
      const hit = doc.elementFromPoint(event.clientX, event.clientY);
      id = shapeIdAt(isElement(hit) ? hit : null);
    }
    if (id !== undefined) {
      startEditing(id);
    }
  };

  const onBlur = (event: FocusEvent): void => {
    if (state.editing !== undefined && event.target === state.editing.el) {
      stopEditing(true);
    }
  };

  const onKey = (event: KeyboardEvent): void => {
    const target = isElement(event.target) ? event.target : null;
    if (state.editing !== undefined && target === state.editing.el) {
      if (event.key === "Escape") {
        event.preventDefault();
        stopEditing(false);
      }
      return;
    }
    if (isField(target)) {
      return;
    }
    const mod = event.ctrlKey || event.metaKey;
    if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      remove();
    } else if (event.key === "Escape") {
      if (state.from !== undefined || state.arrowing) {
        state.from = undefined;
        state.arrowing = false;
      } else {
        state.selected = undefined;
      }
      render();
    } else if (mod && event.key.toLowerCase() === "z") {
      event.preventDefault();
      if (event.shiftKey ? store.redo() : store.undo()) {
        render();
      }
    } else if (mod && event.key.toLowerCase() === "y") {
      event.preventDefault();
      if (store.redo()) {
        render();
      }
    }
  };

  const onPaste = (event: ClipboardEvent): void => {
    const target = isElement(event.target) ? event.target : null;
    if (isField(target) || !store.canEdit()) {
      return;
    }
    const text = event.clipboardData?.getData("text/plain").trim() ?? "";
    if (text !== "") {
      event.preventDefault();
      add("note", text);
    }
  };

  view.addEventListener("pointerdown", onDown);
  view.addEventListener("pointermove", onMove);
  view.addEventListener("pointerup", onUp);
  view.addEventListener("pointercancel", onCancel);
  view.addEventListener("wheel", onWheel, { passive: false });
  view.addEventListener("dblclick", onDouble);
  view.addEventListener("focusout", onBlur);
  doc.addEventListener("keydown", onKey);
  doc.addEventListener("paste", onPaste);

  const unsubscribe = store.subscribe(() => {
    if (!store.canEdit()) {
      // A person who lost the right to edit leaves a half-done edit or drag behind.
      if (state.gesture !== undefined || state.editing !== undefined) {
        abort();
        stopEditing(false);
      }
      state.arrowing = false;
      state.from = undefined;
      state.pen = false;
    }
    render();
  });

  render();

  const act = (action: BoardAction): void => {
    if (action === "fit") {
      fit();
      return;
    }
    if (!store.canEdit()) {
      return;
    }
    if (action === "add-note") {
      add("note");
    } else if (action === "add-box") {
      add("box");
    } else if (action === "add-text") {
      add("text");
    } else if (action === "arrow") {
      state.arrowing = !state.arrowing;
      state.from = undefined;
      state.pen = false;
      render();
    } else if (action === "pen") {
      state.pen = !state.pen;
      state.arrowing = false;
      state.from = undefined;
      render();
    } else if (action === "delete") {
      remove();
    } else if (action === "undo") {
      if (store.undo()) {
        render();
      }
    } else if (action === "redo") {
      if (store.redo()) {
        render();
      }
    } else {
      const fill = FILLS.find((one) => `fill-${one}` === action);
      if (fill !== undefined) {
        recolor(fill);
      }
    }
  };

  const showComment = (target: ShowTarget): boolean => {
    const all = [...shapes().values()];
    const hit =
      target.id !== undefined
        ? all.find((shape) => shape.id === target.id)
        : target.text === undefined || target.text === ""
          ? undefined
          : all.find((shape) => isNode(shape.data) && shape.data.text.includes(target.text ?? ""));
    if (hit === undefined) {
      return false;
    }
    const box = isNode(hit.data)
      ? boxOf(hit.data)
      : isPath(hit.data)
        ? pathBox(hit.data)
        : undefined;
    if (box === undefined) {
      return false;
    }
    manual();
    // Pan and zoom the world. The scroll of the clipping element never moves.
    applyView(
      centerOn({ ...state.view, zoom: clampZoom(Math.max(state.view.zoom, 0.5)) }, box, size()),
    );
    view.scrollTop = 0;
    view.scrollLeft = 0;
    state.shown = hit.id;
    render();
    return true;
  };

  return {
    act,
    fit,
    showComment,
    pictures: () => [view],
    view: () => state.view,
    selection: () => state.selected,
    destroy: () => {
      unsubscribe();
      view.removeEventListener("pointerdown", onDown);
      view.removeEventListener("pointermove", onMove);
      view.removeEventListener("pointerup", onUp);
      view.removeEventListener("pointercancel", onCancel);
      view.removeEventListener("wheel", onWheel);
      view.removeEventListener("dblclick", onDouble);
      view.removeEventListener("focusout", onBlur);
      doc.removeEventListener("keydown", onKey);
      doc.removeEventListener("paste", onPaste);
      view.remove();
    },
  };
};
