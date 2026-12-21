---
name: pressbed
description: >-
  Store, upload, keep, publish, search, and retrieve documents, files, media,
  and static sites on a private Pressbed server over CLI or MCP. Use this skill
  when a user asks to save a file, image, video, audio, PDF, archive, or asset,
  publish a plan, report, recap, HTML page, or multi-file site, download or
  search drafts, run the ingest pipeline, share drafts, or manage API keys.
metadata:
  visibility: exported
---

# Pressbed

Pressbed is a self-hosted, private-first store and publisher for documents, files, media, and static sites.
It is built for coding agents and engineering teams over CLI, HTTP, and MCP.
It keeps versioned pages, deduplicated binary files, and multi-file sites, runs an ingest pipeline, and provides tags, search, and access grants.
The name Pressbed does not mean a checklist or an agent plan mode.
Pressbed works with Tailscale Serve so a pod can stay on a private tailnet.
Pressbed is not made by or affiliated with Tailscale.

## What to use when

| Task | Command or tool | Limits and notes |
| --- | --- | --- |
| Publish Markdown, plain text, HTML, or an `.html` folder | `pressbed upload FILE\|DIR --new --tag <stream>` | Up to 512 KiB per page, 50 pages. Themes and layouts apply to `.md` and `.txt`. |
| Store a file or media (image, PDF, audio, video, CSV, ZIP) | `pressbed put FILE\|- --tag <stream>` | Deduplicates by SHA-256 and streams 8 MiB parts. Up to 5 GiB on Node, 100 MiB on Worker. |
| Publish a multi-file static site (HTML, CSS, JS, assets) | `pressbed site put DIR --strict --json --tag <stream>` | Needs root `index.html`. Up to 10,000 files. Safe walk skips secrets and escaping links. |
| Download a file, site ZIP, or page raw HTML | `pressbed get REF [-o PATH]` | Verifies SHA-256 against the server ETag. Never overwrites an existing file. |
| Download a page draft to edit and re-upload | `pressbed download REF` | Writes versioned `.html` (or folder) and binds it locally for `pressbed upload`. |
| Search, list, read text, or store small items over MCP | `POST /mcp` (`pressbed_*` tools) | 4 `ro` read tools and 6 `rw` write tools. ~3 MiB request cap; use `pressbed put` for larger files. |

## Connect to a Pressbed server

Use the direct HTTPS client. It needs Node 24 or newer and network access to the server.
A server on a tailnet needs a device on that tailnet.
Run one command to sign in, save a key, and install this skill:

```sh
npx -y pressbed connect https://plans.example.ts.net
```

The command opens a browser approval. Pass `--code CODE` to use a one-time code instead.
The saved key never appears in command output.
It lives in `~/.pressbed/credentials.json` with mode 0600, one entry per server.
`PRESSBED_API_KEY` overrides the saved key.
Pass `--no-skill` to skip skill installation, or `--replace-ssh` to overwrite an older SSH-based skill.
Run `pressbed skill install` (optionally with `--dir PATH`) to refresh the skill later.

If the server is unreachable, accept the Tailscale share invite first.
Then run the command on a device connected to Tailscale.

To host a server, run `npx pressbed init` to scaffold a hardened Docker Compose folder.

Legacy names keep working.
The `tailplan` and `tailplan-share` commands, `TAILPLAN_*` variables, `~/.tailplan/` folders, `tp_` keys, and `<meta name="tailplan-ui">` stay supported.
Legacy commands print a deprecation notice on stderr only.

## Store files, media, and sites

Use `pressbed put` for any file or media asset: images, PDFs, audio, video, datasets, or archives.
The server classifies `image/*`, `video/*`, and `audio/*` as `media` drafts and other types as `file` drafts.
Each commit queues the ingest pipeline automatically.

```sh
pressbed put report.pdf --title "Q3 report" --tag reports
pressbed put hero.png --slug brand-hero --tag brand --visibility workspace
pressbed put - --mime text/csv --title "Export" < data.csv
```

