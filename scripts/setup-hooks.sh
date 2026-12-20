#!/usr/bin/env bash
# Configure Git to use the repository's fast pre-push hook.
set -euo pipefail

repo="$(git rev-parse --show-toplevel)"
cd "$repo"

chmod +x .githooks/pre-push
git config core.hooksPath .githooks
echo "Configured core.hooksPath=.githooks (format:check, lint, typecheck, check_ste100)."
