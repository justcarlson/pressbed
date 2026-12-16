/**
 * The project a design artifact holds: the canvas and the HTML of each board. The sync machine
 * keeps its document as text, so a project has one stable text form, and its undo and redo work on
 * that text: undoing the delete of a board brings the board back with its HTML and place, and no
 * separate record of removals exists. What a save removes follows from the project and the last
 * committed one, never from a list kept on the side.
 */
import { Option, Schema } from "effect";
import {
  BLANK,
  CANVAS_PATH,
  EMPTY_CANVAS,
  canvasFromValue,
  canvasText,
  freshName,
  parseCanvas,
  type Board,
  type Canvas,
  type Note,
} from "./schema.ts";

export interface Project {
  readonly canvas: Canvas;
  /** The HTML of each board, by file name. */
  readonly files: Readonly<Record<string, string>>;
}

export const EMPTY_PROJECT: Project = { canvas: EMPTY_CANVAS, files: {} };

const Doc = Schema.Struct({
  canvas: Schema.Unknown,
  boards: Schema.Record(Schema.String, Schema.String),
});
const decodeDoc = Schema.decodeUnknownOption(Schema.fromJsonString(Doc));

const byName = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);

/** The one text a project has. Boards come sorted, so equal projects give equal texts. */
export const encodeProject = (project: Project): string =>
  JSON.stringify({
    canvas: project.canvas,
    boards: Object.fromEntries(
      Object.entries(project.files)
        .filter(([name]) => Object.hasOwn(project.canvas.boards, name))
        .sort(([left], [right]) => byName(left, right)),
    ),
  });

/** The project in a text `encodeProject` made. Any other text reads as an empty project. */
export const parseProject = (text: string): Project =>
  Option.match(decodeDoc(text), {
    onNone: () => EMPTY_PROJECT,
    onSome: (doc) => {
      const canvas = canvasFromValue(doc.canvas);
      return {
        canvas,
        files: Object.fromEntries(
          Object.entries(doc.boards).filter(([name]) => Object.hasOwn(canvas.boards, name)),
        ),
      };
    },
  });

/** A project from what an artifact holds: the text of `canvas.json` and the board files it names. */
export const projectFrom = (
  canvasFile: string | undefined,
  boardFiles: Readonly<Record<string, string | undefined>>,
): Project => {
  const canvas = parseCanvas(canvasFile);
  return {
    canvas,
    files: Object.fromEntries(
      Object.keys(canvas.boards).map((name) => [name, boardFiles[name] ?? BLANK]),
    ),
  };
};

const omit = <T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> =>
  Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));

const withCanvas = (project: Project, canvas: Canvas): Project => ({ ...project, canvas });

// ---- boards

export const addBoard = (project: Project, name: string, board: Board, html: string): Project => ({
  canvas: {
    ...project.canvas,
    boards: { ...project.canvas.boards, [name]: board },
    order: [...project.canvas.order.filter((entry) => entry !== name), name],
  },
  files: { ...project.files, [name]: html },
});

export const removeBoard = (project: Project, name: string): Project => ({
  canvas: {
    ...project.canvas,
    boards: omit(project.canvas.boards, name),
    order: project.canvas.order.filter((entry) => entry !== name),
  },
  files: omit(project.files, name),
});

export const patchBoard = (project: Project, name: string, patch: Partial<Board>): Project => {
  const board = project.canvas.boards[name];
  return board === undefined
    ? project
    : withCanvas(project, {
        ...project.canvas,
        boards: { ...project.canvas.boards, [name]: { ...board, ...patch } },
      });
};

export const setBoardHtml = (project: Project, name: string, html: string): Project =>
  Object.hasOwn(project.canvas.boards, name)
    ? { ...project, files: { ...project.files, [name]: html } }
    : project;

/** The name, place and size for a board added to the project. */
export const nextBoard = (
  project: Project,
  after: string | undefined,
  deck: boolean,
): { readonly name: string; readonly board: Board } => {
  const boards = Object.values(project.canvas.boards);
  const reference =
    (after === undefined ? undefined : project.canvas.boards[after]) ??
    project.canvas.boards[project.canvas.order.at(-1) ?? ""];
  const right = boards.reduce((max, board) => Math.max(max, board.x + board.w), 0);
  const top = boards.length === 0 ? 0 : Math.min(...boards.map((board) => board.y));
  const name = freshName(deck ? "Slide" : "Board", new Set(Object.keys(project.canvas.boards)));
  return {
    name,
    board: {
      x: boards.length === 0 ? 0 : right + 80,
      y: reference?.y ?? top,
      w: reference?.w ?? (deck ? 1280 : 640),
      h: reference?.h ?? (deck ? 720 : 400),
    },
  };
};

// ---- notes

export const addNote = (project: Project, id: string, note: Note): Project =>
  withCanvas(project, { ...project.canvas, notes: { ...project.canvas.notes, [id]: note } });

export const patchNote = (
  project: Project,
  id: string,
  patch: Partial<Note>,
  drop: ReadonlyArray<string> = [],
): Project => {
  const note = project.canvas.notes[id];
  if (note === undefined) {
    return project;
  }
  const kept: Note = {
    ...Object.fromEntries(Object.entries(note).filter(([key]) => !drop.includes(key))),
    ...patch,
    x: patch.x ?? note.x,
    y: patch.y ?? note.y,
    text: patch.text ?? note.text,
  };
  return withCanvas(project, {
    ...project.canvas,
    notes: { ...project.canvas.notes, [id]: kept },
  });
};

export const removeNote = (project: Project, id: string): Project =>
  withCanvas(project, { ...project.canvas, notes: omit(project.canvas.notes, id) });

// ---- saving

/**
 * What a save writes to turn `committed` into `next`: `null` removes a file. A board that left the
 * project is removed here, by comparing the two, so an undone delete leaves nothing to remove.
 */
export const diffProject = (
  committed: Project,
  next: Project,
): Readonly<Record<string, string | null>> => {
  const writes: Record<string, string | null> = {};
  const canvas = canvasText(next.canvas);
  if (canvas !== canvasText(committed.canvas)) {
    writes[CANVAS_PATH] = canvas;
  }
  for (const name of Object.keys(next.canvas.boards)) {
    const html = next.files[name] ?? BLANK;
    if (committed.files[name] !== html) {
      writes[`project/${name}`] = html;
    }
  }
  for (const name of Object.keys(committed.files)) {
    if (!Object.hasOwn(next.canvas.boards, name)) {
      writes[`project/${name}`] = null;
    }
  }
  return writes;
};
