"""Server-rendered HTML for the Pressbed web dashboard and sign-in pages.

Every page uses one inline Geist style sheet. A management page with a script nonce also
loads ``dashboard.js``, which adds instant actions. Every action also works without the script.
"""
from __future__ import annotations

import html
import re
import sys
import shlex
from datetime import UTC, datetime, timedelta
from urllib.parse import quote, urlencode, urlparse

import pressbed_brand
from tailplan_ui.color import solve as ui_solve
from tailplan_ui.color import tokens as ui_tokens
from tailplan_web.assets import asset_url

__all__ = [
    "WEB_CSS", "VISIBILITY_LABELS", "THEMES", "esc", "csrf_field", "web_page", "render_login",
    "external_link", "sharing_badges", "render_dashboard", "render_sharing", "render_share_page",
    "render_share_summary", "share_access_options", "share_back_label", "SHARE_ACCESS_LABELS",
    "render_activate", "render_detail", "render_keys", "render_key", "render_connect", "connect_commands",
    "connect_specs",
]

THEMES = ("system", "light", "dark")


def _graphite_vars(mode: str) -> str:
    """Build Pigment graphite and shadcn role declarations for one mode."""
    t = ui_tokens.mode_tokens("theme", "graphite", mode)
    danger_fg = ui_solve.oklch_hex(1.0, 0.0, 0.0)
    danger_bg = ui_solve.solve_lightness(t["destructive"], [danger_fg], ui_solve.TEXT_TARGET, toward=ui_solve.DARK)
    mark_mix = "16%" if mode == ui_solve.LIGHT else "24%"
    focus_mix = "48%" if mode == ui_solve.LIGHT else "56%"
    pairs = (
        ("background", t["background"]),
        ("foreground", t["foreground"]),
        ("card", t["card"]),
        ("muted-surface", t["muted"]),
        ("muted-foreground", t["muted-foreground"]),
        ("border", t["border"]),
        ("border-strong", t["border-strong"]),
        ("primary", t["primary"]),
        ("primary-foreground", t["primary-foreground"]),
        ("destructive", t["destructive"]),
        ("warning", t["warning"]),
        ("info", t["info"]),
        ("ring", t["info"]),
        ("bg", t["background"]),
        ("surface", t["card"]),
        ("hover", t["muted"]),
        ("text", t["foreground"]),
        ("muted", t["muted-foreground"]),
        ("accent", t["info"]),
        ("star", t["warning"]),
        ("danger", t["destructive"]),
        ("danger-bg", danger_bg),
        ("danger-fg", danger_fg),
        ("mark-bg", f"color-mix(in oklab,{t['info']} {mark_mix},transparent)"),
        ("focus", f"color-mix(in oklab,{t['info']} {focus_mix},transparent)"),
    )
    return ";".join(f"--{name}:{value}" for name, value in pairs) + f";color-scheme:{mode}"


_LIGHT = _graphite_vars(ui_solve.LIGHT)
_DARK = _graphite_vars(ui_solve.DARK)

_BASE_CSS = """
:root{%(light)s;--sans:"Geist",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;--mono:"Geist Mono",ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;--radius:8px}
@media(prefers-color-scheme:dark){:root:not([data-theme=light]){%(dark)s}}
:root[data-theme=dark]{%(dark)s}
*{box-sizing:border-box}
[hidden]{display:none!important}
html{-webkit-text-size-adjust:100%%;text-size-adjust:100%%;background:var(--bg);scroll-padding-top:64px}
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
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%%);white-space:nowrap;border:0}
.muted,small{color:var(--muted)}
.wrap{width:100%%;max-width:1200px;margin:0 auto;padding:0 24px}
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
main{display:block;width:100%%;max-width:1200px;margin:0 auto;padding:32px 24px calc(64px + env(safe-area-inset-bottom, 0px))}
.narrow{max-width:560px}
.lead{margin-top:8px}.after{margin-top:12px}.flush{margin:0}.crumb{margin:0 0 12px}.pin-body{min-width:0}
button,.button{font:inherit;font-size:14px;font-weight:500;background:var(--text);color:var(--bg);border:1px solid var(--text);border-radius:6px;padding:0 14px;min-height:36px;cursor:pointer;text-decoration:none;display:inline-flex;align-items:center;justify-content:center;gap:6px;line-height:1}
button:hover,.button:hover{opacity:.88;text-decoration:none}
button.secondary,.button.secondary{background:var(--bg);color:var(--text);border-color:var(--border-strong)}
button.secondary:hover,.button.secondary:hover{background:var(--hover);opacity:1}
button.danger{background:var(--danger-bg);border-color:var(--danger-bg);color:var(--danger-fg)}
button.sm,.button.sm{min-height:28px;padding:0 10px;font-size:13px}
input,select{font:inherit;font-size:14px;padding:0 10px;height:36px;border:1px solid var(--border-strong);border-radius:6px;width:100%%;max-width:600px;background:var(--bg);color:var(--text)}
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
.table-wrap{width:100%%;overflow-x:auto;border:1px solid var(--border);border-radius:var(--radius)}
table{width:100%%;border-collapse:collapse}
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
.pill{display:inline-flex;align-items:center;gap:4px;height:22px;padding:0 8px;border:1px solid var(--border);border-radius:999px;font-size:12px;color:var(--muted);background:var(--bg);white-space:nowrap;max-width:100%%}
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
.dot{width:6px;height:6px;border-radius:50%%;background:var(--muted);display:inline-block;flex:none}
.dot.vis-link{background:var(--star)}
.dot.vis-authenticated,.dot.vis-workspace{background:var(--accent)}
mark{background:var(--mark-bg);color:inherit;border-radius:3px;padding:0 1px}
kbd{font-size:11px;color:var(--muted);border:1px solid var(--border);border-radius:4px;padding:0 5px;line-height:18px;background:var(--surface)}
@media(max-width:700px){.wrap{padding:0 16px}main{padding:20px 16px calc(64px + env(safe-area-inset-bottom, 0px))}.table-wrap{border:0;border-radius:0}.table-wrap table,.table-wrap tbody,.table-wrap tr,.table-wrap td{display:block;width:100%%}.table-wrap thead{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%%)}.table-wrap tr{border:1px solid var(--border);border-radius:var(--radius);margin-bottom:10px}.table-wrap td{max-width:none;min-width:0;border-bottom:0}.table-wrap td+td{border-top:1px solid var(--border)}.table-wrap td[data-label]::before{content:attr(data-label);display:block;font-size:12px;font-weight:500;color:var(--muted);font-family:var(--sans)}}
[id^="d-"]{scroll-margin-top:8px}
@media(max-width:700px),(max-height:480px){html{scroll-padding-top:8px}.top{border-bottom:0;box-shadow:inset 0 -1px 0 var(--border)}.top .wrap{flex-wrap:nowrap;min-height:44px;padding:4px 12px;gap:8px}.brand{flex:none;white-space:nowrap}.nav{flex-wrap:nowrap;gap:2px;flex:none}.nav a{padding:6px 8px;white-space:nowrap}.account{flex-wrap:nowrap;gap:6px;flex:0 1 auto;min-width:0}.account .sm{white-space:nowrap}.theme-switch button{min-height:0;width:30px;height:30px}.who{display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical;overflow:hidden;max-height:20px;min-width:0;overflow-wrap:anywhere}main{padding:4px 12px calc(64px + env(safe-area-inset-bottom, 0px))}}
@media(max-width:480px),(max-height:480px){.who{display:none}}
@media(max-width:480px),(max-width:700px) and (max-height:480px){.brand span{display:none}}
@media(max-width:480px){.nav a[aria-current=page]{display:none}}
@media(max-width:480px),(hover:none),(pointer:coarse){input,select,textarea{font-size:16px}}
"""

_DASH_CSS = """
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
.views-sheet{position:absolute;right:0;top:100%%;z-index:20;min-width:180px;display:flex;flex-direction:column;padding:4px;background:var(--bg);border:1px solid var(--border-strong);border-radius:var(--radius);box-shadow:0 10px 40px rgba(0,0,0,.18)}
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
.draft-row{display:grid;grid-template-columns:44px minmax(0,1fr) fit-content(58%%);align-items:center;gap:0 8px;padding:1px 12px 1px 0;min-height:46px;border-bottom:1px solid var(--border)}
.draft-row:last-child{border-bottom:0}
.draft-row:hover{background:var(--surface)}
.draft-row:target{background:var(--hover)}
.draft-row form{margin:0}
.draft-row.shared{padding-left:16px;grid-template-columns:minmax(0,1fr) fit-content(58%%)}
.draft-row:has(>.row-select:not([hidden])){grid-template-columns:28px 44px minmax(0,1fr) fit-content(58%%)}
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
.float{position:fixed;left:50%%;transform:translateX(-50%%);z-index:30;max-width:calc(100vw - 32px)}
.toasts{bottom:20px;display:flex;flex-direction:column;align-items:center;gap:8px;pointer-events:none}
.has-bulk .toasts{bottom:88px}
.toast{pointer-events:auto;display:flex;align-items:center;gap:10px;max-width:100%%;padding:6px 6px 6px 14px;min-height:40px;border-radius:var(--radius);background:var(--text);color:var(--bg);font-size:13px;box-shadow:0 8px 30px rgba(0,0,0,.2);overflow-wrap:anywhere}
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
"""

