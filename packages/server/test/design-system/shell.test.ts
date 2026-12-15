// @vitest-environment happy-dom
import { assert, layer } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay, ssr } from "effect/ui/html/testing";
import { Toaster, ToastProvider } from "effect/ui/kit";
import { Locator, TestHost } from "effect/ui/testing";
import {
  AppShell,
  Badge,
  CodeBlock,
  EmptyState,
  PbCheckbox,
  PbCollapsible,
  PbCombobox,
  PbDialog,
  PbToastHost,
} from "../../src/design-system/index.ts";

const ToastMsg = UiSchema.TaggedEnum({ ClickedSave: {} });

const Saver = Html.component({ name: "Saver", model: Schema.Null, message: ToastMsg }).make({
  init: () => null,
  update: {
    ClickedSave: ($) =>
      $.send(ToastProvider, {
        _tag: "RequestedAdd",
        toast: { id: "saved", title: "Draft saved", description: "Version 3", type: "success" },
      }),
  },
  view: (h) => h.button.on("click", ToastMsg.ClickedSave()).children("Save"),
});

const ToastHarness = Html.component({
  name: "ToastHarness",
  model: Schema.Null,
  message: Schema.Never,
})
  .make({
    init: () => null,
    update: ($) => $.model,
    view: (h) => PbToastHost(h, { timeout: 0, topLayer: false, children: [Saver(h, {})] }),
  })
  .pipe(Component.provide(Toaster.layer));

const ShellMsg = UiSchema.TaggedEnum({ OpenedCommand: {} });

const ShellHarness = Html.component({
  name: "ShellHarness",
  model: Schema.Struct({ commands: Schema.Number }),
  message: ShellMsg,
}).make({
  init: () => ({ commands: 0 }),
  update: { OpenedCommand: ($) => ({ commands: $.model.commands + 1 }) },
  view: (h, model) =>
    AppShell(h, {
      breadcrumb: [{ label: "Drafts", href: "/dashboard" }, { label: "Launch plan" }],
      onCommand: ShellMsg.OpenedCommand(),
      account: [h.a.attr("href", "/account").children("Account")],
      subnav: [
        { label: "Drafts", href: "/dashboard", current: true },
        { label: "Shared", href: "/dashboard/shared" },
      ],
      children: [
        h.h1.children("Drafts"),
        h.output.children(`commands ${model.commands}`),
        Badge(h, { tone: "success" }).children("Live"),
        EmptyState(h, {
          icon: "folder",
          title: "No drafts yet",
          description: "Publish one from the CLI.",
        }),
        CodeBlock(h, { code: "pressbed publish plan.md", prompt: true, label: "Publish command" }),
      ],
    }),
});

const PlainHarness = Html.component({
  name: "PlainHarness",
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    AppShell(h, {
      breadcrumb: [],
      subnav: [{ label: "Drafts", href: "/dashboard", current: true }],
      children: [h.h1.children("Drafts")],
    }),
});

const parse = (html: string): Document => new DOMParser().parseFromString(html, "text/html");