Pass `-` in place of `FILE` to read standard input.
Pass `--mime TYPE` when the file name does not imply the media type.
Options include `--title`, `--description`, `--slug`, `--tag`, `--workspace`, `--visibility private|workspace|authenticated|link`, `--draft` (shorthand for `--visibility private`), `--expires`, and `--json`.
`--expires` accepts an ISO 8601 timestamp or a span such as `90m`, `12h`, `7d`, or `2w`.
The client hashes each file with SHA-256 and skips blobs the server already holds.
Files over 8 MiB stream in 8 MiB resumable parts (default max 5 GiB on Node, 100 MiB on Cloudflare Worker).

Open `/f/REF` in a signed-in browser for the file viewer, or fetch `/f/REF/raw` for raw bytes with HTTP Range support.
Safe inline types (`png`, `jpeg`, `gif`, `webp`, `avif`, `mp4`, `webm`, `quicktime`, `audio/*`, `text/plain`, `application/pdf`) display inline.
Other types, including SVG, HTML, and ZIP files, download as attachments under a strict sandbox CSP.

Download a stored draft with `pressbed get`:

```sh
pressbed get REF -o ./downloads/
```

`REF` is a draft ID, slug, or draft URL.
`pressbed get` downloads a file or media draft (`/f/REF`), or a site draft as a ZIP (`/f/REF/archive`).
For a page draft, it downloads the raw HTML (`/d/REF/raw`).
It verifies the SHA-256 digest when the server sends an ETag and refuses to overwrite an existing file.

Publish a multi-file static site with `pressbed site put`:

```sh
pressbed site put ./dist --dry-run --json
pressbed site put ./dist --strict --json --tag docs
```

The folder must contain a root `index.html` and at most 10,000 files (max 1,024-byte relative paths).
Options match `pressbed put` plus `--concurrency 1..16` (default 4), `--dry-run`, and `--strict`.
Run `--dry-run` first to inspect file counts, deduplication, and skipped items without uploading bytes.
`--strict` exits with code 2 before any upload when any file is skipped or flagged.
The safe walk skips `.git`, `node_modules`, `.ssh`, and secret files (`.env*`, SSH private keys, `*.pem`, `*.key`).
It also skips secret-looking text (scanned up to 4 MiB per file), escaping symlinks, symlink directories, broken symlinks, and special files.
Use `--strict` in every automated publish and check the JSON output before continuing.
Active sites serve from the cookie-less site listener under signed capability links (`/s/<token>/`, valid 2 hours or until draft expiry).

## Run the ingest pipeline

The server queues ingest jobs when a file, media, or site draft commits.
Page (`doc`) drafts have no ingest pipeline.
Queued steps depend on the draft type:

| Draft type | Pipeline steps |
| --- | --- |
| Video | `probe`, `thumb` (poster JPEG), `transcript`, `summary`, `index` |
| Audio | `probe`, `transcript`, `summary`, `index` |
| Image or ZIP | `probe` (media metadata or ZIP listing up to 5,000 entries), `thumb` (image thumbnail or SVG `zip_card`), `index` |
| Site | `site_shot` (1280x720 sandboxed headless Chromium PNG), `summary`, `index` |
| Text file | `probe` (line and byte counts), `summary`, `index` |
| Other binary file (such as PDF) | `probe`, `index` |

`pressbed worker` claims jobs and runs them with local tools:

```sh
pressbed worker --once
pressbed worker --concurrency 2
```

Options include `--once`, `--concurrency 1..8` (default 2), `--poll-ms` (default 5000), `--token-file`, and `--json`.
The worker requires a `worker`-scoped API key (admin-only to create; restricted to `/api/ingest/*`).
Any key scope or browser session can read queue counts at `GET /api/ingest/status`.
Missing optional tools (`ffmpeg`, `ffprobe`, Chromium, transcriber, or LLM endpoint) skip their step without failing the job.
Derivatives (`poster`, `thumb`, `site_shot`, `zip_card`, up to 16 MiB) are served at `/f/REF/derivatives/<kind>`.
Run `pressbed reindex REF` to queue the pipeline again for a file, media, or site draft.
Read `docs/deploy.md` for `PRESSBED_WORKER_*` tool and model settings.

## Use Pressbed from an MCP client

