// @vitest-environment happy-dom
/** The button primitives, their CSS contracts, and the buttons of the home and 404 pages. */
import { CHROME_BAR_CSS } from "@pressbed/core/chrome-assets";
import { assert, layer } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay, ssr } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import {
  Avatar,
  Button,
  DESIGN_SYSTEM_CSS,
  IconLinkButton,
  LinkButton,
  PbSelect,
  buttonElement,
} from "../src/design-system/index.ts";
import { MANAGEMENT_CSS } from "../src/ui/css.ts";
import { home, notFound } from "../src/web/home.ts";

const Msg = UiSchema.TaggedEnum({ Pressed: {} });

const Harness = Html.component({
  name: "ButtonHarness",
  model: Schema.Struct({ presses: Schema.Number }),
  message: Msg,
}).make({
  init: () => ({ presses: 0 }),
  update: { Pressed: ($) => ({ presses: $.model.presses + 1 }) },
  view: (h, model) =>
    h.div.children(
      h.output.children(`presses ${model.presses}`),
      LinkButton(h, { href: "/dashboard", variant: "primary", size: "lg" }).children("Open"),
      LinkButton(h, { href: "https://example.com/a" })
        .attrs({ target: "_blank", rel: "noopener noreferrer" })
        .children("Docs"),
      IconLinkButton(h, { href: "/account", icon: "folder", label: "Account" }),
      buttonElement(h, { variant: "destructive", size: "sm" })
        .attrs({ type: "submit", name: "intent", value: "delete" })
        .children("Delete"),
      buttonElement(h, { loading: true }).children("Saving"),
      Button(h, { loading: true, onPress: Msg.Pressed() }).children("Publish"),
      Button(h, { onPress: Msg.Pressed() }).children("Ready"),
      Avatar(h, { name: "Ada Lovelace" }),
    ),
});

const SelectHarness = Html.component({
  name: "SelectHarness",
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: ($) => $.model,
  view: (h) =>
    PbSelect(h, {
      open: false,
      value: "a",
      items: [{ value: "a", label: "Alpha" }],
      label: "Access",
      onOpenChange: () => undefined,
      onPick: () => undefined,
    }),
});

/** Every `<tag ...>` start tag of the HTML that holds `needle`. */
const startTags = (html: string, needle: string): ReadonlyArray<string> =>
  (html.match(/<[a-z][^>]*>/gu) ?? []).filter((tag) => tag.includes(needle));

layer(TestHost.layer(), { buildPerTest: true })("design-system buttons", (it) => {
  it.effect("LinkButton and IconLinkButton render anchors with the button look", () =>
    Effect.gen(function* () {
      const { html } = yield* ssr(Harness, {}).pipe(Effect.scoped);
      const [open] = startTags(html, 'href="/dashboard"');
      assert.include(open, "<a ");
      assert.include(open, 'class="pb-button"');
      assert.include(open, 'data-variant="primary"');
      assert.include(open, 'data-size="lg"');
      assert.notInclude(open, "target=");
      const [docs] = startTags(html, 'href="https://example.com/a"');
      assert.include(docs, 'data-variant="secondary"');
      assert.include(docs, 'data-size="md"');
      assert.include(docs, 'target="_blank"');
      assert.include(docs, 'rel="noopener noreferrer"');
      const [icon] = startTags(html, 'href="/account"');
      assert.include(icon, "<a ");
      assert.include(icon, "pb-button");
      assert.include(icon, "pb-icon-button");
      assert.include(icon, 'aria-label="Account"');
      assert.include(icon, 'data-variant="ghost"');
    }).pipe(Effect.scoped),
  );

  it.effect("buttonElement renders a button with variant, size, type, name and value", () =>
    Effect.gen(function* () {
      const { html } = yield* ssr(Harness, {}).pipe(Effect.scoped);
      const [del] = startTags(html, 'name="intent"');
      assert.include(del, "<button ");
      assert.include(del, 'class="pb-button"');
      assert.include(del, 'data-variant="destructive"');
      assert.include(del, 'data-size="sm"');
      assert.include(del, 'type="submit"');
      assert.include(del, 'value="delete"');
      assert.notInclude(del, "aria-busy");
      const [busy] = startTags(html, 'data-variant="secondary"').filter((tag) =>
        tag.includes("<button "),
      );
      assert.include(busy, 'aria-busy="true"');
      assert.include(busy, "data-loading");
    }).pipe(Effect.scoped),
  );

  it.effect("a loading Button is busy, keeps its label and ignores presses", () =>
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(Harness, {});
      const publish = HtmlLocator.role("button", { name: "Publish" });
      yield* play.expect(publish).toHaveAttribute("aria-busy", "true");
      yield* play.expect(Locator.text("Publish")).toExist();
      yield* play.click(publish);
      yield* play.expectIgnored();
      yield* play.expect(Locator.text("presses 0")).toExist();
      yield* play.click(HtmlLocator.role("button", { name: "Ready" }));
      yield* play.expect(Locator.text("presses 1")).toExist();
    }),
  );

  it.effect("an Avatar without an image draws initials from an attribute, not a text node", () =>
    Effect.gen(function* () {
      const { html } = yield* ssr(Harness, {}).pipe(Effect.scoped);
      const [avatar] = startTags(html, "pb-avatar");
      assert.include(avatar, 'data-initials="AL"');
      assert.include(avatar, 'role="img"');
      assert.include(avatar, 'aria-label="Ada Lovelace"');
      assert.match(html, /<span[^>]*pb-avatar[^>]*><\/span>/u);
    }).pipe(Effect.scoped),
  );

  it.effect("the select chevron selector matches the markup PbSelect renders", () =>
    Effect.gen(function* () {
      const { html } = yield* ssr(SelectHarness, {}).pipe(Effect.scoped);
      // The kit wraps the chevron in a span: the icon is the grandchild of the trigger.
      assert.match(html, /<button[^>]*pb-select-trigger[^>]*>.*<span[^>]*><svg class="pb-icon"/su);
      assert.include(
        DESIGN_SYSTEM_CSS,
        ".pb-select-trigger[data-popup-open] > :last-child > .pb-icon { transform: rotate(180deg); }",
      );
      assert.notInclude(DESIGN_SYSTEM_CSS, ".pb-select-trigger > .pb-icon:last-child");
    }).pipe(Effect.scoped),
  );
});

