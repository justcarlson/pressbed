/**
 * The artifact editor kit: one stylesheet served at `/_/kit.css`. It styles the `doc`, `sheet`,
 * `design`, `slides` and `whiteboard` editors on Pigment-matching tokens.
 *
 * An artifact runs in a sandboxed frame and cannot see the shell's variables, so the kit carries
 * its own copy of the tokens. Light is the base. Dark follows `prefers-color-scheme`, and
 * `[data-theme="light"]` or `[data-theme="dark"]` on the root element overrides both.
 *
 * The CSS lives in a string so that the server bundle, the Worker build and the tests all read the
 * same bytes with no file lookup.
 */

const TOKENS_LIGHT = `
  color-scheme: light;
  --background: #fafafa;
  --card: #ffffff;
  --surface-2: #f4f4f5;
  --muted: #f4f4f5;
  --border: #e4e4e7;
  --border-strong: #c9c9ce;
  --foreground: #18181b;
  --muted-foreground: #52525b;
  --primary: #18181b;
  --primary-foreground: #fafafa;
  --accent: oklch(0.52 0.19 255);
  --ring: oklch(0.52 0.19 255);
  --destructive: #b91c1c;
  --surface-popover: #ffffff;
  --shadow-popover: 0 8px 28px rgba(24, 24, 27, 0.16), 0 0 0 1px rgba(24, 24, 27, 0.06);
  --backdrop: rgba(24, 24, 27, 0.4);
  --grid-dot: rgba(24, 24, 27, 0.16);
  --stage: #0b0c0e;
  --stage-foreground: #e8e8ea;
  --stage-muted: #9a9aa2;
  --chart-1: #0072b2;
  --chart-2: #d55e00;
  --chart-3: #009e73;
  --chart-4: #cc79a7;
  --chart-5: #b87e00;
  --chart-6: #007ea7;
  --chart-7: #3f3f46;
  --chart-8: #8b5cf6;
  --viz-1: var(--chart-1);
  --viz-2: var(--chart-2);
  --viz-3: var(--chart-3);
  --viz-4: var(--chart-4);
  --viz-5: var(--chart-5);
  --viz-6: var(--chart-6);
  --viz-7: var(--chart-7);
  --viz-8: var(--chart-8);`;

const TOKENS_DARK = `
  color-scheme: dark;
  --background: #09090b;
  --card: #111113;
  --surface-2: #18181b;
  --muted: #18181b;
  --border: rgba(255, 255, 255, 0.08);
  --border-strong: rgba(255, 255, 255, 0.16);
  --foreground: #ededed;
  --muted-foreground: #a1a1aa;
  --primary: #ededed;
  --primary-foreground: #09090b;
  --accent: oklch(0.62 0.19 255);
  --ring: oklch(0.62 0.19 255);
  --destructive: #f87171;
  --surface-popover: #1c1c1f;
  --shadow-popover: 0 8px 28px rgba(0, 0, 0, 0.6), 0 0 0 1px rgba(255, 255, 255, 0.08);
  --backdrop: rgba(0, 0, 0, 0.6);
  --grid-dot: rgba(255, 255, 255, 0.14);
  --chart-1: #7cc4f2;
  --chart-2: #ff9a5c;
  --chart-3: #5bd9b8;
  --chart-4: #f0a6ca;
  --chart-5: #f5c26b;
  --chart-6: #9bd8ff;
  --chart-7: #d4d4d8;
  --chart-8: #c4b5fd;`;

const CHECK_MASK = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Cpath d='M3.5 8.5l3 3 6-7' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'/%3E%3C/svg%3E")`;