Pressbed speaks MCP at `POST /mcp` using Streamable HTTP in JSON response mode (protocol `2025-06-18`).
It sends one JSON body per single JSON-RPC message and no event stream; `GET /mcp` answers 405.
Request bodies are capped at about 3 MiB on both Node and Cloudflare Worker.
Send an API key in the `Authorization: Bearer` header.

Create a key with the lowest scope needed:

```sh
pressbed keys create --scope ro agent-reader
```

A `ro` key exposes four read-only tools:

| Tool | Use |
| --- | --- |
| `pressbed_list` | List drafts (newest first). Filter by `view` (`active`, `all`, `archived`, `favorites`, `deleted`), `tag`, and `limit` (up to 200). |
| `pressbed_search` | Search titles, text, tags, filenames, summaries, transcripts, and agent provenance. Returns snippets. |
| `pressbed_get` | Read draft metadata plus optional `summary`, `transcript`, `files` (paginated site files or ZIP entries), and `download` URL. |
| `pressbed_read_text` | Read a document or text file in windows up to 256 KiB (default 64 KiB). Pass `nextOffset` for the next window. |

An `rw` key adds six write tools:

| Tool | Use |
| --- | --- |
| `pressbed_put_doc` | Publish Markdown or plain text. Pass `draftId` or an existing `slug` to add a version. |
| `pressbed_put_file` | Store a small file via `text` (UTF-8) or `contentBase64`. Use `pressbed put` for large files. |
| `pressbed_tag` | Replace tags (`tags`) or update them (`add`, `remove`). |
| `pressbed_trash` | Move a draft to the trash and revoke its public links. |
| `pressbed_restore` | Restore a draft from the trash. |
| `pressbed_reindex` | Queue the ingest pipeline again for a file, media, or site draft. |

`tools/list` returns only tools allowed by the key scope.
The server enforces scope on every tool call: a `ro` key calling a write tool gets HTTP 403.
A `worker` key gets 403 on `/mcp`; a missing or invalid key gets 401.

Add the server to an MCP client:

```json
{
  "mcpServers": {
    "pressbed": {
      "type": "http",
      "url": "https://plans.example.ts.net/mcp",
      "headers": { "Authorization": "Bearer ${PRESSBED_API_KEY}" }
    }
  }
}
```

Keep the key in the environment rather than writing it into config files.

### Provenance headers

The CLI sends `X-Pressbed-Agent` (`PRESSBED_AGENT`, or `user@host` when unset) and `X-Pressbed-Source: cli`.
The MCP endpoint forwards `X-Pressbed-Agent` and defaults `X-Pressbed-Source` to `mcp`.
The server stores both values as searchable draft metadata.
Never rely on provenance headers for access control; any client can set them.

## Publish a document or page

Use `pressbed upload` for standalone Markdown, plain text, static HTML, or an `.html`-only folder (up to 512 KiB per page, 50 pages).
Use `pressbed site put` instead when a folder includes CSS, JS, images, or other non-HTML assets.

1. Read the complete source material and separate completed work from incomplete work.
2. Verify numbers and claims against live data or primary sources before writing.
3. Write one standalone `.html`, `.md`, or `.txt` file, or a folder of `.html` pages.
   Prefer static HTML for plans, comparisons, and decision reports.
   Use Markdown for quick notes or the `brief` layout.
4. Use a temporary source file unless the user requests a durable repository document.
5. Remove credentials, secret values, access URLs, and sensitive personal data before publishing.
   Do not over-censor ordinary private context on a private draft.
6. Publish a new draft, or update an existing draft in place with `--draft <draft-id>`:

   ```sh
   pressbed upload /path/to/artifact.html --new --tag <stream>
   ```

   Replace `<stream>` with the project or topic name.
7. Copy the `URL:` value from the output. It uses `/d/ID/share` when available; in JSON output prefer `shareUrl` and fall back to `publicUrl`.
8. Verify the URL with `curl -fsS` from a device that can reach the server.
9. For custom HTML or layout changes, verify at the 9 canonical viewports in light and dark modes.
   Test 1440x900, 1280x800, 768x1024, 951x585, 669x867, 594x368, 390x844, 382x580, and 360x780.
