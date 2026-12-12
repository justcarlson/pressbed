# UI and Design Council eval suite (rubric 3.1)

This suite scores the Pressbed dashboard in two parts. A browser run gives checks that a machine
can prove. A council of reviewers gives scores that need judgment. Both use `rubric.json`.

## What 3.0 adds

- **Nine viewports.** The matrix is the iPhone Duo set plus a laptop and a small phone: `desktop`
  (1440x900), `laptop` (1280x800), `tablet` (768x1024), `unfolded-landscape` (951x585),
  `unfolded-portrait` (669x867), `folded-landscape` (594x368), `mobile` (390x844),
  `folded-portrait` (382x580) and `compact` (360x780). Each viewport has a `platform`. The browser
  sets `navigator.platform` to it before the page loads, so the page picks the right shortcut
  badge (`⌘K` on Mac and iPhone, `Ctrl K` elsewhere).
- **Header closeups.** A base capture that has a header bar also saves the header at 1:1 scale as
  `captures/header__<name>.png`. A reviewer can see a glyph that spills out of a pill.
- **Three new checks.** `text-box-containment`, `topbar-layout` and `safari-safe-bottom`. See the
  table below.
- **Duo flows.** Five flows now run on all six touch viewports and the desktop.
- **Per-viewport scoring.** Each reviewer scores every viewport. Each viewport needs a consensus
  of at least 9.5, and so does each viewport and dimension pair. A strong desktop cannot hide a
  weak phone.
- **Lower consensus floor.** The consensus floor is now 9.5. The target stays at 10.0.

Older runs still decode. A result with no `state` reads as `base`, and a scorecard with no
`viewports` is valid for a rubric older than 3.0. The `baseline-r0` and `r4` runs are kept as they
are.

## Run the browser audit

```sh
node packages/evals-ui/src/capture-and-audit.ts --out /tmp/pressbed-run
```

The command starts a seeded server with 24 synthetic drafts. It drives the system Chromium over
nineteen surfaces, nine viewports, two themes and eleven overlay states. Ten of the surfaces use a
second seeded account, the media library: the card dashboard (all, media, sites and deleted tabs)
and the unified `/f/` viewer for a video, an image, a zip, a site, a PDF and a file in the
pipeline. The seeded site also runs a cookie-less site listener, so the viewer frames a live
preview. For your own server, pass `--library-cookie name=value` and `--library-ids video=ID,...`.
It then runs the flows. It writes the PNGs, `manifest.json`, `audit.json` and `contact-sheet.html` to `--out`. It exits with
1 when a check fails. Add `--no-fail` to keep the exit code at 0.

Use `--filter` to run a subset. A filter matches by substring against these keys:

- a page at rest: `surface/viewport/theme`
- an overlay state: `surface/viewport/theme/<state>`
- a flow: `surface/viewport/theme/<flow-id>`

So `--filter draft-share/desktop` runs the page, its states and its flows for that surface and
viewport. Use `--base-url` with `--cookie name=value` to audit a server that is already running.

### The checks

`checks.ts` is pure: each check reads a `PageMeasure` and nothing else. It never clicks. Opening
an overlay is the job of `openState` in `flows.ts`, and `measure.ts` records what is on screen.

| Check | Runs on | Fails when |
| --- | --- | --- |
| `input-not-clipped` | every capture | a read-only input, such as the share link, cuts its text. On a phone, an ellipsis is fine. |
| `no-inert-controls` | every capture | a button does nothing before hydration, or a link has no real `href`. |
| `text-box-containment` | every capture | the painted text of a kbd, badge, pill, chip or button is more than 1.5 px outside its box. A kbd also fails when its content is wider than the box, or when it is under 12 px. A child that sticks out of a header control also fails. |
| `topbar-layout` | a base capture | the brand is not 6 to 20 px from the first crumb, item centers differ by more than 3 px, controls overlap or wrap, control heights differ (desktop only), gaps between the right controls differ, or the left and right edge insets differ by more than 5 px. A viewport under 768 px that shows the shortcut badge also fails. |
| `safari-safe-bottom` | a base capture | the `<html>` background is not solid, or is not the same color as `theme-color`, or `.pb-shell` leaves less than 64 px under the content for the floating Safari URL pill. |
| `overlay-in-viewport` | a state capture | the popup leaves the viewport, a control is covered, text has low contrast, or a touch target is under 44 px on a touch viewport. |