const BASE = `
@font-face {
  font-family: "Hanken Grotesk";
  font-weight: 100 900;
  font-style: normal;
  font-display: swap;
  src: url("hanken.woff2") format("woff2");
}
:root {${TOKENS_LIGHT}
  --pb-radius-sm: 6px;
  --pb-radius: 8px;
  --pb-radius-lg: 12px;
  --pb-control: 32px;
  --pb-font: "Hanken Grotesk", system-ui, -apple-system, "Segoe UI", sans-serif;
  --pb-mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
  --pb-bg: var(--background);
  --pb-fg: var(--foreground);
  --pb-muted: var(--muted-foreground);
  --pb-border: var(--border);
  --pb-accent: var(--primary);
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {${TOKENS_DARK}
  }
}
:root[data-theme="dark"] {${TOKENS_DARK}
}
:root[data-theme="light"] {${TOKENS_LIGHT}
}
* { box-sizing: border-box; }
html, body { margin: 0; background: var(--background); color: var(--foreground); }
body { font: 14px/1.45 var(--pb-font); -webkit-font-smoothing: antialiased; }
h1, h2, h3 { margin: 0; font-weight: 650; letter-spacing: -0.01em; }
h1 { font-size: 22px; }
h2 { font-size: 17px; }
h3 { font-size: 14px; }
a { color: var(--accent); }
:focus-visible { outline: 2px solid var(--ring); outline-offset: 1px; }
.dim { color: var(--muted-foreground); }
.grow { flex: 1; }
::selection { background: color-mix(in srgb, var(--accent) 35%, transparent); }

button, select, input, textarea { font: inherit; color: inherit; }
button, select {
  min-height: var(--pb-control);
  padding: 0 12px;
  border: 0;
  border-radius: var(--pb-radius);
  background: var(--surface-2);
  box-shadow: inset 0 0 0 1px var(--border-strong);
  cursor: pointer;
  white-space: nowrap;
}
button:hover:not(:disabled), select:hover:not(:disabled) { background-color: var(--muted); box-shadow: inset 0 0 0 1px var(--muted-foreground); }
button:disabled, select:disabled { opacity: 0.45; cursor: default; }
button.on, button[aria-pressed="true"] { background: var(--foreground); color: var(--background); box-shadow: none; }
button.go { background: var(--primary); color: var(--primary-foreground); box-shadow: none; font-weight: 600; }
button.go:hover:not(:disabled) { background: var(--primary); opacity: 0.88; }
button.quiet { background: transparent; box-shadow: none; }
button.quiet:hover:not(:disabled) { background: var(--muted); box-shadow: none; }
select {
  appearance: none;
  padding-right: 28px;
  background-image:
    linear-gradient(45deg, transparent 50%, var(--muted-foreground) 50%),
    linear-gradient(135deg, var(--muted-foreground) 50%, transparent 50%);
  background-position: calc(100% - 15px) 55%, calc(100% - 10px) 55%;
  background-size: 5px 5px;
  background-repeat: no-repeat;
}
input, textarea {
  min-height: var(--pb-control);
  padding: 0 10px;
  border: 0;
  border-radius: var(--pb-radius-sm);
  background: var(--card);
  box-shadow: inset 0 0 0 1px var(--border-strong);
}
textarea { padding: 8px 10px; }
input:focus-visible, textarea:focus-visible { outline: 2px solid var(--ring); outline-offset: 0; }
input[type="checkbox"], input[type="radio"] { min-height: 0; accent-color: var(--primary); }
input[type="color"] { padding: 2px; width: var(--pb-control); }
input[type="file"][hidden] { display: none; }
* { scrollbar-width: thin; scrollbar-color: var(--border-strong) transparent; }
`;