10. Return the URL, a short description, and the repository path if step 4 created a durable file.

Always return a Pressbed URL when the user asks for a Pressbed page.
Do not return only a local Markdown path as a fallback.
If `pressbed` is unavailable, run the connect command above and start a new agent session after installing the skill.

Update an existing draft only when the user asks for a revision:

```sh
pressbed upload /path/to/artifact.md --draft <draft-id>
```

Use `--new` for all other document uploads.
Re-uploading identical content keeps the current version and returns `unchanged`.

## Tag, search, share, and manage drafts

### Tags

Pass `--tag <stream>` on every new draft to organize `/dashboard`.
Repeat `--tag` or separate tags with commas, up to 10 tags per draft.
A tag has 1 to 32 lowercase letters, digits, dots, underscores, or hyphens.

```sh
pressbed upload plan.md --new --tag docs --tag architecture --favorite
pressbed tag REF +docs -old-tag
pressbed tag REF --set docs,architecture
pressbed tag REF --set ""
```

`PRESSBED_PROJECT` and `PRESSBED_TAGS` join new drafts automatically alongside `--tag` flags (up to 10 total).
The client never uses the working directory name as a tag and skips env tags on updates.
Re-uploading without `--tag` keeps existing tags; passing `--tag` replaces them.

### List and search

```sh
pressbed list --tag docs
pressbed list --q "is:fav tag:docs v:>1" --sort updated --dir desc
pressbed list --archived --json
```

CLI list filters are `--tag`, `--view`, `--q`, `--sort`, `--dir` (`asc` or `desc`), `--repo`, and `--archived`.
CLI `--view` values are `active`, `favorites`, `living`, `shared`, `archived`, and `all`.
The dashboard and API also support `docs`, `files`, `media`, `sites`, and `deleted` views.
CLI `--sort` values are `updated`, `living`, `favorited`, `created`, `title`, and `relevance`.
Query operators in `--q` include `is:fav`, `is:living`, `is:archived`, `is:disabled`, `is:shared`, and `is:untagged`.
Filter fields include `tag:`, `repo:`, `vis:`, `ws:`, `v:>1`, `after:YYYY-MM-DD`, `before:YYYY-MM-DD`, and `age:<7d`.

### Sharing, visibility, and public links

Use `pressbed share REF` to inspect who can read a draft.
Change audience settings only when the user asks for that change:

```sh
pressbed share REF --visibility workspace --workspace team-a
pressbed share REF --grant-email alice@example.com --role viewer
pressbed share REF --grant-tailscale alice@github --grant-group engineering
pressbed share REF --revoke-email alice@example.com
```

New uploads also accept `--workspace`, `--visibility private|workspace|authenticated|link`, `--grant-email`, `--grant-tailscale`, `--grant-group`, and `--grant-role viewer|editor`.

Public sharing publishes a static snapshot to Cloudflare Pages and requires explicit user approval (`--i-approve-public-sharing`).
Never share a draft publicly without approval.
Default mode is end-to-end encrypted with the key in the `#k=` URL fragment; `--public` publishes plain text.
Public shares expire automatically (default 14 days, max 90 days) and run through a fail-closed secret scanner before upload.
Commands: `pressbed public init`, `pressbed publish-public`, `pressbed list-public`, `pressbed revoke-public`, `pressbed sweep-expired`, `pressbed open`, and `pressbed export-capsule`.

### Lifecycle, keys, and checks

- `pressbed check [FILE_OR_DIR] [--slug NAME]` validates markup, sandbox rules, and slug availability (falls back to local checks offline).
- `pressbed history REF --json` inspects version history; `pressbed upload FILE --description TEXT` sets a stable description.
- `pressbed favorite REF` and `pressbed unfavorite REF` pin or unpin drafts.
- `pressbed archive REF` and `pressbed unarchive REF` hide or restore a draft on the active dashboard while keeping URLs live.
- `pressbed disable REF [--reason TEXT]` and `pressbed enable REF` turn draft URLs off or back on.
- `pressbed trash REF` and `pressbed restore REF` move drafts to or from trash (default 30-day retention; revokes public shares).
- `pressbed purge REF` deletes a draft permanently; unreferenced blobs sweep after the grace period.
- `pressbed delete REF` soft-deletes a draft and revokes its public shares.
- `pressbed whoami` and `pressbed auth login [--device] | set | logout` manage CLI sessions.
- `pressbed keys list | create [--scope ro|rw|worker] NAME | revoke KEY_ID` manages API keys.
- Open `/dashboard` for the web UI and `/cli/auth` to create or revoke named keys.