# Adaptive density: the layout is a function of width, height, and pointer.
# Compact is <= 480px, narrow is 481-700px, desktop is >= 701px. Short is <= 480px high.
# These bands stay clear of the widths that a Safari side strip toggles between (382-466, 594-678).
_ADAPTIVE_CSS = """
@media(max-width:700px),(max-height:480px){.page-head{margin-bottom:8px}.tabs{flex-wrap:nowrap;gap:0;margin-bottom:4px;align-items:stretch}.tab{min-height:44px;padding:0 8px;font-size:13px;gap:4px;flex:none;white-space:nowrap}.tab[data-more]{display:none}.views-more{display:block;position:relative;flex:none;margin:0 0 -1px auto}.toolbar{position:relative;flex-wrap:nowrap;gap:8px;min-height:48px;padding:2px 0;margin:0 0 4px}.search{flex:1 1 auto}.search input{height:44px;font-size:16px}.filters-menu{display:block;flex:none;margin:0}.filters-sheet{display:none}.filters-menu[open]+.filters-sheet{display:grid;grid-template-columns:minmax(0,1fr) 44px;align-items:end;gap:10px 8px;position:absolute;top:calc(100%% + 4px);right:0;z-index:20;width:min(340px,100%%);max-height:min(65svh,360px);overflow-y:auto;padding:12px;background:var(--bg);border:1px solid var(--border-strong);border-radius:var(--radius);box-shadow:0 10px 40px rgba(0,0,0,.18)}.filters-sheet>*{grid-column:1/-1}.filters-sheet .field{display:flex;flex-direction:column;align-items:stretch;gap:4px;margin:0}.filters-sheet .field:first-of-type{grid-column:1}.filters-sheet .field select{width:100%%;height:44px;font-size:16px}.filters-sheet .dir{grid-column:2;width:44px;min-height:44px}.filters-sheet .sheet-facets{display:flex;flex-wrap:wrap;gap:6px;align-items:center}.filters-sheet .sheet-facets .label{width:100%%;font-size:12px;color:var(--muted)}.filters-sheet .apply,.filters-sheet .clear{min-height:44px}.filters-sheet .clear{display:flex;align-items:center;justify-content:center}.list{container-type:inline-size}.draft-row,.draft-row.shared,.draft-row:has(>.row-select:not([hidden])){min-height:48px;padding-top:0;padding-bottom:0}.draft-row{grid-template-columns:44px minmax(0,1fr) auto}.draft-row.shared{grid-template-columns:minmax(0,1fr) auto}.draft-row:has(>.row-select:not([hidden])){grid-template-columns:32px 44px minmax(0,1fr) auto}.draft-row .row-meta,.draft-row.shared .row-meta,.draft-row:has(>.row-select:not([hidden])) .row-meta{grid-column:auto;flex-wrap:nowrap;justify-content:flex-end;padding:0;gap:8px}.row-main{padding:0}.draft-row .row-meta>:not(time):not(.details):not(.share-link){display:none}.draft-row .row-meta .pill{height:22px;min-height:0;max-width:160px;overflow:hidden}.row-meta time{white-space:nowrap;text-align:right}}
@container(max-width:380px){.list .draft-row:has(.share-link) .row-meta>time{display:none}}
@container(max-width:340px){.list .draft-row .share-link .dot{display:none}}
@container(min-width:520px){.list .draft-row .row-meta>a.pill:first-child{display:inline-flex}}
@container(min-width:720px){.list .draft-row .row-meta>.ver,.list .draft-row .row-meta>.vis{display:inline-flex}}
@media(max-width:480px),(max-height:480px){.page-head{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%%);white-space:nowrap;border:0}.tab:not([aria-current]) .num{display:none}.facets{margin:0 0 4px}.facets:not(:has(.pill.on)),.facets .label,.facets .pill:not(.on){display:none}.section-head{margin:8px 0 4px}.shelf{display:flex;align-items:center;gap:8px;margin:0 0 4px;min-width:0}.shelf .section-head{display:contents}.shelf h2{flex:none;font-size:13px}.shelf .section-head a{order:2;flex:none;font-size:13px;white-space:nowrap}}
@media(max-width:480px) and (min-height:481px){.shelf{min-height:40px;max-height:44px}.shelf-grid{order:1;display:flex;flex:1 1 auto;min-width:0;gap:6px}.pin{display:block;flex:0 1 auto;min-width:0;min-height:0;height:32px;padding:0 10px;border-radius:999px}.pin:nth-child(n+3 of .pin:not([hidden])),.pin form,.pin .pin-meta,.pin .details{display:none}.pin-title{font-size:13px;line-height:30px;max-height:30px}}
@media(min-width:481px) and (max-width:700px) and (min-height:481px){main{padding-top:16px}.pin:nth-child(n+5 of .pin:not([hidden])){display:none}}
@media(min-width:701px) and (max-height:640px){.shelf-grid{grid-template-columns:repeat(3,minmax(0,1fr))}.pin:nth-child(n+4 of .pin:not([hidden])){display:none}}
@media(max-height:480px){.shelf{height:32px}.shelf-grid{display:none}#dashboard-root{display:flex;flex-wrap:wrap;align-items:flex-start;column-gap:8px}#dashboard-root>*{flex:1 1 100%%;min-width:0}#dashboard-root>.tabs{flex:0 0 auto;border-bottom:0;margin:0}#dashboard-root>.toolbar{flex:1 1 200px;margin:0}.draft-row,.draft-row.shared,.draft-row:has(>.row-select:not([hidden])){min-height:44px}.section-head{margin:4px 0 2px}}
@media(max-height:480px) and (min-width:560px){.shelf{position:absolute;top:0;left:50%%;transform:translateX(-50%%);z-index:6;height:44px;margin:0;max-width:calc(100vw - 400px)}}
@media(hover:none),(pointer:coarse){.tab{min-height:44px}.search input,.field select,.bulk-bar input,.tag-editor input{height:44px}.bulk-bar input,.tag-editor input,.palette input{font-size:16px}.dir{width:44px;min-height:44px}main button:not(.pill),main .button,main .button.sm,.bulk-bar button,.toast button{min-height:44px}}
@media(hover:hover) and (pointer:fine) and (min-width:701px){.search kbd{display:inline-block}.search input{padding-right:44px}}
@media(hover:hover) and (pointer:fine) and (min-width:1024px){.shortcut-hints{display:flex}}
@media(max-width:700px),(max-height:500px),(hover:none),(pointer:coarse){.bulk-bar{top:0;bottom:auto;left:0;right:0;transform:none;width:auto;max-width:none;border-width:0 0 1px;border-radius:0;padding:calc(6px + env(safe-area-inset-top, 0px)) 12px 6px;box-shadow:0 6px 24px rgba(0,0,0,.14)}.toasts,.has-bulk .toasts{bottom:calc(64px + env(safe-area-inset-bottom, 0px))}}
"""

# The share panel puts the actions first: Copy link, Share, and Open sit in one row under the title.
# General access and the people list follow. Workspace and Seen by fold into More at the end.
# It is a page, a summary card on a draft page, and a sheet: a bottom sheet <= 700px, a right drawer
# >= 701px, and a two-column dialog <= 480px high. The share page uses the same two columns.
# One height scale sets every sibling control: --sp-h is 36px, 44px on touch, and 36px in landscape.
_SHARE_CSS = """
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
.sp .sp-access select{flex:0 1 auto;width:auto;min-width:0;max-width:62%%;height:var(--sp-h);padding:0 10px;border-radius:var(--sp-r);font-weight:500}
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
.sp-av{flex:none;width:28px;height:28px;border-radius:50%%;display:grid;place-items:center;background:var(--hover);color:var(--text);font-size:11px;font-weight:600;letter-spacing:.02em}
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
.sp-caret{flex:none;width:6px;height:6px;margin-right:2px;border-right:1.5px solid var(--muted);border-bottom:1.5px solid var(--muted);transform:translateY(-25%%) rotate(45deg)}
.sp-menu{position:absolute;right:0;top:calc(100%% + 4px);z-index:20;display:flex;flex-direction:column;min-width:184px;padding:4px;background:var(--bg);border:1px solid var(--border-strong);border-radius:10px;box-shadow:0 10px 30px rgba(0,0,0,.16)}
.sp-menu.up{top:auto;bottom:calc(100%% + 4px)}
.sp-menu .sp-role{display:flex;flex-direction:column}
.sp .sp-menu button{justify-content:space-between;width:100%%;height:40px;min-height:40px;padding:0 12px;background:none;border:0;border-radius:6px;color:var(--text);font-size:14px;font-weight:400}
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
dialog.share-sheet{width:100%%;max-width:none;max-height:min(88dvh,calc(100dvh - 24px));margin:auto 0 0;padding:0 0 env(safe-area-inset-bottom, 0px);overflow-y:auto;overscroll-behavior:contain;border-width:1px 0 0;border-radius:14px 14px 0 0}
dialog.share-sheet[open]{display:block}
.share-sheet .sp{margin:0;border:0;border-radius:0}
.share-sheet .sp-top{position:sticky;top:0;z-index:3;background:var(--bg)}
.share-sheet .sp-head{padding-right:4px}
.sheet-title{overflow:hidden;text-overflow:ellipsis}
@media(min-width:701px) and (min-height:481px){.share-page .sp-head .sheet-title{display:none}}
@media(min-width:701px) and (min-height:481px){dialog.share-sheet{width:min(440px,100%%);height:100dvh;max-height:none;margin:0 0 0 auto;border-width:0 0 0 1px;border-radius:0}}
@media(max-width:700px){.sp{--sp-x:14px}.sp-head{height:44px}.sp-actions{padding:8px var(--sp-x)}.share-summary{margin-left:0}.share-summary .actions{flex:1 1 100%%}.share-summary .actions>.sp-copy{flex:1 1 auto}.draft-row .row-meta .share-link{display:inline-flex}}
@media(max-width:480px),(max-height:480px){.sp-av{display:none}}
@media(pointer:coarse){.draft-row{-webkit-touch-callout:none}}
@media(hover:none),(pointer:coarse){.sp{--sp-h:44px;--sp-r:10px}.sp .chip{height:36px;min-height:36px}.sp .sp-menu button{height:44px;min-height:44px}.share-summary .actions>*{height:44px;min-height:44px;border-radius:10px}.share-link::after{content:"";position:absolute;inset:-9px -3px}}
@media(max-width:700px),(max-height:480px){body:has(.share-page) .top{display:none}body:has(.share-page) main{padding:0 0 calc(64px + env(safe-area-inset-bottom, 0px))}.share-crumb,.share-role{display:none}.share-title{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%%);white-space:nowrap;border:0}.share-page{max-width:none}.share-page .sp{--sp-x:14px;margin:0;border:0;border-radius:0}.share-page .sp-back{display:inline-flex}.share-page .sp-head{height:44px}}
@media(max-height:480px) and (min-width:481px){.sp{--sp-h:36px;--sp-r:8px;--sp-x:14px}dialog.share-sheet{width:min(760px,calc(100vw - 24px));height:calc(100dvh - 16px);max-height:none;margin:auto;padding:0;overflow:hidden;border-width:1px;border-radius:12px}dialog.share-sheet[open]{display:flex;flex-direction:column}.share-sheet .sp{flex:1 1 auto}.share-sheet .sp,.share-page .sp{display:flex;flex-direction:column;min-height:0}.share-page .sp{height:calc(100dvh - 64px - env(safe-area-inset-bottom, 0px))}.sp-top{display:flex;align-items:center;gap:8px;flex:none;height:48px;padding:0 12px;border-bottom:1px solid var(--border)}.share-sheet .sp-top{position:static;padding-right:4px}.sp-head{display:contents}.sp-back{order:0}.sp-head h2{order:1}.sp-actions{order:2;flex:none;gap:6px;padding:0}.sheet-close{order:3;width:36px;height:36px;min-height:36px;font-size:20px}.sp .sp-actions>.sp-copy{flex:none;padding:0 12px;font-size:13px}.sp .sp-actions>.sp-native{padding:0 12px;font-size:13px}.sp .sp-add>button{position:relative}.sp .sp-actions>button::after,.sp .sp-actions>.button::after,.sp .sp-add>button::after,.sheet-close::after{content:"";position:absolute;inset:-5px 0}.sp-main{flex:1 1 auto;min-height:0;display:grid;grid-template-columns:minmax(0,44fr) minmax(0,56fr)}.sp-col{display:flex;flex-direction:column;min-width:0;min-height:0;overflow-y:auto;overscroll-behavior:contain;padding:12px 14px 14px}.sp-left{gap:10px}.sp-right{gap:8px;border-top:0;border-left:1px solid var(--border)}.sp-audience{padding:0}.sp-access{flex-direction:column;align-items:stretch;justify-content:flex-start;gap:6px;min-height:0;padding:0;border:0}.sp-access .sp-label{font-size:12px;font-weight:500;color:var(--muted)}.sp .sp-access select{width:100%%;max-width:none}.sp-more{margin-top:auto;border:0}.sp-more>summary{height:40px;padding:0}.sp-more-body{padding:0 0 4px}.sp .chip{height:30px;min-height:30px}.sp-grant{min-height:48px}.sp-role-trigger{height:32px;min-width:88px}.sp-role-trigger::after{inset:-7px 0}}
.kb-open .sp-actions,.kb-open .sp-audience,.kb-open .sp-access,.kb-open .sp-more{display:none}
.kb-open .sp-left{display:none}
.kb-open .sp-main{grid-template-columns:minmax(0,1fr)}
.kb-open .sp-right{border-left:0}
.kb-open dialog.share-sheet{inset:var(--vvt, 0px) 0 auto;height:auto;max-height:var(--vvh, 100dvh);margin:0 auto;border-radius:0 0 12px 12px}
.kb-open .toasts{top:calc(8px + env(safe-area-inset-top, 0px));bottom:auto}
"""

# The connect page: two sections of copy cards. Every command wraps, so no width scrolls sideways.
_CONNECT_CSS = """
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
.copy-card pre{margin:8px 0 0;padding:12px;font-size:12.5px;line-height:1.55;max-width:100%%;user-select:all;-webkit-user-select:all}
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
"""

WEB_CSS = (_BASE_CSS + _DASH_CSS + _ADAPTIVE_CSS + _SHARE_CSS + _CONNECT_CSS).strip() % {
    "light": _LIGHT, "dark": _DARK}

_MARK_SVG = ('<svg viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="7" fill="currentColor"/>'
             '<path d="M9 10.5h14M16 10.5v12" fill="none" stroke="var(--bg)" stroke-width="3" stroke-linecap="round"/></svg>')
