import { EventEmitter } from 'node:events';
import type { Config, Market } from '../config';
import type { Candle } from '../candles/aggregator';
import { LiveCandleBuilder } from '../candles/builder';
import type { Repo } from '../db/repo';
import type { LcdClient } from '../terra/lcd';
import type { RpcClient } from '../terra/rpc';
import { TendermintWs } from '../terra/ws';
import { parseSwaps } from '../terra/events';
import type { AbciEvent, Swap } from '../terra/types';
import type { Decimal } from '../util/decimal';
import type { Logger } from '../util/logger';
import { MINUTE_MS, floorMinute, parseChainTime } from '../util/time';
import { rebuildRange, scanSwaps, sortSwaps, toAgg, txHashFromBytes } from './history';

/** Longest a live tx waits on the queue for its block time before using its arrival time. */
const BLOCK_TIME_WAIT_MS = 2_000;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

export interface CollectorHealth {
  lastBlockHeight: number;
  lastBlockTime: number | null;
  lastTradeTime: number | null;
  lastSpotPrice: string | null;
  currentCandleOpenTime: number | null;
  ws: { connected: boolean; endpoint: string };
  pendingGaps: number;
  unsavedCandles: number;
  startedAt: number;
}

/**
 * Orchestrates: Tendermint WS (swaps + block headers) -> raw_swaps -> live
 * candle builder -> MySQL + 'kline' events (1m), plus 'rebuilt' when closed
 * minutes were recomputed in the DB. All state changes run through a
 * single serial queue so ordering is preserved across async DB calls.
 */
export class Collector extends EventEmitter {
  readonly builder: LiveCandleBuilder;
  private readonly ws: TendermintWs;
  private queue: Promise<void> = Promise.resolve();
  private tickQueued = false;
  private tickTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private gapCheckPending = true;
  private lastHeight = 0;
  private savedHeight = 0;
  private lastBlockTime: number | null = null;
  private lastTradeTime: number | null = null;
  private lastSpot: Decimal | null = null;
  private pendingGaps: Array<{ from: number; to: number }> = [];
  private lastGapRetry = 0;
  private backfillsRunning = 0;
  /** Candles whose DB write failed; retried on the next write or tick (latest per minute wins). */
  private readonly unsaved = new Map<number, Candle>();
  private readonly startedAt = Date.now();

  constructor(
    private readonly cfg: Config,
    readonly market: Market,
    private readonly repo: Repo,
    private readonly rpc: RpcClient,
    private readonly lcd: LcdClient,
    private readonly log: Logger,
  ) {
    super();
    this.builder = new LiveCandleBuilder(cfg.closeGraceMs);
    this.ws = new TendermintWs(
      cfg.rpcWsUrls,
      [
        "tm.event='NewBlockHeader'",
        `tm.event='Tx' AND wasm._contract_address='${market.pairContract}'`,
      ],
      log.child({ mod: 'ws' }),
      { baseDelayMs: cfg.wsReconnectBaseMs, maxDelayMs: cfg.wsReconnectMaxMs, staleMs: cfg.wsStaleMs },
    );
  }

  // ---------------------------------------------------------------- lifecycle

  async start(): Promise<void> {
    this.lastHeight = Number((await this.repo.getState('last_height')) ?? 0);
    this.savedHeight = this.lastHeight;

    // 1. Make DB history continuous up to the current minute (covers downtime).
    const nowOpen = floorMinute(Date.now() - this.cfg.closeGraceMs);
    const latest = await this.repo.latestCandle();
    let lastClose: Decimal | null = null;
    if (latest) {
      const from = Math.max(latest.openTime, nowOpen - this.cfg.maxRebuildMinutes * MINUTE_MS);
      lastClose = await rebuildRange(this.repo, from, nowOpen);
      this.log.info({ from, to: nowOpen, lastClose: lastClose?.toString() }, 'history rebuilt up to current minute');
    }

    // 2. Open the current minute; replay swaps already stored for it.
    if (lastClose) {
      this.builder.seed(lastClose, Date.now());
      for (const t of await this.repo.swapsInRange(nowOpen, nowOpen + MINUTE_MS)) this.builder.addTrade(t);
      await this.publishUpdate(this.builder.snapshot());
    }

    // 3. Live feed. Gaps since last_height are backfilled on the first event.
    this.ws.on('connected', () => {
      this.gapCheckPending = true;
    });
    this.ws.on('event', (res) => this.onWsEvent(res));
    this.ws.start();

    this.tickTimer = setInterval(() => this.scheduleTick(), 1_000);
    this.pollTimer = setInterval(() => void this.poll(), this.cfg.pollIntervalMs);
    void this.poll();
    this.log.info({ lastHeight: this.lastHeight }, 'collector started');
  }

