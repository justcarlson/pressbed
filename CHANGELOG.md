# Changelog

This file records user-visible changes for each release.
The project uses the [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) section names.
The project uses semantic version numbers.

## Unreleased

## 0.15.0 - 2026-12-30

- Use one set of capability contracts for all 40 tools on the MCP `2025-11-25` server (#250).
  Keep all 36 previous tool names as aliases for `tools/call`.
- Add versioned `prompt` artifacts with full-text search across titles, tags, usage notes and template text.
  Use `prompts/list` to find templates and `prompts/get` to fill in their variables.
- Serve RFC 9728 OAuth protected resource metadata at `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp`.
- Run `mcp-gateway-check` in `pnpm run check` and CI to verify MCP conformance and compatibility with v0.14.0.

## 0.14.0 - 2026-12-30

- Add semantic finance tokens (`--viz-up`, `--viz-down`, `--viz-flat`, `--viz-up-soft`, `--viz-down-soft`, `--viz-crosshair`, `--viz-annotation`) with CVD-safe variants.
  All launch packs, surfaces, high-contrast modes and `t3-embed` bridges now solve these tokens.
- Add 29 finance and analytical chart marks to `pressbed ui chart`.
  Supported marks cover OHLCV price action, computed technical overlays, synchronized sub-panes, corporate bridges, forecast fans, heatmaps, treemaps, boxplots, histograms and sparklines.
  Charts now support `time` and `tradingTime` scales, financial number formatting, series normalization and secondary right Y-axes.
- Add the certified `pb-chart` interactive runtime (`--interactive`) with SHA-256 verification and automatic bundle deduplication in `pressbed ui bundle`.
  Add broadcast-grade chart animations (`--animate`), `buildFinanceSiteRecipe` for `/s/` workbenches and native 16:9 live-stream slide decks (`data-slot="deck"`, `pressbed ui init --deck`).
- Add an end-user visual verification engine with dark and light palette, button and slide deck fixes.
  Prevent uploads from downgrading pages stamped with a newer UI version such as `1.1.0`.
- Fix preview and handshake races, harden timeouts and shard browser CI suites.
- Bundle inline `data-viz-data` charts in `pressbed ui bundle` and expand archetype starters.
  Add the certified `pb-interactive` runtime for tabs, accordions, sorting, filtering and live controls.
  Fix offline and lint checks and minify the standalone CLI bundle.
- Add `pressbed ui visual` for headless Chromium checks across multiple viewports.
  Add atomic `pressbed ui publish` and the `pressbed_publish_ui` MCP tool, bringing `rw` keys to 11 tools.
  Streamline the Pressbed UI skill to default plans and reports to bundled HTML.

## 0.13.0 - 2026-12-24

- Add the multi-theme catalog with Press, Grid, Studio and Index packs across six document archetypes.
  Documents use a pure-space layout, a 10-layer CSS cascade, and versioned pack selection.
  The `pb-viz` runtime adds accessible data visualization, dither palettes and theme-aware plot adapters.
- Use `pressbed ui catalog --charts` to choose a chart for comparisons, ranges, changes and tradeoffs. Charts now support logarithmic scales and formatted labels.
- Markdown now keeps nested lists, task checkboxes, and hard line breaks. Headings align with the text, and wide tables can use more space on desktop.
- Use `pressbed ui chart spec.json` to render a static Observable Plot figure with a data table. Add `--page` for a standalone document.
- Tables now use compact rows, fine horizontal rules, and right-aligned numbers. On phones, labeled rows stack and wide tables scroll in place.
- Charts now show scales, reference lines, and exact values. Comparison bars and timelines share bounded tracks across all styles.
- Use IBM Plex Sans for Grid headings and body text, and IBM Plex Mono for code and labels.
- Verify skill and deployment guidance against CLI commands, environment contracts and Docker Compose settings in `pnpm run check:guidance`.
- Speed up CI, container builds and release checks by splitting Node and browser test projects.

## 0.12.0 - 2026-12-16

- Add interactive artifacts.
  Each artifact is a draft that holds `project/` files, layered types and JSON state.
  The server serves it from the sandboxed `/c/<token>/` origin with a short-lived frame lease.
  `POST /api/a`, `GET /api/a`, `GET /api/a/:ref` and the MCP and CLI projections manage artifacts.
- Add the `/artifacts` gallery with a folder sidebar, type tabs, search, archive and grid and list views.
  `GET /api/a?q=` filters by title, folder, type and slug.
  The dashboard supports 50k items with schema v7 hero indexing, numbered pagination and instant optimistic actions.
- Add the doc, sheet, design, slides and whiteboard editors.
  The sheet editor uses a safe formula engine with RFC 4180 CSV and per-path conflict-proof saves.
  The design, slides and whiteboard editors save artboards and boards through a three-way merge.
  The gallery uses a preview scheduler that runs four sandboxed frames at a time.
- Add signed comments and owner-only agent chats.
  Comments are append-only, hash-chained and HMAC-signed under `_comments/<id>`.
  Chats live under `_chats/<sid>` and belong to the artifact owner alone, admin excluded.
  State-changing routes pass the `requireMutation` gate.
- Add the unified artifact viewer with chrome, a version filmstrip, a tabbed inspector and a comment rail.
  A reader can browse versions, answer comments and open an owner chat in one view.
- Add `@pressbed/realtime`.
  It serves `GET /api/events` with SSE and `GET /api/events/poll` as a long-poll twin.
  It adds cursor replay, presence, selective revocation, machine heartbeats and a staged SIGTERM drain.
  `GET /api/capabilities` and `GET /api/machines` list capabilities and active machines.
- Add `@pressbed/node` and `pressbed node`.
  The node follows comment and chat requests and starts approval-required threads.
  The server mints a draft-bound turn token at `POST /api/a/:ref/turn-token`.
  A turn token reaches only its own artifact.
  The CLI refuses a second key lookup while a thread's token file exists.
- Add `@pressbed/export-static`.
  Export an interactive artifact as a scrubbed ZIP, a single-file Postplan page or a GitHub site.
  The server serves `/f/<ref>/archive` as a scrubbed export.
  The CLI adds `pressbed artifact export` and `pressbed artifact site-github`.
  Archive and export drop `.env`, `.ssh`, `node_modules`, `*.pem`, `*.key` and `id_*` rows.
- Add `@pressbed/capability` and `@pressbed/editors` as removable cartridges.
  Contracts declare each tool surface for HTTP, MCP and CLI, and a call on an unlisted surface fails.
  Omitted MCP arguments count as an empty object, and optional boolean flags stay unset.
- Upgrade the store to schema v6 and v7 with five-tier roles and fail-closed key scopes.
  Snapshots require a digest and reject traversal paths and malformed percent escapes.
  Schema v6 snapshots import into v7 and rebuild the catalog columns.
  New digest-checked snapshots cover grants and artifact state.
- Compact the library chrome into three bands and move the breadcrumb into the page flow.
  Top-level pages draw the sub-nav inline in one sticky header bar.
  Add a Favorites tab, a scrolling view-tab row and a layout cycle button.
- Fix the CLI to use `HTTP(S)_PROXY` and `NO_PROXY`, including Basic credentials and CONNECT tunnels.
  The CLI now uploads with a read-only state root and prints a warning when it cannot save a binding.
  A per-source publish lock falls back to the temp folder when the drafts folder is read-only.
- Fix a typed-write bypass, lost resolve edits and CSS import fan-out.
  Typed artifacts accept writes under `project/` only, and layered pages keep typed text across reads.
  A page's stylesheet imports share one budget, and an overrun returns 422.
- Fix share links, viewer redirects and view audit for sites, files and media.
  Cap the default test workers so concurrent checks stay calm.
- Add six W12B end-to-end suites that cover 60 scenarios over real servers and Chromium.
  They include five security, visual and lease proofs.
- Fix editor artifacts, captures and signed-in viewer paths.
  Typed artifacts created by CLI or API now serve a synthesized built-in `index.html` page.
  Editor entry pages load `/_/shot.js`, and PNG captures render at 2× scale.
  Design boards keep their `:host` background, and sheet checkpoints save to `project/sheet.csv`.
  Signed-in viewers use their account ID for `users/<me>/*` document paths.

## 0.8.0 - 2026-12-13

- Add `POST /mcp`, an MCP endpoint in JSON response mode, on the Node server and the Worker.
  A `ro` key gets four read tools. An `rw` key gets ten. A `worker` key gets 403.
  Each tool call goes through the same scope guard, size limits and write fence as the HTTP API.
  The refreshed `skills/pressbed/SKILL.md` covers the new commands and MCP tools.
- Unify the dashboard and viewer for documents, files, media and sites.
  The dashboard adds kind filters, media posters, site cards, a Trash tab and pipeline badges.
  The viewer plays audio and video, previews PDFs and images, and embeds active sites.
- Add file and media drafts.
  Schema v5 adds a file kind and content-addressed blob storage.
  The server serves a file at `/f/<id>` with byte ranges (HTTP 206), so a browser can seek in a video.
  A sweep removes blobs that no draft uses.
- Add `pressbed put`, `get`, `trash`, `restore` and `purge`.
  `put` skips the upload when the server holds the file, and sends a file over 8 MiB in resumable parts.
  `get` checks the SHA-256 of each download and never overwrites a file.
  A trashed draft leaves public routes until you restore it or purge it.
- Add API key scopes `ro`, `rw` and `worker`.
  `pressbed keys create NAME --scope ro|worker|rw` sets the scope. The default is `rw`.
  A `ro` or `worker` key cannot sign in to the web pages or export a snapshot.
- Add the `PRESSBED_AGENT` variable.
  The command line sends it as the uploader of a file. The default is `user@host`.
- Add active sites.
  `pressbed site put DIR` publishes a folder as one site draft in one atomic call.
  It skips a link that leaves the folder, a secret file and a text file that holds a secret.
  `--strict` stops with exit code 2 before any upload. `--dry-run` sends nothing.
- Add the site listener.
  `PRESSBED_SITE_HOST`, `PRESSBED_SITE_PORT`, `PRESSBED_SITE_BASE_URL` and `PRESSBED_SITE_SANDBOX_MODE` turn it on.
  It drops cookies, sets none, and answers only `/s/...` and `/healthz`.
  A signed link of two hours opens a site. A page without a link needs sign-in.
  Each page gets a CSP sandbox, so site scripts cannot reach the control origin.
- Add `GET /api/drafts/:ref/files`, `GET /api/drafts/:ref/site-url` and `POST /api/sites`.
- Harden the session cookie.
  An HTTPS server at the root path now uses the `__Host-pressbed_session` name.
  The server rejects a session if any copy of the cookie is not valid.
- Add the ingest pipeline and `pressbed worker`.
  The server queues steps for each new draft: `probe`, `thumb`, `site_shot`, `transcript`, `summary` and `index`.
  The dashboard shows `Pipeline N/N`. A worker key (scope `worker`) claims jobs, keeps a lease and uploads posters, thumbnails and site shots.
  `pressbed worker` needs only Node. It uses ffmpeg, ffprobe and Chromium when they exist, and skips a step when one is missing.
  `pressbed reindex REF` queues the pipeline again. The repository adds a hardened systemd unit and a `worker` compose profile.
- Default the `connect` page `npx` command to the published `pressbed` npm package.
- Prune unused tests and dead code, and add `knip` and tighter lint rules to CI.

## 0.7.0 - 2026-12-10

- Run the server in a hardened container, with a `compose.yaml` quickstart.
  The container is non-root, read-only and has no capabilities.
  The server makes a token in `$DATA_DIR/token` (mode `0600`) on first start.
  One variable, `PRESSBED_PUBLIC_HOST`, sets the public share host.
  `PRESSBED_ADMIN_EMAILS` and `PRESSBED_VIEWER_EMAILS` set the first roles.
  `packages/core/env-contract.json` lists every `PRESSBED_*` variable.
  The Worker `/healthz` route now returns the build ID.
- Add self-hosting guides.
  The `README.md` has three tracks: local, proxy and Tailscale.
  `docs/deploy.md`, `docs/cloudflare.md`, `docs/auth-oidc.md` and `docs/public-sharing.md` cover each setup.
  `examples/rbac-policy.example.json` shows a role policy.
  The guides use `npx -y pressbed` and the `0.7.0` image tag.
- Ship the CLI as pure TypeScript.
  `@pressbed/cli` builds to one standalone file, `npm/bin/pressbed.mjs`, with no run-time dependency.
  The file serves the `pressbed`, `tailplan` and `tailplan-share` commands.
  `pressbed init --mode local|proxy|tailscale|cloudflare` scaffolds a pod.
  `pressbed public init` sets up public sharing.
  The Python CLI and the old SSH bridge scripts are gone.
- Add safety tests and cut dead code.
  `fast-check` tests hold the safety rules of the server before any change.
  New `oxlint` rules block low-value code.
  A chartered, 8-rung deletion climb removed 4,543 source lines and 1,311 branches.
  It cut slop by 84.7% across all 7 shipping packages.

- Retire the Python CLI (#165).
  The `pressbed` command is now only the npm package, which is pure TypeScript.
  The Python client, `tailplan_ui`, the shell installers, `pyproject.toml` and `uv.lock` are gone.
  The release no longer publishes to PyPI, and CI has no Python CLI job.
  A black-box suite runs `node npm/bin/pressbed.mjs` against a real server and holds its output to a recorded contract.
- Make `pressbed-v2` the default share-card renderer, with the "Cobalt Framed" layout (#132).
  The `og:image` and `twitter:image` URLs now end in `?card=pressbed-v2`, so link previews fetch the new card.
  Set `PRESSBED_PREVIEW_RENDERER=classic-v1` on the server to go back to the old card.
  The `?card=` value in a request never picks the renderer.
- Retire the Python server and its 28,000 lines of tests (#104).
  The Node server in `packages/server` is the only server.
  A black-box suite runs the real server and checks upload, CSP, mXSS, sign-in, role and sharing rules.
  The native installer, the `systemd` unit and the Python `pressbed-server` entry point are gone.
  Tag `pre-prune-2026-12` keeps them.
  The Python package keeps only the CLI.
  CI has no test-count minimum: it rejects a skipped test and an empty run.
  A pull request runs a fast `lint` job and a fast `node` job.
  The CLI job and the container job run only when the change can affect them.
- Rename the CLI, packages, skill and docs to Pressbed (#89).
  The Python and npm package is `pressbed`, with only the `pressbed` and `pressbed-server` commands.
  `pressbed init` scaffolds a Pressbed pod, and `pressbed skill install` writes `~/.agents/skills/pressbed/SKILL.md`.
  `PRESSBED_*` variables win over `TAILPLAN_*`, and a new install uses `~/.pressbed`.
  `tailplan` and `tailplan-share` print a deprecation notice on stderr and still run.
  The release workflow publishes `pressbed` to PyPI and npm with OIDC trusted publishing after a signed tag passes.
  The project never publishes a `tailplan` package.
- Add a browser proof gate for the iPhone Duo share UI (#72).
  `tests/test_share_duo_browser.py` runs the share page and the Dashboard share sheet at six sizes, in light and dark mode.
  It checks overflow, first-paint controls, columns, matched control geometry, 44px touch targets, and scripts-off use.
  The share page is now in the server page fit checks.
  The role button, the Share link, and the sheet close button now reach 44px on a touch screen.
- Add an iPhone Duo layout to the Dashboard share sheet and the share page (#74).
  The panel has a compact head, one General access menu, role menus, and a two-column landscape layout.
  Copy link, Share, and Open match in size.
- Add a ranked sharing directory and a scope-first audience summary (#73).
  The directory lists people and groups by use, and hides a person or group that already has access.
  The reader top bar fits a Duo screen.
- Add a reader top bar to draft pages and share pages.
  An owner, editor, or admin gets links to the drafts list, the details page, and the Quick-Share page.
  A viewer gets a "Copy link" panel. A guest or a signed-out reader gets no bar.
  The bar has no script and uses a closed shadow root. The stored HTML does not change.
  Use `?chrome=0` or `<meta name="tailplan-chrome" content="off">` to turn the bar off.
  `/raw`, `/content`, and `tailplan-share` read-back still return the exact stored bytes.
- Fix the share page so that it gives view credentials to the pages of a multi-page draft.
- Fix `tailplan-share` publish of a page that opts into Tailplan UI.
  The server adds the Tailplan UI style block at upload.
  The client now checks the read-back against the stored page and no longer fails with a digest mismatch.
  A page that does not opt in is still checked byte for byte.
- Change the audit log lines on standard output to wide events.
  Each line is compact JSON with sorted keys and has `event` (`tailplan.` and the name), `event_version`, `run_id`, `started_at`, `duration_ms`, `outcome`, `error_type`, and `release`.
  The line has an `actor_hash` and an `actor_kind` in place of `actor_email`, and flat detail fields in place of `detail`.
  It has no `ts` and no `service`.
  A failed event goes to standard error.
  Set `TAILPLAN_AUDIT_HMAC_KEY` so that the hashes stay the same after a restart.
  The `audit_events` table and `GET /api/audit` do not change.
- Add schema version 4. It adds draft tags, an archive state, and a full-text search index.
  The index covers titles, slugs, descriptions, tags, and page text.
  The server builds the index from existing drafts at start.
- Add a search query language to `GET /api/drafts` and `/dashboard`.
  It takes free words, quoted phrases, and the `is:`, `v:`, `tag:`, `repo:`, `vis:`, `ws:`, `after:`, `before:`, and `age:` operators.
- Add `PATCH /api/drafts/<ref>` for `tags`, `addTags`, `removeTags`, `archived`, and `favorite`. `POST /api/uploads` also takes `tags` and `favorite`.
  One PATCH changes all fields in one transaction.
- `GET /api/drafts` also takes `group` (`time`, `tag`, `repo`, or `none`) and `repo`.
- A reader of a shared draft never sees the owner's tags, star, or archive state, and search skips the owner's tags.
- Archive hides a draft from the active list only. Its links still work, and it keeps `updatedAt` and its star.
- Add `POST /dashboard/bulk`, `POST /dashboard/theme`, and the `archive`, `unarchive`, and `tags` dashboard actions.
  Row actions return JSON when asked, else they redirect to the row.
- Add `draft.archive`, `draft.unarchive`, `draft.tag`, and `draft.bulk` audit events. They never hold page text or search text.
- Rebuild the dashboard with view tabs, a search bar, tag and repo filters, a Favorites shelf, and grouped rows.
  Every management page has one header and a light, dark, or system theme.
  The server hosts the Geist Sans and Geist Mono fonts at `/assets/`, and `/readyz` checks them.
- Add the `tailplan tag`, `tailplan archive`, `tailplan unarchive`, and `tailplan list` commands.
  `tailplan upload` also takes `--tag` and `--favorite`.
- Add `/assets/dashboard.<hash>.js`, a small script for the management pages.
  It stars, archives with Undo, accepts tag suggestions, and copies URLs without a page reload.
  It filters rows as you type, then shows full-text matches and keeps the query in the URL.
  It adds a command palette on Cmd+K or Ctrl+K, row shortcuts, row checkboxes, and a bulk action bar.
  Press `?` for the list of shortcuts.
  Every action still works without the script.
- Management pages send a new CSP nonce with each response, and only the script with that nonce runs.
  Draft pages at `/d/` still allow no scripts.

## 0.6.0 - 2026-11-25

- Add the passive Tailscale viewer, `TAILPLAN_TAILSCALE_VIEWER=1` (`--tailscale-viewer`).
  On the trusted proxy listener, a `GET` or `HEAD` draft page reads the `Tailscale-User-Login` header with no sign-in step.
  It never makes an account, a session, a cookie, or a `tv=` token, and it gives only the `viewer` role.
  The dashboard, the API, `/source`, and every write still need a session, an API key, or the upload token.
  The audit log records each view as `draft.view` with `authMethod` `tailscale_header`.
- Add the `tailscale_login` grant type and the `tailscale_login` policy match.
  Use them for logins that are not email addresses, such as `alice@github` or `alice@passkey`.
- Require a dotted domain in email grants, so a login such as `alice@github` never matches an email grant or rule.
- A signed-in user that matches no policy rule now reads only drafts granted to them and `link` drafts, not `authenticated` drafts.
- Tailscale sign-in always uses its own account, keyed to the `tailscale` issuer.
  It never joins a single sign-on account with the same email, so it never gets that account's roles.
- `TAILPLAN_AUTH_MODES` no longer controls the passive viewer.
  The server does not start when `TAILPLAN_TAILSCALE_VIEWER=1` has no `TAILPLAN_TRUST_TAILSCALE_IDENTITY=1` or proxy listener.
  Compose, the container entrypoint, and `install.sh` pass the setting.
- A bearer key on a draft page now comes before the Tailscale header.
- Every `404` page is the same, and it shows a "Sign in" link to a reader with no session.
- `/share` and `/preview.png` reads now write `draft.view` audit events.
  Upload grants now write `sharing.grant` audit events.
- The server checks the loaded policy on each request. After a policy edit and server restart, a removed rule takes its roles away at once.
- A reused `Idempotency-Key` with different grants, workspace, or visibility now returns `409`.
- **Breaking:** an email policy rule with no dotted domain, such as `bob@passkey`, now stops the server at start.
  Change it to a `tailscale_login` rule.
- Add `grants` to `POST /api/uploads`. The server writes the grants and the draft in one transaction.
- Add `--grant-email`, `--grant-tailscale`, `--grant-group`, and `--grant-role` to `tailplan upload`.
- Add `--grant-tailscale` and `--revoke-tailscale` to `tailplan share`, and a "Tailscale login" grant to the sharing card.
- Let the SSH publisher guard and the remote client run `tailplan share` and the upload sharing options.
  The guard checks each value against a strict pattern.
- Upgrade the SQLite schema to version 3. The upgrade copies every grant to the new table.
  An `email` grant with no dotted domain becomes a `tailscale_login` grant.
  A Tailscale principal with no dotted domain loses its stored email.
  Back up `tailplan.db` before you upgrade: the server cannot go back to schema version 2.

## 0.5.0 - 2026-11-25

- Add optional OpenID Connect sign-in behind the `oidc` extra (`PyJWT[crypto]>=2.10,<3`).
  The server imports PyJWT only when `TAILPLAN_OIDC_ISSUER` is set.
- Validate ID tokens with asymmetric algorithms only, PKCE `S256`, `client_secret_basic`, and 30 seconds of clock skew.
- Key accounts on issuer and subject, and link by email only for verified emails in `TAILPLAN_OIDC_LINK_EMAILS`.
- Store browser sessions in the database, so sign-out and back-channel logout revoke them at once.
- Add deny-by-default roles from `TAILPLAN_RBAC_POLICY_FILE`, with workspaces and the `admin` and `auditor` instance roles.
- Add draft visibility (`private`, `workspace`, `authenticated`, `link`), grants, and `TAILPLAN_MAX_VISIBILITY`.
- Add `TAILPLAN_VIEWER_AUTH_MODE` with `network`, `per-draft`, and `session` modes.
  The default `network` mode keeps the 0.4.0 viewer behavior.
- Add the `tailplan_view` cookie and `?tv=` link tokens, so multi-page drafts work when third-party cookies are blocked.
- Add a sharing card, visibility badges, and a "Shared with me" section to the dashboard.
- Add `tailplan share`, plus `--workspace` and `--visibility` on `tailplan upload`.
- Add `tailplan auth login --device`, which saves an API key that expires after 90 days.
- Add an append-only audit log, JSON lines on standard output, and `GET /api/audit` for admins and auditors.
- Upgrade the SQLite schema to version 2.
- Run sign-in browser checks on Chromium and WebKit, and a Keycloak 26 sign-in check in CI.
- Store metadata in a SQLite database, `tailplan.db`, in write-ahead log mode.
  The first start imports `metadata.json` and keeps the original as `metadata.json.pre-sqlite.bak`, so a rollback to 0.4.0 loses nothing.
  Draft HTML files stay on disk.
- Add `TAILPLAN_SESSION_SECRET_FILE` (`--session-secret-file`) and `TAILPLAN_SESSION_SECRET` for signing browser cookies.
  Without them, the server derives the key from the upload token with HMAC-SHA256.
  Browser sessions made by earlier releases stop working once, so users sign in again after the upgrade.
- Make `/readyz` fast and offline-safe: it runs a SQLite quick check and a write probe, and no longer hashes draft files.
- Add independent serif-heading and all-sans typography presets for every palette.
- Support typography listing and selection through the API, direct CLI, and SSH client.
- Freeze font metadata and CSS in each published version.
- Add the `brief` layout for reports on one source, such as a video, podcast, article, or meeting.
  It adds a header, a timed run-of-show bar, section links into the source, callouts, and claim badges.
- Add a brief workflow, with caption clean-up steps, to the Tailplan skill.
- Stack the version history and API key tables into labeled rows on phones.
- Warn when an uploaded HTML document has no viewport meta tag.
- Require every layout and server page to pass a 320px and 390px phone check in CI.
- Let reading-layout tables widen to 1104px on tablets and desktops, so wide tables fit without sideways scroll.
- Require every layout and server page to pass tablet and desktop checks at 768px, 1024px, 1280px, and 1920px.
- Run inline JavaScript in authenticated HTML drafts inside an opaque CSP sandbox without `allow-same-origin`.
- Expand HTML validation for `type="module"`, data scripts, standard `on*` handlers, allowlisted `<link>` tags, sandbox warnings, and line numbers.
- Add `POST /api/check` and `tailplan check` with an offline markup validator fallback.
- Add multi-page HTML folder uploads with clean URL serving and directory trailing-slash redirects.
- Add custom URL slugs via `--slug` with portable updates, renames, conflict checks, and release on delete.
- Add `GET /api/drafts/<ref>/source` and `tailplan download` for non-clobbering edit round-trips.
- Add draft favorites via `POST /api/drafts/<ref>/favorite`, `tailplan favorite`/`unfavorite`, and dashboard star toggles.
- Store per-draft CLI bindings under `~/.tailplan/drafts/` with read-only fallback to legacy `drafts.json`.
- Deduplicate identical-content updates via `contentHash` and return `"unchanged": true` without bumping version numbers.
- Add `TAILPLAN_ALLOWED_LOGINS` (`--allowed-logins`) to restrict Tailscale identity sign-in.
  When set, other logins get `403` and no account.
  An empty value keeps the old behavior.
- Add `TAILPLAN_VIEWER_404_LIMIT` (`--viewer-404-limit`, default `30` each minute) to return `429` after repeated missing-draft requests on viewer routes.
- Let the container health check follow `TAILPLAN_PORT`, and drop empty optional settings in the entrypoint.
- Publish `ghcr.io/justcarlson/tailplan` with build provenance on `main` and `v*` tags.
- Document the dual-listener container setup for a Tailscale sidecar.
- Bump the version to 0.5.0.

## 0.3.0 - 2026-09-13

### Added

- The dashboard groups drafts by repository and displays descriptions, version history, and upload audit fields.
- Named API keys support account ownership, browser sign-in, CLI setup, and revocation.
- Optional Tailscale identity sign-in connects tailnet users to their accounts.
- The `tailplan` CLI adds list, history, whoami, auth, keys, disable, enable, and delete commands.
- The SSH client preserves source mappings and sends local repository metadata.
- Upload rate limits return `Retry-After`, and anonymous publication is an explicit server option.

### Changed

- Draft routes return exact uploaded HTML, including original line endings.
- Raw aliases and draft identity headers match the Postplan publishing contract.
- Inline classic scripts are accepted as source. Browser execution remains blocked by the response policy.

## 0.2.1 - 2026-08-09

### Fixed

- The SSH publisher account now accepts its forced public key without enabling a password.
- The SSH publisher guard now uses a root-owned copy of the selected local publisher.
- The upgrade instructions now require a refresh of the isolated SSH publisher copy.

### Security

- The publisher installer replaces a locked password with a value that no password can produce.

## 0.2.0 - 2026-08-09

### Added

- Tailplan 0.2.0 adds a Docker image and a Docker Compose deployment.
- The SSH publisher account installer creates a dedicated forced-command account.
- The README adds local evaluation and development instructions.
- The repository adds public contribution, security, support, and maintenance files.

### Changed

- The native installer improves installation checks, rollback behavior, and service verification.
- Tailplan 0.2.0 adds health and readiness checks for each server deployment.

### Security

- The forced-command guard limits remote publication to validated command forms.
- The remote client keeps the upload token on the Tailplan server.
