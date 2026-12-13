---
name: pressbed
description: >-
  Publish plans, recaps, reports, and static HTML files to a private Pressbed
  server. Use this skill when a user requests a Pressbed page, a private draft URL,
  draft history, dashboard access, or publishing key management.
metadata:
  visibility: exported
---

# Pressbed

Pressbed is a self-hosted, private-first publisher for static documents and artifacts.
It is built for coding agents and engineering teams.
The tagline is "Private pages for what your agents write."
The name Pressbed does not mean a checklist or an agent plan mode.
Pressbed works with Tailscale Serve, so a pod can stay on a private tailnet.
Pressbed is not made by or affiliated with Tailscale.

## Connect to a Pressbed server

Use the direct HTTPS client. It needs Node 24 or newer, and a device that can reach the server.
A server on a tailnet needs a device on that tailnet.
Run one command to sign in, save a key, and install this skill:

```sh
npx -y pressbed connect https://plans.example.ts.net
```

The command opens a browser approval. Give `--code CODE` to use a one-time code instead.
The saved key never appears in command output.
It lives in `~/.pressbed/credentials.json` with mode 0600, one entry for each server.
`PRESSBED_API_KEY` overrides the saved key.
Add `--no-skill` to skip skill installation.
An existing SSH-based skill stays in place. Add `--replace-ssh` to replace it.
Run `pressbed skill install` to refresh the skill later.

If the server is unreachable, accept the Tailscale share invite first.
Then run the command on a device that is connected to Tailscale.

To host a server, run `npx pressbed init` to scaffold a hardened Docker Compose folder.

Older setups keep working.
The `tailplan` and `tailplan-share` commands, `TAILPLAN_*` variables, `~/.tailplan/` folders, `tp_` keys, and the `tailplan-ui` meta tag stay supported.
The legacy commands print a deprecation notice on stderr only.

## Publish a draft

1. Read the complete source material.
2. Separate completed work from incomplete work.
3. Verify numbers and claims against live data or primary sources before writing.
4. Create one standalone source file in HTML, Markdown, or plain text format, or a folder of `.html` pages.
   Prefer static HTML for plans, comparisons, and decision reports.
   Authenticated HTML drafts may use inline JavaScript inside the opaque CSP sandbox.
   Use Markdown for quick notes or the `brief` layout.
5. Use a temporary source file unless the user requests a durable repository document.
6. Remove credentials, secret values, access URLs, and sensitive personal data before publication.
   Do not over-censor ordinary private context on a private draft.
7. Publish a new draft, or update an existing draft in place with `--draft <draft-id>`:

   ```sh
   pressbed upload /path/to/artifact.html --new --tag <stream>
   ```

   Replace `<stream>` with the project or topic name. See "Tag drafts for the dashboard" below.

8. Copy the `URL:` value from the command output. It uses the automatic preview
   page at `/d/ID/share` when the server supports it. For JSON output, prefer
   `shareUrl` and fall back to `publicUrl`.
9. Verify the URL with `curl -fsS` from a device that can reach the server.
10. Open the published page at 390px, 768px, and 1280px with the `agent-browser` UAT tool when publishing custom HTML or layout changes.
    Also check the folded iPhone at 382x580 (portrait) and 594x368 (landscape).
11. Return the URL and one short description.
12. If step 5 created a durable repository document, report its repository path.

The direct client sends the file over HTTPS with your saved key.
The older SSH client transfers the source file through OpenSSH.
The upload token remains on the Pressbed server.

Always produce a Pressbed URL when the user asks for a Pressbed page.
Do not return only the path to a Markdown source file as a fallback.
If `pressbed` is unavailable, run the connect command above.
Start a new agent session after skill installation.

`tailplan` and `tailplan-share` are the same program under their old names.
Their commands and options work with `pressbed`.

## Store files, media and sites

Use `pressbed upload` for a document.
Use `pressbed put` for any other file. A file can be media, a PDF, a data file or an archive.
`pressbed put` makes a file draft. The server then runs its ingest pipeline on the draft.

