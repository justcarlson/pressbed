/**
 * Black-box support: a real `main.ts` child process on loopback ports, and a raw HTTP client that
 * sends the path exactly as given (no URL normalisation), with repeated headers allowed.
 */
import { Context, Effect, Layer, Schema } from "effect";
import type { Scope } from "effect";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { tempDir } from "./harness.ts";

export class StartError extends Schema.TaggedError<StartError>()("StartError", {
  message: Schema.String,
}) {}

export const MAIN = join(import.meta.dirname, "..", "..", "src", "main.ts");
export const TOKEN = "contract-token-0123456789";

export interface Running {
  readonly child: ChildProcess;
  readonly port: number;
  readonly proxyPort: number;
  /** A free port the site listener binds when the flags use `{sitePort}`. */
  readonly sitePort: number;
  readonly dir: string;
}

export class Server extends Context.Service<Server, Running>()("pressbed/test/Server") {}

export interface StartOptions {
  readonly dataDir?: string | undefined;
  /** Extra flags. `{dir}` in a value becomes the temp folder. */
  readonly args?: ReadonlyArray<string>;
  /** Files to write under the temp folder before the start, by relative path. */
  readonly files?: Readonly<Record<string, string>>;
  /** Extra environment variables for the server process. */
  readonly env?: Readonly<Record<string, string>>;
}

/**
 * `count` distinct free ports. Every probe stays open until all of them are bound, so the OS cannot
 * hand the same port out twice.
 */
const freePorts = async (count: number): Promise<ReadonlyArray<number>> => {
  const probes = Array.from({ length: count }, () => createServer());
  const ports = await Promise.all(
    probes.map(
      (probe) =>
        new Promise<number>((resolve) => {
          probe.listen(0, "127.0.0.1", () => {
            const address = probe.address();
            resolve(typeof address === "object" && address !== null ? address.port : 0);
          });
        }),
    ),
  );
  await Promise.all(probes.map((probe) => new Promise((resolve) => probe.close(resolve))));
  return ports;
};

/** Start `main.ts` on two loopback ports, wait for the banner, and stop it with the scope. */
export const startServer = (
  options: StartOptions = {},
): Effect.Effect<Running, StartError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const dir = yield* tempDir;
      writeFileSync(join(dir, "token"), `${TOKEN}\n`);
      for (const [name, body] of Object.entries(options.files ?? {})) {
        mkdirSync(dirname(join(dir, name)), { recursive: true });
        writeFileSync(join(dir, name), body);
      }
      // `sitePort` is reserved for a test that turns the site listener on with `{sitePort}` in its flags.
      const [port = 0, proxyPort = 0, sitePort = 0] = yield* Effect.promise(() => freePorts(3));
      const child = spawn(
        process.execPath,
        [
          MAIN,
          "--port",
          String(port),
          "--proxy-host",
          "127.0.0.1",
          "--proxy-port",
          String(proxyPort),
          "--data-dir",
          options.dataDir ?? join(dir, "data"),
          "--token-file",
          join(dir, "token"),
          "--upload-ip-limit",
          "100000",
          "--upload-key-limit",
          "100000",
          ...(options.args ?? []).map((arg) =>
            arg.replaceAll("{dir}", dir).replaceAll("{sitePort}", String(sitePort)),
          ),
        ],
        { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...options.env } },
      );
      let out = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        out += chunk.toString();
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        out += chunk.toString();
      });
      yield* Effect.callback<void, StartError>((resume) => {
        const timer = setInterval(() => {
          if (out.includes("proxy backend listening")) {
            clearInterval(timer);
            resume(Effect.void);
          }
        }, 20);
        child.once("exit", () => {
          clearInterval(timer);
          resume(Effect.fail(new StartError({ message: `server exited early: ${out}` })));
        });
        return Effect.sync(() => clearInterval(timer));
      });
      return { child, port, proxyPort, sitePort, dir };
    }).pipe(
      // `freePorts` frees the port before the child binds it, so another test file can take it first.
      Effect.retry({
        times: 4,
        // oxlint-disable-next-line executor/no-unknown-error-message -- `error` is the typed StartError
        while: (error) => error.message.includes("EADDRINUSE"),
      }),
    ),
    (running) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            // A test that already stopped the server has nothing left to wait for.
            if (running.child.exitCode !== null || running.child.signalCode !== null) {
              resolve();
              return;
            }
            running.child.once("exit", () => resolve());
            running.child.kill("SIGTERM");
          }),
      ),
  );

/** A layer that starts one server for every test under `it.layer`. */
export const serverLayer = (options: StartOptions = {}) =>
  Layer.effect(Server, startServer(options));

export interface Res {
  readonly status: number;
  /** Header values by lower-case name. Repeated headers are joined with ", ". */
  readonly headers: Readonly<Record<string, string>>;
  readonly bytes: Uint8Array;
  readonly text: string;
}

export interface Req {
  readonly method?: string;
  /** A JSON body. */
  readonly json?: unknown;
  /** A raw body. */
  readonly body?: string;
  /** A binary body. */
  readonly bytes?: Uint8Array;
  /** A bearer token. Defaults to the bootstrap token. Pass `null` to send none. */
  readonly token?: string | null;
  readonly headers?: Readonly<Record<string, string | ReadonlyArray<string>>>;
  readonly accept?: string;
  /** Send to the proxy listener instead of the direct one. */
  readonly proxy?: boolean;
  /** Send to the site listener. */
  readonly site?: boolean;
}

