/// <reference lib="dom" />
/**
 * The browser entry of the `doc` editor, bundled to `/_/types/doc.<hash>.js`. It mounts the editor
 * into `#app`. A page without that element does nothing. No inline script runs: the page loads
 * this file and nothing else.
 */
import { Effect, Layer } from "effect";
import { BrowserHost } from "effect/ui/html";
import { DocEditor } from "./ui.ts";

const Main = Layer.suspend(() => {
  const root = document.getElementById("app");
  return root === null ? Layer.empty : BrowserHost.mount(DocEditor, {}, root);
});

Layer.launch(Main).pipe(Effect.runFork);
