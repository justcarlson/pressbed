/**
 * `PreviewScheduler`: the gallery side of the live preview. It keeps one `PreviewFrameMachine` per
 * card and one pool for all of them, so no more than four frames are alive at once.
 *
 * The live flag is off at the start. While it is off no card has a machine in a frame state, so the
 * page holds zero iframes. Turning it off again blanks every frame and empties the queue.
 */
import { createEffectActor, send, type EffectActor } from "@xstate/effect";
import { Effect, Exit, Predicate, Scope } from "effect";

import {
  makePreviewFrameMachine,
  type FrameContext,
  type PreviewCard,
  type PreviewHost,
  type PreviewPool,
} from "./machine.ts";

interface Entry {
  readonly actor: EffectActor<ReturnType<typeof makePreviewFrameMachine>>;
  readonly scope: Scope.Closeable;
}

type FrameEvent = Parameters<EffectActor<ReturnType<typeof makePreviewFrameMachine>>["send"]>[0];

export interface PreviewScheduler {
  /** The live flag. It is off until this is called with `true`. */
  readonly setEnabled: (value: boolean) => Effect.Effect<void>;
  /** The page is hidden or visible again (`visibilitychange`). */
  readonly setPageVisible: (value: boolean) => Effect.Effect<void>;
  readonly show: (card: PreviewCard) => Effect.Effect<void>;
  readonly hide: (cardId: string) => Effect.Effect<void>;
  /** The page of the frame loaded. */
  readonly loaded: (cardId: string) => Effect.Effect<void>;
  /** The focus moved into the frame. */
  readonly stolen: (cardId: string) => Effect.Effect<void>;
  readonly preempt: (cardId: string) => Effect.Effect<void>;
  /** The card is gone: its frame and its machine end. */
  readonly destroy: (cardId: string) => Effect.Effect<void>;
  /** The state of the frame of `cardId`, and how many focus thefts were undone. */
  readonly inspect: (
    cardId: string,
  ) => Effect.Effect<{ state: string; context: FrameContext } | undefined>;
}

/** `engaged.active` for a nested state value. */
const stateName = (value: unknown): string => {
  if (Predicate.isString(value)) {
    return value;
  }
  const first = Predicate.isObject(value) ? Object.entries(value)[0] : undefined;
  return first === undefined ? "" : `${first[0]}.${stateName(first[1])}`;
};

export const makePreviewScheduler = (
  pool: PreviewPool,
  host: PreviewHost,
): Effect.Effect<PreviewScheduler, never, Scope.Scope> =>
  Effect.gen(function* () {
    const machine = makePreviewFrameMachine(pool, host);
    const frames = new Map<string, Entry>();
    const wanted = new Map<string, PreviewCard>();
    const flags = { enabled: false, visible: true };

    const ensure = Effect.fnUntraced(function* (card: PreviewCard) {
      const known = frames.get(card.cardId);
      if (known !== undefined) {
        return known;
      }
      const scope = yield* Scope.make();
      const actor = yield* createEffectActor(machine, { input: { card } }).pipe(
        Effect.provideService(Scope.Scope, scope),
      );
      const entry: Entry = { actor, scope };
      frames.set(card.cardId, entry);
      yield* send(actor, { type: "SET_ENABLED", value: true });
      return entry;
    });

    const drop = Effect.fnUntraced(function* (cardId: string) {
      const entry = frames.get(cardId);
      if (entry !== undefined) {
        frames.delete(cardId);
        yield* send(entry.actor, { type: "DESTROY" });
        yield* Scope.close(entry.scope, Exit.void);
      }
    });

    const emit = (cardId: string, event: FrameEvent) => {
      const entry = frames.get(cardId);
      return entry === undefined ? Effect.void : send(entry.actor, event);
    };

    yield* Effect.addFinalizer(() => Effect.forEach([...frames.keys()], drop, { discard: true }));

    return {
      setEnabled: (value) =>
        Effect.gen(function* () {
          flags.enabled = value;
          if (!value) {
            yield* Effect.forEach(
              [...frames.values()],
              (entry) => send(entry.actor, { type: "SET_ENABLED", value: false }),
              { discard: true },
            );
            return;
          }
          yield* Effect.forEach(
            [...wanted.values()],
            (card) =>
              Effect.gen(function* () {
                const entry = yield* ensure(card);
                yield* send(entry.actor, { type: "SET_ENABLED", value: true });
                if (flags.visible) {
                  yield* send(entry.actor, { type: "SHOW" });
                }
              }),
            { discard: true },
          );
        }),
      setPageVisible: (value) =>
        Effect.gen(function* () {
          flags.visible = value;
          if (value && flags.enabled) {
            // A card shown while the page was hidden has no machine yet: make it now.
            yield* Effect.forEach(
              [...wanted.values()],
              (card) =>
                Effect.gen(function* () {
                  const entry = yield* ensure(card);
                  yield* send(entry.actor, { type: "SHOW" });
                }),
              { discard: true },
            );
            return;
          }
          if (!value) {
            yield* Effect.forEach([...frames.keys()], (cardId) => emit(cardId, { type: "HIDE" }), {
              discard: true,
            });
          }
        }),
      show: (card) =>
        Effect.gen(function* () {
          wanted.set(card.cardId, card);
          if (flags.enabled && flags.visible) {
            const entry = yield* ensure(card);
            yield* send(entry.actor, { type: "SHOW" });
          }
        }),
      hide: (cardId) =>
        Effect.suspend(() => {
          wanted.delete(cardId);
          return emit(cardId, { type: "HIDE" });
        }),
      loaded: (cardId) => emit(cardId, { type: "LOADED" }),
      stolen: (cardId) => emit(cardId, { type: "STOLEN" }),
      preempt: (cardId) => emit(cardId, { type: "PREEMPT" }),
      destroy: (cardId) =>
        Effect.suspend(() => {
          wanted.delete(cardId);
          return drop(cardId);
        }),
      inspect: (cardId) =>
        Effect.sync(() => {
          const entry = frames.get(cardId);
          if (entry === undefined) {
            return undefined;
          }
          const snapshot = entry.actor.getSnapshot();
          return { state: stateName(snapshot.value), context: snapshot.context };
        }),
    } satisfies PreviewScheduler;
  });