layer(TestHost.layer(), { buildPerTest: true })("button stylesheets", (it) => {
  it.effect(
    "the design system and management CSS define disabled tokens, hover and forced colors",
    () =>
      Effect.sync(() => {
        assert.include(DESIGN_SYSTEM_CSS, "--btn-disabled-bg:");
        assert.include(DESIGN_SYSTEM_CSS, "--btn-disabled-fg:");
        assert.include(DESIGN_SYSTEM_CSS, "@media (hover: hover)");
        assert.include(MANAGEMENT_CSS, "@media (forced-colors: active)");
        assert.include(
          MANAGEMENT_CSS,
          ".pb-button, .pb-choice, .pb-star, .pb-tab, .pb-view-tab { border: 1px solid ButtonBorder; }",
        );
      }),
  );

  it.effect("CHROME_BAR_CSS gates hover, sizes touch targets and supports forced colors", () =>
    Effect.sync(() => {
      assert.include(CHROME_BAR_CSS, "@media (hover:hover)");
      assert.include(CHROME_BAR_CSS, "@media (forced-colors:active)");
      assert.include(CHROME_BAR_CSS, ":focus-visible");
      assert.include(CHROME_BAR_CSS, "(pointer:coarse)");
      // The pseudo-element grows each 32px control to a 44px hit area.
      assert.include(CHROME_BAR_CSS, "inset:-6px 0");
      assert.include(CHROME_BAR_CSS, "inset:-7px -1px");
      assert.include(CHROME_BAR_CSS, "min-width:44px");
      // Hover lands at once for the background only, so the press transform still eases.
      assert.include(CHROME_BAR_CSS, "transition:background-color 0s,");
      assert.include(CHROME_BAR_CSS, "transform var(--t)}");
      assert.notInclude(CHROME_BAR_CSS, "transition-duration:0s");
    }),
  );
});

layer(TestHost.layer(), { buildPerTest: true })("home and 404 buttons", (it) => {
  it.effect("the landing page renders button slots and the press, touch and forced rules", () =>
    Effect.sync(() => {
      const html = home("https://pressbed.example/");
      assert.include(
        html,
        '<a data-slot="button" data-variant="primary" href="https://pressbed.example/dashboard">My drafts</a>',
      );
      assert.include(html, 'data-variant="secondary" href="https://pressbed.example/connect"');
      assert.include(html, 'data-variant="outline" href="https://pressbed.example/ui"');
      assert.include(html, "[data-slot=button]:active{translate:0 1px");
      assert.include(html, "min-width:44px;min-height:44px");
      assert.include(html, "@media(forced-colors:active)");
      assert.include(html, "ButtonText");
      assert.include(html, "touch-action:manipulation");
    }),
  );

  it.effect("the 404 page keeps its sign-in action a button and shows none without one", () =>
    Effect.sync(() => {
      const signedOut = notFound("https://pressbed.example/sign-in");
      assert.include(
        signedOut,
        'data-slot="button" data-variant="primary" href="https://pressbed.example/sign-in">Sign in</a>',
      );
      assert.include(signedOut, "@media(forced-colors:active)");
      assert.notInclude(notFound(), 'data-slot="button"');
    }),
  );
});
