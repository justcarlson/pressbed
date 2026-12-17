/**
 * The gallery's stylesheet. It rides on the Pigment tokens in `DESIGN_SYSTEM_CSS`, so light and dark
 * both come from the same variables. Flat hairline cards, monochrome type labels and underline tabs:
 * no tinted slab, no blueprint pattern, no always-visible card actions.
 *
 * Breakpoints: 1024px and under is tablet class (drawer sidebar, 44px targets, overflow menu on each
 * card); 760px and under wraps the search onto its own row; 600px and under in portrait draws one
 * row per artifact. Card actions show on hover only for a fine pointer past 1024px.
 */
export const GALLERY_CSS = /* @__PURE__ */ `
html { background: var(--background); }
.pb-g-shell { display: flex; min-height: 100dvh; background: var(--background); color: var(--foreground); }

/* Sidebar */
.pb-g-side { width: 252px; flex: none; min-width: 0; display: flex; flex-direction: column; position: sticky; top: 0; height: 100dvh; background: var(--background); border-right: 1px solid var(--border); }
.pb-g-s-head { flex: none; display: flex; align-items: center; gap: 8px; padding: 10px 12px; min-height: 48px; border-bottom: 1px solid var(--border); }
.pb-g-mark { display: grid; place-items: center; width: 26px; height: 26px; flex: none; border-radius: var(--radius-sm); border: 1px solid var(--border); background: var(--surface-2); font: 600 12px/1 var(--font-mono); }
.pb-g-s-title { flex: 1; min-width: 0; display: grid; line-height: 1.25; }
.pb-g-s-title b { font-size: var(--text-13); font-weight: 600; }
.pb-g-s-title span { font-size: 11px; color: var(--muted-foreground); }
.pb-g-s-close { display: none; }
.pb-g-s-scroll { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: 6px; }
.pb-g-sec { padding: 4px 0; border-bottom: 1px solid var(--border); }
.pb-g-sec:last-child { border-bottom: 0; }
.pb-g-row { display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; min-height: 32px; padding: 0 8px; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--muted-foreground); font: 500 var(--text-13)/1.2 var(--font-sans); text-align: left; text-decoration: none; cursor: pointer; }
.pb-g-row:hover { background: var(--row-hover); color: var(--foreground); }
.pb-g-row[aria-current="true"] { background: var(--surface-2); color: var(--foreground); box-shadow: inset 2px 0 0 var(--foreground); }
.pb-g-row .pb-icon { flex: none; }
.pb-g-row-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pb-g-row-count { flex: none; font: 400 var(--text-12)/1 var(--font-mono); font-variant-numeric: tabular-nums; color: var(--muted-foreground); }
.pb-g-kids { display: flex; flex-direction: column; gap: 1px; padding-left: 10px; }
.pb-g-folder { display: flex; align-items: center; min-width: 0; border-radius: var(--radius-sm); }
.pb-g-folder > .pb-g-row { flex: 1; min-width: 0; }
.pb-g-chev { display: grid; place-items: center; width: 24px; height: 32px; flex: none; padding: 0; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--muted-foreground); cursor: pointer; }
.pb-g-chev .pb-icon { transition: transform var(--fast) var(--ease); }
.pb-g-chev[aria-expanded="true"] .pb-icon { transform: rotate(90deg); }
.pb-g-row.is-nested { padding-left: 34px; min-height: 28px; font-size: var(--text-12); font-weight: 400; }
.pb-g-s-foot { flex: none; display: flex; align-items: center; gap: 8px; padding: 10px 12px; border-top: 1px solid var(--border); }
.pb-g-avatar { display: grid; place-items: center; width: 28px; height: 28px; flex: none; border-radius: 50%; border: 1px solid var(--border-strong); background: var(--surface-2); font: 600 11px/1 var(--font-sans); text-transform: uppercase; }
.pb-g-owner { flex: 1; min-width: 0; display: grid; line-height: 1.3; }
.pb-g-owner b { font-size: var(--text-13); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pb-g-login { display: block; max-width: 100%; font: 400 11px/1.3 var(--font-mono); color: var(--muted-foreground); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pb-g-hush { filter: blur(5px); transition: filter var(--slow) var(--ease); user-select: none; }
.pb-g-hush:hover, .pb-g-hush:focus, .pb-g-hush:focus-visible, .pb-g-hush:focus-within { filter: blur(0); }
html.hush-off .pb-g-hush { filter: blur(0) !important; user-select: auto; }
.pb-g-scrim { display: none; }

/* Main column */
.pb-g-main { flex: 1; min-width: 0; display: flex; flex-direction: column; padding-bottom: var(--safe-bottom); }
.pb-g-top { position: sticky; top: 0; z-index: 10; display: flex; align-items: center; gap: 8px; min-width: 0; padding: 8px 12px; border-bottom: 1px solid var(--border); background: var(--card); }
.pb-g-left { display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1 1 160px; }
.pb-g-menu { display: none; place-items: center; width: 44px; height: 44px; flex: none; padding: 0; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--foreground); cursor: pointer; }
.pb-g-bars { position: relative; display: block; width: 16px; height: 2px; border-radius: 1px; background: currentColor; }
.pb-g-bars::before, .pb-g-bars::after { content: ""; position: absolute; left: 0; width: 16px; height: 2px; border-radius: 1px; background: currentColor; }
.pb-g-bars::before { top: -5px; }
.pb-g-bars::after { top: 5px; }
.pb-g-crumb { display: flex; align-items: center; gap: 4px; min-width: 0; overflow: hidden; font-size: var(--text-12); color: var(--muted-foreground); white-space: nowrap; }
.pb-g-crumb-link { display: inline-flex; align-items: center; justify-content: center; padding: 0 4px; border: 0; background: transparent; color: inherit; font: inherit; cursor: pointer; }
.pb-g-crumb-link:hover { color: var(--foreground); }
.pb-g-crumb-sep { flex: none; opacity: 0.6; }
.pb-g-crumb-cur { min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--foreground); font-weight: 600; }
.pb-g-search { position: relative; display: flex; align-items: center; flex: 1 1 200px; max-width: 420px; min-width: 110px; }
.pb-g-search > .pb-icon { position: absolute; left: 9px; color: var(--muted-foreground); pointer-events: none; z-index: 1; }
.pb-g-search .pb-input { width: 100%; height: 32px; padding: 0 34px 0 30px; background: var(--surface-2); font-size: var(--text-13); }
.pb-g-kbd { position: absolute; right: 8px; padding: 0 5px; border: 1px solid var(--border-strong); border-radius: 4px; font: 400 11px/1.5 var(--font-mono); color: var(--muted-foreground); pointer-events: none; }
.pb-g-right { display: flex; align-items: center; gap: 6px; flex: none; }
.pb-g-seg { display: inline-flex; align-items: center; gap: 2px; padding: 2px; border-radius: var(--radius-sm); background: var(--surface-2); border: 1px solid var(--border); }
.pb-g-seg-btn { display: inline-grid; place-items: center; width: 28px; height: 28px; padding: 0; border: 0; border-radius: 4px; background: transparent; color: var(--muted-foreground); cursor: pointer; }
.pb-g-seg-btn[aria-pressed="true"] { background: var(--seg-thumb); color: var(--foreground); box-shadow: var(--shadow-card); }
.pb-g-new { gap: 6px; min-width: 44px; justify-content: center; }

/* Type tabs */
.pb-g-tabs { display: flex; align-items: stretch; gap: 22px; padding: 0 16px; border-bottom: 1px solid var(--border); overflow-x: auto; scrollbar-width: none; }
.pb-g-tabs::-webkit-scrollbar { display: none; }
.pb-g-tab { position: relative; flex: none; min-width: 44px; height: 38px; padding: 0 2px; border: 0; background: transparent; color: var(--muted-foreground); font: 500 var(--text-13)/1 var(--font-sans); white-space: nowrap; cursor: pointer; transition: color var(--fast) var(--ease); }
.pb-g-tab:hover { color: var(--foreground); }
.pb-g-tab[aria-pressed="true"] { color: var(--foreground); }
.pb-g-tab[aria-pressed="true"]::after { content: ""; position: absolute; left: 0; right: 0; bottom: -1px; height: 2px; background: var(--foreground); }
.pb-g-tab-count { margin-left: 5px; font: 400 11px var(--font-mono); color: var(--muted-foreground); }
.pb-g-tabs :focus-visible { outline-offset: -2px; }

/* Needs attention: one hairline row, never a tinted slab */
.pb-g-attn { display: flex; flex-wrap: wrap; align-items: center; gap: 0 8px; min-height: 44px; padding: 0 12px; border-bottom: 1px solid var(--border); background: var(--background); font-size: var(--text-13); }
.pb-g-attn > .pb-icon { color: var(--warning); }
.pb-g-attn-label { font-weight: 600; }
.pb-g-attn-count { color: var(--muted-foreground); font-size: var(--text-12); }
.pb-g-attn-links { display: flex; flex-wrap: wrap; align-items: center; gap: 0 12px; margin: 0 0 0 4px; padding: 0; list-style: none; min-width: 0; }
.pb-g-attn-links a { display: inline-flex; align-items: center; min-height: 44px; color: var(--foreground); text-decoration: underline; text-decoration-color: var(--border-strong); text-underline-offset: 3px; }
.pb-g-attn-links a:hover { text-decoration-color: var(--foreground); }

.pb-g-notice { display: flex; align-items: center; gap: 8px; margin: 12px 16px 0; padding: 4px 4px 4px 12px; border: 1px solid var(--border-strong); border-radius: var(--radius); background: var(--card); font-size: var(--text-13); }
.pb-g-notice span { flex: 1; min-width: 0; }

/* Content */
.pb-g-content { display: flex; flex-direction: column; gap: 14px; padding: 16px; min-width: 0; }
.pb-g-head { display: flex; align-items: baseline; gap: 10px; min-width: 0; }
.pb-g-title { margin: 0; font-size: var(--text-20); font-weight: 600; letter-spacing: -0.01em; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.pb-g-count { flex: none; font-size: var(--text-12); color: var(--muted-foreground); }
.pb-g-results { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; align-content: start; margin: 0; padding: 0; list-style: none; }
.pb-g-results.is-list { display: flex; flex-direction: column; gap: 6px; }

.pb-g-card { position: relative; min-width: 0; border: 1px solid var(--border); border-radius: var(--radius); background: var(--card); overflow: hidden; transition: border-color var(--fast) var(--ease); }
.pb-g-card:hover, .pb-g-card:focus-within { border-color: var(--border-strong); }
.pb-g-card.is-archived { border-style: dashed; background: var(--surface-2); }
.pb-g-open { display: flex; flex-direction: column; width: 100%; min-width: 0; color: inherit; text-decoration: none; }
.pb-g-open:focus-visible { outline: 2px solid var(--ring); outline-offset: -2px; }
.pb-g-thumb { position: relative; display: block; aspect-ratio: 16 / 10; background: var(--surface-2); border-bottom: 1px solid var(--border); overflow: hidden; }
.pb-g-tbadge { position: absolute; top: 8px; left: 8px; padding: 2px 5px; border-radius: 3px; border: 1px solid var(--border); background: var(--card); color: var(--foreground); font: 500 10px/1.25 var(--font-mono); text-transform: uppercase; letter-spacing: 0.05em; }
.pb-g-body { display: grid; gap: 3px; padding: 10px 12px 12px; min-width: 0; }
.pb-g-name { font-size: var(--text-14); font-weight: 500; line-height: 1.35; overflow: hidden; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow-wrap: anywhere; }
.pb-g-meta { font-size: var(--text-12); color: var(--muted-foreground); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pb-g-flag { color: var(--foreground); font-weight: 500; }

/* Monochrome motifs */
.pb-g-motif { position: absolute; inset: 0; display: flex; flex-direction: column; gap: 7px; padding: 30px 16px 12px; overflow: hidden; }
.pb-g-bar { display: block; flex: none; height: 5px; border-radius: 3px; background: var(--border-strong); }
.pb-g-bar.is-title { height: 8px; background: var(--muted-foreground); opacity: 0.55; margin-bottom: 4px; }
.pb-g-m-sheet { display: grid; grid-template-columns: repeat(4, 1fr); grid-auto-rows: 1fr; gap: 0; padding: 0; }
.pb-g-cell { border-right: 1px solid var(--border); border-bottom: 1px solid var(--border); }
.pb-g-cell.is-head { background: var(--card); border-bottom-color: var(--border-strong); }
.pb-g-m-design { display: block; padding: 0; }
.pb-g-art { position: absolute; border: 1px solid var(--border-strong); background: var(--card); }
.pb-g-art.a1 { left: 14%; top: 26%; width: 34%; height: 48%; border-radius: 4px; }
.pb-g-art.a2 { left: 52%; top: 20%; width: 26%; aspect-ratio: 1; border-radius: 50%; }
.pb-g-art.a3 { left: 46%; top: 56%; width: 38%; height: 24%; border-radius: 4px; border-style: dashed; background: transparent; }
.pb-g-m-slides { flex-direction: row; gap: 8px; padding: 12px; }
.pb-g-slide { flex: 1; min-width: 0; display: flex; flex-direction: column; justify-content: center; gap: 7px; padding: 0 12px; border: 1px solid var(--border-strong); border-radius: 4px; background: var(--card); }
.pb-g-strip { flex: none; width: 16%; display: flex; flex-direction: column; gap: 6px; }
.pb-g-pip { flex: 1; border: 1px solid var(--border); border-radius: 3px; background: var(--card); }
.pb-g-m-board { display: block; padding: 0; }
.pb-g-note { position: absolute; border: 1px solid var(--border-strong); border-radius: 4px; background: var(--card); }
.pb-g-note.n1 { left: 10%; top: 28%; width: 28%; height: 30%; }
.pb-g-note.n2 { left: 56%; top: 22%; width: 30%; height: 26%; }
.pb-g-note.n3 { left: 36%; top: 64%; width: 28%; height: 22%; border-style: dashed; }
.pb-g-link { position: absolute; height: 0; border-top: 1px solid var(--border-strong); }
.pb-g-link.l1 { left: 38%; top: 40%; width: 18%; }
.pb-g-link.l2 { left: 48%; top: 52%; width: 14%; transform: rotate(60deg); transform-origin: left; }
.pb-g-m-page { padding: 12px 16px; }
.pb-g-nav { display: block; flex: none; height: 6px; margin-top: 18px; border-bottom: 1px solid var(--border-strong); }
.pb-g-hero { display: block; flex: 1; min-height: 8px; border: 1px dashed var(--border-strong); border-radius: 4px; }

/* Card actions: hover on a fine pointer past 1024px, the overflow menu everywhere else */
.pb-g-acts { display: none; }
.pb-g-more { position: absolute; top: 6px; right: 6px; z-index: 2; }
.pb-g-more .pb-icon-button { background: var(--card); border: 1px solid var(--border); }
@media (hover: hover) and (pointer: fine) and (min-width: 1025px) {
  .pb-g-more { display: none; }
  .pb-g-acts { position: absolute; top: 8px; right: 8px; z-index: 2; display: flex; align-items: center; gap: 2px; padding: 2px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--card); box-shadow: var(--shadow-overlay); opacity: 0; visibility: hidden; transform: translateY(2px); transition: opacity var(--fast) var(--ease), transform var(--fast) var(--ease), visibility var(--fast); }
  .pb-g-card:hover .pb-g-acts, .pb-g-card:focus-within .pb-g-acts { opacity: 1; visibility: visible; transform: none; }
}

/* List layout */
.pb-g-results.is-list .pb-g-open { display: grid; grid-template-columns: 132px minmax(0, 1fr); align-items: center; }
.pb-g-results.is-list .pb-g-thumb { aspect-ratio: 16 / 10; border-bottom: 0; border-right: 1px solid var(--border); }
.pb-g-results.is-list .pb-g-more { top: 50%; margin-top: -22px; }
.pb-g-results.is-list .pb-g-body { padding-right: 56px; }
@media (hover: hover) and (pointer: fine) and (min-width: 1025px) {
  .pb-g-results.is-list .pb-g-acts { top: 50%; margin-top: -17px; }
  .pb-g-results.is-list .pb-g-body { padding-right: 90px; }
}

.pb-g-empty { grid-column: 1 / -1; display: grid; justify-items: center; gap: 6px; padding: 48px 16px; border: 1px dashed var(--border-strong); border-radius: var(--radius); text-align: center; }
.pb-g-empty b { font-size: var(--text-14); }
.pb-g-empty span { color: var(--muted-foreground); font-size: var(--text-13); }
.pb-g-more-row { display: flex; align-items: center; justify-content: center; gap: 12px; flex-wrap: wrap; color: var(--muted-foreground); font-size: var(--text-12); }

/* Dialogs */
.pb-g-form { display: grid; gap: 14px; }
.pb-g-field { display: grid; gap: 6px; font-size: var(--text-13); font-weight: 500; }
.pb-g-chips { display: flex; flex-wrap: wrap; gap: 8px; }
.pb-g-chip { min-height: 32px; padding: 0 12px; border: 1px solid var(--border-strong); border-radius: var(--radius-sm); background: var(--card); color: var(--muted-foreground); font: 500 var(--text-13)/1 var(--font-sans); cursor: pointer; }
.pb-g-chip[aria-pressed="true"] { border-color: var(--foreground); color: var(--foreground); box-shadow: inset 0 0 0 1px var(--foreground); }
.pb-g-hint { margin: 0; color: var(--muted-foreground); font-size: var(--text-12); font-weight: 400; }

/* 1024px and under: drawer sidebar, 44px targets, two columns */
@media (max-width: 1024px) {
  .pb-g-side { display: none; position: fixed; top: 0; left: 0; bottom: 0; z-index: 20; width: 280px; height: auto; box-shadow: var(--shadow-overlay); }
  .pb-g-side.is-open { display: flex; }
  .pb-g-scrim { display: block; position: fixed; inset: 0; z-index: 15; padding: 0; border: 0; background: var(--backdrop); }
  .pb-g-menu { display: inline-grid; }
  .pb-g-s-close { display: inline-grid; }
  .pb-g-s-foot { padding-bottom: var(--safe-bottom); }
  .pb-g-top { padding: 4px 8px; gap: 4px; }
  .pb-g-left { flex: 1 1 120px; }
  .pb-g-right { gap: 4px; }
  .pb-g-seg { padding: 0; }
  .pb-g-seg-btn { width: 44px; height: 44px; }
  .pb-g-search .pb-input { height: 44px; padding-right: 10px; }
  .pb-g-kbd { display: none; }
  .pb-g-crumb-link { min-height: 44px; min-width: 44px; }
  .pb-g-results { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
  .pb-g-tab { height: 44px; }
  .pb-g-row, .pb-g-row.is-nested { min-height: 44px; }
  .pb-g-chev { width: 44px; height: 44px; }
  .pb-g-chip { min-height: 44px; }
  .pb-g-hush { display: inline-flex; align-items: center; min-height: 44px; }
}
@media (pointer: coarse) {
  .pb-g-seg-btn { width: 44px; height: 44px; }
  .pb-g-search .pb-input { height: 44px; }
  .pb-g-tab { height: 44px; }
  .pb-g-row, .pb-g-row.is-nested { min-height: 44px; }
  .pb-g-chev { width: 44px; height: 44px; }
  .pb-g-chip { min-height: 44px; }
  .pb-g-crumb-link { min-height: 44px; min-width: 44px; }
}
/* 760px and under: the search takes a row of its own */
@media (max-width: 760px) {
  .pb-g-top { flex-wrap: wrap; row-gap: 4px; }
  .pb-g-search { order: 5; flex: 1 1 100%; max-width: none; }
}
@media (max-width: 480px) {
  .pb-g-new-lbl { display: none; }
  .pb-g-tabs { gap: 20px; padding: 0 12px; }
  .pb-g-content { padding: 12px; }
}
@media (max-width: 600px) {
  .pb-g-side { width: min(300px, 86%); }
}
/* A phone held upright: one row per artifact, a square picture on the left */
@media (max-width: 600px) and (orientation: portrait) {
  .pb-g-results, .pb-g-results.is-list { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }
  .pb-g-results .pb-g-open, .pb-g-results.is-list .pb-g-open { display: grid; grid-template-columns: 96px minmax(0, 1fr); align-items: center; }
  .pb-g-results .pb-g-thumb, .pb-g-results.is-list .pb-g-thumb { aspect-ratio: 1 / 1; border-bottom: 0; border-right: 1px solid var(--border); }
  .pb-g-results .pb-g-tbadge { display: none; }
  .pb-g-results .pb-g-motif { padding: 14px 12px; gap: 6px; }
  .pb-g-results .pb-g-body, .pb-g-results.is-list .pb-g-body { padding: 8px 56px 8px 12px; }
  .pb-g-results .pb-g-more { top: 50%; margin-top: -22px; }
}
/* A phone on its side is short: keep the toolbar slim */
@media (max-height: 420px) and (orientation: landscape) {
  .pb-g-content { padding: 10px 12px; }
  .pb-g-tabs { padding: 0 12px; }
}
@media print { .pb-g-side, .pb-g-top, .pb-g-tabs { display: none; } }
`;