```sh
pressbed put report.pdf --title "Q3 report" --tag dawn
pressbed put - --mime text/csv --title "Export" < data.csv
```

Use `-` in place of FILE to read standard input.
Add `--mime TYPE` when the type is not clear from the file name.
Add `--expires 7d` to make the draft end on its own.
The server skips a blob that it already holds.

Save a draft with `pressbed get`:

```sh
pressbed get REF -o ./downloads/
```

REF is a draft ID, a slug or a draft URL.
`pressbed get` saves a file draft, or the source of a page draft.
It checks the SHA-256 when the server sends one.

Publish a folder as a site with `pressbed site put`:

```sh
pressbed site put ./dist --dry-run --json
pressbed site put ./dist --strict --json --tag dawn
```

The folder needs an `index.html`.
Run `--dry-run` first. It counts the files and sends nothing.
`--strict` stops with exit code 2 before any upload when a file is skipped or flagged.
The command skips a link that leaves the folder, a secret file and a text that looks like a secret. It names each one.
Use `--strict` in every automated publish.
Read the JSON output. Do not publish when it lists a flagged file.

## Run the ingest worker

The server queues each new file draft for processing.
Processing makes text, previews, summaries and transcripts.
`pressbed worker` claims those jobs and runs them with local tools.

```sh
pressbed worker --once
pressbed worker --concurrency 2
```

The worker needs a `worker` key. Set `PRESSBED_API_KEY` or use `--token-file`.
A `worker` key can reach the ingest routes and nothing else.
A missing tool skips its step. It does not fail the job.
Use `pressbed reindex REF` to run the whole pipeline again for one draft.
Read `docs/deploy.md` for the tool and model variables.

## Use Pressbed from an MCP client

The server speaks MCP at `POST /mcp`.
It uses Streamable HTTP in JSON mode.
It sends no events. `GET /mcp` answers 405.
Send the key as a Bearer header.

Create a key for the client. Pick the lowest scope that works:

```sh
pressbed keys create --scope ro agent-reader
```

A `ro` key gets four tools. They only read.

| Tool | Use |
| --- | --- |
| `pressbed_list` | List drafts. Filter by `view` and `tag`. |
| `pressbed_search` | Search text, titles and tags. Each hit has a snippet. |
| `pressbed_get` | Read the metadata of a draft. Ask for `summary`, `transcript`, `files` or `download`. |
| `pressbed_read_text` | Read the text of a document or a text file in windows. Use `nextOffset` for the next window. |

An `rw` key gets those four tools and six more.

| Tool | Use |
| --- | --- |
| `pressbed_put_doc` | Publish Markdown or plain text. |
| `pressbed_put_file` | Store a small file. Send `text` (UTF-8) or `contentBase64`. Use `contentBase64` for another charset. |
| `pressbed_tag` | Set, add or remove tags. |
| `pressbed_trash` | Move a draft to the trash. |
| `pressbed_restore` | Bring a draft back. |
| `pressbed_reindex` | Run the ingest pipeline again. |

`tools/list` shows only the tools that the key may use.
The server also checks the scope on each call. A `ro` key that calls a write tool gets HTTP 403.
A `worker` key gets 403 on every call. A missing or bad key gets 401.
The HTTP upload limits apply to `pressbed_put_file` and `pressbed_put_doc`.
Use `pressbed put` for a large file.

Add the server to an MCP client:

```json
{
  "mcpServers": {
    "pressbed": {
      "type": "http",
      "url": "https://pressbed.example.com/mcp",
      "headers": { "Authorization": "Bearer ${PRESSBED_API_KEY}" }
    }
  }
}
```

Keep the key in the environment. Do not write it into the file.

## Provenance headers

Each upload from the CLI names its sender.
The CLI sends `X-Pressbed-Agent` and `X-Pressbed-Source: cli`.
The agent is `PRESSBED_AGENT`, or `user@host` when that is not set.
The MCP endpoint passes `X-Pressbed-Agent` through from the client.
It sets `X-Pressbed-Source` to `mcp` when the client sends none.
The server stores both values with the draft.
Never use them to decide who may read a draft.
A client can send any value.

