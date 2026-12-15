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
9. For custom HTML or layout changes, verify at 390px, 768px, and 1280px, plus folded iPhone viewports (382x580 portrait, 594x368 landscape).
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

Omitted theme options select automatically with `warm-editorial` as fallback.
Types `plan`, `report`, and `essay` select `warm-editorial`; `notes` selects `flexoki-light`; `technical` selects `tokyo-night`; `reference` selects `solarized-light`.
An explicit `--theme ID` overrides automatic selection.
Layouts are `reading` (default) and `brief` (`--layout ID`). Color mode is `--mode auto|light|dark`.

Typography presets are `serif-sans` (default: serif headings, sans-serif body) and `all-sans` (all sans-serif).
Do not interpret this preference as all-serif. Keep code monospace and use system font stacks without external fonts.
List presets at `GET /api/typography`. Custom presets live in `tailplan_themes/typography/*.json`.
Each published version freezes its resolved HTML, theme tokens, and preset checksum; palette updates never rewrite historical versions.

Plain `.txt` files preserve literal markup and line breaks in the reading layout.
Arbitrary static HTML keeps its original styles; do not pass theme options with HTML files.

### Hand-written HTML defaults

When writing custom HTML CSS, start from these tokens matching `serif-sans` and the warm editorial palette:

```css
--serif: "Iowan Old Style", "Palatino Linotype", Palatino, "Book Antiqua", Georgia, serif;
--sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
--mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
body { font: 16px/1.6 var(--sans); }
h1, h2, h3 { font-family: var(--serif); font-weight: 600; line-height: 1.2; }
h1 { font-size: clamp(30px, 7vw, 44px); }
h2 { font-size: 22px; }  /* no underline rule under h2 */
```

- Never put Georgia first in the serif stack, and avoid bold (700) serif headings.
- Put an optional dek under `h1` in `var(--serif)` at 19px muted. Put an optional 13px uppercase muted kicker (`letter-spacing: .06em`) above `h1`.
- Use small rounded chips for metadata and a surface card for the summary; avoid bordered link boxes or heavy left rules.
- Lead with a verdict or summary card, keep visible prose near 800 to 1,000 words, and place long specs or raw logs inside `<details>`.
- Build architecture diagrams, flows, tier maps, and matrices in semantic HTML with CSS Grid or Flexbox, not static images or text-heavy `<svg>` blocks.
- Keep diagram text selectable, wrap naturally, stack to one column on phones, and do not repeat diagram labels verbatim in adjacent prose.
- Reserve inline `<svg>` for numeric charts and small icons or connectors. Size charts to container width and fit 360px phones. Keep ticks 44px apart, put units on the last tick only, and link marks to sources in a new tab with hover titles.
- Include `<meta name="viewport" content="width=device-width, initial-scale=1">` (Pressbed warns if missing) and keep zero sideways scroll at 320px.
- Set `html` background and `<meta name="theme-color">` to the page background, and add `padding-bottom: calc(64px + env(safe-area-inset-bottom, 0px))` for floating URL pills.
- Keep prose near 690px wide on desktop, let wide tables expand up to 1104px, and stack tables below 640px.
- Verify at 390px, 768px, 1280px, 382x580 (folded portrait), and 594x368 (folded landscape).
- Authenticated HTML drafts may run inline JavaScript (`type="module"` and `on*` handlers) inside an opaque sandbox.
- The sandbox blocks external scripts, `fetch`, XHR, WebSocket, EventSource, browser storage, cookies, dialogs, workers, forms, and embeds.
- Keep state in memory or `location.hash` and inline data in `<script type="application/json">`. Script-free drafts and Markdown pages stay under `script-src 'none'`.

## Pigment and the UI bundler

Pigment is the color system inside Pressbed.
Use Pressbed UI for pages that need cards, tables, and charts without hand-written CSS.
Add `<meta name="pressbed-ui" content="1">` in `<head>` so the server bundles Pigment styles on upload (legacy `tailplan-ui` also works).
Run the bundler offline for a standalone file:

```sh
pressbed ui init page.html --theme graphite
pressbed ui bundle page.html -o page.bundled.html
pressbed ui verify page.bundled.html
```

Pressbed UI pages carry no scripts and no forms.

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
6. Publish with `pressbed upload brief.md --new --layout brief` and check 390px, 382x580, and 594x368 in light and dark modes.

## Automatic link cards

Share pages at `/d/REF/share` (and `/d/REF/v/N/share`) add Open Graph metadata and a programmatic PNG rendered from the title.
Original `/d/REF`, `/raw`, and `/content` routes still return exact stored bytes.
The share page and preview PNG stay as private as the server.
Verify them over HTTPS, and note that receiving apps (such as iMessage) can only show a card when their preview fetcher can reach the server.
Never enable public sharing just to force a preview card without user approval.
