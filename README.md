# terra-kline-collector

Collects OPZA/LUNA swaps on Terra 2.0 (`phoenix-1`), builds 1‑minute OHLCV candles, stores them in MySQL and re‑publishes them **in Binance kline format**, so existing consumers can treat `OPZALUNA` like any Binance symbol.

Intervals: `1m` `3m` `5m` `15m` `1h` `4h` `1d` `1w`. Only 1m candles are stored; the others are rolled up from them (in SQL for REST, incrementally from the live 1m stream for WebSocket). Buckets are UTC‑aligned and weeks open Monday 00:00 UTC, as on Binance.

| Interface | Path | Binance equivalent |
|---|---|---|
| WebSocket (raw) | `ws://host:8080/ws/opzaluna@kline_<interval>` | `wss://stream.binance.com/ws/<sym>@kline_<interval>` |
| WebSocket (combined) | `ws://host:8080/stream?streams=opzaluna@kline_1m/opzaluna@kline_1h` | `/stream?streams=...` (`{stream,data}` wrapper) |
| REST | `GET /api/v3/klines?symbol=OPZALUNA&interval=<interval>&startTime&endTime&limit` | `/api/v3/klines` |
| REST | `GET /api/v3/ping`, `GET /api/v3/time` | same |
| Health | `GET /health` (200 ok / 503 degraded) | – |

For most consumers the only change is the base URL (`wss://stream.binance.com:9443` → `ws://<host>:8080`, `https://api.binance.com` → `http://<host>:8080`).

### Addresses per interval

On the machine running the collector (replace `localhost` with its IP from elsewhere). `limit` is up to 1000; the values below cover a convenient window.

| Interval | REST (open in a browser) | Window | WebSocket stream |
|---|---|---|---|
| 1m | http://localhost:8080/api/v3/klines?symbol=OPZALUNA&interval=1m&limit=60 | last hour | `ws://localhost:8080/ws/opzaluna@kline_1m` |
| 3m | http://localhost:8080/api/v3/klines?symbol=OPZALUNA&interval=3m&limit=480 | last 24 hours | `ws://localhost:8080/ws/opzaluna@kline_3m` |
| 5m | http://localhost:8080/api/v3/klines?symbol=OPZALUNA&interval=5m&limit=288 | last 24 hours | `ws://localhost:8080/ws/opzaluna@kline_5m` |
| 15m | http://localhost:8080/api/v3/klines?symbol=OPZALUNA&interval=15m&limit=96 | last 24 hours | `ws://localhost:8080/ws/opzaluna@kline_15m` |
| 1h | http://localhost:8080/api/v3/klines?symbol=OPZALUNA&interval=1h&limit=24 | last 24 hours | `ws://localhost:8080/ws/opzaluna@kline_1h` |
| 4h | http://localhost:8080/api/v3/klines?symbol=OPZALUNA&interval=4h&limit=42 | last 7 days | `ws://localhost:8080/ws/opzaluna@kline_4h` |
| 1d | http://localhost:8080/api/v3/klines?symbol=OPZALUNA&interval=1d&limit=30 | last 30 days | `ws://localhost:8080/ws/opzaluna@kline_1d` |
| 1w | http://localhost:8080/api/v3/klines?symbol=OPZALUNA&interval=1w&limit=12 | last 12 weeks | `ws://localhost:8080/ws/opzaluna@kline_1w` |

Add `&startTime=<ms>&endTime=<ms>` (epoch milliseconds) for a specific range. Browsers can't open `ws://` addresses directly; use e.g. `npx wscat -c ws://localhost:8080/ws/opzaluna@kline_1h`. Health: http://localhost:8080/health

## How it works

```
Tendermint RPC /websocket ──► Tx events (wasm._contract_address = pair, action = swap)
        │                     NewBlockHeader (height + block time)
        ▼
   parse swap ─► raw_swaps (INSERT IGNORE on tx_hash+msg_index → internal trade id)
        ▼
 LiveCandleBuilder ──► klines (upsert, is_final) ──► WS broadcast (x=false / x=true)
        ▲
 LCD {"pool":{}} every POLL_INTERVAL_MS ─► spot price: seeds the first candle, heartbeat x=false pushes
```