_ICON = {
    "system": '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">'
              '<rect x="1.75" y="2.75" width="12.5" height="8.5" rx="1.5"/><path d="M5.5 13.75h5M8 11.25v2.5"/></svg>',
    "light": '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">'
             '<circle cx="8" cy="8" r="3"/><path d="M8 1v1.5M8 13.5V15M1 8h1.5M13.5 8H15M3.05 3.05l1.06 1.06'
             'M11.89 11.89l1.06 1.06M3.05 12.95l1.06-1.06M11.89 4.11l1.06-1.06"/></svg>',
    "dark": '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">'
            '<path d="M13.5 9.5A5.5 5.5 0 0 1 6.5 2.5a5.5 5.5 0 1 0 7 7z"/></svg>',
    "search": '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">'
              '<circle cx="7" cy="7" r="4.75"/><path d="m10.5 10.5 3.75 3.75"/></svg>',
    "filters": '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"'
               ' aria-hidden="true"><path d="M2 4h7M12 4h2M2 12h2M7 12h7M2 8h3M8 8h6"/><circle cx="10.5" cy="4" r="1.5"/>'
               '<circle cx="5.5" cy="12" r="1.5"/><circle cx="6.5" cy="8" r="1.5"/></svg>',
}
# The browser bar color for each theme. It matches --bg, so the Safari side strip blends in.
THEME_COLORS = ui_tokens.theme_color("theme", "graphite")


_CURRENT_PAGE = ' aria-current="page"'
_CURRENT_TRUE = ' aria-current="true"'


def esc(value: object) -> str:
    return html.escape(str(value) if value is not None else "", quote=True)


def csrf_field(value: str) -> str:
    return f'<input type="hidden" name="csrf" value="{esc(value)}">'


def _font_faces(base_url: str) -> str:
    faces = ""
    for family, name in (("Geist", "geist-sans.woff2"), ("Geist Mono", "geist-mono.woff2")):
        try:
            url = asset_url(base_url, name)
        except KeyError:
            continue  # The page falls back to system fonts. /readyz reports the missing asset.
        faces += (f'@font-face{{font-family:"{family}";src:url("{esc(url)}") format("woff2");'
                  'font-weight:100 900;font-style:normal;font-display:swap}')
    return faces


def _theme_form(base_url: str, session: dict, theme: str, next_path: str) -> str:
    base = esc(base_url.rstrip("/"))
    form = (f'<form method="post" action="{base}/dashboard/theme" class="theme-switch" aria-label="Color theme">'
            f'{csrf_field(session["csrf"])}<input type="hidden" name="next" value="{esc(next_path)}">')
    for value in THEMES:
        label = value.capitalize() + " theme"
        pressed = "true" if value == theme else "false"
        form += (f'<button type="submit" name="theme" value="{value}" aria-pressed="{pressed}" '
                 f'aria-label="{label}" title="{label}">{_ICON[value]}</button>')
    return form + '</form>'


def _script_tag(base_url: str, script_nonce: str | None) -> str:
    """Return the nonced dashboard.js tag, or nothing without a nonce or the asset."""
    if not script_nonce:
        return ""
    try:
        url = asset_url(base_url, "dashboard.js")
    except KeyError:
        return ""  # The page works without the script. /readyz reports the missing asset.
    return f'<script type="module" nonce="{esc(script_nonce)}" src="{esc(url)}" defer></script>'


def _theme_color_meta(theme: str) -> str:
    """Return the theme-color metas: one per scheme for system, else one fixed color."""
    if theme in THEME_COLORS:
        return f'<meta name="theme-color" content="{THEME_COLORS[theme]}">'
    return "".join(f'<meta name="theme-color" media="(prefers-color-scheme: {scheme})" content="{color}">'
                   for scheme, color in THEME_COLORS.items())


def web_page(title: str, body: str, base_url: str, session: dict | None = None, *, theme: str = "system",
             nav: str = "", next_path: str | None = "/dashboard", main_attrs: str = "",
             script_nonce: str | None = None) -> str:
    """Wrap `body` in the shared Geist page shell with fonts, header, and theme.

    With `script_nonce`, the page loads dashboard.js. The CSP must allow the same nonce.
    """
    theme = theme if theme in THEMES else "system"
    base = esc(base_url.rstrip("/"))
    links = (("drafts", "/dashboard", "Drafts"), ("connect", "/connect", "Connect"))
    nav_html = "".join(
        f'<a href="{base}{href}"{_CURRENT_PAGE if key == nav else ""}>{label}</a>'
        for key, href, label in links
    )
    header = (f'<header class="top"><div class="wrap"><a class="brand" href="{base}/dashboard">{_MARK_SVG}'
              f'<span>Pressbed</span></a><nav class="nav" aria-label="Main">{nav_html}</nav>')
    if session:
        switch = _theme_form(base_url, session, theme, next_path) if next_path is not None else ""
        header += f'<div class="account">{switch}'
        header += f'<span class="who">{esc(session["accountName"])}</span>'
        header += (f'<form method="post" action="{base}/auth/sign-out">{csrf_field(session["csrf"])}'
                   '<button class="secondary sm">Sign out</button></form></div>')
    header += '</div></header>'
    data_theme = f' data-theme="{theme}"' if theme != "system" else ""
    return (f'<!doctype html><html lang="en"{data_theme}><head><meta charset="utf-8">'
            '<meta name="viewport" content="width=device-width,initial-scale=1">'
            '<meta name="color-scheme" content="light dark">'
            f'{_theme_color_meta(theme)}'
            f'<title>{esc(title)} · Pressbed</title><style>{_font_faces(base_url)}{WEB_CSS}</style>'
            f'{_script_tag(base_url, script_nonce)}</head>'
            f'<body>{header}<main{main_attrs}>{body}</main></body></html>')


def render_login(base_url: str, csrf: str, next_path: str, tailscale: bool, *,
                 api_key: bool = True, oidc: bool = False, theme: str = "system") -> str:
    fields = csrf_field(csrf) + f'<input type="hidden" name="next" value="{esc(next_path)}">'
    base = esc(base_url.rstrip("/"))
    action = base + "/auth/sign-in"
    body = ('<div class="narrow"><h1>Your drafts, in one place</h1>'
            '<p class="muted lead">Sign in to manage drafts and connect your agents.</p>'
            '<div class="card">')
    if oidc:
        body += (f'<p><a class="button" href="{base}/auth/oidc/start?next={esc(quote(next_path, safe="/"))}">'
                 'Continue with single sign-on</a></p>')
    if tailscale:
        body += (f'<form method="post" action="{action}">{fields}<input type="hidden" name="method" value="tailscale">'
                 '<button>Continue with Tailscale</button></form>')
    if api_key:
        body += f'<form method="post" action="{action}">{fields}<label for="token">API key</label>'
        body += ('<input id="token" name="token" type="password" autocomplete="current-password" required maxlength="512">'
                 '<p class="after"><button>Sign in with API key</button></p></form>')
        body += '<p class="muted">Use your installed Pressbed token or a named API key.</p>'
    body += '</div></div>'
    return web_page("Sign in", body, base_url, theme=theme)


def external_link(url: object, label: str, *, css: str = "") -> str:
    try:
        parsed = urlparse(str(url))
        if (parsed.scheme not in {"https", "http"} or not parsed.hostname
                or parsed.username is not None or parsed.password is not None):
            return esc(label)
    except ValueError:
        return esc(label)
    css_attr = f' class="{esc(css)}"' if css else ""
    return f'<a href="{esc(url)}"{css_attr} target="_blank" rel="noopener noreferrer">{esc(label)}</a>'


def _http_url(url: object) -> str:
    """Return the URL if it is an absolute http or https URL. Else return an empty string."""
    try:
        parsed = urlparse(str(url or ""))
    except ValueError:
        return ""
    if parsed.scheme not in {"https", "http"} or not parsed.hostname:
        return ""
    return str(url)


def _desc_attr(draft: dict) -> str:
    """Keep the plain description when a search snippet replaces it, so the script can restore it."""
    if not draft.get("snippet"):
        return ""
    return f' data-desc="{esc(draft.get("description") or "")}"'


def sharing_badges(draft: dict) -> str:
    badges = ""
    if draft.get("workspace"):
        badges += f' <span class="badge ws" title="Workspace">{esc(draft["workspace"])}</span>'
    if draft.get("visibility"):
        badges += f' <span class="badge scope" title="Visibility">{esc(draft["visibility"])}</span>'
    return badges


# Time helpers. Every stamp is UTC.

def _stamp(value: object) -> datetime | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    return stamp.replace(tzinfo=UTC) if stamp.tzinfo is None else stamp.astimezone(UTC)


def _exact(value: object) -> str:
    return str(value or "")[:16].replace("T", " ") + " UTC" if value else ""


def _relative(stamp: datetime | None, now: datetime) -> str:
    if stamp is None:
        return ""
    seconds = (now - stamp).total_seconds()
    if seconds < 60:
        return "now"
    if seconds < 3600:
        return f"{int(seconds // 60)}m"
    if seconds < 86400:
        return f"{int(seconds // 3600)}h"
    if seconds < 7 * 86400:
        return f"{int(seconds // 86400)}d"
    label = stamp.strftime("%b ") + str(stamp.day)
    return label if stamp.year == now.year else f"{label}, {stamp.year}"


def _time_tag(value: object, now: datetime) -> str:
    stamp = _stamp(value)
    if stamp is None:
        return ""
    return (f'<time datetime="{esc(stamp.strftime("%Y-%m-%dT%H:%M:%SZ"))}" title="{esc(_exact(value))}">'
            f'{esc(_relative(stamp, now))}</time>')


def _time_bucket(value: object, now: datetime) -> str:
    stamp = _stamp(value)
    if stamp is None:
        return "Earlier"
    if stamp.date() >= now.date():
        return "Today"
    if now - stamp < timedelta(days=7):
        return "This week"
    if now - stamp < timedelta(days=30):
        return "This month"
    return "Earlier"


# Dashboard state and URLs.

def _repo_label(draft: dict) -> str:
    org, name = draft.get("repoOrg"), draft.get("repoName")
    return f"{org}/{name}" if org and name else (name or org or "")


def _facet_counts(drafts: list[dict], key) -> list[tuple[str, int]]:
    counts: dict[str, int] = {}
    for draft in drafts:
        for value in key(draft):
            counts[value] = counts.get(value, 0) + 1
    return sorted(counts.items(), key=lambda item: (-item[1], item[0]))


def _default_state(drafts: list[dict], shared: list[dict]) -> dict:
    """Build a dashboard state from plain draft lists, for callers without a query state."""
    live = [draft for draft in drafts if not draft.get("archived")]
    return {
        "view": "active", "q": "", "sort": "updated", "direction": "desc", "group": "time",
        "tag": "", "repo": "",
        "counts": {
            "active": len(live),
            "favorites": sum(bool(draft.get("favorite")) for draft in live),
            "living": sum((draft.get("versionCount") or 0) > 1 for draft in live),
            "shared": len(shared),
            "archived": len(drafts) - len(live),
        },
        "tags": [{"tag": name, "count": count}
                 for name, count in _facet_counts(live, lambda d: d.get("tags") or [])],
        "repos": [{"repo": name, "count": count}
                  for name, count in _facet_counts(live, lambda d: [_repo_label(d)] if _repo_label(d) else [])],
        "suggestedTags": {},
        "favorites": [draft for draft in live if draft.get("favorite")],
        "drafts": live,
    }


_DEFAULTS = {"view": "active", "sort": "updated", "group": "time"}


