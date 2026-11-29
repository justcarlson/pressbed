// Generated from tailplan_web/render.py: the page style sheet, byte for byte.

export const baseCss = (light: string, dark: string): string => `
:root{${light};--sans:"Geist",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;--mono:"Geist Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--radius:8px}
@media(prefers-color-scheme:dark){:root:not([data-theme=light]){${dark}}}
:root[data-theme=dark]{${dark}}
*{box-sizing:border-box}
[hidden]{display:none!important}
html{-webkit-text-size-adjust:100%;text-size-adjust:100%;background:var(--bg);scroll-padding-top:64px}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 var(--sans);-webkit-font-smoothing:antialiased;font-feature-settings:"ss01"}
a{color:inherit;text-decoration:none;overflow-wrap:anywhere}
a:hover{text-decoration:underline;text-underline-offset:3px}
p{overflow-wrap:anywhere;margin:0 0 12px}
h1,h2,h3{letter-spacing:-.03em;margin:0;font-weight:600}
h1{font-size:clamp(22px,4vw,28px);line-height:1.2}
h2{font-size:15px;line-height:1.3}
h3{font-size:14px;font-weight:500;letter-spacing:-.01em}
code,kbd,pre,.mono{font-family:var(--mono);font-variant-numeric:tabular-nums}
code{font-size:12.5px;background:var(--surface);border:1px solid var(--border);padding:1px 5px;border-radius:5px;overflow-wrap:anywhere}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--surface);padding:16px;border:1px solid var(--border);border-radius:var(--radius)}
time,.num,.count{font-variant-numeric:tabular-nums}
:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}
.muted,small{color:var(--muted)}
.wrap{width:100%;max-width:1200px;margin:0 auto;padding:0 24px}
.top{border-bottom:1px solid var(--border);background:var(--bg)}
.top .wrap{display:flex;align-items:center;gap:8px 20px;flex-wrap:wrap;min-height:56px;padding-top:8px;padding-bottom:8px}
.brand{display:flex;align-items:center;gap:8px;font-weight:600;letter-spacing:-.02em;font-size:15px}
.brand:hover{text-decoration:none}
.brand svg{width:22px;height:22px;flex:none}
.nav{display:flex;gap:4px;flex-wrap:wrap}
.nav a{color:var(--muted);padding:6px 10px;border-radius:6px}
.nav a:hover{color:var(--text);background:var(--hover);text-decoration:none}
.nav a[aria-current=page]{color:var(--text)}
.account{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-left:auto;min-width:0}
.account form{margin:0;display:flex;align-items:center}
.who{color:var(--muted);font-size:13px;overflow-wrap:anywhere;min-width:0}
.theme-switch{display:inline-flex;border:1px solid var(--border);border-radius:999px;padding:2px;gap:2px}
.theme-switch button{background:none;border:0;color:var(--muted);width:28px;height:28px;padding:0;border-radius:999px;display:grid;place-items:center;cursor:pointer}
.theme-switch button:hover{color:var(--text)}
.theme-switch button[aria-pressed=true]{background:var(--hover);color:var(--text);box-shadow:inset 0 0 0 1px var(--border)}
.theme-switch svg{width:15px;height:15px}
main{display:block;width:100%;max-width:1200px;margin:0 auto;padding:32px 24px calc(64px + env(safe-area-inset-bottom, 0px))}
.narrow{max-width:560px}
.lead{margin-top:8px}.after{margin-top:12px}.flush{margin:0}.crumb{margin:0 0 12px}.pin-body{min-width:0}
button,.button{font:inherit;font-size:14px;font-weight:500;background:var(--text);color:var(--bg);border:1px solid var(--text);border-radius:6px;padding:0 14px;min-height:36px;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;line-height:1}
button:hover,.button:hover{opacity:.88;text-decoration:none}
button.secondary,.button.secondary{background:var(--bg);color:var(--text);border-color:var(--border-strong)}
button.secondary:hover,.button.secondary:hover{background:var(--hover);opacity:1}
button.danger{background:var(--danger-bg);border-color:var(--danger-bg);color:var(--danger-fg)}
button.sm,.button.sm{min-height:28px;padding:0 10px;font-size:13px}
input,select{font:inherit;font-size:14px;padding:0 10px;height:36px;border:1px solid var(--border-strong);border-radius:6px;width:100%;max-width:600px;background:var(--bg);color:var(--text)}
input:focus,select:focus{outline:none;border-color:var(--accent);box-shadow:0 0 0 3px var(--mark-bg)}
input[readonly]{font-family:var(--mono);font-size:13px}
label{display:block;margin:14px 0 6px;font-size:13px;font-weight:500}
form{margin:12px 0}
.card{padding:20px;background:var(--bg);border:1px solid var(--border);border-radius:var(--radius);margin:20px 0}
.card h2{margin-bottom:8px}
.inline{display:flex;gap:10px;flex-wrap:wrap;align-items:end}
.inline label{margin:0 0 6px}
.inline>*{flex:1 1 160px}
.inline>button{flex:0 0 auto}
.actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.actions form{margin:0}
.badge{display:inline-flex;align-items:center;font-size:12px;line-height:18px;padding:0 7px;border-radius:999px;border:1px solid var(--border);color:var(--muted);background:var(--bg);white-space:nowrap}
.badge.warn{color:var(--danger);border-color:var(--danger)}
.notice{padding:10px 12px;border:1px solid var(--danger);border-radius:var(--radius);color:var(--danger)}
.table-wrap{width:100%;overflow-x:auto;border:1px solid var(--border);border-radius:var(--radius)}
table{width:100%;border-collapse:collapse}
th,td{text-align:left;padding:10px 14px;border-bottom:1px solid var(--border);vertical-align:top}
tbody tr:last-child td{border-bottom:0}
th{font-size:12px;font-weight:500;color:var(--muted);background:var(--surface)}
td{min-width:110px;max-width:430px;overflow-wrap:anywhere;font-size:13px}
td.mono,td .mono{font-size:12.5px}
details{margin:12px 0}
summary{cursor:pointer;color:var(--muted)}
summary:hover{color:var(--text)}
dl{display:grid;grid-template-columns:minmax(90px,1fr) 3fr;gap:6px 12px;margin:12px 0}
dt{color:var(--muted)}
dd{margin:0;overflow-wrap:anywhere}
.pill{display:inline-flex;align-items:center;gap:4px;height:22px;padding:0 8px;border:1px solid var(--border);border-radius:999px;font-size:12px;color:var(--muted);background:var(--bg);white-space:nowrap;max-width:100%}
a.pill:hover{color:var(--text);border-color:var(--border-strong);text-decoration:none}
.pill.on{color:var(--text);border-color:var(--text)}
.pill .num{color:var(--muted);font-size:11px}
.pill.dashed{border-style:dashed;cursor:pointer;font:inherit;font-size:12px;min-height:0;background:none;color:var(--muted)}
.pill.dashed:hover{color:var(--text);border-color:var(--border-strong);opacity:1}
.ver{font-family:var(--mono);font-size:12px;font-variant-numeric:tabular-nums;color:var(--muted);padding:0 6px;height:20px;line-height:18px;border:1px solid var(--border);border-radius:5px;white-space:nowrap}
.ver.multi{color:var(--text);border-color:var(--border-strong);font-weight:500}
.star{background:none;border:0;color:var(--muted);width:44px;height:44px;min-height:44px;padding:0;font-size:17px;border-radius:6px;display:grid;place-items:center}
.star:hover{color:var(--star);background:var(--hover);opacity:1}
.star.on{color:var(--star)}
.ghost{background:none;border:1px solid transparent;color:var(--muted);font-weight:400}
.ghost:hover{color:var(--text);background:var(--hover);border-color:var(--border);opacity:1}
.dot{width:6px;height:6px;border-radius:50%;background:var(--muted);display:inline-block;flex:none}
.dot.vis-link{background:var(--star)}
.dot.vis-authenticated,.dot.vis-workspace{background:var(--accent)}
mark{background:var(--mark-bg);color:inherit;border-radius:3px;padding:0 1px}
kbd{font-size:11px;color:var(--muted);border:1px solid var(--border);border-radius:4px;padding:0 5px;line-height:18px;background:var(--surface)}
@media(max-width:700px){.wrap{padding:0 16px}main{padding:20px 16px calc(64px + env(safe-area-inset-bottom, 0px))}.table-wrap{border:0;border-radius:0}.table-wrap table,.table-wrap tbody,.table-wrap tr,.table-wrap td{display:block;width:100%}.table-wrap thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}.table-wrap tr{border:1px solid var(--border);border-radius:var(--radius);margin-bottom:10px}.table-wrap td{max-width:none;min-width:0;border-bottom:0}.table-wrap td+td{border-top:1px solid var(--border)}.table-wrap td[data-label]::before{content:attr(data-label);display:block;font-size:12px;font-weight:500;color:var(--muted);font-family:var(--sans)}}
[id^="d-"]{scroll-margin-top:8px}
@media(max-width:700px),(max-height:480px){html{scroll-padding-top:8px}.top{border-bottom:0;box-shadow:inset 0 -1px 0 var(--border)}.top .wrap{flex-wrap:nowrap;min-height:44px;padding:4px 12px;gap:8px}.brand{flex:none;white-space:nowrap}.nav{flex-wrap:nowrap;gap:2px;flex:none}.nav a{padding:6px 8px;white-space:nowrap}.account{flex-wrap:nowrap;gap:6px;flex:0 1 auto;min-width:0}.account .sm{white-space:nowrap}.theme-switch button{min-height:0;width:30px;height:30px}.who{display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical;overflow:hidden;max-height:20px;min-width:0;overflow-wrap:anywhere}main{padding:4px 12px calc(64px + env(safe-area-inset-bottom, 0px))}}
@media(max-width:480px),(max-height:480px){.who{display:none}}
@media(max-width:480px),(max-width:700px) and (max-height:480px){.brand span{display:none}}
@media(max-width:480px){.nav a[aria-current=page]{display:none}}
@media(max-width:480px),(hover:none),(pointer:coarse){input,select,textarea{font-size:16px}}
`;

