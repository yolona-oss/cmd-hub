#!/usr/bin/env bash
# Fails when a workspace imports a package it doesn't declare. node-linker=hoisted
# would otherwise hide the gap until someone installs the package from npm.
# CHECK_DEPS_DIRS="dir1 dir2" overrides the workspace list (used to test this script).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

if [[ -n "${CHECK_DEPS_DIRS:-}" ]]; then
    read -r -a dirs <<< "$CHECK_DEPS_DIRS"
else
    dirs=(packages/* plugins/storage/* plugins/ui/* examples/sales-report tests/integration/*)
fi

errf=$(mktemp)
trap 'rm -f "$errf"' EXIT

status=0
for dir in "${dirs[@]}"; do
    [[ -f "$dir/package.json" ]] || continue
    out=$(pnpm exec depcheck "$dir" --json --ignore-patterns=build,'**/__tests__/**' 2>"$errf" || true)
    if ! missing=$(node -e 'const r=JSON.parse(process.argv[1]); console.log(Object.keys(r.missing||{}).join(" "))' "$out" 2>/dev/null); then
        echo "✗ $dir: depcheck did not produce a report:"
        head -5 "$errf" | sed 's/^/    /'
        status=1
        continue
    fi
    if [[ -n "$missing" ]]; then
        echo "✗ $dir imports undeclared packages: $missing"
        status=1
    fi
done
exit $status