## Tag drafts for the dashboard

Pass `--tag <stream>` on every new draft. A stream is a project or topic name, such as `dawn`.
Tags keep drafts organized on `/dashboard`.
Repeat the flag, or separate tags with commas, to add more tags. A draft holds up to 10 tags.
A tag uses 1 to 32 lowercase letters, digits, dots, underscores, or hyphens.

```sh
pressbed upload plan.md --new --tag dawn --tag epic
pressbed upload plan.md --new --tag dawn --favorite
```

Use `--favorite` to pin the draft when you publish it.
The client also adds `PRESSBED_PROJECT` and `PRESSBED_TAGS` to a new draft, next to any `--tag` flags, up to 10 tags in all.
It never uses the name of the working folder as a tag.
It skips these env tags when it updates an existing draft.
A re-upload without `--tag` keeps the tags of the draft.
A re-upload with `--tag` replaces the tags of the draft.

Change tags later with one command:

```sh
pressbed tag REF +dawn -old-tag
pressbed tag REF --set dawn,epic
pressbed tag REF --set ""
```

`+tag` adds a tag, `-tag` removes a tag, and `--set a,b` replaces all tags. An empty `--set` clears them.

Use `pressbed archive REF` to hide a draft from the active dashboard.
An archived draft keeps its `/d/REF` and `/share` URLs live.
This differs from `pressbed disable REF`, which turns those URLs off.
Use `pressbed unarchive REF` to bring the draft back.

Find drafts with filters:

```sh
pressbed list --tag dawn
pressbed list --q "is:fav tag:dawn v:>1" --sort updated --dir desc
pressbed list --archived --json
```

The list filters are `--tag`, `--view`, `--q`, `--sort`, `--dir`, `--repo`, and `--archived`.
Views are `active`, `favorites`, `living`, `shared`, `archived`, and `all`.

## Built-in document themes

Use the server theme system for Markdown and plain text documents.
List installed themes before choosing a non-default palette:

```sh
pressbed themes --json
pressbed upload /path/to/plan.md --new --theme warm-editorial
pressbed upload /path/to/notes.md --new --theme flexoki-light
pressbed upload /path/to/report.md --new --theme auto --document-type technical
```

Omitted theme options use automatic selection with warm editorial as the fallback.
Types `plan`, `report`, and `essay` use warm editorial. `notes` uses Flexoki Light.
Type `technical` uses Tokyo Night. `reference` uses Solarized Light.
An explicit theme ID overrides automatic selection.
Layouts are `reading` (the default) and `brief`. Select one with `--layout ID`.
Both direct and SSH clients support these commands.

### User typography preference

Use `serif-sans` by default, with serif headings and sans-serif body text.
Use `all-sans` when the user requests all sans-serif typography.
The requested alternatives are serif headings with sans-serif body, and all sans-serif.
Do not interpret this preference as all-serif.
Typography is independent of the color palette. Keep code monospace.
Use system font stacks without external fonts or images.

```sh
pressbed typography --json
pressbed upload plan.md --new --typography serif-sans
pressbed upload notes.md --new --theme flexoki-light --typography all-sans
```

Direct, local, and SSH publication support `--typography ID`.
The API accepts `typography` on Markdown or text uploads.
List presets at `GET /api/typography`.
Add presets through `tailplan_themes/typography/*.json` and its schema.
Each version stores resolved font tokens and a preset checksum.
Never regenerate historical documents to change typography.

### Hand-written HTML defaults

When you write the page's CSS yourself, start from these tokens. They match the
`serif-sans` preset and the warm editorial palette.

```css
--serif: "Iowan Old Style", "Palatino Linotype", Palatino, "Book Antiqua", Georgia, serif;
--sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
--mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
body { font: 16px/1.6 var(--sans); }
h1, h2, h3 { font-family: var(--serif); font-weight: 600; line-height: 1.2; }
h1 { font-size: clamp(30px, 7vw, 44px); }
h2 { font-size: 22px; }  /* no underline rule under h2 */
```

