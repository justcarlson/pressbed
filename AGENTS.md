- **Get explicit user approval** before sharing a draft publicly or pushing a release tag.
- **Ship operational changes upstream** in `justcarlson/pressbed` first, including setup and docs. Consumers supply only a version pin, values and secrets.
- **Run** `pnpm run check`. Never use `bun test`.

## Code Review Rules

- **Model lifecycles with tagged unions** — use `effect@latest` `Schema.TaggedUnion` and exhaustive `Match` for draft, publish, share, sync, and realtime lifecycles. Make illegal states unrepresentable and emit explicit transition events. Flag flat optional-field bags with `.state` guards or post-hoc event guessing. Safe exception: stateless helpers and simple boundary checks (`if (!config)`, HTTP status checks).
- **Keep packaging and ops declarative** — keep operational setup, templates, and deployment artifacts declarative upstream here, with no ad-hoc imperative host install scripts. Consumers only pin versions, values, and secrets.
- **Run tests through Vitest** — write tests with `@effect/vitest` and verify with `pnpm run check`; never use `bun test`.
- **Keep UI themeable and proven** — Flag hand-rolled `<svg>` data charts (use a real chart library with scales/axes). Flag raw hardcoded colors outside theme tokens that break light/dark mode. Flag UI PRs missing light + dark viewport evidence.
