/// <reference lib="dom" />
/**
 * The sheet's grid and formula bar, drawn by hand. Typing goes straight into a `<td>`, so it never
 * passes through the UI model. The grid only reports what a person asked for (`GridHooks`). It
 * draws what the session gives it, and it draws text with `textContent` alone.
 *
 * A grid that cannot edit has no `contenteditable`, ignores every key that would change a cell, and
 * never calls a hook that writes. The session checks the same thing again.
 */
import { Predicate } from "effect";
import {
  colName,
  displayValue,
  isCellError,
  isFormula,
  numberOf,
  type CellValue,
} from "./formula.ts";
import { type CellEdit } from "./model.ts";

export interface GridView {
  readonly rows: ReadonlyArray<{ readonly id: string }>;
  readonly cols: number;
  /** What each cell holds, as typed: a formula keeps its `=`. */
  readonly raw: ReadonlyArray<ReadonlyArray<string>>;
  readonly values: ReadonlyArray<ReadonlyArray<CellValue>>;
}

export interface GridHooks {
  readonly edit: (edits: ReadonlyArray<CellEdit>) => void;
  readonly fill: (cols: ReadonlyArray<number>, from: number, to: number) => void;
  readonly undo: () => void;
  readonly redo: () => void;
  /** The active cell moved. */
  readonly moved: (row: number, col: number) => void;
}

export interface Grid {
  readonly render: (view: GridView) => void;
  readonly setEditable: (editable: boolean) => void;
  readonly active: () => { readonly row: number; readonly col: number };
  readonly destroy: () => void;
}

interface Rect {
  readonly r0: number;
  readonly r1: number;
  readonly c0: number;
  readonly c1: number;
}

const ARROWS: Readonly<Record<string, readonly [number, number]>> = {
  ArrowUp: [-1, 0],
  ArrowDown: [1, 0],
  ArrowLeft: [0, -1],
  ArrowRight: [0, 1],
};

const element = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> = {},
): HTMLElementTagNameMap[K] => Object.assign(document.createElement(tag), props);

/** Tab-separated text as a table. One line break at the very end is not a row. */
export const parseTable = (text: string): ReadonlyArray<ReadonlyArray<string>> => {
  const lines = text.replace(/\r\n?/gu, "\n").split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines.map((line) => line.split("\t"));
};

