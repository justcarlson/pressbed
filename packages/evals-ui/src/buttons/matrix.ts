/**
 * The matrix of the button evaluator: which viewports, themes and surfaces it drives, and how each
 * surface is reached. The viewports come from `evals/ui/rubric.json`, so the button evaluator and
 * the council measure the same seven devices.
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

export const DEV_VIEWPORTS: ReadonlyArray<ViewportSpec> = rubric.viewports.map((viewport) => ({
  id: viewport.id,
  width: viewport.width,
  height: viewport.height,
  hasTouch: viewport.hasTouch,
  isMobile: viewport.isMobile,
  platform: viewport.platform ?? "MacIntel",
}));

export type Session = "owner" | "empty" | "viewer" | "none";

/** How a surface reaches its markup. */
export type SurfaceKind = "page" | "static-suite" | "specimen";

/** A pass of interactions that opens overlays on a surface and measures the buttons inside them. */
export type OverlayPass = "dashboard" | "draft-detail";

export interface ButtonSurface {
  readonly id: string;
  readonly kind: SurfaceKind;
  /** A path with `{livingWithoutGit}`, `{shared}`, `{responsive}` and `{pendingCode}` holes. */
  readonly path: string;
  readonly session: Session;
  /** The page hydrates, so the run waits for `#pb-app[data-ready]`-style readiness. */
  readonly hydrated: boolean;
  readonly overlay?: OverlayPass;
  /** Hold `POST .../share` and press the primary button, to see a real in-flight loading state. */
  readonly liveLoading?: boolean;
}

export const DEV_SURFACES: ReadonlyArray<ButtonSurface> = [
  {
    id: "dashboard",
    kind: "page",
    path: "/dashboard",
    session: "owner",
    hydrated: true,
    overlay: "dashboard",
  },
  {
    id: "dashboard-filtered",
    kind: "page",
    path: "/dashboard?tag=design-ops",
    session: "owner",
    hydrated: true,
  },
  {
    id: "dashboard-shared",
    kind: "page",
    path: "/dashboard?view=shared",
    session: "viewer",
    hydrated: true,
  },
  { id: "dashboard-empty", kind: "page", path: "/dashboard", session: "empty", hydrated: true },
  {
    id: "draft-detail",
    kind: "page",
    path: "/dashboard/drafts/{livingWithoutGit}",
    session: "owner",
    hydrated: true,
    overlay: "draft-detail",
  },
  {
    id: "draft-share",
    kind: "page",
    path: "/dashboard/drafts/{shared}/share",
    session: "owner",
    hydrated: true,
    liveLoading: true,
  },
  { id: "connect", kind: "page", path: "/connect", session: "owner", hydrated: true },
  { id: "sign-in", kind: "page", path: "/auth/sign-in", session: "none", hydrated: false },
  { id: "cli-auth", kind: "page", path: "/cli/auth", session: "owner", hydrated: true },
  {
    id: "cli-activate",
    kind: "page",
    path: "/cli/activate?code={pendingCode}",
    session: "owner",
    hydrated: true,
  },
  { id: "home", kind: "page", path: "/", session: "none", hydrated: false },
  {
    id: "not-found",
    kind: "page",
    path: "/d/nonexistent-draft-404",
    session: "none",
    hydrated: false,
  },
  { id: "reader-manage", kind: "page", path: "/d/{responsive}", session: "owner", hydrated: false },
  { id: "reader-view", kind: "page", path: "/d/{responsive}", session: "viewer", hydrated: false },
  { id: "static-suite", kind: "static-suite", path: "", session: "none", hydrated: false },
  { id: "button-specimen", kind: "specimen", path: "", session: "none", hydrated: false },
];

/** Fill the holes of a surface path. */
export const resolvePath = (
  path: string,
  ids: {
    readonly livingWithoutGit: string;
    readonly shared: string;
    readonly responsive: string;
    readonly pendingCode: string;
  },
): string =>
  path
    .replace("{livingWithoutGit}", ids.livingWithoutGit)
    .replace("{shared}", ids.shared)
    .replace("{responsive}", ids.responsive)
    .replace("{pendingCode}", ids.pendingCode);

/**
 * The fewest buttons a surface may show at a viewport (the lesser of its dark and light counts on
 * unmodified main). A candidate that drops below it deleted a button instead of improving it.
 * Key: `surface/viewport`. A missing key has no floor.
 */
