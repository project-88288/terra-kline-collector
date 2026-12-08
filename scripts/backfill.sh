#!/usr/bin/env bash
# Build the project, then run the backfill (dist/scripts/backfill.js).
#
#   ./scripts/backfill.sh [--no-build] [backfill options]
#
# Every other argument goes to the backfill, for example:
#   ./scripts/backfill.sh --from 2026-12-01T00:00:00Z
#   ./scripts/backfill.sh --symbol LUNAUSDT --from 2026-12-01T00:00:00Z --to 2026-12-08T00:00:00Z
#   ./scripts/backfill.sh --from-height 12000000 --to-height 12050000
#
# Options:
#   --no-build      run the existing dist/ build as is
#   -h, --help
#
# Installs dependencies first (npm ci) if node_modules is missing.
# Exit status is the backfill's: 0 done, 1 failed.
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

[ -f dist/scripts/backfill.js ] || { echo "error: dist/scripts/backfill.js not found; run without --no-build" >&2; exit 1; }

echo "==> node dist/scripts/backfill.js ${ARGS[*]-}"
exec node dist/scripts/backfill.js ${ARGS[@]+"${ARGS[@]}"}
