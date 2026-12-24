# UI and Design Council evaluation

Use the [rubric](rubric.json) and [viewport matrix](viewports.json) for each round.
The browser audit measures behavior. Reviewers judge the result at each size.

## Run the browser audit

Run from the repository root with Chromium installed.
Use the seeded server and a new output folder for each round.

```sh
node packages/evals-ui/src/capture-and-audit.ts --out /tmp/pressbed-run
```

Open `contact-sheet.html`, inspect individual captures and check `audit.json` for failures.
Use `--filter draft-share/desktop` to reproduce one problem.
A filtered run cannot establish full coverage.
Keep authenticated captures and session cookies private.

See [checks](../../packages/evals-ui/src/checks.ts) for measured limits and [flows](../../packages/evals-ui/src/flows.ts) for interactions.

## Score a council round

Review every surface, viewport and overlay. Use header closeups to spot clipped controls.
Give evidence for each score and identify defects by place and key so reviewers can compare findings.

Save one [scorecard](../../packages/evals-ui/src/schema.ts) per reviewer in the run's `scorecards/` folder.

```sh
node packages/evals-ui/src/council-eval.ts --run /tmp/pressbed-run --prev evals/ui/runs/r4 --require-pass
```

Inspect `summary.json` and `scorecard.md` for the weakest viewport and regressions.
The [scorer](../../packages/evals-ui/src/council-eval.ts) checks coverage, reviewer agreement and the rubric thresholds.
