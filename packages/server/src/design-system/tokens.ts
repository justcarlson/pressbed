/**
 * The Pressbed design tokens and base styles, as one stylesheet. Dark is the default. Light applies
 * under `prefers-color-scheme: light` or `data-theme="light"`, and `data-theme="dark"` forces dark.
 * Components style state from the `data-*` attributes the kit writes, so no class follows the Model.
 */

const DARK = `
  color-scheme: dark;
  --background: #09090b;
  --card: #111113;
  --surface-2: #18181b;
  --muted: #18181b;
  --border: rgba(255, 255, 255, 0.08);
  --border-strong: rgba(255, 255, 255, 0.14);
  --foreground: #ededed;
  --muted-foreground: #a1a1aa;
  --primary: #ededed;
  --primary-foreground: #09090b;
  --ring: oklch(0.62 0.19 255);
  --accent: oklch(0.62 0.19 255);
  --destructive: #f87171;
  --destructive-foreground: #09090b;
  --success: #4ade80;
  --warning: #fbbf24;
  --star: #eab308;
  --surface-popover: #111113;
  --row-hover: #141416;
  --destructive-solid: #dc2626;
  --surface-dialog: #151518;
  --border-dialog: rgba(255, 255, 255, 0.14);
  --shadow-dialog: 0 24px 64px rgba(0, 0, 0, 0.72);
  --shadow-card: 0 1px 0 rgb(255 255 255 / 0.03) inset, 0 1px 3px rgb(0 0 0 / 0.4);
  --shadow-overlay: 0 8px 24px rgb(0 0 0 / 0.5);
  --shadow-popover: 0 12px 32px rgb(0 0 0 / 0.55), 0 2px 6px rgb(0 0 0 / 0.4);
  --backdrop: rgba(0, 0, 0, 0.72);
  --skeleton: rgba(255, 255, 255, 0.06);
`;

const LIGHT = `
  color-scheme: light;
  --background: #fafafa;
  --card: #ffffff;
  --surface-2: #f4f4f5;
  --muted: #f4f4f5;
  --border: #e4e4e7;
  --border-strong: #d4d4d8;
  --foreground: #18181b;
  --muted-foreground: #52525b;
  --primary: #18181b;
  --primary-foreground: #fafafa;
  --ring: oklch(0.55 0.19 255);
  --accent: oklch(0.55 0.19 255);
  --destructive: #b91c1c;
  --destructive-foreground: #ffffff;
  --success: #15803d;
  --warning: #92400e;
  --star: #d97706;
  --surface-popover: #ffffff;
  --row-hover: #f4f4f5;
  --destructive-solid: #dc2626;
  --surface-dialog: #ffffff;
  --border-dialog: #d4d4d8;
  --shadow-dialog: 0 24px 64px rgb(0 0 0 / 0.16), 0 2px 8px rgb(0 0 0 / 0.06);
  --shadow-card: 0 1px 2px rgb(0 0 0 / 0.05), 0 1px 3px rgb(0 0 0 / 0.04);
  --shadow-overlay: 0 8px 24px rgb(0 0 0 / 0.10);
  --shadow-popover: 0 12px 32px rgb(0 0 0 / 0.12), 0 2px 6px rgb(0 0 0 / 0.06);
  --backdrop: rgb(0 0 0 / 0.32);
  --skeleton: rgba(0, 0, 0, 0.06);
`;

const SHARED = `
  --font-sans: "Geist", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
  --font-mono: "Geist Mono", ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace;
  --text-12: 12px;
  --text-13: 13px;
  --text-14: 14px;
  --text-16: 16px;
  --text-20: 20px;
  --text-24: 24px;
  --space-1: 4px;
  --space-2: 8px;
  --space-3: 12px;
  --space-4: 16px;
  --space-5: 20px;
  --space-6: 24px;
  --space-8: 32px;
  --space-10: 40px;
  --space-12: 48px;
  --radius-sm: 6px;
  --radius: 8px;
  --radius-lg: 12px;
  --control-sm: 28px;
  --control-md: 36px;
  --control-lg: 40px;
  --header-h: 56px;
  --container: 1200px;
  --gutter: 16px;
  --fast: 120ms;
  --slow: 200ms;
  --ease: cubic-bezier(0.2, 0, 0, 1);
  --safe-bottom: calc(64px + env(safe-area-inset-bottom, 0px));
`;

/**
 * Built with `concat` marked pure, so the browser bundle drops the whole sheet: only the server
 * reads it.
 */
