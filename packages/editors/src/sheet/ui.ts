/// <reference lib="dom" />
/**
 * The `sheet` editor page: a bar above the grid. The bar is an Effect UI component. The grid is
 * built by a session that a mount hands the host element to, so typing in a cell never goes
 * through the Model; only what the bar shows does.
 */
import { Effect, Queue, Schema } from "effect";
import * as Stream from "effect/Stream";
import { Mount, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { windowBridge as artifactBridge } from "../doc/bridge.ts";
import { windowBridge as sheetBridge } from "./bridge.ts";
import { type SheetFact, startSheetSession } from "./session.ts";

const COMMAND = Schema.Literals([
  "undo",
  "redo",
  "row+",
  "row-",
  "col+",
  "col-",
  "import",
  "export",
  "checkpoint",
]);
const CHOICE = Schema.Literals(["mine", "theirs"]);

/** One thing the bar asks of the session. `seq` makes each press a new value for the mount. */
const Order = Schema.Union([
  Schema.Struct({ seq: Schema.Number, kind: Schema.Literal("command"), name: COMMAND }),
  Schema.Struct({ seq: Schema.Number, kind: Schema.Literal("rename"), name: Schema.String }),
  Schema.Struct({ seq: Schema.Number, kind: Schema.Literal("resolve"), name: CHOICE }),
]);
type Order = typeof Order.Type;

const NO_ORDER: Order = { seq: 0, kind: "resolve", name: "mine" };

const Phase = Schema.Literals(["loading", "readonly", "saved", "saving", "error", "conflict"]);

/** What the session reports, as a Schema: the mount's facts are messages. */
const Fact = Schema.Struct({
  kind: Schema.Literal("status"),
  phase: Phase,
  text: Schema.String,
  canEdit: Schema.Boolean,
  canUndo: Schema.Boolean,
  canRedo: Schema.Boolean,
  title: Schema.String,
});

/**
 * Hands the host element to a session and reports what it learns. The orders arrive as args: a
 * render with a new `seq` is one new press. The first order is never run: it is the empty one.
 */
export const AttachSheet = Mount.makeStream(
  "AttachSheet",
  { args: { order: Order } },
  (node: HTMLElement, _args, changes) =>
    Stream.callback<SheetFact>(
      Effect.fnUntraced(function* attach(queue) {
        const session = yield* startSheetSession(
          node,
          { sheet: sheetBridge(), artifact: artifactBridge() },
          (fact) => Queue.offerUnsafe(queue, fact),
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
            } else if (order.kind === "rename") {
              session.rename(order.name);
            } else {
              session.resolve(order.name);
            }
          }),
        ).pipe(Effect.forkScoped);
      }),
    ),
);

export const SheetMessage = UiSchema.TaggedEnum({
  Pressed: { name: COMMAND },
  Renamed: { value: Schema.String },
  Resolved: { name: CHOICE },
  Reported: { fact: Fact },
});

type SheetMessage = typeof SheetMessage.Type;

/** 16-pixel icons. Paths are constants, so nothing here is user text. */
const ICON: Readonly<Record<string, string>> = {
  undo: "M3 6.5h6.5a3.5 3.5 0 0 1 0 7H6M3 6.5l3-3M3 6.5l3 3",
  redo: "M13 6.5H6.5a3.5 3.5 0 0 0 0 7H10M13 6.5l-3-3M13 6.5l-3 3",
  "row+": "M2.5 3.5h11v5h-11zM8 10.5v4M6 12.5h4",
  "row-": "M2.5 3.5h11v5h-11zM6 12.5h4",
  "col+": "M3.5 2.5h5v11h-5zM10.5 8h4M12.5 6v4",
  "col-": "M3.5 2.5h5v11h-5zM10.5 8h4",
  import: "M8 2.5v8M5 7.5l3 3 3-3M3 13.5h10",
  export: "M8 10.5v-8M5 5.5l3-3 3 3M3 13.5h10",
  checkpoint: "M3 8.5l3.5 3.5L13 4.5",
};

const LABEL: Readonly<Record<string, string>> = {
  undo: "Undo",
  redo: "Redo",
  "row+": "Add row",
  "row-": "Delete row",
  "col+": "Add column",
  "col-": "Delete column",
  import: "Import CSV",
  export: "Export CSV",
  checkpoint: "Save checkpoint",
};

