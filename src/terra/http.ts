import type { Logger } from '../util/logger';

/**
 * Tries each base URL in order, starting from the one that last worked.
 * A URL that fails is skipped for the rest of the attempt; the "sticky"
 * index moves so the next call starts from the endpoint that answered.
 */
export class FailoverHttp {
  private idx = 0;
  constructor(
    private readonly name: string,
    private readonly urls: string[],
    private readonly timeoutMs: number,
    private readonly log: Logger,
  ) {
    if (urls.length === 0) throw new Error(`${name}: no endpoints configured`);
  }

  get current(): string {
    return this.urls[this.idx];
  }

  /**
   * `reject` may turn a parsed answer into a failure (return the reason) so the
   * next endpoint is tried, e.g. a node that refuses a query the others serve.
   */
  async request<T>(path: string, init?: RequestInit, reject?: (json: T) => string | null): Promise<T> {
    let lastErr: unknown;
    for (let i = 0; i < this.urls.length; i++) {
      const at = (this.idx + i) % this.urls.length;
      const base = this.urls[at];
      try {
        const res = await fetch(base + path, { ...init, signal: AbortSignal.timeout(this.timeoutMs) });
        const text = await res.text();
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
        const json = JSON.parse(text) as T;
        const refused = reject?.(json);
        if (refused) throw new Error(refused);
        if (at !== this.idx) {
          this.log.warn({ endpoint: base, previous: this.urls[this.idx] }, `${this.name}: switched endpoint`);
          this.idx = at;
        }
        return json;
      } catch (err) {
        lastErr = err;
        this.log.warn({ endpoint: base, err: (err as Error).message, path: path.slice(0, 120) }, `${this.name}: request failed`);
      }
    }
    throw new Error(`${this.name}: all endpoints failed: ${(lastErr as Error)?.message}`);
  }
}
