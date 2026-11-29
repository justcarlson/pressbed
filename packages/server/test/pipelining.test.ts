/** One request per socket: a pipelined request never starts another handler. */
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import type { AddressInfo } from "node:net";
import { limitToOneRequestPerSocket } from "../src/http/server.ts";

const REQUEST = "GET /x HTTP/1.1\r\nHost: x\r\n\r\n";

/** Send `count` pipelined requests in one write; resolve with everything the server sends back. */
const pipeline = (port: number, count: number): Effect.Effect<string> =>
  Effect.callback((resume) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    let text = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      text += chunk;
    });
    socket.on("close", () => resume(Effect.succeed(text)));
    socket.on("error", () => socket.destroy());
    socket.write(REQUEST.repeat(count));
    // Node keeps the socket open for the client; read the replies for a moment, then hang up.
    const timer = setTimeout(() => socket.destroy(), 400);
    return Effect.sync(() => {
      clearTimeout(timer);
      socket.destroy();
    });
  });

const statuses = (text: string): ReadonlyArray<string> => text.match(/HTTP\/1\.1 \d+/g) ?? [];

describe("limitToOneRequestPerSocket", () => {
  it.effect("never runs the handler for a pipelined request", () =>
    Effect.gen(function* () {
      let handled = 0;
      const server = createServer((_request, response) => {
        handled += 1;
        // Slow reply: a pipelined request would start while this one is still running.
        setTimeout(() => response.end("ok"), 100);
      });
      limitToOneRequestPerSocket(server);
      yield* Effect.callback<void>((resume) => {
        server.listen(0, "127.0.0.1", () => resume(Effect.void));
      });
      const { port } = server.address() as AddressInfo;
      const reply = yield* pipeline(port, 5).pipe(
        Effect.ensuring(
          Effect.callback<void>((resume) => {
            server.close(() => resume(Effect.void));
          }),
        ),
      );
      assert.strictEqual(handled, 1);
      assert.deepStrictEqual(statuses(reply), ["HTTP/1.1 200", ...Array(4).fill("HTTP/1.1 503")]);
      assert.include(reply.toLowerCase(), "connection: close");
    }),
  );
});