export const dashCss = `
.page-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px 16px;flex-wrap:wrap;margin-bottom:20px}
.page-head h1 .count{color:var(--muted);font-weight:400;font-size:.7em;margin-left:6px;letter-spacing:0}
.tabs{display:flex;flex-wrap:wrap;gap:4px 2px;border-bottom:1px solid var(--border);margin-bottom:16px}
.tab{display:inline-flex;align-items:center;gap:6px;padding:8px 10px;color:var(--muted);border-bottom:2px solid transparent;margin-bottom:-1px;font-size:14px}
.tab:hover{color:var(--text);text-decoration:none}
.tab[aria-current=page]{color:var(--text);border-bottom-color:var(--text);font-weight:500}
.tab .num{font-size:12px;color:var(--muted);font-weight:400}
.toolbar{position:sticky;top:0;z-index:5;background:var(--bg);display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:0 0 12px;padding:8px 0}
.search{position:relative;flex:1 1 280px;min-width:0;display:flex;align-items:center}
.search svg{position:absolute;left:10px;width:15px;height:15px;color:var(--muted);pointer-events:none}
.search input{max-width:none;padding-left:32px;padding-right:10px}
.search kbd{position:absolute;right:8px;display:none}
.field{display:inline-flex;align-items:center;gap:6px;margin:0;font-weight:400;color:var(--muted);font-size:13px}
.field select{width:auto;max-width:none;height:36px;padding:0 8px}
.dir{width:36px;padding:0;min-height:36px}
.clear{color:var(--muted);font-size:13px;padding:0 4px}
.facets{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:0 0 20px}
.facets .label{font-size:12px;color:var(--muted);margin-right:2px}
.facets .label+.label,.facets .pill+.label{margin-left:10px}
.views-more,.filters-menu,.sheet-facets,.shortcut-hints{display:none}
.filters-sheet{display:contents}
.views-more>summary,.filters-menu>summary{list-style:none;width:44px;height:44px;display:grid;place-items:center;color:var(--muted);border-radius:6px;position:relative}
.views-more>summary::-webkit-details-marker,.filters-menu>summary::-webkit-details-marker{display:none}
.views-more>summary:hover,.filters-menu>summary:hover,.views-more[open]>summary,.filters-menu[open]>summary{color:var(--text);background:var(--hover)}
.filters-menu>summary{border:1px solid var(--border-strong)}
.filters-menu svg{width:18px;height:18px}
.filters-count{position:absolute;top:-6px;right:-6px;min-width:18px;height:18px;padding:0 5px;border-radius:999px;background:var(--text);color:var(--bg);font-size:11px;font-weight:600;line-height:18px;text-align:center}
.views-sheet{position:absolute;right:0;top:100%;z-index:20;min-width:180px;display:flex;flex-direction:column;padding:4px;background:var(--bg);border:1px solid var(--border-strong);border-radius:var(--radius);box-shadow:0 10px 40px rgba(0,0,0,.18)}
.more-view{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:44px;padding:0 12px;border-radius:6px;color:var(--text)}
.more-view:hover{background:var(--hover);text-decoration:none}
.more-view .num{color:var(--muted);font-size:12px}
.shortcut-hints{flex-wrap:wrap;gap:4px 14px;margin:24px 0 0;color:var(--muted);font-size:12px}
.shortcut-hints span{display:inline-flex;align-items:center;gap:4px}
.section-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin:24px 0 8px}
.section-head .num{color:var(--muted);font-weight:400;font-size:13px;margin-left:4px}
.section-head a{color:var(--muted);font-size:13px}
.shelf-grid{display:grid;grid-template-columns:1fr;gap:8px}
.pin{display:grid;grid-template-columns:44px minmax(0,1fr) auto;align-items:center;border:1px solid var(--border);border-radius:var(--radius);padding:4px 12px 4px 0;min-height:56px}
.pin:hover{border-color:var(--border-strong)}
.pin form{margin:0}
.pin-title{font-weight:500;display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.pin-meta{display:flex;gap:6px;align-items:center;font-size:12px;color:var(--muted);margin-top:2px;min-width:0;flex-wrap:wrap}
.pin .details{font-size:13px;color:var(--muted);padding-left:8px}
.pin-meta>span{min-width:0;overflow-wrap:anywhere}
.list{border:1px solid var(--border);border-radius:var(--radius)}
.draft-row{display:grid;grid-template-columns:44px minmax(0,1fr) fit-content(58%);align-items:center;gap:0 8px;padding:1px 12px 1px 0;min-height:46px;border-bottom:1px solid var(--border)}
.draft-row:last-child{border-bottom:0}
.draft-row:hover{background:var(--surface)}
.draft-row:target{background:var(--hover)}
.draft-row form{margin:0}
.draft-row.shared{padding-left:16px;grid-template-columns:minmax(0,1fr) fit-content(58%)}
.draft-row:has(>.row-select:not([hidden])){grid-template-columns:28px 44px minmax(0,1fr) fit-content(58%)}
.row-main{min-width:0;padding:6px 0}
.row-title{font-size:14px;font-weight:500;display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.row-desc{margin:1px 0 0;font-size:13px;color:var(--muted);display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.row-meta{display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:6px;font-size:13px;color:var(--muted);min-width:0;padding:6px 0}
.row-meta time{min-width:44px;text-align:right;font-size:12.5px}
.row-meta .details{color:var(--muted)}
.row-meta .details:hover{color:var(--text)}
.vis{display:inline-flex;align-items:center;gap:6px}
.vis .badge{border:0;padding:0;background:none}
.draft-row .badge.ws{display:none}
.row-select{width:16px;height:16px;margin:0 0 0 12px;accent-color:var(--text)}
.draft-row[data-cursor="1"]{background:var(--surface);box-shadow:inset 2px 0 0 var(--accent)}
.draft-row.selected{background:var(--hover)}
.js-ready .search kbd{cursor:pointer}
@media(hover:hover){.draft-row .copy-url{opacity:0}.draft-row:hover .copy-url,.draft-row:focus-within .copy-url,.draft-row[data-cursor="1"] .copy-url{opacity:1}}
.float{position:fixed;left:50%;transform:translateX(-50%);z-index:30;max-width:calc(100vw - 32px)}
.toasts{bottom:20px;display:flex;flex-direction:column;align-items:center;gap:8px;pointer-events:none}
.has-bulk .toasts{bottom:88px}
.toast{pointer-events:auto;display:flex;align-items:center;gap:10px;max-width:100%;padding:6px 6px 6px 14px;min-height:40px;border-radius:var(--radius);background:var(--text);color:var(--bg);font-size:13px;box-shadow:0 8px 30px rgba(0,0,0,.2);overflow-wrap:anywhere}
.toast.error{background:var(--danger-bg);color:var(--danger-fg)}
.toast button{background:none;border:0;color:inherit;min-height:28px;padding:0 8px;font-size:13px;font-weight:600}
.toast kbd{background:none;color:inherit;border-color:currentColor;opacity:.7;margin-left:6px}
.bulk-bar{bottom:20px;display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding:8px;border:1px solid var(--border-strong);border-radius:12px;background:var(--bg);box-shadow:0 10px 40px rgba(0,0,0,.18);width:max-content}
.bulk-bar .count{font-weight:500;padding:0 6px}
.bulk-bar form{display:flex;gap:6px;margin:0;align-items:center}
.bulk-bar input{width:120px;height:28px;font-size:13px}
dialog{padding:0;border:1px solid var(--border-strong);border-radius:12px;background:var(--bg);color:var(--text);box-shadow:0 16px 70px rgba(0,0,0,.3);width:min(600px,calc(100vw - 32px));max-height:min(480px,calc(100vh - 96px));margin:12vh auto auto}
dialog::backdrop{background:rgba(0,0,0,.4)}
dialog[open]{display:flex;flex-direction:column}
.palette input{max-width:none;height:48px;border:0;border-bottom:1px solid var(--border);border-radius:0;padding:0 16px;font-size:15px}
.palette input:focus{box-shadow:none}
.palette ul{list-style:none;margin:0;padding:6px;overflow-y:auto;flex:1;min-height:0}
.palette li{display:flex;justify-content:space-between;gap:12px;align-items:center;padding:8px 10px;border-radius:6px;cursor:pointer;min-width:0}
.palette li span{min-width:0;overflow-wrap:anywhere}
.palette li small{flex:none}
.palette li[aria-selected=true]{background:var(--hover)}
.palette .none{color:var(--muted);cursor:default}
.shortcuts{padding:20px}
.shortcuts dl{grid-template-columns:auto 1fr;gap:8px 16px;overflow-y:auto}
.shortcuts dt{color:var(--text);white-space:nowrap}
.shortcuts .actions{justify-content:flex-end}
.empty{border:1px dashed var(--border-strong);border-radius:var(--radius);padding:32px 20px;text-align:center;color:var(--muted)}
.empty p{margin:6px 0}
@media(min-width:481px){.shelf-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(min-width:1100px){.shelf-grid{grid-template-columns:repeat(3,minmax(0,1fr))}.draft-row .badge.ws{display:inline-flex}}
@media(max-width:899px){.draft-row{grid-template-columns:44px minmax(0,1fr)}.draft-row:has(>.row-select:not([hidden])){grid-template-columns:28px 44px minmax(0,1fr)}.draft-row:has(>.row-select:not([hidden])) .row-meta{grid-column:3}.draft-row .row-meta{grid-column:2;justify-content:flex-start;padding:0 0 8px;gap:4px 6px}.draft-row.shared{grid-template-columns:minmax(0,1fr)}.draft-row.shared .row-meta{grid-column:1}.row-meta time{text-align:left;min-width:0}.row-main{padding:8px 0 2px}}
@media(max-width:700px){.pill,.badge{white-space:normal;height:auto;min-height:22px;overflow-wrap:anywhere}.draft-row .row-desc{display:none}.draft-row .pill.slug,.draft-row .vis,.draft-row form.archive,.draft-row .copy-url{display:none}}
.detail-head{display:grid;grid-template-columns:auto minmax(0,1fr);gap:4px 4px;align-items:start;margin-bottom:8px}
.detail-head h1{padding-top:6px;overflow-wrap:anywhere}
.detail-head form{margin:0}
.detail-sub{margin:0 0 16px 48px;color:var(--muted)}
.tag-editor{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:0 0 20px 48px}
.tag-editor form{margin:0;display:inline-flex;gap:6px;align-items:center}
.tag-editor .pill button{background:none;border:0;color:var(--muted);padding:0 0 0 2px;min-height:0;font-size:13px;line-height:1}
.tag-editor .pill button:hover{color:var(--danger)}
.tag-editor input{width:140px;height:28px;font-size:13px}
.links{display:flex;gap:8px;flex-wrap:wrap;margin:0 0 8px 48px}
@media(max-width:700px){.detail-sub,.tag-editor,.links{margin-left:0}.tag-editor input{font-size:16px}}
`;

