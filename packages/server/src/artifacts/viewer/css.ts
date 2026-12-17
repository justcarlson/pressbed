/**
 * The viewer's layout. It leans on the design-system tokens, so both themes and the touch sizes come
 * for free. One bar on desktop; two 48px bands up to 1024px; icon-only actions on a phone. The
 * inspector docks on desktop, floats over the page up to 1024px, becomes a bottom sheet on a
 * portrait phone and a side dock on a landscape phone.
 */
export const VIEWER_CSS = `
html, body { height: 100%; margin: 0; background: var(--background); color: var(--foreground); font-family: var(--font-sans); overflow: hidden; }
.vw {
  display: grid; height: 100dvh; width: 100%;
  grid-template-columns: minmax(0, 1fr) auto;
  grid-template-rows: auto auto minmax(0, 1fr) auto;
  grid-template-areas: "top top" "notes rail" "canvas rail" "film rail";
  background: var(--background);
}
#pb-app, .vchrome { display: contents; }
.vcanvas { grid-area: canvas; min-height: 0; min-width: 0; overflow: auto; position: relative; }
#pb-frame { display: block; width: 100%; height: 100%; min-height: 100%; border: 0; background: var(--background); }
.vw[data-closed] #pb-frame { visibility: hidden; }

/* ---- top bar ---- */
.vbar {
  grid-area: top; display: flex; align-items: center; gap: var(--space-3);
  height: var(--header-h); box-sizing: border-box; padding: 0 var(--space-4);
  border-bottom: 1px solid var(--border); background: var(--background); min-width: 0;
}
.vband { display: flex; align-items: center; gap: var(--space-2); min-width: 0; }
.vband-a { flex: 1 1 auto; }
.vband-a > :first-child { flex: none; }
.vband-b { flex: 0 0 auto; }
.vtype {
  flex: none; font-size: 11px; line-height: 1; letter-spacing: .04em; text-transform: uppercase;
  padding: 4px 8px; border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
  color: var(--muted-foreground);
}
.vtitle {
  flex: 1 1 auto; min-width: 0; margin: 0; font: inherit; font-size: var(--text-14); font-weight: 600;
  white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--foreground);
}
.vtitle-input {
  background: transparent; border: 1px solid transparent; border-radius: var(--radius-sm);
  height: var(--control-md); padding: 0 var(--space-2); box-sizing: border-box;
}
.vtitle-input:hover { border-color: var(--border); }
.vtitle-input:focus { border-color: var(--ring); outline: none; background: var(--card); }
.vowner {
  flex: none; font-size: 11px; line-height: 1; padding: 4px 8px; border-radius: 999px;
  background: var(--muted); color: var(--muted-foreground); border: 1px solid var(--border);
}
.vband .vaction { flex: none; gap: var(--space-2); white-space: nowrap; }
.vlabel { white-space: nowrap; }
.who { display: flex; align-items: center; flex: none; padding: 0 var(--space-1); }
.who .pb-avatar { margin-left: -6px; box-shadow: 0 0 0 2px var(--background); }
.who .pb-avatar:first-child { margin-left: 0; }
.who-more { font-size: 12px; color: var(--muted-foreground); margin-left: var(--space-1); }

/* ---- menus ---- */
.vmenu { min-width: 220px; }
.vmenu-versions { width: min(340px, calc(100vw - 32px)); }
.vmenu-list { display: flex; flex-direction: column; gap: var(--space-1); align-items: stretch; }
.vmenu-list .pb-button { justify-content: flex-start; text-decoration: none; }
.vmenu-group { display: flex; flex-direction: column; gap: var(--space-2); padding-top: var(--space-2); border-top: 1px solid var(--border); }
.vmenu-label { font-size: 12px; color: var(--muted-foreground); }
.vseg { display: flex; gap: var(--space-1); flex-wrap: wrap; }
.vlist { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--space-1); }
.vrow { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); flex-wrap: wrap; border-radius: var(--radius-sm); }
.vrow-link { display: flex; gap: var(--space-2); align-items: baseline; min-width: 0; flex: 1 1 140px; color: inherit; text-decoration: none; padding: var(--space-2); border-radius: var(--radius-sm); }
.vrow-link:hover { background: var(--row-hover); }
.vrow-link[aria-current="true"] { background: var(--muted); }
.vrow-n { font-family: var(--font-mono); font-size: 12px; }
.vrow-note { font-size: 13px; color: var(--muted-foreground); overflow: hidden; text-overflow: ellipsis; }
.vconfirm { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; font-size: 13px; }

/* ---- notices ---- */
.vnotes { grid-area: notes; display: flex; flex-direction: column; min-width: 0; }
.vnotes:empty { display: none; }
.vbanner, .linkbar, .vnote {
  display: flex; align-items: center; gap: var(--space-3); flex-wrap: wrap;
  padding: var(--space-2) var(--space-4); font-size: 13px; border-bottom: 1px solid var(--border);
  background: var(--muted); color: var(--foreground);
}
.vbanner-link, .linkbar a { color: var(--foreground); text-underline-offset: 3px; overflow-wrap: anywhere; }
.vnote-closed { background: var(--destructive); color: var(--destructive-foreground); }

/* ---- version filmstrip ---- */
.vfilm {
  grid-area: film; display: flex; align-items: center; gap: 6px; height: 36px; box-sizing: border-box;
  padding: 0 var(--space-3); border-top: 1px solid var(--border); background: var(--background);
  overflow-x: auto; overflow-y: hidden; scrollbar-width: thin; min-width: 0;
}
.vtick {
  flex: none; display: inline-flex; align-items: center; justify-content: center; min-width: 32px; height: 24px;
  padding: 0 8px; box-sizing: border-box; border-radius: 999px; border: 1px solid var(--border-strong);
  color: var(--muted-foreground); font-size: 12px; font-family: var(--font-mono); text-decoration: none;
}
.vtick:hover { color: var(--foreground); }
.vtick[data-live="true"] { background: var(--primary); border-color: var(--primary); color: var(--primary-foreground); }
.vtick[data-selected="true"]:not([data-live="true"]) { box-shadow: 0 0 0 2px var(--ring); color: var(--foreground); }
@media (pointer: coarse), (max-width: 1024px), (max-height: 420px) and (orientation: landscape) {
  .vfilm { height: 44px; }
  .vtick { height: 32px; min-width: 40px; }
}

/* ---- inspector ---- */
.pb-inspector {
  grid-area: rail; display: flex; flex-direction: column; box-sizing: border-box; width: 360px; min-height: 0;
  border-left: 1px solid var(--border); background: var(--background); overflow-y: auto; overscroll-behavior: contain;
  padding: 0 var(--space-4) calc(var(--space-4) + var(--safe-bottom, 0px));
}
.vrail-head { display: flex; justify-content: flex-end; align-items: center; padding-top: var(--space-2); }
.vgrip { display: none; width: 40px; height: 4px; border-radius: 2px; background: var(--border-strong); margin: 0 auto; }
.vpanel { display: flex; flex-direction: column; gap: var(--space-3); min-width: 0; }
.vcompose { display: flex; flex-direction: column; gap: var(--space-2); align-items: stretch; }
.vcompose .pb-button { align-self: flex-start; }
.vpanel textarea, .vreply textarea {
  width: 100%; box-sizing: border-box; resize: vertical; min-height: 64px; padding: var(--space-2);
  font: inherit; font-size: var(--text-14); color: var(--foreground); background: var(--card);
  border: 1px solid var(--border-strong); border-radius: var(--radius-sm);
}
.vpanel textarea:focus, .vreply textarea:focus { outline: none; border-color: var(--ring); }
.vanchor { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); padding: var(--space-1) var(--space-2); border: 1px dashed var(--border-strong); border-radius: var(--radius-sm); font-size: 13px; }
.vcomments, .vlines, .vsessions, .vmsgs { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: var(--space-3); }
.vsessions { flex-direction: row; flex-wrap: wrap; gap: var(--space-1); }
.vc { border: 1px solid var(--border); border-radius: var(--radius); padding: var(--space-3); display: flex; flex-direction: column; gap: var(--space-2); background: var(--card); }
.vc[data-resolved="true"] { opacity: .65; }
.vquote { text-align: left; font: inherit; font-size: 13px; color: var(--muted-foreground); background: transparent; border: 0; border-left: 3px solid var(--border-strong); padding: var(--space-1) var(--space-2); cursor: pointer; overflow-wrap: anywhere; }
.vquote:hover { color: var(--foreground); }
.vmsgs { gap: var(--space-2); }
.vmsgs p, .vline p { margin: 2px 0 0; overflow-wrap: anywhere; white-space: pre-wrap; font-size: var(--text-14); }
.vtime { margin-left: var(--space-2); font-size: 12px; color: var(--muted-foreground); }
.vc-actions { display: flex; align-items: center; gap: var(--space-1); flex-wrap: wrap; }
.vhint, .vempty { margin: 0; font-size: 13px; color: var(--muted-foreground); }
.vhint-bad { color: var(--destructive); }
.vreply { display: flex; flex-direction: column; gap: var(--space-2); align-items: flex-start; }
.vchat-top { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); flex-wrap: wrap; }
.vmachine { font-size: 13px; color: var(--muted-foreground); }
.vmachine[data-online="true"]::before { content: ""; display: inline-block; width: 8px; height: 8px; border-radius: 50%; background: var(--success); margin-right: 6px; }
.vline { padding: var(--space-2); border-radius: var(--radius-sm); background: var(--muted); }
.vline-agent { background: var(--card); border: 1px solid var(--border); }
.vstate { display: inline-flex; align-items: center; gap: var(--space-2); font-size: 12px; color: var(--muted-foreground); }
.vstate-ok { color: var(--success); }
.vstate-bad { color: var(--destructive); }

/* inspector over the page: up to 1024px */
@media (max-width: 1024px) {
  .vbar { flex-direction: column; align-items: stretch; height: auto; padding: 0; gap: 0; }
  .vband { height: 48px; box-sizing: border-box; padding: 0 var(--space-3); }
  .vband-b { border-top: 1px solid var(--border); overflow: hidden; justify-content: flex-start; }
  .vband-b .who { margin-left: auto; }
  .pb-inspector {
    position: fixed; right: 0; bottom: 0; top: calc(var(--header-h) * 2); z-index: 40;
    width: min(360px, 100%); box-shadow: var(--shadow-popover); border-left: 1px solid var(--border-strong);
  }
}
/* phone */
@media (max-width: 600px) {
  .vband-b { gap: 2px; }
  .vband .vaction .vlabel, .vtoggle .vlabel {
    position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden;
    clip: rect(0 0 0 0); white-space: nowrap; border: 0;
  }
  .vband .vaction { width: 44px; min-width: 44px; padding: 0; justify-content: center; position: relative; }
  .vband-b .who { display: none; }
  .vtype { padding: 3px 6px; }
  .vtoggle .pb-badge { position: absolute; top: 2px; right: 0; transform: scale(.85); }
}
@media (max-width: 600px) and (orientation: portrait) {
  .pb-inspector {
    top: auto; left: 0; right: 0; width: auto; max-height: 85dvh; height: min(85dvh, 560px);
    border-left: 0; border-top: 1px solid var(--border-strong); border-radius: var(--radius-lg) var(--radius-lg) 0 0;
  }
  .vgrip { display: block; position: absolute; left: 50%; top: 8px; transform: translateX(-50%); }
  .vrail-head { padding-top: var(--space-4); }
}
/* landscape phone: dock on the right and keep the page beside it */
@media (max-width: 767px) and (max-height: 420px) and (orientation: landscape) {
  .pb-inspector {
    position: fixed; top: calc(var(--header-h) * 2); bottom: 0; right: 0; left: auto;
    width: min(320px, 84vw); max-height: none; height: auto; border-radius: 0;
    border-left: 1px solid var(--border-strong);
  }
  .vgrip { display: none; }
  .vw:has(.pb-inspector) .vcanvas, .vw:has(.pb-inspector) .vfilm, .vw:has(.pb-inspector) .vnotes {
    margin-right: min(320px, 84vw);
  }
}

/* ---- fullscreen, toast, print ---- */
[data-fs="true"] { display: none !important; }
.vexit { position: fixed; top: 12px; right: 12px; z-index: 70; }
#pb-toast {
  position: fixed; left: 50%; bottom: calc(16px + var(--safe-bottom, 0px)); transform: translateX(-50%); z-index: 80;
  max-width: min(420px, calc(100vw - 32px)); padding: var(--space-2) var(--space-4); border-radius: var(--radius);
  background: var(--foreground); color: var(--background); font-size: 13px;
}
#pb-toast[hidden] { display: none; }
@media print {
  .vbar, .vnotes, .vfilm, .pb-inspector, #pb-toast, .vexit { display: none !important; }
  html, body { overflow: visible; height: auto; }
  .vw { display: block; height: auto; }
  #pb-frame { height: 100vh; }
}
`;