## Built-in document themes and typography

Use the server theme system for Markdown and plain text documents.
List installed palettes before picking a non-default theme:

```sh
pressbed themes --json
pressbed typography --json
pressbed upload plan.md --new --theme warm-editorial --mode auto
pressbed upload notes.md --new --theme flexoki-light --typography all-sans
pressbed upload report.md --new --theme auto --document-type technical
```

### Current CLI themes and layouts

Pressbed ships four launch packs: `press`, `grid`, `studio`, and `index`.
The legacy `warm-editorial` pack stays available on explicit request.
Pass any pack name or theme ID from `pressbed themes --json` to `--theme`.
An explicit `--theme ID` overrides automatic selection.
Layouts are `reading` (default) and `brief` (`--layout ID`). Color mode is `--mode auto|light|dark`.

`theme: auto` reads `tailplan_themes/selection.json` v2 and routes by document type.
New documents no longer default to `warm-editorial`.
Unclassified uploads fall back to `press`.

Typography presets are `serif-sans` (default: serif headings, sans-serif body) and `all-sans` (all sans-serif).
Do not interpret this preference as all-serif. Keep code monospace and use system font stacks without external fonts.
List presets at `GET /api/typography`. Custom presets live in `tailplan_themes/typography/*.json`.
Each published version freezes its resolved HTML, theme tokens, and preset checksum; palette updates never rewrite historical versions.

Plain `.txt` files preserve literal markup and line breaks in the reading layout.
Arbitrary static HTML keeps its original styles; do not pass theme options with HTML files.

### Packs, archetypes, and intent routing

Four launch packs define visual identity across documents.
Each pack defines light and dark palettes, and Pigment can override brand colors.

| Pack | Ground | Accent | Type | Charts |
| --- | --- | --- | --- | --- |
| `Press` | Newsprint (`#FAF9F6`) | Oxblood (`#9E2A2B`) | Newsreader serif | Tol Muted |
| `Grid` | Pure white (`#FFFFFF`) | Cobalt (`#1D4ED8`) | IBM Plex Sans | Okabe-Ito |
| `Studio` | Limestone bone (`#F3F0EA`) | Verdigris (`#1F6E66`) | Fraunces serif | Tol Muted |
| `Index` | Cool concrete (`#F1F2F0`) | Braun vermilion (`#D9480F`) | Light Geist and IBM Plex Mono | Okabe-Ito |

Studio pairs limestone bone with weathered slate (`#1F2428`) for ink.
Index pairs cool concrete with carbon ink (`#121212`).
`warm-editorial` is an opt-in legacy pack and never a default.

Six archetypes define document structure, each supporting a default pack and one alternative:

| Archetype | Structure | Default pack | Alternative pack |
| --- | --- | --- | --- |
| `Article` | Title, opening paragraph, and reading column | `Press` | `Studio` |
| `Decision` | Recommendation with reasons beside it | `Grid` | `Press` |
| `Spec` | Controls, contents, and numbered steps | `Grid` | `Index` |
| `Comparison` | Candidates aligned against shared criteria | `Grid` | `Studio` |
| `Portfolio` | Lead specimen and annotated gallery | `Studio` | `Press` |
| `Report` | Lead finding with supporting evidence | `Index` | `Press` |

The catalog supports 12 curated pairings: two packs for each archetype.
Request a different pairing and Pressbed lists the two supported choices.

Deterministic intent routing maps each document type to a pack and archetype:

