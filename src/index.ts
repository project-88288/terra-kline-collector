import { loadConfig } from './config';
import { createLogger } from './util/logger';
import { createPool } from './db/pool';
import { runMigrations } from './db/migrate';
import { Repo } from './db/repo';
import { RpcClient } from './terra/rpc';
import { LcdClient } from './terra/lcd';
import { Collector } from './collector/service';
import { KlineWsServer } from './server/ws';
import { createHttpServer } from './server/http';
import { toBinanceWs } from './candles/format';
import type { Candle } from './candles/aggregator';
import { INTERVALS, type Interval, LiveIntervalCandle } from './candles/intervals';
import { MINUTE_MS, sleep } from './util/time';

async function main(): Promise<void> {
  const cfg = loadConfig();
  const log = createLogger(cfg.logLevel);
  log.info(
    { symbol: cfg.symbol, pair: cfg.pairContract, dex: cfg.dex, rpc: cfg.rpcUrls, lcd: cfg.lcdUrls },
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
  const repo = new Repo(pool, cfg.symbol, cfg.interval);
  const rpc = new RpcClient(cfg.rpcUrls, cfg.requestTimeoutMs, log.child({ mod: 'rpc' }));
  const lcd = new LcdClient(cfg.lcdUrls, cfg.requestTimeoutMs, log.child({ mod: 'lcd' }));
  const collector = new Collector(cfg, repo, rpc, lcd, log.child({ mod: 'collector' }));

  const wsServer = new KlineWsServer(cfg.symbol, INTERVALS, log.child({ mod: 'ws-server' }));
  const publish = (interval: Interval, c: Candle) =>
    wsServer.broadcast(wsServer.streamName(cfg.symbol, interval), toBinanceWs(c, { ...cfg, interval }));

  // Higher intervals are rolled up from the 1m stream, in order, on their own queue.
  const rollups = INTERVALS.filter((i) => i !== cfg.interval).map(
    (i) =>
      new LiveIntervalCandle(i, async (interval, from, to) => (await repo.rollup(interval, from, to - MINUTE_MS))[0] ?? null),
  );
  let rollupQueue = Promise.resolve();
  collector.on('kline', (c: Candle) => {
    publish(cfg.interval, c);
    rollupQueue = rollupQueue.then(async () => {
      for (const r of rollups) {
        try {
          publish(r.interval, await r.onMinute(c));
        } catch (err) {
          r.invalidate();
          log.error({ err, interval: r.interval }, 'interval rollup failed');
        }
      }
    });
  });
  collector.on('rebuilt', () => {
    rollupQueue = rollupQueue.then(() => rollups.forEach((r) => r.invalidate()));
  });

  const server = createHttpServer(cfg, repo, collector, wsServer, log.child({ mod: 'http' }));
  await new Promise<void>((resolve) => server.listen(cfg.httpPort, cfg.httpHost, resolve));
  log.info(
    { port: cfg.httpPort, ws: wsServer.streamNames.map((n) => `/ws/${n}`), rest: '/api/v3/klines', intervals: INTERVALS },
    'http/ws server listening',
  );

  await collector.start();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, 'shutting down');
    const force = setTimeout(() => process.exit(1), 15_000).unref();
    try {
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
