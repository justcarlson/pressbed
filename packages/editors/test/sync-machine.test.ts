import { assert, describe, it } from "@effect/vitest";
import { createEffectActor, sendAndAwait, waitFor } from "@xstate/effect";
import { Deferred, Effect } from "effect";
import { TestClock } from "effect/testing";
import { initialTransition, transition, type EventFromLogic } from "xstate";
import { getShortestPaths } from "xstate/graph";

import {
  makeArtifactEditorSyncMachine,
  mineFilePath,
  type MineInput,
  type SaveInput,
  type SaveOutcome,
  type SyncContext,
  type SyncEnv,
} from "../src/index.ts";
import {
  CORRECT,
  enabled,
  explore,
  initialTwin,
  step,
  tokenSet,
  type TwinAction,
  type TwinParams,
  type TwinState,
} from "./support/sync-twin.ts";

const inertEnv: SyncEnv = {
  save: () => Effect.succeed({ kind: "stale" } satisfies SaveOutcome),
  writeMine: () => Effect.void,
};

const machine = makeArtifactEditorSyncMachine(inertEnv);

interface Probe {
  readonly value: unknown;
  readonly context: SyncContext;
}

/** Synthetic events that XState itself sends: the debounce timer and the save actor's result. */
const timeoutEvent = { type: "xstate.timeout.state", stateId: "artifactEditorSync.debouncing" };
const committed = (version: number) => ({
  type: "xstate.done.actor",
  actorId: "save",
  output: { kind: "committed", version },
});
const stale = { type: "xstate.done.actor", actorId: "save", output: { kind: "stale" } };
const failed = { type: "xstate.error.actor", actorId: "save", error: "offline" };

/** One shape for every event the tests send, so the synthetic ones need no casts. */
interface Loose {
  readonly type: string;
  readonly doc?: string;
  readonly version?: number;
  readonly body?: string;
  readonly value?: boolean;
  readonly actorId?: string;
  readonly stateId?: string;
  readonly error?: string;
  readonly output?: { readonly kind: string; readonly version?: number };
}
type Snapshot = ReturnType<typeof initialTransition<typeof machine>>[0];

const start = (canEdit = true): Snapshot =>
  initialTransition(machine, { doc: "", base: 0, canEdit })[0];

// Synthetic events fall outside the machine's event union; the cast stays in this one helper.
const advance = (snapshot: Snapshot, event: Loose): Snapshot =>
  transition(machine, snapshot, event as never)[0];

const phaseOf = (snapshot: Probe): string => String(snapshot.value);

