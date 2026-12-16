/// <reference lib="dom" />
/**
 * The `doc` editor page: a bar above one writing surface. The bar is an Effect UI component. The
 * surface is a contentEditable element that a mount hands to the session, so typing never goes
 * through the Model; only what the bar shows does.
 */
import { Effect, Queue, Schema } from "effect";
import * as Stream from "effect/Stream";
import { Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { windowBridge } from "./bridge.ts";
import { BLOCKS, blockName, iconPath } from "./controller.ts";
import { type DocFact, startDocSession } from "./session.ts";

/** One thing the bar asks of the session. `seq` makes each press a new value for the mount. */
const CELLS = Schema.Literals(["row+", "col+", "row-", "col-"]);
const MEDIA = Schema.Literals(["small", "medium", "wide", "left", "right", "delete"]);
const CHOICE = Schema.Literals(["mine", "theirs"]);

const Order = Schema.Union([
  Schema.Struct({ seq: Schema.Number, kind: Schema.Literal("command"), name: Schema.String }),
  Schema.Struct({ seq: Schema.Number, kind: Schema.Literal("reshape"), name: CELLS }),
  Schema.Struct({ seq: Schema.Number, kind: Schema.Literal("restyle"), name: MEDIA }),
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
  }),
  Schema.Struct({
    kind: Schema.Literal("reflect"),
    state: Schema.Struct({
      on: Schema.Array(Schema.String),
      block: Schema.String,
      inCell: Schema.Boolean,
      media: Schema.Boolean,
    }),
  }),
]);

/**
 * Hands the host element to a session and reports what it learns. The orders arrive as args: a
 * render with a new `seq` is one new press.
 */
