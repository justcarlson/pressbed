/**
 * Grayscale document contact sheet. One self-contained HTML page that shows document captures in
 * grayscale so reviewers can judge openings, type hierarchy and page silhouette without color
 * bias. It is pure: it takes options and returns text.
 */
import { Schema } from "effect";
import { ThemeId, ViewportId } from "../schema.ts";
import { DocArchetypeId, DocPackId } from "./schema.ts";

const NonEmpty = Schema.String.check(Schema.isNonEmpty());

export const ContactSheetTileSchema = Schema.Struct({
  id: NonEmpty,
  pack: DocPackId,
  archetype: DocArchetypeId,
  viewport: ViewportId,
  theme: ThemeId,
  /** Path to a local capture image. Use `dataUri` for a fully self-contained sheet. */
  imagePath: Schema.optionalKey(NonEmpty),
  /** Inline `data:image/...` capture. Takes precedence over `imagePath`. */
  dataUri: Schema.optionalKey(NonEmpty),
  label: NonEmpty,
  pass: Schema.Boolean,
});
export type ContactSheetTile = typeof ContactSheetTileSchema.Type;

const FOLDED_VIEWPORTS: ReadonlyArray<string> = [
  "folded-landscape",
  "folded-portrait",
  "mobile",
  "compact",
];

const isFoldedViewport = (viewport: string): boolean => FOLDED_VIEWPORTS.includes(viewport);

const escapeHtml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const CSS = `
:root{color-scheme:light dark;--bg:#fafafa;--fg:#111;--muted:#5c5c66;--card:#fff;--border:#d9d9e0;--bad:#b42318;--bad-bg:#fef3f2;--good:#067647;--good-bg:#ecfdf3}
@media (prefers-color-scheme:dark){:root{--bg:#0b0b0e;--fg:#f2f2f5;--muted:#a0a0ab;--card:#16161b;--border:#2a2a33;--bad:#ff8a80;--bad-bg:#2a1513;--good:#6ce9a6;--good-bg:#0f2419}}
*{box-sizing:border-box}
html{background:var(--bg)}
body{margin:0;padding:16px 16px calc(64px + env(safe-area-inset-bottom,0px));background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,sans-serif}
header{margin:0 0 20px}
h1{font-size:20px;margin:0 0 4px;overflow-wrap:anywhere}
h2{font-size:16px;margin:28px 0 8px}
p{margin:0 0 8px;color:var(--muted);overflow-wrap:anywhere}
.grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fill,minmax(min(100%,260px),1fr));align-items:start}
.card{margin:0;background:var(--card);border:1px solid var(--border);border-radius:10px;padding:8px;min-width:0}
.thumb{display:block;width:100%;height:auto;border-radius:6px;border:1px solid var(--border);background:#fff;filter:grayscale(100%)}
.placeholder{display:grid;place-items:center;aspect-ratio:4/3;border-radius:6px;border:1px solid var(--border);color:var(--muted);font-size:12px;filter:grayscale(100%)}
figcaption{margin:8px 0 0;display:grid;gap:4px}
.label{font-weight:600;overflow-wrap:anywhere}
.meta{display:flex;justify-content:space-between;gap:8px;align-items:center;font-size:12px;color:var(--muted);overflow-wrap:anywhere}
.badge{display:inline-block;padding:1px 7px;border-radius:999px;font-size:11px;font-weight:700;letter-spacing:.02em;text-transform:uppercase}
.badge.pass{color:var(--good);background:var(--good-bg);border:1px solid var(--good)}
.badge.fail{color:var(--bad);background:var(--bad-bg);border:1px solid var(--bad)}
.empty{padding:24px 0;color:var(--muted)}
`;

interface TileGroup {
  readonly id: string;
  readonly title: string;
  readonly tiles: ReadonlyArray<ContactSheetTile>;
}

const renderTile = (tile: ContactSheetTile): string => {
  const source = tile.dataUri ?? tile.imagePath;
  const media =
    source === undefined
      ? `<div class="placeholder">No image</div>`
      : `<img class="thumb" loading="lazy" src="${escapeHtml(source)}" alt="${escapeHtml(`${tile.label} ${tile.viewport} ${tile.theme}`)}">`;
  const badge = tile.pass
    ? `<span class="badge pass">pass</span>`
    : `<span class="badge fail">fail</span>`;
  return (
    `<figure class="card" data-tile="${escapeHtml(tile.id)}" data-pack="${escapeHtml(tile.pack)}" data-archetype="${escapeHtml(tile.archetype)}" data-viewport="${escapeHtml(tile.viewport)}" data-theme="${escapeHtml(tile.theme)}">` +
    `${media}` +
    `<figcaption><span class="label">${escapeHtml(tile.label)}</span>` +
    `<div class="meta"><span>${escapeHtml(tile.pack)} &middot; ${escapeHtml(tile.archetype)} &middot; ${escapeHtml(tile.viewport)} &middot; ${escapeHtml(tile.theme)}</span>${badge}</div>` +
    `</figcaption></figure>`
  );
};

const renderGroup = (group: TileGroup): string => {
  if (group.tiles.length === 0) return "";
  const tiles = group.tiles.map(renderTile).join("");
  return `<section data-group="${escapeHtml(group.id)}"><h2>${escapeHtml(group.title)} (${group.tiles.length})</h2><div class="grid">${tiles}</div></section>`;
};

/** Build one self-contained grayscale contact sheet page with inline styles and no network assets. */
export const renderGrayscaleContactSheetHtml = (options: {
  readonly title: string;
  readonly generatedAt: string;
  readonly tiles: ReadonlyArray<ContactSheetTile>;
}): string => {
  const desktopTiles = options.tiles.filter((tile) => !isFoldedViewport(tile.viewport));
  const foldedTiles = options.tiles.filter((tile) => isFoldedViewport(tile.viewport));
  const groups: ReadonlyArray<TileGroup> = [
    { id: "desktop", title: "Desktop and wide widths", tiles: desktopTiles },
    { id: "folded", title: "Folded and phone widths", tiles: foldedTiles },
  ];
  const sections = groups.map(renderGroup).join("");
  const body =
    options.tiles.length === 0 ? `<p class="empty">No captures in this sheet.</p>` : sections;
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="theme-color" content="#fafafa"><title>${escapeHtml(options.title)}</title>` +
    `<style>${CSS}</style></head><body>` +
    `<header><h1>${escapeHtml(options.title)}</h1>` +
    `<p>Grayscale review sheet &middot; generated ${escapeHtml(options.generatedAt)} &middot; ${options.tiles.length} captures</p></header>` +
    `${body}</body></html>\n`
  );
};
