# Pressbed

Pressbed is a private-first publisher for agent documents.
It is an Effect TypeScript monorepo in `packages/*`, plus a Python command line client.

TypeScript and UI work uses `effect@latest`, including `effect/ui*`
(`effect/ui`, `effect/ui/html`, `effect/ui/kit`, `effect/ui/testing`).

Before you write Effect code, read `node_modules/effect/AGENTS.md` completely.
If it lacks an API, search `node_modules/effect/src`.
For UI, read `node_modules/effect/ai-docs/src/90_ui/`.
UI code uses `strict` and `exactOptionalPropertyTypes`.
Test UI with `effect/ui/testing` and `@effect/vitest`. Never use `bun test`.

Check everything with `pnpm run check`.
Check the Python client with `uv sync --locked && uv run --no-sync python -m pytest -q`.

Never share a draft publicly or push a release tag without the user's explicit approval.

## Upstream first

Every Pressbed operational capability MUST land in `justcarlson/pressbed` first.
This covers starter configs, compose and init templates, environment variables and sweep timers.
It also covers RBAC and OIDC onboarding, public-share setup and user documentation.
Private consumer repositories stay thin: they only pin a Pressbed version and hold their own secrets and values.
Never fork a capability into a private repository.
Add each new `PRESSBED_*` variable to `packages/core/env-contract.json` in the same change.
