#!/usr/bin/env bash
# Fails when a workspace imports a package it doesn't declare. node-linker=hoisted
# would otherwise hide the gap until someone installs the package from npm.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

status=0
for dir in packages/* plugins/storage/* plugins/ui/*; do
    [[ -f "$dir/package.json" ]] || continue
    out=$(pnpm exec depcheck "$dir" --json --ignore-patterns=build,'**/__tests__/**' || true)
    missing=$(node -e 'const r=JSON.parse(process.argv[1]); console.log(Object.keys(r.missing||{}).join(" "))' "$out")
    if [[ -n "$missing" ]]; then
        echo "✗ $dir imports undeclared packages: $missing"
        status=1
    fi
done
exit $status
