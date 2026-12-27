import { assert, describe, it } from "@effect/vitest";
import { Effect, Option, Predicate, Semaphore } from "effect";
import { TestClock } from "effect/testing";
import { transition, type EventFromLogic } from "xstate";
import { getShortestPaths } from "xstate/graph";

import {
  PREVIEW_CONCURRENCY,
  PREVIEW_FOCUS_GUARD_MS,
  PREVIEW_HOLD_MS,
  makePreviewFrameMachine,
  makePreviewPool,
  makePreviewScheduler,
  type PreviewHost,
} from "../src/preview/index.ts";

/** A host that only writes down what the machine asked for. */
const makeHost = (refused: ReadonlySet<string> = new Set()) => {
  const live = new Set<string>();
  const log: Array<string> = [];
  const state = { peak: 0 };
  const host: PreviewHost = {
    mount: (card) =>
      Effect.sync(() => {
        log.push(`mount:${card.cardId}`);
        if (refused.has(card.cardId)) {
          return false;
        }
        live.add(card.cardId);
        state.peak = Math.max(state.peak, live.size);
        return true;
      }),
    blank: (cardId) =>
      Effect.sync(() => {
        if (live.delete(cardId)) {
          log.push(`blank:${cardId}`);
        }
      }),
    restoreFocus: (cardId) =>
      Effect.sync(() => {
        log.push(`focus:${cardId}`);
      }),
  };
  return { host, live, log, state };
};

/** Let the actors and their effect fibres run; the Effect clock stays where the test put it. */
const pause = (ms: number) =>
  Effect.promise(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }),
  );
const tick = pause(25);
const advance = (millis: number) => TestClock.adjust(`${millis} millis`).pipe(Effect.andThen(tick));

/** Poll `check` on real wall time until it holds, or fail after `timeoutMs`. */
const waitUntil = (
  check: () => Effect.Effect<boolean>,
  what: string,
  timeoutMs = 2000,
): Effect.Effect<void> =>
  Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (yield* check()) {
        return;
      }
      if (Date.now() >= deadline) {
        assert.fail(`timed out waiting for ${what}`);
      }
      yield* pause(10);
    }
  });

const card = (index: number) => ({ cardId: `c${index}`, url: `/s/c${index}/` });

const harness = Effect.gen(function* () {
  const pool = yield* makePreviewPool();
  const world = makeHost();
  const scheduler = yield* makePreviewScheduler(pool, world.host);
  yield* scheduler.setEnabled(true);
  return { pool, scheduler, ...world };
});

const showAll = (count: number) =>
  Effect.gen(function* () {
    const h = yield* harness;
    for (let index = 1; index <= count; index += 1) {
      yield* h.scheduler.show(card(index));
    }
    yield* tick;
    return h;
  });

const stateOf = (
  h: { scheduler: { inspect: (id: string) => Effect.Effect<{ state: string } | undefined> } },
  id: string,
) => h.scheduler.inspect(id).pipe(Effect.map((frame) => frame?.state));