  async stop(): Promise<void> {
    if (this.tickTimer) clearInterval(this.tickTimer);
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.ws.stop();
    await this.enqueue(async () => {
      const snap = this.builder.snapshot();
      await this.persist(snap ? [snap] : []); // flush in-progress candle and failed writes
      await this.saveHeight();
    });
    this.log.info('collector stopped, current candle flushed');
  }

  health(): CollectorHealth {
    return {
      lastBlockHeight: this.lastHeight,
      lastBlockTime: this.lastBlockTime,
      lastTradeTime: this.lastTradeTime,
      lastSpotPrice: this.lastSpot?.toFixed(18) ?? null,
      currentCandleOpenTime: this.builder.current?.openTime ?? null,
      ws: { connected: this.ws.connected, endpoint: this.ws.endpoint },
      pendingGaps: this.pendingGaps.length + this.backfillsRunning,
      unsavedCandles: this.unsaved.size,
      startedAt: this.startedAt,
    };
  }

  /**
   * Rebuild closed minutes [from, to) from raw_swaps on the collector queue
   * (alignment repair of minutes missing from the DB). Never touches the open minute.
   */
  rebuildGap(from: number, to: number): Promise<void> {
    return this.enqueue(async () => {
      const open = this.builder.current?.openTime;
      const end = open === undefined ? to : Math.min(to, open);
      if (end <= from) return;
      for (const t of this.unsaved.keys()) if (t >= from && t < end) this.unsaved.delete(t);
      await rebuildRange(this.repo, from, end);
      this.emit('rebuilt', from);
    });
  }

  // ---------------------------------------------------------------- plumbing

  private enqueue(fn: () => Promise<void>): Promise<void> {
    const p = this.queue.then(fn).catch((err) => this.log.error({ err }, 'collector task failed'));
    this.queue = p;
    return p;
  }

  private onWsEvent(res: any): void {
    const type: string | undefined = res?.data?.type;
    if (type === 'tendermint/event/NewBlockHeader') {
      const h = res.data.value.header;
      const height = Number(h.height);
      const timeMs = parseChainTime(h.time);
      this.rpc.rememberBlockTime(height, timeMs);
      void this.enqueue(async () => {
        await this.checkGap(height);
        this.markHeight(height, timeMs);
      });
    } else if (type === 'tendermint/event/Tx') {
      const txr = res.data.value.TxResult;
      const height = Number(txr.height);
      if (txr.result?.code) return; // failed tx, no state change
      const hash: string = res.events?.['tx.hash']?.[0] ?? txHashFromBytes(txr.tx);
      const events: AbciEvent[] = txr.result?.events ?? [];
      // Look the block time up now, outside the queue, and never let a slow RPC
      // hold the queue (and so the minute closes) for long: the tx arrived
      // within about a block of its block time.
      const arrivedAt = Date.now();
      const blockTime = withTimeout(this.rpc.blockTime(height), BLOCK_TIME_WAIT_MS);
      void this.enqueue(async () => {
        await this.checkGap(height);
        const timeMs = await blockTime.catch(() => arrivedAt);
        const swaps = parseSwaps(events, { txHash: hash, height, timeMs }, this.market.pairContract, this.market.assets, this.cfg.attrEncoding);
        this.markHeight(height, timeMs);
        if (swaps.length) await this.handleSwaps(swaps);
      });
    }
  }

