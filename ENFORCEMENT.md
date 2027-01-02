# Pressbed rules

Each bullet has one row, keyed by the file and the words in bold.
A hook covers only part of the decision or only some clients.
Run `pnpm run check:guidance` to validate the map and examples.

| Rule | Coverage | Enforcer |
| --- | --- | --- |
| CLAUDE.md | enforceable | scripts/check-guidance.ts |
| skills/tailplan/SKILL.md | enforceable | scripts/check-guidance.ts |
| skills/pressbed/SKILL.md#Frontmatter | enforceable | scripts/check-guidance.ts |
| skills/pressbed/SKILL.md#Examples | enforceable | scripts/command-examples.ts scripts/check-guidance.ts |
| AGENTS.md#Get explicit user approval | hook + prose | packages/public-share/src/cli.ts .github/workflows/release.yml |
| AGENTS.md#Ship operational changes upstream | judgment | - |
| AGENTS.md#Run | hook + prose | package.json .github/workflows/ci.yml |
| AGENTS.md#Model lifecycles with tagged unions | judgment | - |
| AGENTS.md#Keep packaging and ops declarative | judgment | - |
| AGENTS.md#Run tests through Vitest | hook + prose | package.json .github/workflows/ci.yml scripts/oxlint-plugin-executor/rules/no-vitest-import.js |
| AGENTS.md#Keep UI themeable and proven | hook + prose | scripts/check-ui-colors.ts |
| packages/AGENTS.md#Use Effect TypeScript | judgment | - |
| packages/AGENTS.md#For UI work | hook + prose | tsconfig.json scripts/oxlint-plugin-executor/rules/no-vitest-import.js |
| packages/AGENTS.md#Register new settings | hook + prose | packages/server/test/env-contract.test.ts scripts/oxlint-plugin-executor/rules/known-pressbed-env.js scripts/check-guidance.ts |
| packages/AGENTS.md#Verify rendered output | hook + prose | packages/evals-ui/src/verify-engine/cli.ts packages/evals-ui/test/verify-engine.test.ts |
| packages/AGENTS.md#Fail closed on auth and path scope | hook + prose | packages/server/src/http/scope.ts packages/server/test/scope.test.ts |
| packages/AGENTS.md#Keep iframe sandboxes and handshakes strict | hook + prose | packages/server/src/http/artifact-site.ts packages/server/src/artifacts/rt.ts |
| packages/AGENTS.md#Wait on observable conditions, not fixed sleeps | judgment | - |
| packages/AGENTS.md#Keep private infrastructure and secrets out of git | hook + prose | packages/public-share/src/scanner.ts scripts/check-guidance.ts |
| skills/pressbed/SKILL.md#Connect | hook + prose | packages/cli/src/connect.ts packages/server/test/mcp.test.ts |
| skills/pressbed/SKILL.md#Choose the source | judgment | - |
| skills/pressbed/SKILL.md#Check the evidence | judgment | - |
| skills/pressbed/SKILL.md#Protect the audience | hook + prose | packages/public-share/src/scanner.ts packages/server/test/sharing.test.ts |
| skills/pressbed/SKILL.md#Keep drafts private | hook + prose | packages/public-share/src/cli.ts packages/server/test/public-share.test.ts |
| skills/pressbed/SKILL.md#Create | hook + prose | packages/cli/src/upload.ts packages/cli/src/ui-publish.ts packages/server/src/http/routes/mcp.ts |
| skills/pressbed/SKILL.md#Store files | hook + prose | packages/cli/src/files.ts packages/server/test/ingest.test.ts |
| skills/pressbed/SKILL.md#Inspect sites | hook + prose | packages/cli/src/site.ts scripts/command-examples.ts |
| skills/pressbed/SKILL.md#Prepare briefs | judgment | - |
| skills/pressbed/SKILL.md#Start HTML | hook + prose | packages/ui/src/cli.ts packages/ui/src/interactive-runtime.ts packages/core/src/html-validator.ts |
| skills/pressbed/SKILL.md#Use pure space | hook + prose | packages/ui/src/lint.ts packages/ui/test/table.test.ts |
| skills/pressbed/SKILL.md#Chart numeric data | hook + prose | packages/ui/src/bundler.ts packages/ui/src/viz/plot-adapter.ts packages/ui/test/chart-accessibility.test.ts |
| skills/pressbed/SKILL.md#Bundle for the destination | hook + prose | packages/ui/src/bundler.ts packages/ui/src/verify.ts packages/ui/test/waves4-6.test.ts |
| skills/pressbed/SKILL.md#Verify custom pages | hook + prose | packages/ui/src/verify.ts packages/ui/src/visual/index.ts packages/evals-ui/test/docs-matrix.test.ts |
| skills/pressbed/SKILL.md#Return the verified URL | hook + prose | packages/cli/src/upload.ts packages/cli/src/ui-publish.ts |