/** Send one request. The path goes on the wire unchanged. */
export const send = (server: Running, path: string, req: Req = {}): Effect.Effect<Res> =>
  Effect.callback((resume) => {
    const token = req.token === undefined ? TOKEN : req.token;
    const payload = req.bytes ?? (req.json === undefined ? req.body : JSON.stringify(req.json));
    const headers: Record<string, string | Array<string>> = {
      Accept: req.accept ?? "application/json",
      Connection: "close",
    };
    if (token !== null) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    if (req.json !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (payload !== undefined) {
      headers["Content-Length"] = String(Buffer.byteLength(payload));
    }
    for (const [name, value] of Object.entries(req.headers ?? {})) {
      headers[name] = typeof value === "string" ? value : [...value];
    }
    const outgoing = httpRequest(
      {
        host: "127.0.0.1",
        port:
          req.site === true ? server.sitePort : req.proxy === true ? server.proxyPort : server.port,
        path,
        method: req.method ?? (payload === undefined ? "GET" : "POST"),
        headers,
      },
      (incoming) => {
        const chunks: Array<Buffer> = [];
        incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
        incoming.on("end", () => {
          const bytes = Buffer.concat(chunks);
          const flat: Record<string, string> = {};
          for (const [name, value] of Object.entries(incoming.headers)) {
            flat[name] = Array.isArray(value) ? value.join(", ") : (value ?? "");
          }
          resume(
            Effect.succeed({
              status: incoming.statusCode ?? 0,
              headers: flat,
              bytes,
              text: bytes.toString("utf8"),
            }),
          );
        });
      },
    );
    outgoing.on("error", () =>
      resume(Effect.succeed({ status: 0, headers: {}, bytes: new Uint8Array(), text: "" })),
    );
    outgoing.end(payload);
    return Effect.sync(() => outgoing.destroy());
  });

const JsonRecord = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Any));
const decodeJson = Schema.decodeUnknownSync(JsonRecord);

export interface ApiRes {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  // oxlint-disable-next-line typescript/no-explicit-any -- the tests read many shapes
  readonly body: Record<string, any>;
}

/** Send a request and decode the JSON reply. A non-JSON reply gives an empty body. */
export const api = (server: Running, path: string, req: Req = {}): Effect.Effect<ApiRes> =>
  Effect.map(send(server, path, req), (res) => ({
    status: res.status,
    headers: res.headers,
    body: res.text.startsWith("{") ? decodeJson(res.text) : {},
  }));

/** Every Set-Cookie value is flattened into `headers`; read the first cookie pair back. */
export const firstCookie = (res: Res): string =>
  (res.headers["set-cookie"] ?? "").split(";")[0] ?? "";

/**
 * The CSRF token of a page. A form page carries it in a hidden input. The hydrated management
 * pages keep it in the `#pb-state` JSON, because their account menu is closed in the server HTML.
 */
export const csrfOf = (page: string): string =>
  /name="csrf" value="([^"]+)"/u.exec(page)?.[1] ?? /"csrf":"([^"]+)"/u.exec(page)?.[1] ?? "";

export interface Stream {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly text: () => string;
  readonly ended: () => boolean;
  readonly close: () => void;
}

interface OpenOptions {
  readonly headers?: Readonly<Record<string, string>>;
  readonly proxy?: boolean;
  readonly token?: string | null;
}

export const openEventStream = (
  server: Running,
  path: string,
  options: OpenOptions = {},
): Effect.Effect<Stream, StartError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.callback<Stream, StartError>((resume) => {
      const token = options.token === undefined ? TOKEN : options.token;
      const headers: Record<string, string> = {
        Accept: "text/event-stream",
        ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
        ...options.headers,
      };
      const outgoing = httpRequest(
        {
          host: "127.0.0.1",
          port: options.proxy === true ? server.proxyPort : server.port,
          path,
          headers,
        },
        (incoming) => {
          let text = "";
          let done = false;
          incoming.setEncoding("utf8");
          incoming.on("data", (chunk: string) => {
            text += chunk;
          });
          incoming.on("end", () => {
            done = true;
          });
          incoming.on("close", () => {
            done = true;
          });
          const flat: Record<string, string> = {};
          for (const [name, value] of Object.entries(incoming.headers)) {
            flat[name] = Array.isArray(value) ? value.join(", ") : (value ?? "");
          }
          resume(
            Effect.succeed({
              status: incoming.statusCode ?? 0,
              headers: flat,
              text: () => text,
              ended: () => done,
              close: () => outgoing.destroy(),
            }),
          );
        },
      );
      outgoing.on("error", () => resume(Effect.fail(new StartError({ message: "stream failed" }))));
      outgoing.end();
    }),
    (stream) => Effect.sync(stream.close),
  );

export const until = (check: () => boolean, millis = 8000): Effect.Effect<boolean> =>
  Effect.promise(async () => {
    const end = Date.now() + millis;
    while (Date.now() < end) {
      if (check()) {
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return check();
  });
