/**
 * The formula engine of the `sheet` editor. Pure: a recursive-descent parser over text, no `eval`
 * and no `Function`. A cell that starts with `=` is a formula. Errors are values: a cycle, a
 * missing reference, a division by zero and a bad formula each give one fixed code, so a sheet
 * never throws and never loops.
 */

/** A sheet has at most this many columns: `A` to `Z`. */
export const MAX_COLS = 26;

/** The deepest chain of cells that refer to cells. A deeper chain reads as an error. */
const MAX_DEPTH = 500;

export type ErrorCode = "#CYCLE!" | "#REF!" | "#DIV/0!" | "#ERR!" | "#NAME?";

export interface CellError {
  readonly error: ErrorCode;
}

export type CellValue = number | string | boolean | CellError;

const fail = (error: ErrorCode): CellError => ({ error });

export const isCellError = (value: CellValue): value is CellError => typeof value === "object";

/** `0` is `A`, `25` is `Z`. */
export const colName = (index: number): string => String.fromCharCode(65 + index);

/** `A` is `0`. */
export const colIndex = (name: string): number => name.toUpperCase().charCodeAt(0) - 65;

/** A cell address: zero-based `col` and `row`, with the two `$` anchors. */
export interface Ref {
  readonly col: number;
  readonly row: number;
  readonly absCol: boolean;
  readonly absRow: boolean;
}

export const refText = (ref: Ref): string =>
  `${ref.absCol ? "$" : ""}${colName(ref.col)}${ref.absRow ? "$" : ""}${ref.row + 1}`;

// ---- tokens

interface Span {
  readonly start: number;
  readonly end: number;
}

type Token =
  | (Span & { readonly k: "num"; readonly n: number })
  | (Span & { readonly k: "str"; readonly s: string })
  | (Span & { readonly k: "ref"; readonly ref: Ref })
  | (Span & { readonly k: "id"; readonly name: string })
  | (Span & { readonly k: "op"; readonly op: string })
  | (Span & { readonly k: "bad" });

