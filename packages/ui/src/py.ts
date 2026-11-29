/**
 * Python numeric and string semantics that the Pigment port must reproduce bit for bit.
 *
 * The Python reference rounds half to even, formats with `%g`, and measures vectors with
 * a compensated norm. JavaScript differs in each case, so the golden fixtures need these.
 */

/**
 * Python `sum()` of floats. CPython 3.12 and later add the terms with Neumaier
 * compensation, so a plain left-to-right loop gives other last bits.
 */
export const pySum = (values: ReadonlyArray<number>): number => {
  let result = 0;
  let compensation = 0;
  for (const x of values) {
    const t = result + x;
    if (Number.isFinite(t)) {
      compensation += Math.abs(result) >= Math.abs(x) ? result - t + x : x - t + result;
    }
    result = t;
  }
  return compensation !== 0 && Number.isFinite(compensation) ? result + compensation : result;
};

/** Python `round(x)` for a float: half to even, returns a float-valued integer. */
export const pyRound = (x: number): number => {
  if (!Number.isFinite(x)) return x;
  const floor = Math.floor(x);
  const diff = x - floor;
  if (diff < 0.5) return floor;
  if (diff > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1;
};

/** Python `round(x, n)` for a float and n >= 1: correctly rounded, ties to even. */
export const pyRoundN = (x: number, n: number): number => {
  if (!Number.isFinite(x)) return x;
  if (n <= 0) return pyRound(x);
  const sign = x < 0 || Object.is(x, -0) ? -1 : 1;
  const abs = Math.abs(x);
  const digits = Math.min(100, n + 40);
  const long = abs.toFixed(digits);
  const dot = long.indexOf(".");
  const tail = long.slice(dot + 1 + n);
  const half = /^50*$/.test(tail);
  const up = Number(abs.toFixed(n));
  if (!half) return sign * up;
  const down = Number(long.slice(0, dot + 1 + n));
  const lastDigit = Number(long.charAt(dot + n));
  return sign * (lastDigit % 2 === 0 ? down : up);
};

/** Python float `%` with a positive divisor: the result takes the sign of the divisor. */
export const pyMod = (x: number, y: number): number => {
  const r = x % y;
  if (r === 0) return y < 0 ? -0 : 0;
  return r !== 0 && r < 0 !== y < 0 ? r + y : r;
};

/** Python `f"{value:.{digits}f}"`. */
export const fmtFixed = (value: number, digits: number): string => {
  const rounded = pyRoundN(value, digits);
  const text = Math.abs(rounded).toFixed(digits);
  return rounded < 0 || Object.is(rounded, -0) ? `-${text}` : text;
};

const stripZeros = (text: string): string =>
  text.includes(".") ? text.replace(/0+$/, "").replace(/\.$/, "") : text;

/** Python `f"{value:g}"`: six significant digits, no trailing zeros. */
export const fmtG = (value: number): string => {
  if (value === 0) return Object.is(value, -0) ? "-0" : "0";
  if (!Number.isFinite(value)) return Number.isNaN(value) ? "nan" : value < 0 ? "-inf" : "inf";
  const exponential = value.toExponential(5);
  const exp = Number(exponential.slice(exponential.indexOf("e") + 1));
  if (exp < -4 || exp >= 6) {
    const mantissa = stripZeros(exponential.slice(0, exponential.indexOf("e")));
    const sign = exp < 0 ? "-" : "+";
    const abs = String(Math.abs(exp)).padStart(2, "0");
    return `${mantissa}e${sign}${abs}`;
  }
  return stripZeros(value.toFixed(5 - exp));
};

const SPLIT = 134217729;

const twoProduct = (a: number, b: number): readonly [number, number] => {
  const p = a * b;
  const ca = SPLIT * a;
  const ah = ca - (ca - a);
  const al = a - ah;
  const cb = SPLIT * b;
  const bh = cb - (cb - b);
  const bl = b - bh;
  return [p, ah * bh - p + ah * bl + al * bh + al * bl];
};

const twoSum = (a: number, b: number): readonly [number, number] => {
  const s = a + b;
  const bb = s - a;
  return [s, a - (s - bb) + (b - bb)];
};

/**
 * Euclidean norm with a compensated sum of squares.
 * It matches CPython `math.hypot` and `math.dist`, which are accurate to the last bit
 * in all but extremely rare halfway cases.
 */
export const vectorNorm = (values: ReadonlyArray<number>): number => {
  let hi = 0;
  let lo = 0;
  let max = 0;
  for (const v of values) {
    const a = Math.abs(v);
    if (Number.isNaN(a)) return Number.NaN;
    if (a === Infinity) return Infinity;
    if (a > max) max = a;
  }
  if (max === 0) return 0;
  for (const v of values) {
    const [p, e] = twoProduct(v, v);
    const [s, f] = twoSum(hi, p);
    hi = s;
    lo += f + e;
  }
  const [h, l] = twoSum(hi, lo);
  const root = Math.sqrt(h);
  const [pp, pe] = twoProduct(root, root);
  const residual = h - pp - pe + l;
  return root + residual / (2 * root);
};

export const hypot = (a: number, b: number): number => vectorNorm([a, b]);

export const dist = (a: ReadonlyArray<number>, b: ReadonlyArray<number>): number =>
  vectorNorm(a.map((x, i) => x - (b[i] ?? 0)));

/** Python `math.copysign`. */
export const copysign = (magnitude: number, sign: number): number => {
  const negative = sign < 0 || Object.is(sign, -0);
  const abs = Math.abs(magnitude);
  return negative ? -abs : abs;
};

/** Python `math.degrees`. */
export const degrees = (radians: number): number => radians * (180 / Math.PI);

/** Python `math.radians`. */
export const radians = (deg: number): number => deg * (Math.PI / 180);

/** Python `html.escape(text, quote=True)`. */
export const htmlEscape = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");

/** The characters Python treats as white space in `str.isspace()`, `strip()` and the `\s` class. */
export const PY_SPACE =
  "\\t\\n\\v\\f\\r\\u001c-\\u001f \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";

const SPACE_ONE = new RegExp(`^[${PY_SPACE}]$`, "u");
const SPACE_EDGES = new RegExp(`^[${PY_SPACE}]+|[${PY_SPACE}]+$`, "gu");

/** Python `str.isspace` for one character. */
export const isSpaceChar = (ch: string): boolean => SPACE_ONE.test(ch);

/** Python `str.strip()` with no arguments. */
export const pyStrip = (text: string): string => text.replace(SPACE_EDGES, "");

/** Python `str.splitlines()`. */
export const splitLines = (text: string): ReadonlyArray<string> => {
  const out: Array<string> = [];
  // oxlint-disable-next-line no-control-regex
  const re = /\r\n|[\n\r\u000b\u000c\u001c\u001d\u001e\u0085\u2028\u2029]/gu;
  let at = 0;
  for (const m of text.matchAll(re)) {
    out.push(text.slice(at, m.index));
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
};
