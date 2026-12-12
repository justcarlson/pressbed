/**
 * The contact sheet: one self-contained HTML page that shows every capture, grouped by surface,
 * with the failed checks next to each. Thumbnails are inline data URIs, so the file opens
 * anywhere and links to nothing outside itself. It is pure: it takes data and returns text.
 */
import { FLOW_IDS } from "./schema.ts";
import type {
  DeterministicAuditReportType,
  StateIdType,
  SurfaceCheckResultType,
  SurfaceIdType,
  ThemeIdType,
  ViewportIdType,
} from "./schema.ts";

export interface Thumbnail {
  readonly surface: SurfaceIdType;
  /** `base` for the page at rest; any other id is an open-overlay state. Omitted means `base`. */
  readonly state?: StateIdType;
  readonly viewport: ViewportIdType;
  readonly theme: ThemeIdType;
  /** A `data:image/...` URI. */
  readonly dataUri: string;
  /** The PNG file name in the run folder. */
  readonly file: string;
}

const escapeHtml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const percent = (value: number): string => `${Math.round(value * 1000) / 10}%`;

const isFlow = (check: string): boolean => (FLOW_IDS as ReadonlyArray<string>).includes(check);

/**
 * The failed capture checks for one card, matched on (surface, state, viewport, theme). A state
 * card never shows a base failure and a base card never shows a state failure. Flow results have
 * their own section: a flow is not a property of one picture.
 */
export const failuresFor = (
  results: ReadonlyArray<SurfaceCheckResultType>,
  thumb: Pick<Thumbnail, "surface" | "state" | "viewport" | "theme">,
): ReadonlyArray<SurfaceCheckResultType> =>
  results.filter(
    (result) =>
      !result.pass &&
      !isFlow(result.check) &&
      result.surface === thumb.surface &&
      result.state === (thumb.state ?? "base") &&
      result.viewport === thumb.viewport &&
      result.theme === thumb.theme,
  );

const CSS = `
:root{color-scheme:light dark;--bg:#fafafa;--fg:#111;--muted:#5c5c66;--card:#fff;--border:#d9d9e0;--bad:#b42318;--good:#067647}
@media (prefers-color-scheme:dark){:root{--bg:#0b0b0e;--fg:#f2f2f5;--muted:#a0a0ab;--card:#16161b;--border:#2a2a33;--bad:#ff8a80;--good:#6ce9a6}}
*{box-sizing:border-box}
html{background:var(--bg)}
body{margin:0;padding:16px 16px calc(64px + env(safe-area-inset-bottom,0px));background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,sans-serif}
h1{font-size:20px;margin:0 0 4px}
h2{font-size:16px;margin:28px 0 8px}
p{margin:0 0 8px;color:var(--muted)}
.grid{display:grid;gap:12px;grid-template-columns:repeat(auto-fill,minmax(min(100%,240px),1fr))}
.card{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:8px;min-width:0}
.card img{display:block;width:100%;height:auto;border-radius:6px;border:1px solid var(--border)}
.meta{display:flex;justify-content:space-between;gap:8px;margin:6px 0 0;font-size:12px}
.bad{color:var(--bad)}.good{color:var(--good)}
table{border-collapse:collapse;width:100%;font-size:12px}
td,th{border-bottom:1px solid var(--border);padding:4px 6px;text-align:left;overflow-wrap:anywhere}
ul{margin:6px 0 0;padding-left:16px;font-size:12px;color:var(--bad)}
li{overflow-wrap:anywhere}
`;

/** Build the page. Surfaces appear in the order of first use. */
export const renderContactSheet = (
  report: DeterministicAuditReportType,
  thumbnails: ReadonlyArray<Thumbnail>,
): string => {
  const surfaces = [...new Set(thumbnails.map((thumb) => thumb.surface))];
  const sections = surfaces.map((surface) => {
    const cards = thumbnails
      .filter((thumb) => thumb.surface === surface)
      .map((thumb) => {
        const failures = failuresFor(report.results, thumb);
        const verdict =
          failures.length === 0
            ? `<span class="good">pass</span>`
            : `<span class="bad">${failures.length} failed</span>`;
        const stateLabel =
          thumb.state === undefined || thumb.state === "base" ? "" : ` · ${thumb.state}`;
        const list =
          failures.length === 0
            ? ""
            : `<ul>${failures
                .map(
                  (failure) =>
                    `<li><b>${escapeHtml(failure.check)}</b> ${escapeHtml(failure.detail)}</li>`,
                )
                .join("")}</ul>`;
        return (
          `<figure class="card" style="margin:0">` +
          `<img loading="lazy" src="${thumb.dataUri}" alt="${escapeHtml(`${surface}${stateLabel} ${thumb.viewport} ${thumb.theme}`)}">` +
          `<figcaption><div class="meta"><span>${escapeHtml(thumb.viewport)} · ${escapeHtml(thumb.theme)}${escapeHtml(stateLabel)}</span>${verdict}</div>${list}</figcaption>` +
          `</figure>`
        );
      })
      .join("");
    return `<section><h2>${escapeHtml(surface)}</h2><div class="grid">${cards}</div></section>`;
  });
  const flowResults = report.results.filter((result) => isFlow(result.check));
  const flowSection =
    flowResults.length === 0
      ? ""
      : `<section><h2>Flows</h2><table>${flowResults
          .map(
            (result) =>
              `<tr><td>${escapeHtml(result.check)}</td><td>${escapeHtml(result.viewport)} · ${escapeHtml(result.theme)}</td>` +
              `<td class="${result.pass ? "good" : "bad"}">${result.pass ? "pass" : "fail"}</td><td>${escapeHtml(result.detail)}</td></tr>`,
          )
          .join("")}</table></section>`;
  const { summary } = report;
  return (
    `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="theme-color" content="#fafafa"><title>Pressbed UI contact sheet</title>` +
    `<style>${CSS}</style></head><body>` +
    `<h1>Pressbed UI contact sheet</h1>` +
    `<p>Run ${escapeHtml(report.runId)} · rubric ${escapeHtml(report.rubricVersion)} · ${escapeHtml(report.generatedAt)}</p>` +
    `<p>${summary.passed} of ${summary.total} checks pass (${percent(summary.passRate)}).</p>` +
    `${sections.join("")}${flowSection}</body></html>\n`
  );
};
