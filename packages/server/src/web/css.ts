/** The page style sheet, the theme list and the inline icons of the web pages. */
import * as solve from "@pressbed/ui/color/solve";
import * as tokens from "@pressbed/ui/color/tokens";
import { adaptiveCss, baseCss, connectCss, dashCss, shareCss } from "./css-text.ts";

export const THEMES: ReadonlyArray<string> = ["system", "light", "dark"];

/** Build the Pigment graphite and shadcn role declarations for one mode. */
export const graphiteVars = (mode: solve.Mode): string => {
  const t = tokens.modeTokens("theme", "graphite", mode);
  const token = (name: string): string => t[name] ?? "";
  const dangerFg = solve.oklchHex(1.0, 0.0, 0.0);
  const dangerBg = solve.solveLightness(token("destructive"), [dangerFg], solve.TEXT_TARGET, {
    toward: solve.DARK,
  });
  const markMix = mode === solve.LIGHT ? "16%" : "24%";
  const focusMix = mode === solve.LIGHT ? "48%" : "56%";
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ["background", token("background")],
    ["foreground", token("foreground")],
    ["card", token("card")],
    ["muted-surface", token("muted")],
    ["muted-foreground", token("muted-foreground")],
    ["border", token("border")],
    ["border-strong", token("border-strong")],
    ["primary", token("primary")],
    ["primary-foreground", token("primary-foreground")],
    ["destructive", token("destructive")],
    ["warning", token("warning")],
    ["info", token("info")],
    ["ring", token("info")],
    ["bg", token("background")],
    ["surface", token("card")],
    ["hover", token("muted")],
    ["text", token("foreground")],
    ["muted", token("muted-foreground")],
    ["accent", token("info")],
    ["star", token("warning")],
    ["danger", token("destructive")],
    ["danger-bg", dangerBg],
    ["danger-fg", dangerFg],
    ["mark-bg", `color-mix(in oklab,${token("info")} ${markMix},transparent)`],
    ["focus", `color-mix(in oklab,${token("info")} ${focusMix},transparent)`],
  ];
  return `${pairs.map(([name, value]) => `--${name}:${value}`).join(";")};color-scheme:${mode}`;
};

/** The one inline style sheet of every page. */
export const WEB_CSS: string = (
  baseCss(graphiteVars(solve.LIGHT), graphiteVars(solve.DARK)) +
  dashCss +
  adaptiveCss +
  shareCss +
  connectCss
).trim();

export const MARK_SVG =
  '<svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="7" fill="currentColor"/>' +
  '<path d="M9 10.5h14M16 10.5v12" fill="none" stroke="var(--bg)" stroke-width="3" stroke-linecap="round"/></svg>';

export const ICON: Readonly<Record<string, string>> = {
  system:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">' +
    '<rect x="1.75" y="2.75" width="12.5" height="8.5" rx="1.5"/><path d="M5.5 13.75h5M8 11.25v2.5"/></svg>',
  light:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">' +
    '<circle cx="8" cy="8" r="3"/><path d="M8 1v1.5M8 13.5V15M1 8h1.5M13.5 8H15M3.05 3.05l1.06 1.06' +
    'M11.89 11.89l1.06 1.06M3.05 12.95l1.06-1.06M11.89 4.11l1.06-1.06"/></svg>',
  dark:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">' +
    '<path d="M13.5 9.5A5.5 5.5 0 0 1 6.5 2.5a5.5 5.5 0 1 0 7 7z"/></svg>',
  search:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">' +
    '<circle cx="7" cy="7" r="4.75"/><path d="m10.5 10.5 3.75 3.75"/></svg>',
  filters:
    '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"' +
    ' aria-hidden="true"><path d="M2 4h7M12 4h2M2 12h2M7 12h7M2 8h3M8 8h6"/><circle cx="10.5" cy="4" r="1.5"/>' +
    '<circle cx="5.5" cy="12" r="1.5"/><circle cx="6.5" cy="8" r="1.5"/></svg>',
};

/** The browser bar color of each theme. It matches `--bg`, so the Safari side strip blends in. */
export const THEME_COLORS: Readonly<Record<string, string>> = tokens.themeColor(
  "theme",
  "graphite",
);
