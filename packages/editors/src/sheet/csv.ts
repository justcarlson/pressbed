/**
 * CSV for the `sheet` editor, as RFC 4180 has it: a field in quotes may hold commas, quotes (as
 * `""`) and line breaks, and a line ends with CRLF or LF. Import checks the size of what it reads
 * and export can guard a cell that a spreadsheet would run as a formula.
 */
import { MAX_COLS } from "./formula.ts";

export const MAX_CSV_ROWS = 5000;
export const MAX_CSV_BYTES = 1024 * 1024;

export const CSV_ERROR = "The CSV needs at least one row and no more than 26 columns.";

export type CsvResult =
  | { readonly ok: true; readonly rows: ReadonlyArray<ReadonlyArray<string>> }
  | { readonly ok: false; readonly message: string };

const refuse = (message: string): CsvResult => ({ ok: false, message });

const isBlankRow = (row: ReadonlyArray<string>): boolean => row.every((field) => field === "");

/** Split CSV text into records. A quote opens a quoted field only at the start of a field. */
const records = (text: string): Array<Array<string>> => {
  const rows: Array<Array<string>> = [];
  let row: Array<string> = [];
  let field = "";
  let started = false;
  let quoted = false;
  const endField = (): void => {
    row.push(field);
    field = "";
    started = false;
  };
  const endRow = (): void => {
    endField();
    rows.push(row);
    row = [];
  };
  for (let index = 0; index < text.length; index += 1) {
    const ch = text.charAt(index);
    if (quoted) {
      if (ch !== '"') {
        field += ch;
      } else if (text.charAt(index + 1) === '"') {
        field += '"';
        index += 1;
      } else {
        quoted = false;
      }
    } else if (ch === '"' && !started) {
      quoted = true;
      started = true;
    } else if (ch === ",") {
      endField();
    } else if (ch === "\n") {
      endRow();
    } else if (ch !== "\r") {
      field += ch;
      started = true;
    }
  }
  if (started || field !== "" || row.length > 0) {
    endRow();
  }
  return rows;
};

/**
 * Read CSV into a rectangle of text. A byte order mark is dropped. Blank lines at the end are
 * dropped. The CSV is refused when it has no row, a row of more than 26 fields (any row, not only
 * the first), more than 5000 rows, or more than 1 MiB.
 */
export const parseCsv = (input: string): CsvResult => {
  if (new TextEncoder().encode(input).length > MAX_CSV_BYTES) {
    return refuse("The CSV is larger than 1 MiB.");
  }
  const rows = records(input.startsWith("﻿") ? input.slice(1) : input);
  while (rows.length > 0 && isBlankRow(rows[rows.length - 1] ?? [])) {
    rows.pop();
  }
  if (rows.length === 0 || rows.some((row) => row.length > MAX_COLS)) {
    return refuse(CSV_ERROR);
  }
  if (rows.length > MAX_CSV_ROWS) {
    return refuse(`The CSV has more than ${MAX_CSV_ROWS} rows.`);
  }
  const width = Math.max(...rows.map((row) => row.length));
  return {
    ok: true,
    rows: rows.map((row) => [...row, ...Array.from({ length: width - row.length }, () => "")]),
  };
};

export interface CsvOptions {
  /** Prefix `'` to a text that starts like a formula, so a spreadsheet shows it as text. */
  readonly guard?: boolean;
}

const RISKY = /^[=+\-@\t\r]/u;

/** The one risky start that is safe: a plain negative number, with nothing before or after it. */
const PLAIN_NEGATIVE = /^-(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u;

const guarded = (field: string): string =>
  RISKY.test(field) && !PLAIN_NEGATIVE.test(field) ? `'${field}` : field;

const quote = (field: string): string =>
  /["\n\r,]/u.test(field) ? `"${field.replaceAll('"', '""')}"` : field;

/** Write rows as CSV with CRLF line ends. */
export const toCsv = (
  rows: ReadonlyArray<ReadonlyArray<string>>,
  options: CsvOptions = {},
): string =>
  rows
    .map((row) =>
      row.map((field) => quote(options.guard === true ? guarded(field) : field)).join(","),
    )
    .join("\r\n");

/**
 * The CSV as a `<script type="text/csv">` body. `</` is written `<\/` and `<!--` is written `<\!--`,
 * so the text can never end the element or start a comment. A backslash is doubled, so the text
 * reads back exactly. `fromScriptText` undoes it.
 */
export const forScript = (csv: string): string =>
  csv.replaceAll("\\", "\\\\").replaceAll("</", "<\\/").replaceAll("<!--", "<\\!--");
export const fromScriptText = (text: string): string => text.replace(/\\([\\/!])/gu, "$1");

/** The CSV a page carries in `<script type="text/csv" id="csv">`, or `undefined`. */
export const readStaticCsv = (doc: Document): ReadonlyArray<ReadonlyArray<string>> | undefined => {
  const element = doc.getElementById("csv");
  const text = element?.textContent ?? "";
  if (text.trim() === "") {
    return undefined;
  }
  const parsed = parseCsv(fromScriptText(text));
  return parsed.ok ? parsed.rows : undefined;
};

/**
 * Put the sheet in the page's `#csv` element, and make the element when the page has none. A data
 * block of another type than JavaScript never runs, so it needs no script permission.
 */
export const writeStaticCsv = (doc: Document, rows: ReadonlyArray<ReadonlyArray<string>>): void => {
  const element =
    doc.getElementById("csv") ??
    doc.body.appendChild(
      Object.assign(doc.createElement("script"), { type: "text/csv", id: "csv" }),
    );
  // Not guarded: the page reads this text back as the sheet. Only a file for download is guarded.
  element.textContent = forScript(toCsv(rows));
};