describe("ArtifactEditorSyncMachine graph", () => {
  // The save actor's result only exists while a save runs: XState parks the snapshot in `error`
  // when an error event has no invoke to land on.
  const eventsFor = (snapshot: Probe): ReadonlyArray<Loose> => {
    const { local, sent, base } = snapshot.context;
    return [
      { type: "EDIT", doc: `${local}a` },
      { type: "UNDO" },
      { type: "REDO" },
      { type: "REMOTE_VERSION", version: base + 1, body: `${local}r` },
      { type: "REMOTE_VERSION", version: base, body: sent },
      { type: "REMOTE_VERSION", version: base - 1, body: "" },
      { type: "RESOLVE_MINE", version: base + 1 },
      ...(phaseOf(snapshot) === "debouncing" ? [timeoutEvent] : []),
      ...(phaseOf(snapshot) === "saving" ? [committed(base + 1), stale, failed] : []),
    ];
  };

  const explored = (canEdit: boolean) =>
    getShortestPaths(machine, {
      input: { doc: "", base: 0, canEdit },
      events: (snapshot) => eventsFor(snapshot) as ReadonlyArray<EventFromLogic<typeof machine>>,
      stopWhen: (snapshot) =>
        snapshot.context.local.length > 2 ||
        snapshot.context.base > 2 ||
        snapshot.context.undo.length > 2 ||
        snapshot.context.redo.length > 2 ||
        snapshot.context.failures > 1,
      limit: 100_000,
      serializeState: (snapshot) => JSON.stringify([snapshot.value, snapshot.context]),
    });

  const paths = explored(true);

  /** Every enabled event from every reachable state, with the state it leads to. */
  const edges = paths.flatMap(({ state }) =>
    eventsFor(state).map((event) => ({
      before: state as Snapshot,
      event,
      after: advance(state as Snapshot, event),
    })),
  );

  it("reaches all four phases", () => {
    const phases = new Set(paths.map((path) => phaseOf(path.state)));
    assert.deepStrictEqual([...phases].sort(), ["conflict", "debouncing", "idle", "saving"]);
    assert.isAbove(paths.length, 500);
  });

  it("holds TypeOK and NoLostInFlightEdit in every reachable state", () => {
    for (const { state } of paths) {
      const { local, sent, server, remVer, base, undo, redo, failures } = state.context;
      assert.isAtLeast(base, 0);
      assert.isAtLeast(remVer, 0);
      assert.isAtLeast(failures, 0);
      assert.isArray(undo);
      assert.isArray(redo);
      if (phaseOf(state) === "idle") {
        assert.strictEqual(local, sent);
        assert.strictEqual(local, server);
        assert.strictEqual(remVer, 0);
      }
    }
  });

  it("takes EDIT in every phase", () => {
    const seen = new Set<string>();
    for (const { state } of paths) {
      const phase = phaseOf(state);
      if (seen.has(phase)) {
        continue;
      }
      seen.add(phase);
      const after = advance(state, { type: "EDIT", doc: `${state.context.local}!edit` });
      assert.strictEqual(after.context.local, `${state.context.local}!edit`, phase);
      assert.isAbove(after.context.undo.length, 0, phase);
    }
    assert.strictEqual(seen.size, 4);
  });

  it("goes back to debouncing when a commit lands behind an in-flight edit", () => {
    const hits = edges.filter(
      ({ before, event }) =>
        phaseOf(before) === "saving" &&
        event.type === "xstate.done.actor" &&
        event.output?.kind === "committed" &&
        before.context.local !== before.context.sent &&
        before.context.remVer <= (event.output?.version ?? 0),
    );
    assert.isAbove(hits.length, 0);
    for (const { before, after } of hits) {
      assert.strictEqual(phaseOf(after), "debouncing");
      assert.strictEqual(after.context.local, before.context.local);
      assert.strictEqual(after.context.server, before.context.sent);
    }
  });

  it("settles to idle when a commit lands with nothing in flight", () => {
    const hits = edges.filter(
      ({ before, event }) =>
        phaseOf(before) === "saving" &&
        event.type === "xstate.done.actor" &&
        event.output?.kind === "committed" &&
        before.context.local === before.context.sent &&
        before.context.remVer <= (event.output?.version ?? 0),
    );
    assert.isAbove(hits.length, 0);
    for (const { after } of hits) {
      assert.strictEqual(phaseOf(after), "idle");
    }
  });

  it("adopts a newer remote save that landed during a save, or conflicts if an edit is in flight", () => {
    const saving = (): Snapshot =>
      advance(advance(start(), { type: "EDIT", doc: "a" }), timeoutEvent);
    assert.strictEqual(phaseOf(saving()), "saving");

    // Someone else saved version 5 while ours (version 1) was in flight, and nothing is pending.
    const beside = advance(saving(), { type: "REMOTE_VERSION", version: 5, body: "theirs" });
    const adopted = advance(beside, committed(1));
    assert.strictEqual(phaseOf(adopted), "idle");
    assert.strictEqual(adopted.context.local, "theirs");
    assert.strictEqual(adopted.context.server, "theirs");
    assert.strictEqual(adopted.context.base, 5);
    assert.deepStrictEqual(adopted.context.undo, []);

    // With a further edit in flight, adopting would lose it: the merge file takes it instead.
    const typed = advance(beside, { type: "EDIT", doc: "ab" });
    const conflict = advance(typed, committed(1));
    assert.strictEqual(phaseOf(conflict), "conflict");
    assert.strictEqual(conflict.context.local, "ab");
    assert.strictEqual(conflict.context.base, 1);
  });

  it("ignores REMOTE_VERSION at or below the base, and never touches the undo stack", () => {
    const hits = edges.filter(
      ({ before, event }) =>
        event.type === "REMOTE_VERSION" && (event.version ?? 0) <= before.context.base,
    );
    assert.isAbove(hits.length, 0);
    for (const { before, after } of hits) {
      assert.deepStrictEqual(after.context, before.context);
      assert.strictEqual(phaseOf(after), phaseOf(before));
    }
  });

  it("writes the merge file on a stale base and offers no way to fork", () => {
    const hits = edges.filter(
      ({ before, event }) =>
        phaseOf(before) === "saving" &&
        event.type === "xstate.done.actor" &&
        event.output?.kind === "stale",
    );
    assert.isAbove(hits.length, 0);
    for (const { after } of hits) {
      assert.strictEqual(phaseOf(after), "conflict");
      // The merge file is claimed only once the write has landed.
      assert.strictEqual(after.context.mineFile, "");
      assert.isFalse(after.context.mineFailed);
      const written = advance(after, { type: "xstate.done.actor", actorId: "mine" });
      assert.strictEqual(phaseOf(written), "conflict");
      assert.strictEqual(written.context.mineFile, "project/doc-mine.html");
    }
    assert.deepStrictEqual(Object.keys(inertEnv).sort(), ["save", "writeMine"]);
  });

  it("flags a merge file that failed to write and stays in conflict", () => {
    const saving = advance(advance(start(), { type: "EDIT", doc: "mine" }), timeoutEvent);
    const conflict = advance(saving, stale);
    const failedWrite = advance(conflict, {
      type: "xstate.error.actor",
      actorId: "mine",
      error: "disk full",
    });
    assert.strictEqual(phaseOf(failedWrite), "conflict");
    assert.strictEqual(failedWrite.status, "active");
    assert.strictEqual(failedWrite.context.mineFile, "");
    assert.isTrue(failedWrite.context.mineFailed);
    assert.strictEqual(failedWrite.context.local, "mine");
    // Both ways out are still open.
    const kept = advance(failedWrite, { type: "RESOLVE_MINE", version: 4 });
    assert.strictEqual(phaseOf(kept), "saving");
    assert.isFalse(kept.context.mineFailed);
    const taken = advance(failedWrite, { type: "RESOLVE_THEIRS", version: 4, body: "theirs" });
    assert.strictEqual(phaseOf(taken), "idle");
    assert.strictEqual(taken.context.local, "theirs");
    assert.isFalse(taken.context.mineFailed);
  });

  it("rejects EDIT, UNDO and REDO for a reader in every reachable state", () => {
    // A reader still follows the remote document, but never builds undo history or leaves idle.
    for (const { state } of explored(false)) {
      assert.strictEqual(phaseOf(state), "idle");
      assert.strictEqual(state.context.undo.length, 0);
      assert.strictEqual(state.context.redo.length, 0);
      assert.strictEqual(state.context.local, state.context.server);
    }
    const base = start(false);
    const edited = advance(base, { type: "EDIT", doc: "x" });
    assert.strictEqual(edited.context.local, "");
    assert.strictEqual(phaseOf(edited), "idle");
    assert.deepStrictEqual(advance(base, { type: "UNDO" }).context, base.context);
    assert.deepStrictEqual(advance(base, { type: "REDO" }).context, base.context);
  });

  it("applies CAN_EDIT from any phase", () => {
    const writer = advance(start(false), { type: "CAN_EDIT", value: true });
    assert.strictEqual(advance(writer, { type: "EDIT", doc: "x" }).context.local, "x");
    const reader = advance(writer, { type: "CAN_EDIT", value: false });
    assert.strictEqual(advance(reader, { type: "EDIT", doc: "y" }).context.local, "");
  });

  it("raises the base on BASE_ADVANCED in every phase and never lowers it", () => {
    const editing = advance(start(), { type: "EDIT", doc: "a" });
    const saving = advance(editing, timeoutEvent);
    const conflict = advance(saving, stale);
    for (const snapshot of [start(), editing, saving, conflict]) {
      const raised = advance(snapshot, { type: "BASE_ADVANCED", version: 7 });
      assert.strictEqual(raised.context.base, 7);
      assert.strictEqual(phaseOf(raised), phaseOf(snapshot));
      assert.strictEqual(raised.context.local, snapshot.context.local);
      const lowered = advance(raised, { type: "BASE_ADVANCED", version: 3 });
      assert.strictEqual(lowered.context.base, 7);
    }
  });

  it("keeps the advanced base when a commit lands behind a mid-save picture upload", () => {
    const saving = advance(advance(start(), { type: "EDIT", doc: "a" }), timeoutEvent);
    const moved = advance(saving, { type: "BASE_ADVANCED", version: 9 });
    const done = advance(moved, committed(5));
    assert.strictEqual(done.context.base, 9);
    assert.strictEqual(done.context.server, "a");
    assert.strictEqual(phaseOf(done), "idle");
  });

  it("rejects EDIT, UNDO and REDO while a save is in flight and edit rights are gone", () => {
    const editing = advance(start(), { type: "EDIT", doc: "a" });
    const saving = advance(editing, timeoutEvent);
    assert.strictEqual(phaseOf(saving), "saving");
    const revoked = advance(saving, { type: "CAN_EDIT", value: false });
    for (const event of [{ type: "EDIT", doc: "ab" }, { type: "UNDO" }, { type: "REDO" }]) {
      const after = advance(revoked, event);
      assert.deepStrictEqual(after.context, revoked.context, event.type);
    }
  });
});

