/**
 * The optional expiry sweep timer for internet links (`PRESSBED_PUBLIC_SWEEP_INTERVAL`).
 *
 * Every tick runs the same sweep job as the admin route. A tick skips while the write fence is
 * on, and a failure of one tick (a Cloudflare error, a defect) is logged and never stops the
 * timer. Each tick writes one structured JSON line to stderr and never a token or a share URL.
 */
import { Effect, Predicate } from "effect";
import type { WriteFence } from "./context.ts";
import type { RevokeOutcome } from "./public-share-contract.ts";

export type SweepTick =
  | { readonly outcome: "started"; readonly jobId: string }
  | { readonly outcome: "skipped"; readonly reason: "read_only" }
  | { readonly outcome: "refused"; readonly code: string; readonly status: number }
  | { readonly outcome: "failed" };

export interface SweepScheduler {
  readonly intervalMs: number;
  readonly fence: Pick<WriteFence, "isReadOnly">;
  readonly sweep: Effect.Effect<RevokeOutcome>;
  /** Receives one structured record per tick. */
  readonly log: (record: Readonly<Record<string, unknown>>) => Effect.Effect<void>;
}

/** One tick. Never fails: every error and defect becomes a `failed` tick. */
export const sweepTick = (scheduler: SweepScheduler): Effect.Effect<SweepTick> =>
  Effect.gen(function* () {
    if (yield* scheduler.fence.isReadOnly) {
      return { outcome: "skipped", reason: "read_only" } satisfies SweepTick;
    }
    const result = yield* scheduler.sweep;
    return Predicate.isTagged(result, "Started")
      ? ({ outcome: "started", jobId: result.jobId } satisfies SweepTick)
      : ({ outcome: "refused", code: result.code, status: result.status } satisfies SweepTick);
  }).pipe(
    Effect.catchCause(() => Effect.succeed({ outcome: "failed" } satisfies SweepTick)),
    Effect.tap((tick) =>
      scheduler.log({
        event: "public_share_sweep",
        intervalMs: scheduler.intervalMs,
        ...tick,
      }),
    ),
  );

/** Tick, then sleep, forever. Interrupt the fiber (close its scope) to stop it. */
export const sweepLoop = (scheduler: SweepScheduler): Effect.Effect<never> =>
  Effect.forever(
    Effect.sleep(scheduler.intervalMs).pipe(Effect.andThen(sweepTick(scheduler)), Effect.asVoid),
  );

export const stderrLog = (record: Readonly<Record<string, unknown>>): Effect.Effect<void> =>
  Effect.sync(() => {
    process.stderr.write(`${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`);
  });