const NUMBER = /(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
const REF = /(\$?)([A-Za-z])(\$?)(\d+)(?![A-Za-z0-9_(.])/y;
const IDENT = /[A-Za-z_][A-Za-z0-9_.]*/y;
const OPERATOR = /<>|<=|>=|[-+*/^=<>(),:]/y;
const REF_ERROR = /#REF!/iy;
const SPACE = /\s+/y;

const matchAt = (pattern: RegExp, text: string, at: number): RegExpExecArray | null => {
  // `pattern` is sticky: it matches only at `lastIndex`.
  pattern.lastIndex = at;
  return pattern.exec(text);
};

/** A quoted text: `""` inside stands for one quote. Gives the text and where it ends. */
const readString = (text: string, from: number): { s: string; end: number } | undefined => {
  let out = "";
  let index = from + 1;
  while (index < text.length) {
    const ch = text.charAt(index);
    if (ch !== '"') {
      out += ch;
      index += 1;
    } else if (text.charAt(index + 1) === '"') {
      out += '"';
      index += 2;
    } else {
      return { s: out, end: index + 1 };
    }
  }
  return undefined;
};

/** The tokens of a formula body, or `undefined` for a character that belongs to none. */
const tokenize = (text: string): ReadonlyArray<Token> | undefined => {
  const tokens: Array<Token> = [];
  let at = 0;
  while (at < text.length) {
    const space = matchAt(SPACE, text, at);
    if (space !== null) {
      at += space[0].length;
    } else if (text.charAt(at) === '"') {
      const read = readString(text, at);
      if (read === undefined) {
        return undefined;
      }
      tokens.push({ k: "str", s: read.s, start: at, end: read.end });
      at = read.end;
    } else {
      const found =
        matchAt(REF_ERROR, text, at) ??
        matchAt(REF, text, at) ??
        matchAt(NUMBER, text, at) ??
        matchAt(IDENT, text, at) ??
        matchAt(OPERATOR, text, at);
      if (found === null) {
        return undefined;
      }
      const piece = found[0];
      const end = at + piece.length;
      if (piece.startsWith("#")) {
        tokens.push({ k: "bad", start: at, end });
      } else if (found.length === 5) {
        const row = Number(found[4]);
        tokens.push(
          row === 0
            ? { k: "bad", start: at, end }
            : {
                k: "ref",
                start: at,
                end,
                ref: {
                  col: colIndex(found[2] ?? "A"),
                  row: row - 1,
                  absCol: found[1] === "$",
                  absRow: found[3] === "$",
                },
              },
        );
      } else if (/^[\d.]/u.test(piece)) {
        tokens.push({ k: "num", n: Number(piece), start: at, end });
      } else if (/^[A-Za-z_]/u.test(piece)) {
        tokens.push({ k: "id", name: piece.toUpperCase(), start: at, end });
      } else {
        tokens.push({ k: "op", op: piece, start: at, end });
      }
      at = end;
    }
  }
  return tokens;
};

// ---- syntax tree

export type Node =
  | { readonly t: "num"; readonly v: number }
  | { readonly t: "str"; readonly v: string }
  | { readonly t: "bool"; readonly v: boolean }
  | { readonly t: "ref"; readonly ref: Ref }
  | { readonly t: "range"; readonly a: Ref; readonly b: Ref }
  | { readonly t: "call"; readonly name: string; readonly args: ReadonlyArray<Node> }
  | { readonly t: "bin"; readonly op: string; readonly l: Node; readonly r: Node }
  | { readonly t: "neg"; readonly e: Node }
  | { readonly t: "err"; readonly code: ErrorCode };

/** How deep brackets, calls, signs and powers may nest in one formula. */
const MAX_PARSE_DEPTH = 128;

const SYNTAX: Node = { t: "err", code: "#ERR!" };

/** Parse a formula body (the text after `=`). A bad formula is the `#ERR!` node, never a throw. */
export const parseFormula = (source: string): Node => {
  const lexed = tokenize(source);
  if (lexed === undefined) {
    return SYNTAX;
  }
  const tokens: ReadonlyArray<Token> = lexed;
  let pos = 0;
  let failed = false;
  let nesting = 0;

  const isOp = (op: string): boolean => {
    const token = tokens[pos];
    return token?.k === "op" && token.op === op;
  };

  const binary = (next: () => Node, ops: ReadonlyArray<string>) => (): Node => {
    let left = next();
    let token = tokens[pos];
    while (token?.k === "op" && ops.includes(token.op)) {
      pos += 1;
      left = { t: "bin", op: token.op, l: left, r: next() };
      token = tokens[pos];
    }
    return left;
  };

  function atom(): Node {
    const token = tokens[pos];
    pos += 1;
    if (token === undefined) {
      failed = true;
      return SYNTAX;
    }
    if (token.k === "num") {
      return { t: "num", v: token.n };
    }
    if (token.k === "str") {
      return { t: "str", v: token.s };
    }
    if (token.k === "bad") {
      return { t: "err", code: "#REF!" };
    }
    if (token.k === "ref") {
      const colon = tokens[pos];
      const end = tokens[pos + 1];
      if (colon?.k === "op" && colon.op === ":" && end?.k === "ref") {
        pos += 2;
        return { t: "range", a: token.ref, b: end.ref };
      }
      return { t: "ref", ref: token.ref };
    }
    if (token.k === "id") {
      if (!isOp("(")) {
        return token.name === "TRUE" || token.name === "FALSE"
          ? { t: "bool", v: token.name === "TRUE" }
          : { t: "err", code: "#NAME?" };
      }
      pos += 1;
      const args: Array<Node> = [];
      if (!isOp(")")) {
        args.push(comparison());
        while (isOp(",")) {
          pos += 1;
          args.push(comparison());
        }
      }
      if (!isOp(")")) {
        failed = true;
        return SYNTAX;
      }
      pos += 1;
      return { t: "call", name: token.name, args };
    }
    if (token.op === "(") {
      const inner = comparison();
      if (!isOp(")")) {
        failed = true;
        return SYNTAX;
      }
      pos += 1;
      return inner;
    }
    failed = true;
    return SYNTAX;
  }

  /** `^` is right to left and binds tighter than a minus sign: `-2^2` is `-4`. */
  function power(): Node {
    const base = atom();
    if (isOp("^")) {
      pos += 1;
      return { t: "bin", op: "^", l: base, r: unary() };
    }
    return base;
  }

  /** Every loop of the grammar (brackets, calls, signs, `^`) passes through here, so this bounds them all. */
  function unary(): Node {
    if (nesting >= MAX_PARSE_DEPTH) {
      failed = true;
      return SYNTAX;
    }
    nesting += 1;
    const node = signed();
    nesting -= 1;
    return node;
  }

  function signed(): Node {
    if (isOp("-")) {
      pos += 1;
      return { t: "neg", e: unary() };
    }
    if (isOp("+")) {
      pos += 1;
      return unary();
    }
    return power();
  }

  const term = binary(unary, ["*", "/"]);
  const sum = binary(term, ["+", "-"]);
  function comparison(): Node {
    return binary(sum, ["=", "<>", "<", ">", "<=", ">="])();
  }

  const tree = comparison();
  return failed || pos < tokens.length ? SYNTAX : tree;
};

// ---- evaluation

interface Env {
  /** The value of a cell, evaluated. Outside the sheet it is empty text. */
  readonly cell: (col: number, row: number) => CellValue;
  /** How many rows the sheet has. */
  readonly rows: number;
  /** Take one level of nesting. `false` means the stack budget is spent. */
  readonly enter: () => boolean;
  readonly leave: () => void;
}

const NUMERIC = /^\s*[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?\s*$/u;

/** The number a text stands for, or `undefined`. */
export const numberOf = (text: string): number | undefined => {
  if (!NUMERIC.test(text)) {
    return undefined;
  }
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
};

/** The value a plain (non-formula) cell holds: a number when it reads as one, else its text. */
const plainValue = (text: string): CellValue => numberOf(text) ?? text;

/** A number out of a value, or the error that says why not. */
const toNumber = (value: CellValue): number | CellError => {
  if (isCellError(value)) {
    return value;
  }
  if (typeof value === "number") {
    return value;
  }
  if (typeof value === "boolean") {
    return value ? 1 : 0;
  }
  if (value.trim() === "") {
    return 0;
  }
  return numberOf(value) ?? fail("#ERR!");
};

const finite = (value: number): CellValue => (Number.isFinite(value) ? value : fail("#ERR!"));

const truthy = (value: CellValue): boolean | CellError => {
  if (isCellError(value)) {
    return value;
  }
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return value !== 0;
  }
  return value.trim().toUpperCase() === "TRUE";
};

const rank = (value: number | string | boolean): number => (typeof value === "string" ? 1 : 0);

/** Order two values: numbers before text, text without regard to case. */
const compareValues = (a: number | string | boolean, b: number | string | boolean): number => {
  const left = a === "" && typeof b !== "string" ? 0 : typeof a === "boolean" ? Number(a) : a;
  const right = b === "" && typeof a !== "string" ? 0 : typeof b === "boolean" ? Number(b) : b;
  if (rank(left) !== rank(right)) {
    return rank(left) - rank(right);
  }
  const x = typeof left === "string" ? left.toLowerCase() : forEye(left);
  const y = typeof right === "string" ? right.toLowerCase() : forEye(right);
  return x < y ? -1 : x > y ? 1 : 0;
};

const COMPARE: Readonly<Record<string, (order: number) => boolean>> = {
  "=": (order) => order === 0,
  "<>": (order) => order !== 0,
  "<": (order) => order < 0,
  ">": (order) => order > 0,
  "<=": (order) => order <= 0,
  ">=": (order) => order >= 0,
};

const ARITHMETIC: Readonly<Record<string, (x: number, y: number) => CellValue>> = {
  "+": (x, y) => finite(x + y),
  "-": (x, y) => finite(x - y),
  "*": (x, y) => finite(x * y),
  "/": (x, y) => (y === 0 ? fail("#DIV/0!") : finite(x / y)),
  "^": (x, y) => finite(x ** y),
};

const bounds = (a: Ref, b: Ref) => ({
  c0: Math.min(a.col, b.col),
  c1: Math.max(a.col, b.col),
  r0: Math.min(a.row, b.row),
  r1: Math.max(a.row, b.row),
});

/** Every value in a range, left to right and top to bottom. */
const rangeValues = (a: Ref, b: Ref, env: Env): ReadonlyArray<CellValue> => {
  const { c0, c1: far, r0, r1: last } = bounds(a, b);
  // Cells past the last row are empty and a column past `Z` cannot be written, so a range never
  // walks further than the sheet, whatever the formula says.
  const c1 = Math.min(far, MAX_COLS - 1);
  const r1 = Math.min(last, env.rows - 1);
  const values: Array<CellValue> = [];
  for (let row = r0; row <= r1; row += 1) {
    for (let col = c0; col <= c1; col += 1) {
      values.push(env.cell(col, row));
    }
  }
  return values;
};

/** The arguments of a call, flat. A range gives its cells, and `ranged` marks them. */
const flatten = (
  args: ReadonlyArray<Node>,
  env: Env,
): ReadonlyArray<{ readonly value: CellValue; readonly ranged: boolean }> => {
  const flat: Array<{ readonly value: CellValue; readonly ranged: boolean }> = [];
  for (const arg of args) {
    if (arg.t === "range") {
      for (const value of rangeValues(arg.a, arg.b, env)) {
        flat.push({ value, ranged: true });
      }
    } else {
      flat.push({ value: evaluate(arg, env), ranged: false });
    }
  }
  return flat;
};

/**
 * The numbers an aggregate reads. A cell in a range counts when it is a number. A direct argument
 * also counts when it is a flag or a text that reads as a number. The first error wins.
 */
const numbersIn = (args: ReadonlyArray<Node>, env: Env): ReadonlyArray<number> | CellError => {
  const numbers: Array<number> = [];
  for (const { value, ranged } of flatten(args, env)) {
    if (isCellError(value)) {
      return value;
    }
    if (typeof value === "number") {
      numbers.push(value);
    } else if (!ranged && typeof value === "boolean") {
      numbers.push(Number(value));
    } else if (!ranged && typeof value === "string" && value.trim() !== "") {
      const parsed = numberOf(value);
      if (parsed !== undefined) {
        numbers.push(parsed);
      }
    }
  }
  return numbers;
};

const aggregate =
  (reduce: (numbers: ReadonlyArray<number>) => CellValue) =>
  (args: ReadonlyArray<Node>, env: Env): CellValue => {
    const numbers = numbersIn(args, env);
    return "error" in numbers ? numbers : reduce(numbers);
  };

const sumOf = (numbers: ReadonlyArray<number>): number =>
  numbers.reduce((total, value) => total + value, 0);

/** Round half away from zero, through the decimal text so `1.005` does not slip. */
const roundTo = (value: number, digits: number): number => {
  const places = Math.max(-15, Math.min(15, Math.trunc(digits)));
  const magnitude = Math.abs(value);
  const shifted = Math.round(Number(`${magnitude}e${places}`));
  const back = Number(`${shifted}e${-places}`);
  return Number.isFinite(back) ? Math.sign(value) * back : value;
};

const single =
  (apply: (x: number) => CellValue) =>
  (args: ReadonlyArray<Node>, env: Env): CellValue => {
    const [only] = args;
    if (args.length !== 1 || only === undefined) {
      return fail("#ERR!");
    }
    const n = toNumber(evaluate(only, env));
    return typeof n === "number" ? apply(n) : n;
  };

type Fn = (args: ReadonlyArray<Node>, env: Env) => CellValue;

const average = aggregate((numbers) =>
  numbers.length === 0 ? fail("#DIV/0!") : finite(sumOf(numbers) / numbers.length),
);

/** Twelve significant digits hide float noise (`0.1 + 0.2`) and keep a small number such as `1e-10`. */
const forEye = (value: number): number => Number(value.toPrecision(12));

/** What a cell shows. The value itself keeps full precision; only this text is rounded. */
export const displayValue = (value: CellValue): string => {
  if (isCellError(value)) {
    return value.error;
  }
  if (typeof value === "boolean") {
    return value ? "TRUE" : "FALSE";
  }
  return String(typeof value === "number" ? forEye(value) : value);
};

const FUNCTIONS: Readonly<Record<string, Fn>> = {
  SUM: aggregate((numbers) => finite(sumOf(numbers))),
  AVG: average,
  AVERAGE: average,
  MIN: aggregate((numbers) =>
    numbers.length === 0 ? 0 : numbers.reduce((low, value) => (value < low ? value : low)),
  ),
  MAX: aggregate((numbers) =>
    numbers.length === 0 ? 0 : numbers.reduce((high, value) => (value > high ? value : high)),
  ),
  COUNT: (args, env) =>
    flatten(args, env).filter(
      ({ value, ranged }) =>
        typeof value === "number" ||
        (!ranged && typeof value === "string" && numberOf(value) !== undefined),
    ).length,
  CONCAT: (args, env) => {
    let text = "";
    for (const { value } of flatten(args, env)) {
      if (isCellError(value)) {
        return value;
      }
      text += displayValue(value);
    }
    return text;
  },
  COUNTA: (args, env) => flatten(args, env).filter(({ value }) => value !== "").length,
  ABS: single((x) => Math.abs(x)),
  IF: (args, env) => {
    const [test, yes, no] = args;
    if (test === undefined || yes === undefined || args.length > 3) {
      return fail("#ERR!");
    }
    const flag = truthy(evaluate(test, env));
    if (typeof flag === "object") {
      return flag;
    }
    if (flag) {
      return evaluate(yes, env);
    }
    return no === undefined ? false : evaluate(no, env);
  },
  ROUND: (args, env) => {
    const [value, digits] = args;
    if (value === undefined || args.length > 2) {
      return fail("#ERR!");
    }
    const x = toNumber(evaluate(value, env));
    const d = digits === undefined ? 0 : toNumber(evaluate(digits, env));
    if (typeof x !== "number") {
      return x;
    }
    return typeof d === "number" ? roundTo(x, d) : d;
  },
};

/** The most nested evaluations at once, over all cells that read each other. */
const MAX_LEVELS = 500;

const evaluate = (node: Node, env: Env): CellValue => {
  if (!env.enter()) {
    return fail("#ERR!");
  }
  const value = evaluateNode(node, env);
  env.leave();
  return value;
};

const evaluateNode = (node: Node, env: Env): CellValue => {
  if (node.t === "num" || node.t === "str" || node.t === "bool") {
    return node.v;
  }
  if (node.t === "err") {
    return fail(node.code);
  }
  if (node.t === "ref") {
    return env.cell(node.ref.col, node.ref.row);
  }
  if (node.t === "range") {
    // A range stands only inside a call.
    return fail("#ERR!");
  }
  if (node.t === "neg") {
    const n = toNumber(evaluate(node.e, env));
    return typeof n === "number" ? -n : n;
  }
  if (node.t === "call") {
    const fn = Object.hasOwn(FUNCTIONS, node.name) ? FUNCTIONS[node.name] : undefined;
    return fn === undefined ? fail("#NAME?") : fn(node.args, env);
  }
  const left = evaluate(node.l, env);
  const right = evaluate(node.r, env);
  if (isCellError(left)) {
    return left;
  }
  if (isCellError(right)) {
    return right;
  }
  const compare = COMPARE[node.op];
  if (compare !== undefined) {
    return compare(compareValues(left, right));
  }
  const x = toNumber(left);
  const y = toNumber(right);
  if (typeof x !== "number") {
    return x;
  }
  if (typeof y !== "number") {
    return y;
  }
  return (ARITHMETIC[node.op] ?? (() => fail("#ERR!")))(x, y);
};

export const isFormula = (raw: string): boolean => raw.length > 1 && raw.startsWith("=");

/**
 * Evaluate a whole sheet: `raw[row][col]` is the text of each cell. A cell that cannot settle,
 * because it reaches itself, reads `#CYCLE!`, and so does every cell that reads it.
 */
export const evaluateSheet = (
  raw: ReadonlyArray<ReadonlyArray<string>>,
): ReadonlyArray<ReadonlyArray<CellValue>> => {
  const memo = new Map<number, CellValue>();
  const visiting = new Set<number>();
  const trees = new Map<number, Node>();
  let levels = 0;
  const enter = (): boolean => {
    if (levels >= MAX_LEVELS) {
      return false;
    }
    levels += 1;
    return true;
  };
  const leave = (): void => {
    levels -= 1;
  };

  const cell = (col: number, row: number, depth: number): CellValue => {
    if (col < 0 || col >= MAX_COLS || row < 0) {
      return fail("#REF!");
    }
    const text = raw[row]?.[col] ?? "";
    if (!isFormula(text)) {
      return plainValue(text);
    }
    const key = row * MAX_COLS + col;
    const known = memo.get(key);
    if (known !== undefined) {
      return known;
    }
    if (visiting.has(key)) {
      return fail("#CYCLE!");
    }
    if (depth > MAX_DEPTH) {
      return fail("#ERR!");
    }
    visiting.add(key);
    const tree = trees.get(key) ?? parseFormula(text.slice(1));
    trees.set(key, tree);
    const value = evaluate(tree, {
      cell: (c, r) => cell(c, r, depth + 1),
      rows: raw.length,
      enter,
      leave,
    });
    visiting.delete(key);
    memo.set(key, value);
    return value;
  };

  return raw.map((cells, row) => cells.map((_text, col) => cell(col, row, 0)));
};

// ---- rewriting references

/**
 * Rewrite every reference of a formula. `change` gets a single reference, or a range as two, and
 * gives the new text. Text inside quotes is left alone, and so is anything that is not a reference.
 */
const rewrite = (raw: string, change: (a: Ref, b: Ref | undefined) => string): string => {
  if (!isFormula(raw)) {
    return raw;
  }
  const body = raw.slice(1);
  const tokens = tokenize(body);
  if (tokens === undefined) {
    return raw;
  }
  let out = "=";
  let cursor = 0;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token?.k !== "ref") {
      continue;
    }
    const colon = tokens[index + 1];
    const end = tokens[index + 2];
    const pair = colon?.k === "op" && colon.op === ":" && end?.k === "ref" ? end : undefined;
    out += body.slice(cursor, token.start);
    if (pair !== undefined) {
      out += change(token.ref, pair.ref);
      cursor = pair.end;
      index += 2;
    } else {
      out += change(token.ref, undefined);
      cursor = token.end;
    }
  }
  return out + body.slice(cursor);
};

