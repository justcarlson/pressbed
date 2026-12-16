/// <reference lib="dom" />
/**
 * The `slides` page: a toolbar above the deck. The toolbar is an Effect UI component. The deck is
 * drawn by the controller inside a host element that a mount hands to the session, so typing on a
 * slide never goes through the Model; only what the toolbar shows does.
 */
import { Effect, Queue, Schema } from "effect";
import * as Stream from "effect/Stream";
import { Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { windowBridge } from "../doc/bridge.ts";
import { type SlidesFact, startSlidesSession } from "./session.ts";

const ACTIONS = [
  "add",
  "duplicate",
  "earlier",
  "later",
  "delete",
  "undo",
  "redo",
  "present",
  "keep-mine",
  "take-theirs",
] as const;
const Action = Schema.Literals(ACTIONS);

/** One thing the bar asks of the deck. `seq` makes each press a new value for the mount. */
const Order = Schema.Struct({ seq: Schema.Number, name: Schema.Literals(["", ...ACTIONS]) });
type Order = typeof Order.Type;

const Fact = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("status"),
    text: Schema.String,
    phase: Schema.Literals(["idle", "debouncing", "saving", "conflict"]),
    canEdit: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("reflect"),
    state: Schema.Struct({
      canEdit: Schema.Boolean,
      count: Schema.Number,
      index: Schema.Number,
      canUndo: Schema.Boolean,
      canRedo: Schema.Boolean,
      playing: Schema.Boolean,
    }),
  }),
]);

/** Hands the host element to a session and reports what it learns. A new `seq` is one new press. */
export const AttachSlides = Mount.makeStream(
  "AttachSlides",
  { args: { order: Order } },
  (node: HTMLElement, _args, changes) =>
    Stream.callback<SlidesFact>(
      Effect.fnUntraced(function* attach(queue) {
        const session = yield* startSlidesSession(node, windowBridge(), (fact) =>
          Queue.offerUnsafe(queue, fact),
        );
        let handled = 0;
        yield* Stream.runForEach(changes, ({ order }) =>
          Effect.sync(() => {
            if (order.seq <= handled) {
              return;
            }
            handled = order.seq;
            if (order.name === "keep-mine") {
              session.resolve("mine");
            } else if (order.name === "take-theirs") {
              session.resolve("theirs");
            } else if (order.name !== "") {
              session.act(order.name);
            }
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);

export const SlidesMessage = UiSchema.TaggedEnum({
  Pressed: { name: Action },
  Reported: { fact: Fact },
  Held: {},
});

type SlidesMessage = typeof SlidesMessage.Type;

const LABELS: Readonly<Record<(typeof ACTIONS)[number], string>> = {
  add: "Add slide",
  duplicate: "Duplicate",
  earlier: "Move earlier",
  later: "Move later",
  delete: "Delete",
  undo: "Undo",
  redo: "Redo",
  present: "Present",
  "keep-mine": "Keep mine",
  "take-theirs": "Take theirs",
};

export const SlidesEditor = Html.component({
  name: "SlidesEditor",
  props: Schema.Struct({}),
  model: Schema.Struct({
    order: Order,
    canEdit: Schema.Boolean,
    canUndo: Schema.Boolean,
    canRedo: Schema.Boolean,
    count: Schema.Number,
    index: Schema.Number,
    playing: Schema.Boolean,
    status: Schema.String,
    phase: Schema.Literals(["idle", "debouncing", "saving", "conflict"]),
  }),
  message: SlidesMessage,
}).make({
  init: () => ({
    order: { seq: 0, name: "" as const },
    canEdit: false,
    canUndo: false,
    canRedo: false,
    count: 0,
    index: 0,
    playing: false,
    status: "",
    phase: "idle" as const,
  }),
  update: {
    Pressed: ($, { name }) => $.evolve({ order: { seq: $.model.order.seq + 1, name } }),
    Held: ($) => $,
    Reported: ($, { fact }) =>
      fact.kind === "status"
        ? $.evolve({ status: fact.text, phase: fact.phase })
        : $.evolve(fact.state),
  },
  view: (h, model) => {
    const press = (name: (typeof ACTIONS)[number], disabled = false, extra = "") =>
      h.button
        .key(`tool-${name}`)
        .attrs({ type: "button", id: name, "data-cmd": name })
        .class(extra)
        .disabled(disabled)
        // The bar must not take the focus from the slide.
        .on("mousedown", SlidesMessage.Held(), { preventDefault: true })
        .on("click", SlidesMessage.Pressed({ name }))
        .children(LABELS[name]);

    const sep = (key: string) => h.span.key(key).class("sep");

    return h.div.class("slides-shell").children(
      h.div
        .attr("id", "bar")
        .attr("role", "toolbar")
        .attr("aria-label", "Slides")
        .children(
          model.canEdit
            ? [
                press("add"),
                press("duplicate"),
                press("earlier", model.index <= 0),
                press("later", model.index >= model.count - 1),
                press("delete", model.count <= 1),
                sep("sep-1"),
                press("undo", !model.canUndo),
                press("redo", !model.canRedo),
                sep("sep-2"),
              ]
            : [h.span.key("no-tools")],
          press("present"),
          model.phase === "conflict"
            ? h.span.key("resolve").children(press("keep-mine"), press("take-theirs"))
            : h.span.key("no-resolve"),
          h.span.key("hint").attr("id", "hint").prop("hidden", model.canEdit).children("View only"),
          h.span.key("status").attr("id", "status").attr("role", "status").children(model.status),
        ),
      // The deck is built inside this element by the session; Effect UI renders it childless.
      h.div
        .key("host")
        .attr("id", "slides-host")
        .onMount(
          AttachSlides({ order: model.order }).pipe(
            Mount.map((fact) => SlidesMessage.Reported({ fact })),
          ),
        ),
    );
  },
});
