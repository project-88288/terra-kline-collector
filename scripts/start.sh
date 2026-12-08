#!/usr/bin/env bash
# Build the project, then run the collector in the foreground (dist/index.js).
#
#   ./scripts/start.sh [--no-build]
#
# Same as `npm run build && npm start`. The collector applies pending migrations
# on start, so no separate migrate step is needed. Settings come from .env.
# Stop it with Ctrl-C. For a background start that survives reboots, see
# start.sh in the repo root, the systemd service or Docker.
#
# Options:
#   --no-build      run the existing dist/ build as is
#   -h, --help
#
# Installs dependencies first (npm ci) if node_modules is missing.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD=1

usage() { sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --no-build) BUILD=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1 (see --help)" >&2; exit 2 ;;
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

[ -f dist/index.js ] || { echo "error: dist/index.js not found; run without --no-build" >&2; exit 1; }

echo "==> node dist/index.js"
exec node dist/index.js
