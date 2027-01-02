// Pressbed reader top bar and adaptive TOC assets.

/**
 * The brand mark rendered inside the `<tailplan-bar>` shadow root. The letter is cut out
 * with `--cut`, a solid tone close to the page, so it stays crisp on the translucent glass pill.
 */
export const CHROME_MARK_SVG =
  '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false"><path d="M6 2h12a4 4 0 0 1 4 4v12a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V6a4 4 0 0 1 4-4z" fill="currentColor"/><path d="M9.5 17.5v-11h3.75a3.25 3.25 0 0 1 0 6.5H9.5" fill="none" stroke="var(--cut, var(--bg))" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round"/></svg>';

export const TOC_ICON_SVG =
  '<svg viewBox="0 0 16 16" width="15" height="15" aria-hidden="true" focusable="false"><path d="M2.5 4h11M2.5 8h8.5M2.5 12h6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';

export const TOC_DOCK_ICON_SVG =
  '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"><rect x="2" y="2.5" width="12" height="11" rx="2" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M10 2.5v11" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';

export const TOC_CLOSE_ICON_SVG =
  '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" focusable="false"><path d="M4.25 4.25l7.5 7.5M11.75 4.25l-7.5 7.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';

const CHROME_TOKENS_CSS =
  "--bg:light-dark(rgba(255,255,255,.88),rgba(17,17,19,.88));" +
  "--pop-bg:light-dark(#ffffff,#151518);" +
  "--fg:light-dark(#09090b,#fafafa);" +
  "--cut:light-dark(#ffffff,#09090b);" +
  "--muted:light-dark(#52525b,#a1a1aa);" +
  "--rule:light-dark(#e4e4e7,rgba(255,255,255,.12));" +
  "--btn-rule:light-dark(#d4d4d8,rgba(255,255,255,.16));" +
  "--hover:light-dark(rgba(9,9,11,.05),rgba(255,255,255,.08));" +
  "--btn:light-dark(#09090b,#fafafa);" +
  "--btn-fg:light-dark(#fafafa,#09090b);" +
  "--btn-hover:light-dark(#27272a,#e4e4e7);" +
  "--ring:light-dark(oklch(0.55 0.19 255),oklch(0.62 0.19 255));" +
  "--press:light-dark(rgba(9,9,11,.10),rgba(255,255,255,.14));" +
  "--t:120ms cubic-bezier(0.2,0,0,1);" +
  "--hi:light-dark(rgba(255,255,255,.9),rgba(255,255,255,.07));" +
  "--sh1:light-dark(rgba(9,9,11,.14),rgba(0,0,0,.45));" +
  "--sh2:light-dark(rgba(9,9,11,.06),rgba(0,0,0,.2))";

