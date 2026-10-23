import { FailoverHttp } from './http';
import { spotFromPool } from './events';
import type { Decimal } from '../util/decimal';
import type { Logger } from '../util/logger';
import type { PairAssets } from './types';

export class LcdClient {
  private readonly http: FailoverHttp;
  constructor(urls: string[], timeoutMs: number, log: Logger) {
    this.http = new FailoverHttp('lcd', urls, timeoutMs, log);
  }

  async smartQuery<T>(contract: string, msg: unknown): Promise<T> {
    const q = Buffer.from(JSON.stringify(msg)).toString('base64');
    const r = await this.http.request<{ data: T }>(
      `/cosmwasm/wasm/v1/contract/${contract}/smart/${encodeURIComponent(q)}`,
    );
    return r.data;
  }

  /** Spot price (quote per base) from the pair's reserves. */
  async spotPrice(pairContract: string, assets: PairAssets): Promise<Decimal> {
    const pool = await this.smartQuery<unknown>(pairContract, { pool: {} });
    const p = spotFromPool(pool, assets);
    if (!p) throw new Error(`pool query did not contain both ${assets.baseAsset} and ${assets.quoteAsset}`);
    return p;
  }
}
