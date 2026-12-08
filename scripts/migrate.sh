#!/usr/bin/env bash
# Build the project, then run the database migrations (dist/db/migrate.js).
#
#   ./scripts/migrate.sh [--no-build]
#
# Applies every migration in migrations/ not yet recorded in schema_migrations
# (safe to re-run). Settings come from .env (MYSQL_*).
#
# Options:
#   --no-build      run the existing dist/ build as is
#   -h, --help
#
# Installs dependencies first (npm ci) if node_modules is missing.
# Exit status: 0 done, 1 failed.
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

[ -f dist/db/migrate.js ] || { echo "error: dist/db/migrate.js not found; run without --no-build" >&2; exit 1; }

echo "==> node dist/db/migrate.js"
exec node dist/db/migrate.js
