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

/** The node answered, but with a JSON-RPC error (as opposed to a transport failure). */
export class RpcError extends Error {}

/** The node does not serve this height (pruned, not yet produced, or <= 0). */
export class BlockUnavailableError extends Error {
  constructor(readonly height: number) {
    super(`block ${height} is not available on this node`);
  }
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

  /**
   * With `failover`, a JSON-RPC error counts as an endpoint failure and the next
   * endpoint is tried (some nodes, e.g. publicnode, refuse range tx_search
   * queries the others serve). Without it the error is thrown as RpcError.
   */
  private async call<T>(method: string, params: Record<string, unknown> = {}, failover = false): Promise<T> {
    type Res = { result?: T; error?: { message: string; data?: string } };
    const body = JSON.stringify({ jsonrpc: '2.0', id: ++this.id, method, params });
    const res = await this.http.request<Res>(
      '',
      { method: 'POST', headers: { 'content-type': 'application/json' }, body },
      failover ? (r) => (r.error ? `rpc ${method}: ${r.error.message} ${r.error.data ?? ''}` : null) : undefined,
    );
    if (res.error) throw new RpcError(`rpc ${method}: ${res.error.message} ${res.error.data ?? ''}`);
    return res.result as T;
  }

  async status(): Promise<{ latestHeight: number; latestTimeMs: number; earliestHeight: number }> {
    const r = await this.call<any>('status');
    const s = r.sync_info;
    return {
      latestHeight: Number(s.latest_block_height),
      latestTimeMs: parseChainTime(s.latest_block_time),
      // archive nodes (e.g. polkachu) report earliest_block_height "0", which no block query accepts
      earliestHeight: Math.max(1, Number(s.earliest_block_height ?? 1) || 1),
    };
  }

  rememberBlockTime(height: number, timeMs: number): void {
    this.timeCache.set(height, timeMs);
    if (this.timeCache.size > this.cacheLimit) {
      const first = this.timeCache.keys().next().value as number;
      this.timeCache.delete(first);
    }
  }

  /**
   * Block time in ms. Uses `header` (CometBFT >= 0.37) and falls back to `block`.
   * Throws BlockUnavailableError when the node does not serve the height; some
   * pruned nodes answer with a null header instead of an error.
   */
  async blockTime(height: number): Promise<number> {
    const cached = this.timeCache.get(height);
    if (cached !== undefined) return cached;
    let header: { time: string } | null | undefined;
    try {
      header = (await this.call<any>('header', { height: String(height) }))?.header;
    } catch {
      // older nodes have no `header` method
    }
    if (!header) {
      try {
        header = (await this.call<any>('block', { height: String(height) }))?.block?.header;
      } catch (err) {
        if (err instanceof RpcError) throw new BlockUnavailableError(height);
        throw err;
      }
    }
    if (!header) throw new BlockUnavailableError(height);
    const ms = parseChainTime(header.time);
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
      }, true);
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
    // some nodes misreport earliest_block_height (e.g. 0, or below what they actually serve)
    if (!(await this.hasBlock(lo))) lo = await this.lowestServedHeight(lo, hi);
    if ((await this.blockTime(lo)) >= targetMs) return lo;
    if (st.latestTimeMs < targetMs) return hi + 1;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if ((await this.blockTime(mid)) >= targetMs) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  private async hasBlock(height: number): Promise<boolean> {
    try {
      await this.blockTime(height);
      return true;
    } catch (err) {
      if (err instanceof BlockUnavailableError) return false;
      throw err;
    }
  }

  /** Lowest height in (lo, hi] the node serves, given it does not serve `lo` but serves `hi`. */
  private async lowestServedHeight(lo: number, hi: number): Promise<number> {
    while (hi - lo > 1) {
      const mid = Math.floor((lo + hi) / 2);
      if (await this.hasBlock(mid)) hi = mid;
      else lo = mid;
    }
    return hi;
  }
}