const DOC = `
#bar {
  position: sticky;
  top: 0;
  z-index: 5;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  padding: 8px 12px;
  background: var(--background);
  border-bottom: 1px solid var(--border);
}
#bar[hidden] { display: none; }
#bar .sep { width: 1px; height: 20px; margin: 0 4px; background: var(--border-strong); }
#bar #status { margin-left: auto; color: var(--muted-foreground); font: 12px var(--pb-mono); }
#bar #status.err { color: var(--destructive); }
#doc {
  max-width: 760px;
  margin: 0 auto;
  padding: 56px 64px 160px;
  min-height: 60vh;
  outline: none;
  font-size: 16px;
  line-height: 1.65;
  overflow-wrap: anywhere;
}
#doc[contenteditable="false"] { cursor: default; }
#doc h1 { font-size: 34px; line-height: 1.2; margin: 0 0 20px; }
#doc h2 { font-size: 24px; line-height: 1.3; margin: 32px 0 12px; }
#doc h3 { font-size: 19px; line-height: 1.35; margin: 24px 0 8px; }
#doc p { margin: 0 0 14px; }
#doc:empty::before, #doc > p:only-child:empty::before {
  content: attr(data-placeholder);
  color: var(--muted-foreground);
}
#doc a { color: var(--accent); text-decoration: underline; text-underline-offset: 2px; }
#doc ul, #doc ol { margin: 0 0 14px; padding-left: 26px; }
#doc li { margin: 2px 0; }
#doc blockquote {
  margin: 0 0 14px;
  padding: 2px 0 2px 16px;
  border-left: 3px solid var(--border-strong);
  color: var(--muted-foreground);
}
#doc hr { border: 0; border-top: 1px solid var(--border-strong); margin: 28px 0; }
#doc code {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--muted);
  font: 0.88em var(--pb-mono);
}
#doc pre {
  margin: 0 0 14px;
  padding: 12px 14px;
  overflow-x: auto;
  border-radius: var(--pb-radius);
  background: var(--muted);
  box-shadow: inset 0 0 0 1px var(--border);
  font: 13px/1.55 var(--pb-mono);
}
#doc pre code { padding: 0; background: none; font: inherit; }
#doc table { width: 100%; margin: 0 0 14px; border-collapse: collapse; table-layout: fixed; }
#doc th, #doc td {
  min-width: 48px;
  padding: 6px 10px;
  border: 1px solid var(--border-strong);
  text-align: left;
  vertical-align: top;
}
#doc th { background: var(--muted); font-weight: 650; }

/* Checklist. The box is a mask, so it follows the theme in the editor and in a static export. */
#doc li[data-todo], .doc-static li[data-todo] {
  position: relative;
  list-style: none;
  margin-left: -26px;
  padding-left: 30px;
}
#doc li[data-todo]::before, .doc-static li[data-todo]::before {
  content: "";
  position: absolute;
  left: 4px;
  top: 0.32em;
  width: 16px;
  height: 16px;
  border-radius: 4px;
  box-shadow: inset 0 0 0 1.5px var(--muted-foreground);
  background: transparent;
  cursor: pointer;
}
#doc li[data-todo="done"]::before, .doc-static li[data-todo="done"]::before {
  background: var(--primary);
  box-shadow: none;
}
#doc li[data-todo="done"]::after, .doc-static li[data-todo="done"]::after {
  content: "";
  position: absolute;
  left: 4px;
  top: 0.32em;
  width: 16px;
  height: 16px;
  background: var(--primary-foreground);
  pointer-events: none;
  -webkit-mask: ${CHECK_MASK} center / 14px no-repeat;
  mask: ${CHECK_MASK} center / 14px no-repeat;
}
#doc li[data-todo="done"], .doc-static li[data-todo="done"] {
  color: var(--muted-foreground);
  text-decoration: line-through;
}

/* Figures and embeds. The align and size classes work in the editor and in a static export. */
#doc figure, .doc-static figure { position: relative; margin: 18px auto; max-width: 100%; clear: both; }
#doc figure img, #doc figure video, .doc-static figure img, .doc-static figure video {
  display: block;
  max-width: 100%;
  height: auto;
  margin: 0 auto;
  border-radius: var(--pb-radius);
}
#doc figure.size-small, .doc-static figure.size-small { width: 33%; }
#doc figure.size-medium, .doc-static figure.size-medium { width: 60%; }
#doc figure.align-left, .doc-static figure.align-left { float: left; margin: 6px 20px 12px 0; }
#doc figure.align-right, .doc-static figure.align-right { float: right; margin: 6px 0 12px 20px; }
#doc figure.align-center, .doc-static figure.align-center { float: none; margin-left: auto; margin-right: auto; }
#doc figure.media-selected { outline: 2px solid var(--ring); outline-offset: 3px; border-radius: var(--pb-radius); }
#doc figcaption, .doc-static figcaption {
  margin-top: 6px;
  color: var(--muted-foreground);
  font-size: 13px;
  text-align: center;
}
#doc figcaption:empty::before { content: "Add a caption"; opacity: 0.55; }
.doc-static figcaption:empty { display: none; }
#doc .embed-button, .doc-static .embed-button {
  position: relative;
  display: block;
  width: 100%;
  aspect-ratio: 16 / 9;
  padding: 0;
  border-radius: var(--pb-radius);
  background: var(--muted);
  box-shadow: inset 0 0 0 1px var(--border-strong);
  color: var(--foreground);
  font-weight: 600;
}
#doc iframe, .doc-static iframe {
  display: block;
  width: 100%;
  aspect-ratio: 16 / 9;
  border: 0;
  border-radius: var(--pb-radius);
  background: var(--stage, #000);
}

/* A placeholder drawn over the empty line it names: the controller sets its place and its font. */
#hint {
  position: absolute;
  z-index: 1;
  color: var(--muted-foreground);
  opacity: 0.6;
  white-space: nowrap;
  pointer-events: none;
}
#hint[hidden] { display: none; }
#menu {
  position: absolute;
  z-index: 20;
  display: flex;
  flex-direction: column;
  min-width: 220px;
  max-height: 320px;
  overflow-y: auto;
  padding: 4px;
  border-radius: var(--pb-radius-lg);
  background: var(--surface-popover);
  box-shadow: var(--shadow-popover);
}
#menu[hidden] { display: none; }
#menu button {
  display: flex;
  align-items: baseline;
  gap: 10px;
  width: 100%;
  min-height: 34px;
  text-align: left;
  background: transparent;
  box-shadow: none;
}
#menu button b { min-width: 74px; font-weight: 600; }
#menu button span { color: var(--muted-foreground); font-size: 12px; }
#menu button.on, #menu button[aria-selected="true"] { background: var(--muted); color: var(--foreground); }

dialog#embed-dialog {
  width: min(420px, calc(100vw - 32px));
  padding: 18px;
  border: 0;
  border-radius: var(--pb-radius-lg);
  background: var(--surface-popover);
  color: var(--foreground);
  box-shadow: var(--shadow-popover);
}
dialog#embed-dialog::backdrop { background: var(--backdrop); }
dialog#embed-dialog p { margin: 6px 0 12px; color: var(--muted-foreground); }
dialog#embed-dialog label { display: block; margin-bottom: 6px; font-weight: 600; }
dialog#embed-dialog input { width: 100%; }
#embed-error { min-height: 18px; margin-top: 6px; color: var(--destructive); font-size: 13px; }
dialog#embed-dialog .actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }

@media (max-width: 720px) {
  #doc { padding: 28px 18px 120px; font-size: 17px; }
  #doc h1 { font-size: 28px; }
  #doc figure.size-small, #doc figure.size-medium,
  .doc-static figure.size-small, .doc-static figure.size-medium { width: 100%; }
  #doc figure.align-left, #doc figure.align-right,
  .doc-static figure.align-left, .doc-static figure.align-right { float: none; margin: 18px auto; }
}
`;

