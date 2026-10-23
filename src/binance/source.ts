import { EventEmitter } from 'node:events';
import type { Config } from '../config';
import type { Candle, CandleSource } from '../candles/aggregator';
import type { Repo } from '../db/repo';
import { FailoverHttp } from '../terra/http';
import { Decimal } from '../util/decimal';
import type { Logger } from '../util/logger';
import { MINUTE_MS, floorMinute } from '../util/time';

/** GET /api/v3/klines row. */
export type BinanceKlineRow = [number, string, string, string, string, string, number, string, number, string, string, string];

/** A minute is final once Binance's close time is this far in the past. */
const FINAL_AFTER_MS = 2_000;
/** Binance's maximum `limit` for /api/v3/klines. */
const PAGE = 1000;

export function candleFromBinance(r: BinanceKlineRow, nowMs: number, source: CandleSource): Candle {
  return {
    openTime: r[0],
    closeTime: r[6],
    open: new Decimal(r[1]),
    high: new Decimal(r[2]),
    low: new Decimal(r[3]),
    close: new Decimal(r[4]),
    volume: new Decimal(r[5]),
    quoteVolume: new Decimal(r[7]),
    trades: r[8],
    takerBuyBase: new Decimal(r[9]),
    takerBuyQuote: new Decimal(r[10]),
    // the REST endpoint has no trade ids
    firstTradeId: -1,
    lastTradeId: -1,
    isFinal: nowMs >= r[6] + FINAL_AFTER_MS,
    source,
  };
}

export interface BinanceHealth {
  ok: boolean;
  endpoint: string;
  lastPollAt: number | null;
  lastError: string | null;
  currentCandleOpenTime: number | null;
  lastPrice: string | null;
}

/** Binance spot 1m klines for one symbol over REST, with endpoint failover. */
export class BinanceKlines {
  private readonly http: FailoverHttp;
  constructor(urls: string[], timeoutMs: number, log: Logger) {
    this.http = new FailoverHttp('binance', urls, timeoutMs, log);
  }

  get endpoint(): string {
    return this.http.current;
  }

  /** Up to 1000 1m klines with open time >= startTime (and <= endTime), ascending. */
  page(symbol: string, startTime: number, endTime?: number): Promise<BinanceKlineRow[]> {
    const end = endTime === undefined ? '' : `&endTime=${endTime}`;
    return this.http.request<BinanceKlineRow[]>(
      `/api/v3/klines?symbol=${symbol}&interval=1m&startTime=${startTime}${end}&limit=${PAGE}`,
    );
  }

  /** All 1m klines with open time in [fromOpen, toOpen], paging as needed. */
  async range(symbol: string, fromOpen: number, toOpen: number): Promise<BinanceKlineRow[]> {
    const out: BinanceKlineRow[] = [];
    for (let start = fromOpen; start <= toOpen; ) {
      const rows = await this.page(symbol, start, toOpen);
      out.push(...rows);
      if (rows.length < PAGE) break;
      start = rows[rows.length - 1][0] + MINUTE_MS;
    }
    return out;
  }
}

/**
 * Mirrors a Binance spot market (LUNAUSDT) into the klines table and
 * re-emits it, polling REST every POLL_INTERVAL_MS. Polling rather than the
 * kline WebSocket because Binance pushes nothing in minutes without trades,
 * and LUNAUSDT has many. Every poll fetches from the oldest minute not yet
 * final, so gaps after an outage are filled by the same request.
 * Emits 'kline' (1m candles, finals in order, then the open minute).
 */
export class BinanceSource extends EventEmitter {
  /** Open time of the oldest minute not stored as final yet. */
  currentOpen: number | null = null;
  private timer: NodeJS.Timeout | null = null;
  private polling = false;
  private lastPollAt: number | null = null;
  private lastError: string | null = null;
  private lastPrice: Decimal | null = null;

  constructor(
    private readonly cfg: Config,
    readonly symbol: string,
    private readonly repo: Repo,
    private readonly api: BinanceKlines,
    private readonly log: Logger,
  ) {
    super();
  }

  /** Fill history since the last stored candle (bounded by MAX_REBUILD_MINUTES), then poll. */
  async start(): Promise<void> {
    const now = Date.now();
    const oldest = floorMinute(now) - this.cfg.maxRebuildMinutes * MINUTE_MS;
    const latest = await this.repo.latestCandle();
    const from = Math.max(latest?.openTime ?? oldest, oldest);
    const rows = await this.api.range(this.symbol, from, floorMinute(now));
    const candles = rows.map((r) => candleFromBinance(r, now, 'rebuild'));
    await this.repo.upsertCandles(candles);
    this.advance(candles, from);
    this.lastPollAt = now; // the history fetch counts as the first poll for /health
    this.log.info(
      { from, candles: candles.length, currentOpen: this.currentOpen, lastPrice: this.lastPrice?.toString() },
      'binance history synced',
    );
    this.timer = setInterval(() => void this.poll(), this.cfg.pollIntervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  health(): BinanceHealth {
    return {
      ok: this.lastPollAt !== null && Date.now() - this.lastPollAt < 60_000,
      endpoint: this.api.endpoint,
      lastPollAt: this.lastPollAt,
      lastError: this.lastError,
      currentCandleOpenTime: this.currentOpen,
      lastPrice: this.lastPrice?.toString() ?? null,
    };
  }

  private advance(candles: Candle[], from: number): void {
    const open = candles.find((c) => !c.isFinal);
    const last = candles[candles.length - 1];
    this.currentOpen = open?.openTime ?? (last ? last.openTime + MINUTE_MS : (this.currentOpen ?? from));
    if (last) this.lastPrice = last.close;
  }

  private async poll(): Promise<void> {
    if (this.polling || this.currentOpen === null) return;
    this.polling = true;
    try {
      const now = Date.now();
      const rows = await this.api.page(this.symbol, this.currentOpen);
      const candles = rows.map((r) => candleFromBinance(r, now, 'live'));
      await this.repo.upsertCandles(candles);
      this.advance(candles, this.currentOpen);
      for (const c of candles) this.emit('kline', c);
      this.lastPollAt = now;
      this.lastError = null;
    } catch (err) {
      this.lastError = (err as Error).message;
      this.log.warn({ err: this.lastError }, 'binance poll failed');
    } finally {
      this.polling = false;
    }
  }
}