export const adaptiveCss = `
@media(max-width:700px),(max-height:480px){.page-head{margin-bottom:8px}.tabs{flex-wrap:nowrap;gap:0;margin-bottom:4px;align-items:stretch}.tab{min-height:44px;padding:0 8px;font-size:13px;gap:4px;flex:none;white-space:nowrap}.tab[data-more]{display:none}.views-more{display:block;position:relative;flex:none;margin:0 0 -1px auto}.toolbar{position:relative;flex-wrap:nowrap;gap:8px;min-height:48px;padding:2px 0;margin:0 0 4px}.search{flex:1 1 auto}.search input{height:44px;font-size:16px}.filters-menu{display:block;flex:none;margin:0}.filters-sheet{display:none}.filters-menu[open]+.filters-sheet{display:grid;grid-template-columns:minmax(0,1fr) 44px;align-items:end;gap:10px 8px;position:absolute;top:calc(100% + 4px);right:0;z-index:20;width:min(340px,100%);max-height:min(65svh,360px);overflow-y:auto;padding:12px;background:var(--bg);border:1px solid var(--border-strong);border-radius:var(--radius);box-shadow:0 10px 40px rgba(0,0,0,.18)}.filters-sheet>*{grid-column:1/-1}.filters-sheet .field{display:flex;flex-direction:column;align-items:stretch;gap:4px;margin:0}.filters-sheet .field:first-of-type{grid-column:1}.filters-sheet .field select{width:100%;height:44px;font-size:16px}.filters-sheet .dir{grid-column:2;width:44px;min-height:44px}.filters-sheet .sheet-facets{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.filters-sheet .sheet-facets .label{width:100%;font-size:12px;color:var(--muted)}.filters-sheet .apply,.filters-sheet .clear{min-height:44px}.filters-sheet .clear{display:flex;align-items:center;justify-content:center}.list{container-type:inline-size}.draft-row,.draft-row.shared,.draft-row:has(>.row-select:not([hidden])){min-height:48px;padding-top:0;padding-bottom:0}.draft-row{grid-template-columns:44px minmax(0,1fr) auto}.draft-row.shared{grid-template-columns:minmax(0,1fr) auto}.draft-row:has(>.row-select:not([hidden])){grid-template-columns:32px 44px minmax(0,1fr) auto}.draft-row .row-meta,.draft-row.shared .row-meta,.draft-row:has(>.row-select:not([hidden])) .row-meta{grid-column:auto;flex-wrap:nowrap;justify-content:flex-end;padding:0;gap:8px}.row-main{padding:0}.draft-row .row-meta>:not(time):not(.details):not(.share-link){display:none}.draft-row .row-meta .pill{height:22px;min-height:0;max-width:160px;overflow:hidden}.row-meta time{white-space:nowrap;text-align:right}}
@container(max-width:380px){.list .draft-row:has(.share-link) .row-meta>time{display:none}}
@container(max-width:340px){.list .draft-row .share-link .dot{display:none}}
@container(min-width:520px){.list .draft-row .row-meta>a.pill:first-child{display:inline-flex}}
@container(min-width:720px){.list .draft-row .row-meta>.ver,.list .draft-row .row-meta>.vis{display:inline-flex}}
@media(max-width:480px),(max-height:480px){.page-head{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}.tab:not([aria-current]) .num{display:none}.facets{margin:0 0 4px}.facets:not(:has(.pill.on)),.facets .label,.facets .pill:not(.on){display:none}.section-head{margin:8px 0 4px}.shelf{display:flex;align-items:center;gap:8px;margin:0 0 4px;min-width:0}.shelf .section-head{display:contents}.shelf h2{flex:none;font-size:13px}.shelf .section-head a{order:2;flex:none;font-size:13px;white-space:nowrap}}
@media(max-width:480px) and (min-height:481px){.shelf{min-height:40px;max-height:44px}.shelf-grid{order:1;display:flex;flex:1 1 auto;min-width:0;gap:6px}.pin{display:block;flex:0 1 auto;min-width:0;min-height:0;height:32px;padding:0 10px;border-radius:999px}.pin:nth-child(n+3 of .pin:not([hidden])),.pin form,.pin .pin-meta,.pin .details{display:none}.pin-title{font-size:13px;line-height:30px;max-height:30px}}
@media(min-width:481px) and (max-width:700px) and (min-height:481px){main{padding-top:16px}.pin:nth-child(n+5 of .pin:not([hidden])){display:none}}
@media(min-width:701px) and (max-height:640px){.shelf-grid{grid-template-columns:repeat(3,minmax(0,1fr))}.pin:nth-child(n+4 of .pin:not([hidden])){display:none}}
@media(max-height:480px){.shelf{height:32px}.shelf-grid{display:none}#dashboard-root{display:flex;flex-wrap:wrap;align-items:flex-start;column-gap:8px}#dashboard-root>*{flex:1 1 100%;min-width:0}#dashboard-root>.tabs{flex:0 0 auto;border-bottom:0;margin:0}#dashboard-root>.toolbar{flex:1 1 200px;margin:0}.draft-row,.draft-row.shared,.draft-row:has(>.row-select:not([hidden])){min-height:44px}.section-head{margin:4px 0 2px}}
@media(max-height:480px) and (min-width:560px){.shelf{position:absolute;top:0;left:50%;transform:translateX(-50%);z-index:6;height:44px;margin:0;max-width:calc(100vw - 400px)}}
@media(hover:none),(pointer:coarse){.tab{min-height:44px}.search input,.field select,.bulk-bar input,.tag-editor input{height:44px}.bulk-bar input,.tag-editor input,.palette input{font-size:16px}.dir{width:44px;min-height:44px}main button:not(.pill),main .button,main .button.sm,.bulk-bar button,.toast button{min-height:44px}}
@media(hover:hover) and (pointer:fine) and (min-width:701px){.search kbd{display:inline-block}.search input{padding-right:44px}}
@media(hover:hover) and (pointer:fine) and (min-width:1024px){.shortcut-hints{display:flex}}
@media(max-width:700px),(max-height:500px),(hover:none),(pointer:coarse){.bulk-bar{top:0;bottom:auto;left:0;right:0;transform:none;width:auto;max-width:none;border-width:0 0 1px;border-radius:0;padding:calc(6px + env(safe-area-inset-top, 0px)) 12px 6px;box-shadow:0 6px 24px rgba(0,0,0,.14)}.toasts,.has-bulk .toasts{bottom:calc(64px + env(safe-area-inset-bottom, 0px))}}
`;

