#!/usr/bin/env bash
# Print the current OPZALUNA price on chain, read from the OPZA/LUNA pair's pool reserves.
#
#   ./scripts/chain-price.sh [options]
#
# Price = LUNA reserve / OPZA reserve = LUNA per OPZA (LCD smart query {"pool":{}}).
# Also shows OPZAUSDT, using Binance's spot LUNAUSDT price (skip with --no-usdt).
#
# Settings come from .env: PAIR_CONTRACT, OPZA_ASSET, OPZA_DECIMALS, LCD_URLS.
#
# Options:
#   --env FILE      .env to use (default: <repo>/.env)
#   --raw           print only the price (LUNA per OPZA), for use in other scripts
#   --no-usdt       do not query Binance for LUNAUSDT
#   -h, --help
#
# Exit status: 0 ok, 2 the price could not be read.
# Needs only bash, curl and awk.
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$REPO_DIR/.env"
RAW=0
USDT=1

usage() { sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --env) ENV_FILE="$2"; shift 2 ;;
    --raw) RAW=1; shift ;;
    --no-usdt) USDT=0; shift ;;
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
LUNA_DECIMALS=6

[ -n "$PAIR" ] || die "PAIR_CONTRACT is not set in $ENV_FILE"
[ -n "$OPZA" ] || die "OPZA_ASSET is not set in $ENV_FILE"
[ -n "$LCD_URLS" ] || die "LCD_URLS is not set in $ENV_FILE"

# ---------- pool reserves, trying each LCD in turn ----------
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

# Amount that follows a given asset id in the pool JSON.
reserve() {
  printf '%s' "$POOL" | tr -d '[:space:]' \
    | grep -oE "\"(contract_addr|denom)\":\"$1\"\}\},\"amount\":\"[0-9]+\"" \
    | grep -oE '[0-9]+"$' | tr -d '"'
}
OPZA_RAW="$(reserve "$OPZA")"
LUNA_RAW="$(reserve uluna)"
[ -n "$OPZA_RAW" ] && [ -n "$LUNA_RAW" ] || die "pool has no $OPZA / uluna reserves: $POOL"

PRICE="$(awk -v o="$OPZA_RAW" -v l="$LUNA_RAW" -v od="$OPZA_DECIMALS" -v ld="$LUNA_DECIMALS" \
  'BEGIN { if (o == 0) exit 1; printf "%.10f", (l / 10^ld) / (o / 10^od) }')" || die "OPZA reserve is zero"

if [ "$RAW" = 1 ]; then
  echo "$PRICE"
  exit 0
fi

OPZA_AMT="$(awk -v x="$OPZA_RAW" -v d="$OPZA_DECIMALS" 'BEGIN { printf "%.6f", x / 10^d }')"
LUNA_AMT="$(awk -v x="$LUNA_RAW" -v d="$LUNA_DECIMALS" 'BEGIN { printf "%.6f", x / 10^d }')"
INVERSE="$(awk -v p="$PRICE" 'BEGIN { printf "%.2f", 1 / p }')"

echo "OPZALUNA on chain  $(date -u '+%Y-%m-%d %H:%M:%S UTC')"
echo
printf '  price     %s LUNA per OPZA  (%s OPZA per LUNA)\n' "$PRICE" "$INVERSE"
printf '  pool      %s OPZA / %s LUNA\n' "$OPZA_AMT" "$LUNA_AMT"

if [ "$USDT" = 1 ]; then
  if ticker="$(curl -fsS -m 10 'https://api.binance.com/api/v3/ticker/price?symbol=LUNAUSDT' 2>/dev/null)" \
     && LUNAUSDT="$(printf '%s' "$ticker" | grep -oE '"price":"[0-9.]+"' | grep -oE '[0-9.]+')" \
     && [ -n "$LUNAUSDT" ]; then
    printf '  OPZAUSDT  %s USDT per OPZA  (LUNAUSDT %s from Binance)\n' \
      "$(awk -v p="$PRICE" -v u="$LUNAUSDT" 'BEGIN { printf "%.12f", p * u }')" "$LUNAUSDT"
  else
    echo "  OPZAUSDT  unavailable (Binance LUNAUSDT query failed)"
  fi
fi

echo
echo "  pair $PAIR"
echo "  via  $LCD_USED"
