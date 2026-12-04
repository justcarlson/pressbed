# Pressbed

Pressbed is a private-first publisher for agent documents.
It is an Effect TypeScript monorepo in `packages/*`, plus a Python command line client.

Before you write Effect code, read `node_modules/effect/AGENTS.md` completely.
If it lacks an API, search `node_modules/effect/src`.

Check everything with `pnpm run check`.
Check the Python client with `uv sync --locked && uv run --no-sync python -m pytest -q`.

Never share a draft publicly or push a release tag without the user's explicit approval.
