#!/usr/bin/env bash
set -euo pipefail
IFS=$'\n\t'
source "$(dirname "${BASH_SOURCE[0]}")/lib/common.sh"
cd "$(repo_root)"

usage() {
    cat <<'EOF'
Usage: scripts/reset.sh [-h|--help]

Full reset: clean --all, pnpm install, build. Bails on first failure.
EOF
}

[[ "${1:-}" == "-h" || "${1:-}" == "--help" ]] && { usage; exit 0; }

header "reset: clean --all"
bash scripts/clean.sh --all

header "reset: pnpm install"
pnpm install

header "reset: build"
bash scripts/build.sh

ok "reset complete"