def _params(state: dict, **changes: str) -> dict[str, str]:
    """Return the query fields of the current dashboard state, with `changes` applied."""
    current = {
        "view": state.get("view") or "active", "q": state.get("q") or "", "tag": state.get("tag") or "",
        "repo": state.get("repo") or "", "sort": state.get("sort") or "updated",
        "dir": state.get("direction") or "", "group": state.get("group") or "time",
    }
    current.update(changes)
    if current["dir"] == _default_dir(current["sort"]):
        current["dir"] = ""
    if current["sort"] == "relevance" and not current["q"]:
        current["sort"] = ""
    return {key: value for key, value in current.items() if value and _DEFAULTS.get(key) != value}


def _default_dir(sort: str) -> str:
    return "asc" if sort == "title" else "desc"


def _dash_path(state: dict, **changes: str) -> str:
    query = urlencode(_params(state, **changes))
    return "/dashboard" + (f"?{query}" if query else "")


# Dashboard parts.

def _star_form(base: str, draft: dict, csrf: str, next_path: str) -> str:
    is_fav = bool(draft.get("favorite"))
    action = "unfavorite" if is_fav else "favorite"
    label = "Remove from favorites" if is_fav else "Add to favorites"
    return (f'<form class="star-form" data-draft-id="{esc(draft["draftId"])}" method="post" '
            f'action="{base}/dashboard/drafts/{esc(draft["draftId"])}/{action}">'
            f'{csrf_field(csrf)}<input type="hidden" name="next" value="{esc(next_path)}">'
            f'<button class="star{" on" if is_fav else ""}" type="submit" aria-label="{label}" '
            f'aria-pressed="{"true" if is_fav else "false"}" title="{label}">{"★" if is_fav else "☆"}</button></form>')


def _snippet_html(snippet: object) -> str:
    """Return the server snippet when it holds only text and <mark> tags. Otherwise escape it."""
    text = str(snippet)
    return text if not re.search(r"[<>]", re.sub(r"</?mark>", "", text)) else esc(text)


def _version_chip(draft: dict) -> str:
    count = draft.get("versionCount") or 1
    number = draft.get("latestVersionNumber") or count
    noun = "version" if count == 1 else "versions"
    return f'<span class="ver{" multi" if count > 1 else ""}" title="{count} {noun}">v{esc(number)}</span>'


def _search_text(draft: dict, *, include_tags: bool = True) -> str:
    parts = [draft.get("title"), draft.get("description"), draft.get("slug"), _repo_label(draft),
             " ".join(draft.get("tags") or []) if include_tags else ""]
    return " ".join(str(part) for part in parts if part).lower()


def _render_dashboard_row(base_url: str, session: dict, draft: dict, *, show_repo: bool = True,
                          state: dict | None = None, now: datetime | None = None, next_path: str = "/dashboard",
                          suggestion: str | None = None) -> str:
    """Render one owned draft as a dense list row with owner actions."""
    state = state or {}
    now = now or datetime.now(UTC)
    base = esc(base_url.rstrip("/"))
    draft_id = esc(draft["draftId"])
    detail_url = f"{base}/dashboard/drafts/{draft_id}"
    csrf = session["csrf"]
    tags = list(draft.get("tags") or [])
    archived = bool(draft.get("archived"))
    classes = "draft-row" + (" fav" if draft.get("favorite") else "") + (" archived" if archived else "")
    row = (f'<article class="{classes}" id="d-{draft_id}" data-draft-id="{draft_id}" data-title="{esc(draft.get("title"))}"'
           f' data-tags="{esc(" ".join(tags))}" data-favorite="{"1" if draft.get("favorite") else "0"}"'
           f' data-archived="{"1" if archived else "0"}" data-versions="{int(draft.get("versionCount") or 1)}"'
           f' data-share-url="{esc(_http_url(draft.get("shareUrl")))}"{_desc_attr(draft)}'
           f' data-detail-url="{detail_url}" data-s="{esc(_search_text(draft))}">')
    row += (f'<input type="checkbox" class="row-select" name="ids" value="{draft_id}" hidden '
            f'aria-label="Select {esc(draft.get("title"))}">')
    row += _star_form(base, draft, csrf, next_path)
    row += f'<div class="row-main"><h3 class="row-title">{external_link(draft.get("shareUrl"), draft.get("title") or "Untitled")}</h3>'
    if draft.get("snippet"):
        row += f'<p class="row-desc">{_snippet_html(draft["snippet"])}</p>'
    elif draft.get("description"):
        row += f'<p class="row-desc">{esc(draft["description"])}</p>'
    row += '</div><div class="row-meta">'
    for tag in tags[:3]:
        row += f'<a class="pill" href="{base}{esc(_dash_path(state, tag=tag))}">{esc(tag)}</a>'
    if len(tags) > 3:
        row += f'<span class="pill num">+{len(tags) - 3}</span>'
    if not tags and suggestion and not archived:
        row += (f'<form class="suggest-form" method="post" action="{detail_url}/tags">{csrf_field(csrf)}'
                f'<input type="hidden" name="next" value="{esc(next_path)}">'
                f'<input type="hidden" name="add_tag" value="{esc(suggestion)}">'
                f'<button class="pill dashed" type="submit" title="Add the suggested tag {esc(suggestion)}">'
                f'+ {esc(suggestion)}</button></form>')
    if show_repo and (repo := _repo_label(draft)):
        row += f'<a class="pill" href="{base}{esc(_dash_path(state, repo=repo))}">{esc(repo)}</a>'
    if draft.get("slug"):
        row += f'<span class="pill slug mono">{esc(draft["slug"])}</span>'
    if draft.get("disabled"):
        row += '<span class="badge warn">disabled</span>'
    visibility = str(draft.get("visibility") or "")
    if visibility or draft.get("workspace"):
        row += (f'<span class="vis"><span class="dot vis-{esc(visibility)}" aria-hidden="true"></span>'
                f'{sharing_badges(draft)}</span>')
    row += _version_chip(draft) + _time_tag(draft.get("updatedAt"), now)
    action, label = ("unarchive", "Unarchive") if archived else ("archive", "Archive")
    row += (f'<form class="archive archive-form" method="post" action="{detail_url}/{action}">{csrf_field(csrf)}'
            f'<input type="hidden" name="next" value="{esc(next_path)}">'
            f'<button class="ghost sm" type="submit">{label}</button></form>')
    share_page = f'{detail_url}/share?return={esc(quote(next_path, safe="/"))}'
    row += (f'<a class="share-link" href="{share_page}" data-draft-id="{draft_id}"'
            f' aria-label="Share {esc(draft.get("title") or "Untitled")}">'
            f'<span class="dot vis-{esc(visibility)}" aria-hidden="true"></span>Share</a>')
    row += f'<a class="details" href="{detail_url}">Details</a></div></article>'
    return row


def _render_shared_row(draft: dict, *, now: datetime | None = None) -> str:
    """Render one draft that another account shared. It has no owner actions."""
    now = now or datetime.now(UTC)
    row = (f'<article class="draft-row shared" data-draft-id="{esc(draft.get("draftId"))}"'
           f' data-title="{esc(draft.get("title"))}" data-share-url="{esc(_http_url(draft.get("shareUrl")))}"'
           f'{_desc_attr(draft)} data-s="{esc(_search_text(draft, include_tags=False))}">')
    row += f'<div class="row-main"><h3 class="row-title">{external_link(draft.get("shareUrl"), draft.get("title") or "Untitled")}</h3>'
    if draft.get("snippet"):
        row += f'<p class="row-desc">{_snippet_html(draft["snippet"])}</p>'
    elif draft.get("description"):
        row += f'<p class="row-desc">{esc(draft["description"])}</p>'
    visibility = str(draft.get("visibility") or "")
    row += '</div><div class="row-meta">'
    if visibility or draft.get("workspace"):
        row += (f'<span class="vis"><span class="dot vis-{esc(visibility)}" aria-hidden="true"></span>'
                f'{sharing_badges(draft)}</span>')
    row += _version_chip(draft) + _time_tag(draft.get("updatedAt"), now) + '</div></article>'
    return row


def _group_drafts(drafts: list[dict], group: str, now: datetime) -> list[tuple[str, list[dict]]]:
    """Split drafts into labeled sections. Empty sections are left out."""
    if group == "none":
        return [("", drafts)]
    sections: dict[str, list[dict]] = {}
    if group == "tag":
        for draft in drafts:
            tags = draft.get("tags") or []
            sections.setdefault(tags[0] if tags else "", []).append(draft)
        order = sorted((key for key in sections if key),
                       key=lambda key: max(d.get("updatedAt") or "" for d in sections[key]), reverse=True)
        order.sort(key=lambda key: -len(sections[key]))
        return [(key, sections[key]) for key in order] + ([("Untagged", sections[""])] if "" in sections else [])
    if group == "repo":
        for draft in drafts:
            sections.setdefault(_repo_label(draft), []).append(draft)
        order = sorted((key for key in sections if key), key=lambda key: (-len(sections[key]), key))
        return [(key, sections[key]) for key in order] + (
            [("No repository", sections[""])] if "" in sections else [])
    for draft in drafts:
        sections.setdefault(_time_bucket(draft.get("updatedAt"), now), []).append(draft)
    return [(label, sections[label]) for label in ("Today", "This week", "This month", "Earlier") if label in sections]


# Shown only with a fine pointer on wide screens. Touch screens have no keyboard shortcuts.
_SHORTCUT_HINTS = (("jk", "move"), ("f", "star"), ("e", "archive"), ("x", "select"), ("?", "shortcuts"))


def _tabs(raw: str, state: dict) -> str:
    counts = state.get("counts") or {}
    current = state.get("view") or "active"
    views = (("active", "Active"), ("favorites", "Favorites"), ("living", "Living"),
             ("shared", "Shared"), ("archived", "Archived"))
    # Compact screens show three tabs. The current view always takes the third slot.
    primary = {"active", "favorites", current if current in {"shared", "archived"} else "living"}
    html_tabs = '<nav class="tabs" aria-label="Views">'
    more = ""
    for view, label in views:
        href = esc(raw + _dash_path({"sort": state.get("sort"), "direction": state.get("direction"),
                                      "group": state.get("group")}, view=view))
        aria = ' aria-current="page"' if view == current else ""
        num = int(counts.get(view, 0) or 0)
        extra = "" if view in primary else " data-more"
        html_tabs += (f'<a class="tab" data-view="{view}" href="{href}"{aria}{extra}>{label}'
                      f'<span class="num">{num}</span></a>')
        if extra:
            more += f'<a class="more-view" data-more-view="{view}" href="{href}">{label}<span class="num">{num}</span></a>'
    html_tabs += ('<details class="views-more"><summary aria-label="More views" title="More views">•••</summary>'
                  f'<div class="views-sheet">{more}</div></details>')
    return html_tabs + '</nav>'


def _filter_count(state: dict) -> int:
    """Count the filters that differ from the defaults. The filters badge shows this number."""
    ranked = state.get("ranked", bool(state.get("q")))
    sort = state.get("sort") or "updated"
    direction = state.get("direction") or _default_dir(sort)
    return sum((sort not in {"updated", "relevance" if ranked else "updated"},
                direction != _default_dir(sort),
                (state.get("group") or "time") != "time",
                bool(state.get("tag")), bool(state.get("repo"))))