| Intent | Pack / archetype |
| --- | --- |
| document, essay | `Press` / `Article` |
| notes | `Studio` / `Article` |
| plan, proposal | `Grid` / `Decision` |
| technical, spec, reference | `Grid` / `Spec` |
| runbook | `Index` / `Spec` |
| comparison | `Grid` / `Comparison` |
| portfolio, brand | `Studio` / `Portfolio` |
| report | `Index` / `Report` |
| digest | `Press` / `Report` |
| brief | `Press` / `Article` |

Selection honors an explicit choice first, then a saved revision or series design.
Otherwise it uses the declared intent.
Unclassified uploads fall back to `Press` / `Article`.
Renaming a file leaves its design intact.
Frontmatter accepts `pack`, `archetype`, and `mode`.
`layout=brief` remains a source format with the same navigation and evidence blocks.

### Hand-written HTML defaults

Follow the Pure-Space Law for custom HTML and CSS.
Cards are off by default: remove card wrappers, drop shadows, and boxed containers from ordinary content.
Never use `border-left` accent strokes on panels, callouts, verdicts, or blockquotes, including pseudo-element strokes.
Avoid decorative dividers between sections, columns, and metrics.
Keep chart axes, baselines, ticks, subtle reference gridlines, and bar tracks.
These quantitative reading instruments use `--viz-axis`, `--viz-grid`, and `--viz-track`.
Build hierarchy through whitespace, the Law of Proximity, and typographic scale and weight contrast.
Align columns on an invisible grid with 32-48px gutters and 48-72px section rhythm.
Use one restrained focal accent. A quiet full-width band can mark a change of subject.
Like chart axes and gridlines, table rules help readers track values across columns.
Keep a crisp header rule in `thead`. Never remove the fine horizontal hairlines between `tbody` rows.
Keep rows compact. Do not box tables or draw vertical column lines.
Align text left. Align numbers right with `data-align="end"` on headers and cells and use `tabular-nums`.

- Start from the chosen pack's typography, colors, and spacing instead of one fixed warm editorial stack.
- Never put Georgia first in a serif stack, and avoid bold (700) serif headings.
- Skip mandatory kicker, title, dek, chip row, and verdict card anatomy; let the content choose its opening.
- Omit a recommendation, metric, or status row when the source lacks one.
- Lead with the main point, keep visible prose focused, and place long specs or raw logs inside `<details>`.
- Build architecture diagrams, flows, tier maps, and matrices in semantic HTML with CSS Grid or Flexbox, not static images or text-heavy `<svg>` blocks.
- Keep diagram text selectable, wrap naturally, stack to one column on phones, and do not repeat diagram labels verbatim in adjacent prose.
- Reserve inline `<svg>` for numeric charts and small icons or connectors. Size charts to container width and fit 360px phones. Keep ticks 44px apart. Put units in the scale header or on the last tick. Link marks to sources in a new tab with hover titles.
- Include `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">` (Pressbed warns if missing) and keep zero sideways scroll at 320px.
- Standardize on width breakpoints at `480px`, `700px`, and `1024px`. Add an orthogonal `max-height: 480px` query for short or folded-landscape screens.
- Use `@container` queries for block responsiveness. Use `minmax(0, 1fr)` and `min-inline-size: 0` so long content can wrap.
- Allow a sticky contents rail only on hover-capable screens at least 1024px wide and 481px high. Keep it in flow on folded screens.
- Keep at least 44px touch targets on touch screens.
- Set `html` background and `<meta name="theme-color">` to the page background, and add `padding-bottom: calc(64px + env(safe-area-inset-bottom, 0px))` for floating URL pills.
- Verify across the 9 canonical viewports in light and dark modes: 1440x900, 1280x800, 768x1024, 951x585, 669x867, 594x368, 390x844, 382x580, and 360x780.
- Authenticated HTML drafts may run inline JavaScript (`type="module"` and `on*` handlers) inside an opaque sandbox.
- The sandbox blocks external scripts, `fetch`, XHR, WebSocket, EventSource, browser storage, cookies, dialogs, workers, forms, and embeds.
- Keep state in memory or `location.hash` and inline data in `<script type="application/json">`. Script-free drafts and Markdown pages stay under `script-src 'none'`.
- `pressbed ui` pages need no scripts by default. Add `interactive=viz` only for an opted-in figure.

## Pigment and the UI bundler

