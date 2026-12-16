/**
 * What the design page adds to `kit.css`: the layout of the parts the editor draws by hand. It
 * uses the kit's tokens only, so light and dark follow the page; a board's own CSS stays inside
 * its shadow root.
 */
export const DESIGN_CSS = `
#app, .design-app, #design-host { display: contents; }
#view { min-height: 0; min-width: 0; cursor: grab; user-select: none; }
#view:active { cursor: grabbing; }
#hint { position: absolute; left: 12px; bottom: 12px; max-width: min(360px, calc(100% - 24px)); padding: 6px 10px; border-radius: var(--pb-radius); background: var(--card); color: var(--muted-foreground); font-size: 12px; box-shadow: inset 0 0 0 1px var(--border); }
#hint[hidden], [data-edit][hidden] { display: none; }
.board > .surface { inset: 0; overflow: hidden; }
.board > .label { left: 0; bottom: calc(100% + 4px); white-space: nowrap; cursor: move; }
.board.tiny > .label { display: none; }
.board > .handle { position: absolute; right: -6px; bottom: -6px; width: 12px; height: 12px; border-radius: 3px; background: var(--accent); cursor: nwse-resize; }
.note, .title1 { cursor: move; white-space: pre-wrap; transform-origin: 0 0; }
#panel { min-height: 0; }
#panel .tag { margin: 0 0 10px; color: var(--muted-foreground); font: 12px var(--pb-mono); }
#panel .row { flex-wrap: wrap; }
#bar .grow { flex: 1; }
#bar #zoom { min-width: 48px; text-align: center; font-variant-numeric: tabular-nums; }
#conflict { display: flex; gap: 6px; }
@media (max-width: 720px) { #view { min-height: 240px; } }
`;