  private markHeight(height: number, timeMs: number): void {
    if (height > this.lastHeight) {
      this.lastHeight = height;
      this.lastBlockTime = timeMs;
    }
  }

  /** After (re)connect: fetch every swap between the last processed block and the first live one. */
  private async checkGap(firstLiveHeight: number): Promise<void> {
    if (!this.gapCheckPending) return;
    this.gapCheckPending = false;
    if (this.lastHeight <= 0 || firstLiveHeight - 1 <= this.lastHeight) return;
    let from = this.lastHeight + 1;
    const to = firstLiveHeight - 1;
    if (to - from + 1 > this.cfg.maxGapBlocks) {
      this.log.warn({ from, to, max: this.cfg.maxGapBlocks }, 'gap larger than MAX_GAP_BLOCKS; older part skipped (use the backfill script)');
      from = to - this.cfg.maxGapBlocks + 1;
    }
    void this.backfillGap(from, to);
  }

  /**
   * Scan the gap with tx_search in the background: a large gap takes minutes,
   * and running it on the queue would stop every minute from closing (the
   * chart freezes) until it is done. Only storing the result is queued.
   */
  private async backfillGap(from: number, to: number): Promise<void> {
    this.backfillsRunning++;
    this.log.info({ from, to }, 'backfilling missed blocks');
    try {
      const swaps = await scanSwaps(this.rpc, this.cfg, this.market, from, to, this.log);
      await this.enqueue(() => this.handleBackfilledSwaps(swaps));
      this.log.info({ from, to, swaps: swaps.length }, 'gap backfill done');
    } catch (err) {
      // Live processing continues; the range is retried from the tick loop.
      this.log.error({ err: (err as Error).message, from, to }, 'gap backfill failed; will retry');
      this.pendingGaps.push({ from, to });
    } finally {
      this.backfillsRunning--;
    }
  }

  private retryPendingGap(): void {
    if (!this.pendingGaps.length || this.backfillsRunning > 0 || Date.now() - this.lastGapRetry < 30_000) return;
    this.lastGapRetry = Date.now();
    const gap = this.pendingGaps.shift()!;
    void this.backfillGap(gap.from, gap.to);
  }

  /** Store new swaps in chain order; returns the ones not seen before, with their trade ids. */
  private async insertNew(input: Swap[]): Promise<Swap[]> {
    const out: Swap[] = [];
    for (const s of sortSwaps(input)) {
      const id = await this.repo.insertSwap(s);
      if (id === null) continue; // duplicate (tx_hash, msg_index)
      s.tradeId = id;
      this.lastTradeTime = Math.max(this.lastTradeTime ?? 0, s.timeMs);
      out.push(s);
    }
    return out;
  }

  /**
   * Backfilled swaps precede live swaps already applied, so they cannot be
   * folded into the open candle in arrival order: closed minutes are rebuilt
   * from raw_swaps and the open minute is replayed from them.
   */
  private async handleBackfilledSwaps(input: Swap[]): Promise<void> {
    if (!this.builder.current) return this.applyLive(await this.insertNew(input));
    await this.closeElapsed();
    const swaps = await this.insertNew(input);
    if (!swaps.length) return;
    const open = this.builder.current!.openTime;
    const first = floorMinute(swaps[0].timeMs);
    if (first < open) {
      this.log.warn({ from: first, to: open }, 'backfilled swaps: rebuilding closed candles in DB');
      await this.rebuildClosed(first, open);
    }
    if (swaps.some((s) => floorMinute(s.timeMs) <= open)) {
      await this.publishUpdate(this.builder.replayCurrent(await this.repo.swapsInRange(open, open + MINUTE_MS)));
    }
    // swaps of minutes after the open one (inside the close grace period)
    await this.applyLive(swaps.filter((s) => floorMinute(s.timeMs) > open));
  }

  /** Recompute closed minutes [from, open) in the DB and carry the new close into the open candle. */
  private async rebuildClosed(from: number, open: number): Promise<void> {
    for (const t of this.unsaved.keys()) if (t >= from && t < open) this.unsaved.delete(t);
    const last = await rebuildRange(this.repo, from, open);
    this.emit('rebuilt', from);
    if (last) {
      this.builder.resetPrevClose(last);
      await this.publishUpdate(this.builder.snapshot());
    }
  }