describe("PreviewScheduler", () => {
  it.effect(
    "holds zero frames while the live flag is off and blanks all of them when it goes off",
    () =>
      Effect.gen(function* () {
        const pool = yield* makePreviewPool();
        const world = makeHost();
        const scheduler = yield* makePreviewScheduler(pool, world.host);
        yield* scheduler.show(card(1));
        yield* scheduler.show(card(2));
        yield* tick;
        assert.strictEqual(world.live.size, 0);
        assert.isUndefined(yield* scheduler.inspect("c1"));

        yield* scheduler.setEnabled(true);
        yield* tick;
        assert.strictEqual(world.live.size, 2);

        yield* scheduler.setEnabled(false);
        yield* tick;
        assert.strictEqual(world.live.size, 0);
        yield* scheduler.show(card(3));
        yield* tick;
        assert.strictEqual(world.live.size, 0);
      }).pipe(Effect.scoped),
  );

  it.effect("never holds more than four frames and leaves the other cards in the queue", () =>
    Effect.gen(function* () {
      const h = yield* showAll(6);
      assert.strictEqual(PREVIEW_CONCURRENCY, 4);
      assert.deepStrictEqual([...h.live].sort(), ["c1", "c2", "c3", "c4"]);
      assert.strictEqual(yield* stateOf(h, "c5"), "engaged.queued");
      assert.strictEqual(yield* stateOf(h, "c6"), "engaged.queued");
      // A queued card that leaves the view never gets a frame.
      yield* h.scheduler.hide("c5");
      yield* h.scheduler.hide("c6");
      yield* h.scheduler.preempt("c1");
      yield* tick;
      assert.isFalse(h.log.includes("mount:c5"));
      assert.isFalse(h.log.includes("mount:c6"));
      assert.strictEqual(h.state.peak, 4);
    }).pipe(Effect.scoped),
  );

  it.effect("gives the slot back when the host cannot mount, so refused cards starve no one", () =>
    Effect.gen(function* () {
      const pool = yield* makePreviewPool();
      const world = makeHost(new Set(["c1", "c2", "c3", "c4"]));
      const scheduler = yield* makePreviewScheduler(pool, world.host);
      yield* scheduler.setEnabled(true);
      for (let index = 1; index <= 6; index += 1) {
        yield* scheduler.show(card(index));
      }
      const refusedIdle = Effect.gen(function* () {
        const states = yield* Effect.forEach(["c1", "c2", "c3", "c4"], (id) =>
          stateOf({ scheduler }, id),
        );
        return world.live.size === 2 && states.every((state) => state === "idle");
      });
      yield* waitUntil(() => refusedIdle, "refused cards to return to idle and c5/c6 to mount");
      // Four refused cards held no slot: the other two mounted.
      assert.deepStrictEqual([...world.live].sort(), ["c5", "c6"]);
      for (const id of ["c1", "c2", "c3", "c4"]) {
        assert.strictEqual((yield* scheduler.inspect(id))?.state, "idle");
      }
    }).pipe(Effect.scoped),
  );

  it.effect(
    "shows the cards that were shown while the page was hidden when it is visible again",
    () =>
      Effect.gen(function* () {
        const h = yield* harness;
        yield* h.scheduler.setPageVisible(false);
        yield* h.scheduler.show(card(1));
        yield* h.scheduler.show(card(2));
        yield* tick;
        assert.strictEqual(h.live.size, 0);

        yield* h.scheduler.setPageVisible(true);
        yield* tick;
        assert.deepStrictEqual([...h.live].sort(), ["c1", "c2"]);
        assert.strictEqual(yield* stateOf(h, "c1"), "engaged.loading");
      }).pipe(Effect.scoped),
  );

  it.effect("frees a slot 4000 ms after its card left the view, not before", () =>
    Effect.gen(function* () {
      const h = yield* showAll(5);
      yield* h.scheduler.loaded("c1");
      yield* advance(PREVIEW_FOCUS_GUARD_MS);
      assert.strictEqual(yield* stateOf(h, "c1"), "engaged.active");
      yield* h.scheduler.hide("c1");
      yield* tick;
      assert.strictEqual(yield* stateOf(h, "c1"), "engaged.held");

      yield* advance(PREVIEW_HOLD_MS - 1);
      assert.isTrue(h.live.has("c1"));
      assert.isFalse(h.live.has("c5"));

      yield* advance(1);
      yield* tick;
      assert.isFalse(h.live.has("c1"));
      assert.isTrue(h.live.has("c5"));
      // The old page is blank before the next page takes its slot.
      assert.isBelow(h.log.indexOf("blank:c1"), h.log.indexOf("mount:c5"));
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the frame, with no second mount, when the card returns during the hold", () =>
    Effect.gen(function* () {
      const h = yield* showAll(1);
      yield* h.scheduler.loaded("c1");
      yield* advance(PREVIEW_FOCUS_GUARD_MS);
      yield* h.scheduler.hide("c1");
      yield* advance(PREVIEW_HOLD_MS / 2);
      yield* h.scheduler.show(card(1));
      yield* advance(PREVIEW_HOLD_MS);
      assert.strictEqual(yield* stateOf(h, "c1"), "engaged.active");
      assert.deepStrictEqual(h.log, ["mount:c1"]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "mounts no other frame for 250 ms after a load: blocked at 249 ms, allowed at 250 ms",
    () =>
      Effect.gen(function* () {
        const h = yield* showAll(1);
        yield* h.scheduler.loaded("c1");
        yield* tick;
        yield* h.scheduler.show(card(2));
        yield* advance(PREVIEW_FOCUS_GUARD_MS - 1);
        assert.isFalse(h.live.has("c2"));
        yield* advance(1);
        assert.isTrue(h.live.has("c2"));
      }).pipe(Effect.scoped),
  );

  it.effect("undoes a focus theft once and keeps the guard until 250 ms after it", () =>
    Effect.gen(function* () {
      const h = yield* showAll(1);
      yield* h.scheduler.loaded("c1");
      yield* advance(100);
      yield* h.scheduler.stolen("c1");
      yield* tick;
      assert.deepStrictEqual(
        h.log.filter((entry) => entry.startsWith("focus:")),
        ["focus:c1"],
      );
      yield* h.scheduler.show(card(2));
      yield* advance(PREVIEW_FOCUS_GUARD_MS - 1);
      assert.isFalse(h.live.has("c2"));
      yield* advance(1);
      assert.isTrue(h.live.has("c2"));
      // The guard is over: a later focus move is not a theft.
      yield* h.scheduler.stolen("c1");
      yield* tick;
      assert.strictEqual(h.log.filter((entry) => entry.startsWith("focus:")).length, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("blanks the page of a preempted frame before the next page takes the slot", () =>
    Effect.gen(function* () {
      const h = yield* showAll(5);
      yield* h.scheduler.preempt("c2");
      yield* tick;
      assert.isFalse(h.live.has("c2"));
      assert.isTrue(h.live.has("c5"));
      assert.isBelow(h.log.indexOf("blank:c2"), h.log.indexOf("mount:c5"));
    }).pipe(Effect.scoped),
  );

  it.effect("leaks no permit when cards show, hide and go away in quick turns", () =>
    Effect.gen(function* () {
      const h = yield* harness;
      for (let round = 0; round < 12; round += 1) {
        for (let index = 1; index <= 7; index += 1) {
          yield* h.scheduler.show(card(index));
        }
        if (round % 3 === 0) {
          yield* tick;
        }
        for (let index = 1; index <= 7; index += 1) {
          yield* round % 2 === 0
            ? h.scheduler.hide(card(index).cardId)
            : h.scheduler.destroy(card(index).cardId);
        }
        yield* advance(PREVIEW_HOLD_MS);
      }
      yield* h.scheduler.setEnabled(false);
      yield* advance(PREVIEW_HOLD_MS);
      assert.strictEqual(h.live.size, 0);
      assert.isTrue(
        Option.isSome(
          yield* h.pool.permits.withPermitsIfAvailable(PREVIEW_CONCURRENCY)(Effect.void),
        ),
      );
      assert.isTrue(Option.isSome(yield* h.pool.gate.withPermitsIfAvailable(1024)(Effect.void)));
      assert.isAtMost(h.state.peak, PREVIEW_CONCURRENCY);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "holds the frames of a hidden page for 4000 ms and keeps them when the page returns",
    () =>
      Effect.gen(function* () {
        const h = yield* showAll(2);
        yield* h.scheduler.loaded("c1");
        yield* h.scheduler.loaded("c2");
        yield* advance(PREVIEW_FOCUS_GUARD_MS);
        yield* h.scheduler.setPageVisible(false);
        yield* advance(PREVIEW_HOLD_MS - 1);
        assert.strictEqual(h.live.size, 2);
        yield* h.scheduler.setPageVisible(true);
        yield* advance(PREVIEW_HOLD_MS);
        assert.strictEqual(yield* stateOf(h, "c1"), "engaged.active");
        assert.deepStrictEqual(h.log, ["mount:c1", "mount:c2"]);
        yield* h.scheduler.setPageVisible(false);
        yield* advance(PREVIEW_HOLD_MS);
        assert.strictEqual(h.live.size, 0);
      }).pipe(Effect.scoped),
  );
});

describe("PreviewFrameMachine graph", () => {
  const pool = {
    permits: Semaphore.makeUnsafe(PREVIEW_CONCURRENCY),
    gate: Semaphore.makeUnsafe(1024),
  };
  const machine = makePreviewFrameMachine(pool, makeHost().host);
  type Event = EventFromLogic<typeof machine>;
  type Snapshot = ReturnType<typeof machine.getInitialSnapshot>;

  const nameOf = (value: unknown): string => {
    if (Predicate.isString(value)) {
      return value;
    }
    const first = Predicate.isObject(value) ? Object.entries(value)[0] : undefined;
    return first === undefined ? "" : `${first[0]}.${nameOf(first[1])}`;
  };
  // oxlint-disable-next-line executor/no-double-cast -- The graph walk feeds the machine synthetic xstate.* events that its event union leaves out.
  const loose = (event: { type: string }) => event as unknown as Event;

  const eventsFor = (): ReadonlyArray<Event> => [
    loose({ type: "SET_ENABLED", value: true } as { type: string }),
    loose({ type: "SET_ENABLED", value: false } as { type: string }),
    ...["SHOW", "HIDE", "GRANTED", "LOADED", "STOLEN", "PREEMPT", "DESTROY"].map((type) =>
      loose({ type }),
    ),
    loose({ type: "xstate.timeout.state", stateId: "previewFrame.engaged.settling.guarding" } as {
      type: string;
    }),
    loose({ type: "xstate.timeout.state", stateId: "previewFrame.engaged.held" } as {
      type: string;
    }),
    loose({ type: "xstate.done.actor", actorId: "slot", output: undefined } as { type: string }),
    loose({ type: "xstate.done.actor", actorId: "restore", output: undefined } as { type: string }),
  ];

  const paths = getShortestPaths(machine, {
    input: { card: card(1) },
    events: eventsFor,
    stopWhen: (snapshot) => snapshot.context.steals > 1,
    limit: 10_000,
    serializeState: (snapshot) => JSON.stringify([snapshot.value, snapshot.context.steals]),
  });
  const step = (snapshot: Snapshot, event: Event): Snapshot =>
    transition(machine, snapshot, event)[0];
  const states = new Set(paths.map((path) => nameOf((path.state as Snapshot).value)));

  it("reaches exactly the states of the lifecycle", () => {
    assert.deepStrictEqual(
      [...states].sort(),
      [
        "engaged.active",
        "engaged.held",
        "engaged.loading",
        "engaged.queued",
        "engaged.settling.guarding",
        "engaged.settling.restoring",
        "idle",
        "off",
      ].sort(),
    );
  });

  it("goes to off from every state when the flag turns off", () => {
    for (const { state } of paths) {
      const after = step(
        state as Snapshot,
        loose({ type: "SET_ENABLED", value: false } as { type: string }),
      );
      assert.strictEqual(nameOf(after.value), "off");
    }
  });

  it("never leaves off except to idle, and never skips the grant, the load or the guard", () => {
    for (const { state } of paths) {
      const before = nameOf((state as Snapshot).value);
      for (const event of eventsFor()) {
        const after = nameOf(step(state as Snapshot, event).value);
        if (before === "off") {
          assert.include(["off", "idle"], after);
        }
        if (after === "engaged.loading") {
          assert.include(["engaged.loading", "engaged.queued"], before);
        }
        if (after === "engaged.settling.guarding") {
          assert.include(
            ["engaged.loading", "engaged.settling.guarding", "engaged.settling.restoring"],
            before,
          );
        }
        if (after === "engaged.active") {
          assert.include(["engaged.active", "engaged.held", "engaged.settling.guarding"], before);
        }
      }
    }
  });

  it("keeps the frame when a held card returns, and frees it when the hold ends", () => {
    const held = paths.find((path) => nameOf((path.state as Snapshot).value) === "engaged.held");
    assert.isDefined(held);
    const snapshot = held?.state as Snapshot;
    assert.strictEqual(nameOf(step(snapshot, loose({ type: "SHOW" })).value), "engaged.active");
    const expired = step(
      snapshot,
      loose({ type: "xstate.timeout.state", stateId: "previewFrame.engaged.held" } as {
        type: string;
      }),
    );
    assert.strictEqual(nameOf(expired.value), "idle");
  });

  it("counts a theft only inside the guard", () => {
    for (const { state } of paths) {
      const before = state as Snapshot;
      const after = step(before, loose({ type: "STOLEN" }));
      const guarding = nameOf(before.value) === "engaged.settling.guarding";
      assert.strictEqual(after.context.steals, before.context.steals + (guarding ? 1 : 0));
    }
  });
});
