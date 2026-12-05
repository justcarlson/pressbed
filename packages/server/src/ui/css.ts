/**
 * Styles for the management pages: the account menu, the dashboard toolbar, rows and favorites, the
 * bulk bar, the command palette, the auth cards, the draft page, the share panel and connect. They extend `DESIGN_SYSTEM_CSS` and only use
 * its tokens, so both themes work without a second set of colors.
 */

export const MANAGEMENT_CSS = `
:root { --sticky-top: calc(var(--header-h) + 41px); }
.pb-kbd-mac { display: none; }
:root[data-platform="mac"] .pb-kbd-mac { display: inline-flex; }
:root[data-platform="mac"] .pb-kbd-pc { display: none; }

/* Header: account menu, no permanent theme/sign-out/connect buttons */
.pb-header-actions { flex: none; }
.pb-account-trigger { gap: var(--space-2); padding: 0 var(--space-2) 0 var(--space-1); height: var(--control-md); }
.pb-account-label { max-width: 140px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
@media (max-width: 767px) {
  .pb-account-trigger { padding: 0; width: var(--control-md); border-color: transparent; background: transparent; }
  .pb-account-label, .pb-account-trigger > .pb-icon { display: none; }
}
.pb-account-panel { display: grid; gap: var(--space-3); min-width: 248px; }
.pb-account-who { display: grid; gap: 2px; min-width: 0; }
.pb-account-who strong { overflow: hidden; text-overflow: ellipsis; font-weight: 600; }
.pb-account-who span { color: var(--muted-foreground); font-size: var(--text-12); overflow-wrap: anywhere; }
.pb-account-section { display: grid; gap: var(--space-1); padding-top: var(--space-3); border-top: 1px solid var(--border); }
.pb-account-section > .pb-account-heading { color: var(--muted-foreground); font-size: var(--text-12); font-weight: 500; }
.pb-segmented { display: grid; grid-template-columns: repeat(3, 1fr); gap: 2px; padding: 2px; border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); }
.pb-segmented .pb-button { border-color: transparent; background: transparent; height: var(--control-sm); }
.pb-segmented .pb-button[aria-pressed="true"] { background: var(--card); border-color: var(--border-strong); }
.pb-link-row { display: flex; align-items: center; gap: var(--space-2); min-height: var(--control-md); padding: 0 var(--space-2); margin: 0 calc(var(--space-2) * -1); border-radius: var(--radius-sm); color: var(--foreground); text-decoration: none; font-size: var(--text-13); background: none; border: 0; width: calc(100% + var(--space-4)); font-family: inherit; cursor: pointer; text-align: left; }
.pb-link-row:hover { background: var(--surface-2); }
.pb-signout-form { margin: 0; }

/* Page head and toolbar */
.pb-page-head { display: flex; align-items: baseline; gap: var(--space-2); margin: 0 0 var(--space-4); }
.pb-page-head h1 { margin: 0; font-size: var(--text-24); line-height: 32px; font-weight: 600; letter-spacing: -0.01em; }
.pb-count { color: var(--muted-foreground); font-size: var(--text-14); font-variant-numeric: tabular-nums; }
.pb-page-sub { margin: 0 0 var(--space-4); color: var(--muted-foreground); }
.pb-toolbar { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); min-height: 36px; margin-bottom: var(--space-3); }
.pb-view-tabs { display: flex; gap: var(--space-1); min-width: 0; overflow-x: auto; scrollbar-width: none; }
.pb-view-tab {
  display: inline-flex; align-items: center; gap: 6px; height: 36px; padding: 0 var(--space-3);
  border-radius: var(--radius-sm); color: var(--muted-foreground); text-decoration: none;
  font-size: var(--text-13); font-weight: 500; white-space: nowrap;
  transition: background var(--fast) var(--ease), color var(--fast) var(--ease);
}
.pb-view-tab:hover { color: var(--foreground); background: var(--surface-2); }
.pb-view-tab[aria-current="page"] { color: var(--foreground); background: var(--surface-2); }
.pb-view-tab .pb-tabular { font-size: var(--text-12); color: var(--muted-foreground); }
.pb-toolbar-right { display: flex; align-items: center; gap: var(--space-2); flex: none; }
.pb-search { position: relative; width: 240px; }
.pb-search .pb-input { height: 36px; padding-left: 32px; padding-right: 36px; }
.pb-search > .pb-icon { position: absolute; left: 10px; top: 10px; color: var(--muted-foreground); pointer-events: none; }
.pb-search > .pb-kbd { position: absolute; right: 8px; top: 8px; }
.pb-toolbar .pb-button { height: 36px; }
.pb-toolbar .pb-popover-root .pb-button { gap: 6px; }
.pb-filter-panel, .pb-display-panel { display: grid; gap: var(--space-3); min-width: 260px; }
.pb-field { display: grid; gap: var(--space-1); }
.pb-field > .pb-field-label { color: var(--muted-foreground); font-size: var(--text-12); font-weight: 500; }
.pb-choice-row { display: flex; flex-wrap: wrap; gap: var(--space-1); }
.pb-choice { height: var(--control-sm); padding: 0 var(--space-2); font-size: var(--text-12); }
.pb-choice[aria-pressed="true"] { background: var(--primary); color: var(--primary-foreground); border-color: var(--primary); }
.pb-chips { display: flex; flex-wrap: wrap; gap: var(--space-2); margin-bottom: var(--space-3); }
.pb-chip { display: inline-flex; align-items: center; gap: var(--space-1); height: 24px; padding: 0 var(--space-1) 0 var(--space-2); border: 1px solid var(--border-strong); border-radius: 999px; background: var(--surface-2); font-size: var(--text-12); }
.pb-chip button { display: inline-grid; place-items: center; width: 18px; height: 18px; padding: 0; border: 0; border-radius: 999px; background: none; color: var(--muted-foreground); cursor: pointer; }
.pb-chip button:hover { color: var(--foreground); background: var(--border); }

/* Favorites */
.pb-fav { margin-bottom: var(--space-4); }
.pb-fav-head { display: flex; align-items: center; gap: var(--space-2); margin-bottom: var(--space-2); }
.pb-fav-head .pb-button { padding: 0 var(--space-2) 0 var(--space-1); height: 28px; font-weight: 600; }
.pb-fav-grid { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: var(--space-3); }
.pb-fav-card {
  position: relative; display: grid; gap: var(--space-1); min-width: 0; padding: var(--space-3);
  background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-lg);
  box-shadow: var(--shadow-card); transition: border-color var(--fast) var(--ease), background var(--fast) var(--ease);
}
.pb-fav-card:hover { border-color: var(--border-strong); background: var(--surface-2); }
.pb-fav-card:focus-within { border-color: var(--ring); }
.pb-fav-top { display: flex; align-items: center; gap: var(--space-2); min-width: 0; }
.pb-fav-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; font-size: var(--text-14); color: var(--foreground); text-decoration: none; }
.pb-fav-title::after { content: ""; position: absolute; inset: 0; border-radius: inherit; }
.pb-fav-meta { display: flex; align-items: center; gap: var(--space-2); min-width: 0; color: var(--muted-foreground); font-size: var(--text-12); }
.pb-fav-card .pb-star { position: relative; z-index: 1; }
.pb-fav-summary { display: none; align-items: center; gap: var(--space-2); width: 100%; height: 36px; padding: 0 var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--card); color: var(--foreground); font: 500 var(--text-13)/1 var(--font-sans); text-decoration: none; }
.pb-fav-summary .pb-tabular { color: var(--muted-foreground); margin-left: auto; }

/* Rows */
.pb-list { display: block; }
.pb-group-head {
  position: sticky; top: var(--sticky-top); z-index: 5; display: flex; align-items: center; gap: var(--space-2);
  height: 32px; padding: 0 var(--space-2); background: var(--background); border-bottom: 1px solid var(--border);
  color: var(--muted-foreground); font-size: var(--text-12); font-weight: 600; letter-spacing: 0.02em;
}
.pb-group-head .pb-tabular { font-weight: 400; }
.pb-row {
  position: relative; display: grid; align-items: center; height: 44px; padding: 0 var(--space-2);
  grid-template-columns: 32px 28px minmax(240px, 1fr) 210px 96px 44px 56px 84px;
  border-bottom: 1px solid var(--border); transition: background var(--fast) var(--ease);
}
.pb-row:hover, .pb-row:focus-within { background: var(--surface-2); }
.pb-row[data-cursor] { background: var(--surface-2); box-shadow: inset 2px 0 0 var(--accent); }
.pb-row[data-selected] { background: color-mix(in srgb, var(--accent) 10%, transparent); }
.pb-row[data-archived] .pb-row-title { color: var(--muted-foreground); }
.pb-row .pb-checkbox-label { justify-content: center; }
.pb-row-select { display: grid; place-items: center; opacity: 0; }
.pb-row:hover .pb-row-select, .pb-row:focus-within .pb-row-select, .pb-row[data-selected] .pb-row-select, .pb-list[data-selecting] .pb-row-select { opacity: 1; }
.pb-star { display: inline-grid; place-items: center; width: 28px; height: 28px; padding: 0; border: 0; border-radius: var(--radius-sm); background: none; color: var(--muted-foreground); cursor: pointer; }
.pb-star:hover { color: var(--foreground); background: var(--border); }
.pb-star[aria-pressed="true"] { color: var(--warning); }
.pb-row-main { min-width: 0; display: flex; align-items: baseline; gap: var(--space-2); padding-right: var(--space-3); }
.pb-row-title { flex: none; max-width: 60%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; color: var(--foreground); text-decoration: none; }
.pb-row-title::after { content: ""; position: absolute; inset: 0; z-index: 0; }
.pb-row-desc { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--muted-foreground); font-size: var(--text-13); }
.pb-row-desc mark { background: color-mix(in srgb, var(--warning) 30%, transparent); color: inherit; border-radius: 2px; }
.pb-row-meta { display: contents; }
.pb-row-tags { display: flex; align-items: center; gap: var(--space-1); min-width: 0; overflow: hidden; }
.pb-tag { display: inline-block; max-width: 96px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; height: 20px; line-height: 18px; padding: 0 var(--space-2); border: 1px solid var(--border); border-radius: 999px; background: var(--surface-2); color: var(--muted-foreground); font-size: var(--text-12); }
.pb-more-n { display: none; }
.pb-row-access { display: flex; align-items: center; gap: var(--space-1); min-width: 0; }
.pb-row-version, .pb-row-age { color: var(--muted-foreground); font-size: var(--text-12); font-variant-numeric: tabular-nums; }
.pb-row-age { text-align: right; }
.pb-row-actions { position: relative; z-index: 1; display: flex; align-items: center; justify-content: flex-end; gap: var(--space-1); opacity: 0; }
.pb-row:hover .pb-row-actions, .pb-row:focus-within .pb-row-actions, .pb-row[data-selected] .pb-row-actions, .pb-row[data-cursor] .pb-row-actions { opacity: 1; }
.pb-row .pb-star, .pb-row-select { position: relative; z-index: 1; }
@media (hover: none) {
  .pb-row-select, .pb-row-actions { opacity: 1; }
}
.pb-row-actions .pb-button { height: 28px; }
.pb-row-actions .pb-icon-button { width: 28px; }

/* Tablet: one tag, icon-only access */
@media (max-width: 1024px) {
  .pb-row { grid-template-columns: 32px 28px minmax(160px, 1fr) 132px 32px 40px 48px 84px; }
  .pb-tag-2, .pb-more-d { display: none; }
  .pb-more-n { display: inline-block; }
  .pb-row-access .pb-access-text { display: none; }
  .pb-search { width: 200px; }
}

/* Mobile and the folded phone: a two-line touch row */
@media (max-width: 767px) {
  .pb-toolbar { flex-wrap: wrap; align-items: stretch; }
  .pb-view-tabs {
    flex: 1 1 100%; mask-image: linear-gradient(to right, #000 calc(100% - 28px), transparent);
    -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 28px), transparent);
  }
  .pb-toolbar-right { flex: 1 1 100%; }
  .pb-search { flex: 1; width: auto; }
  .pb-search > .pb-kbd { display: none; }
}
@media (max-width: 560px) {
  .pb-row {
    grid-template-columns: 44px 44px minmax(0, 1fr) 44px; grid-template-rows: auto auto; row-gap: 0;
    height: auto; min-height: 56px; padding: 0 var(--space-1);
  }
  .pb-row > .pb-row-select { grid-area: 1 / 1 / 3 / 2; }
  .pb-row > .pb-star { grid-area: 1 / 2 / 3 / 3; justify-self: center; width: 44px; height: 44px; }
  .pb-row > .pb-row-main { grid-area: 1 / 3; padding: var(--space-2) 0 0; }
  .pb-row > .pb-row-meta { grid-area: 2 / 3; display: flex; align-items: center; gap: var(--space-2); padding-bottom: var(--space-2); min-width: 0; }
  .pb-row > .pb-row-actions { grid-area: 1 / 4 / 3 / 5; justify-content: center; }
  .pb-row-actions .pb-button:not(.pb-icon-button) { display: none; }
  .pb-row-actions .pb-icon-button { width: 44px; height: 44px; }
  .pb-row-desc { display: none; }
  .pb-row-title { max-width: 100%; }
  .pb-row-tags { flex: 1; }
  .pb-row-age { margin-left: auto; }
  .pb-group-head { padding: 0 var(--space-3); }
  .pb-fav-wide { display: none; }
  .pb-fav-summary { display: flex; }
}
@media (min-width: 561px) and (max-width: 767px) {
  .pb-fav-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (min-width: 768px) and (max-width: 1023px) {
  .pb-fav-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
@media (max-width: 420px) {
  .pb-main { padding-top: var(--space-2); }
  .pb-page-head { margin-bottom: var(--space-1); }
  .pb-page-head h1 { font-size: var(--text-20); line-height: 28px; }
  .pb-toolbar { gap: var(--space-1); margin-bottom: var(--space-1); }
  .pb-subnav a { height: 36px; }
  .pb-fav { margin-bottom: var(--space-1); }
}

/* Short landscape: dense rows, no favorites strip */
@media (max-height: 420px) and (orientation: landscape) {
  :root { --sticky-top: calc(var(--header-h) + 37px); }
  .pb-subnav a { height: 36px; }
  .pb-main { padding-top: var(--space-2); }
  .pb-page-head { margin-bottom: var(--space-1); }
  .pb-page-head h1 { font-size: var(--text-20); line-height: 28px; }
  .pb-fav { display: none; }
  .pb-toolbar { margin-bottom: var(--space-1); }
  .pb-row { height: 44px; min-height: 44px; }
  .pb-row > .pb-row-main { padding: 0; }
  .pb-row > .pb-row-meta { padding: 0; }
}

/* Bulk bar */
.pb-bulk {
  position: fixed; left: 50%; bottom: var(--safe-bottom); z-index: 45; transform: translateX(-50%);
  display: flex; align-items: center; gap: var(--space-2); padding: var(--space-2) var(--space-3);
  max-width: calc(100vw - 24px); background: var(--card); border: 1px solid var(--border-strong);
  border-radius: var(--radius-lg); box-shadow: var(--shadow-overlay);
}
.pb-bulk-count { font-weight: 600; font-size: var(--text-13); font-variant-numeric: tabular-nums; padding-right: var(--space-2); white-space: nowrap; }

/* Empty states and notices */
.pb-notice { display: flex; align-items: center; gap: var(--space-2); margin-bottom: var(--space-3); padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); color: var(--muted-foreground); font-size: var(--text-13); }
.pb-notice[role="alert"] { color: var(--destructive); border-color: var(--destructive); }
.pb-list[aria-busy="true"] { opacity: 0.6; transition: opacity var(--fast) var(--ease); }

/* Command palette */
.pb-palette-viewport { align-items: start; padding: 15vh var(--space-4) var(--space-4); }
.pb-palette { width: min(100%, 600px); padding: 0; overflow: hidden; display: grid; grid-template-rows: auto minmax(0, 1fr) auto; max-height: min(70dvh, 560px); }
.pb-palette-body { display: grid; grid-template-rows: auto minmax(0, 1fr) auto; min-height: 0; max-height: inherit; height: 100%; }
.pb-palette-title { position: absolute; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip: rect(0 0 0 0); }
.pb-palette-input { display: flex; align-items: center; gap: var(--space-3); height: 48px; padding: 0 var(--space-4); border-bottom: 1px solid var(--border); }
.pb-palette-input .pb-input { height: 46px; border: 0; background: none; padding: 0; font-size: var(--text-16); outline: none; }
.pb-palette-input .pb-input:focus-visible { outline: none; }
.pb-palette-input > .pb-icon { color: var(--muted-foreground); }
.pb-palette-list { overflow-y: auto; padding: var(--space-2); min-height: 0; }
.pb-palette-group-label { padding: var(--space-2) var(--space-2) var(--space-1); color: var(--muted-foreground); font-size: var(--text-12); font-weight: 600; }
.pb-palette-item { display: flex; align-items: center; gap: var(--space-3); min-height: 40px; padding: 0 var(--space-2); border-radius: var(--radius-sm); cursor: pointer; font-size: var(--text-14); }
.pb-palette-item[data-highlighted] { background: var(--surface-2); }
.pb-palette-item > .pb-icon { color: var(--muted-foreground); }
.pb-palette-item .pb-palette-label { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.pb-palette-item .pb-palette-hint { color: var(--muted-foreground); font-size: var(--text-12); white-space: nowrap; }
.pb-palette-empty { padding: var(--space-6) var(--space-4); text-align: center; color: var(--muted-foreground); }
.pb-palette-foot { display: flex; align-items: center; gap: var(--space-4); height: 40px; padding: 0 var(--space-4); border-top: 1px solid var(--border); color: var(--muted-foreground); font-size: var(--text-12); }
.pb-palette-foot span { display: inline-flex; align-items: center; gap: var(--space-1); }
@media (max-width: 767px) {
  .pb-palette-viewport { padding: 0; }
  .pb-palette { width: 100%; height: 100dvh; max-height: none; border-radius: 0; border: 0; }
  .pb-palette-foot { display: none; }
}

/* Auth and CLI cards */
.pb-page-narrow { max-width: 720px; margin: 0 auto; }
.pb-card-pad { padding: var(--space-6); }
.pb-card-pad h2 { margin: 0 0 var(--space-1); font-size: var(--text-16); font-weight: 600; }
.pb-card-pad > p { margin: 0 0 var(--space-4); color: var(--muted-foreground); }
.pb-stack { display: grid; gap: var(--space-4); }
.pb-form-row { display: flex; gap: var(--space-2); align-items: stretch; flex-wrap: wrap; }
.pb-form-row .pb-input { flex: 1 1 200px; width: auto; }
.pb-dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--space-2) var(--space-4); margin: 0; }
.pb-dl dt { color: var(--muted-foreground); }
.pb-dl dd { margin: 0; overflow-wrap: anywhere; }
.pb-user-code { font: 600 28px/1.2 var(--font-mono); font-variant-numeric: tabular-nums; letter-spacing: 0.08em; margin: var(--space-2) 0; }
.pb-confirm { display: flex; align-items: flex-start; gap: var(--space-2); padding: var(--space-3); border: 1px solid var(--border-strong); border-radius: var(--radius); }
.pb-confirm input { margin-top: 3px; accent-color: var(--primary); width: 16px; height: 16px; }
.pb-actions { display: flex; gap: var(--space-2); flex-wrap: wrap; }
.pb-actions form { margin: 0; }
.pb-key-value { font: var(--text-14)/1.4 var(--font-mono); }
.pb-auth-page { min-height: 100dvh; display: grid; place-items: center; padding: var(--space-4); }
.pb-auth-card { width: min(100%, 380px); padding: var(--space-6); display: grid; gap: var(--space-4); }
.pb-auth-card-wide { width: min(100%, 460px); }
.pb-auth-head { display: grid; justify-items: start; gap: var(--space-2); }
.pb-auth-head .pb-mark-svg { width: 32px; height: 32px; }
.pb-auth-head h1 { margin: 0; font-size: var(--text-20); line-height: 28px; font-weight: 600; }
.pb-auth-head p { margin: 0; color: var(--muted-foreground); }
.pb-auth-card form { display: grid; gap: var(--space-2); margin: 0; }
.pb-auth-card label { font-size: var(--text-13); font-weight: 500; }
.pb-auth-card .pb-button { width: 100%; height: var(--control-lg); text-decoration: none; }
.pb-auth-divider { display: flex; align-items: center; gap: var(--space-3); color: var(--muted-foreground); font-size: var(--text-12); }
.pb-auth-divider::before, .pb-auth-divider::after { content: ""; flex: 1; height: 1px; background: var(--border); }
.pb-auth-note { margin: 0; color: var(--muted-foreground); font-size: var(--text-12); }
@media (max-height: 420px) and (orientation: landscape) {
  .pb-auth-page { place-items: start center; overflow: auto; }
}

/* Draft page: 8 + 4 columns; on a tablet the rail goes under the title; a phone gets a bottom bar. */
.pb-detail { display: grid; gap: var(--space-4); }
.pb-detail > .pb-notice { margin: 0; }
.pb-detail-head { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: var(--space-2) var(--space-4); }
.pb-detail-title { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); min-width: 0; }
.pb-detail-title h1 { margin: 0; font-size: var(--text-24); line-height: 32px; font-weight: 600; letter-spacing: -0.01em; overflow-wrap: anywhere; }
.pb-detail-actions { display: flex; align-items: center; gap: var(--space-2); }
.pb-detail-actions .pb-button { text-decoration: none; }
.pb-detail-sub { grid-column: 1 / -1; margin: 0; color: var(--muted-foreground); }
.pb-detail-head > .pb-notice { grid-column: 1 / -1; margin: 0; }
.pb-detail-grid { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: var(--space-4); align-items: start; }
.pb-detail-main { grid-column: span 8; display: grid; gap: var(--space-4); min-width: 0; }
.pb-detail-rail { grid-column: span 4; display: grid; gap: var(--space-4); min-width: 0; }
.pb-detail-bar { display: none; }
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
.pb-copy-url { flex: 1; min-width: 0; font-family: var(--font-mono); font-size: var(--text-13); color: var(--muted-foreground); }
.pb-copy-bar .pb-button { flex: none; }
.pb-num { text-align: right; font-variant-numeric: tabular-nums; }
.pb-version-table td { vertical-align: middle; }
.pb-version-table td:first-child { white-space: nowrap; }
.pb-version-num { font-weight: 600; margin-right: var(--space-2); }
.pb-version-table code { font: var(--text-12) var(--font-mono); color: var(--muted-foreground); margin-left: var(--space-1); }
.pb-version-actions { display: flex; justify-content: flex-end; align-items: center; gap: var(--space-1) var(--space-3); flex-wrap: wrap; }
.pb-link { color: var(--foreground); text-decoration: underline; text-underline-offset: 3px; text-decoration-color: var(--border-strong); }
.pb-link:hover { text-decoration-color: currentColor; }
.pb-touch { display: inline-flex; align-items: center; min-height: 32px; }
.pb-danger { border-color: color-mix(in oklab, var(--destructive) 40%, var(--border)); }
.pb-danger h2 { margin-bottom: var(--space-3); }
.pb-danger-row { display: flex; align-items: center; justify-content: space-between; gap: var(--space-4); }
.pb-danger-row p { margin: var(--space-1) 0 0; }
.pb-danger-row .pb-button { flex: none; }
.pb-delete-scope { display: grid; gap: var(--space-1); margin-bottom: var(--space-4); }
.pb-delete-url { font-size: var(--text-12); overflow-wrap: anywhere; }
.pb-tag-list { display: flex; flex-wrap: wrap; gap: var(--space-1); margin: 0; padding: 0; list-style: none; }
.pb-tag-chip { display: inline-flex; align-items: center; gap: 2px; height: 28px; padding: 0 2px 0 var(--space-2); border: 1px solid var(--border); border-radius: 999px; background: var(--surface-2); font-size: var(--text-12); }
.pb-tag-remove { display: inline-grid; place-items: center; width: 24px; height: 24px; border: 0; border-radius: 999px; background: none; color: var(--muted-foreground); font: inherit; font-size: var(--text-14); cursor: pointer; }
.pb-tag-remove:hover { background: var(--muted); color: var(--foreground); }
.pb-tag-form { display: flex; gap: var(--space-2); margin: 0; }
.pb-tag-form .pb-input { flex: 1; min-width: 0; }
.pb-meta { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--space-2) var(--space-3); margin: 0; font-size: var(--text-13); }
.pb-meta dt { color: var(--muted-foreground); }
.pb-meta dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.pb-meta-url { display: flex; align-items: center; gap: var(--space-1); }
.pb-meta-url .pb-icon-button { flex: none; }
.pb-truncate { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
.pb-audit { font-size: var(--text-13); }
@media (max-width: 1023px) and (min-width: 768px) {
  .pb-detail-main, .pb-detail-rail { grid-column: 1 / -1; }
  .pb-detail-rail { order: -1; grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .pb-detail-rail > .pb-rail-card:last-child:nth-child(odd) { grid-column: 1 / -1; }
}
@media (max-width: 767px) {
  .pb-detail { padding-bottom: calc(72px + var(--safe-bottom, 0px)); }
  .pb-detail-head { grid-template-columns: minmax(0, 1fr); }
  .pb-detail-actions { display: none; }
  .pb-detail-main, .pb-detail-rail { grid-column: 1 / -1; }
  .pb-summary-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .pb-danger-row { flex-direction: column; align-items: stretch; }
  .pb-detail-bar {
    display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) 44px; gap: var(--space-2);
    position: fixed; left: 0; right: 0; bottom: 0; z-index: 20;
    padding: var(--space-2) var(--gutter) calc(var(--space-2) + var(--safe-bottom, 0px));
    background: var(--card); border-top: 1px solid var(--border); box-shadow: var(--shadow-overlay);
  }
  .pb-detail-bar .pb-button { height: 44px; text-decoration: none; justify-content: center; }
  .pb-detail-bar .pb-icon-button { width: 44px; }
  /* The version table becomes one card per version. */
  .pb-version-table thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
  .pb-version-table, .pb-version-table tbody, .pb-version-table tr, .pb-version-table td { display: block; }
  .pb-version-table tr { padding: var(--space-3); border-bottom: 1px solid var(--border); }
  .pb-version-table tr:last-child { border-bottom: 0; }
  .pb-version-table td { display: grid; grid-template-columns: 88px minmax(0, 1fr); gap: var(--space-2); padding: var(--space-1) 0; border: 0; text-align: left; }
  .pb-version-table td::before { content: attr(data-label); color: var(--muted-foreground); font-size: var(--text-12); }
  .pb-version-table td.pb-version-cell-actions::before { content: none; }
  .pb-version-table td.pb-version-cell-actions { display: block; }
  .pb-version-actions { justify-content: flex-start; }
  .pb-version-actions > * { min-height: 44px; min-width: 44px; }
}

/* Share panel: one view in the dialog and on the standalone page. */
.pb-share-page { display: grid; justify-items: center; gap: var(--space-3); }
.pb-share-page > .pb-notice { width: min(100%, 520px); margin: 0; }
.pb-share-card.pb-dialog { width: min(100%, 520px); max-height: none; overflow: visible; box-shadow: var(--shadow-card); border: 1px solid var(--border); }
.pb-share-panel { display: grid; gap: var(--space-5); min-width: 0; }
.pb-share-col { display: grid; gap: var(--space-3); align-content: start; min-width: 0; }
.pb-share-invite { display: grid; grid-template-columns: minmax(0, 1fr) auto auto; gap: var(--space-2); margin: 0; }
.pb-share-heading, .pb-share-access h3 { margin: 0; font-size: var(--text-13); font-weight: 600; }
.pb-share-empty { margin: 0; }
.pb-share-people { display: grid; margin: 0; padding: 0; list-style: none; }
.pb-share-person { display: grid; grid-template-columns: 32px minmax(0, 1fr) auto auto; align-items: center; gap: var(--space-2) var(--space-3); min-height: 48px; }
.pb-share-who { display: grid; min-width: 0; }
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
  .pb-share-card.pb-dialog { width: 100%; padding: var(--space-4); }
  .pb-share-invite { grid-template-columns: minmax(0, 1fr) auto; }
  .pb-share-invite > :first-child { grid-column: 1 / -1; }
  .pb-share-footer { flex-wrap: wrap; }
}
@media (max-height: 420px) and (orientation: landscape) {
  .pb-share-card.pb-dialog { width: min(100%, 880px); }
  .pb-share-panel { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-4); }
  .pb-share-dialog.pb-dialog { width: min(100%, 880px); }
}

/* Connect: 8 + 4 columns, one column on a phone, two on a short landscape screen. */
.pb-connect { display: grid; gap: var(--space-2); }
.pb-connect .pb-page-head { display: grid; gap: var(--space-1); }
.pb-connect .pb-page-head p { margin: 0; }
.pb-connect-grid { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: var(--space-4); align-items: start; }
.pb-connect-main { grid-column: span 8; display: grid; gap: var(--space-4); min-width: 0; }
.pb-connect-aside { grid-column: span 4; display: grid; gap: var(--space-4); min-width: 0; }
.pb-connect-card { display: grid; gap: var(--space-3); min-width: 0; }
.pb-connect-card > *, .pb-connect-alt > *, .pb-rail-card > *, .pb-summary > * { min-width: 0; }
.pb-connect-card > p { margin: 0; }
.pb-connect-card .pb-notice { display: grid; gap: var(--space-1); margin: 0; }
.pb-connect-card .pb-notice p { margin: 0; }
.pb-connect-form { margin: 0; }
.pb-connect-alt { display: grid; gap: var(--space-2); }
.pb-connect-alt p { margin: 0; }
.pb-connect-timer { margin: 0; }
.pb-stepper { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--space-2); margin: 0; padding: 0; list-style: none; counter-reset: none; }
.pb-step { display: flex; align-items: center; gap: var(--space-2); padding: var(--space-2) var(--space-3); border: 1px solid var(--border); border-radius: var(--radius); background: var(--surface-2); font-size: var(--text-13); min-width: 0; }
.pb-step-num { display: inline-grid; place-items: center; flex: none; width: 24px; height: 24px; border-radius: 999px; background: var(--primary); color: var(--primary-foreground); font-size: var(--text-12); font-weight: 600; }
.pb-step-text { min-width: 0; }
.pb-identity { display: flex; align-items: center; gap: var(--space-3); min-width: 0; }
.pb-identity-text { display: grid; gap: 2px; min-width: 0; }
.pb-identity-name { font-weight: 600; overflow-wrap: anywhere; }
.pb-identity-ws { display: flex; align-items: center; gap: var(--space-1); flex-wrap: wrap; color: var(--muted-foreground); font-size: var(--text-13); }
@media (max-width: 1023px) {
  .pb-stepper { grid-template-columns: minmax(0, 1fr); }
}
@media (max-width: 767px) {
  .pb-connect-main, .pb-connect-aside { grid-column: 1 / -1; }
}
@media (max-height: 420px) and (orientation: landscape) {
  .pb-connect-main { grid-column: span 7; }
  .pb-connect-aside { grid-column: span 5; }
}

/* Touch: every control on a phone or a coarse pointer is at least 44px. */
@media (pointer: coarse), (max-width: 767px) {
  .pb-mark { min-width: 44px; min-height: 44px; align-items: center; justify-content: center; }
  .pb-breadcrumb a {
    display: inline-flex; align-items: center; justify-content: center;
    min-width: 44px; min-height: 44px;
  }
  .pb-subnav a, .pb-view-tab { height: 44px; min-width: 44px; justify-content: center; }
  .pb-search .pb-input, .pb-toolbar .pb-button, .pb-fav-summary { height: 44px; }
  .pb-search > .pb-icon { top: 15px; }
  .pb-search > .pb-kbd { top: 12px; }
  .pb-toolbar { min-height: 44px; }
  .pb-row-select .pb-checkbox-label { min-width: 44px; min-height: 44px; justify-content: center; }
  .pb-row-star, .pb-row .pb-star, .pb-fav-card .pb-star { width: 44px; height: 44px; }
  .pb-row-title, .pb-fav-title { display: inline-flex; align-items: center; min-height: 44px; }
  .pb-touch { min-height: 44px; min-width: 44px; justify-content: center; }
  .pb-tag-chip { height: 44px; }
  .pb-tag-remove { width: 44px; height: 44px; }
  .pb-meta-url .pb-icon-button, .pb-detail-title .pb-star { width: 44px; height: 44px; }
  .pb-copy-url, .pb-copy-bar .pb-button, .pb-tag-form .pb-input, .pb-tag-form .pb-button { height: 44px; }
  .pb-share-person { min-height: 56px; }
  .pb-share-remove { width: 44px; height: 44px; }
  .pb-detail .pb-button, .pb-connect .pb-button, .pb-share-panel .pb-button, .pb-share-page .pb-button { min-height: 44px; }
  .pb-share-panel .pb-icon-button { min-width: 44px; }
}
@media (max-width: 560px) {
  /* No row checkboxes on a phone: the star and the title take their column. */
  .pb-row { grid-template-columns: 44px minmax(0, 1fr) 44px; }
  .pb-row > .pb-row-select { display: none; }
  .pb-row > .pb-star, .pb-row > .pb-star-slot { grid-area: 1 / 1 / 3 / 2; }
  .pb-row > .pb-row-main { grid-area: 1 / 2; padding: 0; }
  .pb-row > .pb-row-meta {
    grid-area: 2 / 2; display: grid; grid-template-columns: minmax(0, 1fr) auto 32px 56px;
    margin-top: -6px;
  }
  .pb-row > .pb-row-actions { grid-area: 1 / 3 / 3 / 4; }
  .pb-row-title { display: flex; }
  .pb-row-age { margin-left: 0; }
}
`;
