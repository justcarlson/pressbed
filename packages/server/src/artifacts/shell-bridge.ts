/// <reference lib="dom" />
/**
 * The Artifact Shell script (`artifact.js`). The shell page inlines it under a CSP nonce.
 *
 * It starts the viewer: the chrome around the frame, the one `MessagePort` that the frame gets
 * after its `hello` (sender and nonce checked once), every op behind that port, the frame lease and
 * the live feed. The pieces live in `viewer/`.
 */
import { mountViewer } from "./viewer/entry.ts";

mountViewer();