def _toolbar(raw: str, state: dict) -> str:
    base = esc(raw)
    q = state.get("q") or ""
    ranked = state.get("ranked", bool(q))
    sort = state.get("sort") or "updated"
    direction = state.get("direction") or _default_dir(sort)
    group = state.get("group") or "time"
    form = f'<form class="toolbar" method="get" action="{base}/dashboard" role="search">'
    for key in ("view", "tag", "repo"):
        if state.get(key) and _DEFAULTS.get(key) != state.get(key):
            form += f'<input type="hidden" name="{key}" value="{esc(state[key])}">'
    form += (f'<div class="search">{_ICON["search"]}<label class="sr-only" for="dash-q">Search drafts</label>'
             f'<input id="dash-q" type="search" name="q" value="{esc(q)}" autocomplete="off" maxlength="500"'
             ' placeholder="Search drafts or try is:living, tag:dawn…"><kbd aria-hidden="true">⌘K</kbd></div>')
    # Compact screens fold the controls into a sheet. Desktop shows the sheet inline (display:contents).
    active = _filter_count(state)
    badge = f'<span class="filters-count">{active}</span>' if active else ""
    name = f"Filters, {active} active" if active else "Filters"
    form += (f'<details class="filters-menu"><summary aria-label="{name}" title="Filters"'
             f' aria-controls="dash-filters">{_ICON["filters"]}{badge}</summary></details>'
             '<div class="filters-sheet" id="dash-filters">')
    sorts = [("updated", "Updated"), ("living", "Living"), ("favorited", "Favorited"),
             ("created", "Created"), ("title", "Title")]
    if ranked:
        sorts.insert(0, ("relevance", "Relevance"))
    form += '<label class="field" for="dash-sort">Sort<select id="dash-sort" name="sort">'
    for value, label in sorts:
        # Without a ranked query, Updated sends an empty sort, so a new search ranks by relevance.
        sent = "" if value == "updated" and not ranked else value
        form += f'<option value="{sent}"{" selected" if value == sort else ""}>{label}</option>'
    form += '</select></label>'
    if direction != _default_dir(sort):
        form += f'<input type="hidden" name="dir" value="{esc(direction)}">'
    flipped = "asc" if direction == "desc" else "desc"
    arrow, word = ("↓", "descending") if direction == "desc" else ("↑", "ascending")
    # A link, not a submit button: Enter in the search box must not reverse the order.
    form += (f'<a class="button secondary dir" href="{esc(raw + _dash_path(state, dir=flipped))}" '
             f'title="Sorted {word}. Select to reverse." aria-label="Sorted {word}. Reverse order">{arrow}</a>')
    form += '<label class="field" for="dash-group">Group<select id="dash-group" name="group">'
    form += "".join(f'<option value="{value}"{" selected" if value == group else ""}>{label}</option>'
                    for value, label in (("time", "Time"), ("tag", "Tag"), ("repo", "Repo"), ("none", "Flat")))
    form += '</select></label><button class="apply" type="submit">Apply</button>'
    if q or state.get("tag") or state.get("repo"):
        form += f'<a class="clear" href="{esc(raw + _dash_path(state, q="", tag="", repo=""))}">Clear</a>'
    return form + _facet_strips(raw, state, "sheet-facets") + '</div></form>'


def _facets(raw: str, state: dict) -> str:
    return _facet_strips(raw, state, "facets")


def _facet_strips(raw: str, state: dict, css: str) -> str:
    if (state.get("view") or "active") == "shared":
        return ""
    strips = ""
    for key, label, items in (("tag", "Tags", state.get("tags") or []), ("repo", "Repos", state.get("repos") or [])):
        if not items:
            continue
        strips += f'<span class="label">{label}</span>'
        selected = state.get(key) or ""
        for item in items[:12]:
            value = str(item.get(key) or "")
            on = value.lower() == selected.lower()
            href = raw + _dash_path(state, **{key: "" if on else value})
            strips += (f'<a class="pill{" on" if on else ""}" data-facet="{key}" href="{esc(href)}"'
                       f'{_CURRENT_TRUE if on else ""}>{esc(value)}'
                       f'<span class="num">{int(item.get("count") or 0)}</span></a>')
    return f'<div class="{css}">{strips}</div>' if strips else ""


def _favorites_shelf(raw: str, session: dict, state: dict, next_path: str) -> str:
    base = esc(raw)
    favorites = state.get("favorites") or []
    if (state.get("view") or "active") != "active" or not favorites or state.get("q") or state.get("tag") \
            or state.get("repo"):
        return ""
    count = (state.get("counts") or {}).get("favorites") or len(favorites)
    shelf = ('<section class="shelf" aria-label="Favorites"><div class="section-head"><h2>Favorites</h2>'
             f'<a href="{esc(raw + _dash_path(state, view="favorites"))}">View all <span class="num">{int(count)}</span></a>'
             '</div><div class="shelf-grid">')
    for draft in favorites[:8]:
        label = (draft.get("tags") or [None])[0] or _repo_label(draft)
        detail_url = f'{base}/dashboard/drafts/{esc(draft["draftId"])}'
        shelf += (f'<article class="pin" data-draft-id="{esc(draft["draftId"])}" data-favorite="1"'
                  f' data-title="{esc(draft.get("title"))}" data-share-url="{esc(_http_url(draft.get("shareUrl")))}"'
                  f' data-detail-url="{detail_url}">'
                  f'{_star_form(base, draft, session["csrf"], next_path)}<div class="pin-body">'
                  f'<div class="pin-title">{external_link(draft.get("shareUrl"), draft.get("title") or "Untitled")}</div>'
                  f'<div class="pin-meta">{_version_chip(draft)}{f"<span>{esc(label)}</span>" if label else ""}</div></div>'
                  f'<a class="details" href="{detail_url}">Details</a></article>')
    return shelf + '</div></section>'


def render_dashboard(base_url: str, session: dict, drafts: list[dict], *, shared: list[dict] | None = None,
                     state: dict | None = None, theme: str = "system", script_nonce: str | None = None,
                     can_publish: bool = True, readable: list[str] | None = None) -> str:
    """Render the dashboard from the query state. Without a state, show the active drafts.

    A read-only user sees a banner that names their workspaces and links to self-hosting.
    """
    shared = shared or []
    if state is None:
        state = _default_state(drafts, shared)
    theme = theme if theme != "system" or not state.get("theme") else state["theme"]
    raw = base_url.rstrip("/")
    base = esc(raw)
    view = state.get("view") or "active"
    group = state.get("group") or "time"
    next_path = _dash_path(state)
    now = datetime.now(UTC)
    rows_source = state.get("drafts") if state.get("drafts") is not None else drafts
    suggestions = state.get("suggestedTags") or {}
    counts = state.get("counts") or {}
    total = sum(int(counts.get(key) or 0) for key in ("active", "archived"))
    filtered = bool(state.get("q") or state.get("tag") or state.get("repo"))

    connect = f'<a class="button secondary sm" href="{base}/connect">Connect</a>' if can_publish else ""
    if not can_publish and view == "shared":  # A read-only user starts here, so name the list they see.
        heading = f'Shared with me <span class="count">{int(counts.get("shared") or 0)}</span>'
    else:
        heading = f'My drafts <span class="count">{total}</span>'
    body = f'<div class="page-head"><h1>{heading}</h1>{connect}</div>'
    if not can_publish:
        spaces = ", ".join(f"<strong>{esc(name)}</strong>" for name in readable or [])
        access = f"Read-only access in {spaces}" if spaces else "No publish access"
        body += (f'<p class="banner" role="note"><span>{access}</span><span aria-hidden="true">·</span>'
                 f'<a href="{base}/connect#self-host">Deploy your own Pressbed</a></p>')
    body += _tabs(raw, state) + _toolbar(raw, state) + _facets(raw, state)
    body += _favorites_shelf(raw, session, state, next_path)

    if not rows_source:
        if filtered:
            body += (f'<div class="empty"><p>No drafts match this search.</p>'
                     f'<p><a href="{esc(raw + _dash_path(state, q="", tag="", repo=""))}">Clear filters</a></p></div>')
        elif view == "shared":
            body += '<div class="empty"><p>No one has shared a draft with you yet.</p></div>'
        elif view == "active" and not total and can_publish:
            body += ('<div class="empty connect-empty"><h2>Connect to publish</h2>'
                     '<p class="after">Connect your terminal or agent, then publish your first draft.</p>'
                     f'<p class="actions"><a class="button" href="{base}/connect">Connect</a>'
                     f'<a class="button secondary" href="{base}/connect#self-host">Deploy your own</a></p></div>')
        elif view == "active" and not total:
            body += ('<div class="empty"><p>You have no drafts of your own.</p>'
                     f'<p><a href="{esc(raw + _dash_path(state, view="shared"))}">Drafts shared with you</a></p></div>')
        else:
            body += f'<div class="empty"><p>No {esc(view)} drafts.</p></div>'
    elif view == "shared":
        for label, members in _group_drafts(rows_source, "none" if group == "tag" else group, now):
            body += _section(label, "".join(_render_shared_row(draft, now=now) for draft in members), len(members))
    else:
        for label, members in _group_drafts(rows_source, group, now):
            rows = "".join(
                _render_dashboard_row(base_url, session, draft, state=state, now=now, next_path=next_path,
                                      show_repo=group != "repo", suggestion=suggestions.get(draft.get("draftId")))
                for draft in members
            )
            body += _section(label, rows, len(members))

    if view == "active" and shared and not filtered:
        body += _section("Shared with me", "".join(_render_shared_row(draft, now=now) for draft in shared[:5]),
                         len(shared), link=(raw + _dash_path(state, view="shared"), "View all"))
    body += ('<p class="shortcut-hints" aria-hidden="true">'
             + "".join(f'<span>{"".join(f"<kbd>{key}</kbd>" for key in keys)} {action}</span>'
                     for keys, action in _SHORTCUT_HINTS) + '</p>')

    main_attrs = (f' id="dashboard-root" data-base="{base}" data-csrf="{esc(session["csrf"])}"'
                  f' data-view="{esc(view)}" data-sort="{esc(state.get("sort") or "updated")}"'
                  f' data-group="{esc(group)}" data-dir="{esc(state.get("direction") or "")}"')
    return web_page("My drafts", body, base_url, session, theme=theme, nav="drafts", next_path=next_path,
                    main_attrs=main_attrs, script_nonce=script_nonce)


def _section(label: str, rows: str, count: int, *, link: tuple[str, str] | None = None) -> str:
    if not label:
        return f'<section class="group"><h2 class="sr-only">Drafts</h2><div class="list">{rows}</div></section>'
    extra = f'<a href="{esc(link[0])}">{esc(link[1])}</a>' if link else ""
    return (f'<section class="group"><div class="section-head"><h2>{esc(label)}<span class="num">{count}</span></h2>'
            f'{extra}</div><div class="list">{rows}</div></section>')


VISIBILITY_LABELS = {
    "private": "Private: only you and people you add",
    "workspace": "Workspace: members of this workspace",
    "authenticated": "Signed in: any signed-in account",
    "link": "Link: anyone with the URL",
}


# General access labels for the share panel. The workspace label names the workspace.
SHARE_ACCESS_LABELS = {
    "private": "Only people you add",
    "workspace": "Everyone in {workspace}",
    "authenticated": "Anyone signed in",
    "link": "Anyone with the link",
}
_VISIBILITY_ORDER = ("private", "workspace", "authenticated", "link")
_PRINCIPAL_LABELS = {"email": "email", "group": "group", "workspace": "workspace", "tailscale_login": "Tailscale login"}


def _initials(name: str) -> str:
    words = re.findall(r"[^\W_]+", str(name).split("@", 1)[0])
    return "".join(word[0] for word in words[:2]).upper() or "?"


def _grant_name(grant: dict) -> str:
    if grant.get("displayName"):
        return str(grant["displayName"])
    if grant.get("type") == "workspace":
        return f'{grant.get("value")} workspace'
    return str(grant.get("value") or "")


def _seen_label(seen: dict, now: datetime) -> str:
    stamp = _stamp(seen.get("viewedAt"))
    ago = _relative(stamp, now)
    if ago and ago[-1] in "mhd" and ago[:-1].isdigit():
        ago += " ago"
    elif ago == "now":
        ago = "just now"
    parts = [esc(seen.get("displayName") or "Someone")]
    if seen.get("version"):
        parts.append(f'v{esc(seen["version"])}')
    if stamp is not None:
        parts.append(f'<time datetime="{esc(stamp.strftime("%Y-%m-%dT%H:%M:%SZ"))}" '
                     f'title="{esc(_exact(seen.get("viewedAt")))}">{esc(ago)}</time>')
    return " · ".join(parts)


