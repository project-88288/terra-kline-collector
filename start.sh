#!/usr/bin/env bash
# Start terra-kline-collector and its MySQL dependency.
# Safe to run multiple times — exits early if already running.
set -euo pipefail

LOG=/var/log/terra-kline-collector.log
PIDFILE=/tmp/terra-kline-collector.pid
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Already running?
if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE")" 2>/dev/null; then
  echo "terra-kline-collector already running (PID $(cat "$PIDFILE"))"
  exit 0
fi

# Start MySQL container
docker start kline-mysql >/dev/null 2>&1 || true

# Wait up to 60 s for MySQL to be healthy
for i in $(seq 1 30); do
  docker exec kline-mysql mysqladmin ping -h 127.0.0.1 -u root \
    -pchange-me-too-banana2 --silent >/dev/null 2>&1 && break
  sleep 2
done

# Run migrations (idempotent)
cd "$DIR"
node dist/db/migrate.js >>"$LOG" 2>&1

# Start collector
node dist/index.js >>"$LOG" 2>&1 &
echo $! > "$PIDFILE"
echo "terra-kline-collector started (PID $(cat "$PIDFILE"))"
