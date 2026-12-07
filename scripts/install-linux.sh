#!/usr/bin/env bash
# Install terra-kline-collector on Linux as a systemd service, using an existing MySQL server.
#
#   sudo ./scripts/install-linux.sh [options]
#
# Steps:
#   1. install Node.js 20 if missing (apt / dnf / yum via NodeSource)
#   2. copy the project to $INSTALL_DIR, build it, install .env (mode 600)
#   3. optionally create the MySQL database and user (--create-db)
#   4. run migrations
#   5. backfill LUNAUSDT from Binance and OPZALUNA from chain (default 100 days each;
#      OPZAUSDT is recomputed by both)
#   6. install, enable and start the systemd service
#
# All MySQL / HTTP settings come from the .env file (MYSQL_HOST, MYSQL_PORT, MYSQL_USER,
# MYSQL_PASSWORD, MYSQL_DATABASE, HTTP_PORT, ...). Re-running is safe: it updates the code,
# re-applies new migrations, re-backfills (dedupe + upsert) and restarts the service.
#
# Options:
#   --env FILE              .env to install (default: <repo>/.env)
#   --install-dir DIR       default /opt/terra-kline-collector
#   --service NAME          systemd unit name and system user (default terra-kline-collector)
#   --luna-days N           LUNAUSDT backfill from Binance (default 100, 0 = skip)
#   --opza-days N           OPZALUNA backfill from chain (default 100, 0 = skip)
#   --skip-backfill         same as --luna-days 0 --opza-days 0
#   --create-db             create MYSQL_DATABASE and MYSQL_USER first, connecting as
#                           MYSQL_ROOT_USER (default root) / MYSQL_ROOT_PASSWORD from .env
#   -h, --help
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$REPO_DIR/.env"
INSTALL_DIR=/opt/terra-kline-collector
SERVICE=terra-kline-collector
LUNA_DAYS=100
OPZA_DAYS=100
CREATE_DB=0
NODE_MAJOR=20

log()  { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!!\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31mxx\033[0m %s\n' "$*" >&2; exit 1; }
usage() { sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env) ENV_FILE="$2"; shift 2 ;;
    --install-dir) INSTALL_DIR="$2"; shift 2 ;;
    --service) SERVICE="$2"; shift 2 ;;
    --luna-days) LUNA_DAYS="$2"; shift 2 ;;
    --opza-days) OPZA_DAYS="$2"; shift 2 ;;
    --skip-backfill) LUNA_DAYS=0; OPZA_DAYS=0; shift ;;
    --create-db) CREATE_DB=1; shift ;;
    -h|--help) usage ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

[[ $EUID -eq 0 ]] || die "run as root: sudo $0 $*"
[[ "$(uname -s)" == Linux ]] || die "this installer is for Linux"
command -v systemctl >/dev/null || die "systemd is required"
[[ -f "$ENV_FILE" ]] || die ".env not found at $ENV_FILE (cp .env.example .env and fill it in, or pass --env)"
[[ "$LUNA_DAYS" =~ ^[0-9]+$ && "$OPZA_DAYS" =~ ^[0-9]+$ ]] || die "--luna-days / --opza-days must be whole numbers"
ENV_FILE="$(cd "$(dirname "$ENV_FILE")" && pwd)/$(basename "$ENV_FILE")"

# Read KEY from the .env without sourcing it: last assignment wins, surrounding quotes
# and whitespace are stripped, as dotenv does.
env_get() {
  local v
  v="$(grep -E "^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=" "$ENV_FILE" | tail -n1 | cut -d= -f2-)" || true
  v="${v%%[[:space:]]#*}"                                   # trailing " # comment"
  v="$(printf '%s' "$v" | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//')"
  v="${v#\"}"; v="${v%\"}"; v="${v#\'}"; v="${v%\'}"
  printf '%s' "${v:-${2:-}}"
}

MYSQL_HOST="$(env_get MYSQL_HOST localhost)"
MYSQL_PORT="$(env_get MYSQL_PORT 3306)"
MYSQL_USER="$(env_get MYSQL_USER)"
MYSQL_DATABASE="$(env_get MYSQL_DATABASE)"
HTTP_PORT="$(env_get HTTP_PORT 8080)"
for k in MYSQL_USER MYSQL_DATABASE; do [[ -n "${!k}" ]] || die "$k is not set in $ENV_FILE"; done
[[ -n "$(env_get MYSQL_PASSWORD)" ]] || die "MYSQL_PASSWORD is not set in $ENV_FILE"
for k in OPZA_ASSET PAIR_CONTRACT RPC_URLS LCD_URLS; do
  [[ -n "$(env_get $k)" ]] || die "$k is not set in $ENV_FILE"
