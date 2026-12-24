import * as Plot from "@observablehq/plot";
import type { PlotDatum, PlotSpec } from "./plot-adapter.ts";

export interface PlotPoint {
  readonly x: number;
  readonly y: number;
  readonly radius: number;
}
export interface PlotLabel extends PlotPoint {
  readonly datum: PlotDatum | undefined;
  readonly text: string;
  readonly side:
    | "left"
    | "right"
    | "top"
    | "bottom"
    | "point"
    | "before"
    | "after"
    | "ruleX"
    | "ruleY"
    | "bandX"
    | "bandY";
}

// Reserve space in the SVG's coordinate system, before a browser or font is available.
export const textWidth = (text: string) =>
  Array.from(text).reduce(
    (width, c) => width + (/[MW@%]|[^ -~]/u.test(c) ? 12 : /[A-Z]/u.test(c) ? 9 : 8),
    0,
  );

interface Box {
  left: number;
  right: number;
  top: number;
  bottom: number;
}
const overlaps = (a: Box, b: Box) =>
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

type Offset = readonly [number, number, "start" | "middle" | "end"];
const candidates = ({ side, radius }: PlotLabel, faceted: boolean): Offset[] => {
  const dx = Math.max(7, radius + 2),
    dy = radius + 11;
  const top: Offset = [0, -dy, "middle"],
    bottom: Offset = [0, dy, "middle"];
  const right: Offset = [dx, 0, "start"],
    left: Offset = [-dx, 0, "end"];
  if (side === "point")
    return [
      top,
      right,
      bottom,
      left,
      [dx, -dy, "start"],
      [dx, dy, "start"],
      [-dx, -dy, "end"],
      [-dx, dy, "end"],
    ];
  if (side === "ruleX" || side === "bandX") {
    const y = side === "bandX" || faceted ? 12 : -13;
    const alternate = faceted ? 32 : -y;
    return [
      [0, y, "middle"],
      [4, y, "start"],
      [-4, y, "end"],
      [0, alternate, "middle"],
      [4, alternate, "start"],
      [-4, alternate, "end"],
    ];
  }
  if (side === "ruleY" || side === "bandY")
    return [
      [-6, 0, "end"],
      [-6, -11, "end"],
      [-6, 11, "end"],
    ];
  if (side === "top") return [top, [dx, -dy, "start"], [-dx, -dy, "end"], right, left];
  if (side === "bottom") return [bottom, [dx, dy, "start"], [-dx, dy, "end"], right, left];
  const [x, , anchor] = side === "left" || side === "before" ? left : right;
  return [
    [x, 0, anchor],
    [x, -20, anchor],
    [x, 20, anchor],
  ];
};

// Move nearly tied slope labels in rank order, with room for the last one.
const spread = (items: { y: number; offset: number }[], top: number, bottom: number) => {
  items.sort((a, b) => a.y - b.y);
  let floor = top;
  items.forEach((item, i) => {
    const y = Math.max(floor, Math.min(item.y, bottom - 20 * (items.length - 1 - i)));
    item.offset = y - item.y;
    floor = y + 20;
  });
};

export const labelMark = (
  labels: PlotLabel[],
  facet: PlotSpec["facet"],
  leftSpace: number,
  rightSpace: number,
  markers: (datum: PlotDatum | undefined) => PlotPoint[],
) =>
  Plot.text(labels, {
    ...(facet?.fx ? { fx: (l: PlotLabel) => l.datum && Reflect.get(l.datum, facet.fx!) } : {}),
    ...(facet?.fy ? { fy: (l: PlotLabel) => l.datum && Reflect.get(l.datum, facet.fy!) } : {}),
    x: "x",
    y: "y",
    text: "text",
    fill: "var(--foreground)",
    stroke: "var(--background)",
    strokeWidth: 3,
    fontWeight: 600,
    render(index, scales, channels, dims, context, next) {
      // Plot calls this once per facet with the final (including log) pixel coordinates.
      const group = next?.(index, scales, channels, dims, context);
      if (!group) return null;
      const items = [...group.querySelectorAll("text")].map((el, i) => {
        const k = index[i]!;
        return {
          el,
          label: labels[k]!,
          x: Number(channels.x?.[k]),
          y: Number(channels.y?.[k]),
          offset: 0,
        };
      });
      const top = dims.marginTop,
        bottom = dims.height - dims.marginBottom;
      const faceted = Boolean(facet?.fx || facet?.fy);
      for (const side of ["before", "after"])
        spread(
          items.filter((item) => item.label.side === side),
          faceted ? top + 9 : top,
          faceted ? bottom - 9 : bottom,
        );
      const occupied: Box[] = markers(items[0]?.label.datum).map((point) => {
        const x = scales.x!(point.x),
          y = scales.y!(point.y),
          r = point.radius;
        return { left: x - r, right: x + r, top: y - r, bottom: y + r };
      });
      for (const { el, label, x, y, offset } of items) {
        const width = textWidth(label.text);
        const annotation = label.side.startsWith("rule") || label.side.startsWith("band");
        let placed = false;
        for (const [dx, dy, anchor] of candidates(label, faceted)) {
          const left = x + dx - (anchor === "end" ? width : anchor === "middle" ? width / 2 : 0);
          const center = y + dy + offset;
          const box = {
            left: left - 2,
            right: left + width + 2,
            top: center - 9,
            bottom: center + 9,
          };
          if (
            box.left < dims.marginLeft - (faceted ? 0 : leftSpace) ||
            box.right > dims.width - dims.marginRight + (faceted ? 0 : rightSpace) ||
            box.top < (faceted ? top : top - 26) ||
            box.bottom > (faceted ? bottom : bottom + (label.side === "bottom" ? 26 : 9)) ||
            occupied.some((other) => overlaps(box, other))
          )
            continue;
          occupied.push(box);
          el.setAttribute("text-anchor", anchor);
          el.setAttribute("dx", String(dx));
          el.setAttribute("dy", String(dy + offset));
          el.setAttribute(annotation ? "data-viz-annotation" : "data-viz-value", "");
          placed = true;
          break;
        }
        if (!placed) el.remove();
      }
      return group;
    },
  });
