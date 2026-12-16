/**
 * Every edit of a board is a list of changes to shape documents: make one, patch one, drop one. A
 * command pairs the changes with the ones that undo them, so undo and redo are the same machinery
 * as an edit. Nothing here touches the DOM or the database.
 */
import { boxOf } from "./geometry.ts";
import {
  type NodeData,
  type NodePatch,
  type Shape,
  type ShapeData,
  fillOf,
  isArrow,
  isNode,
} from "./shapes.ts";

/** A document to make. `raw` is what the document held, so fields this editor does not know survive an undo. */
export interface Create {
  readonly op: "create";
  readonly id: string;
  readonly data: ShapeData;
  readonly raw?: object;
}
export interface Patch {
  readonly op: "patch";
  readonly id: string;
  readonly patch: NodePatch;
}
export interface Remove {
  readonly op: "remove";
  readonly id: string;
}
export type Change = Create | Patch | Remove;

export interface Command {
  readonly forward: ReadonlyArray<Change>;
  readonly inverse: ReadonlyArray<Change>;
}

/** The longest history: the oldest command drops when a new one would pass it. */
export const UNDO_CAP = 50;

/** The shapes by id after some changes, applied in order. A patch of a missing shape, or of an arrow, does nothing. */
export const applyChanges = (
  shapes: ReadonlyMap<string, Shape>,
  changes: ReadonlyArray<Change>,
): ReadonlyMap<string, Shape> => {
  const next = new Map(shapes);
  for (const change of changes) {
    if (change.op === "create") {
      next.set(change.id, { id: change.id, data: change.data });
    } else if (change.op === "remove") {
      next.delete(change.id);
    } else {
      const shape = next.get(change.id);
      if (shape !== undefined && isNode(shape.data)) {
        next.set(change.id, {
          id: change.id,
          data: { ...shape.data, ...definedOnly(change.patch) },
        });
      }
    }
  }
  return next;
};

const definedOnly = (patch: NodePatch): NodePatch =>
  Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));

/** What a node shows for each field a patch may set: a field it lacks reads as the default of its kind. */
const effective = (node: NodeData): Readonly<Record<string, unknown>> => ({
  ...boxOf(node),
  text: node.text,
  fill: fillOf(node),
});

/** The patch that puts the fields of `patch` back to what `node` shows. */
const before = (node: NodeData, patch: NodePatch): NodePatch => {
  const shown = effective(node);
  return Object.fromEntries(Object.keys(patch).map((key) => [key, shown[key]]));
};

/** Change fields of one node. Nothing to do for an arrow, a missing shape or no change. */
export const patchCommand = (
  shapes: ReadonlyMap<string, Shape>,
  id: string,
  patch: NodePatch,
): Command | undefined => {
  const shape = shapes.get(id);
  if (shape === undefined || !isNode(shape.data)) {
    return undefined;
  }
  const changed = definedOnly(patch);
  const shown = effective(shape.data);
  const differs = Object.entries(changed).some(([key, value]) => shown[key] !== value);
  return differs
    ? {
        forward: [{ op: "patch", id, patch: changed }],
        inverse: [{ op: "patch", id, patch: before(shape.data, changed) }],
      }
    : undefined;
};

/** Put a new shape on the board. */
export const addCommand = (id: string, data: ShapeData): Command => ({
  forward: [{ op: "create", id, data }],
  inverse: [{ op: "remove", id }],
});

/**
 * The ids that go with a delete: the shape, and every arrow that starts or ends at it. An arrow
 * with no end left would point at nothing.
 */
export const cascadeIds = (
  shapes: ReadonlyMap<string, Shape>,
  id: string,
): ReadonlyArray<string> => {
  if (!shapes.has(id)) {
    return [];
  }
  const arrows = [...shapes.values()]
    .filter((shape) => isArrow(shape.data) && (shape.data.from === id || shape.data.to === id))
    .map((shape) => shape.id);
  return [id, ...arrows.filter((arrow) => arrow !== id)];
};

/**
 * Delete a shape and its arrows. The inverse makes the nodes first and then the arrows, so an
 * arrow never exists without its ends. `raws` holds what each document held, for the inverse.
 */
export const deleteCommand = (
  shapes: ReadonlyMap<string, Shape>,
  id: string,
  raws: ReadonlyMap<string, object> = new Map(),
): Command | undefined => {
  const ids = cascadeIds(shapes, id);
  const found = ids.flatMap((one) => {
    const shape = shapes.get(one);
    return shape === undefined ? [] : [shape];
  });
  if (found.length === 0) {
    return undefined;
  }
  const make = (shape: Shape): Create => {
    const raw = raws.get(shape.id);
    // `raw` is the stored document, which may not hold an edit whose write is still on its way.
    // The shape on the board is newer: lay it over `raw`, so the unknown fields stay and the
    // edit is not lost when the delete is undone.
    return raw === undefined
      ? { op: "create", id: shape.id, data: shape.data }
      : { op: "create", id: shape.id, data: shape.data, raw: { ...raw, ...shape.data } };
  };
  const nodes = found.filter((shape) => !isArrow(shape.data)).map(make);
  const arrows = found.filter((shape) => isArrow(shape.data)).map(make);
  return {
    // Arrows go first: no arrow outlives an end.
    forward: [...arrows, ...nodes].map((shape): Remove => ({ op: "remove", id: shape.id })),
    inverse: [...nodes, ...arrows],
  };
};

/** The history of a board: the commands done, and the ones undone that a redo may do again. */
export interface History {
  readonly undo: ReadonlyArray<Command>;
  readonly redo: ReadonlyArray<Command>;
}

export const EMPTY_HISTORY: History = { undo: [], redo: [] };

/** A new command: it joins the undo stack, the redo stack clears and the oldest command past the cap drops. */
export const record = (history: History, command: Command): History => ({
  undo: [...history.undo, command].slice(-UNDO_CAP),
  redo: [],
});

/** The command to run for an undo and the history after it, or nothing when there is none. */
export const stepBack = (
  history: History,
): { readonly run: ReadonlyArray<Change>; readonly history: History } | undefined => {
  const command = history.undo.at(-1);
  return command === undefined
    ? undefined
    : {
        run: command.inverse,
        history: { undo: history.undo.slice(0, -1), redo: [...history.redo, command] },
      };
};

export const stepForward = (
  history: History,
): { readonly run: ReadonlyArray<Change>; readonly history: History } | undefined => {
  const command = history.redo.at(-1);
  return command === undefined
    ? undefined
    : {
        run: command.forward,
        history: {
          undo: [...history.undo, command].slice(-UNDO_CAP),
          redo: history.redo.slice(0, -1),
        },
      };
};
