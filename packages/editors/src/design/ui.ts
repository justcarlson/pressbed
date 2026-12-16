/// <reference lib="dom" />
/**
 * The `design` editor page: a bar above the canvas and its panel. The bar is an Effect UI component.
 * The canvas is built by the session inside a host element that a mount hands over, so dragging and
 * zooming never go through the Model; only what the bar shows does.
 */
import { Effect, Queue, Schema } from "effect";
import * as Stream from "effect/Stream";
import { Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { windowDesignBridge } from "./bridge.ts";
import { type DesignFact, startDesignSession } from "./session.ts";

const CHOICE = Schema.Literals(["mine", "theirs"]);

/** One thing the bar asks of the session. `seq` makes each press a new value for the mount. */
const Order = Schema.Union([
  Schema.Struct({ seq: Schema.Number, kind: Schema.Literal("command"), name: Schema.String }),
  Schema.Struct({ seq: Schema.Number, kind: Schema.Literal("resolve"), name: CHOICE }),
]);
type Order = typeof Order.Type;

const NO_ORDER: Order = { seq: 0, kind: "command", name: "" };

const Phase = Schema.Literals(["idle", "debouncing", "saving", "conflict"]);

/** What the session reports, as a Schema: the mount's facts are messages. */
const Fact = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("status"),
    text: Schema.String,
    phase: Phase,
    canEdit: Schema.Boolean,
    mineFailed: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("reflect"),
    zoom: Schema.Number,
    playing: Schema.Boolean,
  }),
]);

/**
 * Hands the host element to a session and reports what it learns. The orders arrive as args: a
 * render with a new `seq` is one new press.
 */
export const AttachDesign = Mount.makeStream(
  "AttachDesign",
  { args: { order: Order } },
  (node: HTMLElement, _args, changes) =>
    Stream.callback<DesignFact>(
      Effect.fnUntraced(function* attach(queue) {
        const session = yield* startDesignSession(node, windowDesignBridge(), (fact) =>
          Queue.offerUnsafe(queue, fact),
        );
        let handled = 0;
        yield* Stream.runForEach(changes, ({ order }) =>
          Effect.sync(() => {
            if (order.seq <= handled) {
              return;
            }
            handled = order.seq;
            if (order.kind === "command") {
              session.command(order.name);
            } else {
              session.resolve(order.name);
            }
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);

export const DesignMessage = UiSchema.TaggedEnum({
  Pressed: { name: Schema.String },
  Resolved: { name: CHOICE },
  Reported: { fact: Fact },
  Held: {},
});

type DesignMessage = typeof DesignMessage.Type;

const ICONS: Readonly<Record<string, string>> = {
  "add-board": "M2 3h12v10H2z M8 6v4 M6 8h4",
  "add-note": "M3 2h10v9l-3 3H3z M10 14v-3h3",
  play: "M4 3l9 5-9 5z",
  "zoom-out": "M3 8h10",
  "zoom-in": "M3 8h10 M8 3v10",
  fit: "M2 6V2h4 M10 2h4v4 M14 10v4h-4 M6 14H2v-4",
  undo: "M3 7h7a3 3 0 010 6H6 M6 4L3 7l3 3",
  redo: "M13 7H6a3 3 0 000 6h4 M10 4l3 3-3 3",
};

export const DesignEditor = Html.component({
  name: "DesignEditor",
  props: Schema.Struct({}),
  model: Schema.Struct({
    order: Order,
    status: Schema.String,
    phase: Phase,
    canEdit: Schema.Boolean,
    mineFailed: Schema.Boolean,
    zoom: Schema.Number,
    playing: Schema.Boolean,
  }),
  message: DesignMessage,
}).make({
  init: () => ({
    order: NO_ORDER,
    status: "",
    phase: "idle" as const,
    canEdit: false,
    mineFailed: false,
    zoom: 1,
    playing: false,
  }),
  update: {
    Pressed: ($, { name }) =>
      $.evolve({ order: { seq: $.model.order.seq + 1, kind: "command", name } }),
    Resolved: ($, { name }) =>
      $.evolve({ order: { seq: $.model.order.seq + 1, kind: "resolve", name } }),
    Held: ($) => $,
    Reported: ($, { fact }) =>
      fact.kind === "status"
        ? $.evolve({
            status: fact.text,
            phase: fact.phase,
            canEdit: fact.canEdit,
            mineFailed: fact.mineFailed,
          })
        : $.evolve({ zoom: fact.zoom, playing: fact.playing }),
  },
  view: (h, model) => {
    const icon = (name: string) =>
      h.svg
        .attrs({
          width: "16",
          height: "16",
          viewBox: "0 0 16 16",
          fill: "none",
          stroke: "currentColor",
          "stroke-width": "1.5",
          "stroke-linecap": "round",
          "stroke-linejoin": "round",
          "aria-hidden": "true",
        })
        .children(h.path.attr("d", ICONS[name] ?? ""));

    const tool = (id: string, name: string, label: string, disabled: boolean) =>
      h.button
        .key(`tool-${name}`)
        .attrs({ id, type: "button", title: label, "aria-label": label, "data-cmd": name })
        .disabled(disabled)
        .on("mousedown", DesignMessage.Held(), { preventDefault: true })
        .on("click", DesignMessage.Pressed({ name }))
        .children(icon(name));

    return h.div.class("design-app").children(
      h.div
        .attr("id", "bar")
        .attr("role", "toolbar")
        .attr("aria-label", "Canvas")
        .children(
          model.canEdit
            ? h.span
                .key("edit-tools")
                .class("design-tools")
                .children(
                  tool("add-board", "add-board", "Add artboard", false),
                  tool("add-note", "add-note", "Add note", false),
                  tool("undo", "undo", "Undo", false),
                  tool("redo", "redo", "Redo", false),
                )
            : h.span.key("no-edit-tools"),
          tool("play", "play", "Play", false),
          h.span.key("grow").class("grow"),
          h.span.key("status").attr("id", "status").attr("role", "status").children(model.status),
          // Inside the bar, so the grid still sees only the canvas and the panel below it.
          model.phase === "conflict"
            ? h.span
                .key("conflict")
                .attr("id", "conflict")
                .attr("role", "alert")
                .children(
                  h.button
                    .key("keep-mine")
                    .attr("type", "button")
                    .on("click", DesignMessage.Resolved({ name: "mine" }))
                    .children("Keep mine"),
                  h.button
                    .key("use-theirs")
                    .attr("type", "button")
                    .on("click", DesignMessage.Resolved({ name: "theirs" }))
                    .children("Use theirs"),
                )
            : h.span.key("no-conflict").attr("hidden", ""),
          tool("out", "zoom-out", "Zoom out", false),
          h.span
            .key("zoom")
            .attr("id", "zoom")
            .children(`${Math.round(model.zoom * 100)}%`),
          tool("in", "zoom-in", "Zoom in", false),
          tool("fit", "fit", "Fit", false),
        ),
      // The canvas is built inside this element by the session; Effect UI renders it childless.
      h.div
        .key("host")
        .attr("id", "design-host")
        .onMount(
          AttachDesign({ order: model.order }).pipe(
            Mount.map((fact) => DesignMessage.Reported({ fact })),
          ),
        ),
    );
  },
});
