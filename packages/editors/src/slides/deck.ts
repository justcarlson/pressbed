/**
 * What a deck holds: `project/canvas.json` (the title, the place of each slide, the order and the
 * speaker notes) and one `project/<name>.html` per slide. The whole deck is one text for the sync
 * machine, so an add, a move or a delete undoes like any edit. Every function here is pure.
 */
import { Option, Schema } from "effect";

export const SLIDE_W = 1280;
export const SLIDE_H = 720;
/** The gap between two slides on the canvas. */
export const SLIDE_GAP = 80;
export const CANVAS_PATH = "project/canvas.json";

const Board = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  w: Schema.Finite,
  h: Schema.Finite,
  title: Schema.optionalKey(Schema.String),
});

/** `canvas.json`. An agent may write it by hand, so every part but the boards has a default. */
const Canvas = Schema.Struct({
  title: Schema.optionalKey(Schema.String),
  boards: Schema.Record(Schema.String, Board),
  order: Schema.optionalKey(Schema.Array(Schema.String)),
  notes: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

/** The deck as one text: the canvas and the body of each slide. */
const Deck = Schema.Struct({
  title: Schema.String,
  order: Schema.Array(Schema.String),
  boards: Schema.Record(Schema.String, Board),
  notes: Schema.Record(Schema.String, Schema.String),
  slides: Schema.Record(Schema.String, Schema.String),
});
export type Deck = typeof Deck.Type;
export type Board = typeof Board.Type;

const decodeCanvas = Schema.decodeUnknownOption(Schema.fromJsonString(Canvas));
const decodeDeck = Schema.decodeUnknownOption(Schema.fromJsonString(Deck));

/** A file name that cannot leave `project/`: letters, digits, dot, dash and underscore. */
const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;
export const isSlideName = (name: string): boolean =>
  SAFE_NAME.test(name) && !name.endsWith(".") && name !== "canvas" && !name.includes("..");

export const slidePath = (name: string): string => `project/${name}.html`;

export const STARTER_HTML = "<h1>Title</h1><p>Click to edit.</p>";

export const starterDeck = (title: string): Deck => ({
  title,
  order: ["Slide"],
  boards: { Slide: { x: 0, y: 0, w: SLIDE_W, h: SLIDE_H } },
  notes: {},
  slides: { Slide: STARTER_HTML },
});

/** The deck as one canonical text. The key order is fixed, so equal decks are equal texts. */
export const serializeDeck = (deck: Deck): string =>
  JSON.stringify({
    title: deck.title,
    order: deck.order,
    boards: deck.boards,
    notes: deck.notes,
    slides: deck.slides,
  });

export const parseDeck = (text: string): Deck | undefined =>
  Option.getOrUndefined(decodeDeck(text));

/** The canvas file for a deck. */
export const canvasText = (deck: Deck): string =>
  JSON.stringify(
    { title: deck.title, boards: deck.boards, order: deck.order, notes: deck.notes },
    null,
    2,
  );

/** The slides in presenting order: the saved order, then any board it forgot, left to right. */
const orderOf = (
  saved: ReadonlyArray<string> | undefined,
  boards: Readonly<Record<string, Board>>,
): ReadonlyArray<string> => {
  const known = (saved ?? []).filter(
    (name, index, all) => isSlideName(name) && name in boards && all.indexOf(name) === index,
  );
  const rest = Object.keys(boards)
    .filter((name) => isSlideName(name) && !known.includes(name))
    .sort((a, b) => (boards[a]?.x ?? 0) - (boards[b]?.x ?? 0));
  return [...known, ...rest];
};

/** A deck from the text of `canvas.json` and a reader for the slide files. `undefined` when the canvas is not a deck. */
export const deckFromFiles = (
  canvas: string,
  body: (name: string) => string | undefined,
): Deck | undefined => {
  const parsed = Option.getOrUndefined(decodeCanvas(canvas));
  if (parsed === undefined) {
    return undefined;
  }
  const order = orderOf(parsed.order, parsed.boards);
  const boards: Record<string, Board> = {};
  const slides: Record<string, string> = {};
  for (const name of order) {
    const board = parsed.boards[name];
    if (board !== undefined) {
      boards[name] = board;
      slides[name] = body(name) ?? "";
    }
  }
  const notes: Record<string, string> = {};
  for (const [name, text] of Object.entries(parsed.notes ?? {})) {
    if (name in boards && text !== "") {
      notes[name] = text;
    }
  }
  return { title: parsed.title ?? "", order, boards, notes, slides };
};

/** The files that differ between two decks: the canvas when it changed, and each slide that changed. */
export const changedFiles = (
  before: Deck | undefined,
  after: Deck,
): Readonly<Record<string, string>> => {
  const files: Record<string, string> = {};
  if (before === undefined || canvasText(before) !== canvasText(after)) {
    files[CANVAS_PATH] = canvasText(after);
  }
  for (const name of after.order) {
    const next = after.slides[name] ?? "";
    if (before === undefined || before.slides[name] !== next) {
      files[slidePath(name)] = next;
    }
  }
  return files;
};

/** The first name `base`, `base-2`, `base-3`, … that no slide has. */
export const freeSlideName = (base: string, taken: ReadonlySet<string>): string => {
  let name = base;
  for (let index = 2; taken.has(name); index += 1) {
    name = `${base}-${index}`;
  }
  return name;
};

/** The x of a slide added after the last one: the right edge of the rightmost slide plus the gap. */
export const nextX = (boards: Readonly<Record<string, Board>>): number =>
  Math.max(0, ...Object.values(boards).map((board) => board.x + board.w + SLIDE_GAP));

const insertAt = <T>(list: ReadonlyArray<T>, index: number, item: T): ReadonlyArray<T> => [
  ...list.slice(0, index),
  item,
  ...list.slice(index),
];

/** A new slide after `after` (or at the end), always 1280 × 720. */
export const addSlide = (
  deck: Deck,
  options: { readonly after?: string; readonly html?: string; readonly base?: string } = {},
): { readonly deck: Deck; readonly name: string } => {
  const name = freeSlideName(options.base ?? "Slide", new Set(Object.keys(deck.boards)));
  const at = options.after === undefined ? -1 : deck.order.indexOf(options.after);
  const index = at < 0 ? deck.order.length : at + 1;
  return {
    name,
    deck: {
      ...deck,
      order: insertAt(deck.order, index, name),
      boards: { ...deck.boards, [name]: { x: nextX(deck.boards), y: 0, w: SLIDE_W, h: SLIDE_H } },
      slides: { ...deck.slides, [name]: options.html ?? "<h1>New slide</h1>" },
    },
  };
};

/** A copy of a slide, with its notes, right after it. */
export const duplicateSlide = (
  deck: Deck,
  name: string,
): { readonly deck: Deck; readonly name: string } | undefined => {
  if (!(name in deck.boards)) {
    return undefined;
  }
  const added = addSlide(deck, {
    after: name,
    html: deck.slides[name] ?? "",
    base: `${name}-copy`,
  });
  const note = deck.notes[name];
  return {
    name: added.name,
    deck:
      note === undefined
        ? added.deck
        : { ...added.deck, notes: { ...added.deck.notes, [added.name]: note } },
  };
};

/** Drop a slide. The last slide stays: a deck is never empty. */
export const deleteSlide = (deck: Deck, name: string): Deck | undefined => {
  if (!(name in deck.boards) || deck.order.length <= 1) {
    return undefined;
  }
  const without = <T>(record: Readonly<Record<string, T>>): Record<string, T> =>
    Object.fromEntries(Object.entries(record).filter(([key]) => key !== name));
  return {
    ...deck,
    order: deck.order.filter((entry) => entry !== name),
    boards: without(deck.boards),
    notes: without(deck.notes),
    slides: without(deck.slides),
  };
};

/** Move a slide one place earlier (`-1`) or later (`1`). A move past an end is no move. */
export const moveSlide = (deck: Deck, name: string, by: -1 | 1): Deck | undefined => {
  const from = deck.order.indexOf(name);
  const to = from + by;
  if (from < 0 || to < 0 || to >= deck.order.length) {
    return undefined;
  }
  const order = [...deck.order];
  order[from] = deck.order[to] ?? name;
  order[to] = name;
  return { ...deck, order };
};

export const setSlideHtml = (deck: Deck, name: string, html: string): Deck | undefined =>
  name in deck.boards && deck.slides[name] !== html
    ? { ...deck, slides: { ...deck.slides, [name]: html } }
    : undefined;

/** Set the speaker notes. Empty notes are no entry, so a note cleared and a note never written are the same. */
export const setNotes = (deck: Deck, name: string, text: string): Deck | undefined => {
  if (!(name in deck.boards) || (deck.notes[name] ?? "") === text) {
    return undefined;
  }
  const notes = Object.fromEntries(Object.entries(deck.notes).filter(([key]) => key !== name));
  return { ...deck, notes: text === "" ? notes : { ...notes, [name]: text } };
};
