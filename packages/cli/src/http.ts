/**
 * One HTTP exchange over `node:http` or `node:https`. It never follows a redirect, never throws
 * on an HTTP status and keeps the network failure apart from a server answer.
 */
import { Effect } from "effect";
import { createWriteStream } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createHash } from "node:crypto";
import type { Readable } from "node:stream";
import { NetError, USER_AGENT } from "./base.ts";

export interface HttpResult {
  readonly status: number;
  /** Header names are lower-case. A repeated header is joined with ", ". */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Buffer;
}

export interface HttpRequest {
  readonly url: string;
  readonly method?: string | undefined;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  /** A body that is piped to the server. The caller sets Content-Length. */
  readonly stream?: Readable;
  readonly timeoutMs?: number;
  /** Stop reading after this many bytes. */
  readonly maxBytes?: number;
}

const MAX_BODY = 64 * 1024 * 1024;

export const send = (req: HttpRequest): Effect.Effect<HttpResult, NetError> =>
  Effect.callback<HttpResult, NetError>((resume) => {
    const url = new URL(req.url);
    const open = url.protocol === "https:" ? httpsRequest : httpRequest;
    const body = req.body === undefined ? undefined : Buffer.from(req.body, "utf8");
    const call = open(
      url,
      {
        method: req.method ?? "GET",
        headers: {
          "User-Agent": USER_AGENT,
          ...(body === undefined ? {} : { "Content-Length": String(body.length) }),
          ...req.headers,
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        const limit = req.maxBytes ?? MAX_BODY;
        response.on("data", (chunk: Buffer) => {
          if (size >= limit) return;
          chunks.push(chunk);
          size += chunk.length;
          if (size >= limit) response.destroy();
        });
        const done = () => {
          const headers: Record<string, string> = {};
          for (const [name, value] of Object.entries(response.headers))
            headers[name] = Array.isArray(value) ? value.join(", ") : (value ?? "");
          resume(
            Effect.succeed({
              status: response.statusCode ?? 0,
              headers,
              body: Buffer.concat(chunks).subarray(0, limit),
            }),
          );
        };
        response.on("end", done);
        response.on("close", done);
        response.on("error", () =>
          resume(Effect.fail(new NetError({ message: "response failed" }))),
        );
      },
    );
    call.setTimeout(req.timeoutMs ?? 20_000, () => {
      call.destroy();
      resume(Effect.fail(new NetError({ message: "request timed out" })));
    });
    call.on("error", (problem) => resume(Effect.fail(new NetError({ message: problem.message }))));
    if (req.stream === undefined) {
      call.end(body);
    } else {
      req.stream.on("error", () => call.destroy());
      req.stream.pipe(call);
    }
    return Effect.sync(() => call.destroy());
  });

export interface Downloaded {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  /** The SHA-256 of the saved bytes. Empty when the server did not answer 200. */
  readonly sha256: string;
  readonly size: number;
  /** The start of an error body, for a status other than 200. */
  readonly text: string;
}

/**
 * GET one URL and save a 200 body to `file`, hashing it as it goes. Another status keeps no file;
 * its first 8 KiB come back as text.
 */
export const download = (
  url: string,
  headers: Readonly<Record<string, string>>,
  file: string,
  timeoutMs = 60_000,
): Effect.Effect<Downloaded, NetError> =>
  Effect.callback<Downloaded, NetError>((resume) => {
    const target = new URL(url);
    const open = target.protocol === "https:" ? httpsRequest : httpRequest;
    const call = open(
      target,
      { method: "GET", headers: { "User-Agent": USER_AGENT, ...headers } },
      (response) => {
        const flat: Record<string, string> = {};
        for (const [name, value] of Object.entries(response.headers))
          flat[name] = Array.isArray(value) ? value.join(", ") : (value ?? "");
        const status = response.statusCode ?? 0;
        if (status !== 200) {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () =>
            resume(
              Effect.succeed({
                status,
                headers: flat,
                sha256: "",
                size: 0,
                text: Buffer.concat(chunks).subarray(0, 8192).toString("utf8"),
              }),
            ),
          );
          response.on("error", () =>
            resume(Effect.fail(new NetError({ message: "response failed" }))),
          );
          return;
        }
        const hash = createHash("sha256");
        const sink = createWriteStream(file, { flags: "wx", mode: 0o644 });
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          hash.update(chunk);
          size += chunk.length;
        });
        response.on("error", () => {
          sink.destroy();
          resume(Effect.fail(new NetError({ message: "download failed" })));
        });
        response.on("aborted", () => {
          sink.destroy();
          resume(Effect.fail(new NetError({ message: "download was cut short" })));
        });
        sink.on("error", (problem) => {
          call.destroy();
          resume(Effect.fail(new NetError({ message: problem.message })));
        });
        sink.on("finish", () =>
          resume(
            Effect.succeed({ status, headers: flat, sha256: hash.digest("hex"), size, text: "" }),
          ),
        );
        response.pipe(sink);
      },
    );
    call.setTimeout(timeoutMs, () => {
      call.destroy();
      resume(Effect.fail(new NetError({ message: "request timed out" })));
    });
    call.on("error", (problem) => resume(Effect.fail(new NetError({ message: problem.message }))));
    call.end();
    return Effect.sync(() => call.destroy());
  });

export interface JsonRequest {
  readonly method?: string | undefined;
  /** A bearer token. An empty one sends no Authorization header. */
  readonly token?: string | undefined;
  readonly payload?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly maxBytes?: number;
}

/** One JSON call to the Pressbed API. */
export const sendJson = (url: string, req: JsonRequest = {}): Effect.Effect<HttpResult, NetError> =>
  send({
    url,
    method: req.method ?? "GET",
    headers: {
      "Content-Type": "application/json",
      ...(req.token === undefined || req.token === ""
        ? {}
        : { Authorization: `Bearer ${req.token}` }),
      ...req.headers,
    },
    ...(req.payload === undefined ? {} : { body: JSON.stringify(req.payload) }),
    ...(req.timeoutMs === undefined ? {} : { timeoutMs: req.timeoutMs }),
    ...(req.maxBytes === undefined ? {} : { maxBytes: req.maxBytes }),
  });

/** The body as UTF-8 text. */
export const bodyText = (result: HttpResult): string => result.body.toString("utf8");
