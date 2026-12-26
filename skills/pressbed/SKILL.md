---
name: pressbed
description: >-
  Publish or revise private plans, briefs, reports and HTML pages. Store, retrieve,
  search, ingest or share files, media and static sites on Pressbed via CLI or MCP.
  Use for draft URLs, access grants and API keys.
metadata:
  visibility: exported
---

- **Connect** with `npx -y pressbed connect https://pressbed.example.com` on a device with server access. For MCP, use the least privileged key and discover tools with `tools/list`. Keep keys out of files you share, logs and chat.
- **Choose the source** from the reader's task. For plans, reports, decisions, comparisons, and audits, build bundled Pressbed UI HTML. Run `pressbed ui init page.html`, then `pressbed ui bundle page.html -o out.html`. Verify with `pressbed ui verify out.html --strict`. Use raw Markdown only for quick scratch notes or `--layout brief` digests, never `plan.md` or full reports. Use a site for separate assets or modules. Use temporary files unless the user wants a durable source.
- **Check the evidence** against primary sources. Distinguish finished work from open items and omit unsupported metrics or recommendations.
- **Protect the audience** by removing secrets, private access links and sensitive personal data. Inspect access with `pressbed share REF`. Change grants or visibility only on request. Never trust agent or source headers for authorization.
- **Keep drafts private** unless the user explicitly approves public sharing. Never publish to fix a missing preview. Treat an encrypted share URL, including its fragment, as a secret. Plain public pages are readable by anyone.
- **Create** a tagged draft from bundled HTML with `pressbed upload out.html --new --tag plans --json`. Use `pressbed list --tag plans` to find it. Only for a requested revision, use `pressbed upload out.html --draft ID --json` to preserve its URL. Omit tags on updates to keep them. Use raw `.md` uploads only for quick scratch notes or `--layout brief`.
- **Store files** with `pressbed put report.pdf --tag docs`. Use `pressbed get REF` for bytes or `pressbed download REF` to edit a page. Use `pressbed reindex REF` to repeat ingest. Only use a worker key for `pressbed worker --once`.
- **Inspect sites** with `pressbed site put dist --dry-run --json` before uploading. Resolve skipped or flagged files and review the file list for private content. Use `pressbed site put dist --strict --json --tag docs` for automation and check the result.
- **Prepare briefs** from a single source with `pressbed upload brief.md --layout brief --new --tag docs`. Use captions for audio or video. Mark approximate times and unverified verdicts. Never invent quotes or timestamps.
- **Start HTML** with `pressbed ui catalog --designs --json` and `pressbed ui init page.html --pack grid --archetype decision`. Match the design to the reading task. Keep local data in the page and state in memory. The sandbox blocks network calls and external scripts.
- **Use pure space** and type to separate ordinary content. Avoid boxed cards, shadows, accent strokes and decorative dividers. Keep chart scales, table header and row rules. Align numeric columns with `data-align="end"`. Make diagrams selectable and stack them on phones.
- **Chart numeric data** with `pressbed ui chart spec.json`. Graph comparisons, OHLCV price action, overlays, sub-panes, bridges, fans, heatmaps, treemaps, distributions and tradeoffs. Choose marks with `pressbed ui catalog --charts`. Add `--interactive` for crosshairs, zoom, sync and playback, and `--animate` for motion. Add `--slide` or `--stream` with `pressbed ui init deck.html --deck` for 16:9 live-stream decks. Keep raw audit and reference tables in collapsible `<details>` sections. Include units, sources and exact values. Show the baseline and distinguish series without color. Use a shared scale for bars. For interactive figures, retain a static poster, table and keyboard controls.
- **Bundle for the destination** with `pressbed ui bundle page.html -o out.html` for standalone use. Use `pressbed ui bundle page.html --target=postplan -o out.html` before flattening. For T3 use `pressbed ui bundle page.html --target=t3-embed -o out.html`. Inherit host tokens without a `:root` theme.
- **Verify custom pages** with `pressbed ui verify out.html --strict` and `pressbed check out.html`. Test layout changes in both themes across the [viewport matrix](https://github.com/justcarlson/pressbed/blob/main/evals/ui/viewports.json), including short screens. Check wrapping, focus and touch targets.
- **Return the verified URL** from the upload output (`shareUrl`, then `publicUrl` in JSON), a short description and any requested source path. Check access from the intended network. Report a failed publish instead of substituting a local path.
