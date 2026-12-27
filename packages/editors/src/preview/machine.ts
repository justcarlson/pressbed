/**
 * `PreviewFrameMachine`: the life of the live preview frame of one gallery card.
 *
 *   off -> idle -> engaged{ queued -> loading -> settling{guarding <-> restoring} -> active <-> held } -> idle
 *
 * - `off`: the live flag is off. The card has no frame and cannot ask for one.
 * - `queued`: the card is in view and waits for one of the four slots.
 * - `loading`: the slot is taken and the frame is mounted, but its page has not loaded.
 * - `settling`: the page loaded. For 250 ms no other frame mounts, and a focus theft is undone.
 * - `active`: the card is in view and shows its page.
 * - `held`: the card left the view. The frame stays 4000 ms, so a quick scroll back is free.
 *
 * The slot is a permit of one shared semaphore, so the pool never has more than four frames. The
 * permit belongs to the `engaged` state: the effect that holds it ends when the machine leaves
 * `engaged`, for any reason, and its last step blanks the frame. So the frame is always blank
 * before the slot is free, and a cancel at any moment leaks nothing.
 */
import { createEffectLogic } from "@xstate/effect";
import { Effect, Semaphore } from "effect";
import { createMachine, types } from "xstate";

import { PREVIEW_CONCURRENCY, PREVIEW_FOCUS_GUARD_MS, PREVIEW_HOLD_MS } from "./frame.ts";

/** The settling frames each hold one gate permit; a mount takes all of them, so it waits for them. */
const GATE_PERMITS = 1024;

/** The card whose frame this is. */
export interface PreviewCard {
  readonly cardId: string;
  /** A same-origin `/s/...` address. */
  readonly url: string;
}

/** The two semaphores that every frame of one gallery shares. */
export interface PreviewPool {
  readonly permits: Semaphore.Semaphore;
  readonly gate: Semaphore.Semaphore;
}

export const makePreviewPool = (concurrency: number = PREVIEW_CONCURRENCY) =>
  Effect.gen(function* () {
    const permits = yield* Semaphore.make(concurrency);
    const gate = yield* Semaphore.make(GATE_PERMITS);
    return { permits, gate } satisfies PreviewPool;
  });

/** What the machine asks of the page. Each call is idempotent. */
export interface PreviewHost {
  /**
   * Make the iframe of `card`. The page reports its load with `LOADED`. It answers `false` when
   * there is no frame to wait for (the address is refused, or the card has no container).
   */
  readonly mount: (card: PreviewCard) => Effect.Effect<boolean>;
  /** Set the frame to `about:blank` and take it out. */
  readonly blank: (cardId: string) => Effect.Effect<void>;
  /** Give the focus back to the page element that had it before the frame loaded. */
  readonly restoreFocus: (cardId: string) => Effect.Effect<void>;
}

interface FrameInput {
  readonly card: PreviewCard;
}

export interface FrameContext {
  readonly card: PreviewCard;
  /** How many focus thefts the machine undid. */
  readonly steals: number;
}

interface SlotInput {
  readonly card: PreviewCard;
  readonly parent: { readonly send: (event: { type: "GRANTED" | "PREEMPT" }) => void };
}

const idle = "#previewFrame.idle";
const off = "#previewFrame.off";

export const makePreviewFrameMachine = (pool: PreviewPool, host: PreviewHost) => {
  /** The slot: a permit, a mount behind the gate, and then it stays until it is interrupted. */
  const slotActor = createEffectLogic<void, never, SlotInput, never>({
    id: "slotActor",
    effect: ({ input }) =>
      pool.permits.withPermits(1)(
        Effect.gen(function* () {
          const mounted = yield* pool.gate.withPermits(GATE_PERMITS)(
            Effect.uninterruptible(
              host.mount(input.card).pipe(
                Effect.tap((ok) =>
                  ok
                    ? Effect.sync(() => {
                        input.parent.send({ type: "GRANTED" });
                      })
                    : Effect.void,
                ),
              ),
            ),
          );
          // No frame, no load to wait for: return so `onDone` frees the slot without a racing PREEMPT.
          if (!mounted) {
            return;
          }
          return yield* Effect.never;
        }).pipe(Effect.ensuring(host.blank(input.card.cardId))),
      ),
  });
  /** A settling frame holds one gate permit, so no other frame mounts until it is active. */
  const gateActor = createEffectLogic<never, never, undefined, never>({
    id: "gateActor",
    effect: () => pool.gate.withPermits(1)(Effect.never),
  });
  const restoreActor = createEffectLogic<void, never, PreviewCard, never>({
    id: "restoreActor",
    effect: ({ input }) => host.restoreFocus(input.cardId),
  });

  return createMachine({
    id: "previewFrame",
    schemas: {
      input: types<FrameInput>(),
      context: types<FrameContext>(),
      events: {
        SET_ENABLED: types<{ value: boolean }>(),
        /** The card is in view. */
        SHOW: types<{}>(),
        /** The card left the view, or the page was hidden. */
        HIDE: types<{}>(),
        GRANTED: types<{}>(),
        /** The page in the frame fired `load`. */
        LOADED: types<{}>(),
        /** The focus moved into the frame, or to the body, while it was loading. */
        STOLEN: types<{}>(),
        /** Take the slot away now. */
        PREEMPT: types<{}>(),
        /** The card is gone. */
        DESTROY: types<{}>(),
      },
    },
    context: ({ input }) => ({ card: input.card, steals: 0 }),
    initial: "off",
    on: {
      SET_ENABLED: ({ event }) => (event.value ? undefined : { target: off }),
      DESTROY: { target: off },
    },
    states: {
      off: {
        on: { SET_ENABLED: ({ event }) => (event.value ? { target: idle } : undefined) },
      },
      idle: {
        on: { SHOW: { target: "engaged" } },
      },
      engaged: {
        initial: "queued",
        invoke: {
          id: "slot",
          src: slotActor,
          input: ({ context, self }) => ({ card: context.card, parent: self }),
          onDone: { target: idle },
        },
        on: { PREEMPT: { target: idle } },
        states: {
          queued: {
            on: {
              GRANTED: { target: "loading" },
              HIDE: { target: idle },
            },
          },
          loading: {
            on: {
              LOADED: { target: "settling" },
              HIDE: { target: idle },
            },
          },
          settling: {
            initial: "guarding",
            invoke: { id: "gate", src: gateActor, input: undefined },
            on: { HIDE: { target: "held" } },
            states: {
              guarding: {
                timeout: PREVIEW_FOCUS_GUARD_MS,
                onTimeout: { target: "#previewFrame.engaged.active" },
                on: {
                  STOLEN: ({ context }) => ({
                    target: "restoring",
                    context: { steals: context.steals + 1 },
                  }),
                },
              },
              restoring: {
                invoke: {
                  id: "restore",
                  src: restoreActor,
                  input: ({ context }) => context.card,
                  onDone: { target: "guarding" },
                },
              },
            },
          },
          active: {
            on: { HIDE: { target: "held" } },
          },
          held: {
            timeout: PREVIEW_HOLD_MS,
            onTimeout: { target: idle },
            on: { SHOW: { target: "active" } },
          },
        },
      },
    },
  });
};

export type PreviewFrameMachine = ReturnType<typeof makePreviewFrameMachine>;