done
if [[ "$MYSQL_HOST" == mysql ]] && ! getent hosts mysql >/dev/null; then
  die "MYSQL_HOST=mysql is the docker-compose service name; set it to your MySQL server (e.g. 127.0.0.1) in $ENV_FILE"
fi

# ---------------------------------------------------------------- 1. Node.js
node_major() { command -v node >/dev/null && node -p 'process.versions.node.split(".")[0]' || echo 0; }
if (( $(node_major) < NODE_MAJOR )); then
  log "installing Node.js $NODE_MAJOR"
  if command -v apt-get >/dev/null; then
    apt-get update -y && apt-get install -y ca-certificates curl gnupg
    curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash -
    apt-get install -y nodejs
  elif command -v dnf >/dev/null || command -v yum >/dev/null; then
    PM="$(command -v dnf || command -v yum)"
    "$PM" install -y curl
    curl -fsSL "https://rpm.nodesource.com/setup_${NODE_MAJOR}.x" | bash -
    "$PM" install -y nodejs
  else
    die "no apt/dnf/yum: install Node.js >= $NODE_MAJOR yourself and re-run"
  fi
fi
(( $(node_major) >= NODE_MAJOR )) || die "Node.js >= $NODE_MAJOR required, found $(node -v 2>/dev/null || echo none)"
NODE_BIN="$(command -v node)"
log "using node $(node -v) at $NODE_BIN"

# ---------------------------------------------------------------- 2. user, files, build
if ! id "$SERVICE" >/dev/null 2>&1; then
  log "creating system user $SERVICE"
  useradd --system --home-dir "$INSTALL_DIR" --no-create-home --shell /usr/sbin/nologin "$SERVICE"
fi

if systemctl is-active --quiet "$SERVICE"; then
  log "stopping running $SERVICE for the update"
  systemctl stop "$SERVICE"
fi

log "copying project to $INSTALL_DIR"
mkdir -p "$INSTALL_DIR"
if [[ "$REPO_DIR" != "$INSTALL_DIR" ]]; then
  rm -rf "$INSTALL_DIR/src" "$INSTALL_DIR/migrations" "$INSTALL_DIR/dist"
  tar -C "$REPO_DIR" --exclude=./node_modules --exclude=./dist --exclude=./.git --exclude='./.env*' -cf - . \
    | tar -C "$INSTALL_DIR" -xf -
fi
install -m 600 "$ENV_FILE" "$INSTALL_DIR/.env.new" && mv "$INSTALL_DIR/.env.new" "$INSTALL_DIR/.env"

log "building (npm ci, tsc)"
( cd "$INSTALL_DIR" && npm ci --no-audit --no-fund && npm run build && npm prune --omit=dev --no-audit --no-fund )
chown -R "$SERVICE:$SERVICE" "$INSTALL_DIR"
chmod 600 "$INSTALL_DIR/.env"

# Run a node script of the app as the service user, from the install dir (dotenv reads ./.env).
as_app() { ( cd "$INSTALL_DIR" && runuser -u "$SERVICE" -- env NODE_ENV=production "$NODE_BIN" "$@" ); }