  /** Persist + aggregate swaps (chain order). Late swaps trigger a rebuild of closed minutes. */
  private async handleSwaps(input: Swap[]): Promise<void> {
    await this.applyLive(await this.insertNew(input));
  }

  /** Fold stored swaps (chain order, after everything applied so far) into the live candles. */
  private async applyLive(swaps: Swap[]): Promise<void> {
    let lateFrom: number | null = null;
    for (const s of swaps) {
      const r = this.builder.addTrade(toAgg(s));
      if (r.late) {
        const m = floorMinute(s.timeMs);
        lateFrom = lateFrom === null ? m : Math.min(lateFrom, m);
        continue;
      }
      await this.publishFinal(r.finalized);
      await this.publishUpdate(r.updated);
    }
    if (lateFrom !== null && this.builder.current) {
      this.log.warn({ from: lateFrom, to: this.builder.current.openTime }, 'late swaps: rebuilding closed candles in DB');
      await this.rebuildClosed(lateFrom, this.builder.current.openTime);
    }
  }

  private scheduleTick(): void {
    if (this.tickQueued) return;
    this.tickQueued = true;
    void this.enqueue(async () => {
      this.tickQueued = false;
      await this.closeElapsed();
      if (this.unsaved.size) await this.persist([]);
      await this.saveHeight();
      this.retryPendingGap();
    });
  }

  private async poll(): Promise<void> {
    let spot: Decimal;
    try {
      spot = await this.lcd.spotPrice(this.market.pairContract, this.market.assets);
    } catch (err) {
      this.log.warn({ err: (err as Error).message }, 'pool query failed');
      return;
    }
    await this.enqueue(async () => {
      this.lastSpot = spot;
      if (!this.builder.current) {
        this.builder.seed(spot, Date.now());
        this.log.info({ spot: spot.toString() }, 'no trade history - seeded candles from pool spot price');
      } else if (this.builder.lastClose === null && this.builder.current.trades === 0) {
        this.builder.resetPrevClose(spot);
      }
      // heartbeat x=false update, like Binance's periodic pushes
      await this.publishUpdate(this.builder.snapshot());
    });
  }

  private async saveHeight(): Promise<void> {
    if (this.lastHeight > this.savedHeight) {
      await this.repo.setState('last_height', String(this.lastHeight));
      this.savedHeight = this.lastHeight;
    }
  }

  /**
   * Write candles, plus any whose earlier write failed. A failed write must
   * not drop the minute: the builder has already moved past it, so it would
   * be missing from REST (and from the WS stream) until the next restart.
   */
  private async persist(candles: Candle[]): Promise<void> {
    for (const c of candles) this.unsaved.set(c.openTime, c);
    if (!this.unsaved.size) return;
    const batch = [...this.unsaved.values()].sort((a, b) => a.openTime - b.openTime);
    try {
      await this.repo.upsertCandles(batch);
      for (const c of batch) if (this.unsaved.get(c.openTime) === c) this.unsaved.delete(c.openTime);
    } catch (err) {
      this.log.error({ err: (err as Error).message, pending: this.unsaved.size }, 'candle write failed; will retry');
    }
  }

  /**
   * Close the minutes whose grace period has elapsed and open the next one
   * right away (x=false at the previous close), instead of at the next trade
   * or heartbeat, so the new candle starts with the close of the old one.
   */
  private async closeElapsed(): Promise<void> {
    const closed = this.builder.tick(Date.now());
    if (!closed.length) return;
    await this.publishFinal(closed);
    await this.publishUpdate(this.builder.snapshot());
  }

  private async publishFinal(candles: Candle[]): Promise<void> {
    if (!candles.length) return;
    await this.persist(candles);
    for (const c of candles) this.emit('kline', c);
  }

  private async publishUpdate(c: Candle | null): Promise<void> {
    if (!c) return;
    await this.persist([c]);
    this.emit('kline', c);
  }
}
