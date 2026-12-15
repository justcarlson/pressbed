/** Run one `send` and print its outcome as one JSON line. Used by the proxy tests. */
import { Effect } from "effect";
import { send } from "../../src/http.ts";

const outcome = await Effect.runPromise(
  send({ url: process.argv[2] ?? "", timeoutMs: 5_000 }).pipe(
    Effect.match({
      onFailure: (problem) => ({ ok: false, message: problem.message }),
      onSuccess: (result) => ({
        ok: true,
        status: result.status,
        body: result.body.toString("utf8"),
      }),
    }),
  ),
);
console.log(JSON.stringify(outcome));
