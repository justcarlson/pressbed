/// <reference lib="dom" />
/**
 * The browser entry of the `sheet` editor, bundled to `/_/types/sheet.<hash>.js`. It mounts the
 * editor into `#app`. A page without that element does nothing. No inline script runs: the page
 * loads this file and nothing else.
 */
import { Effect, Layer } from "effect";
import { BrowserHost } from "effect/ui/html";
import { SheetEditor } from "./ui.ts";

const Main = Layer.suspend(() => {
  const root = document.getElementById("app");
  return root === null ? Layer.empty : BrowserHost.mount(SheetEditor, {}, root);
});

Layer.launch(Main).pipe(Effect.runFork);