const SHEET = `
#tools { position: sticky; top: 0; z-index: 6; background: var(--background); border-bottom: 1px solid var(--border); }
#tools #bar { position: static; border-bottom: 0; }
#format { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; padding: 4px 12px; }
#formula { display: flex; align-items: center; gap: 8px; padding: 4px 12px 8px; }
#fx { color: var(--muted-foreground); font: italic 13px var(--pb-mono); }
#cellref { min-width: 56px; color: var(--muted-foreground); font: 12px var(--pb-mono); text-align: center; }
#formula input { flex: 1; font-family: var(--pb-mono); }
.sheet-wrap { overflow: auto; max-height: calc(100vh - 120px); }
table.sheet { border-collapse: separate; border-spacing: 0; font: 13px var(--pb-font); }
table.sheet th, table.sheet td {
  min-width: 88px;
  height: 28px;
  padding: 0 8px;
  border-right: 1px solid var(--border);
  border-bottom: 1px solid var(--border);
  background: var(--card);
  white-space: nowrap;
}
table.sheet thead th { position: sticky; top: 0; z-index: 2; background: var(--muted); font-weight: 600; color: var(--muted-foreground); }
table.sheet tbody th { position: sticky; left: 0; z-index: 1; min-width: 40px; background: var(--muted); color: var(--muted-foreground); font-weight: 500; text-align: center; }
table.sheet td.num { text-align: right; font-variant-numeric: tabular-nums; }
table.sheet td.selected { background: color-mix(in srgb, var(--accent) 14%, var(--card)); }
table.sheet td.active { box-shadow: inset 0 0 0 2px var(--accent); }
table.sheet td.err { color: var(--destructive); }
`;

