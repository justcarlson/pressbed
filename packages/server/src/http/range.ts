/** RFC 9110 `Range` header parsing, shared by file and site downloads. */

/** What a `Range` header asks for. `none` serves the whole body, as RFC 9110 allows. */
export type RangeAsk =
  | { readonly kind: "none" }
  | { readonly kind: "unsatisfiable" }
  | { readonly kind: "range"; readonly start: number; readonly end: number };

const RANGE_RE = /^bytes=(\d{0,15})-(\d{0,15})$/u;

/** Read one `bytes=` range against a body of `size` bytes. A list of ranges serves the whole body. */
export const parseRange = (header: string | undefined, size: number): RangeAsk => {
  const match = header === undefined ? null : RANGE_RE.exec(header.trim());
  const first = match?.[1] ?? "";
  const last = match?.[2] ?? "";
  if (match === null || (first === "" && last === "")) {
    return { kind: "none" };
  }
  if (first === "") {
    const count = Number.parseInt(last, 10);
    return count === 0 || size === 0
      ? { kind: "unsatisfiable" }
      : { kind: "range", start: Math.max(0, size - count), end: size - 1 };
  }
  const start = Number.parseInt(first, 10);
  if (start >= size) {
    return { kind: "unsatisfiable" };
  }
  const end = last === "" ? size - 1 : Math.min(Number.parseInt(last, 10), size - 1);
  return end < start ? { kind: "none" } : { kind: "range", start, end };
};
