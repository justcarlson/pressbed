/**
 * Path rules for a static export.
 *
 * A path in an export is relative, uses `/`, and never leaves the export root. The private prefixes
 * hold review state, chat history, per-user notes and server snapshots: none of them may ship.
 */

/** Folders that the server writes for itself. An export never carries them. */
export const PRIVATE_PREFIXES = ["_comments/", "_chats/", "_snapshot/", "_/", "users/"] as const;

/** Names the export writes itself. A source file may not use them. */
export const RESERVED_NAMES = ["reader.html", "_headers"] as const;

// oxlint-disable-next-line eslint/no-control-regex -- refusing control characters in a path is the point.
const CONTROL = /[\u0000-\u001f\u007f]/u;

/** A clean relative path, or `undefined` when the path is absolute, climbs out, or has odd bytes. */
export const safePath = (path: string): string | undefined => {
  if (path.length === 0 || path.length > 1024) return undefined;
  if (path.startsWith("/") || path.includes("\\") || CONTROL.test(path)) return undefined;
  const parts = path.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return undefined;
  return parts.join("/");
};

/**
 * True when any segment is `.git`, in any letter case. A checkout treats such a segment as
 * repository control data (config, hooks), so no export may carry or write one.
 */
export const hasGitSegment = (path: string): boolean =>
  path.split("/").some((part) => part.toLowerCase() === ".git");

/** True for a path that belongs to the server or to one user, not to the published artifact. */
export const isPrivatePath = (path: string): boolean =>
  PRIVATE_PREFIXES.some((prefix) => path.startsWith(prefix)) ||
  path === "_comments" ||
  hasGitSegment(path);

/**
 * A document path is private when its first segment starts with `_` or is `users`: the same rule as
 * the artifact-docs store.
 */
export const isPrivateDoc = (path: string): boolean => {
  const first = path.split("/")[0] ?? "";
  return first.startsWith("_") || first === "users";
};

const SCHEME = /^[a-z][a-z0-9+.-]*:/iu;

/**
 * Resolve `reference` as found in the file at `from`. Returns the export path it names, or
 * `undefined` for a URL with a scheme, a protocol-relative URL, an empty reference, or one that
 * climbs out of the root. The query and fragment drop away.
 */
export const resolveRef = (from: string, reference: string): string | undefined => {
  const trimmed = reference.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith("//")) return undefined;
  if (SCHEME.test(trimmed)) return undefined;
  const bare = (trimmed.split(/[?#]/u)[0] ?? "").replaceAll("%2e", ".").replaceAll("%2E", ".");
  const base = bare.startsWith("/") ? [] : from.split("/").slice(0, -1);
  const out: Array<string> = [...base];
  for (const part of bare.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (out.length === 0) return undefined;
      out.pop();
    } else {
      out.push(part);
    }
  }
  return safePath(out.join("/"));
};
