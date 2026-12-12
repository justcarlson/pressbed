# Round 0 baseline

This folder holds the first council score of the legacy dashboard, before the polish work.

Three reviewers scored it: Opus 4.7 gave 4.7, Fable 5.0 gave 5.0, and Carbon 5.0 gave 5.0. The
consensus (the mean) is 4.9 out of 10. The target is 10.0, and the floor is 9.5.

`scorecard.json` has the numbers and nothing else. It holds no private title, URL or email.
Round 1 and later runs use it as `--prev` to compute the change since this baseline:

```sh
node packages/evals-ui/src/council-eval.ts --run <round-dir> --prev evals/ui/runs/baseline-r0
```

Screenshots never go in this folder. Git ignores every PNG under `evals/ui/runs`.
