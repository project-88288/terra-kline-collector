import { EventEmitter } from 'node:events';
import type { Config, DerivedMarket } from '../config';
import type { Candle } from '../candles/aggregator';
import { buildDerivedCandles } from '../candles/derived';
import type { BinanceSource } from '../binance/source';
import type { Repo } from '../db/repo';
import type { Logger } from '../util/logger';
import { MINUTE_MS, floorMinute } from '../util/time';
import type { Collector } from './service';

/** Close derived minutes with the last quote price if the quote market has been silent this long. */
const QUOTE_STALE_MS = 2 * MINUTE_MS;

export interface DerivedHealth {
  currentCandleOpenTime: number | null;
  lastPrice: string | null;
}

/** Derived candles for [fromOpen, toOpenExclusive) from both markets' stored 1m candles. */
export async function deriveRange(baseRepo: Repo, quoteRepo: Repo, fromOpen: number, toOpenExclusive: number): Promise<Candle[]> {
  if (toOpenExclusive <= fromOpen) return [];
  return buildDerivedCandles(
    await baseRepo.candlesInRange(fromOpen, toOpenExclusive),
    await quoteRepo.candlesInRange(fromOpen, toOpenExclusive),
    fromOpen,
    toOpenExclusive,
    (await quoteRepo.candleBefore(fromOpen))?.close ?? null,
  );
}

/** Recompute and store closed minutes [fromOpen, toOpenExclusive) of a derived symbol; returns them. */
export async function rebuildDerivedRange(
  repo: Repo,
  baseRepo: Repo,
  quoteRepo: Repo,
  fromOpen: number,
  toOpenExclusive: number,
): Promise<Candle[]> {
  const candles = await deriveRange(baseRepo, quoteRepo, fromOpen, toOpenExclusive);
  for (const c of candles) c.isFinal = true;
  await repo.upsertCandles(candles);
  return candles;
}

/**
 * Live 1m candles for a symbol priced through two markets: the on-chain base
 * market (OPZALUNA) and the Binance quote market (LUNAUSDT), combined minute
 * by minute from what both have stored (see combineCandles). The open minute
 * is recomputed every second. A minute closes once both sources have moved
 * past it; if Binance is silent for QUOTE_STALE_MS the minute closes with the
 * last LUNA price, and is recomputed when Binance delivers it later.
 * Emits 'kline' (1m candles, in order), 'rebuilt', and 'minute' with the new
 * open minute whenever it moves on (after the closed minutes' 'kline' and
 * before the new minute's): the shared clock the other symbols' live streams
 * follow, so all of them roll over together (see MinuteGate).
 */
export class DerivedCollector extends EventEmitter {
  private current: number | null = null;
  private lastPrice: string | null = null;
  private queue: Promise<void> = Promise.resolve();
  private tickQueued = false;
  private timer: NodeJS.Timeout | null = null;
  private lastPushKey = '';
  private lastPushAt = 0;
  private rebuildPendingFrom: number | null = null;

  constructor(
    private readonly cfg: Config,
    readonly spec: DerivedMarket,
    private readonly repo: Repo,
    private readonly baseRepo: Repo,
    private readonly quoteRepo: Repo,
    private readonly base: Collector,
    private readonly quote: BinanceSource,
    private readonly log: Logger,
  ) {
    super();
  }

  async start(): Promise<void> {
    await this.enqueue(async () => {
      const nowOpen = floorMinute(Date.now() - this.cfg.closeGraceMs);
      const oldest = nowOpen - this.cfg.maxRebuildMinutes * MINUTE_MS;
      const latest = await this.repo.latestCandle();
      const from = Math.max(latest?.openTime ?? oldest, oldest);
      const candles = await rebuildDerivedRange(this.repo, this.baseRepo, this.quoteRepo, from, nowOpen);
      this.lastPrice = candles.at(-1)?.close.toString() ?? null;
      this.current = nowOpen;
      this.emit('minute', nowOpen);
      this.log.info({ from, to: nowOpen, candles: candles.length, lastPrice: this.lastPrice }, 'derived history rebuilt');
    });
    this.base.on('rebuilt', (from: number) => this.requestRebuild(from));
    // Binance minutes for an already closed derived minute (after a Binance outage)
    this.quote.on('kline', (c: Candle) => {
      if (this.current !== null && c.openTime < this.current) this.requestRebuild(c.openTime);
    });
    this.timer = setInterval(() => this.scheduleTick(), 1_000);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.enqueue(async () => {
      const live = await this.liveCandle();
      if (live) await this.repo.upsertCandle(live); // flush in-progress candle
    });
  }

  health(): DerivedHealth {
    return { currentCandleOpenTime: this.current, lastPrice: this.lastPrice };
  }

  /** Recompute closed minutes from `from` up to the open one, on the derived queue. */
  rebuild(from: number): Promise<void> {
    return this.enqueue(() => this.rebuildFrom(from));
  }

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const p = this.queue.then(fn).catch((err) => this.log.error({ err }, 'derived task failed'));
    this.queue = p;
    return p;
  }

  private scheduleTick(): void {
    if (this.tickQueued) return;
    this.tickQueued = true;
    void this.enqueue(async () => {
      this.tickQueued = false;
      await this.tick(Date.now());
    });
  }

  private async liveCandle(): Promise<Candle | null> {
    if (this.current === null) return null;
    const [c] = await deriveRange(this.baseRepo, this.quoteRepo, this.current, this.current + MINUTE_MS);
    if (c) c.isFinal = false;
    return c ?? null;
  }

  private async tick(now: number): Promise<void> {
    const baseOpen = this.base.builder.current?.openTime;
    if (this.current === null || baseOpen === undefined) return;
    const quoteOpen = Math.max(this.quote.currentOpen ?? 0, floorMinute(now - QUOTE_STALE_MS));
    const target = Math.min(baseOpen, quoteOpen);
    if (target > this.current) {
      // both sources are past these minutes (or the quote market is stale)
      const closed = await rebuildDerivedRange(this.repo, this.baseRepo, this.quoteRepo, this.current, target);
      for (const c of closed) this.emit('kline', c);
      this.current = target;
      this.emit('minute', target);
    }
    const live = await this.liveCandle();
    if (!live) return;
    this.lastPrice = live.close.toString();
    // push on change, plus a heartbeat like the 1m collector's
    const key = [live.openTime, live.high, live.low, live.close, live.volume, live.trades].join();
    if (key === this.lastPushKey && now - this.lastPushAt < this.cfg.pollIntervalMs) return;
    await this.repo.upsertCandle(live);
    this.emit('kline', live);
    this.lastPushKey = key;
    this.lastPushAt = now;
  }

  /** Coalesce rebuild requests (a Binance catch-up delivers many old minutes at once). */
  private requestRebuild(from: number): void {
    if (this.rebuildPendingFrom !== null) {
      this.rebuildPendingFrom = Math.min(this.rebuildPendingFrom, from);
      return;
    }
    this.rebuildPendingFrom = from;
    void this.enqueue(async () => {
      const start = this.rebuildPendingFrom!;
      this.rebuildPendingFrom = null;
      await this.rebuildFrom(start);
    });
  }

  private async rebuildFrom(from: number): Promise<void> {
    if (this.current === null) return;
    const start = floorMinute(from);
    if (start >= this.current) return; // still open: the next tick picks it up
    this.log.warn({ from: start, to: this.current }, 'source candles changed: rebuilding closed derived candles');
    await rebuildDerivedRange(this.repo, this.baseRepo, this.quoteRepo, start, this.current);
    this.lastPushKey = '';
    this.emit('rebuilt', start);
  }
}
