#!/usr/bin/env bash
# Install terra-kline-collector on macOS as a Docker container, using an existing MySQL server.
#
#   ./scripts/install-mac.sh [options]
#
# Steps:
#   1. check Docker (starts Docker Desktop if it is installed but not running)
#   2. read the MySQL / HTTP settings from .env and build the image
#   3. optionally create the MySQL database and user (--create-db)
#   4. run migrations                                       (one-off container)
#   5. backfill LUNAUSDT from Binance, then OPZALUNA from chain
#      (default 100 days each; OPZAUSDT is recomputed by both)  (one-off containers)
#   6. run the collector container (restart unless-stopped) and wait for /health
#
# All settings come from the .env file (MYSQL_HOST, MYSQL_PORT, MYSQL_USER, MYSQL_PASSWORD,
# MYSQL_DATABASE, HTTP_PORT, ...). MYSQL_HOST is translated for the container:
#   localhost / 127.0.0.1 / ::1     -> host.docker.internal (MySQL running on this Mac)
#   name of a running container or  -> the container joins that container's Docker network
#   compose service (e.g. "mysql")
#   anything else                   -> used as is (remote MySQL server)
# Re-running is safe: it rebuilds the image, applies new migrations, re-backfills
# (dedupe + upsert) and replaces the container.
#
# Options:
#   --env FILE              .env to use (default: <repo>/.env)
#   --name NAME             container name (default terra-kline-collector)
#   --image TAG             image tag (default terra-kline-collector:latest)
#   --network NET           Docker network to attach to (default: auto, see above)
#   --luna-days N           LUNAUSDT backfill from Binance (default 100, 0 = skip)
#   --opza-days N           OPZALUNA backfill from chain (default 100, 0 = skip)
#   --skip-backfill         same as --luna-days 0 --opza-days 0
#   --create-db             create MYSQL_DATABASE and MYSQL_USER first, connecting as
#                           MYSQL_ROOT_USER (default root) / MYSQL_ROOT_PASSWORD from .env
#   -h, --help
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$REPO_DIR/.env"
NAME=terra-kline-collector
IMAGE=terra-kline-collector:latest
NETWORK=""
LUNA_DAYS=100
OPZA_DAYS=100
CREATE_DB=0
STATE_DIR="$HOME/.terra-kline-collector"

log()  { printf '\033[1;32m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!!\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31mxx\033[0m %s\n' "$*" >&2; exit 1; }
usage() { sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0; }

while [[ $# -gt 0 ]]; do
  case "$1" in
    --env) ENV_FILE="$2"; shift 2 ;;
    --name) NAME="$2"; shift 2 ;;
    --image) IMAGE="$2"; shift 2 ;;
    --network) NETWORK="$2"; shift 2 ;;
    --luna-days) LUNA_DAYS="$2"; shift 2 ;;
    --opza-days) OPZA_DAYS="$2"; shift 2 ;;
    --skip-backfill) LUNA_DAYS=0; OPZA_DAYS=0; shift ;;
    --create-db) CREATE_DB=1; shift ;;
    -h|--help) usage ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

[[ "$(uname -s)" == Darwin ]] || die "this installer is for macOS (on Linux use scripts/install-linux.sh)"
[[ -f "$ENV_FILE" ]] || die ".env not found at $ENV_FILE (cp .env.example .env and fill it in, or pass --env)"
[[ "$LUNA_DAYS" =~ ^[0-9]+$ && "$OPZA_DAYS" =~ ^[0-9]+$ ]] || die "--luna-days / --opza-days must be whole numbers"
ENV_FILE="$(cd "$(dirname "$ENV_FILE")" && pwd)/$(basename "$ENV_FILE")"

# ---------------------------------------------------------------- .env parsing
# Parse one value the way dotenv does: quoted values keep their content, unquoted values
# lose a trailing " # comment" and surrounding whitespace.
clean_value() {
  local v="$1"
  v="$(printf '%s' "$v" | sed -E 's/^[[:space:]]+//')"
  case "$v" in
    \"*) v="${v#\"}"; v="${v%%\"*}" ;;
    \'*) v="${v#\'}"; v="${v%%\'*}" ;;
    *)   v="$(printf '%s' "$v" | sed -E 's/[[:space:]]+#.*$//; s/[[:space:]]+$//')" ;;
  esac
  printf '%s' "$v"
}