export const DESIGN_SYSTEM_CSS = /* @__PURE__ */ "".concat(
  `
:root { `,
  SHARED,
  " ",
  DARK,
  ` }
:root[data-theme="dark"] { `,
  DARK,
  ` }
@media (prefers-color-scheme: light) { :root:not([data-theme="dark"]) { `,
  LIGHT,
  ` } }
:root[data-theme="light"] { `,
  LIGHT,
  ` }
/* Up to 1024px is tablet class: touch sizes do not depend on how the browser reports its pointer. */
@media (pointer: coarse), (max-width: 1024px) {
  :root { --control-sm: 44px; --control-md: 44px; --control-lg: 44px; --header-h: 48px; }
}
:root { --gutter: 24px; }
@media (max-width: 1023px) { :root { --gutter: 20px; } }
@media (max-width: 767px) { :root { --header-h: 48px; --gutter: 16px; } }
@media (max-width: 420px) { :root { --gutter: 16px; } }
@media (max-height: 420px) and (orientation: landscape) { :root { --header-h: 48px; } }
@media (prefers-reduced-motion: reduce) { :root { --fast: 0ms; --slow: 0ms; } }

*, *::before, *::after { box-sizing: border-box; }
html { background: var(--background); }
body {
  margin: 0;
  background: var(--background);
  color: var(--foreground);
  font-family: var(--font-sans);
  font-size: var(--text-14);
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
.pb-tabular { font-variant-numeric: tabular-nums; }
.pb-mono { font-family: var(--font-mono); }
.pb-muted { color: var(--muted-foreground); }
.pb-sr-only {
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0;
}
:where(a, button, input, select, textarea, summary, [tabindex]):focus:not(:focus-visible) { outline: none; }
:where(a, button, input, select, textarea, summary, [tabindex]):focus-visible {
  outline: 2px solid var(--ring);
  outline-offset: 2px;
}
.pb-icon { width: 16px; height: 16px; flex: none; }

/* UA popover resets: positioners and backdrops draw nothing by themselves. */
.pb-positioner, .pb-backdrop, .pb-viewport {
  border: 0; padding: 0; margin: 0; background: none; overflow: visible; color: inherit;
}
.pb-positioner { z-index: 60; opacity: 1; }
.pb-backdrop { position: fixed; inset: 0; background: var(--backdrop); }
.pb-backdrop, .pb-toast {
  transition: opacity var(--slow) var(--ease), transform var(--slow) var(--ease),
    translate var(--slow) var(--ease);
}
.pb-backdrop[data-starting-style], .pb-backdrop[data-ending-style] { opacity: 0; }
/* Popups are opaque from the first frame: only a short scale, so no text shows through them. */
.pb-popup { opacity: 1; transition: transform var(--fast) var(--ease); }
.pb-popup[data-starting-style], .pb-popup[data-ending-style] { transform: scale(0.98); }

/* Buttons */
.pb-button {
  display: inline-flex; align-items: center; justify-content: center; gap: var(--space-2);
  height: var(--control-md); padding: 0 var(--space-3);
  border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
  background: var(--card); color: var(--foreground);
  font: 500 var(--text-13)/1 var(--font-sans); white-space: nowrap; cursor: pointer;
  text-decoration: none;
  transition: background var(--fast) var(--ease), border-color var(--fast) var(--ease),
    color var(--fast) var(--ease);
}
.pb-button:hover, .pb-button:focus-visible, .pb-button:visited { text-decoration: none; }
.pb-button:hover { background: var(--surface-2); }
.pb-button[data-size="sm"] { height: var(--control-sm); padding: 0 var(--space-2); font-size: var(--text-12); }
.pb-button[data-size="lg"] { height: var(--control-lg); padding: 0 var(--space-4); font-size: var(--text-14); }
.pb-button[data-variant="primary"] { background: var(--primary); color: var(--primary-foreground); border-color: var(--primary); }
.pb-button[data-variant="primary"]:hover { opacity: 0.9; }
.pb-button[data-variant="ghost"] { background: transparent; border-color: transparent; }
.pb-button[data-variant="ghost"]:hover { background: var(--surface-2); }
.pb-button[data-variant="destructive"] {
  background: var(--destructive-solid); color: #fff; border-color: var(--destructive-solid);
}
.pb-button[data-variant="destructive"]:hover { background: var(--destructive-solid); opacity: 0.9; }
.pb-button[data-variant="destructive"]:not(:disabled):not([data-disabled]) {
  background: #dc2626; color: #ffffff; border-color: #dc2626; opacity: 1;
}
.pb-button[data-variant="destructive"]:not(:disabled):not([data-disabled]):hover { background: #b91c1c; border-color: #b91c1c; }
.pb-button[data-variant="destructive-outline"] {
  background: transparent; color: var(--destructive);
  border-color: color-mix(in srgb, var(--destructive) 45%, transparent);
}
.pb-button[data-variant="destructive-outline"]:hover {
  background: color-mix(in srgb, var(--destructive) 10%, transparent);
}
.pb-button[data-variant="destructive"][data-disabled], .pb-button[data-variant="destructive"]:disabled { opacity: 0.42; }
.pb-button[data-disabled], .pb-button:disabled { opacity: 0.45; cursor: not-allowed; }
.pb-button[data-disabled]:hover, .pb-button:disabled:hover { opacity: 0.45; }
/* A disabled primary reads as muted, not as a dimmed call to action. */
.pb-button[data-variant="primary"][data-disabled], .pb-button[data-variant="primary"]:disabled { opacity: 0.42; cursor: not-allowed; }
.pb-button[data-variant="primary"][data-disabled]:hover, .pb-button[data-variant="primary"]:disabled:hover { opacity: 0.42; }
/* A disabled button is plainly inert: flat muted surface and border, no hover change. */
.pb-button[data-disabled], .pb-button:disabled,
.pb-button[data-variant][data-disabled], .pb-button[data-variant]:disabled {
  opacity: 0.6; cursor: not-allowed; pointer-events: auto;
  background: var(--surface-2); border-color: var(--border); color: var(--muted-foreground);
}
.pb-button[data-disabled]:hover, .pb-button:disabled:hover,
.pb-button[data-variant][data-disabled]:hover, .pb-button[data-variant]:disabled:hover {
  opacity: 0.6; background: var(--surface-2); border-color: var(--border);
}
.pb-icon-button { width: var(--control-md); padding: 0; }
.pb-icon-button[data-size="sm"] { width: var(--control-sm); }
.pb-icon-button[data-size="lg"] { width: var(--control-lg); }

/* Badge, Kbd, Avatar */
.pb-badge {
  display: inline-flex; align-items: center; gap: var(--space-1); height: 20px; padding: 0 var(--space-2);
  border: 1px solid var(--border); border-radius: 999px;
  font: 500 var(--text-12)/1 var(--font-sans); color: var(--muted-foreground); background: var(--surface-2);
}
.pb-badge[data-tone="success"] { color: var(--success); }
.pb-badge[data-tone="warning"] { color: var(--warning); }
.pb-badge[data-tone="destructive"] { color: var(--destructive); }
/* Mixed toward the text color: plain accent on surface-2 is 4.48:1 in light mode. */
.pb-badge[data-tone="accent"] { color: color-mix(in oklab, var(--accent) 85%, var(--foreground)); }
.pb-kbd {
  display: inline-flex; flex: none; align-items: center; justify-content: center; white-space: nowrap;
  min-width: 20px; height: 20px; padding: 0 var(--space-1);
  border: 1px solid var(--border); border-bottom-width: 2px; border-radius: 4px;
  font: 500 var(--text-12)/1 var(--font-mono); color: var(--muted-foreground); background: var(--card);
}
.pb-avatar {
  display: inline-grid; place-items: center; flex: none; flex-shrink: 0; width: 28px; height: 28px; border-radius: 999px;
  background: var(--surface-2); border: 1px solid var(--border);
  font: 600 var(--text-12)/1 var(--font-sans); color: var(--foreground); overflow: hidden;
}
.pb-avatar img { width: 100%; height: 100%; object-fit: cover; }

/* Inputs */
.pb-input {
  height: var(--control-md); width: 100%; padding: 0 var(--space-3);
  border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
  background: var(--card); color: var(--foreground); font: var(--text-14)/1 var(--font-sans);
  transition: border-color var(--fast) var(--ease);
}
.pb-input::placeholder { color: color-mix(in srgb, var(--muted-foreground) 62%, transparent); opacity: 1; }
.pb-input[aria-invalid="true"] { border-color: var(--destructive); }
.pb-input:focus { outline: none; }
.pb-input:focus-visible { outline: 2px solid var(--ring); outline-offset: -1px; border-color: var(--ring); }

/* Breadcrumb */
.pb-breadcrumb ol { display: flex; align-items: center; gap: 6px; margin: 0; padding: 0; list-style: none; min-width: 0; }
.pb-breadcrumb li { display: inline-flex; align-items: center; gap: 6px; min-width: 0; color: var(--muted-foreground); }
.pb-breadcrumb li > .pb-icon { flex: none; }
.pb-breadcrumb li:last-child { color: var(--foreground); font-weight: 500; }
.pb-breadcrumb a {
  display: inline-block; min-width: 0; max-width: 100%; color: inherit; text-decoration: none;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.pb-breadcrumb a:hover { color: var(--foreground); }
.pb-breadcrumb li { flex: 0 1 auto; white-space: nowrap; }
.pb-breadcrumb li:first-child, .pb-breadcrumb li:nth-child(2):not(:last-child) { flex: none; }
.pb-breadcrumb li:last-child { flex: 0 1 auto; }
.pb-breadcrumb li:nth-child(4):last-child { flex: none; }
.pb-breadcrumb li > span { display: block; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
@media (max-width: 900px) {
  .pb-breadcrumb li:not(:nth-last-child(-n+2)) { display: none; }
  .pb-breadcrumb li:nth-last-child(2) > .pb-icon:first-child { display: none; }
  .pb-breadcrumb li:nth-last-child(2) { flex: 0 1 auto; max-width: 72%; }
}
@media (max-width: 479px) {
  .pb-breadcrumb li:not(:last-child) { display: none; }
  .pb-breadcrumb li:last-child > .pb-icon:first-child { display: none; }
}

/* Empty state, skeleton */
.pb-empty {
  display: grid; justify-items: center; gap: var(--space-2); padding: var(--space-12) var(--space-6);
  background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-lg);
  box-shadow: var(--shadow-card); text-align: center;
}
.pb-empty-icon {
  display: grid; place-items: center; width: 40px; height: 40px; margin-bottom: var(--space-2);
  border: 1px solid var(--border-strong); border-radius: var(--radius); background: var(--surface-2);
  color: var(--muted-foreground);
}
.pb-empty h3 { margin: 0; font-size: var(--text-16); font-weight: 600; text-wrap: balance; }
.pb-empty p { margin: 0; color: var(--muted-foreground); max-width: 44ch; text-wrap: balance; }
.pb-empty .pb-dialog-actions { justify-content: center; margin-top: var(--space-4); flex-wrap: wrap; }
.pb-empty p.pb-empty-hint { margin-top: var(--space-3); font-size: var(--text-12); }
/* Wide enough that the whole connect command (about 590px with a five-digit port) shows on a desktop or tablet card. */
.pb-empty-command { display: grid; gap: var(--space-2); justify-items: center; width: min(100%, 680px); min-width: 0; }
.pb-empty-command .pb-empty-hint { margin: var(--space-3) 0 0; }
.pb-empty-command .pb-code { width: 100%; text-align: left; }
/* A count inside a button reads like the count in a tab: small and muted. */
.pb-btn-count { margin-left: 6px; color: var(--muted-foreground); font-size: var(--text-12); }
/* A phone: the primary action spans the row and the others share the row below in equal columns, so no button is left on a row of its own. */
@media (max-width: 480px) {
  .pb-empty .pb-empty-actions { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-2); width: 100%; }
  .pb-empty .pb-empty-actions > :first-child { grid-column: 1 / -1; }
  .pb-empty .pb-empty-actions > :last-child:nth-child(even) { grid-column: 1 / -1; }
  .pb-empty .pb-empty-actions > * { justify-content: center; }
}
/* The quiet action keeps a hairline on every screen, so it matches the bordered button beside it. */
.pb-empty .pb-empty-actions > .pb-button[data-variant="ghost"] { border-color: var(--border-strong); background: var(--card); }
.pb-skeleton { display: block; height: 16px; border-radius: var(--radius-sm); background: var(--skeleton); }
@media (prefers-reduced-motion: no-preference) {
  .pb-skeleton { animation: pb-pulse 1.4s ease-in-out infinite; }
}
@keyframes pb-pulse { 50% { opacity: 0.5; } }

/* Code block */
.pb-code {
  display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: var(--space-1);
  margin: 0; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2);
}
.pb-code pre {
  margin: 0; padding: var(--space-3) 14px; min-width: 0;
  overflow-x: auto; font: var(--text-13)/1.6 var(--font-mono); white-space: pre;
  -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 20px), transparent);
  mask-image: linear-gradient(to right, #000 calc(100% - 20px), transparent);
}
/* A phone scrolls long commands sideways: a wider right fade says so, and end padding lets the last
   characters clear the fade once scrolled to the end. */
@media (max-width: 767px) {
  .pb-code pre {
    padding-right: 32px;
    -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 32px), transparent);
    mask-image: linear-gradient(to right, #000 calc(100% - 32px), transparent);
  }
}
.pb-code:not(:has(.pb-code-copy)) { grid-template-columns: minmax(0, 1fr); }
.pb-code-prompt { user-select: none; -webkit-user-select: none; color: var(--muted-foreground); }
.pb-code-copy { position: static; margin-right: var(--space-1); align-self: center; }
.pb-code-copy[data-copied] { color: var(--success); }

/* Cards and tables */
.pb-card {
  background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-lg);
  box-shadow: var(--shadow-card);
}
.pb-grid { display: grid; gap: var(--space-4); grid-template-columns: repeat(auto-fill, minmax(min(100%, 280px), 1fr)); }
.pb-table-wrap { overflow-x: auto; border: 1px solid var(--border); border-radius: var(--radius-lg); }
.pb-table { width: 100%; border-collapse: collapse; font-size: var(--text-13); }
.pb-table th {
  text-align: left; font-weight: 500; color: var(--muted-foreground);
  padding: var(--space-2) var(--space-3); border-bottom: 1px solid var(--border);
}
.pb-table td { padding: var(--space-2) var(--space-3); border-bottom: 1px solid var(--border); }
.pb-table tr:last-child td { border-bottom: 0; }

/* Overlays: dialog, alert dialog, drawer, popover, menu, select, combobox, tooltip */
.pb-dialog-viewport { position: fixed; inset: 0; display: grid; place-items: center; padding: calc(var(--space-4) + env(safe-area-inset-top, 0px)) calc(var(--space-4) + env(safe-area-inset-right, 0px)) calc(var(--space-4) + env(safe-area-inset-bottom, 0px)) calc(var(--space-4) + env(safe-area-inset-left, 0px)); }
.pb-dialog-viewport[data-inline] { position: static; inset: auto; display: block; padding: 0; }
.pb-dialog, .pb-overlay {
  background: var(--card); color: var(--foreground); border: 1px solid var(--border-strong);
  border-radius: var(--radius-lg); box-shadow: var(--shadow-overlay);
}
.pb-dialog:not([data-inline]), .pb-drawer {
  background: var(--surface-dialog); border-color: var(--border-dialog); box-shadow: var(--shadow-dialog);
}
.pb-dialog { position: relative; width: min(100%, 480px); max-height: calc(100dvh - 32px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px)); overflow: auto; padding: var(--space-6); }
.pb-dialog-body { display: contents; }
/* A short landscape screen: the dialog is a flex column. The title stays, the body scrolls and the
   actions stay in view under a hairline. The command palette lays itself out and is left alone. */
@media (max-height: 420px) and (orientation: landscape) {
  .pb-dialog-viewport:not([data-inline]):not(.pb-palette-viewport) { padding: calc(var(--space-2) + env(safe-area-inset-top, 0px)) calc(var(--space-2) + env(safe-area-inset-right, 0px)) calc(var(--space-2) + env(safe-area-inset-bottom, 0px)) calc(var(--space-2) + env(safe-area-inset-left, 0px)); }
  .pb-dialog:not([data-inline]):not(.pb-palette) {
    display: flex; flex-direction: column; overflow: hidden; max-height: calc(100dvh - 16px - env(safe-area-inset-top, 0px) - env(safe-area-inset-bottom, 0px));
    padding: var(--space-4);
  }
  .pb-dialog:not([data-inline]):not(.pb-palette) > .pb-dialog-body {
    display: block; flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain;
    /* A soft shadow at the foot shows only while more content waits below, so a cut line reads as scroll. */
    background:
      linear-gradient(var(--surface-dialog), var(--surface-dialog)) bottom / 100% 16px no-repeat local,
      linear-gradient(to top, color-mix(in oklab, var(--foreground) 12%, transparent), transparent) bottom / 100% 16px no-repeat scroll;
  }
  .pb-dialog:not([data-inline]):not(.pb-palette) > .pb-dialog-title,
  .pb-dialog:not([data-inline]):not(.pb-palette) > .pb-dialog-description { flex: none; }
  .pb-dialog:not([data-inline]):not(.pb-palette) > .pb-dialog-description { margin-bottom: var(--space-3); }
  .pb-dialog:not([data-inline]):not(.pb-palette) > .pb-dialog-actions {
    flex: none; margin-top: var(--space-3); padding-top: var(--space-3); border-top: 1px solid var(--border);
  }
}
.pb-dialog-close { position: absolute; top: var(--space-3); right: var(--space-3); color: var(--muted-foreground); }
.pb-dialog:has(.pb-dialog-close) .pb-dialog-title { padding-right: var(--space-8); }
.pb-dialog[data-size="lg"] { width: min(100%, 720px); }
.pb-dialog-title { margin: 0 0 var(--space-2); font-size: var(--text-16); font-weight: 600; }
.pb-dialog-description { margin: 0 0 var(--space-4); color: var(--muted-foreground); }
.pb-dialog-actions { display: flex; justify-content: flex-end; gap: var(--space-2); margin-top: var(--space-6); }
.pb-dialog[data-inline] { position: static; margin: 0; box-shadow: none; }
.pb-dialog[hidden] { display: none; }
.pb-drawer-viewport { position: fixed; inset: 0; display: flex; align-items: flex-end; }
.pb-drawer {
  width: 100%; max-height: min(85dvh, calc(100dvh - env(safe-area-inset-top, 0px))); overflow: auto; padding: var(--space-4) calc(var(--space-4) + env(safe-area-inset-right, 0px)) var(--safe-bottom) calc(var(--space-4) + env(safe-area-inset-left, 0px));
  background: var(--card); border-top: 1px solid var(--border-strong);
  border-radius: var(--radius-lg) var(--radius-lg) 0 0; box-shadow: var(--shadow-overlay);
  transform: translateY(var(--drawer-swipe-movement-y, 0px));
  transition: transform var(--slow) var(--ease);
}
/* A scroll that reaches the sheet's end stays in the sheet and never moves the page behind it. */
.pb-drawer { overscroll-behavior: contain; -webkit-overflow-scrolling: touch; }
.pb-drawer-handle { width: 36px; height: 4px; margin: calc(var(--space-2) * -1) auto var(--space-3); border-radius: 999px; background: var(--border-strong); }
@media (min-width: 768px) { .pb-drawer-handle { display: none; } }
.pb-drawer-header { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); margin-bottom: var(--space-2); }
.pb-drawer-header .pb-dialog-title { margin: 0; }
.pb-drawer[data-starting-style], .pb-drawer[data-ending-style] { transform: translateY(100%); }
@media (min-width: 768px) {
  .pb-drawer-viewport { justify-content: flex-end; align-items: stretch; }
  .pb-drawer { width: calc(420px + env(safe-area-inset-right, 0px)); max-height: none; padding-top: calc(var(--space-4) + env(safe-area-inset-top, 0px)); border-radius: 0; border-top: 0; border-left: 1px solid var(--border-strong); }
  .pb-drawer[data-starting-style], .pb-drawer[data-ending-style] { transform: translateX(100%); }
}
.pb-overlay, .pb-popover, .pb-menu, .pb-select-popup, .pb-combobox-popup {
  background: var(--surface-popover); border: 1px solid var(--border-strong);
  box-shadow: var(--shadow-popover); opacity: 1; z-index: 60;
}
.pb-overlay { min-width: 180px; padding: var(--space-1); }
.pb-popover { padding: var(--space-3); max-width: min(360px, calc(100vw - 32px)); }
.pb-menu-item, .pb-option {
  display: flex; align-items: center; gap: var(--space-2); min-height: var(--control-md);
  padding: 0 var(--space-2); border-radius: var(--radius-sm); cursor: default; user-select: none;
  font-size: var(--text-13);
}
.pb-menu-item[data-highlighted], .pb-option[data-highlighted] { background: var(--surface-2); }
.pb-menu-item[data-disabled], .pb-option[data-disabled] { opacity: 0.5; }
.pb-menu-item[data-tone="destructive"] { color: var(--destructive); }
/* A hairline sets the first destructive item apart from the safe ones above it. */
.pb-menu-sep { height: 1px; margin: var(--space-1) calc(var(--space-1) * -1); background: var(--border); }
/* A popup never outgrows the screen: it scrolls inside its own box, clamped to the room the
   positioner measured around its anchor. */
.pb-select-popup, .pb-combobox-popup { max-height: min(260px, var(--available-height, calc(100dvh - 24px))); overflow-y: auto; overscroll-behavior: contain; }
.pb-menu { max-height: min(320px, var(--available-height, calc(100dvh - 24px))); overflow-y: auto; overscroll-behavior: contain; }
.pb-popover { max-height: min(460px, var(--available-height, calc(100dvh - 24px))); overflow-y: auto; overscroll-behavior: contain; }
.pb-option-indicator { margin-left: auto; }
.pb-select-trigger { justify-content: space-between; min-width: 100px; width: auto; background: var(--card); }
.pb-select-trigger[data-popup-open] { border-color: color-mix(in srgb, var(--foreground) 45%, transparent); }
.pb-combobox { position: relative; display: flex; align-items: center; }
.pb-combobox .pb-input { padding-right: var(--control-md); }
.pb-combobox .pb-icon-button { position: absolute; right: 2px; }
@media (pointer: coarse), (max-width: 1024px) { .pb-combobox .pb-icon-button { right: 0; } }
.pb-combobox-empty { padding: var(--space-2); color: var(--muted-foreground); font-size: var(--text-13); }
.pb-tooltip {
  padding: var(--space-1) var(--space-2); border-radius: var(--radius-sm); background: var(--foreground);
  color: var(--background); font-size: var(--text-12); box-shadow: var(--shadow-overlay);
}

/* Tabs, collapsible, checkbox */
.pb-tabs-list { position: relative; display: flex; gap: var(--space-4); border-bottom: 1px solid var(--border); overflow-x: auto; }
.pb-tab {
  position: relative; height: 40px; padding: 0; border: 0; background: none; cursor: pointer;
  color: var(--muted-foreground); font: 500 var(--text-13)/1 var(--font-sans); white-space: nowrap;
  transition: color var(--fast) var(--ease);
}
.pb-tab:hover { color: var(--foreground); }
.pb-tab[data-active] { color: var(--foreground); }
.pb-tab[data-active]::after {
  content: ""; position: absolute; left: 0; right: 0; bottom: 0; height: 2px; background: var(--foreground);
}
.pb-tab-panel { padding-top: var(--space-4); min-width: 0; }
.pb-tabs { min-width: 0; }
/* The label starts on the plumb line: a 44px touch box grows to the right of it, never around it. */
@media (pointer: coarse), (max-width: 1024px) { .pb-tab { display: inline-flex; align-items: center; justify-content: flex-start; height: 44px; min-width: 44px; text-align: left; } }
.pb-collapsible-trigger { display: inline-flex; align-items: center; gap: var(--space-1); }
.pb-collapsible-trigger .pb-icon { transition: transform var(--fast) var(--ease); }
.pb-collapsible-trigger[data-panel-open] .pb-icon { transform: rotate(90deg); }
.pb-checkbox {
  display: inline-grid; place-items: center; width: 16px; height: 16px; padding: 0;
  border: 1px solid var(--border-strong); border-radius: 4px; background: var(--card);
  color: var(--primary-foreground); cursor: pointer;
}
.pb-checkbox[data-checked] { background: var(--primary); border-color: var(--primary); }
.pb-checkbox-label { display: inline-flex; align-items: center; gap: var(--space-2); cursor: pointer; }
@media (pointer: coarse), (max-width: 1024px) { .pb-checkbox-label { min-height: 44px; } }

/* Toasts */
.pb-toasts {
  position: fixed; inset: auto calc(var(--space-4) + env(safe-area-inset-right, 0px)) var(--safe-bottom) auto; height: 0; z-index: 50;
  width: min(360px, calc(100vw - 32px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px))); border: 0; padding: 0; margin: 0; background: none; overflow: visible;
}
.pb-toast {
  position: absolute; right: 0; bottom: 0; width: 100%;
  display: flex; align-items: center; gap: var(--space-2);
  padding: var(--space-3) var(--space-4);
  background: var(--card); border: 1px solid var(--border-strong); border-radius: var(--radius);
  box-shadow: var(--shadow-overlay);
  translate: 0 calc(var(--toast-index, 0) * -8px);
  scale: calc(1 - var(--toast-index, 0) * 0.04);
}
.pb-toasts[data-expanded] .pb-toast { translate: 0 calc(var(--toast-offset-y, 0px) * -1); scale: 1; }
.pb-toast[data-starting-style], .pb-toast[data-ending-style] { opacity: 0; translate: 0 8px; }
.pb-toast[data-type="success"] { border-left: 3px solid var(--success); }
.pb-toast[data-type="error"] { border-left: 3px solid var(--destructive); }
.pb-toast[data-type="warning"] { border-left: 3px solid var(--warning); }
.pb-toast-title { font-weight: 600; font-size: var(--text-13); }
.pb-toast-body { flex: 1; display: grid; gap: var(--space-1); min-width: 0; }
.pb-toast-action, .pb-toast-close { flex: none; white-space: nowrap; }
.pb-toast-description { margin: 0; color: var(--muted-foreground); font-size: var(--text-13); }

/* App shell */
.pb-shell { min-height: 100dvh; padding-bottom: var(--safe-bottom); }
/* Off-screen until it has focus, then a pill at the top left, above the sticky header. */
.pb-skip {
  position: fixed; top: calc(var(--space-2) + env(safe-area-inset-top, 0px)); left: calc(var(--space-2) + env(safe-area-inset-left, 0px)); z-index: 70;
  display: inline-flex; align-items: center; min-height: 44px;
  padding: 0 var(--space-4); border-radius: 999px;
  background: var(--foreground); color: var(--background); font-size: var(--text-13); font-weight: 600;
  text-decoration: none; transform: translateY(-200%);
}
.pb-skip:focus-visible { transform: none; outline: 2px solid var(--ring); outline-offset: 2px; }
.pb-container { width: 100%; max-width: var(--container); margin: 0 auto; padding: 0 calc(var(--gutter) + env(safe-area-inset-right, 0px)) 0 calc(var(--gutter) + env(safe-area-inset-left, 0px)); }
.pb-header {
  position: sticky; top: 0; z-index: 40; padding-top: env(safe-area-inset-top, 0px); background: color-mix(in srgb, var(--background) 85%, transparent);
  backdrop-filter: saturate(1.8) blur(12px); border-bottom: 1px solid var(--border);
}
.pb-header-bar { display: flex; align-items: center; gap: var(--space-3); height: var(--header-h); }

.pb-mark { display: inline-flex; color: var(--foreground); text-decoration: none; }
.pb-mark svg { flex: none; width: 24px; height: 24px; }
.pb-mark-letter { stroke: var(--background); }
/* 12px gap plus 4px: a truncated breadcrumb keeps a 16px gutter before the search pill. */
.pb-header-crumbs { flex: 1; min-width: 0; overflow: hidden; margin-right: var(--space-1); }
.pb-header-actions { display: flex; align-items: center; gap: var(--space-2); }
.pb-command-trigger {
  color: var(--muted-foreground); width: 200px; justify-content: space-between;
  border-color: var(--border); border-radius: 999px; background: var(--surface-2); padding: 0 6px 0 12px;
}
/* One height for every topbar control: Search, Theme and Account match (36px on desktop, 44px on touch). */
.pb-header-actions .pb-command-trigger { height: var(--control-md); }
.pb-command-trigger:hover { color: var(--foreground); border-color: var(--border-strong); }
.pb-command-trigger .pb-command-label { flex: 1; text-align: left; font-weight: 400; }
.pb-command-trigger .pb-kbd { height: 20px; min-width: 22px; padding: 0 7px; border-radius: 999px; border-bottom-width: 1px; line-height: 1; }
.pb-header-icon { width: 44px; height: 44px; min-width: 44px; padding: 0; border-radius: var(--radius); }
.pb-theme-toggle.pb-header-icon { border-radius: 999px; }
.pb-theme-toggle.pb-header-icon:hover { background: var(--surface-2); }
@media (min-width: 1025px) and (pointer: fine) { .pb-header-icon { width: var(--control-md); height: var(--control-md); min-width: 0; } }
/* A touch screen has no hardware keyboard: the pill drops its shortcut hint and keeps the label. */
@media (pointer: coarse), (max-width: 1024px) { .pb-command-trigger .pb-kbd { display: none; } }
@media (max-width: 767px) {
  .pb-header-actions { gap: 2px; }
  .pb-header-actions .pb-command-trigger {
    width: 44px; height: 44px; min-width: 0; padding: 0; justify-content: center;
    border-radius: var(--radius); background: transparent; border-color: transparent;
  }
  .pb-command-trigger .pb-command-label, .pb-command-trigger .pb-kbd, :root[data-platform="mac"] .pb-command-trigger .pb-kbd-mac { display: none; }
}
.pb-subnav > .pb-container { display: flex; gap: var(--space-4); overflow-x: auto; scrollbar-width: none; }
.pb-subnav a {
  position: relative; display: inline-flex; align-items: center; height: 40px; color: var(--muted-foreground);
  text-decoration: none; font-size: var(--text-13); font-weight: 500; white-space: nowrap;
}
.pb-subnav a:hover { color: var(--foreground); }
.pb-subnav a[aria-current="page"] { color: var(--foreground); }
.pb-subnav a[aria-current="page"]::after {
  content: ""; position: absolute; left: 0; right: 0; bottom: 0; height: 2px; background: var(--foreground);
}
.pb-main { padding-top: var(--space-6); }
@media (max-width: 640px) {
  :root { --gutter: 16px; }
  .pb-main { padding-top: var(--space-5); }
}
`,
);
