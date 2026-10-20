import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { backoffDelay } from '../util/time';
import type { Logger } from '../util/logger';

export interface WsOptions {
  baseDelayMs: number;
  maxDelayMs: number;
  staleMs: number;
  /** Rotate to the next endpoint after this many consecutive failures. */
  failoverAfter?: number;
}

/**
 * Tendermint/CometBFT `/websocket` subscriber with reconnect, exponential
 * backoff, endpoint failover and a silence watchdog.
 *
 * Events: 'connected'(url), 'disconnected'(reason), 'event'(subscriptionResult)
 */
export class TendermintWs extends EventEmitter {
  private ws: WebSocket | null = null;
  private idx = 0;
  private attempt = 0;
  private stopped = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private watchdog: NodeJS.Timeout | null = null;
  private lastMsgAt = 0;
  connected = false;

  constructor(
    private readonly urls: string[],
    private readonly queries: string[],
    private readonly log: Logger,
    private readonly opts: WsOptions,
  ) {
    super();
  }

  get endpoint(): string {
    return this.urls[this.idx];
  }

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    if (this.watchdog) clearInterval(this.watchdog);
    this.ws?.removeAllListeners();
    this.ws?.terminate();
    this.ws = null;
    this.connected = false;
  }

  private connect(): void {
    const url = this.urls[this.idx];
    this.log.info({ url, attempt: this.attempt }, 'ws: connecting');
    const ws = new WebSocket(url, { handshakeTimeout: 15_000, maxPayload: 64 * 1024 * 1024 });
    this.ws = ws;

    ws.on('open', () => {
      this.connected = true;
      this.lastMsgAt = Date.now();
      this.queries.forEach((query, i) =>
        ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'subscribe', id: i + 1, params: { query } })),
      );
      this.startWatchdog();
      this.log.info({ url }, 'ws: connected & subscribed');
      this.emit('connected', url);
    });

    ws.on('message', (buf) => {
      this.lastMsgAt = Date.now();
      let msg: any;
      try {
        msg = JSON.parse(buf.toString());
      } catch {
        return;
      }
      if (msg.error) {
        this.log.error({ error: msg.error }, 'ws: rpc error');
        ws.terminate();
        return;
      }
      if (msg.result?.data) {
        // Only a delivered subscription event proves the endpoint works; reset backoff then,
        // not on 'open' (a node that accepts and immediately drops would otherwise be hammered).
        this.attempt = 0;
        this.emit('event', msg.result);
      }
    });

    ws.on('ping', () => (this.lastMsgAt = Date.now()));
    ws.on('pong', () => (this.lastMsgAt = Date.now()));
    ws.on('error', (err) => this.log.warn({ url, err: err.message }, 'ws: error'));
    ws.on('close', (code, reason) => this.onClose(`close ${code} ${reason.toString()}`));
  }

  private startWatchdog(): void {
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = setInterval(() => {
      if (!this.ws) return;
      const silent = Date.now() - this.lastMsgAt;
      if (silent > this.opts.staleMs) {
        this.log.warn({ silentMs: silent }, 'ws: stale connection, forcing reconnect');
        this.ws.terminate();
      } else if (this.ws.readyState === WebSocket.OPEN) {
        this.ws.ping();
      }
    }, Math.min(10_000, this.opts.staleMs / 2));
  }

  private onClose(reason: string): void {
    if (this.watchdog) clearInterval(this.watchdog);
    this.ws?.removeAllListeners();
    this.ws = null;
    const wasConnected = this.connected;
    this.connected = false;
    if (wasConnected) this.emit('disconnected', reason);
    if (this.stopped) return;

    this.attempt++;
    if (this.urls.length > 1 && this.attempt >= (this.opts.failoverAfter ?? 2)) {
      this.idx = (this.idx + 1) % this.urls.length;
    }
    const delay = backoffDelay(this.attempt - 1, this.opts.baseDelayMs, this.opts.maxDelayMs);
    this.log.warn({ reason, nextUrl: this.urls[this.idx], delayMs: delay }, 'ws: disconnected, reconnecting');
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }
}
