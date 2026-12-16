/**
 * What a board holds: shapes, one document each under `shapes/<id>`. A shape is a note, a box or a
 * text, which sit at a place, an arrow, which joins two other shapes by id, or a freehand path. The documents come
 * from a database that agents write too, so each one is decoded here and a wrong shape is skipped.
 */
import { Option, Schema } from "effect";

export const FILLS = ["yellow", "blue", "green", "pink", "gray", "white"] as const;
export type Fill = (typeof FILLS)[number];

const NodeData = Schema.Struct({
  kind: Schema.Literals(["note", "box", "text"]),
  x: Schema.Finite,
  y: Schema.Finite,
  w: Schema.optionalKey(Schema.Finite),
  h: Schema.optionalKey(Schema.Finite),
  text: Schema.String,
  fill: Schema.optionalKey(Schema.Literals(FILLS)),
});
const ArrowData = Schema.Struct({
  kind: Schema.Literal("arrow"),
  from: Schema.String,
  to: Schema.String,
});

/** A freehand stroke: world points as one list of x, y, x, y, … */
const PathData = Schema.Struct({
  kind: Schema.Literal("path"),
  points: Schema.Array(Schema.Finite),
});

export type NodeData = typeof NodeData.Type;
export type ArrowData = typeof ArrowData.Type;
export type PathData = typeof PathData.Type;
export type ShapeData = NodeData | ArrowData | PathData;

const ShapeSchema = Schema.Union([NodeData, ArrowData, PathData]);

/** The data of one shape, or nothing when the document is not a shape. */
export const decodeShape: (value: unknown) => Option.Option<ShapeData> =
  Schema.decodeUnknownOption(ShapeSchema);

/** The fields of a node that a move, a resize, a recolour or an edit may change. */
export type NodePatch = Partial<Pick<NodeData, "x" | "y" | "w" | "h" | "text" | "fill">>;

/** The fill a node shows: its own, or the one its kind starts with. */
export const fillOf = (node: NodeData): Fill =>
  node.fill ?? (node.kind === "note" ? "yellow" : "white");

export const isArrow = (data: ShapeData): data is ArrowData => data.kind === "arrow";
export const isPath = (data: ShapeData): data is PathData => data.kind === "path";
export const isNode = (data: ShapeData): data is NodeData =>
  data.kind === "note" || data.kind === "box" || data.kind === "text";

/** A shape with its id. */
const ShapeRow = Schema.Struct({ id: Schema.String, data: ShapeSchema });
export type Shape = typeof ShapeRow.Type;

/** The id of a shape from its document path, or nothing when the path is not a shape's. */
export const shapeIdOf = (path: string): string | undefined => {
  const match = /^shapes\/([A-Za-z0-9._:@+-]+)$/u.exec(path);
  return match?.[1];
};

const ID_CHARS = "0123456789abcdefghijklmnopqrstuvwxyz";

/** A fresh id: ten base-36 characters from `random`, which gives numbers in `[0, 1)`. */
export const newShapeId = (random: () => number = Math.random): string => {
  let id = "";
  for (let index = 0; index < 10; index += 1) {
    id += ID_CHARS.charAt(Math.floor(random() * ID_CHARS.length) % ID_CHARS.length);
  }
  return id;
};
