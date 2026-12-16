import { assert, describe, it } from "@effect/vitest";
import { createEffectActor, send, waitFor } from "@xstate/effect";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";
import { getAdjacencyMap } from "xstate/graph";

import type { Capture, CaptureError } from "../src/capture.ts";
import {
  MAX_PIC_BYTES,
  Rasterizer,
  SAVE_TIMEOUT_MS,
  visualSaveMachine,
  type SaveFormat,
  type SavedVisual,
} from "../src/visual-save-machine.ts";
import { decode, jpeg, png, text } from "./fixtures.ts";

/** The browser re-encodes pixels. The fake keeps pictures that already have the target format. */
const FakeRasterizer = Layer.succeed(Rasterizer, {
  reencode: (capture: Capture, target) =>
    capture.mime === target
      ? Effect.succeed(capture)
      : Effect.fail<CaptureError>({
          _tag: "CaptureError",
          reason: `cannot decode ${capture.mime}`,
        }),
});

const goodPng = png(4, 3);
const goodJpeg = jpeg(4, 3);

interface Reply {
  readonly type: string;
  readonly [key: string]: unknown;
}

const save = (nonce: string, format: SaveFormat, kind: "page" | "slides" = "page") =>
  ({ type: "SAVE", nonce, format, kind }) as const;

const run = <A, E>(body: Effect.Effect<A, E, Rasterizer>) =>
  body.pipe(Effect.provide(FakeRasterizer));

interface Settled {
  readonly value: string;
  readonly failure: string | undefined;
  readonly output: SavedVisual | undefined;
}

/** Plays events into a live actor and waits for it to leave the working states. */
const play = (events: ReadonlyArray<Reply>) =>
  run(
    Effect.scoped(
      Effect.gen(function* () {
        const actor = yield* createEffectActor(visualSaveMachine);
        for (const event of events) yield* send(actor, event as never);
        const done = yield* waitFor(actor, (snapshot) =>
          ["ready", "failed", "cancelled"].includes(String(snapshot.value)),
        );
        const settled: Settled = {
          value: String(done.value),
          failure: done.context.failure,
          output: done.context.output as SavedVisual | undefined,
        };
        return settled;
      }),
    ),
  );