export const SheetEditor = Html.component({
  name: "SheetEditor",
  props: Schema.Struct({}),
  model: Schema.Struct({
    order: Order,
    status: Schema.String,
    phase: Phase,
    canEdit: Schema.Boolean,
    canUndo: Schema.Boolean,
    canRedo: Schema.Boolean,
    title: Schema.String,
  }),
  message: SheetMessage,
}).make({
  init: () => ({
    order: NO_ORDER,
    status: "",
    phase: "loading" as const,
    canEdit: false,
    canUndo: false,
    canRedo: false,
    title: "",
  }),
  update: {
    Pressed: ($, { name }) =>
      $.evolve({ order: { seq: $.model.order.seq + 1, kind: "command", name } }),
    Renamed: ($, { value }) =>
      $.evolve({
        order: { seq: $.model.order.seq + 1, kind: "rename", name: value },
        title: value,
      }),
    Resolved: ($, { name }) =>
      $.evolve({ order: { seq: $.model.order.seq + 1, kind: "resolve", name } }),
    Reported: ($, { fact }) =>
      $.evolve({
        status: fact.text,
        phase: fact.phase,
        canEdit: fact.canEdit,
        canUndo: fact.canUndo,
        canRedo: fact.canRedo,
        title: fact.title,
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
        .children(h.path.attr("d", ICON[name] ?? ""));

    /** An editing tool: absent from the page, not only disabled, while the sheet cannot be edited. */
    const tool = (name: typeof COMMAND.Type, enabled: boolean) =>
      h.button
        .key(`tool-${name}`)
        .attrs({
          type: "button",
          title: LABEL[name] ?? name,
          "aria-label": LABEL[name] ?? name,
          "data-cmd": name,
        })
        .prop("hidden", !model.canEdit)
        .disabled(!model.canEdit || !enabled)
        .on("click", SheetMessage.Pressed({ name }))
        .children(icon(name));

    const sep = (key: string) => h.span.key(key).class("sep");

    return h.div.class("sheet-app").children(
      h.div.attr("id", "tools").children(
        h.input
          .key("title")
          .attrs({
            id: "title",
            type: "text",
            "aria-label": "Sheet title",
            autocomplete: "off",
            spellcheck: "false",
            maxlength: "120",
            value: model.title,
          })
          .disabled(!model.canEdit)
          .on("change", ({ value }) => SheetMessage.Renamed({ value })),
        h.div
          .key("format")
          .attr("id", "format")
          .attr("role", "toolbar")
          .attr("aria-label", "Sheet tools")
          .children(
            tool("undo", model.canUndo),
            tool("redo", model.canRedo),
            sep("sep-1"),
            tool("row+", true),
            tool("row-", true),
            tool("col+", true),
            tool("col-", true),
            sep("sep-2"),
            tool("import", true),
            // A copy of the sheet is no change to it: anyone who can read can export.
            h.button
              .key("tool-export")
              .attrs({
                type: "button",
                title: LABEL["export"] ?? "Export",
                "aria-label": LABEL["export"] ?? "Export",
                "data-cmd": "export",
              })
              .disabled(model.phase === "loading")
              .on("click", SheetMessage.Pressed({ name: "export" }))
              .children(icon("export")),
            tool("checkpoint", true),
          ),
        h.span.key("status").attr("id", "status").attr("role", "status").children(model.status),
      ),
      model.phase === "conflict" && model.canEdit
        ? h.div
            .key("conflict")
            .attr("id", "conflict")
            .attr("role", "alert")
            .class("sheet-tools")
            .children(
              h.button
                .key("keep-mine")
                .attr("type", "button")
                .on("click", SheetMessage.Resolved({ name: "mine" }))
                .children("Keep mine"),
              h.button
                .key("use-theirs")
                .attr("type", "button")
                .on("click", SheetMessage.Resolved({ name: "theirs" }))
                .children("Use theirs"),
            )
        : h.span.key("no-conflict"),
      // The grid is built inside this element by the session; Effect UI renders it childless.
      h.div
        .key("host")
        .attr("id", "sheet-host")
        .onMount(
          AttachSheet({ order: model.order }).pipe(
            Mount.map((fact) => SheetMessage.Reported({ fact })),
          ),
        ),
    );
  },
});
