/**
 * The accent of each Pigment palette, for `PRESSBED_ACCENT_PALETTE`.
 *
 * The accent, the ring and the primary button take the palette colour. The surfaces stay as they are, so contrast stays tested. The
 * values come from `packages/ui/assets/palettes/*.json` (`modes.light.accent`, `modes.dark.accent`).
 * `foreground` is the text colour that sits on the accent.
 */

export interface AccentPair {
  readonly accent: string;
  readonly foreground: string;
}

export interface PaletteAccent {
  readonly label: string;
  readonly light: AccentPair;
  readonly dark: AccentPair;
}

const WHITE = "#ffffff";
const INK = "#111111";

export const PALETTE_ACCENTS: Readonly<Record<string, PaletteAccent>> = {
  catppuccin: {
    label: "Catppuccin",
    light: { accent: "#8839ef", foreground: WHITE },
    dark: { accent: "#cba6f7", foreground: INK },
  },
  dracula: {
    label: "Dracula",
    light: { accent: "#644ac9", foreground: WHITE },
    dark: { accent: "#bd93f9", foreground: INK },
  },
  flexoki: {
    label: "Flexoki",
    light: { accent: "#205ea6", foreground: WHITE },
    dark: { accent: "#4385be", foreground: INK },
  },
  graphite: {
    label: "Graphite",
    light: { accent: "#18181b", foreground: WHITE },
    dark: { accent: "#fafafa", foreground: INK },
  },
  gruvbox: {
    label: "Gruvbox",
    light: { accent: "#076678", foreground: WHITE },
    dark: { accent: "#83a598", foreground: INK },
  },
  nord: {
    label: "Nord",
    light: { accent: "#5e81ac", foreground: WHITE },
    dark: { accent: "#88c0d0", foreground: INK },
  },
  "radix-sand": {
    label: "Radix Sand",
    light: { accent: "#12a594", foreground: INK },
    dark: { accent: "#29a383", foreground: INK },
  },
  solarized: {
    label: "Solarized",
    light: { accent: "#268bd2", foreground: INK },
    dark: { accent: "#268bd2", foreground: INK },
  },
  "tokyo-night": {
    label: "Tokyo Night",
    light: { accent: "#2e7de9", foreground: WHITE },
    dark: { accent: "#7aa2f7", foreground: INK },
  },
  "warm-editorial": {
    label: "Warm Editorial",
    light: { accent: "#536447", foreground: WHITE },
    dark: { accent: "#9cb08a", foreground: INK },
  },
  wire: {
    label: "Wire",
    light: { accent: "#111111", foreground: WHITE },
    dark: { accent: "#eeeeee", foreground: INK },
  },
};

export const PALETTE_IDS: ReadonlyArray<string> = Object.keys(PALETTE_ACCENTS).sort();

/**
 * CSS that applies one palette. Empty for no palette or an unknown id. An explicit `data-theme`
 * wins over the system preference, the same as for the design-system tokens.
 */
export const paletteCss = (id: string): string => {
  const palette = Object.hasOwn(PALETTE_ACCENTS, id) ? PALETTE_ACCENTS[id] : undefined;
  if (palette === undefined) return "";
  const vars = (pair: AccentPair): string =>
    `--accent:${pair.accent};--ring:${pair.accent};--primary:${pair.accent};--primary-foreground:${pair.foreground};`;
  return (
    `:root{${vars(palette.light)}}` +
    `@media (prefers-color-scheme:dark){:root:not([data-theme="light"]){${vars(palette.dark)}}}` +
    `:root[data-theme="dark"]{${vars(palette.dark)}}`
  );
};