describe("mineFilePath", () => {
  it("names a sibling file in project/", () => {
    assert.strictEqual(mineFilePath("doc"), "project/doc-mine.html");
    assert.strictEqual(mineFilePath("My Notes"), "project/My-Notes-mine.html");
    assert.strictEqual(mineFilePath("../.."), "project/doc-mine.html");
    assert.strictEqual(mineFilePath(""), "project/doc-mine.html");
  });
});

describe("ArtifactEditorSync.tla twin", () => {
  const agree = (twin: TwinState, snapshot: Snapshot): string | undefined => {
    const { context } = snapshot;
    const pairs: ReadonlyArray<readonly [string, unknown, unknown]> = [
      ["phase", twin.phase, phaseOf(snapshot)],
      ["local", twin.local, tokenSet(context.local)],
      ["sent", twin.sent, tokenSet(context.sent)],
      ["server", twin.server, tokenSet(context.server)],
      ["base", twin.base, context.base],
      ["remVer", twin.remVer, context.remVer],
      ["remBody", twin.remBody, tokenSet(context.remBody)],
      ["undo", twin.undo.length, context.undo.length],
      ["redo", twin.redo.length, context.redo.length],
    ];
    const bad = pairs.find(([, expected, actual]) => expected !== actual);
    return bad === undefined
      ? undefined
      : `${bad[0]}: twin ${String(bad[1])}, machine ${String(bad[2])}`;
  };

  const toEvent = (action: TwinAction, snapshot: Snapshot): Loose => {
    const { local, sent, base } = snapshot.context;
    if (action.kind === "edit") {
      return { type: "EDIT", doc: tokenSet(`${local}${action.token}`) };
    }
    if (action.kind === "startSave") {
      return timeoutEvent;
    }
    if (action.kind === "saveComplete") {
      return committed(base + 1);
    }
    if (action.kind === "saveStale") {
      return stale;
    }
    if (action.kind === "resolveConflict") {
      return { type: "RESOLVE_MINE", version: base + 1 };
    }
    if (action.kind === "undo") {
      return { type: "UNDO" };
    }
    if (action.kind === "redo") {
      return { type: "REDO" };
    }
    if (action.kind === "remoteCollabIdle") {
      return {
        type: "REMOTE_VERSION",
        version: base + 1,
        body: tokenSet(`${local}${action.token}`),
      };
    }
    return { type: "REMOTE_VERSION", version: base + 1, body: sent };
  };

  const raisesVersion = (action: TwinAction): boolean =>
    action.kind === "saveComplete" ||
    action.kind === "resolveConflict" ||
    action.kind === "ownSaveEchoPending" ||
    action.kind === "remoteCollabIdle";

  /** Run the machine and the twin in lockstep over every state the twin reaches. */
  const lockstep = (params: TwinParams) => {
    const first = start();
    const seen = new Set<string>();
    const queue: Array<readonly [TwinState, Snapshot, ReadonlyArray<string>]> = [
      [initialTwin, first, []],
    ];
    const key = (twin: TwinState, snapshot: Snapshot): string =>
      JSON.stringify([twin, snapshot.value, snapshot.context]);
    seen.add(key(initialTwin, first));
    const mismatches: Array<string> = [];
    for (let index = 0; index < queue.length && mismatches.length === 0; index += 1) {
      const [twin, snapshot, trace] = queue[index] as readonly [
        TwinState,
        Snapshot,
        ReadonlyArray<string>,
      ];
      const problem = agree(twin, snapshot);
      if (problem !== undefined) {
        mismatches.push(`${problem} via ${trace.join(", ")}`);
        continue;
      }
      for (const action of enabled(params, twin)) {
        if (raisesVersion(action) && twin.base >= params.maxVersion) {
          continue;
        }
        const nextTwin = step(params, twin, action);
        const nextSnapshot = advance(snapshot, toEvent(action, snapshot));
        // The twin's documents are sets. A redo of an insert that a remote change landed on has no
        // single place in a text (`"ba"` or `"ab"`), so such a state leaves the model.
        const { local, sent, server, remBody } = nextSnapshot.context;
        if ([local, sent, server, remBody].some((doc) => doc !== tokenSet(doc))) {
          continue;
        }
        const id = key(nextTwin, nextSnapshot);
        if (!seen.has(id)) {
          seen.add(id);
          queue.push([
            nextTwin,
            nextSnapshot,
            [...trace, `${action.kind}${"token" in action ? `(${action.token})` : ""}`],
          ]);
        }
      }
    }
    return { states: seen.size, mismatches };
  };

  it("the spec as written satisfies both invariants", () => {
    const result = explore(CORRECT);
    assert.deepStrictEqual(result.violated, []);
    assert.isAbove(result.states, 100);
  });

  it("the machine refines the spec in every reachable state", () => {
    const result = lockstep(CORRECT);
    assert.deepStrictEqual(result.mismatches, []);
    assert.isAbove(result.states, 500);
  });

  it("planting ReDebounceOnLocalDiff = FALSE breaks NoLostInFlightEdit", () => {
    const result = explore({ ...CORRECT, reDebounceOnLocalDiff: false });
    assert.include(result.violated, "NoLostInFlightEdit");
  });

  it("planting remVer >= newBase breaks NoUndoWipeOnOwnSaveEcho", () => {
    const result = explore({ ...CORRECT, strictNewer: false });
    assert.include(result.violated, "NoUndoWipeOnOwnSaveEcho");
  });
});

