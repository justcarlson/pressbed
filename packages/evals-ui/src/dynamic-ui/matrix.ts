/**
 * The matrix of the dynamic-UI evaluator: which viewports, themes and surfaces it drives, and which
 * viewports each probe family runs on. The viewports come from `evals/ui/rubric.json`, so this
 * evaluator, the button evaluator and the council measure the same seven devices.
 */
import { Schema } from "effect";
import { readFileSync } from "node:fs";
import { RUBRIC_PATH } from "../files.ts";
import { RubricJson } from "../schema.ts";

export interface ViewportSpec {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly hasTouch: boolean;
  readonly isMobile: boolean;
  readonly platform: string;
}

export const THEMES = ["dark", "light"] as const;
export type Theme = (typeof THEMES)[number];

const rubric = Schema.decodeUnknownSync(RubricJson)(readFileSync(RUBRIC_PATH, "utf8"));

export const DYNAMIC_VIEWPORTS: ReadonlyArray<ViewportSpec> = rubric.viewports.map((viewport) => ({
  id: viewport.id,
  width: viewport.width,
  height: viewport.height,
  hasTouch: viewport.hasTouch,
  isMobile: viewport.isMobile,
  platform: viewport.platform ?? "MacIntel",
}));

export type Session = "owner" | "empty" | "viewer" | "none";

export interface DynamicSurface {
  readonly id: string;
  /** A path with `{livingWithGit}`, `{tags6}`, `{shared}`, `{responsive}` and `{pendingCode}` holes. */
  readonly path: string;
  readonly session: Session;
  /** The page hydrates, so the run waits for `html.js-ready`. */
  readonly hydrated: boolean;
}

/** The 16 surfaces of the evaluator. */
export const DYNAMIC_SURFACES: ReadonlyArray<DynamicSurface> = [
  { id: "dashboard", path: "/dashboard", session: "owner", hydrated: true },
  {
    id: "dashboard-favorites",
    path: "/dashboard?view=favorites",
    session: "owner",
    hydrated: true,
  },
  { id: "dashboard-filtered", path: "/dashboard?tag=design-ops", session: "owner", hydrated: true },
  { id: "dashboard-shared", path: "/dashboard?view=shared", session: "viewer", hydrated: true },
  { id: "dashboard-empty", path: "/dashboard", session: "empty", hydrated: true },
  {
    id: "draft-detail",
    path: "/dashboard/drafts/{livingWithGit}",
    session: "owner",
    hydrated: true,
  },
  {
    id: "draft-detail-tags6",
    path: "/dashboard/drafts/{tags6}",
    session: "owner",
    hydrated: true,
  },
  {
    id: "draft-share",
    path: "/dashboard/drafts/{shared}/share",
    session: "owner",
    hydrated: true,
  },
  { id: "connect", path: "/connect", session: "owner", hydrated: true },
  { id: "sign-in", path: "/auth/sign-in", session: "none", hydrated: false },
  { id: "cli-auth", path: "/cli/auth", session: "owner", hydrated: true },
  {
    id: "cli-activate",
    path: "/cli/activate?code={pendingCode}",
    session: "owner",
    hydrated: true,
  },
  { id: "home", path: "/", session: "none", hydrated: false },
  { id: "not-found", path: "/d/nonexistent-draft-404", session: "none", hydrated: false },
  { id: "reader-manage", path: "/d/{responsive}", session: "owner", hydrated: false },
  { id: "reader-view", path: "/d/{responsive}", session: "viewer", hydrated: false },
];

export interface SurfaceIds {
  readonly livingWithGit: string;
  readonly tags6: string;
  readonly shared: string;
  readonly responsive: string;
  readonly pendingCode: string;
}

/** Fill the holes of a surface path. */
export const resolvePath = (path: string, ids: SurfaceIds): string =>
  path
    .replace("{livingWithGit}", ids.livingWithGit)
    .replace("{tags6}", ids.tags6)
    .replace("{shared}", ids.shared)
    .replace("{responsive}", ids.responsive)
    .replace("{pendingCode}", ids.pendingCode);

/** The viewports each probe family runs on. */
export const D3_VIEWPORTS: ReadonlyArray<string> = [
  "desktop",
  "tablet",
  "mobile",
  "folded-portrait",
  "folded-landscape",
];
export const D4_VIEWPORTS: ReadonlyArray<string> = [
  "folded-portrait",
  "folded-landscape",
  "mobile",
  "desktop",
];
export const D5_VIEWPORTS: ReadonlyArray<string> = ["folded-portrait", "mobile"];
export const D6_VIEWPORTS: ReadonlyArray<string> = ["folded-portrait", "mobile", "desktop"];
export const D7_VIEWPORTS: ReadonlyArray<string> = ["desktop", "mobile"];

/** The seeded tags of the `draft-detail-tags6` draft: six realistic tags wrap on a narrow phone. */
export const TAGS6: ReadonlyArray<string> = [
  "bitcoin",
  "post-quantum",
  "cryptography",
  "design-ops",
  "security-audit",
  "protocol",
];

/** The static-scan files, relative to a checkout. */
export const STATIC_FILES: ReadonlyArray<string> = [
  "packages/server/src/design-system/tokens.ts",
  "packages/server/src/ui/css.ts",
  "packages/core/src/chrome-assets.ts",
  "packages/server/src/web/home.ts",
];
