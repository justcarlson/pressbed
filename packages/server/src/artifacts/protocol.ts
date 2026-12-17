/**
 * The message protocol between an artifact page (the sandboxed frame) and the Artifact Shell.
 * Both browser scripts and the tests import this file, so it holds no DOM code.
 *
 * The frame has an opaque origin. It sends one `hello` with the one-time nonce that the shell put
 * in the frame URL fragment. The shell checks `event.source` and the nonce, then transfers one
 * `MessagePort`. Every later request travels on that port, and only the ops below pass.
 */

/** Every op a frame may call. Anything else is dropped by the shell. */
export const ALLOWED_OPS = [
  "sys.caps",
  "user.me",
  "db.get",
  "db.list",
  "db.set",
  "db.update",
  "db.delete",
  "db.subscribe",
  "artifact.write",
  "artifact.read",
  "artifact.rename",
  "artifact.info",
  "artifact.live",
  "comment.picked",
  "link.open",
  "shot",
  "resize",
  "toast",
] as const;

export type AllowedOp = (typeof ALLOWED_OPS)[number];

export const isAllowedOp = (value: unknown): value is AllowedOp =>
  typeof value === "string" && (ALLOWED_OPS as ReadonlyArray<string>).includes(value);

/** The capabilities a page may ask `use(cap)` for, with the ops each one owns. */
export const CAPABILITIES: Readonly<Record<string, ReadonlyArray<AllowedOp>>> = {
  sys: ["sys.caps"],
  user: ["user.me"],
  db: ["db.get", "db.list", "db.set", "db.update", "db.delete", "db.subscribe"],
  artifact: [
    "artifact.write",
    "artifact.read",
    "artifact.rename",
    "artifact.info",
    "artifact.live",
  ],
  comment: ["comment.picked"],
  link: ["link.open"],
  shot: ["shot"],
  resize: ["resize"],
  toast: ["toast"],
};

/** A document path: up to eight segments, no leading `_` or `.`, at most 512 characters. */
export const DOC_PATH_RE =
  /^(?![_.])[A-Za-z0-9@+-][A-Za-z0-9._:@+-]*(?:\/[A-Za-z0-9_:@+-][A-Za-z0-9._:@+-]*){0,7}$/u;

export const DOC_PATH_MAX = 512;

/**
 * Why a path is refused, or `undefined` when it passes. `me` is the signed-in user's key: a path
 * under `users/` must belong to that user.
 */
export const docPathError = (path: unknown, me?: string): string | undefined => {
  if (typeof path !== "string" || path.length === 0 || path.length > DOC_PATH_MAX) {
    return "bad path";
  }
  const segments = path.split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) {
    return "bad path";
  }
  if (!DOC_PATH_RE.test(path)) {
    return "bad path";
  }
  if (segments.some((segment, index) => index === 0 && segment.startsWith("_"))) {
    return "private path";
  }
  if (segments[0] === "users" && (me === undefined || segments[1] !== me)) {
    return "private path";
  }
  return undefined;
};

/** The ops whose first argument is a document path. */
export const PATH_OPS: ReadonlyArray<AllowedOp> = [
  "db.get",
  "db.set",
  "db.update",
  "db.delete",
  "db.subscribe",
  "artifact.read",
];

export const HELLO = "pressbed:hello";
export const PORT = "pressbed:port";

/** The shell asks the frame's capture helper (`shot.js`) for pixels with this message type. */
export const SHOT = "pressbed:shot";

/** The `window` events a page may listen for. The shell pushes the facts that raise them. */
export const VERSION_EVENT = "pressbed:version";
export const COMMENT_PICK = "pressbed:comment-pick";
export const COMMENT_SHOW = "pressbed:comment-show";

/** What the shell tells the frame over the port, unasked. A reply has `id`; a push has `push`. */
export type Push =
  | { readonly push: "version"; readonly version: number }
  | { readonly push: "doc"; readonly event: unknown }
  | { readonly push: "comment-pick" }
  | { readonly push: "comment-show"; readonly anchor: unknown };

/**
 * The least role an op needs. `view` reads; `comment` may point at the page; `interact` writes
 * documents (the server still narrows that to the reader's own paths); `edit` writes files.
 */
export type OpNeed = "view" | "comment" | "interact" | "edit";

export const OP_NEED: Readonly<Record<AllowedOp, OpNeed>> = {
  "sys.caps": "view",
  "user.me": "view",
  "db.get": "view",
  "db.list": "view",
  "db.set": "interact",
  "db.update": "interact",
  "db.delete": "interact",
  "db.subscribe": "view",
  "artifact.write": "edit",
  "artifact.read": "view",
  "artifact.rename": "edit",
  "artifact.info": "view",
  "artifact.live": "view",
  "comment.picked": "comment",
  "link.open": "view",
  shot: "view",
  resize: "view",
  toast: "view",
};

/** One path segment of a URL, or `undefined` for the segments that climb or stand still. */
export const safeSegment = (segment: string): string | undefined =>
  segment === "" || segment === "." || segment === ".." ? undefined : encodeURIComponent(segment);

/** A relative file path as URL text, or `undefined` when any segment is empty, `.` or `..`. */
export const encodeFilePath = (path: unknown): string | undefined => {
  if (typeof path !== "string" || path.length === 0 || path.length > DOC_PATH_MAX) {
    return undefined;
  }
  const parts = path.split("/").map(safeSegment);
  return parts.every((part) => part !== undefined) ? parts.join("/") : undefined;
};

/** The nonce of one capture request: the same shape `shot.js` accepts. */
export const SHOT_NONCE_RE = /^[A-Za-z0-9_-]{16,64}$/u;
