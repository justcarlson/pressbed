- **Use Effect TypeScript** at the workspace version. Read all of `node_modules/effect/AGENTS.md` first and search `node_modules/effect/src` for missing APIs.
- **For UI work** read `node_modules/effect/ai-docs/src/90_ui/`. Use `effect/ui` and test components with `effect/ui/testing` and `@effect/vitest`.
- **Register new settings** in `packages/core/env-contract.json` with the code that reads them.
- **Verify rendered output** in light and dark modes with `pnpm run verify:visual` before merging UI or chart changes.

## Code Review Rules

- **Fail closed on auth and path scope** — validate principals and key scopes before data access, and reject `..`, `%2e%2e`, `%2f`, `%5c`, `%00`, `//`, `\`, and invalid UTF-8 in routed paths. Safe exception: none for untrusted paths or identities.
- **Keep iframe sandboxes and handshakes strict** — keep `sandbox` first in artifact CSP, keep the shell frame nonce single-use, and stop `HELLO` retries once `PORT` binds. Safe exception: none for loosening `sandbox` or reusing a consumed nonce.
- **Wait on observable conditions, not fixed sleeps** — tests and E2E flows poll or await state/events instead of assuming fixed `setTimeout` ticks suffice. Safe exception: negative-guard delay assertions in virtual-clock unit tests.
- **Keep private infrastructure and secrets out of git** — this repo is public; never commit private hostnames, local paths, tokens, or credentials in code, tests, fixtures, or docs. Safe exception: synthetic `@example.test` / `example.com` and loopback `127.0.0.1` test fixtures.