# ---------------------------------------------------------------- 3. database (optional)
if (( CREATE_DB )); then
  log "creating database $MYSQL_DATABASE and user $MYSQL_USER on $MYSQL_HOST:$MYSQL_PORT"
  [[ -n "$(env_get MYSQL_ROOT_PASSWORD)" ]] || die "--create-db needs MYSQL_ROOT_PASSWORD (and optionally MYSQL_ROOT_USER) in $ENV_FILE"
  ( cd "$INSTALL_DIR" && runuser -u "$SERVICE" -- "$NODE_BIN" -e '
      require("dotenv").config();
      const mysql = require("mysql2/promise");
      (async () => {
        const e = process.env;
        const c = await mysql.createConnection({ host: e.MYSQL_HOST, port: +(e.MYSQL_PORT || 3306),
          user: e.MYSQL_ROOT_USER || "root", password: e.MYSQL_ROOT_PASSWORD });
        const db = "`" + e.MYSQL_DATABASE.replace(/`/g, "``") + "`";
        await c.query(`CREATE DATABASE IF NOT EXISTS ${db} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
        await c.query("CREATE USER IF NOT EXISTS ?@? IDENTIFIED BY ?", [e.MYSQL_USER, "%", e.MYSQL_PASSWORD]);
        await c.query("ALTER USER ?@? IDENTIFIED BY ?", [e.MYSQL_USER, "%", e.MYSQL_PASSWORD]);
        await c.query(`GRANT ALL PRIVILEGES ON ${db}.* TO ?@?`, [e.MYSQL_USER, "%"]);
        await c.end();
      })().catch((err) => { console.error(err.message); process.exit(1); });' ) \
    || die "database/user creation failed (check MYSQL_ROOT_USER / MYSQL_ROOT_PASSWORD in .env)"
fi

# ---------------------------------------------------------------- 4. migrations
log "running migrations on $MYSQL_USER@$MYSQL_HOST:$MYSQL_PORT/$MYSQL_DATABASE"
as_app dist/db/migrate.js || die "migration failed: check the MySQL settings in .env and that the database exists (or use --create-db)"

# ---------------------------------------------------------------- 5. systemd unit
UNIT="/etc/systemd/system/$SERVICE.service"
log "writing $UNIT"
cat >"$UNIT" <<EOF
[Unit]
Description=terra-kline-collector (OPZALUNA / LUNAUSDT / OPZAUSDT klines)
Wants=network-online.target
After=network-online.target mysql.service mysqld.service mariadb.service

[Service]
Type=simple
User=$SERVICE
Group=$SERVICE
WorkingDirectory=$INSTALL_DIR
Environment=NODE_ENV=production
ExecStart=$NODE_BIN $INSTALL_DIR/dist/index.js
Restart=always
RestartSec=5
TimeoutStopSec=30
LimitNOFILE=65536
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectHome=true

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable "$SERVICE" >/dev/null

# ---------------------------------------------------------------- 6. backfill
FAILED=()
backfill() {  # symbol days
  local symbol=$1 days=$2 from
  (( days > 0 )) || { log "skipping $symbol backfill"; return 0; }
  from="$(date -u -d "$days days ago" +%Y-%m-%dT%H:%M:00Z)"
  log "backfilling $symbol for $days days (from $from)"
  if ! as_app dist/scripts/backfill.js --symbol "$symbol" --from "$from"; then
    warn "$symbol backfill failed"
    FAILED+=("$symbol --from $from")
  fi
}
# LUNAUSDT first so the OPZAUSDT recompute after the chain backfill has both sides.
backfill LUNAUSDT "$LUNA_DAYS"
if (( OPZA_DAYS > 0 )); then
  warn "OPZALUNA: $OPZA_DAYS days is ~$(( OPZA_DAYS * 14400 )) blocks; this can take a long time and needs an RPC that keeps them (archive node)"
fi
backfill OPZALUNA "$OPZA_DAYS"

# ---------------------------------------------------------------- 7. start
log "starting $SERVICE"
systemctl restart "$SERVICE"
health=""
for _ in $(seq 1 30); do
  health="$("$NODE_BIN" -e 'fetch(process.argv[1]).then(async (r) => { if (r.ok) console.log(await r.text()); }).catch(() => {})' \
    "http://127.0.0.1:$HTTP_PORT/health" 2>/dev/null || true)"
  [[ -n "$health" ]] && break
  sleep 2
done
systemctl --no-pager --lines=0 status "$SERVICE" || true
if [[ -n "$health" ]]; then log "health: $health"; else warn "no 200 from /health yet: journalctl -u $SERVICE -f"; fi

cat <<EOF

Installed $SERVICE
  files    $INSTALL_DIR   (config: $INSTALL_DIR/.env)
  logs     journalctl -u $SERVICE -f
  control  systemctl {status|restart|stop} $SERVICE
  REST     http://<host>:$HTTP_PORT/api/v3/klines?symbol=OPZAUSDT&interval=1h&limit=24
  WS       ws://<host>:$HTTP_PORT/ws/opzausdt@kline_1m
EOF

if (( ${#FAILED[@]} )); then
  warn "backfill failed for: ${FAILED[*]}"
  warn "retry with: cd $INSTALL_DIR && sudo -u $SERVICE $NODE_BIN dist/scripts/backfill.js --symbol <SYMBOL> --from <ISO time>"
  exit 1
fi
