/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
/**
 * The one browser script. A management page (`#pb-app` and `#pb-state`) hydrates `ManagementApp`
 * from the server markup. Any other page still runs the legacy script until Wave 4 retires it.
 */
import { Effect, Layer } from "effect";
import type { Renderer } from "effect/ui";
import { HtmlHydrate } from "effect/ui/html";
import { Browser } from "../ui/browser.ts";
import { ManagementApp } from "../ui/app.ts";
import { startLegacy } from "./dashboard.ts";

const mount = document.getElementById("pb-app");
const stateNode = document.getElementById("pb-state");

if (mount === null || stateNode === null) {
  startLegacy();
} else {
  // oxlint-disable-next-line executor/no-json-parse -- hydrate boundary: HtmlHydrate.decodeProps validates the state next
  const state = JSON.parse(stateNode.textContent ?? "null") as Renderer.State;
  if (/Mac|iPhone|iPad/.test(navigator.platform)) {
    document.documentElement.dataset["platform"] = "mac";
  }
  document.documentElement.classList.add("js-ready");
  const prefix = stateNode.dataset["prefix"] ?? "";
  HtmlHydrate.hydrate(
    ManagementApp,
    HtmlHydrate.decodeProps(ManagementApp, state),
    mount,
    state,
  ).pipe(Layer.provide(Browser.live(prefix)), Layer.launch, Effect.runFork);
}
