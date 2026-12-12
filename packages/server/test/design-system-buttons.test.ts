// @vitest-environment happy-dom
/** A loading Button is busy and ignores presses, so a slow action cannot run twice. */
import { layer } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import { HtmlLocator, HtmlPlay } from "effect/ui/html/testing";
import { Locator, TestHost } from "effect/ui/testing";
import { Button } from "../src/design-system/index.ts";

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
      Button(h, { loading: true, onPress: Msg.Pressed() }).children("Publish"),
      Button(h, { onPress: Msg.Pressed() }).children("Ready"),
    ),
});

layer(TestHost.layer(), { buildPerTest: true })("design-system buttons", (it) => {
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
});
