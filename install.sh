#!/usr/bin/env bash
# install.sh — one-step install & start for terra-kline-collector
# Usage: bash install.sh [--yes]   (--yes skips all prompts, uses .env defaults)
set -euo pipefail

# ── colours ─────────────────────────────────────────────────────────────────
if [ -t 1 ]; then
  RED='\033[0;31m' YEL='\033[0;33m' GRN='\033[0;32m' CYN='\033[0;36m' BLD='\033[1m' RST='\033[0m'
else
  RED='' YEL='' GRN='' CYN='' BLD='' RST=''
fi

info()    { printf "${CYN}  →${RST} %s\n"       "$*"; }
ok()      { printf "${GRN}  ✓${RST} %s\n"       "$*"; }
warn()    { printf "${YEL}  ⚠${RST} %s\n"       "$*"; }
die()     { printf "${RED}  ✗ FATAL:${RST} %s\n" "$*" >&2; exit 1; }
header()  { printf "\n${BLD}%s${RST}\n" "$*"; }

YES=0
for arg in "$@"; do [ "$arg" = "--yes" ] && YES=1; done

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

# ── banner ───────────────────────────────────────────────────────────────────
printf "\n${BLD}${CYN}terra-kline-collector — installer${RST}\n"
printf "Working directory: %s\n\n" "$SCRIPT_DIR"

# ── 1. detect runtime ────────────────────────────────────────────────────────
header "1 / 5  Detecting runtime"

DOCKER_CMD=""
if docker compose version &>/dev/null 2>&1; then
  DOCKER_CMD="docker compose"
  ok "docker compose (plugin) found"
elif command -v docker-compose &>/dev/null; then
  DOCKER_CMD="docker-compose"
  ok "docker-compose (standalone) found"
elif command -v docker &>/dev/null; then
  warn "Docker found but Compose plugin is missing — will run with Node.js directly"
else
  warn "Docker not found — will run with Node.js directly"
fi

USE_COMPOSE=0
if [ -n "$DOCKER_CMD" ] && $DOCKER_CMD version &>/dev/null 2>&1; then
  USE_COMPOSE=1
fi

if [ $USE_COMPOSE -eq 0 ]; then
  command -v node &>/dev/null || die "node is required (https://nodejs.org) — install it and retry"
  command -v npm  &>/dev/null || die "npm is required"
  NODE_VER=$(node --version | sed 's/v//')
  MAJOR=${NODE_VER%%.*}
  [ "$MAJOR" -ge 20 ] || die "Node ≥ 20 required (found v${NODE_VER})"
  ok "node v${NODE_VER}"
fi

# ── 2. .env setup ─────────────────────────────────────────────────────────────
header "2 / 5  Environment"

if [ ! -f .env ]; then
  [ -f .env.example ] || die ".env.example not found — are you in the repo root?"
  cp .env.example .env
  ok "Created .env from .env.example"
else
  ok ".env already exists — using it as-is"
fi

# helper: read a value from .env
env_get() { grep -E "^${1}=" .env | head -1 | cut -d= -f2- | tr -d '"'"'" || true; }
# helper: set/replace a value in .env
env_set() {
  local key=$1 val=$2
  if grep -qE "^${key}=" .env; then
    sed -i "s|^${key}=.*|${key}=${val}|" .env
  else
    printf '\n%s=%s\n' "$key" "$val" >> .env
  fi
}

# warn about placeholder passwords
DB_PASS=$(env_get MYSQL_PASSWORD)
DB_ROOT=$(env_get MYSQL_ROOT_PASSWORD)
if [ "$DB_PASS" = "change-me" ] || [ "$DB_ROOT" = "change-me-too-banana2" ]; then
  if [ $YES -eq 0 ]; then
    warn "Default MySQL passwords detected."
    printf "  Enter a MySQL user password  [leave blank to keep 'change-me']: "
    read -r NEW_PASS
    if [ -n "$NEW_PASS" ]; then
      env_set MYSQL_PASSWORD "$NEW_PASS"
      env_set MYSQL_ROOT_PASSWORD "${NEW_PASS}-root"
      ok "Passwords updated in .env"
    else
      warn "Keeping default passwords — change them before exposing this to a network"
    fi
  else
    warn "Keeping default passwords (--yes mode) — safe only for local dev"
  fi
fi

# ── 3. build ──────────────────────────────────────────────────────────────────
header "3 / 5  Build"

if [ $USE_COMPOSE -eq 1 ]; then
  info "Building Docker image …"
  $DOCKER_CMD build --quiet terra-kline-collector 2>&1 | tail -3 || \
    $DOCKER_CMD build terra-kline-collector
  ok "Docker image built"
else
  info "Installing npm dependencies …"
  npm ci --no-audit --no-fund --silent
  info "Compiling TypeScript …"
  npm run build --silent
  ok "Build complete"
fi

# ── 4. start services ────────────────────────────────────────────────────────
header "4 / 5  Starting services"

