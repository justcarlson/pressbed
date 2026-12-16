/**
 * Which documents a viewer may see in the event stream. These mirror the read rules of the
 * document store: a chat is for its owner (an admin is not the owner), and a `users/<p>/` path is
 * for `<p>` alone.
 */

export interface DocViewer {
  /** The account key, or the passive viewer key. */
  readonly principal: string;
  /** True for the artifact's owner. An admin who is not the owner is false. */
  readonly owner: boolean;
}

const segments = (path: string): ReadonlyArray<string> => path.split("/");

/**
 * `docOwner` is the account that owns the document, when the document carries one (a chat does).
 * A chat is readable by its owner alone, and only as a named account: a passive viewer has the
 * empty principal and never matches.
 */
export const canReadDoc = (path: string, viewer: DocViewer, docOwner?: string): boolean => {
  const [head = "", second = ""] = segments(path);
  if (head === "_chats") {
    return viewer.owner && viewer.principal !== "" && docOwner === viewer.principal;
  }
  if (head === "users") {
    return second !== "" && second === viewer.principal;
  }
  return true;
};