- Never put Georgia first in the stack, and do not use bold (700) serif headings.
- Put an optional dek (a one-sentence summary) under the h1, in `var(--serif)`, 19px, in the muted color.
- Put an optional kicker (13px uppercase muted text, `letter-spacing: .06em`) above the h1.
- Use small rounded chips for metadata and a surface card for the summary.
  Do not use bordered link boxes or blocks with a heavy left rule.
- When the active model is not the strongest visual designer available, delegate rich HTML authoring and layout refinement to a design subagent.
- Lead with a verdict or summary card.
  Keep default visible prose concise, around 800 to 1,000 words.
  Place deep technical specs, logs, and raw evidence inside `<details>` blocks.
- Prefer responsive visuals and embedded proof screenshots over dense data tables.
  Do not repeat diagram labels verbatim in adjacent prose.
- Build architecture diagrams, flows, tier maps, and matrices in semantic HTML and CSS Grid or Flexbox.
  Do not render structural diagrams, card grids, or text boxes as static images or fixed-aspect `<svg>` blocks.
  Keep diagram text selectable, wrap text naturally, and use standard `<a>` links.
  Stack diagram layouts into one column on phones and expand them across wider columns on tablets and desktops.
- Reserve inline `<svg>` for numeric data charts and small icons or connectors.
  Size chart SVGs to the container width rather than a fixed narrow strip.
  Link each chart mark or label to its source in a new tab.
  Show the source title on hover.
  Fit charts inside a 360px phone, keep axis ticks at least 44px apart, and put the unit on the last tick only.
- Write in plain adult technical terms.
  Link factual claims to primary evidence.
  Avoid emojis and patronizing metaphors.
- Pass a phone glance check at 390px, not only zero horizontal scroll.
  Verify readable typography, generous spacing, and responsive diagram reflow at 390px, 768px, and 1280px.
  Also check the folded iPhone viewports, 382x580 portrait and 594x368 landscape.

The server stores resolved HTML and theme metadata in each published version.
Palette updates do not change stored documents.
Plain `.txt` files preserve literal markup and line breaks in the reading layout.
Arbitrary static HTML keeps its original styles. Do not pass theme options with HTML files.
Use HTML when the document requires a custom layout beyond the reading layout.
Do not claim unsupported theme flags or a popularity ranking.
For custom HTML, retain the warm cream and olive palette unless the user requests another style.
Custom HTML must work on a phone.
Include `<meta name="viewport" content="width=device-width, initial-scale=1">`.
Keep the page inside a 320px screen with no sideways scroll.
Stack wide tables and grids into one column below 640px.
Check the published page at 390px before you share it.
Also check 768px and 1280px. Keep prose near 690px wide on large screens.
Also check 382x580 (folded portrait) and 594x368 (folded landscape).
Set the `html` background and `<meta name="theme-color">` to the page background.
Then the Safari side strip matches the page.
Leave space for the floating URL pills at the bottom of the screen.
Use `padding-bottom: calc(64px + env(safe-area-inset-bottom, 0px))`.
Let wide tables and grids use more width on tablets and desktops.
Pressbed warns when an HTML upload has no viewport meta tag.
Use readable full-width prose on phones with modest padding. Generated Markdown
tables automatically stack into labeled rows on screens up to 640px. Larger
screens show columns at least 10rem wide, and tables widen past the text column
up to 1104px. A table wider than that scrolls in its own box. Do not rewrite
content to work around a renderer defect. Test prose-heavy tables, not only short
status cells. Old frozen versions and custom HTML do not inherit new layout CSS.
Avoid gradients, heavy dashboard controls, or dense card grids by default.
Adapt the layout to the material. Preserve existing drafts unless the user requests an update.

## Pigment and the UI bundler

Pigment is the color system inside Pressbed.
Use Pressbed UI for pages that need cards, tables, and charts without hand-written CSS.
Add `<meta name="pressbed-ui" content="1">` to the page head to opt in.
The server then bundles the Pigment styles when it stores the page.
Run the bundler offline when you want a standalone file:

```sh
pressbed ui init page.html --theme graphite
pressbed ui bundle page.html -o page.bundled.html
pressbed ui verify page.bundled.html
```

