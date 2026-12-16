/* oxlint-disable executor/no-instanceof-tagged-error,executor/no-json-parse,executor/no-promise-client-surface,executor/no-try-catch-or-throw -- HTTP boundary: the client wraps fetch and maps every failure to PressbedFailure; its Promise surface is the runner's port */
/**
 * The node's HTTP client for Pressbed. It signs every call with the node key and calls only the
 * four typed endpoints a `node` key may post to, plus reads. The turn token it mints goes to the
 * token file and nowhere else.
 */
import { Data, Effect } from "effect";

export class PressbedError extends Data.TaggedError("PressbedError")<{
  readonly status: number;
  readonly message: string;
}> {}

export interface ArtifactInfo {
  readonly id: string;
  readonly title: string;
  readonly role: string;
}

export interface MintedToken {
  readonly token: string;
  /** Seconds since the epoch. */
  readonly expiresAt: number;
  readonly draftId: string;
  readonly threadId: string;
}

export interface PressbedClient {
  readonly baseUrl: string;
  readonly artifact: (ref: string) => Effect.Effect<ArtifactInfo, PressbedError>;
  readonly mintTurnToken: (
    ref: string,
    threadId: string,
    issuedAt?: number,
  ) => Effect.Effect<MintedToken, PressbedError>;
  readonly commentState: (
    ref: string,
    id: string,
    state: "delivered" | "failed",
  ) => Effect.Effect<void, PressbedError>;
  readonly chatReport: (
    ref: string,
    sid: string,
    body: {
      readonly thread?: string;
      readonly state?: "delivered" | "failed";
      readonly error?: string;
    },
  ) => Effect.Effect<void, PressbedError>;
  readonly heartbeat: (host: string) => Effect.Effect<void, PressbedError>;
  /** A GET of one JSON document, for the catch-up scan. */
  readonly getJson: (path: string) => Effect.Effect<unknown, PressbedError>;
  /** A raw request for the event stream and the poll. */
  readonly open: (
    pathAndQuery: string,
    headers?: Record<string, string>,
    signal?: AbortSignal,
  ) => Promise<Response>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const makePressbedClient = (
  baseUrl: string,
  key: string,
  doFetch: typeof fetch = fetch,
): PressbedClient => {
  const base = baseUrl.replace(/\/+$/u, "");
  const call = (
    method: "GET" | "POST",
    path: string,
    body?: unknown,
  ): Effect.Effect<unknown, PressbedError> =>
    Effect.tryPromise({
      try: async () => {
        const response = await doFetch(`${base}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${key}`,
            accept: "application/json",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(30_000),
        });
        const text = await response.text();
        if (!response.ok) {
          throw new PressbedError({
            status: response.status,
            message: `Pressbed answered ${response.status} for ${method} ${path.split("?")[0] ?? ""}`,
          });
        }
        try {
          return text === "" ? {} : (JSON.parse(text) as unknown);
        } catch {
          return {};
        }
      },
      catch: (thrown) =>
        thrown instanceof PressbedError
          ? thrown
          : new PressbedError({ status: 0, message: "Pressbed could not be reached" }),
    });
  const enc = encodeURIComponent;
  const bad = (what: string) =>
    new PressbedError({ status: 502, message: `${what} was malformed` });

  return {
    baseUrl: base,
    artifact: (ref) =>
      call("GET", `/api/a/${enc(ref)}`).pipe(
        Effect.flatMap((raw) => {
          const item = isRecord(raw) && isRecord(raw["artifact"]) ? raw["artifact"] : undefined;
          return item !== undefined &&
            typeof item["id"] === "string" &&
            typeof item["role"] === "string"
            ? Effect.succeed({
                id: item["id"],
                title: typeof item["title"] === "string" ? item["title"] : "",
                role: item["role"],
              })
            : Effect.fail(bad("the artifact record"));
        }),
      ),
    mintTurnToken: (ref, threadId, issuedAt) =>
      call("POST", `/api/a/${enc(ref)}/turn-token`, {
        threadId,
        ...(issuedAt === undefined ? {} : { issuedAt }),
      }).pipe(
        Effect.flatMap((raw) =>
          isRecord(raw) &&
          typeof raw["token"] === "string" &&
          typeof raw["expiresAt"] === "number" &&
          typeof raw["draftId"] === "string" &&
          typeof raw["threadId"] === "string"
            ? Effect.succeed({
                token: raw["token"],
                expiresAt: raw["expiresAt"],
                draftId: raw["draftId"],
                threadId: raw["threadId"],
              })
            : Effect.fail(bad("the turn token answer")),
        ),
      ),
    commentState: (ref, id, state) =>
      call("POST", `/api/a/${enc(ref)}/comments/${enc(id)}/agent`, { state }).pipe(Effect.asVoid),
    chatReport: (ref, sid, body) =>
      call("POST", `/api/a/${enc(ref)}/chat/${enc(sid)}/reply`, body).pipe(Effect.asVoid),
    getJson: (path) => call("GET", path),
    heartbeat: (host) => call("POST", "/api/machines/heartbeat", { host }).pipe(Effect.asVoid),
    open: (pathAndQuery, headers = {}, signal) =>
      doFetch(`${base}${pathAndQuery}`, {
        headers: { authorization: `Bearer ${key}`, ...headers },
        ...(signal === undefined ? {} : { signal }),
      }),
  };
};