describe("visual save machine: the transition graph", () => {
  // One representative event list per state. The synthetic done and error events stand in for the
  // two effect actors, so the traversal needs no browser.
  const eventsFor = (state: { readonly value: unknown }) => {
    const value = state.value;
    if (value === "idle") {
      return [save("n1", "png"), save("n2", "pdf", "slides"), save("", "png")];
    }
    if (value === "capturing") {
      return [
        { type: "CAPTURED", nonce: "n1", captures: [goodPng] },
        { type: "CAPTURED", nonce: "n2", captures: [goodJpeg, goodJpeg] },
        { type: "CAPTURED", nonce: "n1", captures: [] },
        { type: "CAPTURED", nonce: "n1", captures: [goodPng, goodPng] },
        { type: "CAPTURED", nonce: "n1", captures: [new ArrayBuffer(MAX_PIC_BYTES + 1)] },
        { type: "CAPTURED", nonce: "forged", captures: [goodPng] },
        { type: "CAPTURE_FAILED", nonce: "n1", reason: "frame-refused" },
        { type: "CAPTURE_FAILED", nonce: "forged", reason: "frame-refused" },
        { type: "CANCEL" },
        { type: "xstate.after", delay: SAVE_TIMEOUT_MS, stateId: "visualSave.capturing" },
      ];
    }
    if (value === "validating" || value === "buildingPdf") {
      const actorId = `visualSave.${String(value)}:0`;
      return [
        { type: "xstate.done.actor", actorId, output: { ok: false, reason: "refused" } },
        {
          type: "xstate.done.actor",
          actorId,
          output: {
            ok: true,
            captures: [{ mime: "image/jpeg", bytes: goodJpeg, width: 4, height: 3 }],
            pdf: new Uint8Array(8),
            pages: 1,
          },
        },
        { type: "xstate.done.actor", actorId, output: { ok: true } },
        { type: "xstate.error.actor", actorId, error: "boom" },
        { type: "CANCEL" },
      ];
    }
    return [{ type: "RESET" }];
  };

  const graph = getAdjacencyMap(visualSaveMachine, { events: eventsFor } as never);

  interface Snap {
    readonly value: unknown;
    readonly context: { readonly failure?: string | undefined };
  }
  interface Edge {
    readonly event: { readonly type: string; readonly nonce?: unknown };
    readonly state: Snap;
  }
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === "object" && value !== null;
  const isEdge = (value: unknown): value is Edge =>
    isRecord(value) &&
    isRecord(value["event"]) &&
    typeof value["event"]["type"] === "string" &&
    isRecord(value["state"]) &&
    isRecord(value["state"]["context"]);
  const edgesOf = (node: { readonly transitions: object }): ReadonlyArray<Edge> =>
    Object.values(node.transitions).filter(isEdge);
  const label = (state: Snap) =>
    `${String(state.value)}${state.context.failure ? `(${state.context.failure})` : ""}`;

  const nodes = Object.values(graph);
  const edges = new Set<string>();
  for (const node of nodes) {
    for (const next of edgesOf(node)) {
      edges.add(`${String(node.state.value)} --${next.event.type}--> ${label(next.state)}`);
    }
  }

  const expected = [
    "idle --SAVE--> capturing",
    "capturing --CAPTURED--> validating",
    "capturing --CAPTURED--> failed(bad-capture-count)",
    "capturing --CAPTURED--> failed(capture-too-large)",
    "capturing --CAPTURED--> failed(nonce-mismatch)",
    "capturing --CAPTURE_FAILED--> failed(frame-refused)",
    "capturing --CAPTURE_FAILED--> failed(nonce-mismatch)",
    "capturing --CANCEL--> cancelled",
    "capturing --xstate.after--> failed(timeout)",
    "validating --xstate.done.actor--> failed(refused)",
    "validating --xstate.done.actor--> failed(internal)",
    "validating --xstate.done.actor--> ready",
    "validating --xstate.done.actor--> buildingPdf",
    "validating --xstate.error.actor--> failed(internal)",
    "validating --CANCEL--> cancelled",
    "buildingPdf --xstate.done.actor--> failed(refused)",
    "buildingPdf --xstate.done.actor--> failed(internal)",
    "buildingPdf --xstate.done.actor--> ready",
    "buildingPdf --xstate.error.actor--> failed(internal)",
    "buildingPdf --CANCEL--> cancelled",
    "ready --RESET--> idle",
    "failed --RESET--> idle",
    "cancelled --RESET--> idle",
  ];

  it("reaches every state and takes every documented transition", () => {
    const missing = expected.filter((edge) => !edges.has(edge));
    assert.deepStrictEqual(missing, []);
  });

  it("has no transition outside the documented set", () => {
    const stray = [...edges].filter(
      (edge) =>
        !expected.includes(edge) &&
        !edge.endsWith("--RESET--> idle") &&
        edge !== "idle --SAVE--> idle",
    );
    assert.deepStrictEqual(stray, []);
  });

  it("ends every save in ready, failed or cancelled, and resets to idle", () => {
    const states = new Set(nodes.map((node) => String(node.state.value)));
    for (const state of [
      "idle",
      "capturing",
      "validating",
      "buildingPdf",
      "ready",
      "failed",
      "cancelled",
    ]) {
      assert.isTrue(states.has(state), `${state} is unreachable`);
    }
  });

  it("ignores an empty nonce in idle", () => {
    const outcomes = nodes
      .filter((node) => node.state.value === "idle")
      .flatMap(edgesOf)
      .filter((next) => next.event.type === "SAVE" && next.event.nonce === "")
      .map((next) => String(next.state.value));
    assert.isAbove(outcomes.length, 0);
    assert.deepStrictEqual([...new Set(outcomes)], ["idle"]);
  });
});