# env_get KEY [default]: last assignment wins.
env_get() {
  local line
  line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?$1[[:space:]]*=" "$ENV_FILE" | tail -n1)" || true
  local v=""
  [[ -n "$line" ]] && v="$(clean_value "${line#*=}")"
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
(( CREATE_DB == 0 )) || [[ -n "$(env_get MYSQL_ROOT_PASSWORD)" ]] \
  || die "--create-db needs MYSQL_ROOT_PASSWORD (and optionally MYSQL_ROOT_USER) in $ENV_FILE"

# ---------------------------------------------------------------- 1. Docker
command -v docker >/dev/null || die "docker not found: install Docker Desktop (https://www.docker.com/products/docker-desktop/) or colima, then re-run"
if ! docker info >/dev/null 2>&1; then
  if [[ -d /Applications/Docker.app ]]; then
    log "starting Docker Desktop"
    open -ga Docker
    for _ in $(seq 1 60); do docker info >/dev/null 2>&1 && break; sleep 3; done
  fi
  docker info >/dev/null 2>&1 || die "the Docker daemon is not running: start Docker Desktop (or 'colima start') and re-run"
fi
log "using $(docker --version)"

# ---------------------------------------------------------------- 2. env file, MySQL host, image
# docker --env-file takes values literally (no quote or comment handling), so hand it a
# cleaned copy. It holds the passwords: keep it private.
mkdir -p "$STATE_DIR"; chmod 700 "$STATE_DIR"
DOCKER_ENV="$STATE_DIR/$NAME.env"
( umask 077
  grep -E '^[[:space:]]*(export[[:space:]]+)?[A-Za-z_][A-Za-z0-9_]*[[:space:]]*=' "$ENV_FILE" \
    | while IFS= read -r line; do
        line="$(printf '%s' "$line" | sed -E 's/^[[:space:]]*(export[[:space:]]+)?//')"
        key="$(printf '%s' "${line%%=*}" | sed -E 's/[[:space:]]+$//')"
        printf '%s=%s\n' "$key" "$(clean_value "${line#*=}")"
      done >"$DOCKER_ENV.new" )
mv "$DOCKER_ENV.new" "$DOCKER_ENV"

DB_HOST="$MYSQL_HOST"
case "$MYSQL_HOST" in
  localhost|127.0.0.1|::1|0.0.0.0)
    DB_HOST=host.docker.internal
    log "MYSQL_HOST=$MYSQL_HOST is this Mac: the container reaches it as host.docker.internal" ;;
  *)
    if [[ -z "$NETWORK" ]]; then
      # A running container (or compose service) with that name: join its network.
      cid="$(docker ps -q --filter "name=^/${MYSQL_HOST}$" | head -n1)"
      [[ -n "$cid" ]] || cid="$(docker ps -q --filter "label=com.docker.compose.service=$MYSQL_HOST" | head -n1)"
      if [[ -n "$cid" ]]; then
        NETWORK="$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}' "$cid" | awk '{print $1}')"
        log "MYSQL_HOST=$MYSQL_HOST is container $(docker inspect -f '{{.Name}}' "$cid" | sed 's#^/##'): joining network $NETWORK"
      elif [[ "$MYSQL_HOST" == mysql ]]; then
        die "MYSQL_HOST=mysql is the docker-compose service name but no such container is running: set MYSQL_HOST to your MySQL server (127.0.0.1 for MySQL on this Mac) in $ENV_FILE"
      fi
    fi ;;
esac
DOCKER_NET_ARGS=()
[[ -n "$NETWORK" ]] && DOCKER_NET_ARGS=(--network "$NETWORK")

log "building image $IMAGE"
docker build -t "$IMAGE" "$REPO_DIR"

# Run a one-off command in the image with the .env settings.
run_once() {
  docker run --rm --env-file "$DOCKER_ENV" -e MYSQL_HOST="$DB_HOST" \
    ${DOCKER_NET_ARGS[@]+"${DOCKER_NET_ARGS[@]}"} "$IMAGE" "$@"
}

# Stop a running collector while we migrate and backfill.
if docker ps -q --filter "name=^/${NAME}$" | grep -q .; then
  log "stopping running container $NAME for the update"
  docker stop "$NAME" >/dev/null
fi

# ---------------------------------------------------------------- 3. database (optional)
if (( CREATE_DB )); then
  log "creating database $MYSQL_DATABASE and user $MYSQL_USER on $DB_HOST:$MYSQL_PORT"
  run_once node -e '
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
    })().catch((err) => { console.error(err.message); process.exit(1); });' \
    || die "database/user creation failed (check MYSQL_ROOT_USER / MYSQL_ROOT_PASSWORD in .env)"
