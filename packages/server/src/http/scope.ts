/**
 * The route guard of an API key scope. It fails closed: a scope that this table does not name
 * may do nothing.
 *
 * - `rw`: the owner API, except the ingest routes.
 * - `ro`: reads of drafts, files and artifacts, the identity route, the dry-run upload check,
 *   and `/mcp`. `/mcp` takes the key in and runs each tool as a request of its own, so a `ro`
 *   key reaches a write tool and this table refuses the write.
 * - `worker`: the ingest routes and nothing else.
 * - `node`: an agent machine. It reads its identity, capabilities, events and artifacts, sends
 *   a heartbeat, reports a comment's or a chat's agent state, and asks for a turn token. It reads
 *   no draft, writes no document, and shares, deletes or ingests nothing.
 *
 * - `turn`: one agent turn on one draft, from a signed turn token (never a stored key). See
 *   `turnAllows`.
 *
 * `GET /api/ingest/status` is the one ingest route that the `ro`, `rw` and `worker` scopes may
 * read. A `node` key and an unknown scope may not.
 *
 * `apiIdentity` calls `scopeAllows` after the key checks out, so every route that reads a Bearer
 * key goes through one table. The browser sign-in is not in the table: it takes `rw` keys only.
 */

import { unquoteStrict } from "@pressbed/themes/pyurl";

const under = (path: string, prefix: string): boolean =>
  path === prefix || path.startsWith(`${prefix}/`);

const isRead = (method: string): boolean => method === "GET" || method === "HEAD";

const READ_PREFIXES = ["/api/drafts", "/api/a", "/api/v2", "/d", "/f"] as const;
const READ_PATHS = ["/api/me", "/api/whoami"] as const;

const roAllows = (method: string, path: string): boolean =>
  (isRead(method) &&
    (READ_PREFIXES.some((prefix) => under(path, prefix)) ||
      (READ_PATHS as ReadonlyArray<string>).includes(path))) ||
  (method === "POST" && (path === "/api/check" || path === "/mcp"));

const NODE_READ_PATHS = [
  "/api/me",
  "/api/whoami",
  "/api/capabilities",
  "/api/events",
  "/api/events/poll",
] as const;

/** `/api/a/<artifact>/<collection>/<id>/<action>` with exactly one id segment. */
const artifactActionPath = (path: string, collection: string, action: string): boolean => {
  const parts = path.split("/");
  return (
    parts.length === 7 &&
    parts[0] === "" &&
    parts[1] === "api" &&
    parts[2] === "a" &&
    parts[3] !== "" &&
    parts[4] === collection &&
    parts[5] !== "" &&
    parts[6] === action
  );
};

/** `/api/a/<artifact>/turn-token` */
const turnTokenPath = (path: string): boolean => {
  const parts = path.split("/");
  return (
    parts.length === 5 &&
    parts[0] === "" &&
    parts[1] === "api" &&
    parts[2] === "a" &&
    parts[3] !== "" &&
    parts[4] === "turn-token"
  );
};

const nodeAllows = (method: string, path: string): boolean =>
  (isRead(method) &&
    ((NODE_READ_PATHS as ReadonlyArray<string>).includes(path) || under(path, "/api/a"))) ||
  (method === "POST" &&
    (path === "/api/machines/heartbeat" ||
      turnTokenPath(path) ||
      artifactActionPath(path, "comments", "agent") ||
      artifactActionPath(path, "chat", "reply")));

/**
 * A turn token: one agent turn on one draft. The table lets it reach `/mcp` (whose tool list the
 * cartridge host narrows) and the artifact routes that those tools mirror. The cartridge host
 * still binds every call to the token's draft, so another draft is a 404 whatever this table says.
 * The table keeps out what no turn needs: the artifact list, create, patch and delete, the
 * checkpoint, the event streams, machines, keys, the turn-token route itself and every document
 * under a system prefix such as `_comments` or `_chats`.
 */
const turnAllows = (method: string, path: string): boolean => {
  if (method === "POST" && path === "/mcp") {
    return true;
  }
  const parts = path.split("/");
  if (parts[1] !== "api" || parts[2] !== "a" || parts[3] === undefined || parts[3] === "") {
    return false;
  }
  const [head, second, third, ...more] = parts.slice(4);
  const read = isRead(method);
  if (head === undefined) {
    return read;
  }
  if (head === "v") {
    return second === undefined && (read || method === "POST");
  }
  if (head === "f") {
    return read && second !== undefined;
  }
  if (head === "d") {
    if (second === undefined) {
      return read;
    }
    // A system document (`_comments/...`, `_chats/...`) has its own typed routes.
    if ((unquoteStrict(second) ?? "_").startsWith("_")) {
      return false;
    }
    return read || method === "PUT" || method === "PATCH";
  }
  if (head === "comments") {
    return second === undefined
      ? read
      : method === "POST" && more.length === 0 && (third === "reply" || third === "resolve");
  }
  if (head === "chat") {
    return method === "POST" && second !== undefined && third === "reply" && more.length === 0;
  }
  return false;
};

/**
 * A path the table can judge: it starts with a slash, has no empty or backslash segment, and every
 * segment decodes as strict UTF-8 into something that is not a dot-segment and holds no slash,
 * backslash or NUL. The route table matches the raw text, so a path that a later decode could turn
 * into another route (`..`, `%2e%2e`, `%2f`, `%5c`, `%00`, a bare `%`) is refused here.
 */
const wellFormed = (path: string): boolean =>
  path.startsWith("/") &&
  !path.includes("//") &&
  !path.includes("\\") &&
  path
    .split("/")
    .slice(1)
    .every((segment) => {
      // A `%` that does not start a two-digit escape passes through the decoder as a literal.
      if (/%(?![0-9a-fA-F]{2})/u.test(segment)) {
        return false;
      }
      const decoded = unquoteStrict(segment);
      return (
        decoded !== undefined &&
        decoded !== "." &&
        decoded !== ".." &&
        !decoded.includes("/") &&
        !decoded.includes("\\") &&
        !decoded.includes("\u0000")
      );
    });

/** True when a key of `scope` may make this request. An unknown scope may not. */
export const scopeAllows = (scope: string, method: string, path: string): boolean => {
  if (!wellFormed(path)) {
    return false;
  }
  if (scope === "node") {
    return nodeAllows(method, path);
  }
  if (scope === "turn") {
    return turnAllows(method, path);
  }
  const known = scope === "rw" || scope === "ro" || scope === "worker";
  if (known && isRead(method) && path === "/api/ingest/status") {
    return true;
  }
  const ingest = under(path, "/api/ingest");
  if (scope === "worker") {
    return ingest;
  }
  if (scope === "ro") {
    return roAllows(method, path);
  }
  if (scope === "rw") {
    return !ingest;
  }
  return false;
};

/** True when a key of this scope may start a web session. */
export const scopeMaySignIn = (scope: string | undefined): boolean =>
  scope === undefined || scope === "rw";
