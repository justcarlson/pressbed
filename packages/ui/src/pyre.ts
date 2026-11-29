/**
 * Build a JavaScript regular expression that reads `\s`, `\w`, `\d` and `\b` the way Python
 * reads them in a `str` pattern: Unicode aware. Plain JavaScript reads them as ASCII only.
 *
 * Write the source as a JavaScript pattern for the `u` flag. This helper only rewrites the
 * four escapes. `\S` and a `\W` or `\b` inside a character class are not supported.
 */
import { PY_SPACE } from "./py.ts";

const WORD = "\\p{L}\\p{N}_";
const BOUNDARY = `(?:(?<=[${WORD}])(?![${WORD}])|(?<![${WORD}])(?=[${WORD}]))`;

const outside = (escape: string): string => {
  if (escape === "s") return `[${PY_SPACE}]`;
  if (escape === "w") return `[${WORD}]`;
  if (escape === "W") return `[^${WORD}]`;
  if (escape === "d") return "\\p{Nd}";
  if (escape === "b") return BOUNDARY;
  return `\\${escape}`;
};

const inside = (escape: string): string => {
  if (escape === "s") return PY_SPACE;
  if (escape === "w") return WORD;
  if (escape === "d") return "\\p{Nd}";
  return `\\${escape}`;
};

/** Rewrite the escapes of a pattern. */
export const pySource = (source: string): string => {
  let out = "";
  let inClass = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source.charAt(i);
    if (ch === "\\") {
      const escape = source.charAt(i + 1);
      out += inClass ? inside(escape) : outside(escape);
      i += 1;
    } else {
      if (ch === "[" && !inClass) inClass = true;
      else if (ch === "]" && inClass) inClass = false;
      out += ch;
    }
  }
  return out;
};

/** Compile a Python style pattern. The `u` flag is always on. */
export const pyRegex = (source: string, flags: string = ""): RegExp =>
  new RegExp(pySource(source), `${flags}u`);