const inGrid = (ref: Ref): boolean => ref.col >= 0 && ref.col < MAX_COLS && ref.row >= 0;

/**
 * Copy a formula `dRow` rows down and `dCol` columns right. A part with a `$` stays: `A1` moves
 * both ways, `$A1` keeps its column, `A$1` keeps its row and `$A$1` does not move. A reference
 * pushed off the sheet becomes `#REF!`.
 */
export const fillFormula = (raw: string, dRow: number, dCol: number): string => {
  const move = (ref: Ref): Ref => ({
    ...ref,
    col: ref.absCol ? ref.col : ref.col + dCol,
    row: ref.absRow ? ref.row : ref.row + dRow,
  });
  return rewrite(raw, (a, b) => {
    const first = move(a);
    const last = b === undefined ? undefined : move(b);
    if (!inGrid(first) || (last !== undefined && !inGrid(last))) {
      return "#REF!";
    }
    return last === undefined ? refText(first) : `${refText(first)}:${refText(last)}`;
  });
};

export interface Reshape {
  readonly kind: "insertCol" | "deleteCol" | "insertRow" | "deleteRow";
  /** The zero-based column or row that is inserted before, or deleted. */
  readonly at: number;
}

const axisOf = (op: Reshape): "col" | "row" => (op.kind.endsWith("Col") ? "col" : "row");

