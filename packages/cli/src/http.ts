/**
 * One HTTP exchange over `node:http` or `node:https`. It never follows a redirect, never throws
 * on an HTTP status and keeps the network failure apart from a server answer.
 */
import { Effect } from "effect";
import { createWriteStream } from "node:fs";
import { request as httpRequest } from "node:http";
import type { ClientRequest, IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { createHash } from "node:crypto";
import { isIP } from "node:net";
import type { Readable } from "node:stream";
import { connect as tlsConnect } from "node:tls";
import { NetError, USER_AGENT } from "./base.ts";
import { proxyFor } from "./proxy.ts";
import type { Proxy } from "./proxy.ts";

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

interface Opening {
  readonly target: URL;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly onResponse: (response: IncomingMessage) => void;
  readonly onFail: (message: string) => void;
  /** Called once with the request, which may be after a proxy tunnel is up. Writes the body. */
  readonly feed: (call: ClientRequest) => void;
}

const requestFor = (url: URL) => (url.protocol === "https:" ? httpsRequest : httpRequest);

const unbracket = (host: string): string =>
  host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;

const defaultPort = (url: URL): string =>
  url.port !== "" ? url.port : url.protocol === "https:" ? "443" : "80";

const toProxy = (proxy: Proxy) => ({
  host: unbracket(proxy.url.hostname),
  port: Number(defaultPort(proxy.url)),
});

const authHeader = (proxy: Proxy): Record<string, string> =>
  proxy.authorization === undefined ? {} : { "Proxy-Authorization": proxy.authorization };

/**
 * Start one request. It goes direct, or through the proxy that the environment names: an `http:`
 * target is sent to the proxy with its full URL, an `https:` target through a CONNECT tunnel. The
 * default agent is never used, so `NODE_USE_ENV_PROXY` cannot proxy a request a second time. The
 * returned `destroy` closes the tunnel, its socket and the request.
 */
const openRequest = (job: Opening): { readonly destroy: () => void } => {
  const doomed: Array<{ readonly destroy: () => unknown }> = [];
  let destroyed = false;
  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    for (const item of doomed) item.destroy();
  };
  const fail = (message: string) => {
    destroy();
    job.onFail(message);
  };
  const onResponse = (response: IncomingMessage) => {
    response.once("close", destroy);
    job.onResponse(response);
  };
  const track = (call: ClientRequest): ClientRequest => {
    doomed.push(call);
    call.setTimeout(job.timeoutMs, () => fail("request timed out"));
    call.on("error", (problem) => fail(problem.message));
    job.feed(call);
    return call;
  };
  const { target, method, headers } = job;
  const proxy = proxyFor(target);
  if (proxy === undefined) {
    track(requestFor(target)(target, { method, headers, agent: false }, onResponse));
  } else if (target.protocol === "http:") {
    track(
      requestFor(proxy.url)(
        {
          ...toProxy(proxy),
          method,
          path: target.href,
          headers: { ...headers, Host: target.host, ...authHeader(proxy) },
          agent: false,
        },
        onResponse,
      ),
    );
  } else {
    const authority = `${target.hostname}:${defaultPort(target)}`;
    const tunnel = requestFor(proxy.url)({
      ...toProxy(proxy),
      method: "CONNECT",
      path: authority,
      headers: { Host: authority, ...authHeader(proxy) },
      agent: false,
    });
    doomed.push(tunnel);
    tunnel.setTimeout(job.timeoutMs, () => fail("request timed out"));
    tunnel.on("error", (problem) => fail(problem.message));
    tunnel.on("connect", (answer, socket) => {
      if (destroyed) {
        socket.destroy();
        return;
      }
      doomed.push(socket);
      socket.setTimeout(0);
      if (answer.statusCode !== 200) {
        fail(`proxy refused the tunnel (HTTP ${answer.statusCode ?? 0})`);
        return;
      }
      const host = unbracket(target.hostname);
      const secure = tlsConnect({
        socket,
        host,
        ...(isIP(host) === 0 ? { servername: host } : {}),
      });
      doomed.push(secure);
      // Start the request after the handshake. Node refuses a socket that already holds unread
      // bytes and reports "socket hang up", and on a busy host the server's answer to the first
      // handshake message can arrive before the request takes the socket.
      secure.setTimeout(job.timeoutMs, () => fail("request timed out"));
      const handshakeFailed = (problem: Error) => fail(problem.message);
      secure.once("error", handshakeFailed);
      secure.once("secureConnect", () => {
        secure.off("error", handshakeFailed);
        if (destroyed) return;
        track(
          httpsRequest(target, { method, headers, createConnection: () => secure }, onResponse),
        );
      });
    });
    tunnel.end();
  }
  return { destroy };
};

export const send = (req: HttpRequest): Effect.Effect<HttpResult, NetError> =>
  Effect.callback<HttpResult, NetError>((resume) => {
    const body = req.body === undefined ? undefined : Buffer.from(req.body, "utf8");
    const limit = req.maxBytes ?? MAX_BODY;
    let closeRequest = () => {};
    let streamFailed = false;
    const stop = () => {
      req.stream?.destroy();
      closeRequest();
    };
    const fail = (message: string) => {
      req.stream?.destroy();
      resume(Effect.fail(new NetError({ message })));
    };
    if (req.stream !== undefined) {
      req.stream.on("error", (problem) => {
        streamFailed = true;
        closeRequest();
        resume(Effect.fail(new NetError({ message: problem.message })));
      });
    }
    const handle = openRequest({
      target: new URL(req.url),
      method: req.method ?? "GET",
      headers: {
        "User-Agent": USER_AGENT,
        ...(body === undefined ? {} : { "Content-Length": String(body.length) }),
        ...req.headers,
      },
      timeoutMs: req.timeoutMs ?? 20_000,
      onFail: fail,
      onResponse: (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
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
        response.on("error", () => fail("response failed"));
      },
      feed: (call) => {
        if (req.stream === undefined) {
          call.end(body);
        } else if (streamFailed || req.stream.destroyed) {
          call.destroy();
        } else {
          req.stream.pipe(call);
        }
      },
    });
    closeRequest = handle.destroy;
    return Effect.sync(stop);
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
    const fail = (message: string) => resume(Effect.fail(new NetError({ message })));
    const handle = openRequest({
      target: new URL(url),
      method: "GET",
      headers: { "User-Agent": USER_AGENT, ...headers },
      timeoutMs,
      onFail: fail,
      onResponse: (response) => {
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
          response.on("error", () => fail("response failed"));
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
          fail("download failed");
        });
        response.on("aborted", () => {
          sink.destroy();
          fail("download was cut short");
        });
        sink.on("error", (problem) => {
          handle.destroy();
          fail(problem.message);
        });
        sink.on("finish", () =>
          resume(
            Effect.succeed({ status, headers: flat, sha256: hash.digest("hex"), size, text: "" }),
          ),
        );
        response.pipe(sink);
      },
      feed: (call) => call.end(),
    });
    return Effect.sync(handle.destroy);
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
