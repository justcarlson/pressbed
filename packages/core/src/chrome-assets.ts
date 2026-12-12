// Pressbed reader top bar assets.

/**
 * The brand mark rendered inside the closed `<tailplan-bar>` shadow root. The letter is cut out
 * with `--cut`, a solid tone close to the page, so it stays crisp on the translucent glass pill.
 */
export const CHROME_MARK_SVG =
  '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false"><path d="M6 2h12a4 4 0 0 1 4 4v12a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V6a4 4 0 0 1 4-4z" fill="currentColor"/><path d="M9.5 17.5v-11h3.75a3.25 3.25 0 0 1 0 6.5H9.5" fill="none" stroke="var(--cut, var(--bg))" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/**
 * The shadow-root style of the reader top bar: a floating glass pill pinned to the top.
 *
 * The host inherits the page's `color-scheme`, and the tokens use `light-dark()`. A light page
 * (or one with no `color-scheme`) gets the cool light glass even when the OS is dark; a dark page
 * gets the dark glass even when the OS is light; a page that declares both follows the OS.
 *
 * A top scroll-edge scrim (`:host::before` solid + `:host::after` fade) in `var(--background)`
 * stops scrolled content from peeking above the floating pill or blurring behind iOS Safari's
 * status bar on themed pages, and stays transparent when `--background` is unset so raw HTML
 * drafts never get a mismatched band. Browser views keep a fixed `8px` top offset so Safari's
 * collapsed-toolbar and Hide Toolbar `safe-area-inset-top` values (9–33px below an already-inset
 * webview) never add dead space or reflow the document mid-scroll; standalone Home Screen web apps
 * add `env(safe-area-inset-top, 0px)` under `@media (display-mode: standalone)`.
 *
 * It has no scroll-driven animation and no root scroll-state query, so scrolling never clips the
 * bar or stutters.
 */
