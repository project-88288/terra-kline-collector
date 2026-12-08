# terra-kline-collector

## Quick install

```bash
git clone <repo-url> terra-kline-collector
cd terra-kline-collector
bash install.sh
```

Detects Docker Compose automatically; falls back to bare-metal Node.js + a local MySQL container. Handles `.env` setup, build, migrations, and startup in one step. Use `--yes` to skip all prompts.

With an existing MySQL server, use [`scripts/install-linux.sh`](scripts/install-linux.sh) (Linux, systemd service — see [Linux service](#linux-service-no-docker-existing-mysql)) or [`scripts/install-mac.sh`](scripts/install-mac.sh) (macOS, Docker container — see [macOS Docker](#macos-docker-existing-mysql)). Both take their settings from `.env`, migrate, and backfill 100 days of LUNAUSDT and OPZALUNA before starting:

```bash
cp .env.example .env               # set MYSQL_HOST, credentials, contracts, endpoints
sudo ./scripts/install-linux.sh    # Linux
./scripts/install-mac.sh           # macOS
```

Three installers, pick by where MySQL lives and how you want it to run:

| Script | Use when | Does |
|---|---|---|
| [`install.sh`](install.sh) | trying it out, or Docker on the host | interactive; Docker Compose, or Node.js + a local MySQL container; build, migrate, start |
| [`scripts/install-linux.sh`](scripts/install-linux.sh) | a Linux server with an existing MySQL | `sudo`; installs Node.js 20, migrates, backfills 100 days of LUNAUSDT and OPZALUNA, runs as a systemd service — see [Linux service](#linux-service-no-docker-existing-mysql) |
| [`scripts/install-mac.sh`](scripts/install-mac.sh) | a Mac with Docker Desktop and an existing MySQL | builds the Docker image, migrates, backfills 100 days of LUNAUSDT and OPZALUNA, runs the collector container — see [macOS Docker](#macos-docker-existing-mysql) |

---

Collects OPZA/LUNA swaps on Terra 2.0 (`phoenix-1`), builds 1‑minute OHLCV candles, stores them in MySQL and re‑publishes them **in Binance kline format**, so existing consumers can treat `OPZALUNA` like any Binance symbol.

Symbols:

| Symbol | Price | Source |
|---|---|---|
| `OPZALUNA` | LUNA per OPZA | always from chain: OPZA/LUNA pair swaps |
| `LUNAUSDT` | USDT per LUNA | always from Binance: spot `LUNAUSDT` 1m klines |
| `OPZAUSDT` | USDT per OPZA | always derived: `OPZALUNA` × `LUNAUSDT`, see [OPZAUSDT](#opzausdt-derived) |

Intervals: `1m` `3m` `5m` `15m` `1h` `4h` `1d` `1w`. Only 1m candles are stored; the others are rolled up from them (in SQL for REST, incrementally from the live 1m stream for WebSocket). Buckets are UTC‑aligned and weeks open Monday 00:00 UTC, as on Binance. All three symbols close a candle and open the next one at the same moment, in every interval, about 10s after the boundary (see [Live rollover](#live-rollover-all-three-symbols-together)).

| Interface | Path | Binance equivalent |
|---|---|---|
| WebSocket (raw) | `ws://host:8080/ws/<symbol>@kline_<interval>` (symbol in lower case) | `wss://stream.binance.com/ws/<sym>@kline_<interval>` |
| WebSocket (combined) | `ws://host:8080/stream?streams=opzaluna@kline_1m/opzausdt@kline_1h` | `/stream?streams=...` (`{stream,data}` wrapper) |
| REST | `GET /api/v3/klines?symbol=<SYMBOL>&interval=<interval>&startTime&endTime&limit` | `/api/v3/klines` |
| REST | `GET /api/v3/ping`, `GET /api/v3/time` | same |
| Health | `GET /health` (200 ok / 503 degraded) | – |

For most consumers the only change is the base URL (`wss://stream.binance.com:9443` → `ws://<host>:8080`, `https://api.binance.com` → `http://<host>:8080`).

### Addresses per interval

On the machine running the collector (replace `localhost` with its IP from elsewhere). `limit` is up to 1000; the values below cover a convenient window.

#### OPZALUNA (chain)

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

#### OPZAUSDT (derived)

| Interval | REST (open in a browser) | Window | WebSocket stream |
|---|---|---|---|
| 1m | http://localhost:8080/api/v3/klines?symbol=OPZAUSDT&interval=1m&limit=60 | last hour | `ws://localhost:8080/ws/opzausdt@kline_1m` |
| 3m | http://localhost:8080/api/v3/klines?symbol=OPZAUSDT&interval=3m&limit=480 | last 24 hours | `ws://localhost:8080/ws/opzausdt@kline_3m` |
| 5m | http://localhost:8080/api/v3/klines?symbol=OPZAUSDT&interval=5m&limit=288 | last 24 hours | `ws://localhost:8080/ws/opzausdt@kline_5m` |
| 15m | http://localhost:8080/api/v3/klines?symbol=OPZAUSDT&interval=15m&limit=96 | last 24 hours | `ws://localhost:8080/ws/opzausdt@kline_15m` |
| 1h | http://localhost:8080/api/v3/klines?symbol=OPZAUSDT&interval=1h&limit=24 | last 24 hours | `ws://localhost:8080/ws/opzausdt@kline_1h` |
| 4h | http://localhost:8080/api/v3/klines?symbol=OPZAUSDT&interval=4h&limit=42 | last 7 days | `ws://localhost:8080/ws/opzausdt@kline_4h` |
| 1d | http://localhost:8080/api/v3/klines?symbol=OPZAUSDT&interval=1d&limit=30 | last 30 days | `ws://localhost:8080/ws/opzausdt@kline_1d` |
| 1w | http://localhost:8080/api/v3/klines?symbol=OPZAUSDT&interval=1w&limit=12 | last 12 weeks | `ws://localhost:8080/ws/opzausdt@kline_1w` |

#### LUNAUSDT (Binance)

| Interval | REST (open in a browser) | Window | WebSocket stream |
|---|---|---|---|
| 1m | http://localhost:8080/api/v3/klines?symbol=LUNAUSDT&interval=1m&limit=60 | last hour | `ws://localhost:8080/ws/lunausdt@kline_1m` |
| 3m | http://localhost:8080/api/v3/klines?symbol=LUNAUSDT&interval=3m&limit=480 | last 24 hours | `ws://localhost:8080/ws/lunausdt@kline_3m` |
| 5m | http://localhost:8080/api/v3/klines?symbol=LUNAUSDT&interval=5m&limit=288 | last 24 hours | `ws://localhost:8080/ws/lunausdt@kline_5m` |
| 15m | http://localhost:8080/api/v3/klines?symbol=LUNAUSDT&interval=15m&limit=96 | last 24 hours | `ws://localhost:8080/ws/lunausdt@kline_15m` |
| 1h | http://localhost:8080/api/v3/klines?symbol=LUNAUSDT&interval=1h&limit=24 | last 24 hours | `ws://localhost:8080/ws/lunausdt@kline_1h` |
| 4h | http://localhost:8080/api/v3/klines?symbol=LUNAUSDT&interval=4h&limit=42 | last 7 days | `ws://localhost:8080/ws/lunausdt@kline_4h` |
| 1d | http://localhost:8080/api/v3/klines?symbol=LUNAUSDT&interval=1d&limit=30 | last 30 days | `ws://localhost:8080/ws/lunausdt@kline_1d` |
| 1w | http://localhost:8080/api/v3/klines?symbol=LUNAUSDT&interval=1w&limit=12 | last 12 weeks | `ws://localhost:8080/ws/lunausdt@kline_1w` |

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
* **Closing (x=true)**: a minute closes as soon as a swap from a later minute arrives (blocks arrive in order), or `CANDLE_CLOSE_GRACE_MS` (default 10s) after the minute ends to allow the minute's last block (~6s block time) to arrive. Final candles therefore arrive ~10s after the minute boundary rather than exactly on it, and the next minute's candle (x=false, at the previous close) is sent right after.
* **Empty minutes** become `o=h=l=c=previous close`, volume 0, `n=0`, `f=L=-1` (Binance's convention). The pool spot price is used only when there is no trade history yet.
* **Disconnects**: exponential backoff with jitter, rotating to the next `RPC_URLS`/`RPC_WS_URLS` entry after 2 failures, and a silence watchdog (`WS_STALE_MS`). On every reconnect the collector `tx_search`es the block gap (`last processed height+1 … first live height-1`) and inserts the missed swaps. The scan runs in the background, so minutes keep closing every minute while it runs; when it finishes, the affected closed minutes are rebuilt and the open minute is replayed in chain order. A failed backfill is retried every 30s while live processing continues.
* **Stalls**: a live swap waits at most 2s for its block time (it then uses its arrival time), and a failed candle write is still broadcast and retried on the next write or tick (`unsavedCandles` in `/health`), so a slow RPC or a MySQL hiccup neither freezes the stream nor leaves a gap in REST.
* **Late swaps** (belonging to an already-closed minute) are stored and the affected candles are recomputed in MySQL from `raw_swaps`; they are not re-broadcast (Binance never re-emits a closed kline). Open higher-interval candles are reloaded from MySQL so their next update includes the correction.
* **Higher intervals** close (x=true) together with their last minute, so a 1h candle closes ~10s after the hour like the 1m one.
* **Restarts**: `last_height` is persisted in `collector_state`; on start, missed minutes are rebuilt, the current minute is replayed from `raw_swaps`, then the block gap is backfilled.
* **No floats**: all amounts are parsed from integer strings into `decimal.js` (80 significant digits); MySQL `DECIMAL` values are read back as strings. Output strings use `PRICE_PRECISION` / `QTY_PRECISION` decimals (default 8, like Binance) — raise `PRICE_PRECISION` if OPZA trades below 1e‑8 LUNA. The DB stores 18 decimals.

### LUNAUSDT (Binance)

Binance spot `LUNAUSDT` 1m klines are copied as they are (`GET /api/v3/klines`, polled every `POLL_INTERVAL_MS`; `BINANCE_REST_URLS` lists the endpoints, with failover). REST polling rather than Binance's kline WebSocket, because Binance pushes nothing in minutes without trades. Each poll asks from the oldest minute not yet final, so the minutes missed during an outage are filled by the next successful poll. A minute is final 2s after Binance's close time. On start, history since the last stored candle (at most `MAX_REBUILD_MINUTES`) is fetched. Binance REST rows carry no trade ids, so `f`/`L` are `-1`. The stream rolls over with the other two symbols, so a new minute shows ~10s after the boundary rather than when Binance opens it (see [Live rollover](#live-rollover-all-three-symbols-together)).

### OPZAUSDT (derived)

`OPZAUSDT` is computed minute by minute from the stored `OPZALUNA` and `LUNAUSDT` candles:

* **OHLC are multiplied component‑wise** (`o = o₁·o₂`, `h = h₁·h₂`, `l = l₁·l₂`, `c = c₁·c₂`, as in TradingView symbol math), so high/low bound the cross price rather than trace it tick by tick;
* volume (`v`, `V`), trade count and trade ids are OPZALUNA's; quote volumes (`q`, `Q`) are its LUNA amounts converted at the minute's LUNAUSDT VWAP (its close when LUNA did not trade on Binance);
* a minute closes when both sources have closed it (≈10s after the minute, with the chain's grace period). If Binance has been silent for 2 minutes, minutes close with the last LUNA price and are recomputed when Binance delivers them; late OPZA swaps recompute it the same way;
* output uses `DERIVED_PRICE_PRECISION` decimals (default 12), since OPZA trades around 1e‑5 USDT.

### Live rollover (all three symbols together)

The three symbols close a minute (`x=true`) and open the next one at the same moment, in every interval (`1m` … `1w`), on the WebSocket streams and on REST. `OPZAUSDT`'s open minute is the shared clock: it moves on only once `OPZALUNA` (after `CANDLE_CLOSE_GRACE_MS`) and `LUNAUSDT` (2s after Binance's close, at the next poll) have both closed the minute, so about 10s after the boundary. Until then:

* a source that is ahead keeps its candle of the open minute at `x=false`, even when it has closed it already, and its next minute is held back ([`MinuteGate`](src/candles/gate.ts)). When the clock moves on, each symbol sends its closed minute (`x=true`) and then the new one (`x=false`, starting at the previous close);
* REST leaves out later minutes and shows every candle that reaches the open minute as not final.

So `LUNAUSDT`'s new candle shows ~10s later than on Binance. A source that is behind (Binance silent for 2 minutes) is not waited for; its minutes are sent as they arrive.

### Trade ids (`f` / `L`)
`raw_swaps.id` (auto-increment) is the trade id. Swaps found later by backfill get higher ids than swaps seen live, so in a backfilled minute `f` can exceed `L`. If your consumers rely on `f ≤ L`, rebuild that range from a clean `raw_swaps` with the backfill script.

## Configuration

Everything comes from `.env` (see `.env.example`). Required: `OPZA_ASSET`, `PAIR_CONTRACT`, `RPC_URLS`, `LCD_URLS`, `MYSQL_USER`, `MYSQL_PASSWORD`, `MYSQL_DATABASE`.

* `OPZA_ASSET` must be exactly what appears in the pair's swap events / pool info (CW20 `terra1…` address or a native/tokenfactory denom).
* The RPC node must index tx events (`tx_index` on) for the gap backfill and backfill script to work — most public RPCs do.
* `BINANCE_REST_URLS` (default `https://api.binance.com,https://data-api.binance.vision`) and `DERIVED_PRICE_PRECISION` configure `LUNAUSDT` / `OPZAUSDT`. Binance must be reachable from the collector (api.binance.com is geo-blocked in some regions, e.g. the US).
* `DEX` is informational: Astroport, Terraswap and White Whale all emit `offer_asset / ask_asset / offer_amount / return_amount` and answer `{"pool":{}}`.

## Database

`migrations/001_init.sql` creates `klines` (your schema), `raw_swaps` (unique `tx_hash, msg_index`) and `collector_state`. Migrations run automatically on start (tracked in `schema_migrations`), or with `npm run migrate` (`./scripts/migrate.sh` builds first, then migrates; `--no-build` skips the build).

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

or `./scripts/start.sh`, which does the same (`npm ci` only if `node_modules` is missing).

To update after `git pull`, rebuild before running anything: `dist/` is not in git, so the `npm run` scripts (`start`, `migrate`, `backfill`, `align`) run the last build. A script added since then fails with `Cannot find module '.../dist/scripts/….js'`.

```bash
git pull
npm ci                          # if dependencies changed
npm run build
npm run migrate
# then restart the collector (or the systemd service) so it runs the new build
```

Or let a script build first. Each runs `npm ci` if `node_modules` is missing, then `npm run build`, then its command; `--no-build` skips the build, `--help` shows the options:

| Script | Runs | Example |
|---|---|---|
| [`scripts/start.sh`](scripts/start.sh) | the collector in the foreground (`dist/index.js`; migrations run on start), like `npm run build && npm start` | `./scripts/start.sh` |
| [`scripts/migrate.sh`](scripts/migrate.sh) | the migrations (`dist/db/migrate.js`) | `./scripts/migrate.sh` |
| [`scripts/backfill.sh`](scripts/backfill.sh) | the [backfill](#backfill-a-date-range), passing every argument through | `./scripts/backfill.sh --from 2026-12-01T00:00:00Z` |
| [`scripts/align.sh`](scripts/align.sh) | the [aligner](#alignment-all-three-symbols-every-interval), passing every argument through | `./scripts/align.sh --check` |

```bash
git pull
./scripts/migrate.sh
# then restart the collector (or the systemd service) so it runs the new build
```

With Docker, `docker compose up -d --build` rebuilds the image. The `*:dev` scripts (`npm run align:dev`, `npm run backfill:dev`) run the TypeScript source with `tsx` and need no build.

### Linux service (no Docker, existing MySQL)

```bash
cp .env.example .env            # set MYSQL_HOST to your server (not "mysql"), credentials, contracts, endpoints
sudo ./scripts/install-linux.sh
```

Installs Node.js 20 if needed, copies and builds the project into `/opt/terra-kline-collector` (with `.env`, mode 600), runs the migrations, backfills 100 days of `LUNAUSDT` from Binance and then 100 days of `OPZALUNA` from chain (both recompute `OPZAUSDT`), and installs, enables and starts the `terra-kline-collector` systemd service (`journalctl -u terra-kline-collector -f`). Options: `--luna-days N`, `--opza-days N`, `--skip-backfill`, `--env FILE`, `--install-dir DIR`, and `--create-db` to create the database and user with `MYSQL_ROOT_USER` / `MYSQL_ROOT_PASSWORD` from `.env`. 100 days of chain history is ~1.4M blocks: it takes a while and needs an RPC that still serves those blocks. Re-run the script to update; it stops the service, rebuilds, migrates, backfills (deduplicated) and restarts.

### macOS Docker (existing MySQL)

```bash
cp .env.example .env            # set MYSQL_HOST, credentials, contracts, endpoints
./scripts/install-mac.sh
```

Needs Docker Desktop (started for you if it is not running) or colima. Builds the `terra-kline-collector:latest` image, runs the migrations and then backfills 100 days of `LUNAUSDT` from Binance and 100 days of `OPZALUNA` from chain in one-off containers (both recompute `OPZAUSDT`), and finally runs the `terra-kline-collector` container with `--restart unless-stopped` on `HTTP_PORT` (`docker logs -f terra-kline-collector`). `MYSQL_HOST` is translated for the container: `localhost`/`127.0.0.1` becomes `host.docker.internal` (MySQL on the Mac), and the name of a running container or compose service (such as `mysql`) makes the collector join that container's network. Options: `--luna-days N`, `--opza-days N`, `--skip-backfill`, `--env FILE`, `--name NAME`, `--image TAG`, `--network NET`, and `--create-db` to create the database and user with `MYSQL_ROOT_USER` / `MYSQL_ROOT_PASSWORD` from `.env`. Re-run the script after changing `.env` or the code: it rebuilds, migrates, backfills (deduplicated) and replaces the container.

## Backfill a date range

```bash
docker compose exec terra-kline-collector node dist/scripts/backfill.js \
  --from 2026-10-01T00:00:00Z --to 2026-10-02T00:00:00Z
# or by height
docker compose exec terra-kline-collector node dist/scripts/backfill.js --from-height 15000000 --to-height 15010000
# LUNAUSDT from Binance (time range only; default --symbol is OPZALUNA)
docker compose exec terra-kline-collector node dist/scripts/backfill.js --symbol LUNAUSDT --from 2026-10-01T00:00:00Z
# older OPZALUNA history: scan with an archive node instead of RPC_URLS / LCD_URLS
docker compose exec terra-kline-collector node dist/scripts/backfill.js --from 2026-01-01T00:00:00Z \
  --rpc-urls https://archive-rpc.example --lcd-urls https://archive-lcd.example
```
Without Docker (after `npm run build`):

```bash
# Backfill by time (ISO date or epoch milliseconds), up to now
npm run backfill -- --from 2026-12-01T00:00:00Z

# A bounded time range
npm run backfill -- --from 2026-12-01T00:00:00Z --to 2026-12-08T00:00:00Z

# By block height (only works for the OPZALUNA pair)
npm run backfill -- --from-height 12000000 --to-height 12050000
```

`./scripts/backfill.sh` builds first (`npm ci` if `node_modules` is missing, then `npm run build`) and then runs the backfill, passing every argument through, e.g. `./scripts/backfill.sh --from 2026-12-01T00:00:00Z`. Add `--no-build` to skip the build.

Every backfill also recomputes `OPZAUSDT` over the range (`--symbol OPZAUSDT` does only that). Restart the collector afterwards if the backfill changed minutes it had already seen live. For OPZAUSDT history older than `MAX_REBUILD_MINUTES`, backfill `LUNAUSDT` over the same range as `OPZALUNA`.
Times are mapped to block heights by binary search over block times. Safe to run while the collector is live (dedupe + recompute). Candles are rebuilt from the start of the range up to the last closed minute. Public RPCs prune old blocks — use an archive node for old ranges.

The OPZALUNA scan runs only on the `RPC_URLS` endpoints that answer a block-range `tx_search`; the others are logged and left out (publicnode refuses range queries, and its backends disagree on how much history they keep). If the range starts before the oldest block that endpoint serves, the backfill starts at that block and warns (`RPC does not serve blocks that old`); pass `--rpc-urls` with an archive node to go further back. When no candle precedes the range, the opening price is read from the pool reserves (`LCD_URLS`) at the block before the first swap in the range, so the quiet minutes up to that swap are filled; if the LCD has pruned that state, it warns and candles start at the first swap.

### Backfill flow

Candles are backfilled in two places: by the backfill script ([`src/scripts/backfill.ts`](src/scripts/backfill.ts)) when you run it, and by the live collector ([`src/collector/service.ts`](src/collector/service.ts)) on its own after a restart or reconnect. In both, swaps are de-duplicated on `(tx_hash, msg_index)` and candles are rebuilt from `raw_swaps` and upserted, never patched.

**Backfill script**

```
backfill.js [--symbol S] --from <iso|ms> [--to <iso|ms>]  |  --from-height N [--to-height M]
        │
        ▼
 validate symbol ∈ {OPZALUNA, LUNAUSDT, OPZAUSDT}, run migrations
 rebuildTo = floorMinute(now − CANDLE_CLOSE_GRACE_MS)    exclusive end, never the live minute
        │
        ├── OPZALUNA ─► keep the RPC_URLS (or --rpc-urls) that answer a range tx_search
        │               heights given? no  → binary search block times for from/to;
        │               │                    start older than the node's oldest block
        │               │                    → start there and warn
        │               │              yes → to = latest height if omitted
        │               ├─ scanSwaps: tx_search on the pair in 10k-block chunks,
        │               │    skip failed txs, parse swaps, sort by (height, msg_index)
        │               ├─ insert into raw_swaps (duplicates ignored)
        │               ├─ no candle before the range? → opening price = pool reserves (LCD)
        │               │    at the block before the first swap in the range
        │               └─ rebuildRange(from, rebuildTo): previous close + swaps → upsert candles
        │
        ├── LUNAUSDT ─► Binance 1m klines for [from, rebuildTo) → upsert candles
        │
        ├── OPZAUSDT ─► (nothing extra)
        │
        ▼  always
 recompute OPZAUSDT = OPZALUNA × LUNAUSDT over [from, rebuildTo)
```

**Live collector (gap backfill)**

```
start
 ├─ rebuild candles from latest stored candle (at most MAX_REBUILD_MINUTES back) to now
 ├─ open the current minute, replay its stored swaps
 └─ connect WebSocket ── on every (re)connect: gap check pending
        │
        ▼  first block or tx event after the (re)connect
 gap = last processed height + 1 … first live height − 1
   larger than MAX_GAP_BLOCKS? → keep only the newest MAX_GAP_BLOCKS
                                 (run the backfill script for the rest)
        │
        ▼  in the background, so minutes keep closing
 scanSwaps(gap)
   ├─ failed → queued for retry every 30s from the tick loop
   └─ ok     → on the collector queue:
                 close any minutes that are due
                 insert swaps (duplicates ignored)
                 swaps before the open minute → rebuild those closed minutes,
                                                carry the new close into the open candle
                 swaps in the open minute     → replay the open minute from raw_swaps
                 swaps after the open minute  → apply as live trades
```

## Alignment (all three symbols, every interval)

Every interval is rolled up from 1m candles, so `OPZALUNA`, `LUNAUSDT` and `OPZAUSDT` line up in every timeframe (`1m` … `1w`), with the same candles built from the same minutes, only if each symbol has a 1m candle for every closed minute. A missing minute shifts the open of its 3m…1w candle, keeps that candle from being marked final, or drops the bucket altogether, and the gap differs from one symbol to another. Minutes go missing when Binance reports nothing (maintenance), a chain write fails, or downtime runs past `MAX_REBUILD_MINUTES` / `MAX_GAP_BLOCKS`. `OPZAUSDT` also skips every minute `OPZALUNA` lacks.

This section is about stored history. For the live candles, which also roll over at the same moment in all three symbols, see [Live rollover](#live-rollover-all-three-symbols-together).

The aligner ([`src/collector/align.ts`](src/collector/align.ts)) finds the missing minutes of each symbol and fills them from that symbol's own source:

| Symbol | Missing minute is filled by |
|---|---|
| `LUNAUSDT` | fetching it from Binance again; if Binance has no row, a flat candle at the previous close (volume 0, `source = 'align'`) |
| `OPZALUNA` | rebuilding it from `raw_swaps` (flat at the previous close when there was no swap) |
| `OPZAUSDT` | recomputing it, plus every minute repaired above |

Minutes before a symbol's first known price can't be filled; run the backfill script for those.

**Live:** every `ALIGN_INTERVAL_MS` (default 5 min, `0` disables), the collector checks the last `ALIGN_WINDOW_MINUTES` (default 1440) of minutes that every source has closed, starting no earlier than the first minute both `OPZALUNA` and `LUNAUSDT` have. Repairs run on each collector's own queue and refresh the live 3m…1w candles. The check is skipped while a chain gap backfill is pending.

**Script**, for the whole history or a range (after `npm run build`; in Docker: `docker compose exec terra-kline-collector node dist/scripts/align.js …`):

```bash
npm run align -- --check                       # report only: exit 0 aligned, 2 not
npm run align                                  # repair the whole common history
npm run align -- --from 2026-10-01T00:00:00Z --to 2026-11-01T00:00:00Z
```

`./scripts/align.sh` builds first (`npm ci` if `node_modules` is missing, then `npm run build`) and then runs the aligner, passing every argument through, e.g. `./scripts/align.sh --check`. Add `--no-build` to skip the build.

It prints the first candle of each symbol, the missing minutes before and after the repair, the number of candles per interval that still miss a minute, and the first gaps. It exits 1 if minutes are still missing after a repair. It is safe to run while the collector is live. If `npm run align` reports `Cannot find module '.../dist/scripts/align.js'`, the build predates the script: run `npm run build` first (or use `npm run align:dev`).

## Verify

```bash
curl -s localhost:8080/health | jq
curl -s 'localhost:8080/api/v3/klines?symbol=OPZALUNA&interval=1m&limit=5' | jq -c '.[]'
npx wscat -c ws://localhost:8080/ws/opzaluna@kline_1m
docker compose exec mysql mysql -u"$MYSQL_USER" -p"$MYSQL_PASSWORD" "$MYSQL_DATABASE" \
  -e "SELECT open_time, open, high, low, close, volume, trades, is_final, source FROM klines ORDER BY open_time DESC LIMIT 5;"
```

### Chain price

Two scripts read the OPZA/LUNA pool on chain directly, independent of the collector. Both take `PAIR_CONTRACT`, `OPZA_ASSET`, `OPZA_DECIMALS` and `LCD_URLS` from `.env` (`--env FILE` for another), try each LCD in turn, and need only bash, curl and awk.

[`scripts/chain-price.sh`](scripts/chain-price.sh) prints the current price from the pool reserves (LUNA reserve ÷ OPZA reserve), the reserves, and OPZAUSDT using Binance's spot LUNAUSDT:

```bash
./scripts/chain-price.sh             # price, reserves, OPZAUSDT
./scripts/chain-price.sh --raw       # only the price in LUNA per OPZA, e.g. 0.0004028096
./scripts/chain-price.sh --no-usdt   # skip the Binance lookup
```

[`scripts/compare-price.sh`](scripts/compare-price.sh) checks the collector's latest `OPZALUNA` 1m close against that price:

```bash
./scripts/compare-price.sh                                # collector at localhost:$HTTP_PORT
./scripts/compare-price.sh --url http://<host>:8080       # collector elsewhere
./scripts/compare-price.sh --tolerance 0.5                # allowed difference in % (default 1)
```

It exits 0 within tolerance, 1 above it, and 2 if either price can't be read, so it can run from cron or a monitor. The candle closes at the last swap's price, which equals the pool ratio right after that swap: a difference means liquidity was added or removed since, or the collector is behind (the script says which when the latest candle is over 3 minutes old).

## Tests

```bash
npm test     # decimal/price math, event parsing, aggregation, empty minutes, rollover, grace, Binance format, intervals, Binance klines, OPZAUSDT derivation, alignment
```
