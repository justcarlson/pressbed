import { assert, describe, it } from "@effect/vitest";
import { createEffectActor, send, setupEffect, waitFor } from "@xstate/effect";
import { Effect } from "effect";
import { createActor, createMachine } from "xstate";

import { ActorWatch, watchActor } from "../src/index.ts";
import type { ActorEvent, WatchableActor } from "../src/index.ts";

const gateMachine = setupEffect({}).createMachine({
  initial: "waiting",
  states: {
    waiting: { on: { GO: { target: "done" } } },
    done: { type: "final" },
  },
});

/** An ActorWatch that records what it sees and unsubscribes when its scope closes. */
const recorder = (seen: Array<string>, closed: Array<string>) =>
  ActorWatch.of({
    watch: (machine, actor) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          seen.push(`watch:${machine}:${actor.getSnapshot().status}`);
          return actor.inspect((event: ActorEvent) => {
            seen.push(`event:${event.type}`);
          });
        }),
        (subscription) =>
          Effect.sync(() => {
            subscription.unsubscribe();
            closed.push(machine);
          }),
      ).pipe(Effect.asVoid),
  });

describe("ActorWatch", () => {
  it.effect("is a no-op by default", () =>
    Effect.gen(function* defaultWatch() {
      const actor = yield* createEffectActor(gateMachine);

      yield* watchActor("gate", actor);
      yield* send(actor, { type: "GO" });
      const snapshot = yield* waitFor(actor, (state) => state.matches("done"), {
        timeout: "1 second",
      });

      assert.strictEqual(snapshot.status, "done");
    }).pipe(Effect.scoped),
  );

  it.effect("observes a real @xstate/effect machine through watchActor", () =>
    Effect.gen(function* effectActor() {
      const seen: Array<string> = [];
      const closed: Array<string> = [];

      yield* Effect.gen(function* observed() {
        const actor = yield* createEffectActor(gateMachine);

        yield* watchActor("gate", actor);
        assert.isString(actor.sessionId);

        yield* send(actor, { type: "GO" });
        yield* waitFor(actor, (state) => state.matches("done"), { timeout: "1 second" });
      }).pipe(Effect.provideService(ActorWatch, recorder(seen, closed)), Effect.scoped);

      assert.strictEqual(seen[0], "watch:gate:active");
      assert.include(seen, "event:@xstate.transition");
      assert.deepStrictEqual(closed, ["gate"]);
    }),
  );

  it.effect("observes a plain xstate actor through an inspect adapter", () =>
    Effect.gen(function* plainActor() {
      const seen: Array<string> = [];
      const closed: Array<string> = [];
      const machine = createMachine({
        initial: "waiting",
        states: { waiting: { on: { GO: { target: "done" } } }, done: { type: "final" } },
      });
      const actor = createActor(machine);
      const watchable: WatchableActor = {
        sessionId: actor.sessionId,
        getSnapshot: () => actor.getSnapshot(),
        inspect: (observer) => actor.system.inspect(observer),
      };

      yield* Effect.gen(function* observed() {
        yield* watchActor("plain-gate", watchable);
        actor.start();
        actor.send({ type: "GO" });
      }).pipe(Effect.provideService(ActorWatch, recorder(seen, closed)), Effect.scoped);

      assert.strictEqual(actor.getSnapshot().status, "done");
      assert.isTrue(seen.some((entry) => entry.startsWith("event:@xstate.")));
      assert.deepStrictEqual(closed, ["plain-gate"]);
    }),
  );
});
