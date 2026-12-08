#!/usr/bin/env bash
# Compare the OPZALUNA price on chain with the collector's latest 1m candle.
#
#   ./scripts/compare-price.sh [options]
#
# Chain price:  the pair's pool reserves (LCD smart query {"pool":{}}),
#               LUNA reserve / OPZA reserve = LUNA per OPZA.
# Collector:    the close of the latest 1m candle from GET /api/v3/klines.
#
# The candle closes at the last swap's price, which equals the pool ratio right after
# that swap; the two differ only when liquidity moved since, or when the collector lags.
#
# Settings come from .env: PAIR_CONTRACT, OPZA_ASSET, OPZA_DECIMALS, LCD_URLS, SYMBOL, HTTP_PORT.
#
# Options:
#   --env FILE          .env to use (default: <repo>/.env)
#   --url URL           collector base URL (default http://localhost:$HTTP_PORT)
#   --tolerance PCT     max allowed difference in percent (default 1)
#   -h, --help
#
# Exit status: 0 within tolerance, 1 difference above tolerance, 2 a price could not be read.
# Needs only bash, curl and awk.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$REPO_DIR/.env"
URL=""
TOLERANCE=1

usage() { sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --env) ENV_FILE="$2"; shift 2 ;;
    --url) URL="${2%/}"; shift 2 ;;
    --tolerance) TOLERANCE="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown option: $1 (see --help)" >&2; exit 2 ;;
  esac
done

die() { echo "error: $*" >&2; exit 2; }

[ -f "$ENV_FILE" ] || die "$ENV_FILE not found"

# Last value of KEY in the .env, quotes and trailing comments stripped.
env_get() {
  grep -E "^[[:space:]]*$1=" "$ENV_FILE" | tail -n1 | cut -d= -f2- \
    | sed -e 's/[[:space:]]#.*$//' -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/"
}

PAIR="$(env_get PAIR_CONTRACT)"
OPZA="$(env_get OPZA_ASSET)"
OPZA_DECIMALS="$(env_get OPZA_DECIMALS)"; OPZA_DECIMALS="${OPZA_DECIMALS:-6}"
LCD_URLS="$(env_get LCD_URLS)"
SYMBOL="$(env_get SYMBOL)"; SYMBOL="${SYMBOL:-OPZALUNA}"
HTTP_PORT="$(env_get HTTP_PORT)"; HTTP_PORT="${HTTP_PORT:-8080}"
URL="${URL:-http://localhost:$HTTP_PORT}"
LUNA_DECIMALS=6

[ -n "$PAIR" ] || die "PAIR_CONTRACT is not set in $ENV_FILE"
[ -n "$OPZA" ] || die "OPZA_ASSET is not set in $ENV_FILE"
[ -n "$LCD_URLS" ] || die "LCD_URLS is not set in $ENV_FILE"

# ---------- chain: pool reserves ----------
QUERY="$(printf '{"pool":{}}' | base64 | tr -d '\n')"
POOL=""; LCD_USED=""
IFS=',' read -r -a LCDS <<< "$LCD_URLS"
for lcd in "${LCDS[@]}"; do
  lcd="$(echo "${lcd%/}" | tr -d '[:space:]')"
  [ -n "$lcd" ] || continue
  if body="$(curl -fsS -m 10 "$lcd/cosmwasm/wasm/v1/contract/$PAIR/smart/$QUERY" 2>/dev/null)" \
     && [[ "$body" == *'"assets"'* ]]; then
    POOL="$body"; LCD_USED="$lcd"; break
  fi
  echo "warn: pool query failed on $lcd" >&2
done
[ -n "$POOL" ] || die "pool query failed on every LCD in LCD_URLS"

# Amount that follows a given asset id in the compact pool JSON.
reserve() {
  printf '%s' "$POOL" | tr -d '[:space:]' \
    | grep -oE "\"(contract_addr|denom)\":\"$1\"\}\},\"amount\":\"[0-9]+\"" \
    | grep -oE '[0-9]+"$' | tr -d '"'
}
OPZA_RAW="$(reserve "$OPZA")"
LUNA_RAW="$(reserve uluna)"
[ -n "$OPZA_RAW" ] && [ -n "$LUNA_RAW" ] || die "pool has no $OPZA / uluna reserves: $POOL"

CHAIN_PRICE="$(awk -v o="$OPZA_RAW" -v l="$LUNA_RAW" -v od="$OPZA_DECIMALS" -v ld="$LUNA_DECIMALS" \
  'BEGIN { if (o == 0) exit 1; printf "%.10f", (l / 10^ld) / (o / 10^od) }')" || die "OPZA reserve is zero"

# ---------- collector: latest 1m candle ----------
KLINES="$(curl -fsS -m 10 "$URL/api/v3/klines?symbol=$SYMBOL&interval=1m&limit=1" 2>&1)" \
  || die "collector at $URL did not answer ($KLINES)"
# [[openTime,"open","high","low","close","volume",closeTime,...]]
read -r OPEN_TIME CANDLE_CLOSE CLOSE_TIME < <(
  printf '%s' "$KLINES" | tr -d '[]"[:space:]' | awk -F, 'NF >= 7 { print $1, $5, $7 }'
) || true
[ -n "${CANDLE_CLOSE:-}" ] || die "no $SYMBOL 1m candle from $URL: $KLINES"

NOW_MS="$(( $(date +%s) * 1000 ))"
fmt_utc() { local s=$(( $1 / 1000 )); date -u -r "$s" '+%Y-%m-%d %H:%M:%S UTC' 2>/dev/null || date -u -d "@$s" '+%Y-%m-%d %H:%M:%S UTC'; }

# ---------- compare ----------
read -r DIFF_PCT WITHIN < <(awk -v c="$CHAIN_PRICE" -v k="$CANDLE_CLOSE" -v t="$TOLERANCE" 'BEGIN {
  d = (k - c) / c * 100; a = d < 0 ? -d : d
  printf "%+.4f %d\n", d, (a <= t) }')

echo "$SYMBOL  $(date -u '+%Y-%m-%d %H:%M:%S UTC')"
echo
printf '  chain     %-16s LUNA/OPZA   pool %s OPZA / %s LUNA  (%s)\n' "$CHAIN_PRICE" \
  "$(awk -v x="$OPZA_RAW" -v d="$OPZA_DECIMALS" 'BEGIN{printf "%.6f", x/10^d}')" \
  "$(awk -v x="$LUNA_RAW" -v d="$LUNA_DECIMALS" 'BEGIN{printf "%.6f", x/10^d}')" "$LCD_USED"
printf '  collector %-16s LUNA/OPZA   1m candle %s, %ss old  (%s)\n' "$CANDLE_CLOSE" \
  "$(fmt_utc "$OPEN_TIME")" "$(( (NOW_MS - OPEN_TIME) / 1000 ))" "$URL"
echo
if [ "$WITHIN" = 1 ]; then
  echo "  difference $DIFF_PCT%  OK (tolerance ${TOLERANCE}%)"
  exit 0
fi
echo "  difference $DIFF_PCT%  ABOVE tolerance ${TOLERANCE}%"
if [ "$CLOSE_TIME" -lt $(( NOW_MS - 180000 )) ]; then
  echo "  the latest candle is more than 3 minutes old: check the collector's /health"
else
  echo "  liquidity may have changed since the last swap, or the collector missed a swap"
fi
exit 1
