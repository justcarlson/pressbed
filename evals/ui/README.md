# UI and Design Council eval suite

This suite scores the Pressbed dashboard in two parts. A browser run gives checks that a machine
can prove. A council of reviewers gives scores that need judgment. Both use `rubric.json`.

## Run the browser audit

```sh
node packages/evals-ui/src/capture-and-audit.ts --out /tmp/pressbed-run
```

The command starts a seeded server with 24 synthetic drafts. It drives the system Chromium over
nine surfaces, five viewports and two themes. It writes the PNGs, `manifest.json`, `audit.json`
and `contact-sheet.html` to `--out`. It exits with 1 when a check fails.

Use `--filter dashboard/mobile` to run a subset. Use `--base-url` with `--cookie name=value`
to audit a server that is already running.

## Score a council round

Each reviewer writes one scorecard to `<run>/scorecards/<reviewer>.json`. A scorecard needs all
six dimensions for every surface, a score from 0 to 10, the evidence for each score, and the
defects. Two reviewers agree on a defect when they give it the same surface and key.

```sh
node packages/evals-ui/src/council-eval.ts --run <run> --prev evals/ui/runs/baseline-r0
```

The command writes `summary.json` and `scorecard.md`. Add `--require-pass` to exit with 1 when
the round does not meet the exit predicate.

## The exit predicate

A round passes when all of these hold:

- The consensus is at least 9.5. The target is 10.0.
- Every deterministic check passes.
- No check that passed in the previous run fails now.
- No defect has the agreement of two or more reviewers.

## Tests

`pnpm run eval:ui` runs the offline tests. They need no browser and no network. The browser
audit is `pnpm run eval:ui:browser`.
