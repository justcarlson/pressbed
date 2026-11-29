#!/usr/bin/env node
/**
 * `pressbed-server`: the Pressbed HTTP server. Run `node packages/server/src/main.ts [flags]`, or
 * `node packages/server/src/main.ts healthcheck` for a probe of `/readyz`.
 */
import { NodeRuntime } from "@effect/platform-node";
import { Cause, Effect, Exit, Logger } from "effect";
import { main } from "./cli.ts";

// Zero free-text logs: the only output is the wide-event JSON that `Audit` writes.
const program = main(process.argv.slice(2)).pipe(Effect.provide(Logger.layer([])));

NodeRuntime.runMain(program, {
  disableErrorReporting: true,
  // A clean SIGTERM or SIGINT interrupts the server: both listeners and SQLite close first, exit 0.
  teardown: (exit, onExit) => {
    if (Exit.isSuccess(exit)) {
      // oxlint-disable-next-line executor/no-redundant-primitive-cast -- `main` always returns a number
      onExit(exit.value as number);
    } else {
      onExit(Cause.hasInterruptsOnly(exit.cause) ? 0 : 1);
    }
  },
});
