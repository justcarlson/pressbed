/// <reference lib="dom" />
/**
 * The viewer's one door to the artifact routes. The shell page is same-origin with `/api`, so every
 * call carries the session cookie and the headers the mutation gate asks for. No path is ever built
 * from raw text: each segment goes through `encodeURIComponent`, and `.` or `..` is refused.
 */
import { Predicate } from "effect";
import { encodeFilePath, safeSegment } from "../protocol.ts";

export interface ApiReply {
  readonly status: number;
  readonly ok: boolean;
  /** The `ETag` header, quotes removed. */
  readonly etag: string | undefined;
  readonly body: unknown;
}

export interface ApiOptions {
  readonly ref: string;
  /** The session's CSRF token. A passive reader and a link reader have none. */
  readonly csrf?: string | undefined;
  /** For tests: the transport. It defaults to `window.fetch`. */
  readonly transport?: typeof window.fetch | undefined;
}

export interface RequestInitLite {
  readonly json?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly query?: Readonly<Record<string, string | number | undefined>>;
}

const NO_REPLY: ApiReply = { status: 0, ok: false, etag: undefined, body: undefined };

export const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  Predicate.isObject(value) && !Array.isArray(value);

/** A field of an unknown reply, or `undefined`. */
export const field = (value: unknown, name: string): unknown =>
  isRecord(value) ? value[name] : undefined;

export const textOf = (value: unknown): string | undefined =>
  Predicate.isString(value) ? value : undefined;

export const numberOf = (value: unknown): number | undefined =>
  Predicate.isNumber(value) && Number.isFinite(value) ? value : undefined;

/** The message of an error reply, or a plain fallback. */
export const messageOf = (reply: ApiReply): string => {
  const detail = textOf(field(reply.body, "error")) ?? textOf(field(reply.body, "message"));
  if (detail !== undefined && detail !== "") {
    return detail;
  }
  return reply.status === 0 ? "offline" : `failed (${reply.status})`;
};

export interface Api {
  readonly ref: string;
  readonly csrf: string | undefined;
  readonly request: (method: string, suffix: string, init?: RequestInitLite) => Promise<ApiReply>;
  readonly get: (suffix: string, init?: RequestInitLite) => Promise<ApiReply>;
  /** A plain `/api/...` path outside the artifact (machines, capabilities). */
  readonly root: (method: string, path: string, init?: RequestInitLite) => Promise<ApiReply>;
  /** `/<segment>/<segment>`, or `undefined` when a segment is empty, `.` or `..`. */
  readonly seg: (...segments: ReadonlyArray<string>) => string | undefined;
  /** `/f/<path>` or `/d/<path>` for a slash path, or `undefined` for a bad one. */
  readonly pathOf: (kind: "f" | "d", path: unknown) => string | undefined;
}

export const makeApi = (options: ApiOptions): Api => {
  const refPart = safeSegment(options.ref);
  const base = refPart === undefined ? undefined : `/api/a/${refPart}`;
  const transport = options.transport ?? ((...args) => window.fetch(...args));

  const send = (
    method: string,
    path: string,
    init: RequestInitLite | undefined,
  ): Promise<ApiReply> => {
    const query = Object.entries(init?.query ?? {})
      .filter((entry): entry is [string, string | number] => entry[1] !== undefined)
      .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
      .join("&");
    const headers: Record<string, string> = {
      Accept: "application/json",
      "X-Pressbed": "1",
      ...init?.headers,
    };
    if (options.csrf !== undefined && options.csrf !== "") {
      headers["X-CSRF-Token"] = options.csrf;
    }
    if (init?.json !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    return transport(query === "" ? path : `${path}?${query}`, {
      method,
      credentials: "same-origin",
      headers,
      ...(init?.json === undefined ? {} : { body: JSON.stringify(init.json) }),
    }).then(
      async (response): Promise<ApiReply> => {
        const body: unknown = await response.json().then(
          (value: unknown) => value,
          () => undefined,
        );
        const tag = response.headers.get("ETag");
        return {
          status: response.status,
          ok: response.ok,
          etag: tag === null ? undefined : tag.replace(/^W\//u, "").replaceAll('"', ""),
          body,
        };
      },
      () => NO_REPLY,
    );
  };

  const seg = (...segments: ReadonlyArray<string>): string | undefined => {
    const parts = segments.map(safeSegment);
    return parts.every((part) => part !== undefined) ? `/${parts.join("/")}` : undefined;
  };

  return {
    ref: options.ref,
    csrf: options.csrf,
    request: (method, suffix, init) =>
      base === undefined ? Promise.resolve(NO_REPLY) : send(method, `${base}${suffix}`, init),
    get: (suffix, init) =>
      base === undefined ? Promise.resolve(NO_REPLY) : send("GET", `${base}${suffix}`, init),
    root: (method, path, init) => send(method, path, init),
    seg,
    pathOf: (kind, path) => {
      const encoded = encodeFilePath(path);
      return encoded === undefined ? undefined : `/${kind}/${encoded}`;
    },
  };
};