const InlineDialog = Html.component({
  name: "InlineDialog",
  props: Schema.Struct({ open: Schema.Boolean }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    PbDialog(h, {
      open: h.props.open,
      title: "Inline settings",
      topLayer: false,
      onOpenChange: () => undefined,
      children: [h.p.children("Inline body")],
    }),
});

const FormMsg = UiSchema.TaggedEnum({
  SetOpen: { open: Schema.Boolean },
  SetChecked: { checked: Schema.Boolean },
  SetInput: { value: Schema.String },
  Picked: { value: Schema.NullOr(Schema.String) },
});

const FormHarness = Html.component({
  name: "FormHarness",
  props: Schema.Struct({ kind: Schema.Literals(["collapsible", "checkbox", "combobox"]) }),
  model: Schema.Struct({
    open: Schema.Boolean,
    checked: Schema.Boolean,
    input: Schema.String,
    value: Schema.NullOr(Schema.String),
  }),
  message: FormMsg,
}).make({
  init: () => ({ open: false, checked: false, input: "", value: null }),
  update: {
    SetOpen: ($, { open }) => ({ ...$.model, open }),
    SetChecked: ($, { checked }) => ({ ...$.model, checked }),
    SetInput: ($, { value }) => ({ ...$.model, input: value }),
    Picked: ($, { value }) => ({ ...$.model, open: false, value, input: value ?? "" }),
  },
  view: (h, model) =>
    h.div.children(
      h.output.children(`value ${model.value ?? "none"} checked ${String(model.checked)}`),
      h.props.kind === "collapsible"
        ? PbCollapsible(h, {
            open: model.open,
            trigger: "Advanced",
            onOpenChange: (open) => FormMsg.SetOpen({ open }),
            children: [h.p.children("Hidden options")],
          })
        : h.props.kind === "checkbox"
          ? PbCheckbox(h, {
              checked: model.checked,
              label: "Allow comments",
              onCheckedChange: (checked) => FormMsg.SetChecked({ checked }),
            })
          : PbCombobox(h, {
              open: model.open,
              value: model.value,
              inputValue: model.input,
              items: [
                { value: "alpha", label: "Alpha" },
                { value: "beta", label: "Beta" },
              ],
              label: "Workspace",
              onOpenChange: (open) => FormMsg.SetOpen({ open }),
              onInput: (value) => FormMsg.SetInput({ value }),
              onPick: (value) => FormMsg.Picked({ value }),
            }),
    ),
});

const status = HtmlLocator.role("status");

layer(TestHost.layer(), { buildPerTest: true })("design-system shell", (it) => {
  it.effect("PbToastHost shows a posted toast and dismisses it", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(ToastHarness, {});
      yield* play.expect(Locator.text("Draft saved")).toBeAbsent();
      yield* play.click(HtmlLocator.role("button", { name: "Save" }));
      yield* play.expect(Locator.text("Draft saved")).toExist();
      yield* play.expect(Locator.text("Version 3")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Dismiss" }));
      // The toast stays mounted for its exit transition, marked as ending.
      yield* play.expect(Locator.className("pb-toast")).toHaveAttribute("data-ending-style", "");
    }),
  );

  it.effect("AppShell sends the command message and marks the current section", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(ShellHarness, {});
      yield* play.expect(HtmlLocator.role("link", { name: "Drafts" })).toHaveCount(2);
      yield* play.expect(HtmlLocator.role("banner")).toExist();
      yield* play.expect(HtmlLocator.role("main")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: /Search/u }));
      yield* play.expect(Locator.text("commands 1")).toExist();
    }),
  );

  it.effect("AppShell renders on the server and hydrates without SsrError", () =>
    Effect.gen(function* () {
      const result = yield* ssr(ShellHarness, {});
      assert.include(result.html, 'class="pb-shell"');
      assert.include(result.html, 'aria-current="page"');
      assert.include(result.html, 'aria-label="Breadcrumb"');
      assert.include(result.html, "pressbed publish plan.md");
      assert.notInclude(result.html, "<noscript");
      assert.include(result.adopted, "/ShellHarness");
      assert.deepStrictEqual(result.misses, []);
    }).pipe(Effect.scoped),
  );

  it.effect("AppShell keeps one header bar with the section links inside it", () =>
    Effect.gen(function* () {
      const { html } = yield* ssr(ShellHarness, {});
      const page = parse(html);
      const headers = page.querySelectorAll("header");
      assert.strictEqual(headers.length, 1);
      const bar = headers[0]?.querySelector(".pb-header-bar") ?? null;
      assert.isNotNull(bar);
      const links = [...(bar?.querySelectorAll("nav.pb-subnav-inline a") ?? [])].map(
        (a) => a.textContent,
      );
      assert.deepStrictEqual(links, ["Drafts", "Shared"]);
      // No second sticky row under the bar.
      assert.strictEqual(headers[0]?.querySelectorAll("nav.pb-subnav").length, 1);
      assert.strictEqual(headers[0]?.querySelectorAll("nav.pb-breadcrumb").length, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("AppShell puts the breadcrumb in the page, above its content", () =>
    Effect.gen(function* () {
      const { html } = yield* ssr(ShellHarness, {});
      const page = parse(html);
      const crumb = page.querySelector("main .pb-page-crumb > nav.pb-breadcrumb");
      assert.isNotNull(crumb);
      const items = [...(crumb?.querySelectorAll("li") ?? [])].map((li) => li.textContent?.trim());
      assert.deepStrictEqual(items, ["Drafts", "Launch plan"]);
      const strip = page.querySelector(".pb-page-crumb");
      const heading = page.querySelector("main h1");
      assert.isTrue(
        ((strip?.compareDocumentPosition(heading as Node) ?? 0) & 4) !== 0,
        "the breadcrumb comes before the page heading",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("AppShell without a breadcrumb renders no breadcrumb strip", () =>
    Effect.gen(function* () {
      const { html } = yield* ssr(PlainHarness, {});
      const page = parse(html);
      assert.strictEqual(page.querySelectorAll(".pb-page-crumb, nav.pb-breadcrumb").length, 0);
      assert.strictEqual(page.querySelectorAll("header").length, 1);
    }).pipe(Effect.scoped),
  );

  it.effect("PbToastHost renders on the server and hydrates", () =>
    Effect.gen(function* () {
      const result = yield* ssr(ToastHarness, {});
      assert.include(result.html, 'class="pb-toasts"');
      assert.include(result.html, 'aria-live="polite"');
    }).pipe(Effect.scoped),
  );

  it.effect("PbDialog with topLayer false is in the server HTML and visible when open", () =>
    Effect.gen(function* () {
      const open = yield* ssr(InlineDialog, { open: true });
      assert.include(open.html, "Inline settings");
      assert.include(open.html, "Inline body");
      assert.match(open.html, /class="pb-dialog pb-popup"[^>]* role="dialog"[^>]* data-inline/u);
      assert.notInclude(open.html, "popover=");
      assert.notInclude(open.html, "aria-modal");
      const portal = open.container.querySelector("[data-dialog-portal]");
      assert.strictEqual(portal?.hasAttribute("hidden"), false);
      const closed = yield* ssr(InlineDialog, { open: false });
      assert.notInclude(closed.html, "Inline settings");
    }).pipe(Effect.scoped),
  );

  it.effect("PbCollapsible shows its panel when toggled", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(FormHarness, { kind: "collapsible" });
      yield* play.expect(Locator.text("Hidden options")).toBeAbsent();
      yield* play.click(HtmlLocator.role("button", { name: "Advanced" }));
      yield* play.expect(Locator.text("Hidden options")).toExist();
      yield* play
        .expect(HtmlLocator.role("button", { name: "Advanced" }))
        .toHaveAttribute("aria-expanded", "true");
    }),
  );

  it.effect("PbCheckbox toggles through the caller's model", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(FormHarness, { kind: "checkbox" });
      const box = HtmlLocator.role("checkbox");
      yield* play.expect(box).toHaveAttribute("aria-checked", "false");
      yield* play.click(box);
      yield* play.expect(box).toHaveAttribute("aria-checked", "true");
      yield* play.expect(status).toHaveText("value none checked true");
    }),
  );

  it.effect("PbCombobox filters by input and picks an option", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(FormHarness, { kind: "combobox" });
      yield* play.type(HtmlLocator.role("combobox"), "be");
      yield* play.expect(HtmlLocator.role("option")).toHaveCount(1);
      yield* play.click(HtmlLocator.role("option", { name: "Beta" }));
      yield* play.expect(status).toHaveText("value beta checked false");
      yield* play.expect(HtmlLocator.role("combobox")).toHaveValue("Beta");
    }),
  );
});