const TOC_SHARED_CSS = [
  "[hidden]{display:none!important}",
  ".toc-pop{padding:8px;width:min(320px,calc(100vw - 16px - env(safe-area-inset-left,0px) - env(safe-area-inset-right,0px)));max-height:min(calc(100dvh - 80px),calc(100dvh - var(--tp-top) - 64px - env(safe-area-inset-bottom,0px)));border:1px solid var(--rule);border-radius:12px;background:var(--bg);-webkit-backdrop-filter:blur(16px) saturate(1.5);backdrop-filter:blur(16px) saturate(1.5);box-shadow:inset 0 1px 0 var(--hi),0 14px 34px -12px var(--sh1),0 1px 2px var(--sh2);color:var(--fg);pointer-events:auto;overflow:hidden;font:500 14px/20px Geist,'Geist Sans',ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;letter-spacing:0;text-align:left;-webkit-font-smoothing:antialiased}",
  ".toc-pop:popover-open{display:flex;flex-direction:column}",
  ".toc-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:2px 2px 6px 8px;border-bottom:1px solid var(--rule);flex:0 0 auto}",
  ".toc-heading{font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}",
  ".toc-head-actions{display:inline-flex;align-items:center;gap:2px}",
  ".toc-icon-btn{position:relative;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;padding:0;margin:0;border:1px solid transparent;border-radius:6px;background:transparent;color:var(--muted);cursor:pointer;appearance:none;-webkit-appearance:none}",
  ".toc-icon-btn:active{background:var(--press);color:var(--fg)}",
  ".toc-nav{flex:1 1 auto;min-height:0;overflow-y:auto;padding:4px 2px 2px;scrollbar-width:thin}",
  ".toc-list{list-style:none;margin:0;padding:0;scroll-target-group:auto}",
  ":host([data-toc-js]) .toc-list{scroll-target-group:none}",
  ".toc-item{margin:1px 0;padding:0}",
  ".toc-link{position:relative;display:block;padding:6px 10px 6px 14px;border-radius:6px;color:var(--muted);font-size:13px;font-weight:450;line-height:1.38;text-decoration:none;overflow-wrap:anywhere;transition:background-color var(--t),color var(--t)}",
  ".toc-l3 .toc-link{padding-left:26px;font-size:12.5px}",
  '.toc-link::before{content:"";position:absolute;left:4px;top:6px;bottom:6px;width:2px;border-radius:999px;background:transparent;transition:background-color var(--t)}',
  ".toc-l3 .toc-link::before{left:16px}",
  ":host(:not([data-toc-js])) .toc-link:target-current,.toc-link[aria-current=location]{color:var(--fg);font-weight:600;background:var(--hover)}",
  ":host(:not([data-toc-js])) .toc-link:target-current::before,.toc-link[aria-current=location]::before{background:var(--fg)}",
  ".toc-rail{position:fixed;top:var(--toc-rail-top,calc(var(--tp-top) + 60px));left:var(--toc-rail-left,auto);right:var(--toc-rail-right,20px);width:224px;max-height:calc(100dvh - 88px);display:flex;flex-direction:column;padding:8px;border:1px solid var(--rule);border-radius:12px;background:var(--bg);-webkit-backdrop-filter:blur(16px) saturate(1.5);backdrop-filter:blur(16px) saturate(1.5);box-shadow:inset 0 1px 0 var(--hi),0 10px 26px -10px var(--sh1),0 1px 2px var(--sh2);color:var(--fg);pointer-events:auto;z-index:1;font:500 14px/20px Geist,'Geist Sans',ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;text-align:left;-webkit-font-smoothing:antialiased}",
  "@media (hover:hover) and (pointer:fine){.toc-link:hover,.toc-icon-btn:hover{background:var(--hover);color:var(--fg)}}",
  '@media (hover:none),(pointer:coarse){.toc-link{padding-top:10px;padding-bottom:10px}.toc-icon-btn::after{content:"";position:absolute;inset:-8px}}',
  "@media (prefers-reduced-transparency:reduce){.toc-pop,.toc-rail{--bg:var(--pop-bg);-webkit-backdrop-filter:none;backdrop-filter:none}}",
  "@media (forced-colors:active){.toc-pop,.toc-rail{border:1px solid CanvasText}.toc-link[aria-current=location]::before{background:Highlight}}",
  "@media print{.toc-pop,.toc-rail{display:none!important}}",
].join("");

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
  `:host{all:initial!important;color-scheme:inherit!important;--tp-top:8px;--tp-page-bg:var(--background,transparent);${CHROME_TOKENS_CSS};display:block!important;position:fixed!important;top:0!important;left:0!important;right:0!important;width:auto!important;max-width:none!important;margin:0!important;padding:0!important;box-sizing:border-box!important;z-index:2147483000!important;container:tp-bar/inline-size!important;float:none!important;transform:none!important;pointer-events:none!important}`,
  "@media (display-mode:standalone){:host{--tp-top:calc(8px + env(safe-area-inset-top,0px))}}",
  "@media print{:host{display:none!important}}",
  "*,*::before,*::after{box-sizing:border-box}",
  ':host::before{content:"";position:fixed;top:0;left:0;right:0;height:calc(var(--tp-top) + 20px);background-color:var(--tp-page-bg);pointer-events:none;z-index:0}',
  ':host::after{content:"";position:fixed;top:calc(var(--tp-top) + 20px);left:0;right:0;height:26px;background:linear-gradient(to bottom,var(--tp-page-bg),transparent);pointer-events:none;z-index:0}',
  ".bar{position:relative;z-index:1;pointer-events:auto;display:grid;grid-template-columns:1fr auto 1fr;align-items:center;gap:12px;height:44px;padding:0 6px;width:min(1200px,calc(100% - 16px - env(safe-area-inset-left,0px) - env(safe-area-inset-right,0px)));margin:var(--tp-top) auto 0;border:1px solid var(--rule);border-radius:12px;background:var(--bg);-webkit-backdrop-filter:blur(16px) saturate(1.5);backdrop-filter:blur(16px) saturate(1.5);box-shadow:inset 0 1px 0 var(--hi),0 10px 26px -10px var(--sh1),0 1px 2px var(--sh2);color:var(--fg);font:500 14px/20px Geist,'Geist Sans',ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;letter-spacing:0;text-align:left;-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%;text-size-adjust:100%}",
  ".bar.has-toc{grid-template-columns:minmax(0,1fr) minmax(0,auto) minmax(0,1fr)}",
  "@media (prefers-reduced-transparency:reduce){.bar{--bg:var(--pop-bg);-webkit-backdrop-filter:none;backdrop-filter:none}}",
  "@media (prefers-reduced-motion:reduce){:host{--t:0ms}}",
  "a,button{font:inherit;color:inherit;text-decoration:none;-webkit-tap-highlight-color:transparent;-webkit-user-select:none;user-select:none;touch-action:manipulation;transition:background-color var(--t),border-color var(--t),color var(--t),box-shadow var(--t),transform var(--t)}",
  "a:focus-visible,button:focus-visible{outline:2px solid var(--ring);outline-offset:2px}",
  ".lead{grid-column:1;justify-self:start;display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%}",
  ".brand{grid-column:1;justify-self:start;display:inline-flex;align-items:center;gap:8px;height:32px;padding:0 10px 0 6px;margin-left:0;border-radius:6px;font-weight:600;white-space:nowrap;flex:0 0 auto}",
  ".brand:active,.btn:active{background:var(--press);transform:translateY(1px)}",
  ".brand svg{display:block;flex:0 0 20px;color:var(--fg)}",
  ".toc-btn{gap:6px;padding:0 10px;min-width:0;max-width:210px;font-weight:500}",
  ".toc-btn svg{display:block;flex:0 0 auto;color:var(--muted)}",
  ".toc-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
  ".title{grid-column:2;justify-self:center;max-width:100%;min-width:0;display:flex;align-items:center;justify-content:center;gap:8px;color:var(--muted)}",
  ".name{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--fg)}",
  ".chip{flex:0 0 auto;height:20px;padding:0 6px;border:1px solid var(--rule);border-radius:999px;font:500 12px/18px ui-monospace,'Geist Mono',SFMono-Regular,Menlo,Consolas,monospace;color:var(--muted)}",
  ".spacer{flex:1 1 auto}",
  ".actions{grid-column:3;justify-self:end;display:flex;align-items:center;gap:8px;flex:0 0 auto}",
  ".btn{display:inline-flex;align-items:center;justify-content:center;height:32px;padding:0 12px;border:1px solid var(--btn-rule);border-radius:6px;background:transparent;box-shadow:inset 0 1px 0 var(--hi),0 1px 2px var(--sh2);color:var(--fg);cursor:pointer;white-space:nowrap;font-size:14px;line-height:20px;margin:0;appearance:none;-webkit-appearance:none}",
  ".primary{background:var(--btn);border-color:var(--btn);color:var(--btn-fg);box-shadow:inset 0 1px 0 rgba(255,255,255,.2),0 1px 2px var(--sh2)}",
  // Hover lands at once and fades out over `--t`: the transition that runs is the one of the new state.
  // Only the background lands at once, so the press transform still eases. The hover media rule shares
  // the literal of `.primary:active`, so the media query reads as the header of its rule.
  ".primary:active{background:var(--btn-hover);border-color:var(--btn-hover);box-shadow:inset 0 1px 2px var(--sh1)}@media (hover:hover) and (pointer:fine){.brand:hover,.btn:hover{background:var(--hover);transition:background-color 0s,border-color var(--t),color var(--t),box-shadow var(--t),transform var(--t)}.toc-btn:hover svg{color:var(--fg)}.primary:hover{background:var(--btn-hover);border-color:var(--btn-hover)}}",
  // A touch screen or a tablet-width bar: grow each 32px control to a 44px hit area. The pseudo-element
  // stays inside the box horizontally, so it never counts as spilled text. The brand gets `min-width`
  // for its 44px width, even when its label hides on a narrow bar.
  '@media (hover:none),(pointer:coarse),(max-width:1024px){.btn,.brand{position:relative}.brand{min-width:44px;justify-content:center}.brand::after{content:"";position:absolute;inset:-6px 0}.btn::after{content:"";position:absolute;inset:-7px -1px}}',
  "@media (forced-colors:active){.brand,.btn{border:1px solid ButtonText}.primary{border-color:Highlight}a:focus-visible,button:focus-visible{outline-color:Highlight}}",
  "[popover]{position:fixed;inset:auto;top:calc(var(--tp-top) + 52px);right:max(calc(8px + env(safe-area-inset-right,0px)),calc((100% - 1200px) / 2));left:auto;margin:0;width:min(420px,calc(100vw - 16px - env(safe-area-inset-left,0px) - env(safe-area-inset-right,0px)));padding:12px;border:1px solid var(--rule);border-radius:12px;background:var(--pop-bg);color:var(--fg);pointer-events:auto;font-weight:400;font-size:13px;line-height:18px;box-shadow:0 14px 34px -12px var(--sh1),0 1px 2px var(--sh2);max-height:calc(100dvh - var(--tp-top) - 64px - env(safe-area-inset-bottom,0px));overflow-y:auto}",
  "[popover] p{margin:0 0 8px;color:var(--muted)}",
  ".url{display:block;padding:8px;border:1px solid var(--rule);border-radius:6px;overflow-wrap:anywhere;user-select:all;-webkit-user-select:all;font:400 13px/18px ui-monospace,SFMono-Regular,Menlo,monospace}",
  "#tp-toc-pop[popover]{left:max(calc(8px + env(safe-area-inset-left,0px)),calc((100% - 1200px) / 2));right:auto}",
  TOC_SHARED_CSS,
  "@container tp-bar (max-width:820px){.bar.has-toc .toc-btn{max-width:148px}}",
  "@container tp-bar (max-width:679.98px){.bar.has-toc{grid-template-columns:minmax(0,1fr) auto}.bar.has-toc .actions{grid-column:2}.bar.has-toc .title{display:none}.bar.has-toc .toc-btn{max-width:180px}}",
  "@container tp-bar (max-width:559.98px){.bar{grid-template-columns:auto 1fr}.actions{grid-column:2}.title{display:none}}",
  "@container tp-bar (max-width:399.98px){.bar{gap:6px}.actions{gap:6px}.bar.has-toc .lead{gap:4px}.bar.has-toc .toc-btn{padding:0 8px;gap:5px;font-size:13px;max-width:118px}}",
  "@container tp-bar (max-width:359.98px){.brand span{display:none}.btn{padding:0 10px}.bar.has-toc .toc-btn{padding:0 8px}}",
  "@container tp-bar (max-width:319.98px){.bar.has-toc .toc-label{display:none}.bar.has-toc .toc-btn{min-width:44px;padding:0}}",
].join("");

