/// <reference lib="dom" />
/**
 * The browser start of the viewer. It reads what the server drew, starts the controller (the port,
 * the lease and the live feed work even if the chrome fails to hydrate) and hydrates the chrome.
 */
import { Effect, Layer } from "effect";
import type { Renderer } from "effect/ui";
import { HtmlHydrate } from "effect/ui/html";
import { ViewerApp, provideController } from "./app.ts";
import { startController } from "./controller.ts";

export const mountViewer = (): void => {
  const mount = document.getElementById("pb-app");
  const stateNode = document.getElementById("pb-state");
  const frame = document.getElementById("pb-frame");
  if (mount === null || stateNode === null || !(frame instanceof HTMLIFrameElement)) {
    return;
  }
  // oxlint-disable-next-line executor/no-json-parse -- hydrate boundary: HtmlHydrate.decodeProps validates the state next
  const state = JSON.parse(stateNode.textContent ?? "null") as Renderer.State;
  const program = Effect.gen(function* () {
    const props = yield* HtmlHydrate.decodeProps(ViewerApp, state);
    const controller = startController({
      props,
      frame,
      toast: document.getElementById("pb-toast"),
      csrf: frame.dataset["csrf"] ?? "",
      jti: frame.dataset["jti"] ?? "",
      nonce: frame.dataset["nonce"] ?? "",
      me: frame.dataset["me"] ?? "",
      renewUrl: frame.dataset["renew"] ?? "",
    });
    provideController(controller);
    document.documentElement.classList.add("js-ready");
    return yield* Layer.launch(HtmlHydrate.hydrate(ViewerApp, props, mount, state));
  });
  Effect.runFork(program);
};