export const AttachDoc = Mount.makeStream(
  "AttachDoc",
  { args: { order: Order } },
  (node: HTMLElement, _args, changes) =>
    Stream.callback<DocFact>(
      Effect.fnUntraced(function* attach(queue) {
        const session = yield* startDocSession(node, windowBridge(), (fact) =>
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
            } else if (order.kind === "reshape") {
              session.reshape(order.name);
            } else if (order.kind === "restyle") {
              session.restyle(order.name);
            } else {
              session.resolve(order.name);
            }
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);

export const DocMessage = UiSchema.TaggedEnum({
  Pressed: { name: Schema.String },
  ChoseBlock: { value: Schema.String },
  Reshaped: { name: CELLS },
  Restyled: { name: MEDIA },
  Resolved: { name: CHOICE },
  Reported: { fact: Fact },
  Held: {},
});

const LETTER: Readonly<Record<string, string>> = {
  bold: "B",
  italic: "I",
  underline: "U",
  strikeThrough: "S",
};

type DocMessage = typeof DocMessage.Type;

export const DocEditor = Html.component({
  name: "DocEditor",
  props: Schema.Struct({}),
  model: Schema.Struct({
    order: Order,
    status: Schema.String,
    phase: Phase,
    canEdit: Schema.Boolean,
    on: Schema.Array(Schema.String),
    block: Schema.String,
    inCell: Schema.Boolean,
    media: Schema.Boolean,
  }),
  message: DocMessage,
}).make({
  init: () => ({
    order: NO_ORDER,
    status: "",
    phase: "idle" as const,
    canEdit: false,
    on: [] as ReadonlyArray<string>,
    block: "p",
    inCell: false,
    media: false,
  }),
  update: {
    Pressed: ($, { name }) =>
      $.evolve({ order: { seq: $.model.order.seq + 1, kind: "command", name } }),
    ChoseBlock: ($, { value }) =>
      $.evolve({ order: { seq: $.model.order.seq + 1, kind: "command", name: value } }),
    Reshaped: ($, { name }) =>
      $.evolve({ order: { seq: $.model.order.seq + 1, kind: "reshape", name } }),
    Restyled: ($, { name }) =>
      $.evolve({ order: { seq: $.model.order.seq + 1, kind: "restyle", name } }),
    Resolved: ($, { name }) =>
      $.evolve({ order: { seq: $.model.order.seq + 1, kind: "resolve", name } }),
    Held: ($) => $,
    Reported: ($, { fact }) =>
      fact.kind === "status"
        ? $.evolve({ status: fact.text, phase: fact.phase, canEdit: fact.canEdit })
        : $.evolve({
            on: fact.state.on,
            block: fact.state.block,
            inCell: fact.state.inCell,
            media: fact.state.media,
          }),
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
        .children(h.path.attr("d", iconPath(name)));

    const tool = (name: string, label: string) =>
      h.button
        .key(`tool-${name}`)
        .attrs({
          type: "button",
          title: label,
          "aria-label": label,
          "aria-pressed": model.on.includes(name) ? "true" : "false",
          "data-cmd": name,
        })
        .class(model.on.includes(name) ? "on" : "")
        .disabled(!model.canEdit)
        // The bar must not take the caret from the writing.
        .on("mousedown", DocMessage.Held(), { preventDefault: true })
        .on("click", DocMessage.Pressed({ name }))
        .children(iconPath(name) === "" ? (LETTER[name] ?? label) : icon(name));

    const sep = (key: string) => h.span.key(key).class("sep");

    const small = (key: string, label: string, message: DocMessage) =>
      h.button
        .key(key)
        .attrs({ type: "button", title: label, "aria-label": label })
        .on("mousedown", DocMessage.Held(), { preventDefault: true })
        .on("click", message)
        .children(label);

    return h.div.class("doc-app").children(
      h.div
        .attr("id", "bar")
        .attr("role", "toolbar")
        .attr("aria-label", "Formatting")
        .prop("hidden", !model.canEdit)
        .children(
          tool("undo", "Undo"),
          tool("redo", "Redo"),
          sep("sep-1"),
          h.select
            .key("block")
            .attrs({ id: "block", "aria-label": "Paragraph style" })
            .value(BLOCKS.some(([key]) => key === model.block) ? model.block : "p")
            .on("change", ({ value }) => DocMessage.ChoseBlock({ value }))
            .children(
              ["p", "h1", "h2", "h3", "blockquote", "pre"].map((key) =>
                h.option.key(`opt-${key}`).attr("value", key).children(blockName(key)),
              ),
            ),
          sep("sep-2"),
          tool("bold", "Bold"),
          tool("italic", "Italic"),
          tool("underline", "Underline"),
          tool("strikeThrough", "Strikethrough"),
          tool("code", "Code"),
          tool("link", "Link"),
          sep("sep-3"),
          tool("ul", "Bulleted list"),
          tool("ol", "Numbered list"),
          tool("todo", "Checklist"),
          sep("sep-4"),
          tool("table", "Table"),
          tool("image", "Picture or video"),
          tool("embed", "YouTube or Vimeo"),
          tool("hr", "Divider"),
          h.span.key("status").attr("id", "status").attr("role", "status").children(model.status),
        ),
      model.canEdit && model.inCell
        ? h.div
            .key("cells")
            .attr("id", "cells")
            .class("sheet-tools")
            .children(
              small("cell-row+", "Add row", DocMessage.Reshaped({ name: "row+" })),
              small("cell-col+", "Add column", DocMessage.Reshaped({ name: "col+" })),
              small("cell-row-", "Delete row", DocMessage.Reshaped({ name: "row-" })),
              small("cell-col-", "Delete column", DocMessage.Reshaped({ name: "col-" })),
            )
        : h.span.key("no-cells"),
      model.canEdit && model.media
        ? h.div
            .key("media-tools")
            .attr("id", "media-tools")
            .class("sheet-tools")
            .children(
              small("media-small", "Small", DocMessage.Restyled({ name: "small" })),
              small("media-medium", "Medium", DocMessage.Restyled({ name: "medium" })),
              small("media-wide", "Wide", DocMessage.Restyled({ name: "wide" })),
              small("media-left", "Float left", DocMessage.Restyled({ name: "left" })),
              small("media-right", "Float right", DocMessage.Restyled({ name: "right" })),
              small("media-delete", "Remove", DocMessage.Restyled({ name: "delete" })),
            )
        : h.span.key("no-media"),
      model.phase === "conflict"
        ? h.div
            .key("conflict")
            .attr("id", "conflict")
            .attr("role", "alert")
            .class("sheet-tools")
            .children(
              h.button
                .key("keep-mine")
                .attr("type", "button")
                .on("click", DocMessage.Resolved({ name: "mine" }))
                .children("Keep mine"),
              h.button
                .key("use-theirs")
                .attr("type", "button")
                .on("click", DocMessage.Resolved({ name: "theirs" }))
                .children("Use theirs"),
            )
        : h.span.key("no-conflict"),
      // The writing surface is built inside this element by the session; Effect UI renders it childless.
      h.div
        .key("host")
        .attr("id", "doc-host")
        .onMount(
          AttachDoc({ order: model.order }).pipe(
            Mount.map((fact) => DocMessage.Reported({ fact })),
          ),
        ),
    );
  },
});
