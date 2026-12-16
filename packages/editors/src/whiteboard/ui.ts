/// <reference lib="dom" />
/**
 * The `whiteboard` page: a toolbar above one board. The toolbar is an Effect UI component. The
 * board is drawn by the controller inside a host element that a mount hands to the session, so a
 * drag never goes through the Model; only what the toolbar shows does.
 */
import { Effect, Queue, Schema } from "effect";
import * as Stream from "effect/Stream";
import { Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { windowBoardDb } from "./bridge.ts";
import { FILLS } from "./shapes.ts";
import { type BoardFact, startBoardSession } from "./session.ts";

const ACTIONS = [
  "add-note",
  "add-box",
  "add-text",
  "arrow",
  "pen",
  "delete",
  "fit",
  "undo",
  "redo",
  ...FILLS.map((fill) => `fill-${fill}` as const),
] as const;
const Action = Schema.Literals(ACTIONS);

/** One thing the bar asks of the board. `seq` makes each press a new value for the mount. */
const Order = Schema.Struct({ seq: Schema.Number, name: Schema.Literals(["", ...ACTIONS]) });
type Order = typeof Order.Type;

const Fact = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("state"),
    state: Schema.Struct({
      canEdit: Schema.Boolean,
      canUndo: Schema.Boolean,
      canRedo: Schema.Boolean,
      selected: Schema.Literals(["none", "node", "other"]),
      fill: Schema.Literals(["", ...FILLS]),
      pen: Schema.Boolean,
      arrowing: Schema.Boolean,
      arrowFrom: Schema.Boolean,
      hint: Schema.String,
    }),
  }),
  Schema.Struct({ kind: Schema.Literal("error"), text: Schema.String }),
]);

/** Hands the host element to a session and reports what it learns. A new `seq` is one new press. */
export const AttachBoard = Mount.makeStream(
  "AttachBoard",
  { args: { order: Order } },
  (node: HTMLElement, _args, changes) =>
    Stream.callback<BoardFact>(
      Effect.fnUntraced(function* attach(queue) {
        const session = yield* startBoardSession(node, windowBoardDb(), (fact) =>
          Queue.offerUnsafe(queue, fact),
        );
        let handled = 0;
        yield* Stream.runForEach(changes, ({ order }) =>
          Effect.sync(() => {
            if (order.seq <= handled) {
              return;
            }
            handled = order.seq;
            if (order.name !== "") {
              session.act(order.name);
            }
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);

export const BoardMessage = UiSchema.TaggedEnum({
  Pressed: { name: Action },
  Reported: { fact: Fact },
  Held: {},
});

type BoardMessage = typeof BoardMessage.Type;

const LABELS: Readonly<Record<string, string>> = {
  "add-note": "Note",
  "add-box": "Box",
  "add-text": "Text",
  arrow: "Arrow",
  pen: "Draw",
  delete: "Delete",
  fit: "Fit",
  undo: "Undo",
  redo: "Redo",
};

export const WhiteboardEditor = Html.component({
  name: "WhiteboardEditor",
  props: Schema.Struct({}),
  model: Schema.Struct({
    order: Order,
    canEdit: Schema.Boolean,
    canUndo: Schema.Boolean,
    canRedo: Schema.Boolean,
    selected: Schema.Literals(["none", "node", "other"]),
    fill: Schema.Literals(["", ...FILLS]),
    pen: Schema.Boolean,
    arrowing: Schema.Boolean,
    arrowFrom: Schema.Boolean,
    hint: Schema.String,
    error: Schema.String,
  }),
  message: BoardMessage,
}).make({
  init: () => ({
    order: { seq: 0, name: "" as const },
    canEdit: false,
    canUndo: false,
    canRedo: false,
    selected: "none" as const,
    fill: "" as const,
    pen: false,
    arrowing: false,
    arrowFrom: false,
    hint: "",
    error: "",
  }),
  update: {
    Pressed: ($, { name }) => $.evolve({ order: { seq: $.model.order.seq + 1, name } }),
    Held: ($) => $,
    Reported: ($, { fact }) =>
      fact.kind === "state"
        ? $.evolve({ ...fact.state, error: "" })
        : $.evolve({ error: fact.text }),
  },
  view: (h, model) => {
    const press = (name: (typeof ACTIONS)[number], extra = "", disabled = false) =>
      h.button
        .key(`tool-${name}`)
        .attrs({ type: "button", id: name, "data-cmd": name, "aria-label": LABELS[name] ?? name })
        .class(extra)
        .disabled(disabled)
        // The bar must not take the focus from the board.
        .on("mousedown", BoardMessage.Held(), { preventDefault: true })
        .on("click", BoardMessage.Pressed({ name }))
        .children(LABELS[name] ?? name);

    const sep = (key: string) => h.span.key(key).class("sep");

    return h.div.class("whiteboard-app").children(
      h.div
        .attr("id", "bar")
        .attr("role", "toolbar")
        .attr("aria-label", "Whiteboard")
        .children(
          model.canEdit
            ? [
                press("add-note"),
                press("add-box"),
                press("add-text"),
                press("arrow", model.arrowFrom ? "on from" : model.arrowing ? "on" : ""),
                press("pen", model.pen ? "on" : ""),
                sep("sep-1"),
                model.selected === "node"
                  ? h.span
                      .key("fills")
                      .attr("id", "fill")
                      .children(
                        FILLS.map((fill) =>
                          h.button
                            .key(`fill-${fill}`)
                            .attrs({
                              type: "button",
                              "data-fill": fill,
                              "aria-label": `Colour ${fill}`,
                              "aria-pressed": model.fill === fill ? "true" : "false",
                            })
                            .class(`swatch ${fill}${model.fill === fill ? " on" : ""}`)
                            .on("mousedown", BoardMessage.Held(), { preventDefault: true })
                            .on("click", BoardMessage.Pressed({ name: `fill-${fill}` }))
                            .children(fill),
                        ),
                      )
                  : h.span.key("no-fills"),
                press("delete", "", model.selected === "none"),
                press("undo", "", !model.canUndo),
                press("redo", "", !model.canRedo),
                sep("sep-2"),
              ]
            : [h.span.key("no-tools")],
          press("fit"),
          h.span
            .key("hint")
            .attr("id", "hint")
            .prop("hidden", model.hint === "")
            .children(model.hint),
          h.span
            .key("status")
            .attr("id", "status")
            .attr("role", "status")
            .prop("hidden", model.error === "")
            .children(model.error),
        ),
      // The board is built inside this element by the session; Effect UI renders it childless.
      h.div
        .key("host")
        .attr("id", "board-host")
        .onMount(
          AttachBoard({ order: model.order }).pipe(
            Mount.map((fact) => BoardMessage.Reported({ fact })),
          ),
        ),
    );
  },
});
