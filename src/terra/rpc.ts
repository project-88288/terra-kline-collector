import { FailoverHttp } from './http';
import { parseChainTime } from '../util/time';
import type { Logger } from '../util/logger';
import type { AbciEvent } from './types';

export interface TxSearchItem {
  hash: string;
  height: string;
  index: number;
  tx_result: { code: number; events: AbciEvent[] };
}

/** Tendermint/CometBFT JSON-RPC over HTTP (POST), with endpoint failover. */
export class RpcClient {
  private readonly http: FailoverHttp;
  private id = 0;
  private readonly timeCache = new Map<number, number>();
  private readonly cacheLimit = 5_000;

  constructor(urls: string[], timeoutMs: number, log: Logger) {
    this.http = new FailoverHttp('rpc', urls, timeoutMs, log);
  }

  private async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const body = JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params });
    const res = await this.http.request<{ result?: T; error?: { message: string; data?: string } }>('', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    if (res.error) throw new Error(`rpc ${method}: ${res.error.message} ${res.error.data ?? ''}`);
    return res.result as T;
  }

  async status(): Promise<{ latestHeight: number; latestTimeMs: number; earliestHeight: number }> {
    const r = await this.call<any>('status');
    const s = r.sync_info;
    return {
      latestHeight: Number(s.latest_block_height),
      latestTimeMs: parseChainTime(s.latest_block_time),
      earliestHeight: Number(s.earliest_block_height ?? 1),
    };
  }

  rememberBlockTime(height: number, timeMs: number): void {
    this.timeCache.set(height, timeMs);
    if (this.timeCache.size > this.cacheLimit) {
      const first = this.timeCache.keys().next().value as number;
      this.timeCache.delete(first);
    }
  }

  /** Block time in ms. Uses `header` (CometBFT >= 0.37) and falls back to `block`. */
  async blockTime(height: number): Promise<number> {
    const cached = this.timeCache.get(height);
    if (cached !== undefined) return cached;
    let time: string;
    try {
      const r = await this.call<any>('header', { height: String(height) });
      time = r.header.time;
    } catch {
      const r = await this.call<any>('block', { height: String(height) });
      time = r.block.header.time;
    }
    const ms = parseChainTime(time);
    this.rememberBlockTime(height, ms);
    return ms;
  }

  /** All txs touching `contract` in [fromHeight, toHeight], ascending. */
  async *txsForContract(contract: string, fromHeight: number, toHeight: number, perPage = 100): AsyncGenerator<TxSearchItem> {
    const query = `wasm._contract_address='${contract}' AND tx.height>=${fromHeight} AND tx.height<=${toHeight}`;
    let page = 1;
    for (;;) {
      const r = await this.call<{ txs: TxSearchItem[]; total_count: string }>('tx_search', {
        query,
        prove: false,
        page: String(page),
        per_page: String(perPage),
        order_by: 'asc',
      });
      for (const tx of r.txs ?? []) yield tx;
      const total = Number(r.total_count ?? 0);
      if (page * perPage >= total || (r.txs ?? []).length === 0) return;
      page++;
    }
  }

  /** First height whose block time >= targetMs (binary search). */
  async heightAtOrAfter(targetMs: number): Promise<number> {
    const st = await this.status();
    let lo = st.earliestHeight;
    let hi = st.latestHeight;
    if ((await this.blockTime(lo)) >= targetMs) return lo;
    if (st.latestTimeMs < targetMs) return hi + 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if ((await this.blockTime(mid)) >= targetMs) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }
}