export const CHROME_BAR_CSS = [
  ":host{all:initial!important;color-scheme:inherit!important;--tp-top:8px;--tp-page-bg:var(--background,transparent);display:block!important;position:fixed!important;top:0!important;left:0!important;right:0!important;width:auto!important;max-width:none!important;margin:0!important;padding:0!important;box-sizing:border-box!important;z-index:2147483000!important;container:tp-bar/inline-size!important;float:none!important;transform:none!important;pointer-events:none!important}",
  "@media (display-mode:standalone){:host{--tp-top:calc(8px + env(safe-area-inset-top,0px))}}",
  "@media print{:host{display:none!important}}",
  "*,*::before,*::after{box-sizing:border-box}",
  ':host::before{content:"";position:fixed;top:0;left:0;right:0;height:calc(var(--tp-top) + 20px);background-color:var(--tp-page-bg);pointer-events:none;z-index:0}',
  ':host::after{content:"";position:fixed;top:calc(var(--tp-top) + 20px);left:0;right:0;height:26px;background:linear-gradient(to bottom,var(--tp-page-bg),transparent);pointer-events:none;z-index:0}',
  ".bar{--bg:light-dark(rgba(255,255,255,.88),rgba(17,17,19,.88));--pop-bg:light-dark(#ffffff,#151518);--fg:light-dark(#09090b,#fafafa);--cut:light-dark(#ffffff,#09090b);--muted:light-dark(#52525b,#a1a1aa);--rule:light-dark(#e4e4e7,rgba(255,255,255,.12));--btn-rule:light-dark(#d4d4d8,rgba(255,255,255,.16));--hover:light-dark(rgba(9,9,11,.05),rgba(255,255,255,.08));--btn:light-dark(#09090b,#fafafa);--btn-fg:light-dark(#fafafa,#09090b);--btn-hover:light-dark(#27272a,#e4e4e7);--ring:light-dark(oklch(0.55 0.19 255),oklch(0.62 0.19 255));--press:light-dark(rgba(9,9,11,.10),rgba(255,255,255,.14));--t:120ms cubic-bezier(0.2,0,0,1);--hi:light-dark(rgba(255,255,255,.9),rgba(255,255,255,.07));--sh1:light-dark(rgba(9,9,11,.14),rgba(0,0,0,.45));--sh2:light-dark(rgba(9,9,11,.06),rgba(0,0,0,.2));position:relative;z-index:1;pointer-events:auto;display:grid;grid-template-columns:1fr auto 1fr;align-items:center;gap:12px;height:44px;padding:0 6px;width:min(1200px,calc(100% - 16px - env(safe-area-inset-left,0px) - env(safe-area-inset-right,0px)));margin:var(--tp-top) auto 0;border:1px solid var(--rule);border-radius:12px;background:var(--bg);-webkit-backdrop-filter:blur(16px) saturate(1.5);backdrop-filter:blur(16px) saturate(1.5);box-shadow:inset 0 1px 0 var(--hi),0 10px 26px -10px var(--sh1),0 1px 2px var(--sh2);color:var(--fg);font:500 14px/20px Geist,'Geist Sans',ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;letter-spacing:0;text-align:left;-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%;text-size-adjust:100%}",
  "@media (prefers-reduced-transparency:reduce){.bar{--bg:var(--pop-bg);-webkit-backdrop-filter:none;backdrop-filter:none}}",
  "@media (prefers-reduced-motion:reduce){.bar{--t:0ms}}",
  "a,button{font:inherit;color:inherit;text-decoration:none;-webkit-tap-highlight-color:transparent;-webkit-user-select:none;user-select:none;touch-action:manipulation;transition:background-color var(--t),border-color var(--t),color var(--t),box-shadow var(--t),transform var(--t)}",
  "a:focus-visible,button:focus-visible{outline:2px solid var(--ring);outline-offset:2px}",
  ".brand{grid-column:1;justify-self:start;display:inline-flex;align-items:center;gap:8px;height:32px;padding:0 10px 0 6px;margin-left:0;border-radius:6px;font-weight:600;white-space:nowrap;flex:0 0 auto}",
  ".brand:active,.btn:active{background:var(--press);transform:translateY(1px)}",
  ".brand svg{display:block;flex:0 0 20px;color:var(--fg)}",
  ".title{grid-column:2;justify-self:center;max-width:100%;min-width:0;display:flex;align-items:center;justify-content:center;gap:8px;color:var(--muted)}",
  ".name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fg)}",
  ".chip{flex:0 0 auto;height:20px;padding:0 6px;border:1px solid var(--rule);border-radius:999px;font:500 12px/18px ui-monospace,'Geist Mono',SFMono-Regular,Menlo,Consolas,monospace;color:var(--muted)}",
  ".spacer{flex:1 1 auto}",
  ".actions{grid-column:3;justify-self:end;display:flex;align-items:center;gap:8px}",
  ".btn{display:inline-flex;align-items:center;justify-content:center;height:32px;padding:0 12px;border:1px solid var(--btn-rule);border-radius:6px;background:transparent;box-shadow:inset 0 1px 0 var(--hi),0 1px 2px var(--sh2);color:var(--fg);cursor:pointer;white-space:nowrap;font-size:14px;line-height:20px;margin:0;appearance:none;-webkit-appearance:none}",
  ".primary{background:var(--btn);border-color:var(--btn);color:var(--btn-fg);box-shadow:inset 0 1px 0 rgba(255,255,255,.2),0 1px 2px var(--sh2)}",
  // Hover lands at once and fades out over `--t`: the transition that runs is the one of the new state.
  // Only the background lands at once, so the press transform still eases. The hover media rule shares
  // the literal of `.primary:active`, so the media query reads as the header of its rule.
  ".primary:active{background:var(--btn-hover);border-color:var(--btn-hover);box-shadow:inset 0 1px 2px var(--sh1)}@media (hover:hover) and (pointer:fine){.brand:hover,.btn:hover{background:var(--hover);transition:background-color 0s,border-color var(--t),color var(--t),box-shadow var(--t),transform var(--t)}.primary:hover{background:var(--btn-hover);border-color:var(--btn-hover)}}",
  // A touch screen or a tablet-width bar: grow each 32px control to a 44px hit area. The pseudo-element
  // stays inside the box horizontally, so it never counts as spilled text. The brand gets `min-width`
  // for its 44px width, even when its label hides on a narrow bar.
  '@media (hover:none),(pointer:coarse),(max-width:1024px){.btn,.brand{position:relative}.brand{min-width:44px;justify-content:center}.brand::after{content:"";position:absolute;inset:-6px 0}.btn::after{content:"";position:absolute;inset:-7px -1px}}',
  "@media (forced-colors:active){.brand,.btn{border:1px solid ButtonText}.primary{border-color:Highlight}a:focus-visible,button:focus-visible{outline-color:Highlight}}",
  "[popover]{position:fixed;inset:auto;top:calc(var(--tp-top) + 52px);right:max(calc(8px + env(safe-area-inset-right,0px)),calc((100% - 1200px) / 2));left:auto;margin:0;width:min(420px,calc(100vw - 16px - env(safe-area-inset-left,0px) - env(safe-area-inset-right,0px)));padding:12px;border:1px solid var(--rule);border-radius:12px;background:var(--pop-bg);color:var(--fg);pointer-events:auto;font-weight:400;font-size:13px;line-height:18px;box-shadow:0 14px 34px -12px var(--sh1),0 1px 2px var(--sh2);max-height:calc(100dvh - var(--tp-top) - 64px - env(safe-area-inset-bottom,0px));overflow-y:auto}",
  "[popover] p{margin:0 0 8px;color:var(--muted)}",
  ".url{display:block;padding:8px;border:1px solid var(--rule);border-radius:6px;overflow-wrap:anywhere;user-select:all;-webkit-user-select:all;font:400 13px/18px ui-monospace,SFMono-Regular,Menlo,monospace}",
  "@container tp-bar (max-width:559.98px){.bar{grid-template-columns:auto 1fr}.actions{grid-column:2}.title{display:none}}",
  "@container tp-bar (max-width:399.98px){.bar{gap:6px}.actions{gap:6px}}",
  "@container tp-bar (max-width:359.98px){.brand span{display:none}.btn{padding:0 10px}}",
].join("");

/** The light-DOM style that keeps room for the floating bar and keeps anchor targets below it. */
export const CHROME_ROOT_CSS =
  "@media screen{:where(html){padding-top:60px!important;scroll-padding-top:60px!important;scroll-padding-bottom:calc(64px + env(safe-area-inset-bottom,0px))!important}}@media screen and (display-mode:standalone){:where(html){padding-top:calc(60px + env(safe-area-inset-top,0px))!important;scroll-padding-top:calc(60px + env(safe-area-inset-top,0px))!important}}";