def share_access_options(sharing: dict) -> list[tuple[str, str]]:
    """Return the general access choices up to the server maximum, with plain labels."""
    allowed = set(sharing.get("allowedVisibilities") or _VISIBILITY_ORDER)
    top = sharing.get("maxVisibility")
    limit = _VISIBILITY_ORDER.index(top) if top in _VISIBILITY_ORDER else len(_VISIBILITY_ORDER) - 1
    workspace = str(sharing.get("workspace") or "this workspace")
    return [(value, SHARE_ACCESS_LABELS[value].format(workspace=workspace))
            for value in _VISIBILITY_ORDER[:limit + 1] if value in allowed]


def _grant_sub(grant: dict, name: str, counts: dict[str, int]) -> str:
    """Return the second line of a grant row: the address of a person, or the kind and size of a group."""
    kind = str(grant.get("type") or "")
    value = str(grant.get("value") or "")
    if kind == "group":
        count = grant.get("memberCount", counts.get(value))
        if isinstance(count, int) and count > 0:
            return f'Group · {count} member{"" if count == 1 else "s"}'
        return "Group"
    if kind == "workspace":
        return "Workspace"
    if kind in {"email", "tailscale_login"} and name != value:
        return value
    return str(_PRINCIPAL_LABELS.get(kind, kind)).capitalize()


def _share_picks(directory: dict, granted: set) -> list[tuple[str, dict]]:
    """Return the grant picks in suggestion order, without principals that already have access.

    The server order in `ranked` comes first. With no ranked list, people come before groups.
    """
    ranked = directory.get("ranked")
    if ranked:
        picks = [(str(item.get("type") or "email"), item) for item in ranked]
    else:
        picks = [(person.get("type") or "email", person) for person in directory.get("people") or []]
        picks += [("group", group) for group in directory.get("groups") or []]
    return [(kind, item) for kind, item in picks if item.get("value") and (kind, item.get("value")) not in granted]


def render_sharing(base_url: str, session: dict, sharing: dict, *, next_path: str | None = None,
                   now: datetime | None = None, title: str | None = None,
                   back: tuple[str, str] | None = None) -> str:
    """Render the share panel. The actions come first, then general access, then the people.

    Every control is a plain form, so the panel works with no script. dashboard.js sends the same
    forms as JSON. It patches each `data-part` region from the reply and keeps the Add field.
    """
    now = now or datetime.now(UTC)
    raw_id = str(sharing["draftId"])
    draft_id = esc(raw_id)
    action_base = esc(base_url.rstrip("/")) + "/dashboard/drafts/" + draft_id + "/sharing"
    hidden = csrf_field(session["csrf"])
    if next_path:
        hidden += f'<input type="hidden" name="next" value="{esc(next_path)}">'
    share_url = _http_url(sharing.get("shareUrl"))
    workspace = str(sharing.get("workspace") or "")
    visibility = str(sharing.get("visibility") or "")
    audience = str(sharing.get("audienceSummary") or "")
    body = (f'<section class="card sp" id="sharing" data-share-panel data-draft-id="{draft_id}"'
            f' data-share-url="{esc(share_url)}" data-copy-note="{esc(sharing.get("copyNote") or "")}"'
            f' data-workspace="{esc(workspace)}" data-visibility="{esc(visibility)}"'
            f' data-next="{esc(next_path or "")}" aria-labelledby="sharing-title">')
    # The head row: the title, then the actions. A short landscape screen puts them on one 48px row.
    body += '<div class="sp-top"><div class="sp-head">'
    if back:
        body += (f'<a class="sp-back" href="{esc(back[0])}" aria-label="{esc(back[1].lstrip("← "))}">'
                 '<span aria-hidden="true">←</span> Back</a>')
    body += '<h2 id="sharing-title" tabindex="-1"><span class="sp-kicker">Share</span>'
    if title:
        body += f'<span class="sheet-title"><span aria-hidden="true"> · </span>{esc(title)}</span>'
    body += '</h2></div><div class="sp-actions">'
    body += '<button type="button" class="sp-copy" hidden>Copy link</button>'
    body += '<button type="button" class="sp-native secondary" hidden>Share…</button>'
    if share_url:
        body += (f'<a class="button secondary sp-open" href="{esc(share_url)}" target="_blank"'
                 ' rel="noopener noreferrer" aria-label="Open" title="Open">↗</a>')
    body += (f'<input class="sp-url" readonly value="{esc(share_url)}" aria-label="Share link"></div></div>'
             '<div class="sp-main"><div class="sp-col sp-left">')
    body += (f'<p class="sp-audience" data-part="audience" aria-live="polite">'
             f'{esc(audience)}{"." if audience else ""}</p>')
    body += (f'<form method="post" action="{action_base}" class="sp-access" data-part="access">{hidden}'
             f'<label class="sp-label" for="sp-vis-{draft_id}">General access</label>'
             f'<select id="sp-vis-{draft_id}" name="visibility">')
    for value, label in share_access_options(sharing):
        selected = " selected" if value == visibility else ""
        body += f'<option value="{esc(value)}"{selected}>{esc(label)}</option>'
    body += '</select><button class="secondary sp-save">Save</button></form>'
    body += _render_share_more(action_base, hidden, sharing, workspace, now)
    grants = sharing.get("grants") or []
    directory = sharing.get("directory") or {}
    counts = {str(group.get("value")): group["memberCount"] for group in directory.get("groups") or []
              if isinstance(group.get("memberCount"), int)}
    list_id = f"sp-dir-{draft_id}"
    granted = {(grant.get("type"), grant.get("value")) for grant in grants}
    picks = _share_picks(directory, granted)
    body += ('</div><div class="sp-col sp-right sp-people" role="group" aria-label="People with access">'
             f'<form method="post" action="{action_base}/grants" class="sp-add">{hidden}'
             '<input type="hidden" name="role" value="viewer">'
             f'<label class="sr-only" for="sp-add-{draft_id}">Add people or groups</label>'
             f'<input id="sp-add-{draft_id}" name="value" list="{list_id}" required maxlength="255" autocomplete="off"'
             ' autocapitalize="none" spellcheck="false" inputmode="email" enterkeyhint="done"'
             f' placeholder="Add people or groups"><datalist id="{list_id}">')
    for kind, item in picks:
        count = item.get("memberCount", counts.get(str(item["value"]))) if kind == "group" else None
        more = f' data-count="{count}"' if isinstance(count, int) else ""
        body += (f'<option value="{esc(item["value"])}" data-type="{esc(kind)}"{more}>'
                 f'{esc(item.get("displayName") or item["value"])}</option>')
    body += '</datalist><button class="secondary sp-go">Add</button></form>'
    body += '<div class="sp-suggest" data-part="suggest" role="group" aria-label="Suggested people and groups">'
    for kind, item in picks[:6]:
        name = str(item.get("displayName") or item["value"])
        count = item.get("memberCount", counts.get(str(item["value"]))) if kind == "group" else None
        tail = f' <span class="num">· {count}</span>' if isinstance(count, int) else ""
        body += (f'<form method="post" action="{action_base}/grants" class="sp-pick">{hidden}'
                 f'<input type="hidden" name="type" value="{esc(kind)}">'
                 f'<input type="hidden" name="value" value="{esc(item["value"])}">'
                 '<input type="hidden" name="role" value="viewer">'
                 f'<button type="submit" class="chip add" data-s="{esc((name + " " + str(item["value"])).lower())}"'
                 f' title="Add {esc(item["value"])} as a viewer"><span aria-hidden="true">+</span> {esc(name)}{tail}'
                 '</button></form>')
    body += '</div><ul class="sp-grants" data-part="grants">'
    for grant in grants:
        body += _render_grant_row(action_base, hidden, grant, counts)
    if not grants:
        body += '<li class="sp-none">No one else has access yet.</li>'
    return body + '</ul></div></div></section>'


def _render_share_more(action_base: str, hidden: str, sharing: dict, workspace: str, now: datetime) -> str:
    """Render the folded More row: the workspace chips and Seen by. It is closed in the HTML."""
    movable = [item for item in sharing.get("movableWorkspaces") or [] if item.get("name")]
    chips = bool(sharing.get("canMoveWorkspace") and movable)
    seen = sharing.get("seenBy") or []
    label, inner = [], ""
    if chips:
        current = next((item for item in movable if item["name"] == workspace), None)
        count = int(current.get("memberCount") or 0) if current else 0
        label.append(f"Workspace · {workspace} ({count})" if current else f"Workspace · {workspace}")
        inner += (f'<form method="post" action="{action_base}" class="sp-ws">{hidden}'
                  '<span class="sp-label" id="sp-ws-label">Workspace</span>'
                  '<div class="sp-chips" role="group" aria-labelledby="sp-ws-label">')
        for item in movable:
            name = str(item["name"])
            members = int(item.get("memberCount") or 0)
            noun = "member" if members == 1 else "members"
            pressed = "true" if name == workspace else "false"
            inner += (f'<button type="submit" class="chip" name="workspace" value="{esc(name)}"'
                      f' aria-pressed="{pressed}" title="{members} {noun}">{esc(name)}'
                      f' <span class="num">{members}</span></button>')
        inner += '</div></form>'
    if seen:
        label.append(f"Seen by {len(seen)}")
        inner += ('<p class="sp-seen"><span class="sp-label">Seen by</span><span class="sp-seen-list">'
                  + ", ".join(_seen_label(item, now) for item in seen[:3]) + '</span></p>')
    shown = "" if inner else " hidden"
    return (f'<details class="sp-more" data-part="more"{shown}><summary><span class="sp-more-label">'
            f'{esc(" · ".join(label))}</span><span class="sp-chev" aria-hidden="true">›</span></summary>'
            f'<div class="sp-more-body">{inner}</div></details>')


def _render_grant_row(action_base: str, hidden: str, grant: dict, counts: dict[str, int]) -> str:
    """Render one person or group with access, and the role menu: Viewer, Editor, and Remove access."""
    name = _grant_name(grant)
    kind = str(grant.get("type") or "")
    value = str(grant.get("value") or "")
    role = str(grant.get("role") or "viewer")
    principal = (f'<input type="hidden" name="type" value="{esc(kind)}">'
                 f'<input type="hidden" name="value" value="{esc(value)}">')
    row = (f'<li class="sp-grant" data-type="{esc(kind)}" data-value="{esc(value)}" data-role="{esc(role)}">'
           f'<span class="sp-av" aria-hidden="true">{esc(_initials(name))}</span>'
           f'<span class="sp-who"><span class="sp-name">{esc(name)}</span>'
           f'<span class="sp-sub">{esc(_grant_sub(grant, name, counts))}</span></span>'
           f'<details class="sp-role-menu"><summary class="sp-role-trigger">{esc(role.capitalize())}'
           f'<span class="sr-only">, role of {esc(name)}</span><span class="sp-caret" aria-hidden="true"></span></summary>'
           f'<div class="sp-menu"><form method="post" action="{action_base}/grants" class="sp-role" role="group"'
           f' aria-label="Role of {esc(name)}">{hidden}{principal}')
    for option in ("viewer", "editor"):
        pressed = "true" if option == role else "false"
        row += (f'<button type="submit" name="role" value="{option}" aria-pressed="{pressed}">'
                f'{option.capitalize()}</button>')
    row += (f'</form><form method="post" action="{action_base}/revoke" class="sp-x">{hidden}{principal}'
            f'<button type="submit" aria-label="Remove {esc(name)}">Remove access</button></form></div></details></li>')
    return row


