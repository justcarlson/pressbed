/**
 * The maths of the board, with no DOM: the box of a shape, where an arrow meets it, and the view
 * that fits a set of shapes. A view maps a world point to the screen: `screen = world * zoom + pan`.
 */
import { type NodeData, type PathData, type Shape, isArrow, isNode, isPath } from "./shapes.ts";

export interface Point {
  readonly x: number;
  readonly y: number;
}
export interface Box extends Point {
  readonly w: number;
  readonly h: number;
}
export interface View {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

export const DEFAULT_W = 180;
export const MIN_W = 60;
export const MIN_H = 30;
export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 4;
export const FIT_PAD = 80;
/** A drag shorter than this many pixels is a click. */
export const DRAG_MIN = 4;
/** The corner of a selected shape, in pixels, that starts a resize. */
export const CORNER = 16;

const DEFAULT_H: Readonly<Record<NodeData["kind"], number>> = { note: 100, box: 60, text: 32 };

export const clamp = (value: number, low: number, high: number): number =>
  Math.min(high, Math.max(low, value));

export const clampZoom = (zoom: number): number => clamp(zoom, MIN_ZOOM, MAX_ZOOM);

/** The box of a node in world space. A missing size reads as the default of its kind. */
export const boxOf = (node: NodeData): Box => ({
  x: node.x,
  y: node.y,
  w: node.w ?? DEFAULT_W,
  h: node.h ?? DEFAULT_H[node.kind],
});

const centerOf = (box: Box): Point => ({ x: box.x + box.w / 2, y: box.y + box.h / 2 });

/**
 * Where the ray from the center of `box` toward `toward` leaves the box. The ray is scaled by the
 * smaller of the two ratios, so a straight horizontal or vertical ray (one delta is zero, its
 * ratio infinite) still meets the near side.
 */
export const edge = (box: Box, toward: Point): Point => {
  const center = centerOf(box);
  const dx = toward.x - center.x;
  const dy = toward.y - center.y;
  if (dx === 0 && dy === 0) {
    return center;
  }
  const k = Math.min(box.w / 2 / Math.abs(dx), box.h / 2 / Math.abs(dy));
  return { x: center.x + dx * k, y: center.y + dy * k };
};

export interface Line {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

/** The line of an arrow: from the edge of one box to the edge of the other, along the centers. */
export const lineBetween = (from: Box, to: Box): Line => {
  const start = edge(from, centerOf(to));
  const end = edge(to, centerOf(from));
  return { x1: start.x, y1: start.y, x2: end.x, y2: end.y };
};

/** The shapes by id, for the lookups of an arrow's two ends. */
export const byId = (shapes: Iterable<Shape>): ReadonlyMap<string, Shape> =>
  new Map([...shapes].map((shape) => [shape.id, shape]));

/** The box around a freehand path, or nothing for a path with no point. */
export const pathBox = (path: PathData): Box | undefined => {
  const xs = path.points.filter((_, index) => index % 2 === 0);
  const ys = path.points.filter((_, index) => index % 2 === 1);
  if (xs.length === 0 || ys.length === 0) {
    return undefined;
  }
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
};

/** The boxes that an arrow joins, or nothing when an end is missing or is itself an arrow. */
export const endsOf = (
  arrow: { readonly from: string; readonly to: string },
  shapes: ReadonlyMap<string, Shape>,
): readonly [Box, Box] | undefined => {
  const from = shapes.get(arrow.from)?.data;
  const to = shapes.get(arrow.to)?.data;
  return from !== undefined && to !== undefined && isNode(from) && isNode(to)
    ? [boxOf(from), boxOf(to)]
    : undefined;
};

/**
 * The box around what a view should show. Nodes count by their own box; an arrow counts by the
 * boxes of its two ends, so an arrow never adds a bound of its own and never breaks the fit. A
 * board of arrows alone, or one that is empty, has no bounds.
 */
export const boundsOf = (shapes: ReadonlyArray<Shape>): Box | undefined => {
  const index = byId(shapes);
  const boxes: Array<Box> = [];
  for (const shape of shapes) {
    if (isNode(shape.data)) {
      boxes.push(boxOf(shape.data));
    } else if (isArrow(shape.data)) {
      const ends = endsOf(shape.data, index);
      if (ends !== undefined) {
        boxes.push(...ends);
      }
    } else if (isPath(shape.data)) {
      const box = pathBox(shape.data);
      if (box !== undefined) {
        boxes.push(box);
      }
    }
  }
  if (boxes.length === 0) {
    return undefined;
  }
  const left = Math.min(...boxes.map((box) => box.x));
  const top = Math.min(...boxes.map((box) => box.y));
  const right = Math.max(...boxes.map((box) => box.x + box.w));
  const bottom = Math.max(...boxes.map((box) => box.y + box.h));
  return { x: left, y: top, w: right - left, h: bottom - top };
};

/**
 * The view that shows `bounds` whole in a viewport, centered, never zoomed in past 1. `undefined`
 * stays where it is: the caller keeps its view.
 */
export const fitView = (
  bounds: Box | undefined,
  viewport: { readonly w: number; readonly h: number },
): View | undefined => {
  if (bounds === undefined || viewport.w <= 0 || viewport.h <= 0) {
    return undefined;
  }
  const fit = Math.min(
    1,
    (viewport.w - FIT_PAD) / Math.max(bounds.w, 1),
    (viewport.h - FIT_PAD) / Math.max(bounds.h, 1),
  );
  const zoom = clampZoom(fit);
  return {
    zoom,
    x: (viewport.w - bounds.w * zoom) / 2 - bounds.x * zoom,
    y: (viewport.h - bounds.h * zoom) / 2 - bounds.y * zoom,
  };
};

/** The view after a zoom by `factor` that keeps the world point under `anchor` where it is. */
export const zoomAt = (view: View, factor: number, anchor: Point): View => {
  const zoom = clampZoom(view.zoom * factor);
  const ratio = zoom / view.zoom;
  return {
    zoom,
    x: anchor.x - (anchor.x - view.x) * ratio,
    y: anchor.y - (anchor.y - view.y) * ratio,
  };
};

/** The view that puts the center of `box` in the center of the viewport, at the zoom it has. */
export const centerOn = (
  view: View,
  box: Box,
  viewport: { readonly w: number; readonly h: number },
): View => ({
  zoom: view.zoom,
  x: viewport.w / 2 - (box.x + box.w / 2) * view.zoom,
  y: viewport.h / 2 - (box.y + box.h / 2) * view.zoom,
});

/** A screen point as a world point. */
export const toWorld = (view: View, point: Point): Point => ({
  x: (point.x - view.x) / view.zoom,
  y: (point.y - view.y) / view.zoom,
});

/** The size after a resize drag from the corner: never smaller than the floor. */
export const resized = (start: Box, dx: number, dy: number): { w: number; h: number } => ({
  w: Math.max(MIN_W, Math.round(start.w + dx)),
  h: Math.max(MIN_H, Math.round(start.h + dy)),
});

/** Whether a point inside a selected shape, in its own pixels, is in the resize corner. */
export const inCorner = (offsetX: number, offsetY: number, w: number, h: number): boolean =>
  offsetX > w - CORNER && offsetY > h - CORNER;
