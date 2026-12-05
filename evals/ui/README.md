# UI and Design Council eval suite (rubric 2.0)

This suite scores the Pressbed dashboard in two parts. A browser run gives checks that a machine
can prove. A council of reviewers gives scores that need judgment. Both use `rubric.json`.

## What 2.0 adds

- **Open-overlay states.** Ten states are captured on every viewport and theme: command palette,
  account menu, filter, display, row menu, share modal, audit drawer, delete dialog, More menu
  and the share-page select. Each state has its own PNG, its own checks and its own contact-sheet
  card, so an overlay failure never fails the page behind it.
- **Interactive flows.** Ten flows run in a real browser. The four v1 flows stay. Six are new, and
  each runs on the viewports the rubric lists for it (`flows[].viewports`).
- **Hydration.** A capture waits for `html.js-ready`. When the surface has `hydrated: true` in
  the rubric, a timeout fails the capture. Only `sign-in` has `hydrated: false`.
- **A full exit predicate** in `council-eval.ts`. See below.

Old runs still decode. A result with no `state` reads as `base`, and the v1 flow ids are kept.

## Run the browser audit

```sh
node packages/evals-ui/src/capture-and-audit.ts --out /tmp/pressbed-run
```

The command starts a seeded server with 24 synthetic drafts. It drives the system Chromium over
nine surfaces, five viewports, two themes and ten overlay states. It then runs the flows. It
writes the PNGs, `manifest.json`, `audit.json` and `contact-sheet.html` to `--out`. It exits with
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
| `overlay-in-viewport` | a state capture | the popup leaves the viewport, a control is covered, text has low contrast, or a touch target is under 44 px on a phone. |

A state capture runs only `overflow`, `console-clean`, `input-not-clipped`, `no-inert-controls`
and `overlay-in-viewport`.

### The flows

| Flow | Viewports |
| --- | --- |
| `flow-search`, `flow-theme`, `flow-share`, `flow-delete` (v1) | desktop |
| `flow-share-page-nav` | desktop, mobile |
| `flow-share-modal-nested` | desktop, mobile |
| `flow-overlay-exclusivity-and-cmdk` | desktop, mobile, folded-portrait |
| `flow-draft-detail-chrome` | desktop, mobile |
| `flow-dashboard-interactions` | desktop |
| `flow-nav-matrix-all-pages` | desktop |

A flow that has independent parts reports every failed part, not only the first.

## Score a council round

Each reviewer writes one scorecard to `<run>/scorecards/<reviewer>.json`. A scorecard needs:

- all six dimensions for every surface, a score from 0 to 10, the evidence for each score, and
  the defects;
- `viewedStates`: the overlay states the reviewer looked at. It must list every state in the
  rubric. A scorecard without it is rejected.

Two reviewers agree on a defect when they give it the same surface and key.

```sh
node packages/evals-ui/src/council-eval.ts --run <run> --prev evals/ui/runs/r4 --require-pass
```

`--prev` takes a folder with `summary.json`, or the baseline `scorecard.json`. The command writes
`summary.json` and `scorecard.md`. With `--require-pass` it exits with 1 when the round does not
meet the exit predicate. It exits with 2 when the scorecards are not valid.

## The exit predicate

A round passes when all of these hold:

- The consensus (mean across reviewers) is at least 9.8. The target is 10.0.
- Every dimension D1 to D6 has a consensus of at least 9.5.
- At least 3 reviewers scored, and each one attests `viewedStates`.
- No defect has the agreement of two or more reviewers.
- No blocker or major defect stands, even when one reviewer raised it.
- The audit holds a result for every rubric surface, state, viewport and theme cell, and for
  every rubric flow, viewport and theme key.
- Every deterministic check passes.
- No check regressed. A key that passed in the previous audit and now fails, or is missing,
  counts as a regression.

## Tests

`pnpm run eval:ui` runs the offline tests. They need no browser and no network. They inject a
fault into each new check, drop keys from an audit, and decode the committed `r4` audit and
`baseline-r0` scorecard. The browser audit is `pnpm run eval:ui:browser`.
