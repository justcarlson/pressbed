/**
 * The CSS the `slides` page adds to `kit.css`: the strip, the 1280 × 720 stage and the layout of the
 * page. The colours come from the kit tokens; a slide keeps its own colours. While the capture
 * helper shoots, everything but the slide is hidden and the stage stops scaling.
 */
export const SLIDES_CSS = `
html, body { height: 100%; margin: 0; }
#app, .slides-shell { display: flex; flex-direction: column; height: 100vh; min-height: 0; }
#slides-host { flex: 1; min-height: 0; display: flex; }
#bar #hint { position: static; z-index: auto; white-space: normal; }
.slides-app { flex: 1; min-height: 0; display: grid; grid-template-columns: 176px 1fr; grid-template-rows: 1fr auto; }
#strip { grid-row: 1 / 3; display: flex; flex-direction: column; gap: 8px; padding: 8px; overflow-y: auto; border-right: 1px solid var(--border); background: var(--background); }
.thumb { position: relative; flex: none; width: 152px; height: 85px; padding: 0; overflow: hidden; border: 2px solid var(--border); border-radius: var(--pb-radius-sm); background: #fff; color: #1d1c19; cursor: pointer; }
.thumb[aria-current="true"] { border-color: var(--accent); }
.thumb-slide { position: absolute; left: 0; top: 0; width: 1280px; height: 720px; overflow: hidden; transform: scale(0.1156); transform-origin: 0 0; pointer-events: none; }
.thumb-num { position: absolute; left: 4px; bottom: 2px; padding: 0 4px; border-radius: 3px; background: rgba(0, 0, 0, 0.55); color: #fff; font: 11px var(--pb-mono); }
#stage-wrap { position: relative; overflow: hidden; background: var(--muted); min-height: 0; }
#scaler, #pscaler { position: absolute; left: 0; top: 0; width: 1280px; height: 720px; transform-origin: 0 0; }
.slide { position: relative; box-sizing: border-box; width: 1280px; height: 720px; padding: 64px 80px; overflow: hidden; background: #fff; color: #1d1c19; font: 32px/1.35 var(--pb-font); }
.slide:focus { outline: none; }
#slide { box-shadow: var(--shadow-popover); }
.slide h1 { margin: 0 0 24px; font-size: 72px; line-height: 1.1; }
.slide h2 { margin: 0 0 20px; font-size: 52px; line-height: 1.15; }
.slide h3 { margin: 0 0 16px; font-size: 40px; }
.slide ul, .slide ol { padding-left: 1.2em; }
.slide img { max-width: 100%; }
#notes { grid-column: 2; box-sizing: border-box; width: 100%; height: 96px; margin: 0; padding: 8px 12px; resize: none; border: 0; border-top: 1px solid var(--border); background: var(--background); color: var(--foreground); font: 14px var(--pb-font); }
.slides-app.phone { grid-template-columns: 1fr; grid-template-rows: auto 1fr auto; }
.slides-app.phone #strip { grid-row: 1; flex-direction: row; border-right: 0; border-bottom: 1px solid var(--border); }
.slides-app.phone #notes { grid-column: 1; }
#p-exit { margin-left: auto; min-width: 44px; min-height: 44px; padding: 0 16px; border: 1px solid currentColor; border-radius: var(--pb-radius-sm); background: transparent; color: inherit; font: inherit; cursor: pointer; }
#player:fullscreen #phud:focus-within { opacity: 1; }
@media (pointer: coarse) { #player:fullscreen #phud { opacity: 1; } }
body.shooting #bar, body.shooting #strip, body.shooting #notes, body.shooting #player { display: none !important; }
body.shooting .slides-app { display: block; }
body.shooting #stage-wrap { position: fixed; left: 0; top: 0; width: 1280px; height: 720px; overflow: visible; background: none; }
body.shooting #scaler { left: 0 !important; top: 0 !important; transform: none !important; }
body.shooting #slide { box-shadow: none; }
`;