fi

# ---------------------------------------------------------------- 4. migrations
log "running migrations on $MYSQL_USER@$DB_HOST:$MYSQL_PORT/$MYSQL_DATABASE"
run_once node dist/db/migrate.js \
  || die "migration failed: check the MySQL settings in .env, that the server accepts connections from Docker, and that the database exists (or use --create-db)"

# ---------------------------------------------------------------- 5. backfill
FAILED=""
backfill() {  # symbol days
  local symbol=$1 days=$2 from
  (( days > 0 )) || { log "skipping $symbol backfill"; return 0; }
  from="$(date -u -v-"${days}"d +%Y-%m-%dT%H:%M:00Z)"
  log "backfilling $symbol for $days days (from $from)"
  if ! run_once node dist/scripts/backfill.js --symbol "$symbol" --from "$from"; then
    warn "$symbol backfill failed"
    FAILED="$FAILED
  $symbol --from $from"
  fi
}
# LUNAUSDT first so the OPZAUSDT recompute after the chain backfill has both sides.
backfill LUNAUSDT "$LUNA_DAYS"
if (( OPZA_DAYS > 0 )); then
  warn "OPZALUNA: $OPZA_DAYS days is ~$(( OPZA_DAYS * 14400 )) blocks; this can take a long time and needs an RPC that keeps them (archive node)"
fi
backfill OPZALUNA "$OPZA_DAYS"

# ---------------------------------------------------------------- 6. run
log "starting container $NAME on port $HTTP_PORT"
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" \
  --restart unless-stopped \
  --env-file "$DOCKER_ENV" -e MYSQL_HOST="$DB_HOST" \
  ${DOCKER_NET_ARGS[@]+"${DOCKER_NET_ARGS[@]}"} \
  -p "$HTTP_PORT:$HTTP_PORT" \
  --log-driver json-file --log-opt max-size=20m --log-opt max-file=5 \
  "$IMAGE" >/dev/null

health=""
for _ in $(seq 1 30); do
  health="$(curl -fsS "http://127.0.0.1:$HTTP_PORT/health" 2>/dev/null || true)"
  [[ -n "$health" ]] && break
  docker ps -q --filter "name=^/${NAME}$" | grep -q . || break   # container exited
  sleep 2
done
if [[ -n "$health" ]]; then
  log "health: $health"
else
  warn "no 200 from /health yet; last log lines:"
  docker logs --tail 20 "$NAME" >&2 || true
fi

cat <<EOF

Installed $NAME (image $IMAGE)
  config   $ENV_FILE  (container copy: $DOCKER_ENV; re-run this script after editing .env)
  logs     docker logs -f $NAME
  control  docker {restart|stop|start} $NAME
  REST     http://localhost:$HTTP_PORT/api/v3/klines?symbol=OPZAUSDT&interval=1h&limit=24
  WS       ws://localhost:$HTTP_PORT/ws/opzausdt@kline_1m
  The container restarts with Docker; enable "Start Docker Desktop when you sign in" to survive reboots.
EOF

if [[ -n "$FAILED" ]]; then
  warn "backfill failed for:$FAILED"
  warn "retry with: docker exec $NAME node dist/scripts/backfill.js --symbol <SYMBOL> --from <ISO time>"
  exit 1
fi
