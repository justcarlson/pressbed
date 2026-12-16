/**
 * Write the artifact browser files to `dist/artifacts/`. Run it from the repository root:
 * `node packages/server/src/artifacts/build.ts`. It prints the first 8 hex chars of the SHA-256
 * of `rt.js`.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildArtifactFiles } from "./bundle.ts";

const files = buildArtifactFiles();
const dist = join(import.meta.dirname, "..", "..", "dist", "artifacts");
for (const [name, bytes] of files) {
  const target = join(dist, name);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes);
}
const rt = files.get("rt.js") ?? new Uint8Array();
process.stdout.write(`${createHash("sha256").update(rt).digest("hex").slice(0, 8)}\n`);
