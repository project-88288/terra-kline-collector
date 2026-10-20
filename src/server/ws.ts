import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import type { Logger } from '../util/logger';

/**
 * Binance-compatible market stream endpoints:
 *   raw:      /ws/opzaluna@kline_1m           -> payload as-is
 *   combined: /stream?streams=opzaluna@kline_1m -> {"stream": "...", "data": payload}
 */
export class KlineWsServer {
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly raw = new Set<WebSocket>();
  private readonly combined = new Set<WebSocket>();
  private readonly alive = new WeakMap<WebSocket, boolean>();
  private readonly heartbeat: NodeJS.Timeout;
  readonly streamName: string;

  constructor(symbol: string, interval: string, private readonly log: Logger) {
    this.streamName = `${symbol.toLowerCase()}@kline_${interval}`;
    this.heartbeat = setInterval(() => {
      for (const ws of [...this.raw, ...this.combined]) {
        if (this.alive.get(ws) === false) {
          ws.terminate();
          continue;
        }
        this.alive.set(ws, false);
        ws.ping();
      }
    }, 30_000);
  }

  get clientCount(): number {
    return this.raw.size + this.combined.size;
  }

  /** Returns true if the upgrade was for one of our paths. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname.toLowerCase();
    let mode: 'raw' | 'combined' | null = null;
    if (path === `/ws/${this.streamName}`) mode = 'raw';
    else if (path === '/stream') {
      const streams = (url.searchParams.get('streams') ?? '').toLowerCase().split('/');
      if (streams.includes(this.streamName)) mode = 'combined';
    }
    if (!mode) return false;
    this.wss.handleUpgrade(req, socket, head, (ws) => this.attach(ws, mode!));
    return true;
  }

  private attach(ws: WebSocket, mode: 'raw' | 'combined'): void {
    const set = mode === 'raw' ? this.raw : this.combined;
    set.add(ws);
    this.alive.set(ws, true);
    ws.on('pong', () => this.alive.set(ws, true));
    ws.on('close', () => set.delete(ws));
    ws.on('error', () => set.delete(ws));
    // Accept Binance-style control frames so existing clients don't choke.
    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg && typeof msg.method === 'string') {
          const result = msg.method === 'LIST_SUBSCRIPTIONS' ? [this.streamName] : null;
          ws.send(JSON.stringify({ result, id: msg.id ?? null }));
        }
      } catch {
        /* ignore */
      }
    });
    this.log.info({ mode, clients: this.clientCount }, 'ws client connected');
  }

  broadcast(payload: object): void {
    if (!this.clientCount) return;
    const raw = JSON.stringify(payload);
    const wrapped = JSON.stringify({ stream: this.streamName, data: payload });
    for (const ws of this.raw) if (ws.readyState === WebSocket.OPEN) ws.send(raw);
    for (const ws of this.combined) if (ws.readyState === WebSocket.OPEN) ws.send(wrapped);
  }

  close(): void {
    clearInterval(this.heartbeat);
    for (const ws of [...this.raw, ...this.combined]) ws.close(1001, 'server shutdown');
    this.wss.close();
  }
}