/** An env whose calls the test completes by hand. */
const manualEnv = Effect.sync(() => {
  const saves: Array<{ input: SaveInput; done: Deferred.Deferred<SaveOutcome, unknown> }> = [];
  const mines: Array<MineInput> = [];
  const env: SyncEnv = {
    save: (input) =>
      Effect.gen(function* saveCall() {
        const done = yield* Deferred.make<SaveOutcome, unknown>();
        saves.push({ input, done });
        return yield* Deferred.await(done);
      }),
    writeMine: (input) =>
      Effect.sync(() => {
        mines.push(input);
      }),
  };
  return { env, saves, mines };
});

const WAIT = { timeout: "5 seconds" } as const;

describe("ArtifactEditorSyncMachine live", () => {
  it.effect("keeps an edit made while a save is in flight and saves it next", () =>
    Effect.gen(function* inFlight() {
      const { env, saves } = yield* manualEnv;
      const actor = yield* createEffectActor(makeArtifactEditorSyncMachine(env), {
        input: { doc: "", base: 0, canEdit: true },
      });

      yield* sendAndAwait(actor, { type: "EDIT", doc: "a" });
      yield* TestClock.adjust("800 millis");
      yield* waitFor(actor, (state) => state.matches("saving"), WAIT);
      assert.strictEqual(saves[0]?.input.body, "a");

      yield* sendAndAwait(actor, { type: "EDIT", doc: "ab" });
      assert.strictEqual(actor.getSnapshot().context.local, "ab");

      yield* Deferred.succeed(saves[0]?.done as never, { kind: "committed", version: 1 });
      yield* waitFor(actor, (state) => state.matches("debouncing"), WAIT);
      const mid = actor.getSnapshot().context;
      assert.strictEqual(mid.local, "ab");
      assert.strictEqual(mid.server, "a");
      assert.strictEqual(mid.base, 1);

      yield* TestClock.adjust("800 millis");
      yield* waitFor(actor, (state) => state.matches("saving"), WAIT);
      assert.deepStrictEqual(saves[1]?.input, { body: "ab", base: 1 });

      yield* Deferred.succeed(saves[1]?.done as never, { kind: "committed", version: 2 });
      yield* waitFor(actor, (state) => state.matches("idle"), WAIT);
      const end = actor.getSnapshot().context;
      assert.strictEqual(end.server, "ab");
      assert.strictEqual(end.base, 2);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the undo stack when the echo of its own save arrives", () =>
    Effect.gen(function* echo() {
      const { env, saves } = yield* manualEnv;
      const actor = yield* createEffectActor(makeArtifactEditorSyncMachine(env), {
        input: { doc: "", base: 0, canEdit: true },
      });

      yield* sendAndAwait(actor, { type: "EDIT", doc: "a" });
      yield* TestClock.adjust("800 millis");
      yield* waitFor(actor, (state) => state.matches("saving"), WAIT);

      // The echo beats the commit reply.
      yield* sendAndAwait(actor, { type: "REMOTE_VERSION", version: 1, body: "a" });
      yield* Deferred.succeed(saves[0]?.done as never, { kind: "committed", version: 1 });
      yield* waitFor(actor, (state) => state.matches("idle"), WAIT);
      assert.strictEqual(actor.getSnapshot().context.undo.length, 1);

      // A late echo of the same version changes nothing either.
      yield* sendAndAwait(actor, { type: "REMOTE_VERSION", version: 1, body: "a" });
      assert.strictEqual(actor.getSnapshot().context.undo.length, 1);

      yield* sendAndAwait(actor, { type: "UNDO" });
      assert.strictEqual(actor.getSnapshot().context.local, "");
      yield* sendAndAwait(actor, { type: "REDO" });
      assert.strictEqual(actor.getSnapshot().context.local, "a");
    }).pipe(Effect.scoped),
  );

  it.effect("writes project/<Name>-mine.html on a 409 and then saves on request", () =>
    Effect.gen(function* conflict() {
      const { env, saves, mines } = yield* manualEnv;
      const actor = yield* createEffectActor(makeArtifactEditorSyncMachine(env, { name: "plan" }), {
        input: { doc: "", base: 0, canEdit: true },
      });

      yield* sendAndAwait(actor, { type: "EDIT", doc: "mine" });
      yield* TestClock.adjust("800 millis");
      yield* waitFor(actor, (state) => state.matches("saving"), WAIT);
      yield* Deferred.succeed(saves[0]?.done as never, { kind: "stale" });
      yield* waitFor(actor, (state) => state.matches("conflict"), WAIT);

      assert.deepStrictEqual(mines, [{ path: "project/plan-mine.html", body: "mine" }]);
      assert.deepStrictEqual(Object.keys(env).sort(), ["save", "writeMine"]);
      yield* waitFor(actor, (state) => state.context.mineFile !== "", WAIT);
      assert.strictEqual(actor.getSnapshot().context.mineFile, "project/plan-mine.html");

      yield* sendAndAwait(actor, { type: "RESOLVE_MINE", version: 5 });
      yield* waitFor(actor, (state) => state.matches("saving"), WAIT);
      assert.deepStrictEqual(saves[1]?.input, { body: "mine", base: 5 });
    }).pipe(Effect.scoped),
  );

  it.effect("takes the server text on RESOLVE_THEIRS", () =>
    Effect.gen(function* theirs() {
      const { env, saves } = yield* manualEnv;
      const actor = yield* createEffectActor(makeArtifactEditorSyncMachine(env), {
        input: { doc: "", base: 0, canEdit: true },
      });

      yield* sendAndAwait(actor, { type: "EDIT", doc: "mine" });
      yield* TestClock.adjust("800 millis");
      yield* waitFor(actor, (state) => state.matches("saving"), WAIT);
      yield* Deferred.succeed(saves[0]?.done as never, { kind: "stale" });
      yield* waitFor(actor, (state) => state.matches("conflict"), WAIT);

      yield* sendAndAwait(actor, { type: "RESOLVE_THEIRS", version: 3, body: "theirs" });
      const snapshot = actor.getSnapshot();
      assert.isTrue(snapshot.matches("idle"));
      assert.strictEqual(snapshot.context.local, "theirs");
      assert.strictEqual(snapshot.context.base, 3);
      assert.strictEqual(snapshot.context.undo.length, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("stays live in conflict when the merge file cannot be written", () =>
    Effect.gen(function* refused() {
      const { env: manual, saves } = yield* manualEnv;
      const env: SyncEnv = { ...manual, writeMine: () => Effect.fail("disk full") };
      const intoConflict = Effect.gen(function* open() {
        const actor = yield* createEffectActor(makeArtifactEditorSyncMachine(env), {
          input: { doc: "", base: 0, canEdit: true },
        });
        yield* sendAndAwait(actor, { type: "EDIT", doc: "mine" });
        yield* TestClock.adjust("800 millis");
        yield* waitFor(actor, (state) => state.matches("saving"), WAIT);
        yield* Deferred.succeed(saves.at(-1)?.done as never, { kind: "stale" });
        yield* waitFor(actor, (state) => state.context.mineFailed, WAIT);
        return actor;
      });

      const keep = yield* intoConflict;
      assert.strictEqual(keep.getSnapshot().status, "active");
      assert.isTrue(keep.getSnapshot().matches("conflict"));
      // The page must not say the text was saved to a file that was never written.
      assert.strictEqual(keep.getSnapshot().context.mineFile, "");
      yield* sendAndAwait(keep, { type: "RESOLVE_MINE", version: 5 });
      yield* waitFor(keep, (state) => state.matches("saving"), WAIT);
      assert.deepStrictEqual(saves.at(-1)?.input, { body: "mine", base: 5 });

      const take = yield* intoConflict;
      assert.strictEqual(take.getSnapshot().status, "active");
      yield* sendAndAwait(take, { type: "RESOLVE_THEIRS", version: 3, body: "theirs" });
      assert.isTrue(take.getSnapshot().matches("idle"));
      assert.strictEqual(take.getSnapshot().context.local, "theirs");
    }).pipe(Effect.scoped),
  );

  it.effect("rebases the undo stack over a newer remote version and drops only conflicts", () =>
    Effect.gen(function* rebase() {
      const { env, saves } = yield* manualEnv;
      const actor = yield* createEffectActor(makeArtifactEditorSyncMachine(env), {
        input: { doc: "hello world", base: 0, canEdit: true },
      });

      yield* sendAndAwait(actor, { type: "EDIT", doc: "hello world!" });
      yield* sendAndAwait(actor, { type: "EDIT", doc: "hello world!?" });
      yield* TestClock.adjust("800 millis");
      yield* waitFor(actor, (state) => state.matches("saving"), WAIT);
      yield* Deferred.succeed(saves[0]?.done as never, { kind: "committed", version: 1 });
      yield* waitFor(actor, (state) => state.matches("idle"), WAIT);
      assert.strictEqual(actor.getSnapshot().context.undo.length, 2);

      // A collaborator turns "!" into ".". That touches the first entry; the second moves over it.
      yield* sendAndAwait(actor, { type: "REMOTE_VERSION", version: 2, body: "hello world.?" });
      const rebased = actor.getSnapshot().context;
      assert.strictEqual(rebased.local, "hello world.?");
      assert.strictEqual(rebased.server, "hello world.?");
      assert.strictEqual(rebased.base, 2);
      assert.strictEqual(rebased.undo.length, 1);

      yield* sendAndAwait(actor, { type: "UNDO" });
      assert.strictEqual(actor.getSnapshot().context.local, "hello world.");
    }).pipe(Effect.scoped),
  );

  it.effect("moves an undo entry over a remote insert in front of it", () =>
    Effect.gen(function* shift() {
      const { env, saves } = yield* manualEnv;
      const actor = yield* createEffectActor(makeArtifactEditorSyncMachine(env), {
        input: { doc: "world", base: 0, canEdit: true },
      });

      yield* sendAndAwait(actor, { type: "EDIT", doc: "world!" });
      yield* TestClock.adjust("800 millis");
      yield* waitFor(actor, (state) => state.matches("saving"), WAIT);
      yield* Deferred.succeed(saves[0]?.done as never, { kind: "committed", version: 1 });
      yield* waitFor(actor, (state) => state.matches("idle"), WAIT);

      yield* sendAndAwait(actor, { type: "REMOTE_VERSION", version: 2, body: "hello world!" });
      assert.strictEqual(actor.getSnapshot().context.undo.length, 1);
      yield* sendAndAwait(actor, { type: "UNDO" });
      assert.strictEqual(actor.getSnapshot().context.local, "hello world");
    }).pipe(Effect.scoped),
  );

  it.effect("refuses EDIT, UNDO and REDO while canEdit is false", () =>
    Effect.gen(function* reader() {
      const { env, saves } = yield* manualEnv;
      const actor = yield* createEffectActor(makeArtifactEditorSyncMachine(env), {
        input: { doc: "x", base: 4, canEdit: false },
      });

      yield* sendAndAwait(actor, { type: "EDIT", doc: "xy" });
      yield* sendAndAwait(actor, { type: "UNDO" });
      yield* sendAndAwait(actor, { type: "REDO" });
      yield* TestClock.adjust("10 seconds");
      const snapshot = actor.getSnapshot();
      assert.isTrue(snapshot.matches("idle"));
      assert.strictEqual(snapshot.context.local, "x");
      assert.strictEqual(saves.length, 0);

      yield* sendAndAwait(actor, { type: "CAN_EDIT", value: true });
      yield* sendAndAwait(actor, { type: "EDIT", doc: "xy" });
      assert.strictEqual(actor.getSnapshot().context.local, "xy");
    }).pipe(Effect.scoped),
  );

  it.effect("retries a failed save after the retry pause", () =>
    Effect.gen(function* retry() {
      const { env, saves } = yield* manualEnv;
      const actor = yield* createEffectActor(makeArtifactEditorSyncMachine(env), {
        input: { doc: "", base: 0, canEdit: true },
      });

      yield* sendAndAwait(actor, { type: "EDIT", doc: "a" });
      yield* TestClock.adjust("800 millis");
      yield* waitFor(actor, (state) => state.matches("saving"), WAIT);
      yield* Deferred.fail(saves[0]?.done as never, "offline");
      yield* waitFor(actor, (state) => state.matches("debouncing"), WAIT);
      assert.strictEqual(actor.getSnapshot().context.failures, 1);

      yield* TestClock.adjust("4 seconds");
      yield* waitFor(actor, (state) => state.matches("saving"), WAIT);
      assert.strictEqual(saves.length, 2);
      assert.strictEqual(saves[1]?.input.body, "a");
    }).pipe(Effect.scoped),
  );
});