if [ $USE_COMPOSE -eq 1 ]; then
  info "Starting MySQL + collector via Docker Compose …"
  $DOCKER_CMD up -d --remove-orphans

  info "Waiting for MySQL to be healthy …"
  TRIES=0
  until $DOCKER_CMD exec mysql mysqladmin ping -h 127.0.0.1 -u root \
        "-p$(env_get MYSQL_ROOT_PASSWORD)" --silent &>/dev/null; do
    TRIES=$((TRIES+1))
    [ $TRIES -ge 90 ] && die "MySQL did not become healthy after 180s"
    sleep 2
  done
  ok "MySQL healthy"

  info "Running migrations …"
  $DOCKER_CMD exec terra-kline-collector node dist/db/migrate.js
  ok "Migrations applied"

else
  # bare-metal: MySQL must already be running (or in Docker)
  MYSQL_HOST=$(env_get MYSQL_HOST); MYSQL_HOST=${MYSQL_HOST:-127.0.0.1}
  MYSQL_PORT=$(env_get MYSQL_PORT); MYSQL_PORT=${MYSQL_PORT:-3306}

  # check if a local mysql container is already running; start one if not
  if ! mysql --host="$MYSQL_HOST" --port="$MYSQL_PORT" \
       --user="$(env_get MYSQL_USER)" "--password=$(env_get MYSQL_PASSWORD)" \
       --connect-timeout=3 --silent --execute="SELECT 1;" \
       "$(env_get MYSQL_DATABASE)" &>/dev/null 2>&1; then

    if command -v docker &>/dev/null; then
      EXISTING=$(docker ps -q --filter "name=kline-mysql" 2>/dev/null || true)
      if [ -z "$EXISTING" ]; then
        info "Starting MySQL container (kline-mysql) …"
        docker run -d \
          --name kline-mysql \
          -e MYSQL_ROOT_PASSWORD="$(env_get MYSQL_ROOT_PASSWORD)" \
          -e MYSQL_DATABASE="$(env_get MYSQL_DATABASE)" \
          -e MYSQL_USER="$(env_get MYSQL_USER)" \
          -e MYSQL_PASSWORD="$(env_get MYSQL_PASSWORD)" \
          -p "${MYSQL_PORT}:3306" \
          mysql:8.0 --default-time-zone=+00:00 &>/dev/null
        env_set MYSQL_HOST "127.0.0.1"
        MYSQL_HOST=127.0.0.1
      fi
      info "Waiting for MySQL (kline-mysql) …"
      TRIES=0
      until docker exec kline-mysql mysqladmin ping -h 127.0.0.1 \
            -u root "-p$(env_get MYSQL_ROOT_PASSWORD)" --silent &>/dev/null 2>&1; do
        TRIES=$((TRIES+1))
        [ $TRIES -ge 90 ] && die "MySQL did not start after 180s"
        sleep 2
      done
      ok "MySQL ready"
    else
      die "Cannot reach MySQL at ${MYSQL_HOST}:${MYSQL_PORT} and Docker is not available to start one. Set MYSQL_HOST/PORT/USER/PASSWORD/DATABASE in .env and retry."
    fi
  else
    ok "MySQL reachable at ${MYSQL_HOST}:${MYSQL_PORT}"
  fi

  info "Running migrations …"
  MYSQL_HOST=$MYSQL_HOST MYSQL_PORT=$MYSQL_PORT node dist/db/migrate.js
  ok "Migrations applied"

  info "Starting collector in background …"
  LOG=/tmp/terra-kline-collector.log
  MYSQL_HOST=$MYSQL_HOST MYSQL_PORT=$MYSQL_PORT node dist/index.js >"$LOG" 2>&1 &
  COLLECTOR_PID=$!
  printf "  PID %d  —  logs: %s\n" "$COLLECTOR_PID" "$LOG"
fi

# ── 5. verify ────────────────────────────────────────────────────────────────
header "5 / 5  Verifying"

HTTP_PORT=$(env_get HTTP_PORT); HTTP_PORT=${HTTP_PORT:-8080}
HOST=localhost

info "Waiting for /health to respond …"
TRIES=0
until curl -sf "http://${HOST}:${HTTP_PORT}/health" &>/dev/null; do
  TRIES=$((TRIES+1))
  [ $TRIES -ge 60 ] && die "/health did not respond after 120s — check logs"
  sleep 2
done

HEALTH=$(curl -s "http://${HOST}:${HTTP_PORT}/health")
ok "/health → ${HEALTH}"

KLINE=$(curl -s "http://${HOST}:${HTTP_PORT}/api/v3/klines?symbol=LUNAUSDT&interval=1m&limit=1")
ok "LUNAUSDT 1m kline → $(printf '%s' "$KLINE" | tr -d '[]' | cut -c1-80)…"

# ── done ─────────────────────────────────────────────────────────────────────
printf "\n${GRN}${BLD}Installation complete.${RST}\n\n"
printf "  REST  → http://${HOST}:${HTTP_PORT}/api/v3/klines?symbol=OPZALUNA&interval=1m&limit=10\n"
printf "  WS    → ws://${HOST}:${HTTP_PORT}/ws/opzaluna@kline_1m\n"
printf "  Logs  → "
if [ $USE_COMPOSE -eq 1 ]; then
  printf "%s logs -f terra-kline-collector\n" "$DOCKER_CMD"
else
  printf "%s\n" "${LOG:-/tmp/terra-kline-collector.log}"
fi
printf "\n"
