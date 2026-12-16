/**
 * The three-way merge of a canvas that was saved elsewhere first. `base` is the project the page
 * last saw committed, `local` the page's own, `remote` the one in the artifact now. The remote
 * wins everywhere the page changed nothing. A board both sides changed keeps the remote file under
 * its name, and the page's file moves to a new board `<Name>-mine`, so no edit is lost and the
 * artifact is never forked.
 */
import { type Project } from "./project.ts";
import { BLANK, freshName, stemOf, type Board } from "./schema.ts";

export interface Merged {
  readonly project: Project;
  /** The boards made from the page's files that the remote had changed too. */
  readonly copies: ReadonlyArray<string>;
}

const same = (left: unknown, right: unknown): boolean =>
  JSON.stringify(left) === JSON.stringify(right);

const unique = (names: ReadonlyArray<string>): ReadonlyArray<string> => Array.from(new Set(names));

/** Lay what the page changed in `base` over `target`. A key the page removed is removed. */
const overlay = <T>(
  target: Record<string, T>,
  base: Readonly<Record<string, T>>,
  local: Readonly<Record<string, T>>,
): void => {
  for (const key of unique([...Object.keys(local), ...Object.keys(base)])) {
    if (same(local[key], base[key])) {
      continue;
    }
    const value = local[key];
    if (value === undefined) {
      delete target[key];
    } else {
      target[key] = value;
    }
  }
};

const KEPT = new Set(["boards", "order", "notes"]);

export const mergeProject = (input: {
  readonly base: Project;
  readonly local: Project;
  readonly remote: Project;
}): Merged => {
  const { base, local, remote } = input;
  const boards: Record<string, Board> = { ...remote.canvas.boards };
  const notes = { ...remote.canvas.notes };
  overlay(boards, base.canvas.boards, local.canvas.boards);
  overlay(notes, base.canvas.notes, local.canvas.notes);

  // The title and every key the editor does not know follow the same rule.
  const top: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(remote.canvas)) {
    if (!KEPT.has(key)) {
      top[key] = value;
    }
  }
  const localTop = Object.fromEntries(
    Object.entries(local.canvas).filter(([key]) => !KEPT.has(key)),
  );
  const baseTop = Object.fromEntries(Object.entries(base.canvas).filter(([key]) => !KEPT.has(key)));
  overlay(top, baseTop, localTop);

  const files: Record<string, string> = { ...remote.files };
  const copies: Array<string> = [];
  const order: Array<string> = [...remote.canvas.order, ...local.canvas.order];
  const taken = new Set([...Object.keys(boards), ...Object.keys(files)]);

  for (const name of Object.keys(local.canvas.boards)) {
    const mine = local.files[name];
    if (mine === undefined || mine === base.files[name]) {
      continue;
    }
    const theirs = remote.files[name];
    const place = boards[name] ?? local.canvas.boards[name];
    if (place === undefined) {
      continue;
    }
    const clash = theirs !== undefined && theirs !== base.files[name] && theirs !== mine;
    if (!clash) {
      boards[name] = place;
      files[name] = mine;
      order.push(name);
      continue;
    }
    const copy = freshName(`${stemOf(name)}-mine`, taken);
    taken.add(copy);
    boards[copy] = {
      x: place.x,
      y: place.y + place.h + 120,
      w: place.w,
      h: place.h,
      title: `${place.title ?? name} (my edit)`,
    };
    order.push(copy);
    files[copy] = mine;
    files[name] = theirs ?? BLANK;
    copies.push(copy);
  }

  const kept = unique([...order, ...Object.keys(boards)]).filter((name) => name in boards);
  return {
    project: {
      canvas: { ...top, boards, order: kept, notes },
      files: Object.fromEntries(kept.map((name) => [name, files[name] ?? BLANK])),
    },
    copies,
  };
};
