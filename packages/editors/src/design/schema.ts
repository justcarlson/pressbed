/**
 * What a design artifact stores. `project/canvas.json` places the boards and the notes; each board
 * is one HTML file under `project/`. The canvas keeps every key it does not know, so an agent or a
 * newer editor can add fields and a save here never drops them.
 */
import { Option, Schema } from "effect";

const Unknowns = Schema.Record(Schema.String, Schema.Unknown);

export const Board = Schema.StructWithRest(
  Schema.Struct({
    x: Schema.Number,
    y: Schema.Number,
    w: Schema.Number,
    h: Schema.Number,
    title: Schema.optionalKey(Schema.String),
  }),
  [Unknowns],
);
export type Board = typeof Board.Type;

export const Note = Schema.StructWithRest(
  Schema.Struct({
    x: Schema.Number,
    y: Schema.Number,
    w: Schema.optionalKey(Schema.Number),
    text: Schema.String,
    fill: Schema.optionalKey(Schema.String),
    s: Schema.optionalKey(Schema.Number),
    kind: Schema.optionalKey(Schema.String),
  }),
  [Unknowns],
);
export type Note = typeof Note.Type;

/** A file as an agent may have left it: every part but the rest is optional. */
const LooseCanvas = Schema.StructWithRest(
  Schema.Struct({
    title: Schema.optionalKey(Schema.String),
    boards: Schema.optionalKey(Schema.Record(Schema.String, Board)),
    order: Schema.optionalKey(Schema.Array(Schema.String)),
    notes: Schema.optionalKey(Schema.Record(Schema.String, Note)),
  }),
  [Unknowns],
);

export interface Canvas {
  readonly title?: string;
  readonly boards: Readonly<Record<string, Board>>;
  readonly order: ReadonlyArray<string>;
  readonly notes: Readonly<Record<string, Note>>;
  readonly [key: string]: unknown;
}

/** A board file is a plain name directly under `project/`. */
const BOARD_NAME = /^[A-Za-z0-9_-]+(?:\.dc)?\.html$/u;

export const CANVAS_PATH = "project/canvas.json";

export const EMPTY_CANVAS: Canvas = { boards: {}, order: [], notes: {} };

/** The page of a board nobody has written yet. */
export const BLANK =
  '<div style="padding:32px;display:flex;flex-direction:column;gap:12px"><h1 style="margin:0;font-size:32px">Heading</h1><p style="margin:0">A line of text.</p></div>';

const unique = (names: ReadonlyArray<string>): ReadonlyArray<string> => Array.from(new Set(names));

/**
 * Fill the parts a file may leave out and tie `order` to the boards that exist. A board whose name
 * is not a plain file name is left out: it could point anywhere in the artifact.
 */
export const normalizeCanvas = (loose: typeof LooseCanvas.Type): Canvas => {
  const boards = Object.fromEntries(
    Object.entries(loose.boards ?? {}).filter(([name]) => BOARD_NAME.test(name)),
  );
  return {
    ...loose,
    boards,
    notes: loose.notes ?? {},
    order: unique([...(loose.order ?? []), ...Object.keys(boards)]).filter((name) =>
      Object.hasOwn(boards, name),
    ),
  };
};

const decodeLoose = Schema.decodeUnknownOption(Schema.fromJsonString(LooseCanvas));

/** The canvas in a `canvas.json` text. A text that is not a canvas reads as an empty one. */
export const parseCanvas = (text: string | undefined): Canvas =>
  text === undefined || text.trim() === ""
    ? EMPTY_CANVAS
    : Option.match(decodeLoose(text), {
        onNone: () => EMPTY_CANVAS,
        onSome: normalizeCanvas,
      });

const decodeLooseValue = Schema.decodeUnknownOption(LooseCanvas);

/** The canvas in a decoded value. A value that is not a canvas reads as an empty one. */
export const canvasFromValue = (value: unknown): Canvas =>
  Option.match(decodeLooseValue(value), { onNone: () => EMPTY_CANVAS, onSome: normalizeCanvas });

/** The text of `canvas.json`: one stable form, so a change shows as a difference. */
export const canvasText = (canvas: Canvas): string => JSON.stringify(canvas, null, 1);

/** The name of a board's file without its ending. */
export const stemOf = (name: string): string => name.replace(/(?:\.dc)?\.html$/u, "");

/** The first free file name for `stem`: `stem.html`, then `stem-2.html`, … */
export const freshName = (stem: string, taken: ReadonlySet<string>): string => {
  let name = `${stem}.html`;
  for (let index = 2; taken.has(name); index += 1) {
    name = `${stem}-${index}.html`;
  }
  return name;
};
