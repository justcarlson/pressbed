# Authored HTML Latency and Craft Benchmark

This harness compares Pressbed UI authoring arms across six public-safe briefs.
It measures latency, turns, tokens, pass-1 verification, visual defects, and blind craft scores.

## Benchmark briefs

See [briefs.json](briefs.json) for prompts, sample data, and acceptance rules.

| Brief | Pack | Archetype | Key feature |
| --- | --- | --- | --- |
| `b1-adr-decision` | `grid` | `decision` | Trade-off matrix, 1 bar/variance chart, `<details>` checklist |
| `b2-incident-postmortem` | `index` | `report` | 2 interactive charts (line + heatmap), `<details>` log table |
| `b3-product-comparison` | `studio` | `comparison` | 5 Postgres providers, `data-pb-sort` table, `<details>` method |
| `b4-interactive-explorer` | `grid` | `spec` | Declarative tabs, region filters, `data-pb-bind` / `data-pb-expr` |
| `b5-spatial-diagram` | `index` | `spec` | Semantic `[data-slot="diagram"]` SVG/CSS arrows and runbook |
| `b6-slide-deck` | `index` | `report` | 4-slide `--deck` with 2 interactive inline charts |

Contract v2 rejects `press/comparison` and `studio/spec`.
`b3-product-comparison` uses `studio/comparison`, and `b5-spatial-diagram` uses `index/spec`.
Both keep the requested archetype and pass `pressbed ui init page.html` and `pressbed ui verify page.html --strict`.

## Arm directory layout

Store one HTML file and one metadata JSON file for each brief:

```text
<arm-dir>/
  b1-adr-decision.html
  b1-adr-decision.meta.json
  ...
  b6-slide-deck.html
  b6-slide-deck.meta.json
```

Each `.meta.json` records these fields:

```json
{
  "wallClockMs": 42150,
  "turns": 6,
  "toolCalls": 9,
  "inputTokens": 18400,
  "outputTokens": 4200,
  "reasoningTokens": null,
  "reasoningTokensVisible": false,
  "pass1VerifyStrict": true,
  "model": "example-model",
  "effort": "high",
  "workflow": "cli"
}
```

Set `reasoningTokens` to `null` and `reasoningTokensVisible` to `false` when the provider omits reasoning tokens.
`score.mjs` reports total tokens separately from reasoning tokens and records provider visibility.

## Run the arms

Keep all run artifacts in a scratch folder outside Git.

1. **Arm 0 (baseline)**: Check out `039def2` in a separate worktree and build or copy its CLI binary. Run all six briefs into `/tmp/pb-bench/arm0`.
2. **Arm 1 (new tooling, Astra xhigh)**: Use `./npm/bin/pressbed.mjs` from `HEAD` with the primary high-reasoning model. Run all six briefs into `/tmp/pb-bench/arm1`.
3. **Arm 2 (new tooling, faster models)**: Use `./npm/bin/pressbed.mjs` with faster models or lower effort. Run all six briefs into `/tmp/pb-bench/arm2`.

Pass each arm the exact `prompt` and `data` fields from `briefs.json`.

## Deterministic scoring

Run `score.mjs` across all arms to generate `summary.json`, `summary.md`, and 9×2 screenshots:

```sh
node evals/ui/authoring-bench/score.mjs \
  --arm arm0=/tmp/pb-bench/arm0 \
  --arm arm1=/tmp/pb-bench/arm1 \
  --arm arm2=/tmp/pb-bench/arm2 \
  --arm-bin arm0=/tmp/pb-baseline/npm/bin/pressbed.mjs \
  --bin ./npm/bin/pressbed.mjs \
  --out-dir /tmp/pb-bench/results \
  --save-screenshots
```

In `auto` mode, `score.mjs` uses `<bin> ui visual` only when every arm binary supports it.
Otherwise, it uses Playwright with `packages/evals-ui/src/verify-engine/probe.ts` and `score.ts` for every arm.
This keeps visual defect counts directly comparable across baseline and new binaries.
Each brief runs across 9 viewports in both light and dark modes (108 views per arm).

## Blind craft judging

Build anonymized packets from the same outputs and screenshots:

```sh
node evals/ui/authoring-bench/blind.mjs prepare \
  --arm arm0=/tmp/pb-bench/arm0 \
  --arm arm1=/tmp/pb-bench/arm1 \
  --arm arm2=/tmp/pb-bench/arm2 \
  --screenshots-dir /tmp/pb-bench/results/screenshots \
  --out-dir /tmp/pb-bench/blind \
  --seed 2026-bench-v1
```

Give judges only `/tmp/pb-bench/blind/blind-packets/`.
Keep `/tmp/pb-bench/blind/blinding-key.json` private until scoring finishes.
Judges score D1–D6 on a 0–10 scale from `evals/ui/rubric.json`.
The craft floor is `9.5` overall and on each dimension.

Unblind judge scores and merge them into the benchmark summary:

```sh
node evals/ui/authoring-bench/blind.mjs unblind \
  --key /tmp/pb-bench/blind/blinding-key.json \
  --scores /tmp/pb-bench/judge-scores.json \
  --out /tmp/pb-bench/rubric-scores.json

node evals/ui/authoring-bench/score.mjs \
  --arm arm0=/tmp/pb-bench/arm0 \
  --arm arm1=/tmp/pb-bench/arm1 \
  --arm arm2=/tmp/pb-bench/arm2 \
  --arm-bin arm0=/tmp/pb-baseline/npm/bin/pressbed.mjs \
  --bin ./npm/bin/pressbed.mjs \
  --rubric-scores /tmp/pb-bench/rubric-scores.json \
  --out-dir /tmp/pb-bench/results
```

## Self-test

Run the harness self-test with Node:

```sh
node evals/ui/authoring-bench/selftest.mjs
```

It validates `briefs.json`, scoring math, blind/unblind determinism, and CLI output.
