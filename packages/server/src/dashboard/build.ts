/**
 * Write the dashboard bundle to `dist/dashboard.js`. Run it from `packages/server`:
 * `node src/dashboard/build.ts`. It prints the first 8 hex chars of the SHA-256.
 */
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildDashboardBundle } from "./bundle.ts";

const bytes = buildDashboardBundle();
const dist = join(import.meta.dirname, "..", "..", "dist");
mkdirSync(dist, { recursive: true });
writeFileSync(join(dist, "dashboard.js"), bytes);
process.stdout.write(`${createHash("sha256").update(bytes).digest("hex").slice(0, 8)}\n`);