A state capture runs only `overflow`, `console-clean`, `input-not-clipped`, `no-inert-controls`,
`text-box-containment` and `overlay-in-viewport`. An open overlay dims the page behind it, so the
page-wide checks would read the backdrop.

The touch-target check runs on every viewport that has touch: all except `desktop`.

### The flows

| Flow | Viewports |
| --- | --- |
| `flow-search`, `flow-theme`, `flow-share`, `flow-delete` (v1) | desktop |
| `flow-share-page-nav` | desktop and the five phone viewports |
| `flow-share-modal-nested` | desktop and the five phone viewports |
| `flow-overlay-exclusivity-and-cmdk` | desktop and the five phone viewports |
| `flow-draft-detail-chrome` | desktop and the five phone viewports |
| `flow-dashboard-interactions` | desktop |
| `flow-nav-matrix-all-pages` | desktop and the five phone viewports |

The five phone viewports are `unfolded-landscape`, `unfolded-portrait`, `folded-landscape`,
`mobile` and `folded-portrait`. A flow that has independent parts reports every failed part, not
only the first.

## Score a council round

Each reviewer writes one scorecard to `<run>/scorecards/<reviewer>.json`. A scorecard needs:

- all six dimensions for every surface, a score from 0 to 10, the evidence for each score, and
  the defects;
- `viewports`: the same for each of the nine viewports. Each entry has `viewport`, `scores`,
  `evidence` and `defects`. The reviewer scores what that display size looks like. A scorecard
  with a missing or repeated viewport is rejected;
- `viewedStates`: the overlay states the reviewer looked at. It must list every state in the
  rubric. A scorecard without it is rejected.

Two reviewers agree on a defect when they give it the same place and key. A place is a surface or
a viewport. The reviewers can open the header closeup of each viewport to judge the topbar.

```sh
node packages/evals-ui/src/council-eval.ts --run <run> --prev evals/ui/runs/r4 --require-pass
```

`--prev` takes a folder with `summary.json`, or the baseline `scorecard.json`. The command writes
`summary.json` and `scorecard.md`. The scorecard has a `## Viewports` table with the mean, the
median and the weakest dimension of each viewport. With `--require-pass` the command exits with 1
when the round does not meet the exit predicate. It exits with 2 when the scorecards are not valid.

## The exit predicate

A round passes when all of these hold:

- The consensus (mean across reviewers) is at least 9.5. The target is 10.0.
- Every dimension D1 to D6 has a consensus of at least 9.5.
- Every viewport has a consensus of at least 9.5. Every viewport and dimension pair has a
  consensus of at least 9.5. If one display size is under 9.5, the round fails and the reason
  names that viewport.
- At least 3 reviewers scored, and each one attests `viewedStates`.
- No defect has the agreement of two or more reviewers.
- No blocker or major defect stands, even when one reviewer raised it. This holds for a defect on
  a viewport too.
- The audit holds a result for every rubric surface, state, viewport and theme cell, and for
  every rubric flow, viewport and theme key.
- Every deterministic check passes.
- No check regressed. A key that passed in the previous audit and now fails, or is missing,
  counts as a regression.

## Tests

`pnpm run eval:ui` runs the offline tests. They need no browser and no network. They inject a
fault into each new check, score a weak viewport and a weak viewport and dimension pair, drop keys
from an audit, and decode the committed `r4` audit and `baseline-r0` scorecard. The browser audit
is `pnpm run eval:ui:browser`.
