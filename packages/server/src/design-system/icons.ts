/**
 * 16px stroke icons on a 24px grid, after Lucide's geometry, plus the Pressbed `P` monogram. Each
 * icon is a plain view function of `h`, so any component's view can draw it. Icons are decorative
 * (`aria-hidden`) unless the caller passes a `label`.
 */
import type { Html } from "effect/ui/html";

/** A circle as path data, so each icon is one list of paths. */
const circle = (cx: number, cy: number, r: number): string =>
  `M${cx - r} ${cy}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;

const STAR =
  "M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z";

/** Path data for every icon. */
export const ICON_PATHS = {
  search: [circle(11, 11, 8), "m21 21-4.3-4.3"],
  star: [STAR],
  starFilled: [STAR],
  share: [
    circle(18, 5, 3),
    circle(6, 12, 3),
    circle(18, 19, 3),
    "m8.59 13.51 6.83 3.98",
    "m15.41 6.51-6.82 3.98",
  ],
  archive: [
    "M3 3h18a1 1 0 0 1 1 1v3a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z",
    "M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8",
    "M10 12h4",
  ],
  trash: [
    "M3 6h18",
    "M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6",
    "M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2",
    "M10 11v6",
    "M14 11v6",
  ],
  copy: [
    "M10 8h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H10a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2z",
    "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2",
  ],
  check: ["M20 6 9 17l-5-5"],
  chevronDown: ["m6 9 6 6 6-6"],
  chevronRight: ["m9 18 6-6-6-6"],
  moreHorizontal: [circle(12, 12, 1), circle(19, 12, 1), circle(5, 12, 1)],
  sun: [
    circle(12, 12, 4),
    "M12 2v2",
    "M12 20v2",
    "m4.93 4.93 1.41 1.41",
    "m17.66 17.66 1.41 1.41",
    "M2 12h2",
    "M20 12h2",
    "m6.34 17.66-1.41 1.41",
    "m19.07 4.93-1.41 1.41",
  ],
  moon: ["M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9z"],
  monitor: [
    "M4 3h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z",
    "M8 21h8",
    "M12 17v4",
  ],
  command: ["M15 6v12a3 3 0 1 0 3-3H6a3 3 0 1 0 3 3V6a3 3 0 1 0-3 3h12a3 3 0 1 0-3-3"],
  filter: ["M22 3H2l8 9.46V19l4 2v-8.54L22 3z"],
  sliders: [
    "M21 4h-7",
    "M10 4H3",
    "M21 12h-9",
    "M8 12H3",
    "M21 20h-5",
    "M12 20H3",
    "M14 2v4",
    "M8 10v4",
    "M16 18v4",
  ],
  plus: ["M5 12h14", "M12 5v14"],
  x: ["M18 6 6 18", "m6 6 12 12"],
  externalLink: [
    "M15 3h6v6",
    "M10 14 21 3",
    "M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6",
  ],
  lock: [
    "M5 11h14a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2z",
    "M7 11V7a5 5 0 0 1 10 0v4",
  ],
  globe: [circle(12, 12, 10), "M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20", "M2 12h20"],
  users: [
    "M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2",
    circle(9, 7, 4),
    "M22 21v-2a4 4 0 0 0-3-3.87",
    "M16 3.13a4 4 0 0 1 0 7.75",
  ],
  key: [circle(7.5, 15.5, 5.5), "m21 2-9.6 9.6", "m15.5 7.5 3 3L22 7l-3-3"],
  terminal: ["m4 17 6-6-6-6", "M12 19h8"],
  folder: [
    "M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2z",
  ],
  tag: [
    "M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z",
    circle(7.5, 7.5, 0.5),
  ],
  alertTriangle: [
    "m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3",
    "M12 9v4",
    "M12 17h.01",
  ],
  info: [circle(12, 12, 10), "M12 16v-4", "M12 8h.01"],
  clock: [circle(12, 12, 10), "M12 6v6l4 2"],
  eye: [
    "M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0",
    circle(12, 12, 3),
  ],
  code: ["m16 18 6-6-6-6", "m8 6-6 6 6 6"],
  logOut: ["M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4", "m16 17 5-5-5-5", "M21 12H9"],
  arrowLeft: ["m12 19-7-7 7-7", "M19 12H5"],
  fileText: [
    "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z",
    "M14 2v4a2 2 0 0 0 2 2h4",
    "M16 13H8",
    "M16 17H8",
    "M10 9H8",
  ],
} as const satisfies Record<string, ReadonlyArray<string>>;

export type IconName = keyof typeof ICON_PATHS;

export interface IconOptions {
  /** An accessible name. Without it the icon is hidden from assistive technology. */
  readonly label?: string | undefined;
  /** The rendered size in px. The default is 16. */
  readonly size?: number | undefined;
}

/** One icon by name. */
export const Icon = <M>(h: Html.H<M>, name: IconName, options: IconOptions = {}) => {
  const size = String(options.size ?? 16);
  const svg = h.svg.class("pb-icon").attrs({
    viewBox: "0 0 24 24",
    width: size,
    height: size,
    fill: name === "starFilled" ? "currentColor" : "none",
    stroke: "currentColor",
    "stroke-width": "2",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "data-icon": name,
  });
  const labelled =
    options.label === undefined
      ? svg.attr("aria-hidden", "true")
      : svg.attrs({ role: "img", "aria-label": options.label });
  const paths: ReadonlyArray<string> = ICON_PATHS[name];
  return labelled.children(paths.map((d) => h.path.attr("d", d)));
};

const named =
  (name: IconName) =>
  <M>(h: Html.H<M>, options: IconOptions = {}) =>
    Icon(h, name, options);

/** Each icon as its own view function: `Icons.search(h)`. */
export const Icons = {
  search: named("search"),
  star: named("star"),
  starFilled: named("starFilled"),
  share: named("share"),
  archive: named("archive"),
  trash: named("trash"),
  copy: named("copy"),
  check: named("check"),
  chevronDown: named("chevronDown"),
  chevronRight: named("chevronRight"),
  moreHorizontal: named("moreHorizontal"),
  sun: named("sun"),
  moon: named("moon"),
  monitor: named("monitor"),
  command: named("command"),
  filter: named("filter"),
  sliders: named("sliders"),
  plus: named("plus"),
  x: named("x"),
  externalLink: named("externalLink"),
  lock: named("lock"),
  globe: named("globe"),
  users: named("users"),
  key: named("key"),
  terminal: named("terminal"),
  folder: named("folder"),
  tag: named("tag"),
  alertTriangle: named("alertTriangle"),
  info: named("info"),
  clock: named("clock"),
  eye: named("eye"),
  code: named("code"),
  logOut: named("logOut"),
  arrowLeft: named("arrowLeft"),
  fileText: named("fileText"),
} as const;

/**
 * The Pressbed mark: a rounded square with a `P` cut from it. The letter takes the page
 * background through `.pb-mark-letter`, so the mark works in both themes.
 */
export const PressbedMark = <M>(h: Html.H<M>, options: IconOptions = {}) => {
  const size = String(options.size ?? 24);
  return h.svg
    .class("pb-mark-svg")
    .attrs({
      viewBox: "0 0 24 24",
      width: size,
      height: size,
      fill: "none",
      role: "img",
      "aria-label": options.label ?? "Pressbed",
    })
    .children(
      h.path.attrs({
        d: "M6 2h12a4 4 0 0 1 4 4v12a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V6a4 4 0 0 1 4-4z",
        fill: "currentColor",
      }),
      h.path.class("pb-mark-letter").attrs({
        d: "M9.5 17.5v-11h3.75a3.25 3.25 0 0 1 0 6.5H9.5",
        stroke: "currentColor",
        "stroke-width": "2.25",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
      }),
    );
};