export const makeGrid = (host: HTMLElement, hooks: GridHooks): Grid => {
  const ref = element("span", { id: "cellref", textContent: "A1" });
  const label = element("span", { id: "fx", textContent: "fx" });
  const bar = element("input", { type: "text", spellcheck: false });
  bar.setAttribute("aria-label", "Formula");
  const formula = element("div", { id: "formula" });
  formula.append(ref, label, bar);
  const table = element("table", { className: "sheet" });
  table.setAttribute("role", "grid");
  const wrap = element("div", { className: "sheet-wrap" });
  wrap.style.position = "relative";
  wrap.append(table);
  const handle = element("div", { className: "fill-handle" });
  handle.setAttribute("aria-hidden", "true");
  Object.assign(handle.style, {
    position: "absolute",
    width: "8px",
    height: "8px",
    background: "var(--accent)",
    border: "1px solid var(--card)",
    cursor: "crosshair",
    zIndex: "3",
    display: "none",
  });
  wrap.append(handle);
  host.replaceChildren(formula, wrap);

  let view: GridView = { rows: [], cols: 0, raw: [], values: [] };
  let editable = false;
  let built = "";
  let cells: Array<Array<HTMLTableCellElement>> = [];
  let row = 0;
  let col = 0;
  let anchorRow = 0;
  let anchorCol = 0;
  let filling = false;

  const cellAt = (r: number, c: number): HTMLTableCellElement | undefined => cells[r]?.[c];
  const rawAt = (r: number, c: number): string => view.raw[r]?.[c] ?? "";
  const editing = (td: HTMLElement | undefined): boolean => td?.dataset["edited"] === "1";

  const rect = (): Rect => ({
    r0: Math.min(row, anchorRow),
    r1: Math.max(row, anchorRow),
    c0: Math.min(col, anchorCol),
    c1: Math.max(col, anchorCol),
  });

  const position = (td: HTMLTableCellElement | undefined): void => {
    if (td === undefined || !editable) {
      handle.style.display = "none";
      return;
    }
    handle.style.display = "block";
    handle.style.left = `${td.offsetLeft + td.offsetWidth - 5}px`;
    handle.style.top = `${td.offsetTop + td.offsetHeight - 5}px`;
  };

  const mark = (): void => {
    const box = rect();
    cells.forEach((line, r) =>
      line.forEach((td, c) => {
        td.classList.toggle("selected", r >= box.r0 && r <= box.r1 && c >= box.c0 && c <= box.c1);
        td.classList.toggle("active", r === row && c === col);
        td.tabIndex = r === row && c === col ? 0 : -1;
      }),
    );
    ref.textContent = `${colName(col)}${row + 1}`;
    if (document.activeElement !== bar) {
      bar.value = rawAt(row, col);
    }
    position(cellAt(row, col));
  };

  const paintCell = (r: number, c: number): void => {
    const td = cellAt(r, c);
    if (td === undefined || editing(td)) {
      return;
    }
    const value = view.values[r]?.[c] ?? "";
    const raw = rawAt(r, c);
    // A plain cell shows what was typed. A formula shows what it works out to.
    td.textContent = isFormula(raw) ? displayValue(value) : raw;
    td.classList.toggle(
      "num",
      typeof value === "number" || (!isFormula(raw) && numberOf(raw) !== undefined),
    );
    td.classList.toggle("err", isCellError(value));
    if (isCellError(value)) {
      td.title = value.error;
    } else {
      td.removeAttribute("title");
    }
  };

  const setEditableAttr = (td: HTMLTableCellElement): void => {
    if (editable) {
      td.setAttribute("contenteditable", "true");
    } else {
      td.removeAttribute("contenteditable");
    }
    td.setAttribute("aria-readonly", editable ? "false" : "true");
  };

  const build = (): void => {
    const head = element("tr");
    head.append(element("th"));
    for (let c = 0; c < view.cols; c += 1) {
      head.append(element("th", { textContent: colName(c), scope: "col" }));
    }
    const body = element("tbody");
    cells = view.rows.map((_, r) => {
      const line = element("tr");
      line.append(element("th", { textContent: String(r + 1), scope: "row" }));
      const tds = Array.from({ length: view.cols }, (__, c) => {
        const td = element("td", { tabIndex: -1, spellcheck: false });
        td.dataset["row"] = String(r);
        td.dataset["col"] = String(c);
        td.setAttribute("role", "gridcell");
        td.setAttribute("aria-label", `${colName(c)}${r + 1}`);
        td.dataset["edited"] = "0";
        setEditableAttr(td);
        return td;
      });
      line.append(...tds);
      body.append(line);
      return tds;
    });
    const thead = element("thead");
    thead.append(head);
    table.replaceChildren(thead, body);
  };

  const render = (next: GridView): void => {
    view = next;
    const signature = `${next.cols}:${next.rows.map((item) => item.id).join(",")}`;
    if (signature !== built) {
      built = signature;
      build();
    }
    row = Math.min(row, Math.max(0, next.rows.length - 1));
    col = Math.min(col, Math.max(0, next.cols - 1));
    anchorRow = Math.min(anchorRow, Math.max(0, next.rows.length - 1));
    anchorCol = Math.min(anchorCol, Math.max(0, next.cols - 1));
    next.rows.forEach((_, r) => {
      for (let c = 0; c < next.cols; c += 1) {
        paintCell(r, c);
      }
    });
    mark();
  };

  const select = (r: number, c: number, extend: boolean): void => {
    row = Math.max(0, Math.min(r, view.rows.length - 1));
    col = Math.max(0, Math.min(c, view.cols - 1));
    if (!extend) {
      anchorRow = row;
      anchorCol = col;
    }
    mark();
    hooks.moved(row, col);
  };

  const focusCell = (r: number, c: number): void => cellAt(r, c)?.focus();

  /** Take the typed text of a cell. It is only a write when the grid can edit. */
  const commit = (td: HTMLTableCellElement): void => {
    if (!editing(td)) {
      return;
    }
    td.dataset["edited"] = "0";
    const r = Number(td.dataset["row"]);
    const c = Number(td.dataset["col"]);
    const text = td.textContent ?? "";
    if (editable && text !== rawAt(r, c)) {
      hooks.edit([{ row: r, col: c, text }]);
    }
    paintCell(r, c);
  };

  const begin = (td: HTMLTableCellElement, text: string): void => {
    if (!editable) {
      return;
    }
    td.dataset["edited"] = "1";
    td.textContent = text;
    bar.value = text;
    const selection = document.getSelection();
    if (selection !== null) {
      const range = document.createRange();
      range.selectNodeContents(td);
      range.collapse(false);
      selection.removeAllRanges();
      selection.addRange(range);
    }
  };

  const clear = (): void => {
    if (!editable) {
      return;
    }
    const box = rect();
    const edits: Array<CellEdit> = [];
    for (let r = box.r0; r <= box.r1; r += 1) {
      for (let c = box.c0; c <= box.c1; c += 1) {
        edits.push({ row: r, col: c, text: "" });
      }
    }
    hooks.edit(edits);
  };

  const fillDown = (): void => {
    if (!editable) {
      return;
    }
    const box = rect();
    hooks.fill(
      Array.from({ length: box.c1 - box.c0 + 1 }, (_, index) => box.c0 + index),
      box.r0,
      box.r1,
    );
  };

  const pasteAt = (r: number, c: number, text: string): void => {
    if (!editable) {
      return;
    }
    const edits = parseTable(text).flatMap((line, dr) =>
      line.map((cell, dc): CellEdit => ({ row: r + dr, col: c + dc, text: cell })),
    );
    hooks.edit(edits.filter((edit) => edit.row < view.rows.length && edit.col < view.cols));
  };

  /** The cell an event came from, read through the position it carries. */
  const cellOf = (target: EventTarget | null): HTMLTableCellElement | undefined => {
    const node: unknown = target;
    const closest: unknown = Predicate.isObject(node) ? Reflect.get(node, "closest") : undefined;
    const found: unknown = Predicate.isFunction(closest)
      ? Reflect.apply(closest, node, ["td"])
      : undefined;
    const data: unknown = Predicate.isObject(found) ? Reflect.get(found, "dataset") : undefined;
    const at = (name: string): number =>
      Predicate.isObject(data) ? Number(Reflect.get(data, name)) : Number.NaN;
    return cellAt(at("row"), at("col"));
  };

  const place = (td: HTMLTableCellElement): readonly [number, number] => [
    Number(td.dataset["row"]),
    Number(td.dataset["col"]),
  ];

  const move = (dr: number, dc: number, extend: boolean): void => {
    select(row + dr, col + dc, extend);
    focusCell(row, col);
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    const td = cellOf(event.target);
    if (td === undefined) {
      return;
    }
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key;
    const arrow = ARROWS[key];
    const typing = editing(td);
    if (mod && (key === "z" || key === "Z" || key === "y" || key === "Y")) {
      event.preventDefault();
      if (editable) {
        const redo = key === "y" || key === "Y" || event.shiftKey;
        if (redo) {
          hooks.redo();
        } else {
          hooks.undo();
        }
      }
    } else if (mod && (key === "d" || key === "D")) {
      event.preventDefault();
      fillDown();
    } else if (key === "Escape") {
      td.dataset["edited"] = "0";
      paintCell(...place(td));
      bar.value = rawAt(row, col);
    } else if (key === "Enter" || key === "Tab") {
      event.preventDefault();
      commit(td);
      const back = event.shiftKey ? -1 : 1;
      move(key === "Enter" ? back : 0, key === "Tab" ? back : 0, false);
    } else if (arrow !== undefined && !typing) {
      event.preventDefault();
      move(arrow[0], arrow[1], event.shiftKey);
    } else if (key === "F2") {
      event.preventDefault();
      begin(td, rawAt(...place(td)));
    } else if ((key === "Delete" || key === "Backspace") && !typing) {
      event.preventDefault();
      clear();
    } else if (!mod && !typing && key.length === 1) {
      // A key that would type into a cell. A cell that cannot edit takes nothing.
      event.preventDefault();
      begin(td, key);
    }
  };

  const onInput = (event: Event): void => {
    const td = cellOf(event.target);
    if (td !== undefined && editing(td)) {
      bar.value = td.textContent ?? "";
    }
  };

  const onBeforeInput = (event: Event): void => {
    // The one way text enters a cell is `begin` or a cell that is already being edited.
    const td = cellOf(event.target);
    if (!editable || td === undefined || !editing(td)) {
      event.preventDefault();
    }
  };

  const onMouseDown = (event: MouseEvent): void => {
    const td = cellOf(event.target);
    if (td !== undefined) {
      const [r, c] = place(td);
      select(r, c, event.shiftKey);
    }
  };

  const onDoubleClick = (event: MouseEvent): void => {
    const td = cellOf(event.target);
    if (td !== undefined && !editing(td)) {
      begin(td, rawAt(...place(td)));
    }
  };

  const onFocusOut = (event: FocusEvent): void => {
    const td = cellOf(event.target);
    if (td !== undefined) {
      commit(td);
    }
  };

  const onPaste = (event: ClipboardEvent): void => {
    // Pasted markup never reaches a cell: text only.
    event.preventDefault();
    const td = cellOf(event.target);
    const text = event.clipboardData?.getData("text/plain") ?? "";
    if (!editable || td === undefined) {
      return;
    }
    if (editing(td)) {
      const selection = document.getSelection();
      if (selection !== null && selection.rangeCount > 0) {
        const range = selection.getRangeAt(0);
        range.deleteContents();
        range.insertNode(document.createTextNode(text.replace(/\s*\n\s*/gu, " ")));
        range.collapse(false);
      }
      bar.value = td.textContent ?? "";
      return;
    }
    const box = rect();
    pasteAt(box.r0, box.c0, text);
  };

  const onCut = (event: ClipboardEvent): void => {
    const td = cellOf(event.target);
    if (!editable || td === undefined || !editing(td)) {
      event.preventDefault();
    }
  };

  const onDragOver = (event: DragEvent): void => {
    event.preventDefault();
  };

  const onDrop = (event: DragEvent): void => {
    // A drop never inserts markup. Dropped text lands as a paste on the cell under it.
    event.preventDefault();
    const td = cellOf(event.target);
    if (!editable || td === undefined) {
      return;
    }
    const [r, c] = place(td);
    pasteAt(r, c, event.dataTransfer?.getData("text/plain") ?? "");
  };

  const onBarKeyDown = (event: KeyboardEvent): void => {
    if (event.key === "Enter") {
      event.preventDefault();
      if (editable && bar.value !== rawAt(row, col)) {
        hooks.edit([{ row, col, text: bar.value }]);
      }
      focusCell(row, col);
    } else if (event.key === "Escape") {
      bar.value = rawAt(row, col);
      focusCell(row, col);
    } else if (!editable) {
      // The bar of a sheet that cannot edit takes no text.
      if (event.key.length === 1 || event.key === "Backspace" || event.key === "Delete") {
        event.preventDefault();
      }
    }
  };

  const onHandleDown = (event: MouseEvent): void => {
    if (!editable) {
      return;
    }
    event.preventDefault();
    filling = true;
    anchorRow = row;
    anchorCol = col;
  };

  const onOver = (event: MouseEvent): void => {
    const td = cellOf(event.target);
    if (filling && td !== undefined) {
      row = place(td)[0];
      mark();
    }
  };

  const onUp = (): void => {
    if (!filling) {
      return;
    }
    filling = false;
    // The cell the drag started from is the source: fill from it to the row where it ended.
    if (editable && row > anchorRow) {
      hooks.fill([col], anchorRow, row);
    }
    mark();
  };

  table.addEventListener("keydown", onKeyDown);
  table.addEventListener("input", onInput);
  table.addEventListener("beforeinput", onBeforeInput);
  table.addEventListener("mousedown", onMouseDown);
  table.addEventListener("dblclick", onDoubleClick);
  table.addEventListener("focusout", onFocusOut);
  table.addEventListener("paste", onPaste);
  table.addEventListener("cut", onCut);
  table.addEventListener("dragover", onDragOver);
  table.addEventListener("drop", onDrop);
  table.addEventListener("mouseover", onOver);
  bar.addEventListener("keydown", onBarKeyDown);
  bar.addEventListener("beforeinput", (event) => {
    if (!editable) {
      event.preventDefault();
    }
  });
  handle.addEventListener("mousedown", onHandleDown);
  document.addEventListener("mouseup", onUp);

  return {
    render,
    setEditable: (next) => {
      editable = next;
      bar.readOnly = !next;
      cells.forEach((line) => line.forEach(setEditableAttr));
      position(cellAt(row, col));
    },
    active: () => ({ row, col }),
    destroy: () => {
      document.removeEventListener("mouseup", onUp);
      host.replaceChildren();
    },
  };
};