const CANVAS = `
body.canvas { display: grid; grid-template-columns: 1fr 260px; grid-template-rows: auto 1fr; height: 100vh; overflow: hidden; }
body.canvas #bar { grid-column: 1 / -1; }
#view {
  position: relative;
  overflow: hidden;
  background-color: var(--background);
  background-image: radial-gradient(var(--grid-dot) 1px, transparent 1px);
  background-size: 22px 22px;
  touch-action: none;
}
#world { position: absolute; left: 0; top: 0; transform-origin: 0 0; }
.board, .surface { position: absolute; border-radius: var(--pb-radius); box-shadow: inset 0 0 0 1px var(--border-strong); }
.board { background: var(--card); }
.label { position: absolute; color: var(--muted-foreground); font: 12px var(--pb-mono); }
.note, .sticky {
  position: absolute;
  padding: 10px 12px;
  border-radius: 4px;
  color: #1d1c19;
  background: #fde68a;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.25);
}
.note.gray, .sticky.gray { background: #d6d3d1; }
.note.blue, .sticky.blue { background: #bfdbfe; }
.note.green, .sticky.green { background: #bbf7d0; }
.note.pink, .sticky.pink { background: #fbcfe8; }
.title1 { position: absolute; font-size: 28px; font-weight: 700; letter-spacing: -0.02em; }
#pick { position: absolute; pointer-events: none; border-radius: 4px; box-shadow: 0 0 0 2px var(--background), 0 0 0 4px var(--accent); }
#panel { padding: 12px; overflow-y: auto; border-left: 1px solid var(--border); background: var(--background); }
#panel .field, #panel .row { display: flex; flex-direction: column; gap: 4px; margin-bottom: 10px; }
#panel .row { flex-direction: row; align-items: center; gap: 6px; }
#panel .field > label { color: var(--muted-foreground); font-size: 12px; }
body.readonly #panel, body.readonly .handle { display: none; }
body.readonly.canvas { grid-template-columns: 1fr; }

/* Slides: the stage is a fixed dark surface in both themes. */
#player { position: fixed; inset: 0; z-index: 30; display: flex; flex-direction: column; background: var(--stage, #0b0c0e); color: var(--stage-foreground, #e8e8ea); }
#player[hidden] { display: none; }
#phud { display: flex; align-items: center; gap: 8px; padding: 8px 12px; color: var(--stage-muted, #9a9aa2); font: 12px var(--pb-mono); }
#stage { position: relative; flex: 1; overflow: hidden; }
#player:fullscreen #phud { opacity: 0; transition: opacity 0.2s; }
#player:fullscreen:hover #phud { opacity: 1; }

/* Whiteboard */
#world svg { position: absolute; left: 0; top: 0; overflow: visible; pointer-events: none; }
#world svg line { stroke: var(--foreground); stroke-width: 2; stroke-linecap: round; }
#world svg line.sel { stroke: var(--accent); }
.shape, .box, .text { position: absolute; padding: 8px 10px; border-radius: var(--pb-radius); background: var(--card); color: var(--foreground); box-shadow: inset 0 0 0 2px var(--foreground); }
.text { background: transparent; box-shadow: none; }
.shape.white, .box.white, .note.white { background: #ffffff; color: #1d1c19; }
.sel { outline: 2px solid var(--accent); outline-offset: 2px; }
.sel::after { content: ""; position: absolute; right: -7px; bottom: -7px; width: 10px; height: 10px; border-radius: 2px; background: var(--accent); }
.from { outline: 2px dashed var(--accent); outline-offset: 2px; }

@media (max-width: 720px) {
  body.canvas { grid-template-columns: 1fr; grid-template-rows: auto 1fr auto; }
  #panel { border-left: 0; border-top: 1px solid var(--border); max-height: 40vh; }
}
`;

const TOUCH = `
@media (pointer: coarse) {
  button, select, input:not([type="checkbox"]):not([type="radio"]):not([type="color"]), #menu button {
    min-height: 44px;
    min-width: 44px;
  }
  input[type="checkbox"], input[type="radio"] { width: 24px; height: 24px; }
  #doc li[data-todo]::before, #doc li[data-todo="done"]::after { width: 22px; height: 22px; top: 0.2em; }
  #doc li[data-todo] { padding-left: 38px; }
  table.sheet th, table.sheet td { height: 44px; }
}
`;

const PRINT = `
@media print {
  html, body { background: #ffffff; color: #000000; }
  #bar, #hint, #menu, #panel, #tools, dialog { display: none; }
  #doc { max-width: none; padding: 0; color: #000000; }
  #doc li[data-todo]::before { box-shadow: inset 0 0 0 1.5px #000000; }
  body.canvas { display: block; height: auto; overflow: visible; }
}
body.preview #bar, body.preview #hint, body.preview #menu, body.preview #panel, body.preview #tools { display: none; }
body.preview #doc { padding-top: 24px; }
body.preview.canvas { display: block; }
`;

/** The full `kit.css`, the same bytes on every build. */
export const KIT_CSS: string = [BASE, DOC, SHEET, CANVAS, TOUCH, PRINT].join("\n").trimStart();
