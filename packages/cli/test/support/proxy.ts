/**
 * Local servers for the proxy tests: a target (plain or TLS), a forward and CONNECT proxy that can
 * require Basic auth, refuse or hang, and a helper that scopes the proxy environment variables.
 * The target host name `pressbed.test` never resolves: only the proxy knows where it lives.
 */
import { Effect } from "effect";
import type { Scope } from "effect";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer as createSecureServer } from "node:https";
import { connect as netConnect, createServer as createNetServer } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { tempDir } from "../../../server/test/support/harness.ts";

export const HOST = "pressbed.test";

export interface Pki {
  readonly key: string;
  readonly cert: string;
  readonly certFile: string;
}

/** A throwaway self-signed certificate for `pressbed.test` and 127.0.0.1, trusted while the scope is open. */
export const pki: Effect.Effect<Pki, never, Scope.Scope> = Effect.gen(function* () {
  const dir = yield* tempDir;
  const keyFile = join(dir, "key.pem");
  const certFile = join(dir, "cert.pem");
  const original = getCACertificates("default");
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      execFileSync(
        "openssl",
        "req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2"
          .split(" ")
          .concat(["-keyout", keyFile, "-out", certFile, "-subj", `/CN=${HOST}`])
          .concat(["-addext", `subjectAltName=DNS:${HOST},IP:127.0.0.1`]),
        { stdio: "ignore" },
      );
      setDefaultCACertificates([...original, readFileSync(certFile, "utf8")]);
    }),
    () => Effect.sync(() => setDefaultCACertificates(original)),
  );
  return { key: readFileSync(keyFile, "utf8"), cert: readFileSync(certFile, "utf8"), certFile };
});

/** Listen on a free port. Tunnelled sockets leave the server's own list, so `extra` closes them. */
const listen = (
  server: Server,
  extra: () => void = () => undefined,
): Effect.Effect<number, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.callback<number>((resume) => {
      server.listen(0, "127.0.0.1", () =>
        resume(Effect.succeed((server.address() as AddressInfo).port)),
      );
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
        server.closeAllConnections();
        extra();
      }),
  );

export const PAYLOAD = Buffer.from(Array.from({ length: 300_000 }, (_, index) => index % 251));
export const sha256 = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");

export interface Seen {
  readonly method: string;
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
  readonly length: number;
  readonly sha256: string;
}

export interface Target {
  readonly port: number;
  readonly seen: Array<Seen>;
  /** The SNI name of each TLS connection, `undefined` when the client sent none. */
  readonly sni: Array<string | undefined>;
}

/** Answers `/file` with `PAYLOAD`, and any other path with a JSON summary of what it received. */
export const startTarget = (secure: Pki | undefined): Effect.Effect<Target, never, Scope.Scope> =>
  Effect.gen(function* () {
    const seen: Array<Seen> = [];
    const sni: Array<string | undefined> = [];
    const handle = (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Array<Buffer> = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const entry: Seen = {
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
          length: body.length,
          sha256: sha256(body),
        };
        seen.push(entry);
        if (req.url === "/file") {
          res.writeHead(200, { "Content-Length": PAYLOAD.length });
          res.end(PAYLOAD);
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({ method: entry.method, length: entry.length, sha256: entry.sha256 }),
        );
      });
    };
    const server =
      secure === undefined
        ? createServer(handle)
        : createSecureServer({ key: secure.key, cert: secure.cert }, handle);
    server.on("secureConnection", (socket: { readonly servername?: string | false }) =>
      sni.push(socket.servername === false ? undefined : socket.servername),
    );
    const port = yield* listen(server);
    return { port, seen, sni };
  });

export interface ProxyOptions {
  /** Serve the proxy itself over TLS. */
  readonly secure?: Pki;
  /** The `Proxy-Authorization` value to require. Anything else gets a 407. */
  readonly auth?: string;
  /** Answer every CONNECT and forwarded request with this status. */
  readonly refuse?: number;
  /** Accept the CONNECT and never answer. */
  readonly hang?: boolean;
}

export interface ProxyServer {
  readonly port: number;
  /** The authority of each CONNECT. */
  readonly connects: Array<string>;
  /** The request line and headers of each forwarded plain request. */
  readonly forwards: Array<{ readonly url: string; readonly headers: IncomingHttpHeaders }>;
  /** The headers of each CONNECT. */
  readonly connectHeaders: Array<IncomingHttpHeaders>;
  readonly openSockets: () => number;
}

const status = (code: number): string =>
  `HTTP/1.1 ${code} Proxy Answer\r\nContent-Length: 0\r\n\r\n`;