Pigment is the color system inside Pressbed.
Use Pressbed UI for pages that need tables, charts, and figures without hand-written CSS.
Add `<meta name="pressbed-ui" content="1">` in `<head>` so the server bundles Pigment styles on upload (legacy `tailplan-ui` also works).
Run the bundler offline for a standalone file:

```sh
pressbed ui catalog --designs --json
pressbed ui init page.html --archetype article --pack press
pressbed ui init page.html --bare
pressbed ui bundle page.html -o page.bundled.html
pressbed ui verify page.bundled.html
```

`pressbed ui init` writes a starter page for a pack and archetype pair.
Pass `--bare` for a minimal HTML5 starter with no archetype scaffolding.
`pressbed ui catalog --designs` lists launch packs, archetypes, curated pairings, and intent routing.
`pressbed-ui` accepts `theme`, `surface`, `accent`, `seed`, `hue`, `viz`, `mode`, `contrast`, `pack`, `archetype`, and `interactive` meta keys.
Static pages must not use scripts or forms.
Add `interactive=viz` only for opted-in figures with schema-checked data and one verified local runtime.
`pressbed ui verify` rejects arbitrary scripts and inline event handlers.

### Paper -> Pressbed workflow

Design and refine visual craft and art direction in Paper.
Store final assets with `pressbed put` and publish finished documents with `pressbed upload` or `pressbed site put`.
Keep final assets and finished documents in Pressbed as the durable source of truth.

### Accessible, self-reading charts

Use `pressbed ui chart spec.json` for numeric charts.
The command uses `@observablehq/plot` on the server and writes a static HTML figure.
Do not calculate SVG coordinates by hand.
Use `-` for standard input. Use `--page --pack grid -o chart.html` for a complete page.

```json
{
  "id": "orders", "title": "Monthly orders", "unit": "orders",
  "data": [
    {"id": "a", "label": "January", "x": "Jan", "y": 18},
    {"id": "b", "label": "February", "x": "Feb", "y": 24}
  ],
  "marks": [{"type": "bar"}, {"type": "ruleY", "value": 20, "label": "Target"}]
}
```

Choose `line`, `step`, `bar`, `barX`, `dot`, `scatter`, or `area`.
Use `curve: "step-before"` to change the default `step-after`.
For horizontal bars, put the category in `x` and the value in `y`.
Use `ruleX` or `ruleY` with `value` for a target.
Use `bandX` or `bandY` with `range: [4, 5]` and optional `dither: "lattice"`.
Set `series` on each row for comparisons. Use `facet: {"fx": "series"}` for separate panels.
Add a `source` with `label` and `href`, or add `href` to each row.

Name each chart and show its unit.
Use a quantitative scale with round ticks and subtle gridlines.
Start bars at zero. For a non-zero dot or line axis, state the baseline below the chart.
Use SVG labels of at least 12px and show values beside sparse marks.
Give exact values in a table inside `<details data-viz-table>` with a Data table summary.
Pair series colors with line patterns, shapes, or texture in the marks and legend.
Give each interactive mark a keyboard action and a visible focus outline.

Never use unframed sparkbars. Give each inline or table bar a bounded track from zero to the shared maximum.
Use `data-viz-meter` with `--n` and `--max` for the value and limit.
Use a `--viz-track` fill and a `--viz-grid` frame.
Align a `data-viz-scale` header with each column and show the unit and quartile ticks.
Add a labeled benchmark when readers need a target. Show timeline durations in the legend.

### Visualization tiers

Choose the lightest renderer that fits the reader's task.
Tier 1 (Read) uses native inline SVG and CSS with zero JavaScript.
It works offline, in print, and without scripts.
Reserve SVG for numeric charts, dot plots, and small connectors.
Build diagrams, flows, and matrices in semantic HTML with CSS Grid or Flexbox.
Keep ticks 44px apart. Put the unit in the scale header or on the last tick. Link marks to sources in a new tab with hover titles.
Tier 2 (Explore) can add interaction on `/d/`. Static Plot figures need no browser scripts.
The bundled page must fit within the 512 KiB uncompressed HTML cap.
Use ECharts on `/s/` via `pressbed site put DIR --strict` for dense, linked views.
Tier 3 (Orbit) adds Canvas2D interactive 3D scenes on `/d/`, such as the Bitcoin PQ proposals cube.
Use Three.js and WebGL on `/s/` for meshes, lighting, and custom shaders.
Inline one shared bundle on `/d/`; ship hashed local modules on `/s/` for larger builds.