const withAxis = (ref: Ref, axis: "col" | "row", value: number): Ref =>
  axis === "col" ? { ...ref, col: value } : { ...ref, row: value };

/**
 * Follow a column or row that is inserted or deleted. Every reference past the change moves with
 * its cell, `$` or not: an anchor holds a reference still when it is copied, not when the sheet
 * moves. A reference to a deleted cell becomes `#REF!`, and a range shrinks.
 */
export const reshapeFormula = (raw: string, op: Reshape): string => {
  const axis = axisOf(op);
  if (op.kind.startsWith("insert")) {
    const push = (ref: Ref): Ref => (ref[axis] >= op.at ? withAxis(ref, axis, ref[axis] + 1) : ref);
    return rewrite(raw, (a, b) =>
      b === undefined ? refText(push(a)) : `${refText(push(a))}:${refText(push(b))}`,
    );
  }
  return rewrite(raw, (a, b) => {
    if (b === undefined) {
      return a[axis] === op.at
        ? "#REF!"
        : refText(a[axis] > op.at ? withAxis(a, axis, a[axis] - 1) : a);
    }
    const [low, high] = a[axis] <= b[axis] ? [a, b] : [b, a];
    if (low[axis] === op.at && high[axis] === op.at) {
      return "#REF!";
    }
    const newLow = low[axis] > op.at ? withAxis(low, axis, low[axis] - 1) : low;
    const newHigh = high[axis] >= op.at ? withAxis(high, axis, high[axis] - 1) : high;
    return `${refText(newLow)}:${refText(newHigh)}`;
  });
};
