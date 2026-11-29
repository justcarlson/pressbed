/**
 * Python `difflib.get_close_matches` for short words.
 *
 * The score is the `SequenceMatcher` ratio with no junk. Python turns on its "popular
 * element" heuristic only for a second sequence of 200 items or more. The words that the
 * catalog and the CLI compare are far shorter, so this port leaves it out.
 */

const longestMatch = (
  a: ReadonlyArray<string>,
  b2j: ReadonlyMap<string, ReadonlyArray<number>>,
  alo: number,
  ahi: number,
  blo: number,
  bhi: number,
): readonly [i: number, j: number, size: number] => {
  let besti = alo;
  let bestj = blo;
  let bestsize = 0;
  let j2len = new Map<number, number>();
  for (let i = alo; i < ahi; i++) {
    const next = new Map<number, number>();
    for (const j of b2j.get(a[i] ?? "") ?? []) {
      if (j < blo) continue;
      if (j >= bhi) break;
      const k = (j2len.get(j - 1) ?? 0) + 1;
      next.set(j, k);
      if (k > bestsize) {
        besti = i - k + 1;
        bestj = j - k + 1;
        bestsize = k;
      }
    }
    j2len = next;
  }
  return [besti, bestj, bestsize];
};

const matchedTotal = (
  a: ReadonlyArray<string>,
  b2j: ReadonlyMap<string, ReadonlyArray<number>>,
  alo: number,
  ahi: number,
  blo: number,
  bhi: number,
): number => {
  const [i, j, k] = longestMatch(a, b2j, alo, ahi, blo, bhi);
  if (k === 0) return 0;
  const left = alo < i && blo < j ? matchedTotal(a, b2j, alo, i, blo, j) : 0;
  const right = i + k < ahi && j + k < bhi ? matchedTotal(a, b2j, i + k, ahi, j + k, bhi) : 0;
  return k + left + right;
};

const ratioOf = (matches: number, length: number): number =>
  length > 0 ? (2.0 * matches) / length : 1.0;

const score = (
  possibility: string,
  word: string,
): readonly [real: number, quick: number, full: () => number] => {
  const a = Array.from(possibility);
  const b = Array.from(word);
  const length = a.length + b.length;
  const real = ratioOf(Math.min(a.length, b.length), length);
  const avail = new Map<string, number>();
  for (const ch of b) avail.set(ch, (avail.get(ch) ?? 0) + 1);
  const used = new Map<string, number>();
  let matches = 0;
  for (const ch of a) {
    const left = used.get(ch) ?? avail.get(ch) ?? 0;
    used.set(ch, left - 1);
    if (left > 0) matches += 1;
  }
  const quick = ratioOf(matches, length);
  const full = (): number => {
    const b2j = new Map<string, Array<number>>();
    b.forEach((ch, j) => {
      b2j.set(ch, [...(b2j.get(ch) ?? []), j]);
    });
    return ratioOf(matchedTotal(a, b2j, 0, a.length, 0, b.length), length);
  };
  return [real, quick, full];
};

/** Return up to `n` possibilities that match `word` with a ratio of `cutoff` or more, best first. */
export const getCloseMatches = (
  word: string,
  possibilities: Iterable<string>,
  n: number = 3,
  cutoff: number = 0.6,
): ReadonlyArray<string> => {
  const scored: Array<readonly [number, string]> = [];
  for (const possibility of possibilities) {
    const [real, quick, full] = score(possibility, word);
    if (real < cutoff || quick < cutoff) continue;
    const ratio = full();
    if (ratio >= cutoff) scored.push([ratio, possibility]);
  }
  // `heapq.nlargest` orders tuples: the higher score first, then the larger string.
  scored.sort((x, y) => (x[0] !== y[0] ? y[0] - x[0] : x[1] < y[1] ? 1 : x[1] > y[1] ? -1 : 0));
  return scored.slice(0, n).map(([, text]) => text);
};