* **Price** = LUNA per OPZA. BUY (taker buy) = LUNA offered, OPZA returned; SELL = the reverse. `price = quote / base` using the executed `offer_amount` / `return_amount`, scaled by decimals.
* **Candles are bucketed by block time** (UTC, `floor(ms/60000)*60000`), not by arrival time, so live and rebuilt candles are identical.
* **Closing (x=true)**: a minute closes as soon as a swap from a later minute arrives (blocks arrive in order), or `CANDLE_CLOSE_GRACE_MS` (default 10s) after the minute ends to allow the minute's last block (~6s block time) to arrive. Final candles therefore arrive ~10s after the minute boundary rather than exactly on it.
* **Empty minutes** become `o=h=l=c=previous close`, volume 0, `n=0`, `f=L=-1` (Binance's convention). The pool spot price is used only when there is no trade history yet.
* **Disconnects**: exponential backoff with jitter, rotating to the next `RPC_URLS`/`RPC_WS_URLS` entry after 2 failures, and a silence watchdog (`WS_STALE_MS`). On every reconnect the collector `tx_search`es the block gap (`last processed height+1 … first live height-1`) and inserts the missed swaps. A failed backfill is retried every 30s while live processing continues.
* **Late swaps** (belonging to an already-closed minute) are stored and the affected candles are recomputed in MySQL from `raw_swaps`; they are not re-broadcast (Binance never re-emits a closed kline). Open higher-interval candles are reloaded from MySQL so their next update includes the correction.
* **Higher intervals** close (x=true) together with their last minute, so a 1h candle closes ~10s after the hour like the 1m one.
* **Restarts**: `last_height` is persisted in `collector_state`; on start, missed minutes are rebuilt, the current minute is replayed from `raw_swaps`, then the block gap is backfilled.
* **No floats**: all amounts are parsed from integer strings into `decimal.js` (80 significant digits); MySQL `DECIMAL` values are read back as strings. Output strings use `PRICE_PRECISION` / `QTY_PRECISION` decimals (default 8, like Binance) — raise `PRICE_PRECISION` if OPZA trades below 1e‑8 LUNA. The DB stores 18 decimals.

### Trade ids (`f` / `L`)
`raw_swaps.id` (auto-increment) is the trade id. Swaps found later by backfill get higher ids than swaps seen live, so in a backfilled minute `f` can exceed `L`. If your consumers rely on `f ≤ L`, rebuild that range from a clean `raw_swaps` with the backfill script.

## Configuration

Everything comes from `.env` (see `.env.example`). Required: `OPZA_ASSET`, `PAIR_CONTRACT`, `RPC_URLS`, `LCD_URLS`, `MYSQL_USER`, `MYSQL_PASSWORD`, `MYSQL_DATABASE`.

* `OPZA_ASSET` must be exactly what appears in the pair's swap events / pool info (CW20 `terra1…` address or a native/tokenfactory denom).
* The RPC node must index tx events (`tx_index` on) for the gap backfill and backfill script to work — most public RPCs do.
* `DEX` is informational: Astroport, Terraswap and White Whale all emit `offer_asset / ask_asset / offer_amount / return_amount` and answer `{"pool":{}}`.

## Database

`migrations/001_init.sql` creates `klines` (your schema), `raw_swaps` (unique `tx_hash, msg_index`) and `collector_state`. Migrations run automatically on start (tracked in `schema_migrations`), or with `npm run migrate`.

`source` column: `live` = built by the live builder, `rebuild` = recomputed from `raw_swaps` (startup, late swaps, backfill).

## Running

```bash
cp .env.example .env            # fill in contracts, decimals, endpoints, passwords
docker compose up -d --build    # MySQL 8 + collector
docker compose logs -f terra-kline-collector
```

To use an existing MySQL instead, drop the `mysql` service from `docker-compose.yml`, set `MYSQL_HOST`, and run `docker compose up -d --build terra-kline-collector`.

Without Docker:
```bash
npm ci && npm run build && npm start
```

## Backfill a date range

```bash
docker compose exec terra-kline-collector node dist/scripts/backfill.js \
  --from 2026-10-01T00:00:00Z --to 2026-10-02T00:00:00Z
# or by height
docker compose exec terra-kline-collector node dist/scripts/backfill.js --from-height 15000000 --to-height 15010000
```
Times are mapped to block heights by binary search over block times. Safe to run while the collector is live (dedupe + recompute). Candles are rebuilt from the start of the range up to the last closed minute. Public RPCs prune old blocks — use an archive node for old ranges.

## Verify

```bash
curl -s localhost:8080/health | jq
curl -s 'localhost:8080/api/v3/klines?symbol=OPZALUNA&interval=1m&limit=5' | jq -c '.[]'
npx wscat -c ws://localhost:8080/ws/opzaluna@kline_1m
docker compose exec mysql mysql -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE" \
  -e "SELECT open_time, open, high, low, close, volume, trades, is_final, source FROM klines ORDER BY open_time DESC LIMIT 5;"
```

## Tests

```bash
npm test     # decimal/price math, event parsing, aggregation, empty minutes, rollover, grace, Binance format
```
# terra-kline-collector
