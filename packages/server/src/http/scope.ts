/**
 * The route guard of an API key scope.
 *
 * - `rw`: the owner API, except the ingest routes.
 * - `ro`: reads of drafts and files, the identity route, the dry-run upload check, and `/mcp`.
 *   `/mcp` takes the key in and runs each tool as a request of its own, so a `ro` key reaches
 *   a write tool and this table refuses the write.
 * - `worker`: the ingest routes and nothing else.
 *
 * `GET /api/ingest/status` is the one ingest route that every scope may read.
 *
 * `apiIdentity` calls `scopeAllows` after the key checks out, so every route that reads a Bearer
 * key goes through one table. The browser sign-in is not in the table: it takes `rw` keys only.
 */

const under = (path: string, prefix: string): boolean =>
  path === prefix || path.startsWith(`${prefix}/`);

const isRead = (method: string): boolean => method === "GET" || method === "HEAD";

const READ_PREFIXES = ["/api/drafts", "/d", "/f"] as const;
const READ_PATHS = ["/api/me", "/api/whoami"] as const;

const roAllows = (method: string, path: string): boolean =>
  (isRead(method) &&
    (READ_PREFIXES.some((prefix) => under(path, prefix)) ||
      (READ_PATHS as ReadonlyArray<string>).includes(path))) ||
  (method === "POST" && (path === "/api/check" || path === "/mcp"));

/** True when a key of `scope` may make this request. An unknown scope is treated as `rw`. */
export const scopeAllows = (scope: string, method: string, path: string): boolean => {
  if (isRead(method) && path === "/api/ingest/status") {
    return true;
  }
  const ingest = under(path, "/api/ingest");
  if (scope === "worker") {
    return ingest;
  }
  if (scope === "ro") {
    return roAllows(method, path);
  }
  return !ingest;
};

/** True when a key of this scope may start a web session. */
export const scopeMaySignIn = (scope: string | undefined): boolean =>
  scope === undefined || scope === "rw";