The old `<meta name="tailplan-ui">` tag still works.
Pressbed UI pages carry no scripts and no forms.

## Briefs

Use the `brief` layout for a report on one source.
The source can be a video, podcast, talk, article, paper, book, meeting, or thread.

1. Get the source text. For video or audio, download captions only:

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

   This removes repeated auto-caption lines and keeps `[H:MM:SS]` times.
2. Outline the source into sections. Use the real start time of each section.
3. Check important claims against outside sources. Run this research in a subagent when one is available.
4. Write the brief in Markdown with front matter, `## Section {at=M:SS topic=id}` headings, and callouts.
   Put claim checks in a table with a `Verdict` column.
5. Scan the Markdown for secrets, private hostnames, and personal data. Remove them.
6. Publish and return the URL:

   ```sh
   pressbed upload brief.md --new --layout brief
   ```

7. Open the URL at 390px wide in light and dark palettes. Check that nothing scrolls sideways.
   Repeat at 382x580 and 594x368, the folded iPhone viewports.

Mark caption times as approximate in the `note` field.
Do not invent times, quotes, or verdicts. Use `Unverified` when a check is not complete.

## Update a draft

Update a draft only when the user requests a revision:

```sh
pressbed upload /path/to/artifact.md --draft <draft-id>
```

Use `--new` for all other requests.
Use the public mirror command only after the user approves public access.

## Automatic link cards

Share pages add Open Graph metadata and a programmatic PNG from the document title.
No image-generation step, browser renderer, or external font service is needed.
Existing drafts also support `/share`; fixed versions support `/v/N/share`.
Original document, `/raw`, and `/content` routes still return exact stored bytes.

The image and share page stay as private as the server. Verify the page and image over
HTTPS, then distinguish those checks from the receiving app actually showing a card.
iMessage requires a preview fetcher that can reach the server. Do not enable public
access to make a card appear without the user's approval. Cached previews in
receiving apps can outlive a draft update or revocation.

## Manage published drafts

Use `pressbed check [FILE_OR_DIR] [--slug NAME]` to validate markup, sandbox limits, and slug availability before upload.
It falls back to local markup checks when the server is unreachable.
Use `--slug NAME` for memorable, portable URLs across machines.
Upload a folder of `.html` pages with `index.html` to publish a multi-page draft.
Use `pressbed download REF` to fetch the current source without overwriting existing local files.
Use `pressbed favorite REF` and `pressbed unfavorite REF` to pin drafts at the top of the dashboard and list.
Re-uploading identical content keeps the current version and returns `unchanged`.

Use `pressbed list --json` to find drafts and `pressbed history REF --json` to inspect their versions.
Use `pressbed upload FILE --description TEXT` to attach a stable description.
Open `/dashboard` under the configured base URL for favorites, repository groups, and version history.
Open `/cli/auth` to generate or revoke named API keys.
The direct client accepts those keys through `pressbed auth login`.
Use `pressbed auth login --device` to approve the CLI in a browser and save a 90-day key.
Use `pressbed share REF` to show who can read a draft.
Add `--visibility`, `--grant-email`, `--grant-group`, `--revoke-email`, or `--revoke-group` only when the user asks for that change.
Use `pressbed upload FILE --workspace NAME --visibility VALUE` to set the audience of a new draft.
The SSH client uses the existing SSH identity.

Use `pressbed disable REF`, `pressbed enable REF`, or `pressbed delete REF` for requested lifecycle changes.
Verify the resulting state with the draft list and viewer URL.
Authenticated HTML drafts may run inline JavaScript, including `type="module"` and `on*` handlers, inside an opaque sandbox.
The sandbox blocks `fetch`, XHR, WebSocket, EventSource, browser storage, cookies, dialogs, workers, forms, and embeds.
External HTTPS images, media, fonts, allowlisted stylesheets, and new-tab popups remain allowed.
Keep state in memory or `location.hash`, and inline data in `<script type="application/json">` blocks.
Script-free drafts and Markdown pages remain under `script-src 'none'`.