export const shareCss = `
.share-link{position:relative;display:inline-flex;align-items:center;gap:6px;min-height:28px;padding:0 9px;border:1px solid var(--border-strong);border-radius:6px;color:var(--text);font-size:13px;font-weight:500;white-space:nowrap}
.share-link:hover{background:var(--hover);text-decoration:none}
.share-summary{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px 16px;margin:16px 0 0 48px;padding:12px 16px;border:1px solid var(--border);border-radius:var(--radius);background:var(--surface)}
.share-summary .sp-audience{flex:1 1 240px;display:flex;align-items:center;gap:8px;margin:0;font-size:14px;line-height:1.35;min-width:0}
.share-summary .sp-audience .badge{flex:none}
.share-summary .actions{flex:0 1 auto;flex-wrap:nowrap}
.share-summary .actions>*{height:36px;min-height:36px;padding:0 14px;font-size:14px;border-radius:8px;margin:0}
.share-summary .actions>.share-link{gap:6px}
.share-page{max-width:720px}
.share-title{overflow-wrap:anywhere}
.share-role{margin:6px 0 0}
.sp{--sp-h:36px;--sp-r:8px;--sp-x:20px;padding:0;margin:16px 0 0;overflow:visible}
.sp details{margin:0}
.sp form{margin:0}
.sp-top{display:block}
.sp-head{display:flex;align-items:center;gap:10px;min-width:0;height:52px;padding:0 var(--sp-x);border-bottom:1px solid var(--border)}
.sp-head h2{flex:1 1 auto;min-width:0;margin:0;font-size:15px;font-weight:600;line-height:20px;letter-spacing:-.01em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;outline:none}
.sp-head h2:has(.sheet-title) .sp-kicker,.sheet-title>[aria-hidden]{color:var(--muted);font-weight:500}
.sp-back{display:none;flex:none;align-items:center;gap:4px;min-height:44px;color:var(--muted);font-size:14px;font-weight:500;white-space:nowrap}
.sp-back:hover{color:var(--text);text-decoration:none}
.sheet-close{flex:none;position:relative;background:none;border:0;color:var(--muted);width:44px;height:44px;min-height:44px;padding:0;font-size:22px;font-weight:400;border-radius:8px}
.sheet-close:hover{color:var(--text);background:var(--hover);opacity:1}
.sp-actions{display:flex;align-items:center;gap:8px;padding:12px var(--sp-x)}
.sp .sp-actions>button,.sp .sp-actions>.button,.sp .sp-actions>input{position:relative;box-sizing:border-box;height:var(--sp-h);min-height:var(--sp-h);margin:0;padding:0 14px;border-radius:var(--sp-r);font-size:14px;line-height:1}
.sp .sp-actions>.sp-copy{flex:1 1 auto;min-width:0}
.sp .sp-actions>.sp-native{flex:none}
.sp .sp-actions>.sp-open{flex:none;width:var(--sp-h);padding:0;font-size:16px}
.sp .sp-actions>.sp-url{order:-1;flex:1 1 200px;width:auto;min-width:0;max-width:none;padding:0 10px;-webkit-user-select:all;user-select:all;color:var(--muted)}
.js-ready .sp .sp-actions>.sp-url{display:none}
.sp-main{display:flex;flex-direction:column}
.sp-left{display:contents}
.sp-audience{order:0;margin:0;padding:0 var(--sp-x) 12px;font-size:13px;line-height:1.35;color:var(--muted);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere}
.sp-audience:empty{display:none}
.sp-access{order:1;display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:56px;padding:0 var(--sp-x);border-top:1px solid var(--border)}
.sp .sp-label{display:inline;margin:0;font-size:14px;font-weight:500;white-space:nowrap}
.sp .sp-access select{flex:0 1 auto;width:auto;min-width:0;max-width:62%;height:var(--sp-h);padding:0 10px;border-radius:var(--sp-r);font-weight:500}
.sp .sp-access .sp-save{flex:none;height:var(--sp-h);min-height:var(--sp-h);border-radius:var(--sp-r)}
.js-ready .sp .sp-save{display:none}
.sp-right{order:2;display:flex;flex-direction:column;gap:8px;min-width:0;padding:12px var(--sp-x) 4px;border-top:1px solid var(--border)}
.sp-add{display:flex;align-items:center;gap:8px}
.sp .sp-add input[name=value]{flex:1 1 auto;width:auto;min-width:0;max-width:none;height:var(--sp-h);padding:0 12px;border-radius:var(--sp-r)}
.sp .sp-add>button{flex:none;height:var(--sp-h);min-height:var(--sp-h);margin:0;padding:0 16px;border-radius:var(--sp-r)}
.sp-suggest{display:flex;flex-wrap:nowrap;gap:6px;overflow-x:auto;overscroll-behavior-x:contain;scrollbar-width:none}
.sp-suggest::after{content:"";position:sticky;right:0;flex:none;width:1px;margin-left:-7px;box-shadow:-10px 0 14px 10px var(--bg);pointer-events:none}
.sp-suggest::-webkit-scrollbar{display:none}
.sp-suggest:empty,.sp-suggest[hidden]{display:none}
.sp-suggest form,.sp-chips form{display:contents}
.sp .chip{flex:none;display:inline-flex;align-items:center;gap:4px;height:32px;min-height:32px;margin:0;padding:0 12px;border:1px solid var(--border);border-radius:999px;background:var(--surface);color:var(--text);font-size:13px;font-weight:500;white-space:nowrap;line-height:1}
.sp .chip:hover{background:var(--hover);opacity:1}
.sp .chip[aria-pressed=true]{background:var(--text);color:var(--bg);border-color:var(--text)}
.sp .chip>[aria-hidden],.sp .chip .num{color:var(--muted);font-weight:400}
.sp .chip[aria-pressed=true] .num{color:inherit;opacity:.72}
.sp-grants{list-style:none;margin:0;padding:0}
.sp-grant{display:flex;align-items:center;justify-content:space-between;gap:10px;min-height:52px;padding:4px 0;border-top:1px solid var(--border)}
.sp-av{flex:none;width:28px;height:28px;border-radius:50%;display:grid;place-items:center;background:var(--hover);color:var(--text);font-size:11px;font-weight:600;letter-spacing:.02em}
.sp-who{flex:1;min-width:0;display:flex;flex-direction:column;justify-content:center;gap:2px}
.sp-name,.sp-sub{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sp-name{font-size:14px;font-weight:500;line-height:18px}
.sp-sub{font-size:12px;line-height:16px;color:var(--muted)}
.sp-none{padding:14px 0;border-top:1px solid var(--border);color:var(--muted);font-size:13px}
.sp-role-menu{position:relative;flex:none}
.sp-role-trigger{position:relative;display:inline-flex;align-items:center;justify-content:space-between;gap:8px;box-sizing:border-box;min-width:92px;height:36px;padding:0 10px 0 12px;border:1px solid var(--border-strong);border-radius:8px;background:var(--bg);color:var(--text);font-size:14px;font-weight:500;line-height:1;list-style:none;white-space:nowrap}
.sp-role-trigger::-webkit-details-marker{display:none}
.sp-role-trigger::after{content:"";position:absolute;inset:-5px 0}
.sp-role-trigger:hover,.sp-role-menu[open]>.sp-role-trigger{background:var(--hover);color:var(--text)}
.sp-caret{flex:none;width:6px;height:6px;margin-right:2px;border-right:1.5px solid var(--muted);border-bottom:1.5px solid var(--muted);transform:translateY(-25%) rotate(45deg)}
.sp-menu{position:absolute;right:0;top:calc(100% + 4px);z-index:20;display:flex;flex-direction:column;min-width:184px;padding:4px;background:var(--bg);border:1px solid var(--border-strong);border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,.16)}
.sp-menu.up{top:auto;bottom:calc(100% + 4px)}
.sp-menu .sp-role{display:flex;flex-direction:column}
.sp .sp-menu button{justify-content:space-between;width:100%;height:40px;min-height:40px;padding:0 12px;background:none;border:0;border-radius:6px;color:var(--text);font-size:14px;font-weight:400}
.sp .sp-menu button:hover{background:var(--hover);opacity:1}
.sp .sp-menu button[aria-pressed=true]{font-weight:500}
.sp .sp-menu button[aria-pressed=true]::after{content:"✓";color:var(--text)}
.sp-menu .sp-x{margin-top:4px;padding-top:4px;border-top:1px solid var(--border)}
.sp .sp-menu .sp-x button{color:var(--danger)}
.sp-more{order:3;border-top:1px solid var(--border)}
.sp-more[hidden]{display:none}
.sp-more>summary{display:flex;align-items:center;justify-content:space-between;gap:10px;height:44px;padding:0 var(--sp-x);list-style:none;color:var(--muted);font-size:13px}
.sp-more>summary::-webkit-details-marker{display:none}
.sp-more-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.sp-chev{flex:none;font-size:16px;line-height:1;transition:transform .15s}
.sp-more[open] .sp-chev{transform:rotate(90deg)}
.sp-more-body{display:flex;flex-direction:column;gap:12px;padding:0 var(--sp-x) 14px}
.sp-more .sp-label{display:block;margin:0 0 6px;font-size:12px;color:var(--muted)}
.sp-chips{display:flex;flex-wrap:wrap;gap:6px}
.sp-seen{margin:0;font-size:13px}
.sp-seen-list{display:block;color:var(--muted);overflow-wrap:anywhere}
dialog.share-sheet{width:100%;max-width:none;max-height:min(88dvh,calc(100dvh - 24px));margin:auto 0 0;padding:0 0 env(safe-area-inset-bottom, 0px);overflow-y:auto;overscroll-behavior:contain;border-width:1px 0 0;border-radius:14px 14px 0 0}
dialog.share-sheet[open]{display:block}
.share-sheet .sp{margin:0;border:0;border-radius:0}
.share-sheet .sp-top{position:sticky;top:0;z-index:3;background:var(--bg)}
.share-sheet .sp-head{padding-right:4px}
.sheet-title{overflow:hidden;text-overflow:ellipsis}
@media(min-width:701px) and (min-height:481px){.share-page .sp-head .sheet-title{display:none}}
@media(min-width:701px) and (min-height:481px){dialog.share-sheet{width:min(440px,100%);height:100dvh;max-height:none;margin:0 0 0 auto;border-width:0 0 0 1px;border-radius:0}}
@media(max-width:700px){.sp{--sp-x:14px}.sp-head{height:44px}.sp-actions{padding:8px var(--sp-x)}.share-summary{margin-left:0}.share-summary .actions{flex:1 1 100%}.share-summary .actions>.sp-copy{flex:1 1 auto}.draft-row .row-meta .share-link{display:inline-flex}}
@media(max-width:480px),(max-height:480px){.sp-av{display:none}}
@media(pointer:coarse){.draft-row{-webkit-touch-callout:none}}
@media(hover:none),(pointer:coarse){.sp{--sp-h:44px;--sp-r:10px}.sp .chip{height:36px;min-height:36px}.sp .sp-menu button{height:44px;min-height:44px}.share-summary .actions>*{height:44px;min-height:44px;border-radius:10px}.share-link::after{content:"";position:absolute;inset:-9px -3px}}
@media(max-width:700px),(max-height:480px){body:has(.share-page) .top{display:none}body:has(.share-page) main{padding:0 0 calc(64px + env(safe-area-inset-bottom, 0px))}.share-crumb,.share-role{display:none}.share-title{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}.share-page{max-width:none}.share-page .sp{--sp-x:14px;margin:0;border:0;border-radius:0}.share-page .sp-back{display:inline-flex}.share-page .sp-head{height:44px}}
@media(max-height:480px) and (min-width:481px){.sp{--sp-h:36px;--sp-r:8px;--sp-x:14px}dialog.share-sheet{width:min(760px,calc(100vw - 24px));height:calc(100dvh - 16px);max-height:none;margin:auto;padding:0;overflow:hidden;border-width:1px;border-radius:12px}dialog.share-sheet[open]{display:flex;flex-direction:column}.share-sheet .sp{flex:1 1 auto}.share-sheet .sp,.share-page .sp{display:flex;flex-direction:column;min-height:0}.share-page .sp{height:calc(100dvh - 64px - env(safe-area-inset-bottom, 0px))}.sp-top{display:flex;align-items:center;gap:8px;flex:none;height:48px;padding:0 12px;border-bottom:1px solid var(--border)}.share-sheet .sp-top{position:static;padding-right:4px}.sp-head{display:contents}.sp-back{order:0}.sp-head h2{order:1}.sp-actions{order:2;flex:none;gap:6px;padding:0}.sheet-close{order:3;width:36px;height:36px;min-height:36px;font-size:20px}.sp .sp-actions>.sp-copy{flex:none;padding:0 12px;font-size:13px}.sp .sp-actions>.sp-native{padding:0 12px;font-size:13px}.sp .sp-add>button{position:relative}.sp .sp-actions>button::after,.sp .sp-actions>.button::after,.sp .sp-add>button::after,.sheet-close::after{content:"";position:absolute;inset:-5px 0}.sp-main{flex:1 1 auto;min-height:0;display:grid;grid-template-columns:minmax(0,44fr) minmax(0,56fr)}.sp-col{display:flex;flex-direction:column;min-width:0;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:12px 14px 14px}.sp-left{gap:10px}.sp-right{gap:8px;border-top:0;border-left:1px solid var(--border)}.sp-audience{padding:0}.sp-access{flex-direction:column;align-items:stretch;justify-content:flex-start;gap:6px;min-height:0;padding:0;border:0}.sp-access .sp-label{font-size:12px;font-weight:500;color:var(--muted)}.sp .sp-access select{width:100%;max-width:none}.sp-more{margin-top:auto;border:0}.sp-more>summary{height:40px;padding:0}.sp-more-body{padding:0 0 4px}.sp .chip{height:30px;min-height:30px}.sp-grant{min-height:48px}.sp-role-trigger{height:32px;min-width:88px}.sp-role-trigger::after{inset:-7px 0}}
.kb-open .sp-actions,.kb-open .sp-audience,.kb-open .sp-access,.kb-open .sp-more{display:none}
.kb-open .sp-left{display:none}
.kb-open .sp-main{grid-template-columns:minmax(0,1fr)}
.kb-open .sp-right{border-left:0}
.kb-open dialog.share-sheet{inset:var(--vvt, 0px) 0 auto;height:auto;max-height:var(--vvh, 100dvh);margin:0 auto;border-radius:0 0 12px 12px}
.kb-open .toasts{top:calc(8px + env(safe-area-inset-top, 0px));bottom:auto}
`;

