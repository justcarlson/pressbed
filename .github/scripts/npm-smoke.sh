#!/usr/bin/env bash
# Clean-room check of the npm package: pack it, install the tarball in an empty folder outside the
# repository, and run every command name. Nothing from the repository is on the path or needed.
set -euo pipefail

repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

expected="pressbed $(node -p "require('$repo/package.json').version")"
(cd "$repo" && npm pack --silent --pack-destination "$work" >/dev/null)

cd "$work"
npm init -y >/dev/null
npm install --silent --no-audit --no-fund ./pressbed-*.tgz

# The package has no runtime dependency: the bundle holds all code.
test ! -e node_modules/effect

bin="$work/node_modules/.bin"
for name in pressbed tailplan tailplan-share; do
  got="$("$bin/$name" --version)"
  test "$got" = "$expected" || { echo "$name printed '$got', not '$expected'" >&2; exit 1; }
done
"$bin/pressbed" ui --help >/dev/null
"$bin/pressbed" init --mode local "$work/pod" >/dev/null
test -s "$work/pod/compose.yaml"
test -s "$work/pod/.env"
"$bin/pressbed" themes --help >/dev/null
echo "npm package smoke passed: $expected"
