/// <reference lib="dom" />
/**
 * The side panel: the fields of what is selected. A viewer gets one sentence and no field, so there
 * is no control in the panel that could change the design.
 */
import { make, on } from "./dom.ts";
import { type Note } from "./schema.ts";

export type InspectorState =
  | { readonly kind: "view" }
  | { readonly kind: "none" }
  | {
      readonly kind: "board";
      readonly title: string;
      readonly w: number;
      readonly h: number;
    }
  | {
      readonly kind: "el";
      readonly tag: string;
      readonly text: string;
      readonly styles: Readonly<Record<string, string>>;
    }
  | { readonly kind: "note"; readonly note: Note };

export type InsertKind = "text" | "box" | "link" | "image";

export interface InspectorActions {
  readonly retitle: (title: string) => void;
  readonly resize: (w: number, h: number) => void;
  readonly removeBoard: () => void;
  /** Change a note; the keys in `drop` are removed from it. */
  readonly note: (patch: Partial<Note>, drop?: ReadonlyArray<string>) => void;
  readonly removeNote: () => void;
  readonly text: (value: string) => void;
  readonly style: (property: string, value: string) => void;
  readonly insert: (kind: InsertKind) => void;
  readonly move: (delta: -1 | 1) => void;
  readonly duplicate: () => void;
  readonly removeElement: () => void;
  readonly selectParent: () => void;
}

export const VIEWER_TEXT = "You can view this canvas. Click a link in an artboard to follow it.";

/** The CSS properties the panel edits on an element, with their labels. */
export const STYLES: ReadonlyArray<readonly [string, string]> = [
  ["color", "Text color"],
  ["background", "Background"],
  ["font-size", "Font size"],
  ["padding", "Padding"],
  ["border-radius", "Radius"],
];

export const FILLS: ReadonlyArray<string> = ["yellow", "gray", "blue", "green", "pink"];
const KINDS: ReadonlyArray<readonly [string, string]> = [
  ["sticky", "Sticky"],
  ["title1", "Title"],
];

export const MIN_SIZE = 40;
export const MIN_SCALE = 0.5;
export const MAX_SCALE = 40;

const clamp = (value: number, low: number, high: number): number =>
  Math.min(high, Math.max(low, value));

const number = (text: string, fallback: number): number => {
  const value = Number.parseFloat(text);
  return Number.isFinite(value) ? value : fallback;
};

export const renderInspector = (
  panel: HTMLElement,
  state: InspectorState,
  actions: InspectorActions,
): void => {
  const doc = panel.ownerDocument;
  const field = (label: string, input: HTMLElement): HTMLElement =>
    make(doc, "div", { class: "field", "data-edit": true }, make(doc, "label", {}, label), input);
  const text = (value: string, change: (next: string) => void, name: string): HTMLInputElement => {
    const input = make(doc, "input", { type: "text", name });
    input.value = value;
    on(input, "change", () => change(input.value));
    return input;
  };
  const numeric = (
    value: number,
    change: (next: number) => void,
    name: string,
  ): HTMLInputElement => {
    const input = make(doc, "input", { type: "number", name });
    input.value = String(value);
    on(input, "change", () => change(number(input.value, value)));
    return input;
  };
  const button = (label: string, name: string, press: () => void): HTMLButtonElement => {
    const el = make(
      doc,
      "button",
      { type: "button", "data-edit": true, "data-action": name },
      label,
    );
    on(el, "click", press);
    return el;
  };

  const rows: Array<Node> = [];
  if (state.kind === "view") {
    rows.push(make(doc, "p", { id: "viewer" }, VIEWER_TEXT));
  } else if (state.kind === "none") {
    rows.push(make(doc, "p", {}, "Select an artboard, a note or something inside an artboard."));
  } else if (state.kind === "board") {
    rows.push(
      field("Name", text(state.title, actions.retitle, "title")),
      field(
        "Width",
        numeric(state.w, (w) => actions.resize(clamp(w, MIN_SIZE, Infinity), state.h), "w"),
      ),
      field(
        "Height",
        numeric(state.h, (h) => actions.resize(state.w, clamp(h, MIN_SIZE, Infinity)), "h"),
      ),
      make(
        doc,
        "div",
        { class: "row", "data-edit": true },
        button("Text", "insert-text", () => actions.insert("text")),
        button("Box", "insert-box", () => actions.insert("box")),
        button("Link", "insert-link", () => actions.insert("link")),
        button("Image", "insert-image", () => actions.insert("image")),
      ),
      make(
        doc,
        "div",
        { class: "row", "data-edit": true },
        button("Delete artboard", "delete-board", actions.removeBoard),
      ),
    );
  } else if (state.kind === "el") {
    rows.push(
      make(doc, "p", { class: "tag" }, `<${state.tag}>`),
      field("Text", text(state.text, actions.text, "text")),
      ...STYLES.map(([property, label]) =>
        field(
          label,
          text(
            state.styles[property] ?? "",
            (value) => actions.style(property, value),
            `style-${property}`,
          ),
        ),
      ),
      make(
        doc,
        "div",
        { class: "row", "data-edit": true },
        button("Text", "insert-text", () => actions.insert("text")),
        button("Box", "insert-box", () => actions.insert("box")),
        button("Link", "insert-link", () => actions.insert("link")),
        button("Image", "insert-image", () => actions.insert("image")),
      ),
      make(
        doc,
        "div",
        { class: "row", "data-edit": true },
        button("Earlier", "earlier", () => actions.move(-1)),
        button("Later", "later", () => actions.move(1)),
        button("Duplicate", "duplicate", actions.duplicate),
        button("Delete", "delete-element", actions.removeElement),
        button("Parent", "parent", actions.selectParent),
      ),
    );
  } else {
    const { note } = state;
    const fill = make(doc, "select", { name: "fill" });
    for (const name of FILLS) {
      fill.append(make(doc, "option", { value: name }, name));
    }
    fill.value = note.fill ?? "yellow";
    on(fill, "change", () => actions.note({ fill: fill.value }));
    const kind = make(doc, "select", { name: "kind" });
    for (const [value, label] of KINDS) {
      kind.append(make(doc, "option", { value }, label));
    }
    kind.value = note.kind === "title1" ? "title1" : "sticky";
    on(kind, "change", () =>
      kind.value === "title1" ? actions.note({ kind: "title1" }) : actions.note({}, ["kind"]),
    );
    rows.push(
      field(
        "Text",
        text(note.text, (value) => actions.note({ text: value }), "text"),
      ),
      field(
        "Size",
        numeric(note.s ?? 1, (s) => actions.note({ s: clamp(s, MIN_SCALE, MAX_SCALE) }), "s"),
      ),
      field("Color", fill),
      field("Kind", kind),
      make(
        doc,
        "div",
        { class: "row", "data-edit": true },
        button("Delete note", "delete-note", actions.removeNote),
      ),
    );
  }
  panel.replaceChildren(...rows);
};
