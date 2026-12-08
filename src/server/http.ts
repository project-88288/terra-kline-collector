import http from 'node:http';
import { type FormatOpts, toBinanceRest } from '../candles/format';
import { isInterval } from '../candles/intervals';
import type { Repo } from '../db/repo';
import type { Logger } from '../util/logger';
import type { KlineWsServer } from './ws';

/** Health of one symbol's source; `ok: false` makes /health answer 503. */
export type HealthCheck = () => { ok: boolean };

/** A symbol served over REST: its candle store and output precision. */
export interface SymbolFeed {
  repo: Repo;
  format: Pick<FormatOpts, 'pricePrecision' | 'qtyPrecision'>;
  /** Open minute shared by all symbols: later minutes are not served yet (null: no limit). */
  until?: () => number | null;
}

function send(res: http.ServerResponse, status: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json;charset=UTF-8',
    'content-length': Buffer.byteLength(json),
    'access-control-allow-origin': '*',
  });
  res.end(json);
}

const binanceError = (res: http.ServerResponse, code: number, msg: string) => send(res, 400, { code, msg });

function parseIntParam(v: string | null): number | undefined | 'bad' {
  if (v === null || v === '') return undefined;
  return /^\d+$/.test(v) ? Number(v) : 'bad';
}

export function createHttpServer(
  feeds: Map<string, SymbolFeed>,
  db: Repo,
  checks: Map<string, HealthCheck>,
  wsServer: KlineWsServer,
  log: Logger,
): http.Server {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    try {
      if (req.method !== 'GET') return send(res, 405, { code: -1, msg: 'Method not allowed' });

      if (url.pathname === '/health') {
        const dbOk = await db.ping();
        const symbols = Object.fromEntries([...checks].map(([symbol, check]) => [symbol, check()]));
        const ok = dbOk && Object.values(symbols).every((h) => h.ok);
        return send(res, ok ? 200 : 503, {
          status: ok ? 'ok' : 'degraded',
          db: { ok: dbOk },
          wsClients: wsServer.clientCount,
          symbols,
        });
      }

      if (url.pathname === '/api/v3/ping') return send(res, 200, {});
      if (url.pathname === '/api/v3/time') return send(res, 200, { serverTime: Date.now() });

      if (url.pathname === '/api/v3/klines') {
        const symbol = (url.searchParams.get('symbol') ?? '').toUpperCase();
        if (!symbol) return binanceError(res, -1102, "Mandatory parameter 'symbol' was not sent, was empty/null, or malformed.");
        const feed = feeds.get(symbol);
        if (!feed) return binanceError(res, -1121, 'Invalid symbol.');
        const interval = url.searchParams.get('interval');
        if (!interval) return binanceError(res, -1102, "Mandatory parameter 'interval' was not sent, was empty/null, or malformed.");
        if (!isInterval(interval)) return binanceError(res, -1120, 'Invalid interval.');
        const startTime = parseIntParam(url.searchParams.get('startTime'));
        const endTime = parseIntParam(url.searchParams.get('endTime'));
        const limitP = parseIntParam(url.searchParams.get('limit'));
        if (startTime === 'bad' || endTime === 'bad' || limitP === 'bad') {
          return binanceError(res, -1100, 'Illegal characters found in a parameter.');
        }
        const limit = Math.min(1000, Math.max(1, limitP ?? 500));
        if (startTime !== undefined && endTime !== undefined && startTime > endTime) {
          return binanceError(res, -1023, 'Start time is greater than end time.');
        }
        const candles = await feed.repo.klinesFor(interval, { startTime, endTime, limit, until: feed.until?.() ?? undefined });
        return send(res, 200, candles.map((c) => toBinanceRest(c, feed.format)));
      }

      send(res, 404, { code: -1, msg: 'Not found' });
    } catch (err) {
      log.error({ err, path: url.pathname }, 'http handler error');
      send(res, 500, { code: -1000, msg: 'An unknown error occurred while processing the request.' });
    }
  });

  server.on('upgrade', (req, socket, head) => {
    if (!wsServer.handleUpgrade(req, socket, head)) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
    }
  });
  return server;
}
