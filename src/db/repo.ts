import type mysql from 'mysql2/promise';
import type { ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { Decimal, toDb } from '../util/decimal';
import type { Candle } from '../candles/aggregator';
import type { AggTrade } from '../candles/aggregator';
import { INTERVAL_MS, type Interval, floorInterval, intervalOffset } from '../candles/intervals';
import type { Swap } from '../terra/types';
import { MINUTE_MS } from '../util/time';

const KLINE_COLS =
  'open_time, close_time, open, high, low, close, volume, quote_volume, trades, taker_buy_base, taker_buy_quote, first_trade_id, last_trade_id, is_final, source';

function rowToCandle(r: RowDataPacket): Candle {
  return {
    openTime: Number(r.open_time),
    closeTime: Number(r.close_time),
    open: new Decimal(r.open),
    high: new Decimal(r.high),
    low: new Decimal(r.low),
    close: new Decimal(r.close),
    volume: new Decimal(r.volume),
    quoteVolume: new Decimal(r.quote_volume),
    trades: Number(r.trades),
    takerBuyBase: new Decimal(r.taker_buy_base),
    takerBuyQuote: new Decimal(r.taker_buy_quote),
    firstTradeId: Number(r.first_trade_id),
    lastTradeId: Number(r.last_trade_id),
    isFinal: Number(r.is_final) === 1,
    source: r.source,
  };
}

export class Repo {
  constructor(
    private readonly pool: mysql.Pool,
    readonly symbol: string,
    readonly interval: string,
  ) {}

  async ping(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  /** Insert a swap; returns its trade id, or null if it was already stored. */
  async insertSwap(s: Swap): Promise<number | null> {
    const [res] = await this.pool.execute<ResultSetHeader>(
      `INSERT IGNORE INTO raw_swaps
         (symbol, tx_hash, msg_index, block_height, block_time, side, price, base_qty, quote_qty,
          offer_asset, ask_asset, offer_amount, return_amount)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        this.symbol, s.txHash, s.msgIndex, s.height, s.timeMs, s.side,
        toDb(s.price), toDb(s.baseQty), toDb(s.quoteQty),
        s.offerAsset, s.askAsset, s.offerAmount, s.returnAmount,
      ],
    );
    return res.affectedRows === 1 ? Number(res.insertId) : null;
  }

  /** Swaps with block_time in [fromMs, toMs), chain order. */
  async swapsInRange(fromMs: number, toMs: number): Promise<AggTrade[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT id, block_time, side, price, base_qty, quote_qty FROM raw_swaps
        WHERE symbol=? AND block_time>=? AND block_time<?
        ORDER BY block_height ASC, msg_index ASC`,
      [this.symbol, fromMs, toMs],
    );
    return rows.map((r) => ({
      tradeId: Number(r.id),
      timeMs: Number(r.block_time),
      price: new Decimal(r.price),
      baseQty: new Decimal(r.base_qty),
      quoteQty: new Decimal(r.quote_qty),
      isBuy: r.side === 'BUY',
    }));
  }

  async upsertCandles(candles: Candle[]): Promise<void> {
    if (candles.length === 0) return;
    for (let i = 0; i < candles.length; i += 500) {
      const chunk = candles.slice(i, i + 500);
      const values: unknown[] = [];
      for (const c of chunk) {
        values.push(
          this.symbol, this.interval, c.openTime, c.closeTime,
          toDb(c.open), toDb(c.high), toDb(c.low), toDb(c.close),
          toDb(c.volume), toDb(c.quoteVolume), c.trades,
          toDb(c.takerBuyBase), toDb(c.takerBuyQuote),
          c.firstTradeId, c.lastTradeId, c.isFinal ? 1 : 0, c.source,
        );
      }
      const placeholders = chunk.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').join(',');
      await this.pool.query(
        `INSERT INTO klines (symbol, interval_, ${KLINE_COLS}) VALUES ${placeholders}
         ON DUPLICATE KEY UPDATE
           close_time=VALUES(close_time), open=VALUES(open), high=VALUES(high), low=VALUES(low),
           close=VALUES(close), volume=VALUES(volume), quote_volume=VALUES(quote_volume),
           trades=VALUES(trades), taker_buy_base=VALUES(taker_buy_base),
           taker_buy_quote=VALUES(taker_buy_quote), first_trade_id=VALUES(first_trade_id),
           last_trade_id=VALUES(last_trade_id), is_final=VALUES(is_final), source=VALUES(source)`,
        values,
      );
    }
  }

  upsertCandle(c: Candle): Promise<void> {
    return this.upsertCandles([c]);
  }

  async latestCandle(): Promise<Candle | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ${KLINE_COLS} FROM klines WHERE symbol=? AND interval_=? ORDER BY open_time DESC LIMIT 1`,
      [this.symbol, this.interval],
    );
    return rows[0] ? rowToCandle(rows[0]) : null;
  }

  async firstCandle(): Promise<Candle | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ${KLINE_COLS} FROM klines WHERE symbol=? AND interval_=? ORDER BY open_time ASC LIMIT 1`,
      [this.symbol, this.interval],
    );
    return rows[0] ? rowToCandle(rows[0]) : null;
  }

  /** Open times of the stored candles in [fromOpen, toOpenExclusive), ascending. */
  async openTimesInRange(fromOpen: number, toOpenExclusive: number): Promise<number[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT open_time FROM klines WHERE symbol=? AND interval_=? AND open_time>=? AND open_time<?
        ORDER BY open_time ASC`,
      [this.symbol, this.interval, fromOpen, toOpenExclusive],
    );
    return rows.map((r) => Number(r.open_time));
  }

  async candleBefore(openTime: number): Promise<Candle | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ${KLINE_COLS} FROM klines WHERE symbol=? AND interval_=? AND open_time<?
        ORDER BY open_time DESC LIMIT 1`,
      [this.symbol, this.interval, openTime],
    );
    return rows[0] ? rowToCandle(rows[0]) : null;
  }

  /** Stored candles with open time in [fromOpen, toOpenExclusive), ascending. */
  async candlesInRange(fromOpen: number, toOpenExclusive: number): Promise<Candle[]> {
    const [rows] = await this.pool.execute<RowDataPacket[]>(
      `SELECT ${KLINE_COLS} FROM klines WHERE symbol=? AND interval_=? AND open_time>=? AND open_time<?
        ORDER BY open_time ASC`,
      [this.symbol, this.interval, fromOpen, toOpenExclusive],
    );
    return rows.map(rowToCandle);
  }

  /** Binance /api/v3/klines semantics for startTime / endTime / limit. */
  async klines(opts: { startTime?: number; endTime?: number; limit: number }): Promise<Candle[]> {
    const where = ['symbol=?', 'interval_=?'];
    const args: Array<string | number> = [this.symbol, this.interval];
    if (opts.startTime !== undefined) {
      where.push('open_time>=?');
      args.push(opts.startTime);
    }
    if (opts.endTime !== undefined) {
      where.push('open_time<=?');
      args.push(opts.endTime);
    }
    const ascending = opts.startTime !== undefined;
    const sql = `SELECT ${KLINE_COLS} FROM klines WHERE ${where.join(' AND ')}
                 ORDER BY open_time ${ascending ? 'ASC' : 'DESC'} LIMIT ${Number(opts.limit)}`;
    const [rows] = await this.pool.execute<RowDataPacket[]>(sql, args);
    const out = rows.map(rowToCandle);
    return ascending ? out : out.reverse();
  }

  /**
   * Roll stored 1m candles with open time in [fromOpen, toOpen] up into
   * `interval` candles, ascending. A rolled-up candle is final once its last
   * minute is stored as final.
   */
  async rollup(interval: Interval, fromOpen: number, toOpen: number): Promise<Candle[]> {
    const size = INTERVAL_MS[interval];
    const off = intervalOffset(interval);
    const [rows] = await this.pool.query<RowDataPacket[]>(
      `SELECT g.bn, g.first_t, g.last_t, g.high, g.low, g.volume, g.quote_volume, g.trades,
              g.taker_buy_base, g.taker_buy_quote, g.first_trade_id, g.last_trade_id, g.all_final,
              f.open, l.close, l.source
         FROM (SELECT (open_time - ?) DIV ? AS bn, MIN(open_time) AS first_t, MAX(open_time) AS last_t,
                      MAX(high) AS high, MIN(low) AS low, SUM(volume) AS volume, SUM(quote_volume) AS quote_volume,
                      SUM(trades) AS trades, SUM(taker_buy_base) AS taker_buy_base, SUM(taker_buy_quote) AS taker_buy_quote,
                      COALESCE(MIN(NULLIF(first_trade_id, -1)), -1) AS first_trade_id, MAX(last_trade_id) AS last_trade_id,
                      MIN(is_final) AS all_final
                 FROM klines
                WHERE symbol=? AND interval_=? AND open_time>=? AND open_time<=?
                GROUP BY bn) g
         JOIN klines f ON f.symbol=? AND f.interval_=? AND f.open_time=g.first_t
         JOIN klines l ON l.symbol=? AND l.interval_=? AND l.open_time=g.last_t
        ORDER BY g.bn ASC`,
      [off, size, this.symbol, this.interval, fromOpen, toOpen, this.symbol, this.interval, this.symbol, this.interval],
    );
    return rows.map((r) => {
      const openTime = Number(r.bn) * size + off;
      return {
        openTime,
        closeTime: openTime + size - 1,
        open: new Decimal(r.open),
        high: new Decimal(r.high),
        low: new Decimal(r.low),
        close: new Decimal(r.close),
        volume: new Decimal(r.volume),
        quoteVolume: new Decimal(r.quote_volume),
        trades: Number(r.trades),
        takerBuyBase: new Decimal(r.taker_buy_base),
        takerBuyQuote: new Decimal(r.taker_buy_quote),
        firstTradeId: Number(r.first_trade_id),
        lastTradeId: Number(r.last_trade_id),
        isFinal: Number(r.all_final) === 1 && Number(r.last_t) === openTime + size - MINUTE_MS,
        source: r.source,
      };
    });
  }

  /**
   * Binance /api/v3/klines semantics for any interval; 1m is read directly, the
   * rest are rolled up. `until` is the open minute shared by all symbols: later
   * minutes are left out, and every candle reaching it is still open (x=false),
   * so all symbols show the same candles, as on the live streams.
   */
  async klinesFor(
    interval: Interval,
    opts: { startTime?: number; endTime?: number; limit: number; until?: number },
  ): Promise<Candle[]> {
    const { until } = opts;
    const out = await this.klinesUpTo(interval, opts, until ?? Number.POSITIVE_INFINITY);
    if (until !== undefined) for (const c of out) if (c.closeTime >= until) c.isFinal = false;
    return out;
  }

  private async klinesUpTo(
    interval: Interval,
    opts: { startTime?: number; endTime?: number; limit: number },
    lastOpen: number,
  ): Promise<Candle[]> {
    const endTime = Math.min(opts.endTime ?? Number.POSITIVE_INFINITY, lastOpen);
    const end = Number.isFinite(endTime) ? endTime : undefined;
    if (interval === this.interval) return this.klines({ ...opts, endTime: end });
    const size = INTERVAL_MS[interval];
    let from: number;
    let to: number;
    if (opts.startTime !== undefined) {
      from = floorInterval(opts.startTime, interval);
      if (from < opts.startTime) from += size; // first candle opening at or after startTime
      to = from + (opts.limit - 1) * size;
      if (end !== undefined) to = Math.min(to, floorInterval(end, interval));
    } else {
      const stored = (await this.latestCandle())?.openTime;
      if (stored === undefined) return [];
      to = floorInterval(Math.min(opts.endTime ?? stored, stored, lastOpen), interval);
      from = to - (opts.limit - 1) * size;
    }
    if (to < from) return [];
    return this.rollup(interval, from, Math.min(to + size - MINUTE_MS, lastOpen));
  }

  async getState(key: string): Promise<string | null> {
    const [rows] = await this.pool.execute<RowDataPacket[]>('SELECT v FROM collector_state WHERE k=?', [
      `${this.symbol}:${key}`,
    ]);
    return rows[0]?.v ?? null;
  }

  async setState(key: string, value: string): Promise<void> {
    await this.pool.execute('INSERT INTO collector_state (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v=VALUES(v)', [
      `${this.symbol}:${key}`,
      value,
    ]);
  }
}
