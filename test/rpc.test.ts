import { describe, expect, it } from 'vitest';
import { BlockUnavailableError, RpcClient, RpcError } from '../src/terra/rpc';
import { createLogger } from '../src/util/logger';

const T0 = Date.parse('2026-01-01T00:00:00Z');
const BLOCK_MS = 6_000;

interface FakeNode {
  /** earliest_block_height as reported by /status */
  earliest: string;
  latest: number;
  /** below this the node answers with an error (CometBFT "lowest height is N") */
  lowest?: number;
  /** below this (but >= lowest) the node answers with a null header, like pruned polkachu */
  servedFrom?: number;
}

/** RpcClient with `call` stubbed: block h has time T0 + (h - 1) * 6s. */
function fakeRpc({ earliest, latest, lowest = 1, servedFrom = lowest }: FakeNode): RpcClient {
  const rpc = new RpcClient(['http://unused'], 1_000, createLogger('silent'));
  const iso = (h: number) => new Date(T0 + (h - 1) * BLOCK_MS).toISOString();
  (rpc as any).call = async (method: string, params: { height?: string }) => {
    if (method === 'status') {
      return {
        sync_info: { latest_block_height: String(latest), latest_block_time: iso(latest), earliest_block_height: earliest },
      };
    }
    const h = Number(params.height);
    if (h <= 0) throw new RpcError(`rpc ${method}: Internal error height must be greater than 0, but got ${h}`);
    if (h < lowest) throw new RpcError(`rpc ${method}: Internal error height ${h} is not available, lowest height is ${lowest}`);
    if (h > latest) throw new RpcError(`rpc ${method}: Internal error height ${h} must be less than or equal to the current blockchain height ${latest}`);
    const header = h < servedFrom ? null : { time: iso(h) };
    return method === 'header' ? { header } : { block: header && { header } };
  };
  return rpc;
}

describe('RpcClient.heightAtOrAfter', () => {
  it('finds the first block at or after the target', async () => {
    const rpc = fakeRpc({ earliest: '500', latest: 1_000, lowest: 500 });
    expect(await rpc.heightAtOrAfter(T0 + 699 * BLOCK_MS + 1)).toBe(701);
    expect(await rpc.heightAtOrAfter(T0)).toBe(500);
    expect(await rpc.heightAtOrAfter(T0 + 1_000 * BLOCK_MS)).toBe(1_001);
  });

  it('handles archive nodes that report earliest_block_height 0', async () => {
    const rpc = fakeRpc({ earliest: '0', latest: 1_000 });
    expect(await rpc.heightAtOrAfter(T0 + 99 * BLOCK_MS)).toBe(100);
    expect(await rpc.heightAtOrAfter(T0 - 1)).toBe(1);
  });

  it('finds the lowest served block when the node misreports it', async () => {
    // polkachu: reports 0, errors below `lowest`, and returns null headers up to `servedFrom`
    const rpc = fakeRpc({ earliest: '0', latest: 1_000, lowest: 300, servedFrom: 777 });
    expect(await rpc.heightAtOrAfter(T0)).toBe(777);
    expect(await rpc.heightAtOrAfter(T0 + 899 * BLOCK_MS)).toBe(900);
  });
});

describe('RpcClient.blockTime', () => {
  it('reports unavailable heights as BlockUnavailableError', async () => {
    const rpc = fakeRpc({ earliest: '0', latest: 1_000, lowest: 300, servedFrom: 777 });
    await expect(rpc.blockTime(0)).rejects.toBeInstanceOf(BlockUnavailableError);
    await expect(rpc.blockTime(100)).rejects.toBeInstanceOf(BlockUnavailableError);
    await expect(rpc.blockTime(500)).rejects.toBeInstanceOf(BlockUnavailableError);
    expect(await rpc.blockTime(777)).toBe(T0 + 776 * BLOCK_MS);
  });
});

describe('RpcClient.txsForContract', () => {
  it('fails over to the next endpoint when a node refuses the range query', async () => {
    const seen: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      seen.push(url);
      const body = url.includes('refuses')
        ? { jsonrpc: '2.0', id: 1, error: { code: -32701, message: 'please specify tx.height event with strict equality' } }
        : { jsonrpc: '2.0', id: 1, result: { txs: [{ hash: 'A', height: '5', index: 0, tx_result: { code: 0, events: [] } }], total_count: '1' } };
      return new Response(JSON.stringify(body));
    }) as typeof fetch;
    try {
      const rpc = new RpcClient(['http://refuses', 'http://serves'], 1_000, createLogger('silent'));
      const txs = [];
      for await (const tx of rpc.txsForContract('terra1pair', 1, 10)) txs.push(tx);
      expect(txs.map((t) => t.hash)).toEqual(['A']);
      expect(seen).toEqual(['http://refuses', 'http://serves']);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  it('still reports block errors as BlockUnavailableError (no failover for block queries)', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'height 5 is not available' } }))) as typeof fetch;
    try {
      const rpc = new RpcClient(['http://a'], 1_000, createLogger('silent'));
      await expect(rpc.blockTime(5)).rejects.toBeInstanceOf(BlockUnavailableError);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
