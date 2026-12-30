/**
 * Canonical 9-viewport matrix for Pressbed visual verification, matching `evals/ui/viewports.json`.
 */
import { Effect, Schema } from "effect";

export interface VisualViewport {
  readonly id: string;
  readonly width: number;
  readonly height: number;
  readonly hasTouch: boolean;
  readonly isMobile: boolean;
  readonly platform: string;
}

/** An invalid `--viewports` specification. */
export class VisualViewportError extends Schema.TaggedError<VisualViewportError>()(
  "VisualViewportError",
  { message: Schema.String },
) {}

export const DEFAULT_VISUAL_VIEWPORTS: ReadonlyArray<VisualViewport> = [
  {
    id: "desktop",
    width: 1440,
    height: 900,
    hasTouch: false,
    isMobile: false,
    platform: "MacIntel",
  },
  {
    id: "laptop",
    width: 1280,
    height: 800,
    hasTouch: false,
    isMobile: false,
    platform: "MacIntel",
  },
  { id: "tablet", width: 768, height: 1024, hasTouch: true, isMobile: false, platform: "iPad" },
  {
    id: "unfolded-landscape",
    width: 951,
    height: 585,
    hasTouch: true,
    isMobile: true,
    platform: "iPhone",
  },
  {
    id: "unfolded-portrait",
    width: 669,
    height: 867,
    hasTouch: true,
    isMobile: true,
    platform: "iPhone",
  },
  {
    id: "folded-landscape",
    width: 594,
    height: 368,
    hasTouch: true,
    isMobile: true,
    platform: "iPhone",
  },
  { id: "mobile", width: 390, height: 844, hasTouch: true, isMobile: true, platform: "iPhone" },
  {
    id: "folded-portrait",
    width: 382,
    height: 580,
    hasTouch: true,
    isMobile: true,
    platform: "iPhone",
  },
  { id: "compact", width: 360, height: 780, hasTouch: true, isMobile: true, platform: "iPhone" },
];

const VIEWPORT_BY_ID: ReadonlyMap<string, VisualViewport> = new Map(
  DEFAULT_VISUAL_VIEWPORTS.map((vp) => [vp.id, vp]),
);

const DEFAULT_IDS = DEFAULT_VISUAL_VIEWPORTS.map((vp) => vp.id).join(", ");
const CUSTOM_SPEC_RE = /^(\d+)x(\d+)$/iu;

const parseViewports = (
  spec?: string,
):
  | { readonly ok: true; readonly viewports: ReadonlyArray<VisualViewport> }
  | { readonly ok: false; readonly message: string } => {
  if (spec === undefined) return { ok: true, viewports: DEFAULT_VISUAL_VIEWPORTS };
  const trimmed = spec.trim();
  if (trimmed === "" || trimmed.toLowerCase() === "all") {
    return { ok: true, viewports: DEFAULT_VISUAL_VIEWPORTS };
  }
  const resolved: Array<VisualViewport> = [];
  const seen = new Set<string>();
  const add = (vp: VisualViewport): void => {
    if (!seen.has(vp.id)) {
      seen.add(vp.id);
      resolved.push(vp);
    }
  };
  for (const rawPart of trimmed.split(",")) {
    const token = rawPart.trim();
    if (token === "") {
      return {
        ok: false,
        message: `invalid viewport list "${spec}": empty entry. Expected "all", named IDs (${DEFAULT_IDS}), or WxH.`,
      };
    }
    const lower = token.toLowerCase();
    if (lower === "all") {
      for (const vp of DEFAULT_VISUAL_VIEWPORTS) add(vp);
      continue;
    }
    const preset = VIEWPORT_BY_ID.get(lower);
    if (preset !== undefined) {
      add(preset);
      continue;
    }
    const match = CUSTOM_SPEC_RE.exec(token);
    if (match !== null) {
      const width = Number(match[1]);
      const height = Number(match[2]);
      if (
        !Number.isSafeInteger(width) ||
        !Number.isSafeInteger(height) ||
        width < 1 ||
        height < 1
      ) {
        return {
          ok: false,
          message: `invalid custom viewport "${token}": width and height must be positive integers.`,
        };
      }
      const isMobile = width < 700;
      const hasTouch = width <= 768;
      const platform = isMobile ? "iPhone" : width <= 1024 ? "iPad" : "MacIntel";
      add({ id: `${width}x${height}`, width, height, hasTouch, isMobile, platform });
      continue;
    }
    return {
      ok: false,
      message: `unknown viewport "${token}". Expected "all", one of (${DEFAULT_IDS}), or WxH.`,
    };
  }
  return { ok: true, viewports: resolved };
};

/** Resolve `"all"`, comma-separated viewport IDs, or `WxH` custom specs into `VisualViewport` entries. */
export const resolveVisualViewports = (spec?: string): ReadonlyArray<VisualViewport> => {
  const parsed = parseViewports(spec);
  if (parsed.ok) return parsed.viewports;
  // oxlint-disable-next-line executor/no-try-catch-or-throw -- synchronous public helper throws VisualViewportError on invalid spec
  throw new VisualViewportError({ message: parsed.message });
};

/** Effect wrapper around `resolveVisualViewports`. */
export const resolveVisualViewportsEffect = (
  spec?: string,
): Effect.Effect<ReadonlyArray<VisualViewport>, VisualViewportError> => {
  const parsed = parseViewports(spec);
  return parsed.ok
    ? Effect.succeed(parsed.viewports)
    : Effect.fail(new VisualViewportError({ message: parsed.message }));
};
