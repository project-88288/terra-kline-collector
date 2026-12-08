#!/usr/bin/env bash
# Build the project, then run the aligner (dist/scripts/align.js).
#
#   ./scripts/align.sh [--no-build] [align options]
#
# Every other argument goes to the aligner, for example:
#   ./scripts/align.sh --check
#   ./scripts/align.sh
#   ./scripts/align.sh --from 2026-10-01T00:00:00Z --to 2026-11-01T00:00:00Z
#
# Options:
#   --no-build      run the existing dist/ build as is
#   -h, --help
#
# Installs dependencies first (npm ci) if node_modules is missing.
# Exit status is the aligner's: 0 aligned, 1 minutes still missing, 2 not aligned (--check).
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD=1
ARGS=()

usage() { sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --no-build) BUILD=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) ARGS+=("$1"); shift ;;
  esac
done

cd "$REPO_DIR"

if [ "$BUILD" -eq 1 ]; then
  if [ ! -d node_modules ]; then
    echo "==> npm ci"
    npm ci
  fi
  echo "==> npm run build"
  npm run build
fi

[ -f dist/scripts/align.js ] || { echo "error: dist/scripts/align.js not found; run without --no-build" >&2; exit 1; }

echo "==> node dist/scripts/align.js ${ARGS[*]-}"
exec node dist/scripts/align.js ${ARGS[@]+"${ARGS[@]}"}
