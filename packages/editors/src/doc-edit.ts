/**
 * Text edits that the editor sync machine records for undo and redo.
 *
 * An edit replaces `before` with `after` at `pos`. It is the smallest span that differs between
 * two documents, so an edit stays valid while the text around it changes. `rebaseEdit` shifts an
 * edit over a remote change and drops it when the remote change touches the same span.
 */
export interface TextEdit {
  readonly pos: number;
  readonly before: string;
  readonly after: string;
}

/** The smallest edit that turns `prev` into `next`. */
export const diffEdit = (prev: string, next: string): TextEdit => {
  const shortest = Math.min(prev.length, next.length);
  let head = 0;
  while (head < shortest && prev.charCodeAt(head) === next.charCodeAt(head)) {
    head += 1;
  }
  let tail = 0;
  while (
    tail < shortest - head &&
    prev.charCodeAt(prev.length - 1 - tail) === next.charCodeAt(next.length - 1 - tail)
  ) {
    tail += 1;
  }
  return {
    pos: head,
    before: prev.slice(head, prev.length - tail),
    after: next.slice(head, next.length - tail),
  };
};

export const invertEdit = (edit: TextEdit): TextEdit => ({
  pos: edit.pos,
  before: edit.after,
  after: edit.before,
});

/** Apply an edit. `undefined` means the text at `pos` is no longer `before`. */
export const applyTextEdit = (doc: string, edit: TextEdit): string | undefined =>
  doc.slice(edit.pos, edit.pos + edit.before.length) === edit.before
    ? doc.slice(0, edit.pos) + edit.after + doc.slice(edit.pos + edit.before.length)
    : undefined;

/**
 * Move `edit` over a remote change `remote` that was applied to the same document. The result is
 * `undefined` when the two spans overlap: that entry conflicts and the caller drops it.
 * `applied` tells which side of the edit the document holds: an entry on the undo stack is
 * applied, so the document holds `after`; an entry on the redo stack holds `before`.
 */
export const rebaseEdit = (
  edit: TextEdit,
  remote: TextEdit,
  applied: boolean,
): TextEdit | undefined => {
  const start = edit.pos;
  const end = start + (applied ? edit.after.length : edit.before.length);
  const remoteStart = remote.pos;
  const remoteEnd = remoteStart + remote.before.length;
  if (end <= remoteStart) {
    return edit;
  }
  if (start >= remoteEnd) {
    return { ...edit, pos: start + remote.after.length - remote.before.length };
  }
  return undefined;
};

/** Rebase a whole stack, dropping only the entries that conflict. */
export const rebaseStack = (
  stack: ReadonlyArray<TextEdit>,
  remote: TextEdit,
  applied: boolean,
): ReadonlyArray<TextEdit> =>
  stack.flatMap((edit) => {
    const moved = rebaseEdit(edit, remote, applied);
    return moved === undefined ? [] : [moved];
  });
