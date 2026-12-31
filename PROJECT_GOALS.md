# Project Goals

Pressbed publishes and serves artifacts. These goals rank trade-offs for every change.
The values match `.jstack/goals.json`.

## Ranked outcomes

1. Preserve published data. Never lose, corrupt, or expose stored artifacts.
2. Reduce check latency. Keep exact-SHA verification fast and deterministic.
3. Keep edge and Node parity. Cloudflare Workers and Node servers must agree.

## Subsystem bars

| Subsystem | Bar | Evidence |
| --- | --- | --- |
| core | L2 | Real core behavior through tests and retained command output |
| cloudflare | L2 | Real Worker behavior through tests and retained command output |
| server | L2 | Real server behavior through tests and retained command output |
| ui | L3 | Real browser use with rendered output and visual inspection |
| deployment | L4 | A production-like deployed host or container check |

## Core solo paths

Changes to these paths need one writer at a time:

- `packages/core/**`
- `packages/cloudflare/src/do*`
- `packages/server/src/storage/**`
- `.github/workflows/**`

## Latency budgets

- Cold exact-SHA check: at most 180 seconds.
- Incremental affected check: at most 30 seconds.

Measure `pnpm run check` for the cold budget and `pnpm run check:fast` for the incremental budget.
