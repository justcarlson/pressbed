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
