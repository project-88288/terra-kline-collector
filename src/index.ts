import { loadConfig } from './config';
import { createLogger } from './util/logger';
import { createPool } from './db/pool';
import { runMigrations } from './db/migrate';
import { Repo } from './db/repo';
import { RpcClient } from './terra/rpc';
import { LcdClient } from './terra/lcd';
import { Collector } from './collector/service';
import { KlineWsServer } from './server/ws';
import type { EventEmitter } from 'node:events';
import { type HealthCheck, type SymbolFeed, createHttpServer } from './server/http';
import { DerivedCollector } from './collector/derived';
import { BinanceKlines, BinanceSource, candleFromBinance } from './binance/source';
import { type AlignOps, alignRange, commonStart } from './collector/align';
import { toBinanceWs } from './candles/format';
import type { Candle } from './candles/aggregator';
import { INTERVALS, type Interval, LiveIntervalCandle } from './candles/intervals';
import { MinuteGate } from './candles/gate';
import { MINUTE_MS, sleep } from './util/time';

async function main(): Promise<void> {
  const cfg = loadConfig();
  const log = createLogger(cfg.logLevel);
  log.info(
    {
      chain: { symbol: cfg.market.symbol, pair: cfg.market.pairContract },
      binance: cfg.binance,
      derived: cfg.derived,
      dex: cfg.dex,
      rpc: cfg.rpcUrls,
      lcd: cfg.lcdUrls,
    },
    'starting terra-kline-collector',
  );

  // MySQL may still be booting when the container starts.
  for (let attempt = 1; ; attempt++) {
    try {
      await runMigrations(cfg.mysql, log);
      break;
    } catch (err) {
      if (attempt >= 30) throw err;
      log.warn({ attempt, err: (err as Error).message }, 'mysql not ready, retrying');
      await sleep(2_000);
    }
  }

  const pool = createPool(cfg.mysql);
  const rpc = new RpcClient(cfg.rpcUrls, cfg.requestTimeoutMs, log.child({ mod: 'rpc' }));
  const lcd = new LcdClient(cfg.lcdUrls, cfg.requestTimeoutMs, log.child({ mod: 'lcd' }));
  const qty = { qtyPrecision: cfg.qtyPrecision };

  const { market, binance, derived: d } = cfg;
  const chainRepo = new Repo(pool, market.symbol, cfg.interval);
  const binanceRepo = new Repo(pool, binance.symbol, cfg.interval);
  const derivedRepo = new Repo(pool, d.symbol, cfg.interval);
  const collector = new Collector(cfg, market, chainRepo, rpc, lcd, log.child({ mod: 'collector', symbol: market.symbol }));
  const binanceApi = new BinanceKlines(binance.restUrls, cfg.requestTimeoutMs, log.child({ mod: 'binance' }));
  const binanceSource = new BinanceSource(cfg, binance.symbol, binanceRepo, binanceApi, log.child({ mod: 'binance', symbol: binance.symbol }));
  const derived = new DerivedCollector(
    cfg, d, derivedRepo, chainRepo, binanceRepo, collector, binanceSource, log.child({ mod: 'derived', symbol: d.symbol }),
  );

  // The open minute shared by all three symbols: OPZAUSDT's, which moves on
  // only once OPZALUNA and LUNAUSDT have both closed the minute. The live
  // streams and REST all stop at it, so every symbol rolls over together.
  let liveOpen: number | null = null;
  const until = () => liveOpen;
  const feeds = new Map<string, SymbolFeed>([
    [market.symbol, { repo: chainRepo, format: { pricePrecision: cfg.pricePrecision, ...qty }, until }],
    [binance.symbol, { repo: binanceRepo, format: { pricePrecision: cfg.pricePrecision, ...qty }, until }],
    [d.symbol, { repo: derivedRepo, format: { pricePrecision: d.pricePrecision, ...qty }, until }],
  ]);

  const wsServer = new KlineWsServer([...feeds.keys()], INTERVALS, log.child({ mod: 'ws-server' }));

  // Each symbol's 1m stream is published as is; higher intervals are rolled up
  // from it, in order, on a per-symbol queue. The two source markets go
  // through a MinuteGate that holds them to the shared open minute; OPZAUSDT
  // is that clock and needs none.
  const gates: MinuteGate[] = [];
  const wire = (symbol: string, source: EventEmitter, gated: boolean) => {
    const { repo, format } = feeds.get(symbol)!;
    const publish = (interval: Interval, c: Candle) =>
      wsServer.broadcast(wsServer.streamName(symbol, interval), toBinanceWs(c, { symbol, interval, ...format }));
    const rollups = INTERVALS.filter((i) => i !== cfg.interval).map(
      (i) =>
        new LiveIntervalCandle(i, async (interval, from, to) => (await repo.rollup(interval, from, to - MINUTE_MS))[0] ?? null),
    );
    let rollupQueue = Promise.resolve();
    const onKline = (c: Candle) => {
      publish(cfg.interval, c);
      rollupQueue = rollupQueue.then(async () => {
        for (const r of rollups) {
          try {
            publish(r.interval, await r.onMinute(c));
          } catch (err) {
            r.invalidate();
            log.error({ err, symbol, interval: r.interval }, 'interval rollup failed');
          }
        }
      });
    };
    if (gated) {
      const gate = new MinuteGate(onKline);
      gates.push(gate);
      source.on('kline', (c: Candle) => gate.push(c));
    } else {
      source.on('kline', onKline);
    }
    source.on('rebuilt', () => {
      rollupQueue = rollupQueue.then(() => rollups.forEach((r) => r.invalidate()));
    });
  };
  wire(market.symbol, collector, true);
  wire(binance.symbol, binanceSource, true);
  wire(d.symbol, derived, false);
  derived.on('minute', (open: number) => {
    liveOpen = open;
    for (const g of gates) g.advance(open);
  });

  const checks = new Map<string, HealthCheck>([
    [
      market.symbol,
      () => {
        const h = collector.health();
        const blockFresh = h.lastBlockTime !== null && Date.now() - h.lastBlockTime < 120_000;
        return { ok: h.ws.connected && blockFresh, source: 'chain', blockFresh, ...h };
      },
    ],
    [binance.symbol, () => ({ source: 'binance', ...binanceSource.health() })],
    [d.symbol, () => ({ ok: true, source: `${d.base} x ${d.quote}`, ...derived.health() })],
  ]);
  const server = createHttpServer(feeds, chainRepo, checks, wsServer, log.child({ mod: 'http' }));
  await new Promise<void>((resolve) => server.listen(cfg.httpPort, cfg.httpHost, resolve));
  log.info(
    { port: cfg.httpPort, symbols: [...feeds.keys()], intervals: INTERVALS, rest: '/api/v3/klines' },
    'http/ws server listening',
  );

  await collector.start();
  await binanceSource.start();
  // after the sources, so their history is stored first
  await derived.start();

  // Periodically make sure the three symbols hold a candle for every closed
  // minute, so every rolled-up interval lines up across them.
  let alignTimer: NodeJS.Timeout | null = null;
  if (cfg.alignIntervalMs > 0) {
    const alignLog = log.child({ mod: 'align' });
    const ops: AlignOps = {
      fetchQuote: async (from, to) =>
        (await binanceApi.range(binance.symbol, from, to)).map((r) => candleFromBinance(r, Date.now(), 'rebuild')),
      rebuildChain: (from, to) => collector.rebuildGap(from, to),
      rebuildDerived: (from) => derived.rebuild(from),
      quoteChanged: (from) => binanceSource.emit('rebuilt', from),
    };
    let aligning = false;
    const align = async () => {
      if (aligning || collector.health().pendingGaps > 0) return; // the gap backfill rebuilds those minutes itself
      const opens = [collector.builder.current?.openTime, binanceSource.currentOpen, derived.health().currentCandleOpenTime];
      if (opens.some((o) => o === undefined || o === null)) return;
      const to = Math.min(...(opens as number[])); // only minutes every source has closed
      aligning = true;
      try {
        const repos = { chain: chainRepo, quote: binanceRepo, derived: derivedRepo };
        const start = await commonStart(repos);
        if (start === null) return;
        const from = Math.max(start, to - cfg.alignWindowMinutes * MINUTE_MS);
        if (from >= to) return;
        const r = await alignRange(repos, ops, from, to, alignLog);
        if (!r.aligned) {
          alignLog.warn(
            { missing: Object.fromEntries(r.symbols.map((s) => [s.symbol, s.missingAfter])) },
            'some minutes could not be filled (before the first known price?): run the backfill script',
          );
        }
      } catch (err) {
        alignLog.error({ err }, 'alignment failed');
      } finally {
        aligning = false;
      }
    };
    alignTimer = setInterval(() => void align(), cfg.alignIntervalMs);
    void align();
  }

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, 'shutting down');
    const force = setTimeout(() => process.exit(1), 15_000).unref();
    try {
      if (alignTimer) clearInterval(alignTimer);
      await derived.stop();
      binanceSource.stop();
      await collector.stop();
      wsServer.close();
      await new Promise<void>((r) => server.close(() => r()));
      await pool.end();
      clearTimeout(force);
      log.info('bye');
      process.exit(0);
    } catch (err) {
      log.error({ err }, 'shutdown error');
      process.exit(1);
    }
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('unhandledRejection', (err) => log.error({ err }, 'unhandledRejection'));
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('fatal:', err);
  process.exit(1);
});
