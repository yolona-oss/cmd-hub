#!/usr/bin/env bash
set -euo pipefail
IFS=$'\n\t'
source "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"
cd "$(repo_root)"

usage() {
    cat <<'EOF'
Usage: scripts/test.sh [--parallel | --coverage] [-h|--help] [-- <jest args>]

Run the `test` script in every workspace that defines one.

Options:
  --coverage   Collect full non-CLI package coverage, keeping CLI tests unchanged.
  --parallel   Run workspace test scripts concurrently with prefixed output.
               Default is sequential.
  -h, --help   Show this help.

Anything after `--` is forwarded to jest in each workspace.
EOF
}

PARALLEL=0
COVERAGE=0
JEST_ARGS=()
while [[ $# -gt 0 ]]; do
    case "$1" in
        --parallel) PARALLEL=1; shift ;;
        --coverage) COVERAGE=1; shift ;;
        -h|--help) usage; exit 0 ;;
        --) shift; JEST_ARGS=("$@"); break ;;
        *) err "unknown argument: $1"; usage >&2; exit 1 ;;
    esac
done

if [[ "$COVERAGE" -eq 1 ]]; then
    [[ "$PARALLEL" -eq 0 && ${#JEST_ARGS[@]} -eq 0 ]] || die "coverage requires the complete sequential suite"
    header "test (per-package coverage)"
    pnpm -r --filter @cmd-hub/cli --filter @cmd-hub/ui-cli --workspace-concurrency=1 run test
    # Scope the recursive run to packages so pnpm never invokes the root test script.
    # Finish all reports even if one package misses a threshold.
    pnpm -r --filter '@cmd-hub/*' --filter '!@cmd-hub/cli' --filter '!@cmd-hub/ui-cli' \
        --if-present --no-bail --workspace-concurrency=1 run test \
        --runInBand --coverage --coverageProvider=babel --coverageDirectory=coverage \
        --coverageReporters=json-summary --coverageReporters=text-summary \
        --collectCoverageFrom='src/**/*.ts' \
        --collectCoverageFrom='!src/**/*.{d,test,spec}.ts' \
        --collectCoverageFrom='!src/**/{__tests__,__mocks__,__fixtures__,fixtures,generated}/**'
    exit 0
fi

if [[ "$PARALLEL" -eq 0 ]]; then
    header "test (sequential)"
    if [[ ${#JEST_ARGS[@]} -gt 0 ]]; then
        pnpm -r --if-present --workspace-concurrency=1 run test "${JEST_ARGS[@]}"
    else
        pnpm -r --if-present --workspace-concurrency=1 run test
    fi
    exit 0
fi

header "test (parallel)"
declare -a PIDS NAMES
FAIL=0

while IFS= read -r ws; do
    [[ -z "$ws" ]] && continue
    has_script "$ws" test || continue
    name="$(pkg_name "$ws")"
    name="${name:-$(basename "$ws")}"
    (
        cd "$ws"
        if [[ ${#JEST_ARGS[@]} -gt 0 ]]; then
            pnpm --silent run test "${JEST_ARGS[@]}" 2>&1
        else
            pnpm --silent run test 2>&1
        fi
    ) | sed -u "s/^/[$name] /" &
    PIDS+=($!)
    NAMES+=("$name")
done < <(workspaces)

for i in "${!PIDS[@]}"; do
    if ! wait "${PIDS[$i]}"; then
        err "tests failed: ${NAMES[$i]}"
        FAIL=1
    fi
done

if [[ "$FAIL" -ne 0 ]]; then
    exit 3
fi
ok "all tests passed"