export const INVENTORY_FLOORS: Readonly<Record<string, number>> = {
  "dashboard/desktop": 116,
  "dashboard-filtered/desktop": 34,
  "dashboard-shared/desktop": 29,
  "dashboard-empty/desktop": 9,
  "draft-detail/desktop": 32,
  "draft-share/desktop": 17,
  "connect/desktop": 10,
  "sign-in/desktop": 1,
  "cli-auth/desktop": 5,
  "cli-activate/desktop": 6,
  "home/desktop": 3,
  "not-found/desktop": 1,
  "reader-manage/desktop": 3,
  "reader-view/desktop": 2,
  "static-suite/desktop": 8,
  "button-specimen/desktop": 60,
  "dashboard/tablet": 71,
  "dashboard-filtered/tablet": 20,
  "dashboard-shared/tablet": 5,
  "dashboard-empty/tablet": 9,
  "draft-detail/tablet": 32,
  "draft-share/tablet": 17,
  "connect/tablet": 10,
  "sign-in/tablet": 1,
  "cli-auth/tablet": 5,
  "cli-activate/tablet": 6,
  "home/tablet": 3,
  "not-found/tablet": 1,
  "reader-manage/tablet": 3,
  "reader-view/tablet": 2,
  "static-suite/tablet": 8,
  "button-specimen/tablet": 60,
  "dashboard/unfolded-landscape": 71,
  "dashboard-filtered/unfolded-landscape": 20,
  "dashboard-shared/unfolded-landscape": 5,
  "dashboard-empty/unfolded-landscape": 9,
  "draft-detail/unfolded-landscape": 32,
  "draft-share/unfolded-landscape": 17,
  "connect/unfolded-landscape": 10,
  "sign-in/unfolded-landscape": 1,
  "cli-auth/unfolded-landscape": 5,
  "cli-activate/unfolded-landscape": 6,
  "home/unfolded-landscape": 3,
  "not-found/unfolded-landscape": 1,
  "reader-manage/unfolded-landscape": 3,
  "reader-view/unfolded-landscape": 2,
  "static-suite/unfolded-landscape": 8,
  "button-specimen/unfolded-landscape": 60,
  "dashboard/unfolded-portrait": 66,
  "dashboard-filtered/unfolded-portrait": 20,
  "dashboard-shared/unfolded-portrait": 5,
  "dashboard-empty/unfolded-portrait": 9,
  "draft-detail/unfolded-portrait": 32,
  "draft-share/unfolded-portrait": 17,
  "connect/unfolded-portrait": 10,
  "sign-in/unfolded-portrait": 1,
  "cli-auth/unfolded-portrait": 5,
  "cli-activate/unfolded-portrait": 6,
  "home/unfolded-portrait": 3,
  "not-found/unfolded-portrait": 1,
  "reader-manage/unfolded-portrait": 3,
  "reader-view/unfolded-portrait": 2,
  "static-suite/unfolded-portrait": 8,
  "button-specimen/unfolded-portrait": 60,
  "dashboard/folded-landscape": 66,
  "dashboard-filtered/folded-landscape": 20,
  "dashboard-shared/folded-landscape": 5,
  "dashboard-empty/folded-landscape": 9,
  "draft-detail/folded-landscape": 32,
  "draft-share/folded-landscape": 17,
  "connect/folded-landscape": 10,
  "sign-in/folded-landscape": 1,
  "cli-auth/folded-landscape": 5,
  "cli-activate/folded-landscape": 6,
  "home/folded-landscape": 3,
  "not-found/folded-landscape": 1,
  "reader-manage/folded-landscape": 3,
  "reader-view/folded-landscape": 2,
  "static-suite/folded-landscape": 8,
  "button-specimen/folded-landscape": 60,
  "dashboard/mobile": 66,
  "dashboard-filtered/mobile": 20,
  "dashboard-shared/mobile": 5,
  "dashboard-empty/mobile": 9,
  "draft-detail/mobile": 32,
  "draft-share/mobile": 17,
  "connect/mobile": 10,
  "sign-in/mobile": 1,
  "cli-auth/mobile": 5,
  "cli-activate/mobile": 6,
  "home/mobile": 3,
  "not-found/mobile": 1,
  "reader-manage/mobile": 3,
  "reader-view/mobile": 2,
  "static-suite/mobile": 8,
  "button-specimen/mobile": 60,
  "dashboard/folded-portrait": 66,
  "dashboard-filtered/folded-portrait": 20,
  "dashboard-shared/folded-portrait": 5,
  "dashboard-empty/folded-portrait": 9,
  "draft-detail/folded-portrait": 32,
  "draft-share/folded-portrait": 17,
  "connect/folded-portrait": 10,
  "sign-in/folded-portrait": 1,
  "cli-auth/folded-portrait": 5,
  "cli-activate/folded-portrait": 6,
  "home/folded-portrait": 3,
  "not-found/folded-portrait": 1,
  "reader-manage/folded-portrait": 3,
  "reader-view/folded-portrait": 2,
  "static-suite/folded-portrait": 8,
  "button-specimen/folded-portrait": 60,
};
