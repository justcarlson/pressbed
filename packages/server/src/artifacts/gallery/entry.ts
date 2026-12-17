/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
/**
 * The gallery's browser script. A page with `#pb-app` and `#pb-state` hydrates `Gallery` from the
 * server markup. A page without both does nothing.
 */
import { Effect, Layer } from "effect";
import type { Renderer } from "effect/ui";
import { HtmlHydrate } from "effect/ui/html";
import { Browser } from "../../ui/browser.ts";
import { Gallery } from "./component.ts";
import { GalleryWrite } from "./host.ts";

const mount = document.getElementById("pb-app");
const stateNode = document.getElementById("pb-state");

if (mount !== null && stateNode !== null) {
  // oxlint-disable-next-line executor/no-json-parse -- hydrate boundary: HtmlHydrate.decodeProps validates the state next
  const state = JSON.parse(stateNode.textContent ?? "null") as Renderer.State;
  if (/Mac|iPhone|iPad/.test(navigator.platform)) {
    document.documentElement.dataset["platform"] = "mac";
  }
  document.documentElement.classList.add("js-ready");
  const prefix = stateNode.dataset["prefix"] ?? "";
  HtmlHydrate.hydrate(Gallery, HtmlHydrate.decodeProps(Gallery, state), mount, state).pipe(
    Layer.provide(Layer.merge(Browser.live(prefix), GalleryWrite.live(prefix))),
    Layer.launch,
    Effect.runFork,
  );
}