export const TOC_STANDALONE_CSS = [
  `:host{all:initial!important;color-scheme:inherit!important;--tp-top:8px;--toc-rail-top:20px;${CHROME_TOKENS_CSS};display:block!important;position:fixed!important;inset:0!important;width:auto!important;height:0!important;margin:0!important;padding:0!important;box-sizing:border-box!important;z-index:2147483000!important;pointer-events:none!important;font:500 14px/20px Geist,'Geist Sans',ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;letter-spacing:0;text-align:left;-webkit-font-smoothing:antialiased;-webkit-text-size-adjust:100%;text-size-adjust:100%}`,
  "@media (display-mode:standalone){:host{--tp-top:calc(8px + env(safe-area-inset-top,0px))}}",
  "@media (prefers-reduced-motion:reduce){:host{--t:0ms}}",
  "@media print{:host{display:none!important}}",
  "*,*::before,*::after{box-sizing:border-box}",
  "a,button{font:inherit;color:inherit;text-decoration:none;-webkit-tap-highlight-color:transparent;-webkit-user-select:none;user-select:none;touch-action:manipulation;transition:background-color var(--t),border-color var(--t),color var(--t),box-shadow var(--t),transform var(--t)}",
  "a:focus-visible,button:focus-visible{outline:2px solid var(--ring);outline-offset:2px}",
  ".toc-pill{position:fixed;top:calc(var(--tp-top) + 4px);right:max(12px,env(safe-area-inset-right,0px));display:inline-flex;align-items:center;gap:6px;height:36px;max-width:220px;padding:0 12px;margin:0;border:1px solid var(--rule);border-radius:999px;background:var(--bg);-webkit-backdrop-filter:blur(16px) saturate(1.5);backdrop-filter:blur(16px) saturate(1.5);box-shadow:inset 0 1px 0 var(--hi),0 10px 26px -10px var(--sh1),0 1px 2px var(--sh2);color:var(--fg);cursor:pointer;pointer-events:auto;font:500 13px/18px Geist,'Geist Sans',ui-sans-serif,system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;letter-spacing:0;white-space:nowrap;appearance:none;-webkit-appearance:none;-webkit-font-smoothing:antialiased}",
  ".toc-pill svg{display:block;flex:0 0 auto;color:var(--muted)}",
  ".toc-pill:active{background:var(--press);transform:translateY(1px)}",
  ".toc-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}",
  ":host([data-toc-docked=true]) .toc-pill{display:none!important}",
  "@media (hover:hover) and (pointer:fine){.toc-pill:hover{background:var(--hover)}.toc-pill:hover svg{color:var(--fg)}}",
  '@media (hover:none),(pointer:coarse),(max-width:1024px){.toc-pill::after{content:"";position:absolute;inset:-4px}}',
  "@media (prefers-reduced-transparency:reduce){.toc-pill{--bg:var(--pop-bg);-webkit-backdrop-filter:none;backdrop-filter:none}}",
  "@media (forced-colors:active){.toc-pill{border:1px solid ButtonText}}",
  "[popover]{position:fixed;inset:auto;top:calc(var(--tp-top) + 48px);right:max(12px,env(safe-area-inset-right,0px));left:auto;margin:0}",
  TOC_SHARED_CSS,
  "@media (max-width:640px){.toc-pill{top:auto;bottom:calc(14px + env(safe-area-inset-bottom,0px));right:max(12px,env(safe-area-inset-right,0px));height:44px;padding:0 14px;max-width:calc(100vw - 24px - env(safe-area-inset-left,0px) - env(safe-area-inset-right,0px))}[popover]{top:auto;bottom:calc(66px + env(safe-area-inset-bottom,0px));right:max(8px,env(safe-area-inset-right,0px));left:auto;max-height:min(65dvh,calc(100dvh - 80px))}}",
].join("");

