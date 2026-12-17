/** Document paths: strict validation and the role each namespace needs. Pure; no host access. */

export const MAX_DOC_PATH_CHARS = 512;
const MAX_SEGMENTS = 8;

/** A user path: no leading `_` or `.`, at most eight segments. */
const PLAIN_RE =
  /^(?![_.])[A-Za-z0-9@+-][A-Za-z0-9._:@+-]*(?:\/[A-Za-z0-9_:@+-][A-Za-z0-9._:@+-]*){0,7}$/;
const SEGMENT_RE = /^[A-Za-z0-9_:@+-][A-Za-z0-9._:@+-]*$/;

/** The role a caller needs. `owner` excludes admins. */
export type Need = "view" | "comment" | "interact" | "owner";

export type DocKind = "plain" | "comment" | "chat" | "user";

export interface DocPath {
  readonly kind: DocKind;
  readonly path: string;
  /** The `<principal>` of a `users/<principal>/...` path. */
  readonly principal?: string;
}

export type DocPathResult =
  | { readonly ok: true; readonly value: DocPath }
  | { readonly ok: false; readonly reason: string };

const bad = (reason: string): DocPathResult => ({ ok: false, reason });

const hasMalformedPercent = (path: string): boolean => /%(?![0-9A-Fa-f]{2})/.test(path);

const hasControl = (path: string): boolean =>
  [...path].some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });

/**
 * Classify and check one document path. `.` and `..` segments, backslashes, NUL and malformed
 * `%` escapes are refused in every namespace.
 */
export const parseDocPath = (path: string): DocPathResult => {
  if (path === "" || path.length > MAX_DOC_PATH_CHARS) {
    return bad(`A document path needs 1 to ${MAX_DOC_PATH_CHARS} characters.`);
  }
  if (path.includes("\\") || path.includes("\0") || hasControl(path) || hasMalformedPercent(path)) {
    return bad("A document path has a backslash, control character or bad % escape.");
  }
  const parts = path.split("/");
  if (parts.some((part) => part === "." || part === ".." || part === "")) {
    return bad('A document path has an empty, "." or ".." segment.');
  }
  if (parts.length > MAX_SEGMENTS) {
    return bad(`A document path has at most ${MAX_SEGMENTS} segments.`);
  }
  const [head = ""] = parts;
  if (head === "_comments" || head === "_chats") {
    return parts.length >= 2 && parts.slice(1).every((part) => SEGMENT_RE.test(part))
      ? { ok: true, value: { kind: head === "_chats" ? "chat" : "comment", path } }
      : bad(`A ${head}/ path needs a name of letters, digits and _.:@+-`);
  }
  if (head === "users") {
    const [, principal = "", ...rest] = parts;
    return rest.length >= 1 && SEGMENT_RE.test(principal) && rest.every((p) => SEGMENT_RE.test(p))
      ? { ok: true, value: { kind: "user", path, principal } }
      : bad("A users/ path is users/<principal>/<name>.");
  }
  return PLAIN_RE.test(path)
    ? { ok: true, value: { kind: "plain", path } }
    : bad("A document path uses letters, digits and ._:@+- in at most 8 segments.");
};

/** True for the namespaces that the search index, snapshots and `restoreDocs` leave alone. */
export const isPrivatePath = (path: string): boolean =>
  path.startsWith("_") || path.startsWith("users/");

/** The SQL form of `isPrivatePath`, for queries over `artifact_docs.path`. */
export const PRIVATE_PATH_SQL = `(path LIKE '\\_%' ESCAPE '\\' OR path LIKE 'users/%')`;

/** The SQL form of `!isPrivatePath`, for queries over `artifact_docs.path`. */
export const SHARED_PATH_SQL = `path NOT LIKE '\\_%' ESCAPE '\\' AND path NOT LIKE 'users/%'`;

export interface DocRule {
  readonly read: Need;
  readonly write: Need;
  /** The path is only for the one principal it names. */
  readonly ownOnly: boolean;
}

/** The roles one namespace needs. */
export const ruleFor = (doc: DocPath): DocRule => {
  if (doc.kind === "comment") {
    return { read: "view", write: "comment", ownOnly: false };
  }
  if (doc.kind === "chat") {
    return { read: "owner", write: "owner", ownOnly: false };
  }
  if (doc.kind === "user") {
    return { read: "view", write: "view", ownOnly: true };
  }
  return { read: "view", write: "interact", ownOnly: false };
};