def render_share_summary(base_url: str, sharing: dict, *, return_path: str, title: str = "") -> str:
    """Render the share card at the top of a draft page: who can open it, Copy, Share, and Manage.

    With a script, Manage opens the share sheet. With no script, it goes to the share page.
    """
    raw_id = str(sharing["draftId"])
    share_page = (f'{base_url.rstrip("/")}/dashboard/drafts/{quote(raw_id, safe="")}/share'
                  f'?return={quote(return_path, safe="/")}')
    audience = str(sharing.get("audienceSummary") or "")
    visibility = str(sharing.get("visibility") or "")
    return (f'<div class="share-summary" data-share-summary data-draft-id="{esc(raw_id)}" data-title="{esc(title)}"'
            f' data-share-url="{esc(_http_url(sharing.get("shareUrl")))}"'
            f' data-copy-note="{esc(sharing.get("copyNote") or "")}">'
            f'<p class="sp-audience"><span class="dot vis-{esc(visibility)}" aria-hidden="true"></span>'
            f'<span class="sp-audience-text">{esc(audience)}{"." if audience else ""}</span>'
            f' <span class="badge scope">{esc(visibility)}</span></p><div class="actions">'
            '<button type="button" class="sp-copy" hidden>Copy link</button>'
            '<button type="button" class="sp-native secondary" hidden>Share…</button>'
            f'<a class="button secondary share-link" data-draft-id="{esc(raw_id)}" href="{esc(share_page)}">Manage</a>'
            '</div></div>')


_ROLE_NOTES = {"owner": "You own this draft.", "editor": "You can edit this draft and its sharing.",
               "admin": "You manage this draft as an instance admin."}


def share_back_label(return_path: str) -> str:
    """Name the place that the back link of the share page goes to."""
    path = return_path.split("?", 1)[0]
    if path.startswith("/d/"):
        return "← Back to draft"
    if path == "/dashboard":
        return "← Drafts"
    return "← Details"


def render_share_page(base_url: str, session: dict, draft: dict, sharing: dict, *, role: str = "owner",
                      return_path: str = "/dashboard", theme: str = "system",
                      script_nonce: str | None = None) -> str:
    """Render the Quick-Share page: one share panel and a back link. It works with no script."""
    raw_id = str(draft["draftId"])
    title = str(draft.get("title") or "Untitled")
    self_path = f"/dashboard/drafts/{raw_id}/share"
    if return_path != f"/dashboard/drafts/{raw_id}":
        self_path += f"?return={quote(return_path, safe='/')}"
    back = (base_url.rstrip("/") + return_path, share_back_label(return_path))
    # A small or short screen hides the site bar, the crumb, and the role note. The panel head then
    # holds Back and the title in one row.
    body = (f'<p class="crumb share-crumb"><a class="muted" href="{esc(back[0])}">{back[1]}</a></p>'
            f'<div class="share-page"><h1 class="share-title">{esc(title)}</h1>'
            f'<p class="muted share-role">{_ROLE_NOTES.get(role, "")}</p>'
            f'{render_sharing(base_url, session, sharing, next_path=self_path, title=title, back=back)}</div>')
    return web_page(f"Share {title}", body, base_url, session, theme=theme, nav="drafts", next_path=self_path,
                    script_nonce=script_nonce)


def render_activate(base_url: str, session: dict, code: str | None, info: dict | None, *,
                    result: str | None = None, workspaces: list[str] | None = None, source_ip: str | None = None,
                    confirm_error: bool = False, theme: str = "system", script_nonce: str | None = None) -> str:
    """Show a device code for approval. RFC 8628 asks the page to name the client and what it gets.

    Approve needs a checked box that says the code matches the terminal.
    """
    base = esc(base_url.rstrip("/"))
    next_path = f"/cli/activate?code={quote(code, safe='')}" if code else "/cli/activate"
    page = {"theme": theme, "nav": "connect", "next_path": next_path, "script_nonce": script_nonce}
    if result is not None:
        message = {
            "approved": ("CLI approved", "Return to your terminal. The CLI finishes sign-in."),
            "denied": ("CLI denied", "The CLI does not get a key."),
        }.get(result, ("Code not found", "The code is wrong, used, or expired. Start again in the terminal."))
        body = f'<div class="narrow"><h1>{esc(message[0])}</h1><p class="muted lead">{esc(message[1])}</p>'
        body += f'<p><a class="button secondary" href="{base}/connect">Back to Connect</a></p></div>'
        return web_page(message[0], body, base_url, session, **page)
    body = '<div class="narrow"><h1>Connect a CLI</h1><div class="card">'
    if info is None:
        if code:
            body += '<p class="notice">Pressbed cannot find that code. It can be wrong or expired.</p>'
        body += f'<form method="get" action="{base}/cli/activate"><label for="code">Code from your terminal</label>'
        body += (f'<input id="code" name="code" class="mono" required maxlength="16" autocomplete="off" '
                 f'value="{esc(code or "")}">')
        body += '<p class="after"><button>Continue</button></p></form></div></div>'
        return web_page("Connect a CLI", body, base_url, session, **page)
    source = (f'<code>{esc(source_ip)}</code>' if source_ip
              else '<span class="muted">Not known. Approve only a sign-in that you started.</span>')
    spaces = ", ".join(f"<code>{esc(name)}</code>" for name in workspaces or [])
    grant = (f"This creates a 90-day key that can publish to: {spaces}." if spaces
             else "This creates a 90-day key. Your account cannot publish to a workspace yet.")
    if session.get("instanceRole") == "admin":
        grant += " You are an instance admin, so the key can publish to every workspace."
    body += (f'<p>A CLI asks for an API key on <strong>{esc(session["accountName"])}</strong>.</p>'
             f'<dl><dt>Code</dt><dd><code>{esc(info["userCode"])}</code></dd>'
             f'<dt>Client</dt><dd>{esc(info.get("clientName") or "tailplan CLI")}</dd>'
             f'<dt>From</dt><dd>{source}</dd>'
             f'<dt>Expires</dt><dd><time>{esc(_exact(info["expiresAt"]))}</time></dd></dl>'
             f'<p>{grant}</p>')
    if confirm_error:
        body += '<p class="notice" role="alert">Confirm that the code matches your terminal, then approve.</p>'
    body += ('<label class="confirm"><input type="checkbox" name="confirm" value="1" required form="approve-form">'
             '<span>I started this sign-in, and this code matches my terminal.</span></label><div class="actions">')
    for decision, label, css in (("approve", "Approve", ""), ("deny", "Deny", "secondary")):
        form_id = ' id="approve-form"' if decision == "approve" else ""
        body += (f'<form method="post" action="{base}/cli/activate"{form_id}>{csrf_field(session["csrf"])}'
                 f'<input type="hidden" name="code" value="{esc(info["userCode"])}">'
                 f'<input type="hidden" name="decision" value="{decision}">'
                 f'<button class="{css}">{label}</button></form>')
    body += '</div></div></div>'
    return web_page("Connect a CLI", body, base_url, session, **page)


def render_detail(base_url: str, session: dict, detail: dict, *, sharing: dict | None = None,
                  role: str = "owner", theme: str = "system", script_nonce: str | None = None) -> str:
    """Render one draft. Only the owner sees the tag, star, archive, disable, and delete controls.

    An editor sees a short page with Open Draft, Sharing, and a version list with no audit data.
    An instance admin sees the audit data but no owner controls.
    """
    owner = role == "owner"
    audit = role in {"owner", "admin"}
    draft = detail["draft"]
    base = esc(base_url.rstrip("/"))
    draft_id = esc(draft["draftId"])
    action_base = f"{base}/dashboard/drafts/{draft_id}"
    next_path = f"/dashboard/drafts/{draft['draftId']}"
    csrf = csrf_field(session["csrf"])
    hidden_next = f'<input type="hidden" name="next" value="{esc(next_path)}">'
    star = _star_form(base, draft, session["csrf"], next_path) if owner else ""
    body = (f'<p class="crumb"><a class="muted" href="{base}/dashboard">← Drafts</a></p>'
            f'<div class="detail-head">{star}<h1>{esc(draft["title"])}</h1></div>')
    meta = [_version_chip(draft)]
    if draft.get("updatedAt"):
        meta.append(f'<span>Updated {_time_tag(draft["updatedAt"], datetime.now(UTC))}</span>')
    if _repo_label(draft):
        meta.append(f'<span class="pill">{esc(_repo_label(draft))}</span>')
    if owner and draft.get("archived"):
        meta.append('<span class="badge">archived</span>')
    body += f'<div class="detail-sub actions">{"".join(meta)}</div>'
    if draft.get("description"):
        body += f'<p class="detail-sub">{esc(draft["description"])}</p>'
    if owner:
        body += '<div class="tag-editor" aria-label="Tags">'
        for tag in draft.get("tags") or []:
            body += (f'<span class="pill">{esc(tag)}<form method="post" action="{action_base}/tags">{csrf}{hidden_next}'
                     f'<input type="hidden" name="remove_tag" value="{esc(tag)}">'
                     f'<button type="submit" aria-label="Remove tag {esc(tag)}" title="Remove tag">×</button>'
                     '</form></span>')
        body += (f'<form method="post" action="{action_base}/tags">{csrf}{hidden_next}'
                 '<label class="sr-only" for="add-tag">Add tag</label>'
                 '<input id="add-tag" name="add_tag" maxlength="32" placeholder="Add tag" autocomplete="off" required>'
                 '<button class="secondary sm" type="submit">Add</button></form></div>')
    open_label = "Open latest draft" if audit else "Open Draft"
    body += (f'<div class="links">{external_link(draft["shareUrl"], open_label, css="button sm")}'
             f'{external_link(draft["rawUrl"], "Raw HTML", css="button secondary sm")}')
    if owner:
        archive_action, archive_label = (("unarchive", "Unarchive") if draft.get("archived")
                                         else ("archive", "Archive"))
        body += (f'<form method="post" action="{action_base}/{archive_action}" class="flush">{csrf}{hidden_next}'
                 f'<button class="secondary sm">{archive_label}</button></form>')
        toggle = ("enable", "Enable draft") if draft["disabled"] else ("disable", "Disable draft")
        body += (f'<form method="post" action="{action_base}/{toggle[0]}" class="flush">{csrf}'
                 f'<button class="secondary sm">{toggle[1]}</button></form>')
    body += '</div>'
    if draft["disabled"]:
        body += f'<p class="notice">Disabled: {esc(draft["disabledReason"])}</p>'
    if sharing is not None:
        # One summary card. With a script, Manage opens the share sheet. With no script, the full panel
        # shows below the card, so every share control still works.
        body += render_share_summary(base_url, sharing, return_path=next_path, title=str(draft.get("title") or ""))
        body += f'<noscript>{render_sharing(base_url, session, sharing, next_path=next_path)}</noscript>'
    body += ('<div class="section-head"><h2>Version history</h2></div><div class="table-wrap"><table><thead><tr>'
             '<th>Version</th><th>Commit</th><th>Ref</th><th>Published</th><th>Source</th></tr></thead><tbody>')
    version_base = draft.get("versionBaseUrl") or f'{base_url.rstrip("/")}/d/{draft["draftId"]}'
    for version in detail["versions"]:
        number = version["versionNumber"]
        url = version_base + f"/v/{number}"
        dirty = ' <span class="badge warn">dirty</span>' if version.get("gitDirty") else ""
        body += (f'<tr><td data-label="Version" class="mono">{external_link(url, "v" + str(number))}<br>'
                 f'{external_link(url + "/raw", "Raw HTML")}</td>')
        body += (f'<td data-label="Commit">{esc(version.get("gitCommitSubject"))}{dirty}</td>'
                 f'<td data-label="Ref" class="mono">{esc(version.get("gitBranch"))}<br>'
                 f'<code>{esc((version.get("gitCommitSha") or "")[:12])}</code></td>')
        body += (f'<td data-label="Published" class="mono"><time>{esc(_exact(version["createdAt"]))}</time></td>'
                 f'<td data-label="Source"><span class="num">{esc(version["fileSize"])}</span> bytes')
        if version.get("ciRunUrl"):
            body += "<br>" + external_link(version["ciRunUrl"], "CI run")
        if audit:
            body += '<details><summary>Audit</summary><dl>'
            for field in ("fileSha256", "requestId", "apiKeyId", "sourceIp", "cliVersion", "ciActor",
                          "hasInlineScript", "externalImageHosts"):
                if version.get(field) is not None:
                    body += f'<dt>{esc(field)}</dt><dd class="mono">{esc(version[field])}</dd>'
            body += '</dl></details>'
        body += '</td></tr>'
    body += '</tbody></table></div>'
    if owner:
        body += ('<details><summary>Delete this draft</summary>'
                 '<p>Deletion removes this draft from the list and disables every version URL.</p>'
                 f'<form method="post" action="{action_base}/delete">{csrf}'
                 '<button class="danger">Delete draft</button></form></details>')
    return web_page(draft["title"], body, base_url, session, theme=theme, nav="drafts", next_path=next_path,
                    script_nonce=script_nonce)


