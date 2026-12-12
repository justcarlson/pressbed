/**
 * The housekeeping timer for stored content: it trashes expired drafts, purges drafts that stayed in
 * the trash too long, drops stale upload sessions and removes blobs that nothing names. A tick waits
 * while the write fence is on, and one failed tick never stops the timer.
 */
import { Effect, Option } from "effect";
import type { SweepResult } from "../store/assets.ts";
import type { Shared } from "./context.ts";
import { stderrLog } from "./public-share-sweep.ts";
import { contentLimits } from "./routes/files.ts";

/** How long the timer sleeps between two ticks. */
export const CONTENT_SWEEP_INTERVAL_MS = 60_000;

/** One pass. Its expired drafts lose their internet links first. */
export const runContentSweep = (shared: Shared): Effect.Effect<SweepResult, never, never> =>
  shared.store
    .sweepExpiredAndBlobs(contentLimits(shared.config), (draftId) =>
      shared.publicShare === undefined ? Effect.void : shared.publicShare.revokeForDraft(draftId),
    )
    .pipe(Effect.catch(() => Effect.succeed({ expired: 0, purged: 0, blobs: 0, sessions: 0 })));

const contentSweepTick = (shared: Shared): Effect.Effect<void> =>
  Effect.gen(function* () {
    if (yield* shared.writeFence.isReadOnly) {
      return;
    }
    const done = yield* shared.writeFence.admit(runContentSweep(shared));
    if (Option.isSome(done) && Object.values(done.value).some((count) => count > 0)) {
      yield* stderrLog({ event: "content_sweep", ...done.value });
    }
  }).pipe(Effect.catchCause(() => stderrLog({ event: "content_sweep", outcome: "failed" })));

/** Tick, then sleep, forever. Close the scope to stop it. */
export const contentSweepLoop = (shared: Shared): Effect.Effect<never> =>
  Effect.forever(
    Effect.sleep(CONTENT_SWEEP_INTERVAL_MS).pipe(Effect.andThen(contentSweepTick(shared))),
  );
