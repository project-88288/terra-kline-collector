import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { Logger } from '../util/logger';

interface Client {
  mode: 'raw' | 'combined';
  streams: Set<string>;
}

/**
 * Binance-compatible market stream endpoints, one stream per symbol and interval:
 *   raw:      /ws/opzaluna@kline_1m                              -> payload as-is
 *   combined: /stream?streams=opzaluna@kline_1m/opzaluna@kline_1h -> {"stream": "...", "data": payload}
 */
export class KlineWsServer {
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly clients = new Map<WebSocket, Client>();
  private readonly alive = new WeakMap<WebSocket, boolean>();
  private readonly heartbeat: NodeJS.Timeout;
  readonly streamNames: string[];

  constructor(symbols: readonly string[], intervals: readonly string[], private readonly log: Logger) {
    this.streamNames = symbols.flatMap((s) => intervals.map((i) => this.streamName(s, i)));
    this.heartbeat = setInterval(() => {
      for (const ws of this.clients.keys()) {
        if (this.alive.get(ws) === false) {
          ws.terminate();
          continue;
        }
        this.alive.set(ws, false);
        ws.ping();
      }
    }, 30_000);
  }

  streamName(symbol: string, interval: string): string {
    return `${symbol.toLowerCase()}@kline_${interval}`;
  }

  get clientCount(): number {
    return this.clients.size;
  }

  /** Returns true if the upgrade was for one of our paths. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname.toLowerCase();
    let client: Client | null = null;
    if (path.startsWith('/ws/')) {
      const stream = path.slice('/ws/'.length);
      if (this.streamNames.includes(stream)) client = { mode: 'raw', streams: new Set([stream]) };
    } else if (path === '/stream') {
      const streams = (url.searchParams.get('streams') ?? '').toLowerCase().split('/');
      const ours = streams.filter((s) => this.streamNames.includes(s));
      if (ours.length) client = { mode: 'combined', streams: new Set(ours) };
    }
    if (!client) return false;
    this.wss.handleUpgrade(req, socket, head, (ws) => this.attach(ws, client!));
    return true;
  }

  private attach(ws: WebSocket, client: Client): void {
    this.clients.set(ws, client);
    this.alive.set(ws, true);
    ws.on('pong', () => this.alive.set(ws, true));
    ws.on('close', () => this.clients.delete(ws));
    ws.on('error', () => this.clients.delete(ws));
    // Accept Binance-style control frames so existing clients don't choke.
    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg && typeof msg.method === 'string') {
          const result = msg.method === 'LIST_SUBSCRIPTIONS' ? [...client.streams] : null;
          ws.send(JSON.stringify({ result, id: msg.id ?? null }));
        }
      } catch {
        /* ignore */
      }
    });
    this.log.info({ mode: client.mode, streams: [...client.streams], clients: this.clientCount }, 'ws client connected');
  }

  broadcast(stream: string, payload: object): void {
    let raw: string | undefined;
    let wrapped: string | undefined;
    for (const [ws, c] of this.clients) {
      if (!c.streams.has(stream) || ws.readyState !== WebSocket.OPEN) continue;
      if (c.mode === 'raw') ws.send((raw ??= JSON.stringify(payload)));
      else ws.send((wrapped ??= JSON.stringify({ stream, data: payload })));
    }
  }

  close(): void {
    clearInterval(this.heartbeat);
    for (const ws of this.clients.keys()) ws.close(1001, 'server shutdown');
    this.wss.close();
  }
}
