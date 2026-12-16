/** The infinite canvas as numbers: where the world sits in the view, and what fits where. */
import { type Canvas, type Note } from "./schema.ts";

export const MIN_ZOOM = 0.05;
export const MAX_ZOOM = 4;
/** A board smaller than this on screen (px) is focused when the canvas opens. */
export const SMALL = 120;
/** A board smaller than this on screen (px) hides its label. */
export const TINY = 48;

export interface Viewport {
  readonly zoom: number;
  readonly px: number;
  readonly py: number;
}

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export const clampZoom = (zoom: number): number => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));

/** Zoom by `factor` and keep the world point under (`cx`, `cy`) where it is. */
export const zoomAround = (view: Viewport, factor: number, cx: number, cy: number): Viewport => {
  const zoom = clampZoom(view.zoom * factor);
  const k = zoom / view.zoom;
  return { zoom, px: cx - (cx - view.px) * k, py: cy - (cy - view.py) * k };
};

/** The wheel: with ctrl or meta it zooms, else it pans. */
export const wheelView = (
  view: Viewport,
  wheel: {
    readonly deltaX: number;
    readonly deltaY: number;
    readonly zoom: boolean;
    readonly x: number;
    readonly y: number;
  },
): Viewport =>
  wheel.zoom
    ? zoomAround(view, Math.exp(-wheel.deltaY * 0.002), wheel.x, wheel.y)
    : { ...view, px: view.px - wheel.deltaX, py: view.py - wheel.deltaY };

/** The box a note takes, as far as the layout can tell before it is drawn. */
export const noteBox = (note: Note): Rect => {
  const s = note.s ?? 1;
  const titled = note.kind !== undefined;
  return {
    x: note.x,
    y: note.y,
    w: (titled ? note.text.length * 40 : (note.w ?? 220)) * s,
    h: (titled ? 72 : 120) * s,
  };
};

/** What a fit covers: the named boards, or every board and note. Room is left for the labels. */
export const boundsOf = (canvas: Canvas, names?: ReadonlyArray<string>): Rect | undefined => {
  const boxes: Array<Rect> = (names ?? Object.keys(canvas.boards)).flatMap((name) => {
    const board = canvas.boards[name];
    return board === undefined ? [] : [board];
  });
  if (names === undefined) {
    boxes.push(...Object.values(canvas.notes).map(noteBox));
  }
  if (boxes.length === 0) {
    return undefined;
  }
  const x0 = Math.min(...boxes.map((box) => box.x));
  const y0 = Math.min(...boxes.map((box) => box.y)) - 30;
  const x1 = Math.max(...boxes.map((box) => box.x + box.w));
  const y1 = Math.max(...boxes.map((box) => box.y + box.h));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
};

/** The viewport that shows `rect` whole and centered, never larger than life. */
export const fitView = (rect: Rect, width: number, height: number): Viewport => {
  const pad = width <= 720 ? 24 : 80;
  const zoom = clampZoom(
    Math.min(1, (width - 2 * pad) / Math.max(1, rect.w), (height - 2 * pad) / Math.max(1, rect.h)),
  );
  return {
    zoom,
    px: (width - rect.w * zoom) / 2 - rect.x * zoom,
    py: (height - rect.h * zoom) / 2 - rect.y * zoom,
  };
};

/** The viewport the canvas opens on: everything fits; a board too small to read is focused. */
export const openView = (canvas: Canvas, width: number, height: number): Viewport | undefined => {
  const all = boundsOf(canvas);
  if (all === undefined) {
    return undefined;
  }
  const view = fitView(all, width, height);
  const first = canvas.boards[canvas.order[0] ?? ""];
  if (first === undefined || first.w * view.zoom >= SMALL) {
    return view;
  }
  const focus = boundsOf(canvas, [canvas.order[0] ?? ""]);
  return focus === undefined ? view : fitView(focus, width, height);
};

/** The screen point of a world point, and back. */
export const toWorld = (view: Viewport, x: number, y: number): { x: number; y: number } => ({
  x: (x - view.px) / view.zoom,
  y: (y - view.py) / view.zoom,
});

/** A drag moves a thing by whole pixels once it passed this many: smaller is a click. */
export const DRAG_SLOP = 4;
