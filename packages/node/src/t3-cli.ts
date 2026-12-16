/* oxlint-disable executor/no-instanceof-tagged-error,executor/no-json-parse,executor/no-try-catch-or-throw -- process boundary: it spawns the t3 binary and parses its output; failures become typed T3 failures */
/**
 * `T3CliAdapter`: the fallback that drives the `t3` command line instead of the HTTP MCP server.
 *
 * It runs the binary that `resolveT3Bin` found, by absolute path, with an argv array and no shell.
 * Every launch says `--runtime-mode approval-required`. The prompt goes in on stdin, never in argv.
 * A send first reads the thread back and refuses any mode but `approval-required`.
 */
import { Effect } from "effect";
import { runBinary, type ResolvedBinary } from "./t3-binary.ts";
import { RUNTIME_MODE, T3Error, type T3Adapter, type T3Thread } from "./t3-adapter.ts";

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
  try {
    const parsed: unknown = JSON.parse(text.slice(Math.max(0, text.indexOf("{"))));
    const nested = isRecord(parsed) && isRecord(parsed["thread"]) ? parsed["thread"] : parsed;
    if (!isRecord(nested)) return { threadId: fallbackId, runtimeMode: "", status: "" };
    return {
      threadId: str(nested["threadId"]) ?? str(nested["id"]) ?? fallbackId,
      runtimeMode: str(nested["runtimeMode"]) ?? "",
      status: str(nested["status"]) ?? "",
    };
  } catch {
    return { threadId: fallbackId, runtimeMode: "", status: "" };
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
    run(["thread", "read", threadId, "--json"]).pipe(
      Effect.map((out) => parseThread(out, threadId)),
    );

  return {
    launchIdle: ({ title, clientRequestId }) =>
      run([
        "thread",
        "launch",
        "--title",
        title,
        "--runtime-mode",
        RUNTIME_MODE,
        "--client-request-id",
        clientRequestId,
        "--json",
      ]).pipe(
        Effect.flatMap((out) => {
          const launched = parseThread(out, "");
          return launched.threadId === ""
            ? Effect.fail(new T3Error({ kind: "tool", message: "t3 returned no thread id" }))
            : read(launched.threadId).pipe(
                Effect.map((seen) => ({
                  threadId: launched.threadId,
                  runtimeMode: seen.runtimeMode,
                })),
              );
        }),
      ),
    readThread: read,
    send: ({ threadId, prompt, clientRequestId }) =>
      read(threadId).pipe(
        Effect.flatMap((seen) =>
          seen.runtimeMode === RUNTIME_MODE
            ? run(
                [
                  "thread",
                  "send",
                  threadId,
                  "--mode",
                  "auto",
                  "--client-request-id",
                  clientRequestId,
                  "--message-stdin",
                  "--json",
                ],
                prompt,
              ).pipe(Effect.asVoid)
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
