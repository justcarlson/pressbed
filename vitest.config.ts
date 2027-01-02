import { availableParallelism } from "node:os";
import { configDefaults, defineConfig } from "vitest/config";

// Vitest starts one worker per core by default. Server, CLI and Cloudflare tests also start
// child server and workerd processes, so two checks at once on a big host overload it and time
// out random tests. Use every core on small runners (such as 4-vCPU CI) while capping large hosts
// at six. `VITEST_MAX_WORKERS` still overrides it: Vitest reads that variable after this file.
export const defaultMaxWorkers = (cores: number): number =>
  Math.min(6, Math.max(1, Math.floor(cores)));

const SINGLE_TAB_BROWSER_TESTS = [
  "packages/ui/test/table.test.ts",
  "packages/ui/test/interactive-browser.test.ts",
  "packages/ui/test/visual-browser.test.ts",
  "packages/cli/test/ui-publish-browser.test.ts",
  "packages/cli/test/worker.test.ts",
  "packages/server/test/artifact-viewer.test.ts",
  "packages/server/test/toc-browser.test.ts",
  "packages/server/test/e2e-canvi/artifact-api-and-cli.test.ts",
  "packages/server/test/e2e-canvi/editors-design-slides-wb.test.ts",
  "packages/server/test/e2e-canvi/editors-doc-sheet.test.ts",
  "packages/server/test/e2e-canvi/sandbox-and-auth.test.ts",
];

const AUDIT_BROWSER_TESTS = [
  "packages/server/test/e2e-canvi/gallery-and-viewer.test.ts",
  "packages/evals-ui/test/docs-matrix.test.ts",
  "packages/evals-ui/test/verify-engine.test.ts",
];
const REALTIME_BROWSER_TEST = "packages/server/test/e2e-canvi/realtime-and-collab.test.ts";

const ALL_BROWSER_TESTS = [
  ...SINGLE_TAB_BROWSER_TESTS,
  ...AUDIT_BROWSER_TESTS,
  REALTIME_BROWSER_TEST,
];

// Keep Chromium suites isolated from fast Node/workerd tests and from each other's multi-tab
// pools so a 4-vCPU CI runner saturates all 4 cores cleanly without thrashing 16 renderers at once.
export default defineConfig({
  test: {
    maxWorkers: defaultMaxWorkers(availableParallelism()),
    projects: [
      {
        test: {
          name: "unit",
          exclude: [...configDefaults.exclude, ...ALL_BROWSER_TESTS],
          sequence: { groupOrder: 0 },
        },
      },
      {
        test: {
          name: "browser",
          include: SINGLE_TAB_BROWSER_TESTS,
          sequence: { groupOrder: 1 },
        },
      },
      {
        test: {
          name: "browser-audit",
          include: AUDIT_BROWSER_TESTS,
          sequence: { groupOrder: 2 },
        },
      },
      {
        test: {
          name: "browser-realtime",
          include: [REALTIME_BROWSER_TEST],
          sequence: { groupOrder: 3 },
        },
      },
    ],
  },
});
