import { availableParallelism } from "node:os";
import { configDefaults, defineConfig } from "vitest/config";

// Vitest starts one worker per core by default. Server, CLI and Cloudflare tests also start
// child server and workerd processes, so two checks at once on a big host overload it and time
// out random tests. Use every core on small runners (such as 4-vCPU CI) while capping large hosts
// at six. `VITEST_MAX_WORKERS` still overrides it: Vitest reads that variable after this file.
export const defaultMaxWorkers = (cores: number): number =>
  Math.min(6, Math.max(1, Math.floor(cores)));

const SINGLE_TAB_BROWSER_TESTS = [
  "packages/server/test/artifact-viewer.test.ts",
  "packages/server/test/e2e-canvi/artifact-api-and-cli.test.ts",
  "packages/server/test/e2e-canvi/editors-design-slides-wb.test.ts",
  "packages/server/test/e2e-canvi/editors-doc-sheet.test.ts",
  "packages/server/test/e2e-canvi/sandbox-and-auth.test.ts",
];

const GALLERY_BROWSER_TEST = "packages/server/test/e2e-canvi/gallery-and-viewer.test.ts";
const REALTIME_BROWSER_TEST = "packages/server/test/e2e-canvi/realtime-and-collab.test.ts";
const DOCS_MATRIX_BROWSER_TEST = "packages/evals-ui/test/docs-matrix.test.ts";

const ALL_BROWSER_TESTS = [
  ...SINGLE_TAB_BROWSER_TESTS,
  GALLERY_BROWSER_TEST,
  REALTIME_BROWSER_TEST,
  DOCS_MATRIX_BROWSER_TEST,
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
          name: "browser-gallery",
          include: [GALLERY_BROWSER_TEST],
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
      {
        test: {
          name: "browser-docs-matrix",
          include: [DOCS_MATRIX_BROWSER_TEST],
          sequence: { groupOrder: 4 },
        },
      },
    ],
  },
});