### Figure contract and dither

Interactive figures use `<figure data-slot="viz">` with inline JSON in `data-viz-data`.
Generate one labeled SVG poster and one accessible table fallback from the same dataset.
Mark the companion table with `data-viz-companion` and use stable row IDs.
Keep the poster until the first successful frame.
Restore the poster in print or if WebGL fails.
The `pb-viz` bridge resolves figure CSS colors and fonts live.
It maps `--viz-1` through `--viz-8` to `--chart-1` through `--chart-8`.
It converts sRGB to linear RGB for Three.js and repaints on theme or font changes.
Preserve page scrolling and pinch zoom.
Capture orbit gestures and Ctrl/Meta-wheel zoom only in Explore mode.
Release control with Done or Escape.
Provide keyboard selection, zoom, and reset with visible focus and an announced selection.
Resize to the container, cap pixel ratio at 2, and pause offscreen.
Use `clamp(240px, 68svh, 640px)` and cap height at `56svh` on screens up to 480px tall.
Under reduced motion, start with the poster and turn off inertia and autoplay.
Respond to preference changes immediately.

Static pages must contain no scripts.
`interactive=viz` allows schema-checked `application/json` data inside figures and one verified local runtime.
Reject arbitrary scripts and inline event handlers.
Keep the server sandbox and CSP intact.
Postplan inlines the bundle before flattening.
T3 inherits host colors, uses a fixed stage height, and defaults to the poster.

`data-dither="lattice|bayer4|bayer8|halftone"` fills support illustration, image duotone, and data fills.
Use SVG patterns with the pack's ink, ground, and accent colors.
Canvas2D tiles and WebGL shaders share 4x4 or 8x8 Bayer ranks.
Threshold each rank at `(rank + 0.5) / N²` with pitch in CSS pixels.
Keep labels, focus rings, and selected marks clear of the texture.

## Briefs

Use `--layout brief` for a structured report on one source (video, podcast, talk, article, paper, book, meeting, or thread).

1. Fetch the source text. For video or audio, download captions only:

   ```sh
   yt-dlp --skip-download --write-auto-subs --sub-langs 'en.*' --sub-format vtt -o src URL
   python3 - src.en.vtt > transcript.txt <<'PY'
   import html, re, sys
   stamp, seen = None, []
   for raw in open(sys.argv[1], encoding="utf-8"):
       cue = re.match(r"(\d+):(\d\d):(\d\d)\.\d+\s+-->", raw)
       if cue:
           stamp = "[%d:%s:%s]" % (int(cue[1]), cue[2], cue[3])
           continue
       line = html.unescape(re.sub(r"<[^>]+>", "", raw)).strip()
       if stamp and line and line not in seen[-3:]:
           seen.append(line)
           print(stamp, line)
   PY
   ```

2. Outline sections using real start times and verify key claims against outside sources.
3. Write Markdown with front matter, `## Section {at=M:SS topic=id}` headings, callouts, and a claim-check table with a `Verdict` column.
4. Mark auto-caption timestamps as approximate in `note`. Never invent times, quotes, or verdicts; mark unfinished checks `Unverified`.
5. Remove secrets, private hostnames, and personal data before publishing.
6. Publish with `pressbed upload brief.md --new --layout brief` and verify the 9 canonical viewports in light and dark modes.

## Automatic link cards

Share pages at `/d/REF/share` (and `/d/REF/v/N/share`) add Open Graph metadata and a programmatic PNG rendered from the title.
Original `/d/REF`, `/raw`, and `/content` routes still return exact stored bytes.
The share page and preview PNG stay as private as the server.
Verify them over HTTPS, and note that receiving apps (such as iMessage) can only show a card when their preview fetcher can reach the server.
Never enable public sharing just to force a preview card without user approval.