describe("visual save machine: live saves", () => {
  it.effect("saves a clean PNG", () =>
    Effect.gen(function* () {
      const settled = yield* play([
        save("n1", "png"),
        { type: "CAPTURED", nonce: "n1", captures: [{ mime: "image/png", bytes: goodPng }] },
      ]);
      assert.strictEqual(settled.value, "ready");
      assert.strictEqual(settled.output?.mime, "image/png");
      assert.strictEqual(settled.output?.pages, 1);
    }),
  );

  it.effect("builds a multi-page PDF from slide captures", () =>
    Effect.gen(function* () {
      const page = { mime: "image/jpeg", bytes: goodJpeg };
      const settled = yield* play([
        save("n1", "pdf", "slides"),
        { type: "CAPTURED", nonce: "n1", captures: [page, page, page] },
      ]);
      assert.strictEqual(settled.value, "ready");
      assert.strictEqual(settled.output?.mime, "application/pdf");
      assert.strictEqual(settled.output?.pages, 3);
      const pdf = decode(settled.output?.bytes ?? new Uint8Array(0));
      assert.isTrue(pdf.startsWith("%PDF-1.4"));
      assert.isTrue(pdf.endsWith("%%EOF"));
      assert.include(pdf, "/Count 3");
    }),
  );

  it.effect("fails a save on a wrong nonce and keeps the frame's pixels out", () =>
    Effect.gen(function* () {
      const settled = yield* play([
        save("n1", "png"),
        { type: "CAPTURED", nonce: "forged", captures: [{ mime: "image/png", bytes: goodPng }] },
      ]);
      assert.strictEqual(settled.value, "failed");
      assert.strictEqual(settled.failure, "nonce-mismatch");
      assert.isUndefined(settled.output);
    }),
  );

  it.effect("rejects an HTML page that claims to be a PNG", () =>
    Effect.gen(function* () {
      const spoof = text("<!doctype html><script>fetch('/steal')</script>");
      const settled = yield* play([
        save("n1", "png"),
        { type: "CAPTURED", nonce: "n1", captures: [{ mime: "image/png", bytes: spoof }] },
      ]);
      assert.strictEqual(settled.value, "failed");
      assert.include(settled.failure ?? "", "do not match");
      assert.isUndefined(settled.output);
    }),
  );

  it.effect("rejects a polyglot PNG that hides markup after its end chunk", () =>
    Effect.gen(function* () {
      const polyglot = png(4, 3, { trailing: text("<script>alert(1)</script>") });
      const settled = yield* play([
        save("n1", "png"),
        { type: "CAPTURED", nonce: "n1", captures: [{ mime: "image/png", bytes: polyglot }] },
      ]);
      assert.strictEqual(settled.value, "failed");
      assert.isUndefined(settled.output);
    }),
  );

  it.effect("refuses a second capture reply that reuses a spent nonce", () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const actor = yield* createEffectActor(visualSaveMachine);
          const reply = {
            type: "CAPTURED",
            nonce: "n1",
            captures: [{ mime: "image/png", bytes: goodPng }],
          };
          yield* send(actor, save("n1", "png") as never);
          yield* send(actor, reply as never);
          yield* waitFor(actor, (snapshot) => snapshot.value === "ready");
          yield* send(actor, { type: "RESET" } as never);
          yield* waitFor(actor, (snapshot) => snapshot.value === "idle");
          // The nonce is spent: a new save with it never opens a capture window.
          yield* send(actor, save("n1", "png") as never);
          const again = actor.getSnapshot();
          assert.strictEqual(String(again.value), "idle");
          // A fresh nonce works, and a replay of the old reply then fails the save.
          yield* send(actor, save("n2", "png") as never);
          yield* send(actor, reply as never);
          const replayed = yield* waitFor(actor, (snapshot) => snapshot.value === "failed");
          assert.strictEqual(replayed.context.failure, "nonce-mismatch");
        }),
      ),
    ),
  );

  it.effect("burns the active nonce on cancel, timeout and a mismatched reply", () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const actor = yield* createEffectActor(visualSaveMachine);
          // Cancel: SAVE n1, CANCEL, RESET. The same nonce never opens a capture window again.
          yield* send(actor, save("n1", "png") as never);
          yield* send(actor, { type: "CANCEL" } as never);
          yield* waitFor(actor, (snapshot) => snapshot.value === "cancelled");
          yield* send(actor, { type: "RESET" } as never);
          yield* waitFor(actor, (snapshot) => snapshot.value === "idle");
          yield* send(actor, save("n1", "png") as never);
          assert.strictEqual(String(actor.getSnapshot().value), "idle");
          // A reply with the wrong nonce burns the nonce in flight.
          yield* send(actor, save("n2", "png") as never);
          yield* send(actor, {
            type: "CAPTURED",
            nonce: "forged",
            captures: [{ mime: "image/png", bytes: goodPng }],
          } as never);
          yield* waitFor(actor, (snapshot) => snapshot.value === "failed");
          yield* send(actor, { type: "RESET" } as never);
          yield* waitFor(actor, (snapshot) => snapshot.value === "idle");
          yield* send(actor, save("n2", "png") as never);
          assert.strictEqual(String(actor.getSnapshot().value), "idle");
          // A timeout burns it too.
          yield* send(actor, save("n3", "png") as never);
          yield* TestClock.adjust(`${SAVE_TIMEOUT_MS} millis`);
          yield* waitFor(actor, (snapshot) => snapshot.value === "failed");
          yield* send(actor, { type: "RESET" } as never);
          yield* waitFor(actor, (snapshot) => snapshot.value === "idle");
          yield* send(actor, save("n3", "png") as never);
          assert.strictEqual(String(actor.getSnapshot().value), "idle");
          assert.deepStrictEqual(actor.getSnapshot().context.spent, ["n1", "n2", "n3"]);
        }),
      ),
    ),
  );

  it.effect("fails with a timeout after 90 seconds without a capture reply", () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const actor = yield* createEffectActor(visualSaveMachine);
          yield* send(actor, save("n1", "png") as never);
          yield* TestClock.adjust(`${SAVE_TIMEOUT_MS - 1} millis`);
          assert.strictEqual(String(actor.getSnapshot().value), "capturing");
          yield* TestClock.adjust("1 millis");
          const done = yield* waitFor(actor, (snapshot) => snapshot.value === "failed");
          assert.strictEqual(done.context.failure, "timeout");
        }),
      ),
    ),
  );

  it.effect("does not time out a save that the viewer cancelled", () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const actor = yield* createEffectActor(visualSaveMachine);
          yield* send(actor, save("n1", "png") as never);
          yield* send(actor, { type: "CANCEL" } as never);
          yield* TestClock.adjust(`${SAVE_TIMEOUT_MS * 2} millis`);
          assert.strictEqual(String(actor.getSnapshot().value), "cancelled");
        }),
      ),
    ),
  );

  it.effect("fails a rasterizer refusal without handing out bytes", () =>
    Effect.gen(function* () {
      // The fake cannot turn PNG into JPEG, so a PDF save of a PNG page is refused.
      const settled = yield* play([
        save("n1", "pdf", "slides"),
        { type: "CAPTURED", nonce: "n1", captures: [{ mime: "image/png", bytes: goodPng }] },
      ]);
      assert.strictEqual(settled.value, "failed");
      assert.include(settled.failure ?? "", "cannot decode");
      assert.isUndefined(settled.output);
    }),
  );

  it.effect("limits a non-slide save to one picture", () =>
    Effect.gen(function* () {
      const page = { mime: "image/png", bytes: goodPng };
      const settled = yield* play([
        save("n1", "png"),
        { type: "CAPTURED", nonce: "n1", captures: [page, page] },
      ]);
      assert.strictEqual(settled.failure, "bad-capture-count");
    }),
  );
});
