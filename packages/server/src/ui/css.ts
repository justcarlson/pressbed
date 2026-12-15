/**
 * Styles for the management pages: the account menu, the dashboard toolbar, rows and favorites, the
 * bulk bar, the command palette, the auth cards, the draft page, the share panel and connect. They extend `DESIGN_SYSTEM_CSS` and only use
 * its tokens, so both themes work without a second set of colors.
 */

export const MANAGEMENT_CSS = `
/* Where sticky page chrome docks: under the one header bar. A drill-down page adds a slim sub-nav row to the header. */
:root { --sticky-top: calc(var(--header-h) + 1px + var(--safe-top)); }
:root:has(.pb-header > .pb-subnav) { --sticky-top: calc(var(--header-h) + var(--subnav-h) + 1px + var(--safe-top)); }
.pb-kbd-mac { display: none; }
/* :where() keeps the platform switch at one class of specificity, so a media query that hides a
   shortcut badge (a phone, a touch screen) always wins over it. */
:where(:root[data-platform="mac"]) .pb-kbd-mac { display: inline-flex; }
:where(:root[data-platform="mac"]) .pb-kbd-pc { display: none; }

/* Header: account menu, no permanent theme/sign-out/connect buttons */
.pb-header-actions { flex: none; }
/* The account button and the search pill beside it share one height and one radius. */
.pb-account-trigger { gap: 6px; padding: 0 var(--space-2) 0 var(--space-1); height: var(--control-md); border-radius: 999px; }
.pb-account-label { max-width: 140px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
@media (max-width: 767px) {
  /* The 28px avatar sits centered in the 44px target: pull the target out so the avatar's right edge
     lands on the gutter line, level with the brand mark's left edge. */
  .pb-account-trigger { padding: 0; width: 44px; height: 44px; justify-content: center; border-color: transparent; background: transparent; box-shadow: none; border-radius: var(--radius); margin-right: -8px; }
  .pb-account-label, .pb-account-trigger > .pb-icon { display: none; }
}
.pb-account-panel { display: grid; gap: var(--space-3); min-width: 248px; }
.pb-account-who { display: grid; gap: 2px; min-width: 0; }
.pb-account-who strong { overflow: hidden; text-overflow: ellipsis; font-weight: 600; }
.pb-account-who span { color: var(--muted-foreground); font-size: var(--text-12); overflow-wrap: anywhere; }
.pb-account-section { display: grid; gap: var(--space-1); padding-top: var(--space-3); border-top: 1px solid var(--border); }
.pb-account-section > .pb-account-heading { color: var(--muted-foreground); font-size: var(--text-12); font-weight: 500; }
@media (max-height: 420px) and (orientation: landscape) {
  /* The popup stays right-aligned under the Account button and scrolls inside a clamped height, so it
     never slides over the toolbar's left side. */
  .pb-account-panel { gap: var(--space-2); padding: var(--space-2) var(--space-3); width: min(280px, calc(100vw - 24px)); max-height: min(300px, var(--available-height, calc(100dvh - 64px))); overflow-y: auto; padding-bottom: var(--space-3); }
  .pb-account-section { padding-top: var(--space-2); }
  .pb-account-who { gap: 0; }
}
.pb-segmented { display: grid; grid-auto-flow: column; grid-auto-columns: 1fr; align-items: stretch; gap: 2px; width: 100%; padding: 2px; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); }
.pb-segmented .pb-button { border-color: transparent; background: transparent; height: var(--control-sm); padding: 0 var(--space-2); color: var(--muted-foreground); font-weight: 500; box-shadow: none; white-space: nowrap; }
@media (hover: hover) and (pointer: fine) {
  .pb-segmented .pb-button:not([aria-pressed="true"]):hover { color: var(--foreground); background: var(--btn-ghost-hover); box-shadow: none; }
  .pb-segmented .pb-button[aria-pressed="true"]:hover { background: var(--btn-bg-hover); border-color: var(--btn-border-hover); }
}
/* The chosen segment is a raised thumb that lifts off the track in both themes. */
.pb-segmented .pb-button[aria-pressed="true"] { background: var(--seg-thumb); border-color: var(--border); color: var(--foreground); box-shadow: var(--btn-shadow); }
.pb-link-row { display: flex; align-items: center; gap: 6px; min-height: var(--control-md); padding: 0 var(--space-2); margin: 0 calc(var(--space-2) * -1); border-radius: var(--radius-sm); color: var(--foreground); text-decoration: none; font-size: var(--text-13); background: none; border: 0; width: calc(100% + var(--space-4)); font-family: inherit; cursor: pointer; text-align: left; }
.pb-link-row:focus-visible { background: color-mix(in oklab, var(--surface-2) 70%, var(--foreground) 10%); outline: 2px solid var(--ring); outline-offset: -2px; }
@media (hover: hover) and (pointer: fine) { .pb-link-row:hover { background: color-mix(in oklab, var(--surface-2) 70%, var(--foreground) 10%); } }
.pb-signout-form { margin: 0; }

/* Page head and toolbar */
.pb-page-head { display: flex; align-items: baseline; gap: var(--space-2); margin: 0 0 var(--space-4); }
.pb-page-head h1 { margin: 0; font-size: var(--text-24); line-height: 32px; font-weight: 600; letter-spacing: -0.01em; }
.pb-count { color: var(--muted-foreground); font-size: var(--text-14); font-variant-numeric: tabular-nums; }
.pb-page-sub { margin: 0 0 var(--space-4); max-width: 56ch; color: var(--muted-foreground); text-wrap: balance; }
.pb-toolbar { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); min-height: 36px; margin-bottom: var(--space-3); }
.pb-view-tabs { display: flex; gap: var(--space-4); min-width: 0; overflow-x: auto; scrollbar-width: none; border-bottom: 1px solid var(--border); }
.pb-view-tab {
  position: relative; display: inline-flex; flex: none; align-items: center; gap: 6px; height: 36px; padding: 0 2px;
  border-radius: 0; background: transparent; color: var(--muted-foreground); text-decoration: none;
  font-size: var(--text-13); font-weight: 500; white-space: nowrap;
  transition: color var(--fast) var(--ease), box-shadow var(--fast) var(--ease);
}
/* Hover previews the underline under every tab, the chosen one included; no grey box. */
@media (hover: hover) and (pointer: fine) { .pb-view-tab:hover { color: var(--foreground); box-shadow: inset 0 -2px 0 var(--border-strong); } }
.pb-view-tab[aria-current="page"] { color: var(--foreground); background: transparent; }
.pb-view-tab[aria-current="page"]::after { content: ""; position: absolute; left: 0; right: 0; bottom: 0; height: 2px; background: var(--foreground); }
.pb-view-tab .pb-tabular { font-size: var(--text-12); color: var(--muted-foreground); }
/* Desktop: one full-width hairline under the toolbar; the active underline rides on it. */
@media (min-width: 1440px) { .pb-toolbar { border-bottom: 1px solid var(--border); } .pb-view-tabs { border-bottom: 0; } }
.pb-toolbar-right { display: flex; align-items: center; gap: var(--space-2); flex: none; }
.pb-search { position: relative; width: 240px; }
.pb-search .pb-input { height: 36px; padding-left: 32px; padding-right: 36px; }
.pb-search > .pb-icon { position: absolute; left: 10px; top: 10px; color: var(--muted-foreground); pointer-events: none; }
.pb-search > .pb-kbd { position: absolute; right: 8px; top: 8px; }
/* The native clear button takes the hint's corner once the field has focus or text. */
.pb-search:has(.pb-input:focus, .pb-input:not(:placeholder-shown)) > .pb-kbd { display: none; }
/* Both glyphs ship in the markup; the active scheme picks one (sun in dark, moon in light), so system mode renders right with no script. */
.pb-theme-toggle .pb-theme-icon-sun, .pb-theme-toggle .pb-theme-icon-moon { display: none; }
:root[data-theme="dark"] .pb-theme-toggle .pb-theme-icon-sun { display: block; }
:root[data-theme="light"] .pb-theme-toggle .pb-theme-icon-moon { display: block; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) .pb-theme-toggle .pb-theme-icon-sun { display: block; } }
@media (prefers-color-scheme: light) { :root:not([data-theme="dark"]) .pb-theme-toggle .pb-theme-icon-moon { display: block; } }
.pb-toolbar .pb-button { height: 36px; }
.pb-filter-panel { display: grid; gap: var(--space-3); min-width: 280px; }
.pb-display-panel { display: grid; gap: var(--space-3); min-width: min(356px, calc(100vw - 32px)); }
/* A short screen (the folded phone in landscape): the toolbar popovers get tighter rows and a clamped
   height, so they stay above or below their own trigger and scroll inside instead of sliding over the header. */
@media (max-height: 440px) {
  .pb-popover.pb-filter-panel, .pb-popover.pb-display-panel { gap: var(--space-2); padding: var(--space-2) var(--space-3); max-height: min(220px, var(--available-height, calc(100dvh - 24px))); }
  .pb-popover.pb-filter-panel .pb-field, .pb-popover.pb-display-panel .pb-field { gap: 2px; }
}
/* Wide enough for two columns: every section sits whole beside the next, so no section is sliced by the
   panel's height and the panel stays short enough to sit beside its trigger. */
@media (max-height: 440px) and (min-width: 480px) {
  .pb-popover.pb-filter-panel, .pb-popover.pb-display-panel {
    grid-template-columns: repeat(2, minmax(0, 1fr)); column-gap: var(--space-3); row-gap: var(--space-2);
    width: min(520px, calc(100vw - 24px)); max-width: none; min-width: 0; align-content: start;
  }
  .pb-popover.pb-filter-panel > .pb-field, .pb-popover.pb-display-panel > .pb-field { min-width: 0; align-content: start; }
  /* Display: Sort runs the full width of row 1; Direction and Group share row 2, so no segmented control is squeezed. */
  .pb-popover.pb-display-panel { grid-template-columns: 2fr 3fr; column-gap: 10px; row-gap: 6px; }
  .pb-popover.pb-display-panel > .pb-field:first-child { grid-column: 1 / -1; }
}
.pb-field { display: grid; gap: var(--space-1); }
.pb-field > .pb-field-label { color: var(--muted-foreground); font-size: var(--text-12); font-weight: 500; }
.pb-choice-row { display: flex; flex-wrap: wrap; gap: var(--space-1); }
.pb-choice { height: var(--control-sm); padding: 0 var(--space-2); font-size: var(--text-12); }
.pb-filter-panel .pb-choice { box-shadow: none; }
/* The chosen option: an accent tint, an accent edge and an inner glow. The weight stays 500, so the width never shifts. */
.pb-choice[aria-pressed="true"] { background: color-mix(in srgb, var(--accent) 16%, var(--card)); color: var(--foreground); border-color: var(--accent); box-shadow: inset 0 0 8px color-mix(in srgb, var(--accent) 28%, transparent); }
@media (hover: hover) and (pointer: fine) { .pb-choice[aria-pressed="true"]:hover { background: color-mix(in srgb, var(--accent) 22%, var(--card)); } }
.pb-chips { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-bottom: var(--space-3); }
.pb-chip { display: inline-flex; align-items: center; gap: var(--space-1); height: 24px; padding: 0 var(--space-1) 0 var(--space-2); border: 1px solid var(--border-strong); border-radius: var(--radius-sm); background: var(--surface-2); font-size: var(--text-12); }
.pb-chip button { position: relative; display: inline-grid; place-items: center; width: 18px; height: 18px; padding: 0; border: 0; border-radius: 4px; background: none; color: var(--muted-foreground); cursor: pointer; }
@media (hover: hover) and (pointer: fine) { .pb-chip button:hover { color: var(--foreground); background: var(--btn-ghost-hover); } }
/* The 18px glyph button keeps its size; an invisible halo brings the hit area to 24px, and to 44px on touch. */
.pb-chip button::after { content: ""; position: absolute; inset: -3px; }
@media (pointer: coarse), (max-width: 1024px) { .pb-chip button::after { inset: -13px; } }
/* Every compact control shares the button's feel: a short transition, a press and no tap flash or text select. */
.pb-star, .pb-view-tab, .pb-link-row, .pb-tag-remove, .pb-chip button { user-select: none; touch-action: manipulation; -webkit-tap-highlight-color: transparent; transition: background-color var(--btn-t), color var(--btn-t), transform var(--btn-t); }
.pb-star:active, .pb-link-row:active, .pb-tag-remove:active, .pb-chip button:active { background: var(--btn-ghost-active); transform: translateY(1px); }

/* Favorites */
.pb-fav { margin-bottom: var(--space-4); }
.pb-fav-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--space-3); }
.pb-fav-card {
  position: relative; display: grid; gap: var(--space-1); min-width: 0; padding: var(--space-3);
  background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-lg);
  box-shadow: var(--shadow-card); transition: border-color var(--fast) var(--ease), background var(--fast) var(--ease);
}
@media (hover: hover) and (pointer: fine) { .pb-fav-card:hover { border-color: var(--border-strong); background: var(--surface-2); } }
.pb-fav-card:has(:focus-visible) { border-color: var(--ring); }
.pb-fav-top { display: flex; align-items: center; gap: var(--space-2); min-width: 0; }
.pb-fav-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; font-size: var(--text-14); color: var(--foreground); text-decoration: none; }
.pb-fav-title::after { content: ""; position: absolute; inset: 0; border-radius: inherit; }
.pb-fav-meta { display: flex; align-items: center; gap: var(--space-2); min-width: 0; color: var(--muted-foreground); font-size: var(--text-12); }
.pb-fav-card .pb-star { position: relative; z-index: 1; }
.pb-fav-summary { display: none; align-items: center; gap: 6px; width: 100%; height: 36px; padding: 0 var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--card); color: var(--foreground); font: 500 var(--text-13)/1 var(--font-sans); text-decoration: none; }
.pb-fav-summary .pb-tabular { color: var(--muted-foreground); margin-left: auto; }

/* Rows: star | title | tags | access | version | age. The checkbox sits in the left gutter and the
   actions overlay the right end on hover, so a resting row has no empty track. A touch screen has
   no hover: there the row keeps one 44px menu track at the end and no checkbox. */
:root { --row-cols: 28px minmax(0, 1fr) 200px minmax(88px, 112px) 40px 56px; }
@media (hover: none) { :root { --row-cols: 44px minmax(0, 1fr) 200px minmax(88px, 112px) 40px 56px 44px; } }
/* Up to 1024px is tablet class: the touch row whatever pointer the browser reports, so every view
   at 768px draws the same 44px controls and row menu. */
@media (max-width: 1024px) { :root { --row-cols: 44px minmax(0, 1fr) 120px minmax(88px, 112px) 32px 48px 44px; } }
.pb-list { display: block; }
.pb-group-head {
  position: sticky; top: var(--sticky-top); z-index: 5; display: flex; align-items: center; gap: var(--space-2);
  height: 32px; padding: 0; background: var(--background); border-bottom: 1px solid var(--border);
  color: var(--muted-foreground); font-size: var(--text-12); font-weight: 600; letter-spacing: 0.02em;
}
.pb-group-head .pb-tabular { font-weight: 400; }
.pb-row {
  position: relative; display: grid; align-items: center; height: 44px; padding: 0 var(--space-3) 0 var(--space-1);
  grid-template-columns: var(--row-cols); column-gap: 12px;
  border-bottom: 1px solid var(--border); transition: background var(--fast) var(--ease); contain: layout style;
}
@media (hover: hover) and (pointer: fine) { .pb-row:hover { background: var(--row-hover); } }
.pb-row:has(:focus-visible) { background: var(--row-hover); }
.pb-row[data-cursor] { background: var(--row-hover); box-shadow: inset 2px 0 0 var(--accent); }
.pb-row[data-selected] { background: color-mix(in srgb, var(--accent) 10%, var(--background)); }
.pb-row[data-archived] .pb-row-title { color: var(--muted-foreground); }
.pb-row > .pb-star, .pb-row > .pb-star-slot { grid-column: 1; }
.pb-row > .pb-row-main { grid-column: 2; }
.pb-row-tags { grid-column: 3; }
.pb-row-access { grid-column: 4; }
.pb-row-version { grid-column: 5; }
.pb-row-age { grid-column: 6; }
.pb-row-select { display: none; }
@media (hover: hover) and (pointer: fine) and (min-width: 1025px) {
  .pb-row-select {
    position: absolute; z-index: 1; left: calc(var(--gutter) * -1); top: 0; bottom: 0; width: var(--gutter);
    display: grid; place-items: center; opacity: 0;
  }
  .pb-row:hover .pb-row-select, .pb-row:has(:focus-visible) .pb-row-select, .pb-row[data-selected] .pb-row-select, .pb-list[data-selecting] .pb-row-select { opacity: 1; }
  /* While a row's menu is open the checkbox rests: it never floats beside the open menu. */
  .pb-row:not([data-selected]):has([aria-expanded="true"]) .pb-row-select, .pb-list:not([data-selecting]) .pb-row[data-menu-open]:not([data-selected]) .pb-row-select { opacity: 0; }
}
@media (hover: hover) and (pointer: fine) and (min-width: 1260px) {
  .pb-row-select { left: -28px; width: 28px; padding-right: 4px; }
}
.pb-row .pb-checkbox-label { justify-content: center; }
.pb-star { display: inline-grid; place-items: center; width: 28px; height: 28px; padding: 0; border: 0; border-radius: var(--radius-sm); background: none; color: var(--muted-foreground); cursor: pointer; }
@media (hover: hover) and (pointer: fine) { .pb-star:hover { color: var(--foreground); background: var(--border); } }
.pb-star[aria-pressed="true"] { color: var(--star); }
@media (hover: hover) and (pointer: fine) { .pb-star[aria-pressed="true"]:hover { color: color-mix(in oklab, var(--star) 75%, var(--foreground)); } }
.pb-row .pb-star { position: relative; z-index: 1; }
.pb-row-main { min-width: 0; display: flex; align-items: baseline; gap: var(--space-2); }
.pb-row-title { flex: 0 1 auto; min-width: 0; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; color: var(--foreground); text-decoration: none; }
.pb-row-title::after { content: ""; position: absolute; inset: 0; z-index: 0; }
.pb-row-desc { min-width: 0; flex: 1 1 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted-foreground); font-size: var(--text-13); }
.pb-row-main > .pb-badge[data-row-disabled] { display: none; }
.pb-row-desc mark { background: color-mix(in srgb, var(--warning) 30%, transparent); color: inherit; border-radius: 2px; }
.pb-row-meta { display: contents; }
.pb-row-tags { display: flex; align-items: center; gap: var(--space-1); min-width: 0; overflow: hidden; }
.pb-tag { display: inline-block; flex-shrink: 0; max-width: 96px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; height: 20px; line-height: 18px; padding: 0 var(--space-2); border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); color: var(--muted-foreground); font-size: var(--text-12); }
.pb-more-n { display: none; flex-shrink: 0; white-space: nowrap; }
.pb-row-access { display: flex; align-items: center; gap: var(--space-1); min-width: 0; overflow: hidden; white-space: nowrap; }
.pb-access { display: inline-flex; align-items: center; gap: var(--space-1); min-width: 0; color: var(--muted-foreground); font-size: var(--text-12); }
.pb-access-link { color: var(--muted-foreground); font-size: var(--text-13); }
.pb-row-version, .pb-row-age { color: var(--muted-foreground); font-size: var(--text-12); font-variant-numeric: tabular-nums; white-space: nowrap; }
.pb-row-age { text-align: right; }
.pb-row-actions { position: relative; z-index: 2; display: flex; align-items: center; justify-content: flex-end; gap: var(--space-1); }
.pb-row-actions .pb-button { height: 28px; }
.pb-row-actions .pb-icon-button { width: 28px; }
@media (hover: hover) and (pointer: fine) and (min-width: 1025px) {
  /* An opaque overlay on the right end: it covers version and age only while the row is active. */
  .pb-row-actions {
    position: absolute; top: 0; bottom: 1px; right: 0; padding: 0 var(--space-3) 0 var(--space-4);
    background: var(--row-hover); opacity: 0;
  }
  .pb-row[data-selected] .pb-row-actions { background: color-mix(in srgb, var(--accent) 10%, var(--background)); }
  .pb-row:hover .pb-row-actions, .pb-row:has(:focus-visible) .pb-row-actions, .pb-row[data-selected] .pb-row-actions, .pb-row[data-cursor] .pb-row-actions,
  .pb-row[data-menu-open] .pb-row-actions, .pb-row:has([aria-expanded="true"]) .pb-row-actions { opacity: 1; }
  /* Version and age fade out while the actions show, so the overlay never slices "v5" or "2m". */
  .pb-row-version, .pb-row-age { transition: opacity var(--fast) var(--ease); }
  .pb-row:hover .pb-row-version, .pb-row:hover .pb-row-age,
  .pb-row:has(:focus-visible) .pb-row-version, .pb-row:has(:focus-visible) .pb-row-age,
  .pb-row[data-selected] .pb-row-version, .pb-row[data-selected] .pb-row-age,
  .pb-row[data-cursor] .pb-row-version, .pb-row[data-cursor] .pb-row-age,
  .pb-row[data-menu-open] .pb-row-version, .pb-row[data-menu-open] .pb-row-age,
  .pb-row:has([aria-expanded="true"]) .pb-row-version, .pb-row:has([aria-expanded="true"]) .pb-row-age { opacity: 0; }
  .pb-row[data-menu-open], .pb-row:has([aria-expanded="true"]) { background: var(--row-hover); }
}
@media (hover: none), (max-width: 1024px) {
  .pb-row > .pb-row-actions { grid-column: 7; justify-content: center; }
  .pb-row-actions .pb-button:not(.pb-icon-button) { display: none; }
  .pb-row-actions .pb-icon-button { width: 44px; height: 44px; }
}

/* Tablet: one tag and a "+N" */
@media (max-width: 1024px) {
  .pb-tag-2, .pb-more-d { display: none; }
  .pb-more-n { display: inline-block; }
  .pb-search { width: 200px; }
}

/* Below 1024px the toolbar wraps: tabs on one line, search and buttons on the next. */
@media (max-width: 1023px) {
  .pb-toolbar { flex-wrap: wrap; align-items: stretch; }
  .pb-view-tabs { flex: 1 1 100%; }
  .pb-toolbar-right { flex: 1 1 100%; }
  .pb-search { flex: 1; width: auto; }
}

/* Mobile and the folded phone: a two-line touch row with the same menu in every view. */
@media (max-width: 767px) {
  .pb-page-head-list { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .pb-row {
    grid-template-columns: 44px minmax(0, 1fr) 44px; grid-template-rows: auto auto; column-gap: var(--space-1);
    height: auto; min-height: 56px; padding: 0 var(--space-1);
  }
  .pb-row > .pb-star, .pb-row > .pb-star-slot { grid-area: 1 / 1 / 3 / 2; justify-self: center; }
  .pb-row > .pb-row-main { grid-area: 1 / 2; padding: 0; }
  /* Line 2 sits under the title and reads left to right: access, version and age in fixed tracks (so
     every row shares one plumb line), then the tags take the rest. A row with no tags has no void. */
  .pb-row > .pb-row-meta {
    grid-area: 2 / 2; display: grid; grid-template-columns: 40px 28px 48px minmax(0, 1fr); align-items: center;
    column-gap: var(--space-2); margin-top: -8px; padding-bottom: var(--space-2); min-width: 0;
  }
  .pb-row-meta > * { grid-row: 1; }
  .pb-row-meta > .pb-row-age { text-align: left; }
  /* Tags shrink before "+N" does: the count chip always shows whole, never a clipped sliver. A tag may
     grow to 120px here, so "design-ops" shows whole whenever the track has room. */
  .pb-row-tags .pb-tag { flex: 0 1 auto; min-width: 0; max-width: 120px; }
  .pb-row-tags .pb-more-n { flex: none; white-space: nowrap; }
  .pb-row-meta > .pb-row-access { grid-column: 1; }
  .pb-row-meta > .pb-row-version { grid-column: 2; }
  .pb-row-meta > .pb-row-age { grid-column: 3; }
  .pb-row-meta > .pb-row-tags { grid-column: 4; }
  .pb-row > .pb-row-select { display: none; }
  .pb-row > .pb-row-actions {
    grid-area: 1 / 3 / 3 / 4; justify-content: center; position: static; opacity: 1; padding: 0; background: none;
  }
  .pb-access-text { display: none; }
  /* A disabled draft's badge sits beside its title on every phone width, so it is never clipped inside the
     36px access track; the empty track keeps version and age on the same plumb line as every other row. */
  .pb-row-main > .pb-badge[data-row-disabled] { display: inline-flex; flex: none; align-self: center; }
  .pb-row[data-disabled] .pb-row-access { display: none; }
  .pb-fav-wide { display: none; }
  .pb-fav-summary { display: flex; }
}
@media (min-width: 561px) and (max-width: 1023px) {
  .pb-fav-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
/* The folded phone in landscape and the unfolded phone in portrait (560-767px) have room for the whole
   row on one 48px line: star, title, one tag, access, version, age and the menu. Twice the drafts show. */
@media (min-width: 560px) and (max-width: 767px) {
  .pb-row {
    grid-template-columns: 44px minmax(0, 1fr) minmax(0, 132px) 36px 32px 48px 44px; grid-template-rows: none;
    column-gap: var(--space-2); height: 48px; min-height: 48px; padding: 0 var(--space-1);
  }
  .pb-row > .pb-star, .pb-row > .pb-star-slot { grid-area: 1 / 1; }
  .pb-row > .pb-row-main { grid-area: 1 / 2; }
  .pb-row > .pb-row-meta { display: contents; margin: 0; padding: 0; }
  .pb-row-meta > .pb-row-tags { grid-area: 1 / 3; }
  .pb-row-meta > .pb-row-access { grid-area: 1 / 4; }
  .pb-row-meta > .pb-row-version { grid-area: 1 / 5; }
  .pb-row-meta > .pb-row-age { grid-area: 1 / 6; text-align: right; }
  .pb-row > .pb-row-actions { grid-area: 1 / 7; }
}
/* The unfolded phone in landscape (951x585): all four favorites in one compact row, so drafts show above the fold. */
@media (min-width: 768px) and (max-height: 620px) {
  .pb-fav-card { padding: var(--space-2) var(--space-3); }
}
@media (min-width: 900px) and (max-height: 620px) {
  .pb-fav-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--space-2); }
}
/* Tablet rows drop the description, so a title never shares its track with a 5-letter fragment. */
@media (max-width: 900px) {
  .pb-row-desc { display: none; }
}
@media (max-width: 700px) {
  /* Tighter tabs; the hairline under them runs the full width, gutter to gutter. */
  .pb-view-tabs { gap: 2px; }
  .pb-view-tab { padding: 0 10px; }
  .pb-view-tab:first-child { padding-left: 0; }
  .pb-page-sub { max-width: none; text-wrap: pretty; }
}
/* A narrow phone: tabs sit closer so the strip shows more of its tabs whole, and the row's meta line
   gives tags the width the gaps took. Touch height stays 44px. */
@media (max-width: 480px) {
  .pb-view-tabs { gap: 0; }
  .pb-view-tab { padding: 0 8px; gap: 4px; }
  .pb-view-tab:last-child { padding-right: 0; }
  /* Tighter access, version and age tracks (same on every row, so the plumb line holds) give tags the
     width, so "design-ops" shows whole beside its "+N". */
  .pb-row > .pb-row-meta { grid-template-columns: 32px 24px 44px minmax(0, 1fr); column-gap: 6px; }
  .pb-toolbar { margin-bottom: var(--space-3); }
  /* Filter and Display open at one width on a phone. */
  .pb-filter-panel, .pb-display-panel { width: min(356px, calc(100vw - 32px)); min-width: min(356px, calc(100vw - 32px)); }
}
/* The folded phone (382px): five tabs plus their counts still end inside the right gutter. */
@media (max-width: 400px) {
  .pb-view-tab { padding: 0 5px; gap: 3px; }
  .pb-view-tab:first-child { padding-left: 0; }
  .pb-view-tab:last-child { padding-right: 0; }
}
@media (max-width: 420px) {
  /* Row 1's menu opens downward: a little less air above the list leaves it room below. */
  .pb-main { padding-top: var(--space-3); }
  .pb-menu { padding: 3px; }
  .pb-menu-sep { margin: 2px -3px; }
  .pb-toolbar-right .pb-popover-root .pb-button { padding: 0 10px; }
  .pb-page-head { margin-bottom: var(--space-1); }
  .pb-page-head h1 { font-size: var(--text-20); line-height: 28px; }
  .pb-toolbar { row-gap: var(--space-3); column-gap: var(--space-1); margin-bottom: var(--space-2); }
  .pb-fav { margin-bottom: var(--space-2); }
  .pb-group-head { height: 28px; }
}
/* Short landscape: dense rows, no favorites strip */
@media (max-height: 420px) and (orientation: landscape) {
  .pb-main { padding-top: var(--space-2); }
  .pb-page-head { margin-bottom: var(--space-1); }
  .pb-page-head h1 { font-size: var(--text-20); line-height: 28px; }
  .pb-fav { display: none; }
  /* The topbar breadcrumb and the subnav already name the list, so its heading stays for screen readers
     only: that frees 32px, and a third draft row shows above the fold. */
  .pb-page-head-list { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .pb-toolbar { margin-bottom: var(--space-2); gap: 6px var(--space-2); }
  /* An overlay stays anchored to its trigger and clear of the 48px topbar (the positioner's collision
     padding), never clips its own items and scrolls inside its own box. A row or detail menu lists its
     items in two columns so they fit whole. */
  .pb-popover.pb-filter-panel, .pb-popover.pb-display-panel {
    width: min(560px, calc(100vw - 32px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px))); max-width: none; min-width: 0;
  }
  .pb-popover.pb-filter-panel { padding: 8px 10px; }
  .pb-popover.pb-display-panel { padding: 8px 10px; gap: 6px; }
  .pb-display-panel .pb-field { gap: 4px; }
  .pb-display-panel .pb-field-label { line-height: 14px; }
  /* Tags and Repository sit side by side, so every chip shows whole. */
  .pb-popover.pb-filter-panel { grid-template-columns: minmax(0, 1.45fr) minmax(0, 1fr); gap: var(--space-3); align-items: start; }
  .pb-filter-panel .pb-field { gap: 6px; }
  /* A long repository name wraps inside the sheet instead of running past its edge. */
  .pb-popover.pb-filter-panel .pb-choice { max-width: 100%; min-width: 0; height: auto; min-height: var(--control-sm); padding-block: 4px; white-space: normal; overflow-wrap: anywhere; text-align: left; }
  .pb-menu { padding: 4px; }
  .pb-menu:has(.pb-menu-item ~ .pb-menu-item ~ .pb-menu-item) {
    display: grid; grid-template-columns: repeat(2, minmax(128px, max-content)); gap: 2px 8px; width: max-content;
    max-width: calc(100vw - 24px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px));
  }
  .pb-menu:has(.pb-menu-item ~ .pb-menu-item ~ .pb-menu-item) > .pb-menu-sep { grid-column: 1 / -1; }
  .pb-menu > .pb-menu-sep { grid-column: 1 / -1; margin: 2px calc(var(--space-2) * -1); }
  /* A select lists its options in two columns so every option shows whole beside its trigger, and the
     audit sheet packs its rows tighter and scrolls to its last row. */
  .pb-select-popup { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 2px; min-width: var(--anchor-width); max-width: min(520px, var(--available-width, calc(100vw - 24px))); }
  .pb-select-popup .pb-option { min-width: 0; }
  .pb-drawer { max-height: min(92dvh, calc(100dvh - var(--safe-top))); padding: calc(var(--space-3) + var(--safe-top)) calc(var(--space-4) + env(safe-area-inset-right, 0px)) var(--safe-bottom) calc(var(--space-4) + env(safe-area-inset-left, 0px)); }
  .pb-drawer-handle { margin-bottom: var(--space-2); }
  .pb-drawer-header { margin-bottom: var(--space-1); }
  .pb-drawer .pb-dialog-description { margin-bottom: var(--space-2); }
  .pb-drawer .pb-audit dt, .pb-drawer .pb-audit dd { padding: 6px 0; min-height: 32px; }
  .pb-audit-context { margin-bottom: var(--space-2); padding-bottom: var(--space-2); }
}

/* Bulk bar */
.pb-bulk {
  position: fixed; left: 50%; bottom: var(--safe-bottom); z-index: 45; transform: translateX(-50%);
  display: flex; align-items: center; gap: var(--space-2); padding: var(--space-2) var(--space-3);
  max-width: calc(100vw - 24px - env(safe-area-inset-left, 0px) - env(safe-area-inset-right, 0px)); background: var(--card); border: 1px solid var(--border-strong);
  border-radius: var(--radius-lg); box-shadow: var(--shadow-overlay);
}
/* On a narrow screen the bulk bar spans the bottom, so a toast sits above it instead of under it. */
@media (max-width: 767px) { body:has(.pb-bulk) .pb-toasts { bottom: calc(var(--safe-bottom) + 64px); } }
.pb-bulk-count { font-weight: 600; font-size: var(--text-13); font-variant-numeric: tabular-nums; padding-right: var(--space-2); white-space: nowrap; }

/* Empty states and notices */
.pb-notice { display: flex; align-items: center; gap: var(--space-2); margin-bottom: var(--space-3); padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); color: var(--muted-foreground); font-size: var(--text-13); }
.pb-notice[role="alert"] { color: var(--destructive); border-color: var(--destructive); }
.pb-list[aria-busy="true"] { opacity: 0.6; transition: opacity var(--fast) var(--ease); }

/* Command palette */
.pb-palette-viewport { align-items: start; padding: calc(15vh + var(--safe-top)) calc(var(--space-4) + env(safe-area-inset-right, 0px)) calc(var(--space-4) + env(safe-area-inset-bottom, 0px)) calc(var(--space-4) + env(safe-area-inset-left, 0px)); }
/* On a short screen the palette sits near the top, so its footer is never pushed below the fold. */
@media (max-height: 700px) { .pb-palette-viewport { padding-top: calc(var(--space-4) + var(--safe-top)); } }
.pb-palette { width: min(100%, 600px); padding: 0; overflow: hidden; display: flex; flex-direction: column; max-height: min(640px, calc(100dvh - 15vh - 24px - var(--safe-top) - env(safe-area-inset-bottom, 0px))); }
.pb-palette-body { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; max-height: inherit; }
.pb-palette-title { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); }
.pb-palette-input { display: flex; flex: none; align-items: center; gap: var(--space-3); height: 48px; padding: 0 var(--space-4); border-bottom: 1px solid var(--border); }
.pb-palette-input .pb-input { height: 46px; border: 0; background: none; padding: 0; font-size: var(--text-16); outline: none; box-shadow: none; }
.pb-palette-input .pb-input:focus-visible { outline: none; box-shadow: none; }
/* The input has no outline of its own and keeps a plain 1px header divider: the blue bar belongs to the active row below it. */
.pb-palette-input:focus-within { border-bottom-color: var(--border-strong); box-shadow: none; }
.pb-palette-input > .pb-icon { color: var(--muted-foreground); flex: none; }
.pb-palette-input .pb-input { flex: 1; min-width: 0; }
.pb-palette-close { display: none; flex: none; }
/* Every touch viewport (a phone, a tablet, a folded phone in landscape) gets a 44px Close button and no
   keyboard hints. */
@media (max-width: 767px), (pointer: coarse), (max-width: 1024px) {
  .pb-palette-close { display: inline-flex; min-width: 44px; min-height: 44px; }
  .pb-palette-input { padding-right: var(--space-2); }
}
@media (max-height: 700px) { .pb-palette { max-height: calc(100dvh - 32px - var(--safe-top) - env(safe-area-inset-bottom, 0px)); } }
/* A short tablet or unfolded landscape screen: the palette starts under the 48px topbar, never over it. */
@media (min-width: 768px) and (max-height: 700px) {
  .pb-palette-viewport { padding-top: calc(56px + var(--safe-top)); padding-bottom: calc(var(--space-4) + env(safe-area-inset-bottom, 0px)); }
  .pb-palette { max-height: calc(100dvh - 72px - var(--safe-top) - env(safe-area-inset-bottom, 0px)); }
}
.pb-palette-list {
  flex: 1 1 auto; overflow-y: auto; padding: var(--space-2) var(--space-2) var(--space-2); min-height: 0; overscroll-behavior: contain;
  /* A soft shadow shows at the foot only while more rows wait below the fold. */
  background:
    linear-gradient(var(--surface-dialog), var(--surface-dialog)) bottom / 100% 16px no-repeat local,
    linear-gradient(to top, var(--scroll-shadow), transparent) bottom / 100% 16px no-repeat scroll;
}
.pb-palette-group-label { padding: var(--space-2) var(--space-2) var(--space-1); color: var(--muted-foreground); font-size: var(--text-12); font-weight: 600; }
.pb-palette-item { position: relative; display: flex; align-items: center; gap: var(--space-3); min-height: 40px; padding: 0 var(--space-2); border-radius: var(--radius-sm); cursor: pointer; font-size: var(--text-14); }
.pb-palette-item[data-highlighted] { background: color-mix(in oklab, var(--surface-2) 70%, var(--foreground) 10%); }
.pb-palette-item[data-highlighted]::before { content: ""; position: absolute; left: 0; top: 6px; bottom: 6px; width: 2px; border-radius: 2px; background: var(--accent); }
/* In the light theme the active row is a plain surface tint: the 10% foreground mix reads as heavy gray. */
:root[data-theme="light"] .pb-palette-item[data-highlighted] { background: var(--surface-2); }
@media (prefers-color-scheme: light) { :root:not([data-theme="dark"]) .pb-palette-item[data-highlighted] { background: var(--surface-2); } }
.pb-palette-item[data-highlighted] > .pb-icon { color: var(--foreground); }
@media (pointer: coarse), (max-width: 1024px) { .pb-palette-item { min-height: var(--control-md); } }
.pb-palette-item > .pb-icon { color: var(--muted-foreground); }
.pb-palette-item .pb-palette-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pb-palette-item .pb-palette-hint { flex: none; max-width: 40%; overflow: hidden; text-overflow: ellipsis; color: var(--muted-foreground); font-size: var(--text-12); white-space: nowrap; }
.pb-palette-label mark { background: none; color: var(--foreground); font-weight: 600; text-decoration: underline; text-decoration-color: var(--border-strong); text-underline-offset: 3px; }
.pb-palette-empty:empty { padding: 0; }
.pb-palette-empty { padding: var(--space-6) var(--space-4); text-align: center; color: var(--muted-foreground); }
.pb-palette-foot { display: flex; flex: none; align-items: center; gap: var(--space-4); height: 40px; padding: 0 var(--space-4); border-top: 1px solid var(--border); color: var(--muted-foreground); font-size: var(--text-12); }
.pb-palette-foot span { display: inline-flex; align-items: center; gap: var(--space-1); }
/* ↑ ↓ ↵ Esc hints are for a keyboard: a touch screen gets the height back. */
@media (pointer: coarse), (max-width: 1024px) { .pb-palette-foot { display: none; } }
@media (max-width: 767px) {
  .pb-palette-viewport { padding: 0; }
  /* The viewport is fixed to the screen, so 100% fills it; the list's own padding clears the bottom inset. */
  .pb-palette { width: 100%; height: 100%; max-height: none; border-radius: 0; border: 0; padding: var(--safe-top) env(safe-area-inset-right, 0px) 0 env(safe-area-inset-left, 0px); }
  .pb-palette-list { padding-bottom: var(--safe-bottom); }
  .pb-palette-input { height: 56px; }
  .pb-palette-input .pb-input { height: 54px; }
}

/* The one-time command is plain text with no copy button, so a click selects the whole line. */
.pb-connect-code .pb-code code { user-select: all; -webkit-user-select: all; }

/* Auth and CLI cards */
/* One column, one left edge: the heading and every card under it share this width. */
.pb-page-narrow { width: 100%; max-width: 640px; margin-inline: 0 auto; }
/* The activate description ends where the card below it ends. */
.pb-activate .pb-page-sub { max-width: 640px; }
/* Up to 1024px the narrow page fills the content area, so cards start and end on the header's gutters. */
@media (max-width: 1024px) { .pb-page-narrow { max-width: none; } }
.pb-card-pad { padding: var(--space-6); }
.pb-card-pad h2 { margin: 0 0 var(--space-1); font-size: var(--text-16); font-weight: 600; }
.pb-card-pad > :where(p) { margin: 0 0 var(--space-4); color: var(--muted-foreground); }
.pb-card-pad > .pb-dl { margin-bottom: var(--space-4); }
.pb-stack { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-4); }
.pb-form-row { display: flex; gap: var(--space-2); align-items: stretch; flex-wrap: wrap; }
.pb-form-row .pb-input { flex: 1 1 200px; width: auto; }
/* A grid or flex child may shrink below its content, so a long word never widens a card past the screen. */
.pb-page-narrow > *, .pb-card, .pb-table-wrap, .pb-form-row, .pb-form-row .pb-input { min-width: 0; max-width: 100%; }
.pb-page-head-stack { display: grid; gap: var(--space-2); }
.pb-page-head-stack .pb-page-sub { margin: 0; }
.pb-cmd-pill { display: inline-block; max-width: 100%; overflow-wrap: anywhere; padding: 1px var(--space-2); border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); color: var(--foreground); font: var(--text-13)/20px var(--font-mono); }
.pb-card-pad > p.pb-keys-empty { margin: 0; color: var(--muted-foreground); }
.pb-empty-hint { overflow-wrap: anywhere; }
.pb-activate .pb-code-input.pb-input { flex: 1 1 240px; }
.pb-key-form > .pb-field-label, .pb-activate-form > .pb-field-label { font-size: var(--text-13); font-weight: 500; }
.pb-keys .pb-card h2 { margin: 0 0 var(--space-3); }
.pb-key-form, .pb-activate-form { display: grid; gap: var(--space-2); margin: 0; }
.pb-key-form .pb-input, .pb-activate-form .pb-input { background: var(--card); border-color: var(--border-strong); }
.pb-table-empty { color: var(--muted-foreground); text-align: center; padding: var(--space-5) var(--space-3) !important; }
.pb-code-input.pb-input { flex: 0 1 240px; max-width: 240px; border-color: var(--border-strong); font: 500 18px/1 var(--font-mono); letter-spacing: 0.14em; text-transform: uppercase; text-align: center; }
.pb-code-input::placeholder { letter-spacing: 0.14em; color: var(--muted-foreground); opacity: 0.5; }
/* A calm focus ring: one accent edge and a soft halo, not the 2px browser ring around a big field. */
.pb-code-input.pb-input:focus-visible { outline: 0; border-color: color-mix(in srgb, var(--foreground) 70%, var(--border-strong)); box-shadow: 0 0 0 2px color-mix(in srgb, var(--foreground) 14%, transparent); }
@media (max-height: 420px) and (orientation: landscape) {
  .pb-activate .pb-card-pad, .pb-keys .pb-card-pad { padding: var(--space-4); }
  .pb-activate .pb-page-head, .pb-keys .pb-page-head { margin-bottom: var(--space-2); }
  .pb-activate .pb-stack { gap: var(--space-3); }
  .pb-user-code { font-size: 22px; margin: var(--space-1) 0; }
}
@media (max-width: 559px) {
  .pb-key-form .pb-form-row .pb-button, .pb-activate-form .pb-form-row .pb-button { flex: 1 1 100%; }
  .pb-code-input.pb-input { flex-basis: 100%; max-width: none; }
}
@media (max-width: 360px) { .pb-card-pad { padding: var(--space-4); } }
.pb-dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--space-2) var(--space-4); margin: 0; }
.pb-dl dt { color: var(--muted-foreground); }
.pb-dl dd { margin: 0; overflow-wrap: anywhere; }
.pb-user-code { color: var(--foreground); font: 600 28px/1.2 var(--font-mono); font-variant-numeric: tabular-nums; letter-spacing: 0.08em; margin: var(--space-2) 0; overflow-wrap: anywhere; }
.pb-confirm { display: flex; align-items: flex-start; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--border-strong); border-radius: var(--radius); cursor: pointer; }
@media (pointer: coarse), (max-width: 1024px) { .pb-confirm { min-height: 44px; align-items: center; } }
.pb-confirm input[type="checkbox"] {
  appearance: none; -webkit-appearance: none; position: relative; flex: none; margin: 3px 0 0; width: 16px; height: 16px; cursor: pointer;
  border: 1px solid var(--border-strong); border-radius: 4px; background: var(--card);
  transition: background-color var(--btn-t), border-color var(--btn-t);
}
.pb-confirm input[type="checkbox"]::after {
  content: ""; position: absolute; left: 4px; top: 1px; width: 4px; height: 8px; box-sizing: content-box;
  border: solid var(--primary-foreground); border-width: 0 2px 2px 0; transform: rotate(45deg) scale(0); transition: transform var(--btn-t);
}
.pb-confirm input[type="checkbox"]:checked { background: var(--primary); border-color: var(--primary); }
.pb-confirm input[type="checkbox"]:checked::after { transform: rotate(45deg) scale(1); }
.pb-confirm input[type="checkbox"]:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
@media (hover: hover) and (pointer: fine) { .pb-confirm input[type="checkbox"]:not(:checked):hover { border-color: color-mix(in oklab, var(--border-strong), var(--foreground) 45%); } }
@media (prefers-reduced-motion: reduce) { .pb-confirm input[type="checkbox"], .pb-confirm input[type="checkbox"]::after { transition-duration: 0ms; } }
.pb-actions { display: flex; gap: var(--space-2); flex-wrap: wrap; }
.pb-actions form { margin: 0; }
.pb-key-value { font: var(--text-14)/1.4 var(--font-mono); }
.pb-auth-page { min-height: 100svh; display: grid; place-items: center; padding: calc(var(--space-4) + var(--safe-top)) calc(var(--space-4) + env(safe-area-inset-right, 0px)) max(var(--safe-bottom), 8vh) calc(var(--space-4) + env(safe-area-inset-left, 0px)); }
.pb-auth-card { width: min(100%, 380px); padding: var(--space-6); display: grid; gap: var(--space-4); box-shadow: var(--shadow-card); }
.pb-auth-card-wide { width: min(100%, 460px); }
.pb-auth-head { display: grid; justify-items: start; gap: var(--space-2); }
/* The mark's tile starts 2/24 inside its viewBox: pull it left so its edge sits on the text's plumb line. */
.pb-auth-head .pb-mark-svg { width: 32px; height: 32px; margin-left: calc(-32px * 2 / 24); }
.pb-auth-head h1 { margin: 0; font-size: var(--text-20); line-height: 28px; font-weight: 600; }
.pb-auth-head p { margin: 0; color: var(--muted-foreground); }
.pb-auth-card form { display: grid; gap: var(--space-3); margin: 0; }
.pb-auth-card form > label { margin-bottom: calc(var(--space-1) - var(--space-3)); }
.pb-auth-card label { font-size: var(--text-13); font-weight: 500; }
.pb-auth-card .pb-input { height: var(--control-md); background: var(--card); border-color: var(--border-strong); }
.pb-auth-card .pb-button { width: 100%; height: var(--control-md); text-decoration: none; }
.pb-auth-note code { font: var(--text-12) var(--font-mono); color: var(--foreground); white-space: nowrap; }
.pb-auth-divider { display: flex; align-items: center; gap: var(--space-3); color: var(--muted-foreground); font-size: var(--text-12); }
.pb-auth-divider::before, .pb-auth-divider::after { content: ""; flex: 1; height: 1px; background: var(--border); }
.pb-auth-note { margin: 0; color: var(--muted-foreground); font-size: var(--text-12); text-wrap: balance; }
.pb-auth-note .pb-keep { white-space: nowrap; }
/* A short screen: the card sits centered with equal air above and below, and scrolls only when it must. */
@media (max-height: 420px) and (orientation: landscape) {
  .pb-auth-page { place-items: safe center; overflow: auto; }
}
@media (max-height: 440px) {
  .pb-auth-page { min-height: 100svh; padding: calc(var(--space-3) + var(--safe-top)) calc(var(--space-4) + env(safe-area-inset-right, 0px)) var(--safe-bottom) calc(var(--space-4) + env(safe-area-inset-left, 0px)); }
  .pb-auth-card { padding: var(--space-4) var(--space-5); gap: var(--space-3); }
  .pb-auth-head { gap: var(--space-1); }
  .pb-auth-head .pb-mark-svg { width: 24px; height: 24px; margin-left: calc(-24px * 2 / 24); }
  .pb-auth-card form { gap: var(--space-2); }
}

/* Draft page: the latest version (8 columns) beside the properties rail (4), then the version
   history and the danger zone across the full width. Below 1024px every card stacks in that order. */
.pb-detail { display: grid; gap: var(--space-4); }
.pb-detail > .pb-notice { margin: 0; }
.pb-detail-head { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: var(--space-2) var(--space-4); }
.pb-detail-title { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); min-width: 0; }
.pb-detail-title h1 { margin: 0; font-size: var(--text-24); line-height: 32px; font-weight: 600; letter-spacing: -0.01em; overflow-wrap: anywhere; }
.pb-detail-actions { display: flex; align-items: center; gap: var(--space-2); }
.pb-detail-actions .pb-button { text-decoration: none; }
.pb-detail-sub { grid-column: 1 / -1; margin: 0; color: var(--muted-foreground); }
.pb-detail-head > .pb-notice { grid-column: 1 / -1; margin: 0; }
/* Each column hugs its content: a short Details card never stretches into an empty box. */
.pb-detail-grid { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: var(--space-4); align-items: start; }
.pb-detail-wide { grid-column: 1 / -1; min-width: 0; }
.pb-detail-main { grid-column: span 8; align-content: start; display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-4); min-width: 0; }
.pb-detail-rail { grid-column: span 4; display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-4); min-width: 0; }
.pb-card h2 { margin: 0; font-size: var(--text-16); line-height: 24px; font-weight: 600; }
.pb-section-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); margin-bottom: var(--space-3); }
.pb-rail-card { display: grid; gap: var(--space-3); align-content: start; }
.pb-rail-card p { margin: 0; }
.pb-rail-card > .pb-button { justify-self: start; text-decoration: none; }
.pb-summary-stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--space-3); margin: 0 0 var(--space-4); }
.pb-summary-stats > div { display: grid; gap: 2px; min-width: 0; }
.pb-summary-stats dt { color: var(--muted-foreground); font-size: var(--text-12); }
.pb-summary-stats dd { margin: 0; font-weight: 500; }
.pb-copy-bar { display: flex; gap: var(--space-2); min-width: 0; }
.pb-copy-url { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; font-family: var(--font-mono); font-size: var(--text-13); color: var(--muted-foreground); }
.pb-copy-bar .pb-button { flex: none; }
.pb-num, .pb-table th.pb-num { text-align: right; font-variant-numeric: tabular-nums; }
.pb-version-table th, .pb-version-table td { padding-left: 10px; padding-right: 10px; }
.pb-version-table td { vertical-align: middle; height: 44px; padding-top: var(--space-1); padding-bottom: var(--space-1); }
.pb-nowrap, .pb-version-table th { white-space: nowrap; }
.pb-td-val { display: inline-flex; align-items: center; gap: var(--space-2); min-width: 0; max-width: 100%; }
/* Commit takes whatever width is left and truncates; the other columns keep their content width. */
.pb-version-commit { width: 100%; max-width: 0; }
.pb-version-commit .pb-td-val { display: flex; }
/* Branch and short SHA in two tracks, so every SHA starts on one left edge. From 1280px the branch
   track fits a 26-character name such as feature/reliability-review whole; Commit has room to give. */
/* The header and every cell share one track definition and one fixed width (the column minus its 20px of
   padding), so "SHA" sits exactly over the SHA values at every width. A percentage width would let the
   auto table layout squeeze the column to nothing. */
.pb-version-table .pb-version-ref { --ref-w: 176px; width: var(--ref-w); }
.pb-version-ref .pb-td-val, .pb-version-ref-head { display: grid; grid-template-columns: minmax(0, 1fr) 62px; gap: var(--space-3); width: calc(var(--ref-w) - 20px); max-width: none; }
.pb-version-ref .pb-td-val { align-items: baseline; }
@media (min-width: 900px) and (max-width: 1279px) {
  .pb-version-table .pb-version-ref { --ref-w: 210px; }
}
@media (min-width: 1280px) {
  .pb-version-table .pb-version-ref { --ref-w: 360px; }
  .pb-version-ref .pb-td-val, .pb-version-ref-head { grid-template-columns: minmax(0, 1fr) 64px; }
}
.pb-version-ref .pb-td-val > code { grid-column: 2; }
.pb-version-num { font-weight: 600; }
/* The short SHA beside the version number is for the phone card; desktop has the SHA column. */
.pb-version-table .pb-version-sha { display: none; }
.pb-version-table code { flex: none; font: var(--text-12) var(--font-mono); color: var(--muted-foreground); }
.pb-version-actions { display: flex; justify-content: flex-end; align-items: center; gap: 2px; flex-wrap: nowrap; }
.pb-version-actions .pb-button { text-decoration: none; }
.pb-link { color: var(--foreground); text-decoration: underline; text-underline-offset: 3px; text-decoration-color: var(--border-strong); }
@media (hover: hover) and (pointer: fine) { .pb-link:hover { text-decoration-color: currentColor; } }
.pb-touch { display: inline-flex; align-items: center; min-height: 32px; }
.pb-danger { border-color: color-mix(in oklab, var(--destructive) 32%, var(--border)); }
.pb-danger h2 { margin-bottom: var(--space-3); }
.pb-danger-row { display: flex; align-items: center; justify-content: space-between; gap: var(--space-4); }
.pb-danger-row p { margin: var(--space-1) 0 0; }
.pb-danger-row .pb-button { flex: none; }
.pb-delete-scope { display: grid; gap: var(--space-1); margin-bottom: var(--space-4); }
/* A long link breaks into even lines, so the last line is never a lone letter. */
/* A long link stays on one line and ends in an ellipsis (the full URL is in its title), so it never breaks mid-word. */
.pb-delete-url { display: block; max-width: 100%; font-size: var(--text-12); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pb-delete-url-split { display: flex; min-width: 0; }
.pb-delete-url-head { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pb-delete-url-tail { flex: 0 0 auto; white-space: nowrap; }
.pb-code-chip { display: inline-block; padding: 0 var(--space-1); border: 1px solid var(--border-strong); border-radius: var(--radius-sm); background: var(--surface-2); color: var(--foreground); font: 500 var(--text-12)/18px var(--font-mono); }
.pb-tag-list { display: flex; flex-wrap: wrap; column-gap: var(--space-2); row-gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
.pb-tag-chip { display: inline-flex; align-items: center; gap: 2px; height: 24px; padding: 0 2px 0 var(--space-2); border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); font-size: var(--text-12); line-height: 1; }
.pb-tag-remove { position: relative; display: inline-grid; place-items: center; width: 20px; height: 20px; padding: 0; border: 0; border-radius: 4px; background: none; color: var(--muted-foreground); cursor: pointer; }
/* The 20px glyph button keeps its size; an invisible halo brings the hit box to 24px, and to 44px on touch. */
.pb-tag-remove::after { content: ""; position: absolute; inset: -2px; }
@media (hover: hover) and (pointer: fine) { .pb-tag-remove:hover { background: var(--muted); color: var(--foreground); } }
.pb-tag-form { display: flex; gap: var(--space-2); margin: 0; }
.pb-tag-form .pb-input { flex: 1; min-width: 0; }
.pb-meta { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--space-2) var(--space-3); margin: 0; font-size: var(--text-13); }
.pb-meta dt { color: var(--muted-foreground); }
.pb-meta dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.pb-meta-url { display: flex; align-items: center; gap: var(--space-1); }
.pb-meta-url .pb-icon-button { flex: none; }
.pb-truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
/* Audit inspector: label and value on a hairline grid, values in one mono column. */
.pb-audit-context { display: grid; gap: 2px; margin: 0 0 var(--space-3); padding-bottom: var(--space-3); border-bottom: 1px solid var(--border); font-size: var(--text-13); }
.pb-audit-title { min-width: 0; overflow-wrap: anywhere; font-weight: 600; }
.pb-audit-context .pb-muted { font-size: var(--text-12); overflow-wrap: anywhere; }
.pb-audit { border-bottom: 1px solid var(--border); grid-template-columns: minmax(88px, max-content) minmax(0, 1fr); gap: 0; font-size: var(--text-13); align-items: stretch; }
.pb-audit dt, .pb-audit dd { padding: var(--space-2) 0; border-top: 1px solid var(--border); min-height: 40px; display: flex; align-items: center; }
.pb-audit dt { padding-right: var(--space-4); }
.pb-audit > :first-child, .pb-audit > :nth-child(2) { border-top: 0; }
.pb-audit dt { font-size: var(--text-12); }
.pb-audit dd.pb-mono, .pb-audit .pb-audit-hash > .pb-mono { font: var(--text-12)/18px var(--font-mono); font-variant-numeric: tabular-nums; overflow-wrap: anywhere; }
.pb-audit-hash { display: flex; align-items: center; justify-content: space-between; gap: var(--space-1); }
.pb-audit-hash .pb-icon-button { flex: none; }
@media (max-width: 767px) {
  .pb-detail-head { grid-template-columns: minmax(0, 1fr); }
  .pb-detail-sub { order: 1; }
  .pb-detail-actions { order: 2; flex-wrap: wrap; }
  .pb-detail-head > .pb-notice { order: 3; }
  .pb-detail-actions .pb-button { min-height: 44px; }
  .pb-detail-actions .pb-icon-button { width: 44px; height: 44px; }
  .pb-summary-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .pb-danger-row { flex-direction: column; align-items: stretch; }
}
@media (max-width: 899px) {
  /* The two columns dissolve so every card joins one list: main, then rail, then the danger zone.
     From 900px (the unfolded phone in landscape included) the 8 + 4 grid stays. */
  .pb-detail-main, .pb-detail-rail { display: contents; }
  .pb-detail-grid > * , .pb-detail-main > *, .pb-detail-rail > * { grid-column: 1 / -1; min-width: 0; }
  /* On desktop Details sits under the latest version to balance the columns; stacked, it follows
     Access and Tags, and the version history and danger zone come last. */
  .pb-detail-main > .pb-detail-meta { order: 1; }
  .pb-detail-grid > .pb-detail-wide { order: 2; }
  /* Up to 899px (a tablet included) the version table becomes one compact card per version:
       v5 Current ............ 62.5 KB · 2m ago
       Commit message ........ main · a1b8192
       Open  Raw  Audit */
  .pb-version-table thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  .pb-version-table, .pb-version-table tbody { display: block; }
  .pb-version-table tr {
    display: flex; flex-wrap: wrap; align-items: baseline; column-gap: var(--space-2); row-gap: 0;
    padding: var(--space-2) var(--space-3) 0; border-bottom: 1px solid var(--border); line-height: 18px;
  }
  .pb-version-table tr::before, .pb-version-table tr::after { content: ""; flex-basis: 100%; height: 0; }
  .pb-version-table tr::before { order: 4; }
  .pb-version-table tr::after { order: 7; }
  .pb-version-table tr:last-child { border-bottom: 0; }
  .pb-version-table td { display: block; height: auto; padding: 0; border: 0; text-align: left; white-space: nowrap; min-width: 0; }
  .pb-version-table td:nth-child(1) { order: 1; flex: 1 1 auto; }
  .pb-version-table td[data-label="Size"] { order: 2; flex: none; color: var(--muted-foreground); font-size: var(--text-12); }
  .pb-version-table td[data-label="Published"] { order: 3; flex: none; color: var(--muted-foreground); font-size: var(--text-12); font-variant-numeric: tabular-nums; }
  .pb-version-table td[data-label="Published"]::before { content: "·" / ""; margin-right: var(--space-2); }
  /* The commit subject gives way first: the ref ("main · a1b8192") keeps its whole width up to 60%. */
  .pb-version-table td.pb-version-commit { order: 5; flex: 1 1 0; width: auto; max-width: none; white-space: normal; }
  /* The subject wraps to two lines, so "(revision 4)" reads on every row; only a longer one ends in an ellipsis. */
  .pb-version-commit .pb-truncate { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; white-space: normal; overflow-wrap: anywhere; text-overflow: clip; }
  .pb-version-table td.pb-version-ref { order: 6; flex: 0 0 auto; width: auto; max-width: 38%; color: var(--muted-foreground); }
  .pb-version-table td.pb-version-ref:not(:has(.pb-truncate)) { display: none; }
  .pb-version-table .pb-version-sha { display: inline; color: var(--muted-foreground); font-size: var(--text-12); }
  .pb-version-ref .pb-td-val > code { display: none; }
  .pb-version-ref .pb-td-val { display: flex; gap: 0; width: auto; }
  .pb-version-ref .pb-td-val > .pb-truncate { flex: 0 1 auto; font-size: var(--text-12); }
  .pb-version-ref .pb-td-val > .pb-truncate + code::before { content: "·" / ""; margin: 0 6px; }
  .pb-version-table td.pb-version-cell-actions { order: 8; flex: 1 1 100%; margin: 0 0 0 -8px; }
  .pb-version-table td:nth-child(1) .pb-badge { line-height: 16px; }
  .pb-version-table td .pb-td-val { max-width: 100%; }
  .pb-version-actions { justify-content: flex-start; flex-wrap: nowrap; gap: var(--space-1); }
  .pb-version-actions > * { min-height: 44px; min-width: 44px; }
}

/* Share panel: one view in the dialog and on the standalone page. */
.pb-share-page { display: grid; justify-items: center; gap: var(--space-3); }
.pb-share-page > .pb-notice { width: min(100%, 720px); margin: 0; }
/* Wide enough that a seeded share URL (about 340-400px of mono text) fits the read-only field. */
.pb-share-card { display: grid; gap: var(--space-5); width: min(100%, 720px); min-width: 0; padding: var(--space-6); }
.pb-share-card-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); min-width: 0; }
.pb-share-card-title, .pb-share-dialog .pb-dialog-title { margin: 0; min-width: 0; font-size: var(--text-16); line-height: 24px; font-weight: 600; overflow-wrap: break-word; text-wrap: balance; hyphens: none; }
.pb-share-dialog .pb-dialog-title { margin-bottom: var(--space-4); }
/* A name such as "design-ops" stays whole: the helper line breaks between words, never inside one. */
.pb-share-helper, .pb-share-sub, .pb-share-name { hyphens: none; }
.pb-share-helper b, .pb-share-helper strong, .pb-share-helper .pb-nobreak, .pb-nobreak { white-space: nowrap; }
.pb-share-card-head .pb-icon-button { flex: none; }
.pb-share-card-foot { display: flex; justify-content: flex-end; gap: var(--space-2); }
.pb-share-panel { --pb-share-rhythm: var(--space-5); display: grid; gap: var(--pb-share-rhythm); min-width: 0; }
/* Invite and people rows share one grid, so role selects and the trailing buttons line up. */
.pb-share-col { display: grid; grid-template-columns: minmax(0, 1fr) 112px auto; gap: var(--space-3) var(--space-2); align-content: start; min-width: 0; }
/* Sections sit one rhythm apart (invite, people, access, link); a heading hugs its own list. */
.pb-share-panel > .pb-share-col { row-gap: var(--pb-share-rhythm); }
.pb-share-heading + .pb-share-people, .pb-share-heading + .pb-share-empty { margin-top: calc(var(--space-2) - var(--pb-share-rhythm)); }
.pb-share-access { gap: var(--space-2); }
.pb-share-col > * { grid-column: 1 / -1; min-width: 0; }
.pb-share-invite { display: grid; grid-template-columns: subgrid; gap: var(--space-2); align-items: center; margin: 0; }
.pb-share-invite .pb-select, .pb-share-invite .pb-select-trigger, .pb-share-person .pb-select, .pb-share-person .pb-select-trigger { width: 100%; min-width: 0; }
.pb-share-access-row .pb-select { flex: 0 1 auto; min-width: 0; }
.pb-share-heading, .pb-share-access h3 { margin: 0; font-size: var(--text-13); font-weight: 600; }
.pb-share-empty { margin: 0; }
.pb-share-people { display: grid; grid-template-columns: subgrid; margin: 0; padding: 0; list-style: none; }
.pb-share-person { display: grid; grid-column: 1 / -1; grid-template-columns: subgrid; column-gap: var(--space-2); align-items: center; min-height: 48px; }
.pb-share-ident { display: flex; align-items: center; gap: var(--space-3); min-width: 0; }
.pb-share-person .pb-share-remove { justify-self: end; }
.pb-share-who { display: grid; grid-template-columns: minmax(0, 1fr); min-width: 0; }
.pb-share-name, .pb-share-sub { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pb-share-name { font-weight: 500; }
.pb-share-sub { color: var(--muted-foreground); font-size: var(--text-12); }
.pb-share-access { display: grid; gap: var(--space-2); }
.pb-share-access-row { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); }
.pb-share-access-icon { display: inline-grid; place-items: center; width: 32px; height: 32px; border-radius: 999px; background: var(--surface-2); color: var(--muted-foreground); flex: none; }
.pb-share-helper { margin: 0; color: var(--muted-foreground); font-size: var(--text-13); }
.pb-share-footer { display: flex; align-items: center; gap: var(--space-2); }
.pb-share-footer .pb-copy-bar { flex: 1; }
.pb-share-footer a.pb-icon-button { flex: none; }
@media (max-width: 560px) {
  .pb-share-card { width: 100%; padding: var(--space-4); }
  .pb-share-col { grid-template-columns: minmax(0, 1fr) 96px auto; }
  /* The grantee column takes every pixel the role select and remove button leave. */
  .pb-share-ident { flex: 1; min-width: 0; gap: 6px; }
  .pb-share-invite > :first-child { grid-column: 1 / -1; }
  .pb-share-invite > :nth-child(2) { grid-column: 1 / 3; }
  .pb-share-footer { flex-wrap: wrap; }
}
/* A phone: grantee, role select and remove button share one row. */
@media (max-width: 480px) {
  .pb-share-person { grid-template-columns: minmax(0, 1fr) 96px auto; align-items: center; padding: 4px 0; border-bottom: 1px solid var(--border); }
  .pb-share-person:last-child { border-bottom: 0; }
  /* Line 2 spans the card: the role select takes every pixel the Invite (or remove) button leaves, so
     no row has a void at its left. */
  .pb-share-invite > :nth-child(3) { grid-column: 3; }
  /* The whole link on line 1, then Copy link (and Share on mobile) and open-link on line 2. */
  .pb-copy-bar { flex-wrap: wrap; }
  .pb-copy-bar .pb-copy-url, .pb-copy-bar .pb-copy-text { flex: 1 1 100%; }
  .pb-copy-bar .pb-button { flex: 1 1 auto; }
  .pb-share-footer .pb-copy-bar { display: contents; }
}
/* The folded phone in landscape (594x368): a 566px card with 16px padding leaves the draft link 360px
   or more, so the whole URL shows. The dialog and the standalone card share one width and one rhythm. */
@media (max-height: 420px) and (orientation: landscape) and (max-width: 819px) {
  .pb-share-card { width: min(566px, calc(100vw - 24px)); max-width: none; padding: 14px 16px; gap: var(--space-3); }
  .pb-dialog.pb-share-dialog:not([data-inline]) { width: min(566px, calc(100vw - 24px)); max-width: none; padding: 14px 16px; }
  .pb-share-panel { gap: var(--space-2); }
  .pb-dialog.pb-share-dialog:not([data-inline]) .pb-dialog-title { margin-bottom: var(--space-2); }
  .pb-dialog.pb-share-dialog:not([data-inline]) > .pb-dialog-actions { margin-top: var(--space-2); padding-top: var(--space-2); }
  .pb-copy-bar, .pb-share-footer { gap: 8px; }
  /* The 44px close button centers on the 24px title line (14px padding + 12px) and the body keeps room above the footer rule. */
  .pb-dialog.pb-share-dialog:not([data-inline]) .pb-dialog-close { top: 5px; right: 8px; }
  .pb-dialog.pb-share-dialog:not([data-inline]) > .pb-dialog-body { padding-bottom: var(--space-2); }
}
/* Any short viewport: tighter rhythm so the Copy bar stays above the bottom edge. */
@media (max-height: 440px) {
  .pb-share-panel { --pb-share-rhythm: var(--space-3); }
  /* General access: the heading on line 1; the access select and its helper sentence share line 2. */
  .pb-share-access[data-helper="inline"] { grid-template-columns: auto minmax(0, 1fr); column-gap: var(--space-3); align-items: center; }
  .pb-share-access[data-helper="inline"] > h3 { grid-column: 1 / -1; }
  .pb-share-card { padding-block: 12px; gap: var(--space-2); }
  .pb-dialog.pb-share-dialog:not([data-inline]) { padding-block: 12px; }
  .pb-dialog.pb-share-dialog:not([data-inline]) .pb-dialog-title { margin-bottom: 0; }
  .pb-dialog.pb-share-dialog:not([data-inline]) > .pb-dialog-body { padding-bottom: var(--space-2); }
  .pb-dialog.pb-share-dialog:not([data-inline]) > .pb-dialog-actions { margin-top: 0; padding-top: var(--space-2); }
}
@media (max-height: 420px) and (orientation: landscape) and (min-width: 820px) {
  .pb-share-card { width: min(100%, 880px); }
  .pb-share-panel { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-4); }
  .pb-share-dialog.pb-dialog { width: min(100%, 880px); }
}

/* Share with internet links: a Tailnet and an Internet tab. In the modal dialog, the title, the tab
   list and the footer stay pinned while only the active tab panel scrolls. On the standalone share
   page, the card grows and scrolls with the page so tall composers never trap controls inside a
   nested scroll box. */
.pb-share-tabs, .pb-share-tabs > .pb-tabs { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.pb-share-tabs > .pb-tabs > .pb-tabs-list { flex: none; }
.pb-share-tabs .pb-tab-panel { flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding: var(--space-4) 2px 2px; margin: 0 -2px; }
.pb-dialog.pb-share-dialog-tabs:not([data-inline]) { display: flex; flex-direction: column; overflow: hidden; }
.pb-dialog.pb-share-dialog-tabs:not([data-inline]) > .pb-dialog-title { flex: none; }
.pb-dialog.pb-share-dialog-tabs:not([data-inline]) > .pb-dialog-body { display: flex; flex-direction: column; flex: 1 1 auto; min-height: 0; overflow: hidden; background: none; padding-bottom: 0; }
.pb-dialog.pb-share-dialog-tabs:not([data-inline]) > .pb-dialog-body > .pb-share-tabs { flex: 1 1 auto; }
.pb-dialog.pb-share-dialog-tabs:not([data-inline]) > .pb-dialog-actions { flex: none; margin-top: 0; padding-top: var(--space-3); border-top: 1px solid var(--border); }
.pb-share-card.pb-share-card-tabs { display: flex; flex-direction: column; max-height: none; }
.pb-share-card-tabs > .pb-share-card-head, .pb-share-card-tabs > .pb-share-card-foot { flex: none; }
.pb-share-card-tabs > .pb-share-tabs { flex: 1 1 auto; }
.pb-share-card-tabs .pb-share-tabs .pb-tab-panel { flex: none; overflow: visible; overscroll-behavior: auto; }
.pb-share-card-tabs > .pb-share-card-foot { padding-top: var(--space-3); border-top: 1px solid var(--border); }
.pb-share-card-tabs .pb-public-banner, .pb-share-card-tabs .pb-public-composer { scroll-margin-top: calc(var(--sticky-top) + var(--space-2)); }
.pb-share-dialog-tabs .pb-public-banner, .pb-share-dialog-tabs .pb-public-composer { scroll-margin-top: var(--space-2); }

.pb-public-panel { display: grid; gap: var(--space-5); min-width: 0; }
.pb-public-panel > * { min-width: 0; }
.pb-public-panel p { margin: 0; }
.pb-public-label, .pb-public-field > label { font-size: var(--text-13); font-weight: 600; }
.pb-public-hint, .pb-public-nokey, .pb-public-disabled { color: var(--muted-foreground); font-size: var(--text-13); }

/* The one-time banner: the URL is a read-only text box that wraps anywhere, so the key is never cut. */
.pb-public-banner {
  display: grid; gap: var(--space-3); padding: var(--space-4); border-radius: var(--radius);
  border: 1px solid color-mix(in srgb, var(--success) 45%, var(--border)); background: color-mix(in srgb, var(--success) 7%, var(--surface-dialog));
}
.pb-public-banner[data-mode="e2ee"] { border-color: color-mix(in srgb, var(--warning) 50%, var(--border)); background: color-mix(in srgb, var(--warning) 7%, var(--surface-dialog)); }
.pb-public-banner-title { display: flex; align-items: center; gap: var(--space-2); margin: 0; font-size: var(--text-14); font-weight: 600; }
.pb-public-warn { display: flex; align-items: flex-start; gap: var(--space-2); color: var(--warning); font-weight: 500; }
.pb-public-warn .pb-icon { flex: none; margin-top: 2px; }
.pb-public-url {
  padding: var(--space-2) var(--space-3); border: 1px solid var(--border-strong); border-radius: var(--radius);
  background: var(--surface-2); font: 400 var(--text-13)/1.5 var(--font-mono); overflow-wrap: anywhere; word-break: break-all;
  user-select: all; -webkit-user-select: all; cursor: text;
}
.pb-public-url:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }
.pb-public-banner-actions, .pb-public-row-actions, .pb-public-confirm-actions, .pb-public-create-actions, .pb-public-composer-actions {
  display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2);
}
.pb-public-composer-actions { justify-content: flex-end; }

/* Active links. */
.pb-public-list { display: grid; gap: var(--space-2); }
.pb-public-rows { display: grid; margin: 0; padding: 0; list-style: none; border-top: 1px solid var(--border); }
.pb-public-row { display: grid; gap: var(--space-2); padding: var(--space-3) 0; border-bottom: 1px solid var(--border); min-width: 0; }
.pb-public-row-head { display: flex; align-items: center; gap: var(--space-2); min-width: 0; }
.pb-public-row-head .pb-badge { flex: none; }
.pb-public-where { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: 400 var(--text-13)/1.4 var(--font-mono); }
.pb-public-meta { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1) var(--space-2); color: var(--muted-foreground); font-size: var(--text-12); }
.pb-public-confirm {
  display: grid; gap: var(--space-2); padding: var(--space-3); border-radius: var(--radius);
  border: 1px solid color-mix(in srgb, var(--destructive) 40%, var(--border)); background: color-mix(in srgb, var(--destructive) 6%, transparent);
}

/* Create. */
.pb-public-create { display: grid; gap: var(--space-2); }
.pb-public-composer { display: grid; gap: var(--space-4); margin: 0; padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); }
.pb-public-composer-head { display: grid; gap: var(--space-1); }
.pb-public-composer-head h3 { margin: 0; font-size: var(--text-14); font-weight: 600; }
.pb-public-field { display: grid; gap: var(--space-2); min-width: 0; }
.pb-chip-row { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.pb-option-chip {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 44px; min-width: 44px; padding: 0 var(--space-4);
  border: 1px solid var(--border-strong); border-radius: 999px; background: var(--background); color: var(--foreground);
  font: 500 var(--text-13)/1 var(--font-sans); cursor: pointer; touch-action: manipulation; -webkit-tap-highlight-color: transparent;
  transition: background-color var(--btn-t), border-color var(--btn-t);
}
@media (hover: hover) and (pointer: fine) { .pb-option-chip:hover { border-color: var(--foreground); } }
.pb-option-chip[aria-pressed="true"] { border-color: var(--foreground); background: var(--foreground); color: var(--background); }
.pb-option-chip:disabled { opacity: 0.5; cursor: not-allowed; }
.pb-public-pass, .pb-public-slug { display: flex; align-items: stretch; gap: var(--space-2); min-width: 0; }
.pb-public-pass > :first-child, .pb-public-slug > .pb-input, .pb-public-slug > :last-child { flex: 1 1 auto; min-width: 0; }
.pb-public-pass .pb-icon-button { flex: none; }
.pb-public-slug { flex-wrap: wrap; align-items: center; }
.pb-public-prefix { color: var(--muted-foreground); font: 400 var(--text-13)/1.4 var(--font-mono); overflow-wrap: anywhere; }
.pb-public-ack { display: grid; gap: var(--space-2); }

/* Scan blocked. */
.pb-scan-callout {
  display: grid; gap: var(--space-2); padding: var(--space-3); border-radius: var(--radius);
  border: 1px solid color-mix(in srgb, var(--destructive) 45%, var(--border)); background: color-mix(in srgb, var(--destructive) 6%, var(--surface-dialog));
}
.pb-scan-title { display: flex; align-items: flex-start; gap: var(--space-2); margin: 0; font-weight: 600; color: var(--destructive); }
.pb-scan-title .pb-icon { flex: none; margin-top: 2px; }
.pb-scan-groups { display: grid; gap: var(--space-1); margin: 0; padding-left: var(--space-5); font-size: var(--text-13); }
.pb-scan-group { overflow-wrap: anywhere; }
.pb-scan-group code { font: 400 var(--text-12)/1.4 var(--font-mono); }

@media (max-width: 480px) {
  .pb-public-banner, .pb-public-composer { padding: var(--space-3); }
  .pb-public-banner-actions .pb-button, .pb-public-create-actions .pb-button { flex: 1 1 auto; }
}
/* Short screens: tighten vertical gaps while the dialog keeps its title, tabs and footer pinned. */
@media (max-height: 440px) {
  .pb-public-panel { gap: var(--space-3); }
  .pb-share-tabs .pb-tab-panel { padding-top: var(--space-2); }
  .pb-share-card-tabs > .pb-share-card-foot { padding-top: var(--space-2); }
}
@media (forced-colors: active) {
  .pb-option-chip[aria-pressed="true"] { forced-color-adjust: none; background: Highlight; color: HighlightText; border-color: Highlight; }
  .pb-public-url, .pb-public-banner, .pb-scan-callout, .pb-public-confirm { border-color: CanvasText; }
}

/* Connect: 8 + 4 columns, one column on a phone, two on a short landscape screen. */
.pb-connect { display: grid; gap: var(--space-2); }
.pb-connect .pb-page-head { display: grid; gap: var(--space-2); }
.pb-connect .pb-page-head p { margin: 0; }
.pb-connect-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(260px, 320px); gap: var(--space-4); align-items: start; }
.pb-connect-main { display: grid; gap: var(--space-4); min-width: 0; }
.pb-connect-aside { display: grid; gap: var(--space-4); min-width: 0; }
.pb-connect-card { display: grid; gap: var(--space-3); min-width: 0; }
.pb-connect-card > *, .pb-connect-alt > *, .pb-rail-card > *, .pb-summary > * { min-width: 0; }
.pb-connect-card > p { margin: 0; }
.pb-connect-card .pb-notice { display: grid; gap: var(--space-1); margin: 0; }
.pb-connect-card .pb-notice p { margin: 0; }
.pb-connect-form { margin: 0; }
.pb-connect-alt { display: grid; gap: var(--space-2); padding-top: var(--space-3); margin-top: var(--space-1); border-top: 1px solid var(--border); }
.pb-connect-alt p { margin: 0; }
.pb-connect-timer { margin: 0; }
.pb-stepper { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-6); margin: 0; padding: 0; list-style: none; }
.pb-step { display: flex; align-items: center; gap: var(--space-2); min-width: 0; color: var(--muted-foreground); font-size: var(--text-13); white-space: nowrap; }
.pb-step-num { display: inline-grid; place-items: center; flex: none; width: 24px; height: 24px; border: 1px solid var(--border-strong); border-radius: 999px; background: var(--surface-2); color: var(--foreground); font-size: var(--text-12); font-weight: 600; font-variant-numeric: tabular-nums; }
.pb-step-text { min-width: 0; }
.pb-identity { display: flex; align-items: center; gap: var(--space-3); min-width: 0; }
.pb-identity-text { display: grid; gap: 2px; min-width: 0; }
.pb-identity-name { font-weight: 600; overflow-wrap: anywhere; }
.pb-identity-ws { display: flex; align-items: center; gap: var(--space-1); flex-wrap: wrap; color: var(--muted-foreground); font-size: var(--text-13); }
@media (max-width: 1023px) {
  .pb-stepper { flex-direction: column; align-items: flex-start; }
  .pb-step { white-space: normal; }
}
@media (max-width: 819px) {
  .pb-connect-grid { grid-template-columns: minmax(0, 1fr); }
}
/* A short landscape screen gives the aside a little more, and the page stops padding the bottom. */
@media (max-height: 420px) and (orientation: landscape) and (min-width: 820px) {
  .pb-connect-grid { grid-template-columns: minmax(0, 1fr) minmax(280px, 360px); }
}

/* Touch: every control on a phone or a coarse pointer is at least 44px. */
@media (pointer: coarse), (max-width: 1024px) {
  /* A 44px hit area centered on the 24px glyph: 10px of negative margin on each side keeps the glyph
     on the gutter line and the breadcrumb exactly one 12px bar gap after it. */
  .pb-mark { width: 44px; height: 44px; align-items: center; justify-content: center; margin: 0 -10px; }
  .pb-breadcrumb a { min-width: 44px; min-height: 44px; line-height: 44px; text-align: left; }
  .pb-subnav a, .pb-view-tab { min-width: 44px; justify-content: center; }
  .pb-view-tab { height: 44px; }
  .pb-search .pb-input, .pb-toolbar .pb-button, .pb-fav-summary { height: 44px; }
  .pb-search > .pb-icon { top: 15px; }
  /* The "/" hint is a keyboard hint: it hides on every touch and tablet viewport, like the topbar and palette hints. */
  .pb-search > .pb-kbd { display: none; }
  .pb-search .pb-input { padding-right: 12px; }
  /* 16px stops iOS Safari zooming the page on focus. */
  .pb-input, .pb-copy-url, .pb-key-value { font-size: var(--text-16); appearance: none; -webkit-appearance: none; }
  .pb-toolbar { min-height: 44px; }
  .pb-row-select .pb-checkbox-label { min-width: 44px; min-height: 44px; justify-content: center; }
  .pb-row-star, .pb-row .pb-star, .pb-fav-card .pb-star { width: 44px; height: 44px; }
  /* The favorite card's star keeps its 44px hit area, but its glyph sits flush with the card's right padding edge. */
  .pb-fav-card .pb-star { place-items: center start; margin: -10px -24px -10px 0; }
  .pb-row-title, .pb-fav-title { min-height: 44px; line-height: 44px; }
  .pb-touch { min-height: 44px; min-width: 44px; justify-content: center; }
  /* 28px chip + 16px row gap is a 44px pitch: the 44px remove hit boxes of two stacked rows never overlap. */
  .pb-tag-chip { height: 28px; }
  .pb-tag-list { column-gap: var(--space-3); row-gap: 16px; }
  .pb-tag-remove::after { inset: -12px; }
  .pb-meta-url .pb-icon-button, .pb-detail-title .pb-star { width: 44px; height: 44px; }
  .pb-copy-url, .pb-copy-bar .pb-button, .pb-tag-form .pb-input, .pb-tag-form .pb-button { height: 44px; }
  .pb-share-person { min-height: 56px; }
  .pb-share-remove { width: 44px; height: 44px; }
  .pb-detail .pb-button, .pb-connect .pb-button, .pb-share-panel .pb-button, .pb-share-page .pb-button { min-height: 44px; }
  .pb-share-panel .pb-icon-button { min-width: 44px; }
  /* Open, Raw and Audit in Version history are 44x44 on every touch viewport. */
  .pb-version-actions .pb-button { min-width: 44px; min-height: 44px; }
  .pb-segmented .pb-button { min-width: 44px; }
}
/* Forced colors: the system palette draws every control's edge, the chosen one and the focus ring. */
@media (forced-colors: active) {
  .pb-button, .pb-choice, .pb-star, .pb-tab, .pb-view-tab { border: 1px solid ButtonBorder; }
  .pb-button[aria-pressed="true"], .pb-view-tab[aria-current="page"], .pb-tab[data-active] { border-color: Highlight; }
  .pb-tab[data-active]::after { background: Highlight; }
  :focus-visible { outline: 2px solid Highlight; }
}

/* ---- Wave 4: dashboard tabs, cards, upload, pipeline ---- */
/* A label that phones drop to an icon, but keep for screen readers. */
.pb-btn-label { white-space: nowrap; }
.pb-page-head-list { align-items: center; justify-content: space-between; flex-wrap: wrap; row-gap: var(--space-2); }
.pb-page-head-list .pb-button[data-action="upload"] { margin-left: auto; }
.pb-pipeline-live { display: inline-flex; align-items: center; gap: var(--space-2); color: var(--muted-foreground); font-size: var(--text-13); }
.pb-spinner { display: inline-block; flex: none; width: 12px; height: 12px; border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: pb-spin 800ms linear infinite; }
@media (prefers-reduced-motion: reduce) { .pb-spinner { animation-duration: 2.4s; } }
.pb-tag-trigger { max-width: 160px; }
.pb-tag-trigger-label { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.pb-tag-panel { min-width: 200px; max-width: min(320px, calc(100vw - 32px)); padding: var(--space-1); }
.pb-tag-menu { display: grid; margin: 0; padding: 0; list-style: none; max-height: min(320px, var(--available-height, 60dvh)); overflow-y: auto; }
.pb-tag-menu-item { display: flex; align-items: center; gap: var(--space-2); width: 100%; min-height: var(--control-md); padding: 0 var(--space-2); border: 0; border-radius: var(--radius-sm); background: none; color: var(--foreground); font: inherit; font-size: var(--text-13); text-align: left; cursor: pointer; }
@media (hover: hover) and (pointer: fine) { .pb-tag-menu-item:hover { background: var(--btn-ghost-hover); } }
.pb-tag-menu-item[aria-pressed="true"] { font-weight: 600; }
.pb-tag-menu-gap { flex: none; width: 12px; }
.pb-tag-menu-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pb-tag-empty { margin: 0; padding: var(--space-2); font-size: var(--text-13); }
.pb-order, .pb-layout { width: auto; flex: none; }
.pb-layout .pb-button { min-width: var(--control-sm); }
.pb-toolbar-right { flex-wrap: wrap; justify-content: flex-end; row-gap: var(--space-2); }
/* The toolbar fits one line only on a wide screen; below that the tabs sit above the controls. */
@media (min-width: 1024px) and (max-width: 1439px) {
  .pb-toolbar { flex-wrap: wrap; align-items: stretch; border-bottom: 0; }
  .pb-view-tabs { flex: 1 1 100%; border-bottom: 1px solid var(--border); }
  .pb-toolbar-right { flex: 1 1 100%; }
  .pb-search { flex: 1; width: auto; }
}
@media (max-width: 767px) {
  .pb-page-head-list { position: static; width: auto; height: auto; margin: 0 0 var(--space-2); overflow: visible; clip-path: none; }
  .pb-page-head-list h1 { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .pb-page-head-list:not(:has(.pb-button, .pb-pipeline-live)) { display: none; }
  .pb-toolbar-right { flex-wrap: wrap; justify-content: stretch; }
  .pb-search { flex: 1 1 140px; min-width: 0; }
  .pb-toolbar-right .pb-popover-root .pb-button, .pb-toolbar-right > .pb-button { min-width: 44px; }
  .pb-toolbar-right .pb-btn-label { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip-path: inset(50%); }
  .pb-toolbar-right .pb-tag-trigger { max-width: none; }
  .pb-order { flex: 1 1 200px; min-width: 0; }
  .pb-layout { flex: none; }
}
@media (max-height: 420px) and (orientation: landscape) {
  .pb-page-head-list { position: static; width: auto; height: auto; margin: 0 0 var(--space-1); overflow: visible; clip-path: none; }
  .pb-page-head-list h1 { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .pb-page-head-list:not(:has(.pb-button, .pb-pipeline-live)) { display: none; }
}

/* Cards: a 16:9 picture over a short body. */
.pb-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 248px), 1fr)); gap: var(--space-3); padding: var(--space-3) 0 var(--space-4); }
.pb-tile { position: relative; display: flex; flex-direction: column; min-width: 0; overflow: hidden; background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-lg); box-shadow: var(--shadow-card); transition: border-color var(--fast) var(--ease), background var(--fast) var(--ease); }
@media (hover: hover) and (pointer: fine) { .pb-tile:hover { border-color: var(--border-strong); } }
.pb-tile:has(:focus-visible) { border-color: var(--ring); }
.pb-tile[data-selected] { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
.pb-tile[data-cursor] { border-color: var(--accent); }
.pb-tile[data-archived] .pb-tile-title { color: var(--muted-foreground); }
.pb-tile-link { display: block; color: inherit; text-decoration: none; }
.pb-card-media { position: relative; display: grid; aspect-ratio: 16 / 9; overflow: hidden; background: var(--surface-2); color: var(--muted-foreground); }
.pb-card-media > :first-child { grid-area: 1 / 1; min-width: 0; min-height: 0; }
.pb-card-img { width: 100%; height: 100%; object-fit: cover; display: block; }
.pb-card-icon { display: grid; place-items: center; }
.pb-card-snippet { margin: 0; padding: var(--space-3); overflow: hidden; font-size: var(--text-12); line-height: 1.5; color: var(--muted-foreground); display: -webkit-box; -webkit-line-clamp: 5; -webkit-box-orient: vertical; overflow-wrap: anywhere; }
.pb-card-snippet mark { background: color-mix(in srgb, var(--warning) 30%, transparent); color: inherit; border-radius: 2px; }
.pb-card-tree { display: block; padding: var(--space-3); overflow: hidden; font-family: var(--font-mono); font-size: 11px; line-height: 1.6; background: color-mix(in srgb, var(--foreground) 4%, var(--surface-2)); }
.pb-card-tree-row { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pb-card-tree-more { color: var(--muted-foreground); opacity: 0.8; }
.pb-card-play { position: absolute; inset: 0; margin: auto; display: grid; place-items: center; width: 44px; height: 44px; border-radius: 50%; background: rgb(0 0 0 / 0.6); color: #fff; pointer-events: none; }
.pb-card-pill { position: absolute; right: var(--space-2); bottom: var(--space-2); padding: 2px 6px; border-radius: 4px; background: rgb(0 0 0 / 0.72); color: #fff; font-size: 11px; line-height: 16px; font-weight: 500; }
.pb-card-processing { position: absolute; top: var(--space-2); right: var(--space-2); display: inline-flex; align-items: center; gap: 6px; padding: 2px var(--space-2); border: 1px solid var(--border); border-radius: 999px; background: var(--card); color: var(--foreground); font-size: 11px; line-height: 16px; }
.pb-tile-select { position: absolute; z-index: 2; top: var(--space-2); left: var(--space-2); display: none; place-items: center; padding: 2px; border-radius: var(--radius-sm); background: var(--card); box-shadow: var(--shadow-overlay); opacity: 0; }
@media (hover: hover) and (pointer: fine) and (min-width: 1025px) {
  .pb-tile-select { display: grid; }
  .pb-tile:hover .pb-tile-select, .pb-tile:has(:focus-visible) .pb-tile-select, .pb-tile[data-selected] .pb-tile-select, .pb-list[data-selecting] .pb-tile-select { opacity: 1; }
}
.pb-tile-body { display: grid; gap: 2px; padding: var(--space-2) var(--space-3) var(--space-3); min-width: 0; }
.pb-tile-head { display: flex; align-items: center; gap: var(--space-1); min-width: 0; }
.pb-tile-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--text-14); font-weight: 600; color: var(--foreground); text-decoration: none; }
.pb-tile-title::after { content: ""; position: absolute; inset: 0; z-index: 0; }
.pb-tile .pb-star, .pb-tile .pb-tile-actions { position: relative; z-index: 1; }
.pb-tile-sub { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); min-width: 0; color: var(--muted-foreground); font-size: var(--text-12); }
.pb-tile-prov { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pb-tile-size { flex: none; }
.pb-tile-foot { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); min-width: 0; min-height: 28px; }
.pb-tile-tags { display: flex; align-items: center; gap: var(--space-1); min-width: 0; overflow: hidden; }
.pb-tile-tags .pb-tag { max-width: 96px; }
.pb-tile-actions { display: flex; flex: none; align-items: center; gap: var(--space-1); margin-left: auto; }
.pb-tile-actions .pb-button { height: 28px; }
.pb-tile-actions .pb-icon-button { width: 28px; }
@media (hover: hover) and (pointer: fine) { .pb-tile .pb-tile-actions .pb-icon-button { opacity: 0.7; } .pb-tile:hover .pb-tile-actions .pb-icon-button, .pb-tile:has(:focus-visible) .pb-tile-actions .pb-icon-button { opacity: 1; } }
@media (hover: none), (max-width: 1024px) {
  .pb-tile .pb-star, .pb-tile-actions .pb-icon-button, .pb-tile-actions .pb-button { width: 44px; height: 44px; }
  .pb-tile-actions .pb-button:not(.pb-icon-button) { width: auto; padding: 0 var(--space-3); }
  .pb-tile-body { padding-bottom: var(--space-1); }
  .pb-tile-title { min-height: 44px; line-height: 44px; }
  .pb-tile-foot { min-height: 44px; }
  .pb-upload .pb-btn, .pb-upload .pb-button { min-height: 44px; }
}
.pb-list[data-view="deleted"] .pb-tile-actions { flex-wrap: wrap; justify-content: flex-end; }
.pb-list[data-view="deleted"] .pb-card-media { opacity: 0.7; }
.pb-list[data-view="deleted"] .pb-tile-foot { margin-top: var(--space-1); }
.pb-row-kind { flex: none; margin-right: var(--space-2); vertical-align: -2px; color: var(--muted-foreground); }

/* Upload */
.pb-upload { width: min(100%, 520px); }
.pb-dropzone { display: grid; justify-items: center; gap: var(--space-2); padding: var(--space-6) var(--space-4); border: 1.5px dashed var(--border-strong); border-radius: var(--radius-lg); background: var(--surface-2); color: var(--muted-foreground); text-align: center; transition: border-color var(--fast) var(--ease), background var(--fast) var(--ease); }
.pb-dropzone[data-drag-over] { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 10%, var(--surface-2)); color: var(--foreground); }
.pb-dropzone-text { margin: 0; font-size: var(--text-13); }
.pb-upload-list { display: grid; gap: 2px; margin: var(--space-3) 0 0; padding: 0; list-style: none; max-height: min(240px, 36dvh); overflow-y: auto; }
.pb-upload-row { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; align-items: center; gap: var(--space-3); min-height: 32px; font-size: var(--text-13); border-bottom: 1px solid var(--border); }
.pb-upload-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pb-upload-size { color: var(--muted-foreground); font-size: var(--text-12); }
.pb-upload-state { min-width: 64px; text-align: right; color: var(--muted-foreground); font-size: var(--text-12); }
.pb-upload-row[data-state="done"] .pb-upload-state { color: var(--success); }
.pb-upload-row[data-state="failed"] .pb-upload-state { color: var(--destructive); }
@media (max-width: 480px) { .pb-upload-row { grid-template-columns: minmax(0, 1fr) auto; } .pb-upload-size { display: none; } }

/* Viewer */
.pb-viewer { display: grid; gap: var(--space-3); min-width: 0; }
.pb-viewer-head { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: end; gap: var(--space-1) var(--space-3); min-width: 0; }
.pb-viewer-title { display: flex; align-items: center; gap: var(--space-2); min-width: 0; grid-column: 1; }
.pb-viewer-title h1 { margin: 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--text-24); line-height: 32px; font-weight: 600; letter-spacing: -0.01em; }
.pb-viewer-sub { grid-column: 1; margin: 0; font-size: var(--text-13); }
.pb-viewer-pager { grid-column: 2; grid-row: 1 / 3; display: flex; align-items: center; gap: var(--space-1); }
.pb-pager-link { display: inline-flex; align-items: center; gap: 2px; min-height: var(--control-md); padding: 0 var(--space-2); border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--card); color: var(--foreground); font-size: var(--text-13); font-weight: 500; text-decoration: none; }
@media (hover: hover) and (pointer: fine) { a.pb-pager-link:hover { background: var(--surface-2); border-color: var(--border-strong); } }
.pb-pager-off { color: var(--muted-foreground); opacity: 0.55; }
.pb-viewer-grid { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-4); align-items: start; min-width: 0; }
@media (min-width: 1024px) { .pb-viewer-grid { grid-template-columns: minmax(0, 1fr) 360px; } }
.pb-stage { min-width: 0; }
.pb-stage-frame { position: relative; display: grid; gap: var(--space-2); min-width: 0; overflow: hidden; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--card); }
.pb-stage-video { background: #000; }
.pb-player { display: block; width: 100%; max-height: min(70dvh, 720px); background: #000; }
.pb-player-audio { background: transparent; padding: 0 var(--space-3); }
.pb-stage-audio { padding: var(--space-6) 0 var(--space-3); justify-items: center; }
.pb-stage-icon { display: grid; place-items: center; width: 96px; height: 96px; border-radius: var(--radius-lg); background: var(--surface-2); color: var(--muted-foreground); overflow: hidden; }
.pb-stage-cover { width: 100%; height: 100%; object-fit: cover; }
.pb-player-bar { display: flex; align-items: center; gap: var(--space-2); padding: var(--space-2) var(--space-3); background: var(--card); border-top: 1px solid var(--border); }
.pb-stage-audio .pb-player-bar { border-top: 0; }
.pb-zoom-bar { display: flex; flex-wrap: wrap; gap: var(--space-1); padding: var(--space-2) var(--space-3); border-bottom: 1px solid var(--border); }
.pb-zoom { overflow: auto; max-height: min(72dvh, 760px); background: repeating-conic-gradient(var(--surface-2) 0% 25%, var(--card) 0% 50%) 0 0 / 16px 16px; }
.pb-zoom-img { display: block; max-width: none; width: 100%; height: auto; }
.pb-zoom[data-zoom="150"] .pb-zoom-img { width: 150%; }
.pb-zoom[data-zoom="200"] .pb-zoom-img { width: 200%; }
.pb-zoom[data-zoom="300"] .pb-zoom-img { width: 300%; }
.pb-site-frame { display: block; width: 100%; height: min(68dvh, 640px); min-height: 240px; border: 0; background: #fff; }
.pb-site-fallback { display: grid; gap: var(--space-2); justify-items: center; padding: var(--space-3); color: var(--muted-foreground); }
.pb-site-empty { padding: var(--space-8) var(--space-4); text-align: center; }
.pb-site-shot { display: block; width: 100%; height: auto; border-radius: var(--radius); border: 1px solid var(--border); }
.pb-site-note { margin: 0; font-size: var(--text-13); text-align: center; }
.pb-stage-file { justify-items: center; padding: var(--space-6) var(--space-4); text-align: center; }
.pb-stage-file p { margin: 0; }
.pb-stage-name { max-width: 100%; overflow-wrap: anywhere; font-weight: 600; }
.pb-tree { width: 100%; max-width: 420px; margin: var(--space-2) 0 0; padding: var(--space-3); list-style: none; text-align: left; border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); font-size: 12px; line-height: 1.7; }
.pb-tree-row { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; padding-left: calc(var(--depth, 0) * 14px); }
.pb-tree-row[data-depth="1"] { --depth: 1; } .pb-tree-row[data-depth="2"] { --depth: 2; } .pb-tree-row[data-depth="3"] { --depth: 3; } .pb-tree-row[data-depth="4"] { --depth: 4; }
.pb-inspector { display: grid; gap: var(--space-4); min-width: 0; padding: var(--space-4); border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--card); box-shadow: var(--shadow-card); }
.pb-insp-body { display: grid; gap: var(--space-4); min-width: 0; }
.pb-inspector .pb-tabs-panel, .pb-inspector [role="tabpanel"] { display: grid; gap: var(--space-4); min-width: 0; padding-top: var(--space-4); }
.pb-insp-section { display: grid; gap: var(--space-2); min-width: 0; }
.pb-insp-section > h2 { margin: 0; color: var(--muted-foreground); font-size: var(--text-12); font-weight: 600; letter-spacing: 0.02em; text-transform: uppercase; }
.pb-insp-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
.pb-insp-actions .pb-button { flex: 1 1 120px; }
.pb-insp-copy { align-items: flex-start; }
.pb-copy-text { flex: 1; min-width: 0; padding: 9px var(--space-3); border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); color: var(--muted-foreground); font-size: var(--text-13); line-height: 1.45; white-space: pre-wrap; overflow-wrap: anywhere; user-select: all; }
.pb-copy-text.pb-mono { font-family: var(--font-mono); }
.pb-insp-copy .pb-button { min-height: 44px; }
.pb-summary-text { margin: 0; font-size: var(--text-13); line-height: 1.55; overflow-wrap: anywhere; }
.pb-insp-meta { grid-template-columns: max-content minmax(0, 1fr); }
.pb-insp-meta-row { display: contents; }
.pb-mono-ish { font-variant-numeric: tabular-nums; }
.pb-files { display: grid; margin: 0; padding: 0; list-style: none; border: 1px solid var(--border); border-radius: var(--radius); overflow: hidden; }
.pb-files-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: var(--space-3); align-items: center; min-height: 32px; padding: 0 var(--space-3); font-size: var(--text-12); border-bottom: 1px solid var(--border); }
.pb-files-row:last-child { border-bottom: 0; }
.pb-files-path { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pb-files-pager { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); font-size: var(--text-12); }
.pb-pipeline { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); }
.pb-insp-state { display: flex; gap: var(--space-2); padding-top: var(--space-3); border-top: 1px solid var(--border); }
.pb-transcript { margin: 0; max-height: 420px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; font-family: var(--font-mono); font-size: var(--text-12); line-height: 1.6; }
@media (max-width: 767px) {
  .pb-viewer-head { grid-template-columns: minmax(0, 1fr); }
  .pb-viewer-pager { grid-column: 1; grid-row: auto; }
  .pb-pager-link { flex: 1; justify-content: center; }
  .pb-viewer-title h1 { font-size: var(--text-20); line-height: 28px; }
  .pb-inspector { padding: var(--space-3); }
  .pb-player { max-height: 60dvh; }
}
@media (max-height: 420px) and (orientation: landscape) {
  .pb-viewer-head { grid-template-columns: minmax(0, 1fr) auto; }
  .pb-viewer-pager { grid-column: 2; grid-row: 1 / 3; }
  .pb-viewer-title h1 { font-size: var(--text-16); line-height: 24px; }
  .pb-player, .pb-zoom, .pb-site-frame { max-height: 80dvh; }
  .pb-site-frame { height: 72dvh; }
  /* A longer link (a five digit port, a 12 character ref) still fits whole on the folded phone. */
  .pb-copy-url { font-size: var(--text-13); }
}
/* The pressed segment shows on the thumb: five Sort segments have no room for a check as well. */
.pb-display-panel .pb-segmented .pb-icon { display: none; }
`;
