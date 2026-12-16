/* oxlint-disable executor/no-instanceof-tagged-error,executor/no-json-parse,executor/no-try-catch-or-throw -- process boundary: it spawns the t3 binary and parses its output; failures become typed T3 failures */
/**
 * `T3CliAdapter`: the fallback that drives the `t3` command line instead of the HTTP MCP server.
 *
 * It runs the binary that `resolveT3Bin` found, by absolute path, with an argv array and no shell.
 * The prompt goes in on stdin, never in argv. A send first reads the thread back and refuses any
 * mode but `approval-required`. The `t3` command line has no way to start an idle thread in that
 * mode, so `launchIdle` fails as `unsupported`: use the HTTP adapter for a node that launches.
 */
import { Effect } from "effect";
import { runBinary, type ResolvedBinary } from "./t3-binary.ts";
import { countOf, RUNTIME_MODE, T3Error, type T3Adapter, type T3Thread } from "./t3-adapter.ts";

export interface T3CliOptions {
  readonly binary: ResolvedBinary;
  readonly childEnv: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const str = (value: unknown): string | undefined =>
  typeof value === "string" && value !== "" ? value : undefined;

const parseThread = (text: string, fallbackId: string): T3Thread => {
  const empty: T3Thread = {
    threadId: fallbackId,
    runtimeMode: "",
    status: "",
    pendingRequestCount: 0,
  };
  try {
    const parsed: unknown = JSON.parse(text.slice(Math.max(0, text.indexOf("{"))));
    const nested = isRecord(parsed) && isRecord(parsed["thread"]) ? parsed["thread"] : parsed;
    if (!isRecord(nested)) return empty;
    return {
      threadId: str(nested["threadId"]) ?? str(nested["id"]) ?? fallbackId,
      runtimeMode: str(nested["runtimeMode"]) ?? "",
      status: str(nested["status"]) ?? "",
      pendingRequestCount: countOf(nested["pendingRequestCount"]),
    };
  } catch {
    return empty;
  }
};

export const makeT3CliAdapter = (options: T3CliOptions): T3Adapter => {
  const timeoutMs = options.timeoutMs ?? 60_000;
  const run = (args: ReadonlyArray<string>, stdin?: string): Effect.Effect<string, T3Error> =>
    Effect.tryPromise({
      try: async () => {
        if (!options.binary.ok) {
          throw new T3Error({
            kind: "unsupported",
            message: `the T3 binary cannot be used (${options.binary.reason})`,
          });
        }
        const result = await runBinary(options.binary.bin, args, {
          timeoutMs,
          env: options.childEnv,
          ...(stdin === undefined ? {} : { stdin }),
        });
        if (result.timedOut) throw new T3Error({ kind: "timeout", message: "t3 did not finish" });
        if (result.code !== 0) throw new T3Error({ kind: "tool", message: "t3 failed" });
        return result.stdout;
      },
      catch: (thrown) =>
        thrown instanceof T3Error
          ? thrown
          : new T3Error({ kind: "tool", message: "t3 could not run" }),
    });

  const read = (threadId: string): Effect.Effect<T3Thread, T3Error> =>
    run(["thread", "show", threadId, "--messages", "0", "--json"]).pipe(
      Effect.map((out) => parseThread(out, threadId)),
    );

  return {
    launchIdle: () =>
      Effect.fail(
        new T3Error({
          kind: "unsupported",
          message: "the t3 command line cannot start an idle approval-required thread",
        }),
      ),
    readThread: read,
    send: ({ threadId, prompt }) =>
      read(threadId).pipe(
        Effect.flatMap((seen) =>
          seen.runtimeMode === RUNTIME_MODE
            ? // `-` reads the message from stdin, so the prompt never reaches argv.
              run(["thread", "send", threadId, "-", "--json"], prompt).pipe(Effect.asVoid)
            : Effect.fail(
                new T3Error({
                  kind: "runtime_mode_rejected",
                  message: "the thread is not in approval-required mode",
                }),
              ),
        ),
      ),
  };
};
