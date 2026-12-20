import { availableParallelism } from "node:os";
import { defineConfig } from "vitest/config";

// Vitest starts one worker per core by default. Server, CLI and Cloudflare tests also start
// child server and workerd processes, so two checks at once on a big host overload it and time
// out random tests. Use every core on small runners (such as 4-vCPU CI) while capping large hosts
// at six. `VITEST_MAX_WORKERS` still overrides it: Vitest reads that variable after this file.
export const defaultMaxWorkers = (cores: number): number =>
  Math.min(6, Math.max(1, Math.floor(cores)));

export default defineConfig({
  test: { maxWorkers: defaultMaxWorkers(availableParallelism()) },
});
