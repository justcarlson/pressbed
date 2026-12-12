// @vitest-environment happy-dom
import { assert, layer } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import {
  PbAlertDialog,
  PbDialog,
  PbMenu,
  PbSelect,
  PbTabs,
} from "../../src/design-system/index.ts";

const Msg = UiSchema.TaggedEnum({
  SetOpen: { open: Schema.Boolean },
  Confirmed: {},
  Picked: { value: Schema.String },
});
const Model = Schema.Struct({
  open: Schema.Boolean,
  confirmed: Schema.Number,
  value: Schema.NullOr(Schema.String),
});
const init = () => ({ open: false, confirmed: 0, value: null });
const update = {
  SetOpen: ($: { readonly model: typeof Model.Type }, { open }: { readonly open: boolean }) => ({
    ...$.model,
    open,
  }),
};

const DialogHarness = Html.component({
  name: "DialogHarness",
  props: Schema.Struct({ topLayer: Schema.Boolean }),
  model: Model,
  message: Msg,
}).make({
  init,
  update: {
    ...update,
    Confirmed: ($) => $.model,
    Picked: ($) => $.model,
  },
  view: (h, model) =>
    PbDialog(h, {
      open: model.open,
      title: "Share settings",
      description: "Who can read this draft.",
      trigger: "Open settings",
      topLayer: h.props.topLayer,
      onOpenChange: (open) => Msg.SetOpen({ open }),
      children: [h.p.children("Body text")],
      footer: [h.button.on("click", Msg.SetOpen({ open: false })).children("Done")],
    }),
});

const AlertHarness = Html.component({ name: "AlertHarness", model: Model, message: Msg }).make({
  init,
  update: {
    ...update,
    Confirmed: ($) => ({ ...$.model, open: false, confirmed: $.model.confirmed + 1 }),
    Picked: ($) => $.model,
  },
  view: (h, model) =>
    h.div.children(
      h.output.children(`confirmed ${model.confirmed}`),
      PbAlertDialog(h, {
        open: model.open,
        title: "Delete draft?",
        description: "This cannot be undone.",
        trigger: "Delete",
        confirmLabel: "Delete forever",
        destructive: true,
        onOpenChange: (open) => Msg.SetOpen({ open }),
        onConfirm: Msg.Confirmed(),
      }),
    ),
});

const items = [
  { value: "private", label: "Private" },
  { value: "team", label: "Team" },
  { value: "public", label: "Public" },
];

const PickHarness = Html.component({
  name: "PickHarness",
  props: Schema.Struct({ kind: Schema.Literals(["select", "menu", "tabs"]) }),
  model: Model,
  message: Msg,
}).make({
  init,
  update: {
    ...update,
    Confirmed: ($) => $.model,
    Picked: ($, { value }) => ({ ...$.model, open: false, value }),
  },
  view: (h, model) =>
    h.div.children(
      h.output.children(`value ${model.value ?? "none"}`),
      h.props.kind === "select"
        ? PbSelect(h, {
            open: model.open,
            value: model.value,
            items,
            label: "Visibility",
            placeholder: "Choose",
            onOpenChange: (open) => Msg.SetOpen({ open }),
            onPick: (value) => Msg.Picked({ value }),
          })
        : h.props.kind === "menu"
          ? PbMenu(h, {
              open: model.open,
              items: [...items, { value: "delete", label: "Delete", destructive: true }],
              label: "Actions",
              onOpenChange: (open) => Msg.SetOpen({ open }),
              onPick: (value) => Msg.Picked({ value }),
            })
          : PbTabs(h, {
              value: model.value ?? "private",
              tabs: items,
              label: "Visibility",
              onSelect: (value) => Msg.Picked({ value }),
              children: [h.p.children(`panel ${model.value ?? "private"}`)],
            }),
    ),
});

const output = HtmlLocator.role("status");

layer(TestHost.layer(), { buildPerTest: true })("design-system overlays", (it) => {
  it.effect("PbDialog opens from its trigger and closes from the footer", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(DialogHarness, { topLayer: true });
      yield* play.expect(HtmlLocator.role("dialog")).toBeAbsent();
      yield* play.click(HtmlLocator.role("button", { name: "Open settings" }));
      yield* play.expect(HtmlLocator.role("dialog", { name: "Share settings" })).toExist();
      yield* play.expect(Locator.text("Body text")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Done" }));
      yield* play.expect(HtmlLocator.role("dialog")).toBeAbsent();
    }),
  );

  it.effect("PbAlertDialog focuses Cancel first and confirms once", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AlertHarness, {});
      yield* play.click(HtmlLocator.role("button", { name: "Delete" }));
      yield* play.expect(HtmlLocator.role("alertdialog", { name: "Delete draft?" })).toExist();
      // The kit marks the initial-focus target; the browser host moves focus to it on open.
      yield* play
        .expect(HtmlLocator.role("button", { name: "Cancel" }))
        .toHaveAttribute("autofocus", "");
      yield* play
        .expect(HtmlLocator.role("button", { name: "Delete forever" }))
        .toHaveAttribute("autofocus", false);
      yield* play.click(HtmlLocator.role("button", { name: "Delete forever" }));
      yield* play.expect(HtmlLocator.role("alertdialog")).toBeAbsent();
      yield* play.expect(output).toHaveText("confirmed 1");
    }),
  );

  it.effect("PbAlertDialog Cancel closes without confirming", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(AlertHarness, {});
      yield* play.click(HtmlLocator.role("button", { name: "Delete" }));
      yield* play.click(HtmlLocator.role("button", { name: "Cancel" }));
      yield* play.expect(HtmlLocator.role("alertdialog")).toBeAbsent();
      yield* play.expect(output).toHaveText("confirmed 0");
    }),
  );

  it.effect("PbSelect picks a value and shows it on the trigger", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(PickHarness, { kind: "select" });
      yield* play.click(HtmlLocator.role("combobox"));
      yield* play.click(HtmlLocator.role("option", { name: "Team" }));
      yield* play.expect(output).toHaveText("value team");
      yield* play.expect(HtmlLocator.role("combobox")).toHaveText(/Team/u);
    }),
  );

  it.effect("PbMenu reports the picked item", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(PickHarness, { kind: "menu" });
      yield* play.click(HtmlLocator.role("button", { name: "Actions" }));
      yield* play.expect(HtmlLocator.role("menuitem")).toHaveCount(4);
      yield* play.click(HtmlLocator.role("menuitem", { name: "Public" }));
      yield* play.expect(output).toHaveText("value public");
      yield* play.expect(HtmlLocator.role("menuitem")).toBeAbsent();
    }),
  );

  it.effect("PbTabs switches the active tab and panel", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(PickHarness, { kind: "tabs" });
      yield* play
        .expect(HtmlLocator.role("tab", { name: "Private" }))
        .toHaveAttribute("aria-selected", "true");
      yield* play.expect(HtmlLocator.role("tabpanel")).toHaveText("panel private");
      yield* play.click(HtmlLocator.role("tab", { name: "Public" }));
      yield* play
        .expect(HtmlLocator.role("tab", { name: "Public" }))
        .toHaveAttribute("aria-selected", "true");
      yield* play.expect(HtmlLocator.role("tabpanel")).toHaveText("panel public");
      assert.strictEqual(play.root.model()?.value, "public");
    }),
  );
});