def render_keys(base_url: str, session: dict, keys: list[dict], *, theme: str = "system",
                script_nonce: str | None = None) -> str:
    base = esc(base_url.rstrip("/")) + "/cli/auth/keys"
    body = ('<h1>Connect your CLI</h1><p class="muted lead">Run <code>pressbed auth login</code>, '
            'then paste a new key into the terminal.</p>')
    body += (f'<form method="post" action="{base}" class="card inline">{csrf_field(session["csrf"])}'
             '<div><label for="name">Key name</label>'
             '<input id="name" name="name" maxlength="255" placeholder="Laptop agent" required></div>'
             '<button>Generate API key</button></form>')
    body += '<div class="section-head"><h2>Active keys</h2></div>'
    if not keys:
        body += '<p class="muted">No active API keys.</p>'
        return web_page("CLI setup", body, base_url, session, theme=theme, nav="connect", next_path="/cli/auth",
                        script_nonce=script_nonce)
    body += ('<div class="table-wrap"><table><thead><tr><th>Name</th>'
             '<th>Created</th><th>Last used</th><th>Action</th></tr></thead><tbody>')
    for key in keys:
        body += (f'<tr><td data-label="Name">{esc(key["name"])}</td>'
                 f'<td data-label="Created" class="mono"><time>{esc(key["createdAt"][:16])}</time></td>'
                 f'<td data-label="Last used" class="mono"><time>{esc((key["lastUsedAt"] or "Never")[:16])}</time></td>')
        body += (f'<td data-label="Action"><form method="post" action="{base}/{esc(key["id"])}/revoke" class="flush">'
                 f'{csrf_field(session["csrf"])}<button class="secondary sm">Revoke</button></form></td></tr>')
    body += '</tbody></table></div>'
    return web_page("CLI setup", body, base_url, session, theme=theme, nav="connect", next_path="/cli/auth",
                    script_nonce=script_nonce)


def render_key(base_url: str, session: dict, result: dict, *, theme: str = "system") -> str:
    body = ('<div class="narrow"><h1>Your new API key</h1>'
            '<p class="muted lead">Copy this key now. Pressbed shows each key once.</p>')
    body += (f'<div class="card"><label for="key">{esc(result["apiKey"]["name"])}</label>'
             f'<input id="key" readonly value="{esc(result["token"])}">')
    body += '<p class="after">Paste the key into <code>pressbed auth login</code>.</p></div>'
    body += f'<p><a href="{esc(base_url.rstrip("/"))}/cli/auth">← Back to CLI setup</a></p></div>'
    # No theme switch: it posts away from this page, and the key is shown only once.
    return web_page("New API key", body, base_url, session, theme=theme, nav="connect", next_path=None)


# -- Connect -------------------------------------------------------------------------------

CONNECT_SPEC_DEFAULTS = {"npx": "github:justcarlson/pressbed", "uvx": "git+https://github.com/justcarlson/pressbed"}
# A package spec goes into a shell command that people copy. Allow no spaces, quotes, or a leading dash.
_SPEC_RE = re.compile(r"[A-Za-z0-9@][A-Za-z0-9@:/._+#=~-]{0,199}")


def _connect_spec_env(name: str) -> str:
    try:
        return pressbed_brand.resolve_env(f"CONNECT_{name.upper()}_SPEC").strip()
    except ValueError as exc:
        print(f"Warning: {exc}; falling back to default {name} connect spec.", file=sys.stderr)
        return ""  # A conflict names no safe spec, so the built-in default applies.


def connect_specs() -> dict:
    """Return the npx and uvx package specs from PRESSBED_CONNECT_NPX_SPEC and PRESSBED_CONNECT_UVX_SPEC.

    The legacy TAILPLAN_CONNECT_* names still work."""
    specs = {}
    for name, default in CONNECT_SPEC_DEFAULTS.items():
        value = _connect_spec_env(name)
        specs[name] = value if _SPEC_RE.fullmatch(value) else default
    return specs


def connect_commands(base_url: str, code: str | None, specs: dict, workspaces: list[str] | None = None) -> dict:
    """Return the copy text for the connect page: commands and agent prompts."""
    base = shlex.quote(base_url.rstrip("/"))
    npx, uvx = specs["npx"], specs["uvx"]
    npx_browser = f"npx -y {npx} connect {base}"
    uvx_browser = f"uvx --from {uvx} pressbed connect {base}"
    compose = "docker compose -f ./pressbed/compose.yaml up -d"
    check = (f"2. Check that the output lists these workspaces: {', '.join(workspaces)}.\n" if workspaces
             else "2. Check that the output names your account and workspaces.\n")
    follow = "3. Then follow the skill that the command installs to publish drafts."
    commands = {
        "npxBrowser": npx_browser,
        "uvxBrowser": uvx_browser,
        "agentBrowser": (f"Connect this machine to the Pressbed at {base_url.rstrip('/')}.\n"
                         f"1. Run: {npx_browser}\n   It prints a code and a link. Ask me to approve the code in "
                         f"my browser.\n{check}{follow}"),
        "selfHostNpx": f"npx -y {npx} init ./pressbed\n{compose}",
        "selfHostUvx": f"uvx --from {uvx} pressbed init ./pressbed\n{compose}",
        "selfHostAgent": ("Deploy a self-hosted Pressbed on this machine. It must have Docker. It works with "
                          f"Tailscale Serve.\n1. Run: npx -y {npx} init ./pressbed\n2. Run: {compose}\n"
                          "3. Follow the next steps that init prints, then tell me the Pressbed URL."),
    }
    if code:
        quoted = shlex.quote(code)
        commands["npxCode"] = f"{npx_browser} --code {quoted}"
        commands["uvxCode"] = f"{uvx_browser} --code {quoted}"
        commands["agentCode"] = (f"Connect this machine to the Pressbed at {base_url.rstrip('/')}.\n"
                                 f"1. Run: {commands['npxCode']}\n   The code works once and expires in 10 "
                                 f"minutes.\n{check}{follow}")
    return commands


def _copy_card(title: str, card_id: str, text: str, *, extra: str = "") -> str:
    """One copy card. The text is selectable without the script; the script adds a Copy button."""
    return (f'<div class="copy-card" id="{esc(card_id)}"><div class="copy-head"><h3>{esc(title)}</h3>'
            '<button type="button" class="secondary sm copy-text-button" hidden>Copy</button></div>'
            f'{extra}<pre class="copy-text">{esc(text)}</pre></div>')


def _self_host_section(commands: dict, *, featured: bool) -> str:
    css = "card featured" if featured else "card"
    return (f'<section class="{css}" id="self-host" aria-labelledby="self-host-title">'
            '<h2 id="self-host-title">Deploy your own</h2>'
            '<p class="muted lead">Run your own Pressbed on a machine with Docker. It works with Tailscale Serve.</p>'
            + _copy_card("Terminal · npx", "host-npx", commands["selfHostNpx"])
            + _copy_card("Python · uvx", "host-uvx", commands["selfHostUvx"])
            + _copy_card("Agent self-host prompt", "host-agent", commands["selfHostAgent"])
            + '</section>')


def render_connect(base_url: str, session: dict, *, can_publish: bool, workspaces: list[str],
                   readable: list[str] | None = None, minted: dict | None = None, specs: dict | None = None,
                   theme: str = "system", script_nonce: str | None = None) -> str:
    """Render /connect. A publisher gets a one-time connect command. Everyone can deploy their own."""
    base = esc(base_url.rstrip("/"))
    specs = specs or connect_specs()
    commands = connect_commands(base_url, minted["code"] if minted else None, specs, workspaces)
    body = ('<div class="connect"><div class="page-head"><h1>Connect</h1>'
            '<span class="muted">Publish drafts from your terminal or agent.</span></div>')
    self_host = _self_host_section(commands, featured=not can_publish)
    if not can_publish:
        spaces = ", ".join(f"<strong>{esc(name)}</strong>" for name in readable or [])
        access = f"Read-only access in {spaces}." if spaces else "You cannot publish here yet."
        body += (f'<section class="card" id="use" aria-labelledby="use-title"><h2 id="use-title">Use this Pressbed</h2>'
                 f'<p class="lead">{access} Ask your Pressbed admin for editor access to publish here.</p>'
                 '<p class="muted">You can also deploy your own Pressbed below.</p></section>')
        body += self_host
    else:
        default, others = (workspaces[0], workspaces[1:]) if workspaces else (None, [])
        meta = f'<span class="label">Signed in as</span> <strong>{esc(session["accountName"])}</strong>'
        if default:
            meta += (f'<span aria-hidden="true">·</span><span class="label">Publishes to</span> '
                     f'<code>{esc(default)}</code> <span class="label">by default</span>')
        if others:
            meta += ('<span aria-hidden="true">·</span><span class="label">Also</span> '
                     + " ".join(f"<code>{esc(name)}</code>" for name in others))
        body += ('<section class="card" id="use" aria-labelledby="use-title"><h2 id="use-title">Use this Pressbed</h2>'
                 f'<p class="meta">{meta}</p>')
        def mint_form(css: str, label: str) -> str:
            return (f'<form method="post" action="{base}/connect/code" class="connect-mint">'
                    f'{csrf_field(session["csrf"])}<button{css}>{label}</button></form>')
        if minted:
            body += (f'<div class="connect-minted" data-expires="{esc(minted["expiresAt"])}">'
                     '<p class="connect-timer" role="timer"><span class="muted">Expires in</span>'
                     f'<time class="mono" datetime="{esc(minted["expiresAt"])}">10:00</time>'
                     f'<span class="muted">at {esc(_exact(minted["expiresAt"]))}. The code works once.</span></p>'
                     '<p class="notice expired-note" role="alert" hidden>This code expired. Generate a new command.</p>')
            toggle = ('<input type="checkbox" class="variant-toggle" id="connect-browser-approval">'
                      '<label class="toggle-label" for="connect-browser-approval">Use browser approval instead</label>')
            body += (f'<div class="copy-card" id="connect-agent"><div class="copy-head"><h3>Copy for agent</h3>'
                     '<button type="button" class="secondary sm copy-text-button" hidden>Copy</button></div>'
                     f'{toggle}<pre class="copy-text variant-code">{esc(commands["agentCode"])}</pre>'
                     f'<pre class="copy-text variant-browser">{esc(commands["agentBrowser"])}</pre></div>')
            body += _copy_card("Terminal · npx", "connect-npx", commands["npxCode"])
            body += _copy_card("Python · uvx", "connect-uvx", commands["uvxCode"])
            body += '<p class="muted">Works with Tailscale Serve.</p></div>'
            body += mint_form(' class="secondary"', "Generate a new command")
        else:
            body += ('<p>Generate a one-time command. Paste it into your terminal or agent on the machine '
                     'that publishes.</p>')
            body += mint_form("", "Generate 10-min connect command")
            body += ('<p class="muted">Works with Tailscale Serve. Or run '
                     f'<code>{esc(commands["npxBrowser"])}</code> and approve the code in this browser.</p>')
        body += '</section>' + self_host
    body += f'<p><a href="{base}/cli/auth">Manage API keys →</a></p></div>'
    next_path = "/connect" if not minted else None  # No theme switch: it would post the one-time page away.
    return web_page("Connect", body, base_url, session, theme=theme, nav="connect", next_path=next_path,
                    script_nonce=script_nonce)
