/**
 * What the editor remembers for the viewer: the last selection, so the artifact opens where it was
 * left. The record is private to the viewer (`users/<id>/view`) and small.
 */
export interface ViewPrefs {
  readonly board: string;
  readonly tag: string;
  readonly text: string;
}

/** The longest text kept of a selection. */
const TEXT_LIMIT = 200;

export const viewPrefs = (board: string, tag: string, text: string): ViewPrefs => ({
  board,
  tag,
  text: text.slice(0, TEXT_LIMIT),
});

/** The record's path, or `undefined` when there is nobody to keep it for. */
export const prefsPath = (id: string | undefined): string | undefined =>
  id === undefined || id === "" ? undefined : `users/${id}/view`;

/** How long a selection rests before it is kept. A run of selections keeps only the last. */
export const PREFS_DELAY = "500 millis";