/** The light-DOM style that keeps room for the floating bar, anchors, and sticky rails below it. */
export const CHROME_ROOT_CSS =
  "@media screen{:where(html){padding-top:60px!important;scroll-padding-top:60px!important;scroll-padding-bottom:calc(64px + env(safe-area-inset-bottom,0px))!important;--rail-offset:4.75rem}}@media screen and (display-mode:standalone){:where(html){padding-top:calc(60px + env(safe-area-inset-top,0px))!important;scroll-padding-top:calc(60px + env(safe-area-inset-top,0px))!important;--rail-offset:calc(4.75rem + env(safe-area-inset-top,0px))}}";

export const TOC_ROOT_CSS =
  "@media screen{:where(html){scroll-padding-top:60px!important;scroll-padding-bottom:calc(64px + env(safe-area-inset-bottom,0px))!important}}";

export const TOC_ENHANCE_SCRIPT: string = String.raw`(function(){
"use strict";
function init(){
  var hosts=document.querySelectorAll("tailplan-bar,pressbed-bar,pressbed-toc");
  var host=null,sr=null;
  for(var i=0;i<hosts.length;i++){
    if(hosts[i].shadowRoot&&hosts[i].shadowRoot.querySelector("[data-toc-root]")){
      host=hosts[i];sr=hosts[i].shadowRoot;break;
    }
  }
  if(!host||!sr)return;
  var pop=sr.getElementById("tp-toc-pop");
  var rail=sr.querySelector("[data-toc-rail]");
  var dockBtn=sr.querySelector("[data-toc-dock]");
  var undockBtn=sr.querySelector("[data-toc-undock]");
  var triggerBtn=sr.querySelector("[data-toc-trigger]");
  var triggerLabel=sr.querySelector("[data-toc-label]");
  var hasBar=!!sr.querySelector("nav.bar");
  var links=sr.querySelectorAll(".toc-link[data-toc-id]");
  if(!links.length)return;

  var seen={};
  var targets=[];
  var textById={};
  for(var j=0;j<links.length;j++){
    var id=links[j].getAttribute("data-toc-id");
    if(!id||seen[id])continue;
    seen[id]=1;
    var el=document.getElementById(id);
    if(el){
      targets.push({id:id,el:el});
      textById[id]=(links[j].textContent||"").trim();
    }
  }
  if(!targets.length)return;
  host.setAttribute("data-toc-js","true");

  var activeId="";
  function syncScrollInContainer(nav,link){
    if(!nav||!link)return;
    var navTop=nav.scrollTop;
    var navHeight=nav.clientHeight;
    var linkTop=link.offsetTop;
    var linkBottom=linkTop+link.offsetHeight;
    if(linkTop<navTop+12){nav.scrollTop=Math.max(0,linkTop-12);}
    else if(linkBottom>navTop+navHeight-12){nav.scrollTop=linkBottom-navHeight+12;}
  }

  function syncTriggerLabel(id){
    var label=textById[id]||"Contents";
    var showSection=(window.scrollY||document.documentElement.scrollTop||0)>40;
    if(triggerLabel)triggerLabel.textContent=showSection?label:"Contents";
    if(triggerBtn)triggerBtn.setAttribute("title",showSection?("Contents: "+label):"Contents");
  }

  function setActive(id){
    if(!id)return;
    if(id!==activeId){
      activeId=id;
      var railActive=null;
      for(var k=0;k<links.length;k++){
        var link=links[k];
        if(link.getAttribute("data-toc-id")===id){
          link.setAttribute("aria-current","location");
          if(rail&&rail.contains(link))railActive=link;
        }else{
          link.removeAttribute("aria-current");
        }
      }
      if(rail&&!rail.hidden&&railActive){
        syncScrollInContainer(rail.querySelector(".toc-nav"),railActive);
      }
    }
    syncTriggerLabel(id);
  }

  function computeActive(){
    var scrollY=window.scrollY||document.documentElement.scrollTop||0;
    var vh=window.innerHeight||document.documentElement.clientHeight||0;
    var docH=document.documentElement.scrollHeight||0;
    var offset=hasBar?96:72;
    var chosen=targets[0].id;
    if(scrollY>8&&vh>0&&scrollY+vh>=docH-4){
      for(var m=targets.length-1;m>=0;m--){
        if(targets[m].el.getBoundingClientRect().top<vh){chosen=targets[m].id;break;}
      }
    }else{
      for(var n=0;n<targets.length;n++){
        if(targets[n].el.getBoundingClientRect().top<=offset){chosen=targets[n].id;}
        else break;
      }
    }
    setActive(chosen);
  }

  var activeQueued=false;
  function scheduleActive(){
    if(activeQueued)return;
    activeQueued=true;
    requestAnimationFrame(function(){activeQueued=false;computeActive();});
  }

  if(typeof IntersectionObserver==="function"){
    var io=new IntersectionObserver(scheduleActive,{rootMargin:"-64px 0px -65% 0px",threshold:[0,1]});
    for(var t=0;t<targets.length;t++)io.observe(targets[t].el);
  }
  window.addEventListener("scroll",scheduleActive,{passive:true});

  var reducedMotion=typeof matchMedia==="function"&&matchMedia("(prefers-reduced-motion:reduce)").matches;
  for(var c=0;c<links.length;c++){
    links[c].addEventListener("click",function(ev){
      var targetId=this.getAttribute("data-toc-id");
      if(pop&&pop.contains(this)&&typeof pop.hidePopover==="function"){
        try{pop.hidePopover();}catch(_e){}
      }
      if(!targetId)return;
      var node=document.getElementById(targetId);
      if(!node)return;
      ev.preventDefault();
      try{history.replaceState(null,"","#"+encodeURIComponent(targetId));}catch(_e){}
      node.scrollIntoView({behavior:reducedMotion?"auto":"smooth",block:"start"});
      setActive(targetId);
    });
  }

  var userPref="auto";
  var RAIL_W=224;
  var MIN_GAP=24;
  var EDGE_PAD=16;

  function hasNativeToc(vw){
    var nodes=document.querySelectorAll('nav[data-part="toc"],[data-slot="toc"]');
    for(var a=0;a<nodes.length;a++){
      var el=nodes[a];
      if(host.contains(el))continue;
      var rect=el.getBoundingClientRect();
      if(rect.width<=0||rect.height<=0)continue;
      var pos=getComputedStyle(el).position;
      if(pos==="sticky"||pos==="fixed")return true;
      if(vw>=1024&&rect.width<vw*0.45&&rect.height>40)return true;
    }
    return false;
  }

  function measureContentRight(vw){
    var maxR=0;
    function scan(nodes,cap){
      var limit=cap>0?Math.min(nodes.length,cap):nodes.length;
      for(var b=0;b<limit;b++){
        var node=nodes[b];
        if(!node||typeof node.closest!=="function"||node.closest("tailplan-bar,pressbed-bar,pressbed-toc"))continue;
        var rect=node.getBoundingClientRect();
        if(rect.width<=0||rect.height<=0)continue;
        if(rect.right>maxR)maxR=rect.right;
      }
    }
    var roots=document.querySelectorAll("main,body>article,[data-layout]");
    var scope=roots.length?roots:[document.body];
    for(var s=0;s<scope.length;s++){
      if(!scope[s])continue;
      scan(scope[s].children,0);
      scan(scope[s].querySelectorAll('figure,table,.table-wrap,pre,canvas,svg,[data-slot="viz"],[data-slot="stat-strip"],[data-part="metrics"],[data-part="cover"]'),0);
      scan(scope[s].querySelectorAll("section,blockquote,h1,h2,h3,p,ul,ol,dl,hr"),160);
    }
    if(maxR===0){
      scan(roots,0);
    }
    return maxR>0?Math.min(maxR,vw):vw;
  }

  function updateLayout(){
    if(!rail)return;
    var vw=document.documentElement.clientWidth||window.innerWidth||0;
    var vh=document.documentElement.clientHeight||window.innerHeight||0;
    var contentRight=measureContentRight(vw);
    var freeRight=vw-contentRight;
    var canDock=!hasNativeToc(vw)&&vw>=1180&&vh>=480&&freeRight>=RAIL_W+MIN_GAP+EDGE_PAD;
    var docked=canDock&&userPref!=="collapsed";
    if(docked){
      if(pop&&typeof pop.hidePopover==="function"){try{pop.hidePopover();}catch(_e){}}
      var left=Math.round(Math.min(contentRight+MIN_GAP,vw-RAIL_W-EDGE_PAD));
      host.style.setProperty("--toc-rail-left",left+"px");
      host.style.setProperty("--toc-rail-right","auto");
      rail.hidden=false;
      host.setAttribute("data-toc-docked","true");
      if(hasBar&&triggerBtn){
        triggerBtn.removeAttribute("popovertarget");
        triggerBtn.setAttribute("aria-expanded","true");
      }
    }else{
      rail.hidden=true;
      host.removeAttribute("data-toc-docked");
      if(hasBar&&triggerBtn){
        triggerBtn.setAttribute("popovertarget","tp-toc-pop");
        var isPopOpen=false;
        if(pop&&typeof pop.matches==="function"){try{isPopOpen=pop.matches(":popover-open");}catch(_e){}}
        triggerBtn.setAttribute("aria-expanded",String(isPopOpen));
      }
    }
    if(dockBtn)dockBtn.hidden=!canDock||docked;
    if(docked){
      var cur=rail.querySelector('.toc-link[aria-current="location"]');
      if(cur)syncScrollInContainer(rail.querySelector(".toc-nav"),cur);
    }
  }

  var layoutQueued=false;
  function scheduleLayout(){
    if(layoutQueued)return;
    layoutQueued=true;
    requestAnimationFrame(function(){layoutQueued=false;updateLayout();});
  }

  if(hasBar&&triggerBtn){
    triggerBtn.addEventListener("click",function(ev){
      if(rail&&!rail.hidden){
        ev.preventDefault();
        userPref="collapsed";
        updateLayout();
      }
    });
  }
  if(undockBtn){
    undockBtn.addEventListener("click",function(){userPref="collapsed";updateLayout();});
  }
  if(dockBtn){
    dockBtn.addEventListener("click",function(){
      userPref="docked";
      if(pop&&typeof pop.hidePopover==="function"){try{pop.hidePopover();}catch(_e){}}
      updateLayout();
    });
  }
  if(pop){
    pop.addEventListener("toggle",function(){
      if(rail&&!rail.hidden&&typeof pop.matches==="function"){
        try{if(pop.matches(":popover-open")&&typeof pop.hidePopover==="function"){pop.hidePopover();return;}}catch(_e){}
      }
      if(triggerBtn&&typeof pop.matches==="function"){
        try{triggerBtn.setAttribute("aria-expanded",String(pop.matches(":popover-open")));}catch(_e){}
      }
      if(typeof pop.matches==="function"&&pop.matches(":popover-open")){
        var cur=pop.querySelector('.toc-link[aria-current="location"]');
        if(cur)syncScrollInContainer(pop.querySelector(".toc-nav"),cur);
      }
    });
  }

  window.addEventListener("resize",scheduleLayout,{passive:true});
  if(typeof ResizeObserver==="function"&&document.body){
    try{new ResizeObserver(scheduleLayout).observe(document.body);}catch(_e){}
  }

  computeActive();
  updateLayout();
}
if(document.readyState==="loading"){document.addEventListener("DOMContentLoaded",init,{once:true});}
else{init();}
})();`;
