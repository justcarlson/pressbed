import { assert, describe, it } from "@effect/vitest";
import {
  boundsOf,
  boxOf,
  centerOn,
  edge,
  fitView,
  inCorner,
  lineBetween,
  resized,
  toWorld,
  zoomAt,
} from "../src/whiteboard/geometry.ts";
import type { Shape } from "../src/whiteboard/shapes.ts";

const box = (id: string, x: number, y = 0): Shape => ({
  id,
  data: { kind: "box", x, y, w: 180, h: 60, text: id },
});
const arrow = (id: string, from: string, to: string): Shape => ({
  id,
  data: { kind: "arrow", from, to },
});

describe("edge", () => {
  const left = { x: 0, y: 0, w: 180, h: 60 };

  it("leaves a box at its near side on a straight horizontal line", () => {
    const line = lineBetween(left, { x: 320, y: 0, w: 180, h: 60 });
    assert.deepStrictEqual([line.x1, line.y1, line.x2, line.y2], [180, 30, 320, 30]);
    const far = lineBetween(left, { x: 400, y: 0, w: 180, h: 60 });
    assert.deepStrictEqual([far.x1, far.x2], [180, 400]);
  });

  it("goes straight down when the other box is right below", () => {
    const line = lineBetween(left, { x: 0, y: 200, w: 180, h: 60 });
    assert.deepStrictEqual([line.x1, line.y1, line.x2, line.y2], [90, 60, 90, 200]);
  });

  it("clips a diagonal at the side the ray crosses first", () => {
    const point = edge(left, { x: 90 + 300, y: 30 + 30 });
    assert.deepStrictEqual(point, { x: 180, y: 39 });
    const steep = edge(left, { x: 90 + 30, y: 30 + 300 });
    assert.deepStrictEqual([steep.y, Math.round(steep.x * 10) / 10], [60, 93]);
  });

  it("gives the center for a target at the center", () => {
    assert.deepStrictEqual(edge(left, { x: 90, y: 30 }), { x: 90, y: 30 });
  });
});

describe("boxOf", () => {
  it("reads a missing size as the default of the kind", () => {
    assert.deepStrictEqual(boxOf({ kind: "note", x: 1, y: 2, text: "" }), {
      x: 1,
      y: 2,
      w: 180,
      h: 100,
    });
    assert.deepStrictEqual(boxOf({ kind: "box", x: 1, y: 2, text: "" }), {
      x: 1,
      y: 2,
      w: 180,
      h: 60,
    });
    assert.deepStrictEqual(boxOf({ kind: "text", x: 1, y: 2, w: 50, text: "" }), {
      x: 1,
      y: 2,
      w: 50,
      h: 32,
    });
  });
});

describe("fit", () => {
  const viewport = { w: 1000, h: 600 };

  it("shows the shapes whole and centered, never zoomed in past 1", () => {
    const view = fitView(boundsOf([box("a", 0), box("b", 320)]), viewport);
    assert.strictEqual(view?.zoom, 1);
    assert.deepStrictEqual([view?.x, view?.y], [250, 270]);
  });

  it("zooms out to fit a wide board with a pad of 80", () => {
    const view = fitView(boundsOf([box("a", 0), box("b", 4820)]), viewport);
    assert.strictEqual(view?.zoom, (1000 - 80) / 5000);
  });

  it("has no bounds for an empty board", () => {
    assert.isUndefined(boundsOf([]));
    assert.isUndefined(fitView(undefined, viewport));
  });

  it("has no bounds for arrows whose ends are not on the board", () => {
    assert.isUndefined(boundsOf([arrow("e", "x", "y")]));
    assert.isUndefined(boundsOf([arrow("e", "x", "y"), arrow("f", "e", "x")]));
  });

  it("counts the ends of an arrow, and an arrow never makes a bound of its own", () => {
    assert.deepStrictEqual(boundsOf([box("x", 0), box("y", 320), arrow("e", "x", "y")]), {
      x: 0,
      y: 0,
      w: 500,
      h: 60,
    });
    assert.deepStrictEqual(boundsOf([box("x", 0), arrow("e", "x", "gone")]), {
      x: 0,
      y: 0,
      w: 180,
      h: 60,
    });
  });

  it("gives no view in a viewport with no size", () => {
    assert.isUndefined(fitView({ x: 0, y: 0, w: 10, h: 10 }, { w: 0, h: 0 }));
  });
});

describe("view maths", () => {
  it("keeps the point under the pointer still while zooming", () => {
    const view = { x: 30, y: 40, zoom: 1 };
    const anchor = { x: 200, y: 150 };
    const world = toWorld(view, anchor);
    const next = zoomAt(view, 2, anchor);
    assert.strictEqual(next.zoom, 2);
    assert.deepStrictEqual(
      [world.x * next.zoom + next.x, world.y * next.zoom + next.y],
      [anchor.x, anchor.y],
    );
  });

  it("stops zooming at 0.1 and 4", () => {
    assert.strictEqual(zoomAt({ x: 0, y: 0, zoom: 3 }, 5, { x: 0, y: 0 }).zoom, 4);
    assert.strictEqual(zoomAt({ x: 0, y: 0, zoom: 0.2 }, 0.1, { x: 0, y: 0 }).zoom, 0.1);
  });

  it("centers on a box at the zoom it has", () => {
    const view = centerOn(
      { x: 0, y: 0, zoom: 2 },
      { x: 100, y: 100, w: 100, h: 100 },
      { w: 800, h: 600 },
    );
    assert.deepStrictEqual([view.x, view.y, view.zoom], [100, 0, 2]);
  });

  it("resizes from the corner down to 60 by 30 and no further", () => {
    const start = { x: 0, y: 0, w: 180, h: 60 };
    assert.deepStrictEqual(resized(start, 40, 20), { w: 220, h: 80 });
    assert.deepStrictEqual(resized(start, -500, -500), { w: 60, h: 30 });
  });

  it("calls a point in the last 16 pixels of the corner a resize", () => {
    assert.isTrue(inCorner(170, 50, 180, 60));
    assert.isFalse(inCorner(164, 50, 180, 60));
    assert.isFalse(inCorner(170, 44, 180, 60));
  });
});