export const connectCss = `
.connect{max-width:760px}
.connect .page-head{margin-bottom:4px}
.connect section.card{margin:16px 0}
.connect section.featured{border-color:var(--border-strong);box-shadow:0 0 0 1px var(--border-strong)}
.connect h2{font-size:16px}
.connect h3{font-size:13px;font-weight:600}
.connect .meta{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin:8px 0 12px}
.connect .meta .label{color:var(--muted);font-size:13px}
.copy-card{border:1px solid var(--border);border-radius:var(--radius);padding:12px;margin:12px 0;min-width:0;background:var(--bg)}
.copy-head{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:32px}
.copy-head h3{margin:0}
.copy-card pre{margin:8px 0 0;padding:12px;font-size:12.5px;line-height:1.55;max-width:100%;user-select:all;-webkit-user-select:all}
.variant-toggle{position:relative;width:18px;height:18px;margin:0 8px 0 0;padding:0;vertical-align:middle;accent-color:var(--text)}
.toggle-label{display:inline-flex;align-items:center;min-height:36px;margin:4px 0 0;font-weight:400;font-size:13px;color:var(--muted);cursor:pointer}
.variant-browser{display:none}
.variant-toggle:checked~.variant-code{display:none}
.variant-toggle:checked~.variant-browser{display:block}
.connect-timer{display:flex;flex-wrap:wrap;align-items:baseline;gap:4px 8px;margin:4px 0 8px}
.connect-timer time{font-size:20px;font-weight:600;letter-spacing:-.02em}
.connect-minted.expired pre:not(.variant-browser){opacity:.45}
.connect-minted.expired .connect-timer time{color:var(--danger)}
.banner{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px;padding:8px 12px;margin:0 0 12px;border:1px solid var(--border);border-radius:var(--radius);background:var(--surface);font-size:13px}
.banner a{text-decoration:underline;text-underline-offset:3px}
.empty .actions{justify-content:center}
.confirm{display:flex;align-items:flex-start;gap:8px;font-weight:400;font-size:14px;margin:12px 0;cursor:pointer}
.confirm input{width:18px;height:18px;flex:none;margin:2px 0 0;padding:0;accent-color:var(--text)}
@media(max-width:480px),(max-height:480px){.page-head .button{display:none}.connect .page-head{position:static;width:auto;height:auto;margin:8px 0 4px;overflow:visible;clip-path:none;white-space:normal}.connect section.card{padding:14px;margin:12px 0}.copy-card{padding:10px}.copy-card pre{padding:10px;font-size:12px}}
@media(hover:none),(pointer:coarse){.toggle-label,.confirm{min-height:44px;align-items:center}.confirm input{margin:0}.variant-toggle::after{content:"";position:absolute;inset:-13px}}
`;