/** A forward proxy that sends every target to 127.0.0.1 on the port the client asked for. */
export const startProxy = (
  options: ProxyOptions = {},
): Effect.Effect<ProxyServer, never, Scope.Scope> =>
  Effect.gen(function* () {
    const connects: Array<string> = [];
    const connectHeaders: Array<IncomingHttpHeaders> = [];
    const forwards: Array<{ url: string; headers: IncomingHttpHeaders }> = [];
    const sockets = new Set<Socket>();
    const allowed = (headers: IncomingHttpHeaders): boolean =>
      options.auth === undefined || headers["proxy-authorization"] === options.auth;
    const server =
      options.secure === undefined
        ? createServer()
        : createSecureServer({ key: options.secure.key, cert: options.secure.cert });
    server.on("connection", (socket: Socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    server.on("request", (req: IncomingMessage, res: ServerResponse) => {
      forwards.push({ url: req.url ?? "", headers: req.headers });
      const refused = !allowed(req.headers) ? 407 : options.refuse;
      if (refused !== undefined) {
        res.writeHead(refused, { "Content-Length": 0 });
        res.end();
        return;
      }
      const target = new URL(req.url ?? "");
      const { "proxy-authorization": _auth, ...headers } = req.headers;
      const upstream = httpRequest(
        {
          host: "127.0.0.1",
          port: Number(target.port),
          path: `${target.pathname}${target.search}`,
          method: req.method,
          headers,
        },
        (answer) => {
          res.writeHead(answer.statusCode ?? 502, answer.headers);
          answer.pipe(res);
        },
      );
      req.pipe(upstream);
    });
    server.on("connect", (req: IncomingMessage, socket: Socket) => {
      connects.push(req.url ?? "");
      connectHeaders.push(req.headers);
      socket.on("end", () => socket.destroy());
      const refused = !allowed(req.headers) ? 407 : options.refuse;
      if (refused !== undefined) {
        socket.end(status(refused));
        return;
      }
      if (options.hang === true) return;
      const upstream = netConnect(Number((req.url ?? "").split(":").pop()), "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
      upstream.on("error", () => socket.destroy());
      upstream.on("close", () => {
        socket.end();
        socket.resume();
      });
      socket.on("error", () => upstream.destroy());
      socket.on("close", () => upstream.destroy());
    });
    const port = yield* listen(server, () => {
      for (const socket of sockets) socket.destroy();
    });
    return { port, connects, forwards, connectHeaders, openSockets: () => sockets.size };
  });

/** A local port that nothing listens on. */
export const closedPort: Effect.Effect<number> = Effect.callback<number>((resume) => {
  const probe = createNetServer();
  probe.listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as AddressInfo;
    probe.close(() => resume(Effect.succeed(port)));
  });
});

/** Poll until `done` holds, for up to two seconds. */
export const settle = (done: () => boolean): Effect.Effect<boolean> =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 100; tries += 1) {
      if (done()) return true;
      yield* Effect.sleep("20 millis");
    }
    return done();
  });

const PROXY_NAMES = [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "NO_PROXY",
  "no_proxy",
  "ALL_PROXY",
  "all_proxy",
];

/** Set the proxy variables for the scope, and clear the ones that are not given. */
export const proxyEnv = (vars: {
  readonly http?: string;
  readonly https?: string;
  readonly no?: string;
}): Effect.Effect<void, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const saved = PROXY_NAMES.map((name) => [name, process.env[name]] as const);
      for (const name of PROXY_NAMES) delete process.env[name];
      for (const [name, value] of [
        ["HTTP_PROXY", vars.http],
        ["HTTPS_PROXY", vars.https],
        ["NO_PROXY", vars.no],
      ] as const) {
        if (value === undefined) continue;
        process.env[name] = value;
        process.env[name.toLowerCase()] = value;
      }
      return saved;
    }),
    (saved) =>
      Effect.sync(() => {
        for (const [name, value] of saved) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }),
  ).pipe(Effect.asVoid);

const CHILD = join(import.meta.dirname, "proxy-child.ts");

/** Run one `send` in a fresh Node that has `NODE_USE_ENV_PROXY=1`, so its own env proxy is live. */
export const sendInNode = (
  url: string,
  env: Readonly<Record<string, string>>,
): Effect.Effect<string> =>
  Effect.callback<string>((resume) => {
    const child = spawn(process.execPath, [CHILD, url], {
      env: { PATH: process.env["PATH"] ?? "", NODE_USE_ENV_PROXY: "1", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out: Array<Buffer> = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => out.push(chunk));
    child.on("close", () => resume(Effect.succeed(Buffer.concat(out).toString("utf8").trim())));
    return Effect.sync(() => child.kill("SIGKILL"));
  });
