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
import { sleep } from './util/time';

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

  const wsServer = new KlineWsServer(cfg.symbol, cfg.interval, log.child({ mod: 'ws-server' }));
  collector.on('kline', (c: Candle) => wsServer.broadcast(toBinanceWs(c, cfg)));

  const server = createHttpServer(cfg, repo, collector, wsServer, log.child({ mod: 'http' }));
  await new Promise<void>((resolve) => server.listen(cfg.httpPort, cfg.httpHost, resolve));
  log.info(
    { port: cfg.httpPort, ws: `/ws/${wsServer.streamName}`, rest: '/api/v3/klines' },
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
