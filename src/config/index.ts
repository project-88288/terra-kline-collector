import 'dotenv/config';
import type { PairAssets } from '../terra/types';

export type AttrEncoding = 'auto' | 'plain' | 'base64';

/** An on-chain pool whose swaps are collected into 1m candles under `symbol`. */
export interface Market {
  symbol: string;
  pairContract: string;
  assets: PairAssets;
}

/** A Binance spot market mirrored into 1m candles under its Binance symbol. */
export interface BinanceMarket {
  symbol: string;
  restUrls: string[];
}

/** A symbol priced as base market x quote market (OPZA/USDT = OPZA/LUNA x LUNA/USDT). */
export interface DerivedMarket {
  symbol: string;
  base: string;
  quote: string;
  pricePrecision: number;
}

export interface Config {
  /** Stored candle interval; every other interval is rolled up from it. */
  interval: '1m';
  /** OPZALUNA, from chain. */
  market: Market;
  /** LUNAUSDT, from Binance. */
  binance: BinanceMarket;
  /** OPZAUSDT = OPZALUNA x LUNAUSDT. */
  derived: DerivedMarket;
  dex: string;
  rpcUrls: string[];
  rpcWsUrls: string[];
  lcdUrls: string[];
  attrEncoding: AttrEncoding;
  requestTimeoutMs: number;
  pollIntervalMs: number;
  closeGraceMs: number;
  wsReconnectBaseMs: number;
  wsReconnectMaxMs: number;
  wsStaleMs: number;
  maxGapBlocks: number;
  maxRebuildMinutes: number;
  /** How often the live collector checks the three symbols line up (0 = never). */
  alignIntervalMs: number;
  /** How many closed minutes each alignment check covers. */
  alignWindowMinutes: number;
  pricePrecision: number;
  qtyPrecision: number;
  httpHost: string;
  httpPort: number;
  mysql: {
    host: string;
    port: number;
    user: string;
    password: string;
    database: string;
    poolSize: number;
  };
  logLevel: string;
}

class ConfigError extends Error {}

function str(name: string, def?: string): string {
  const v = process.env[name];
  if (v === undefined || v.trim() === '') {
    if (def !== undefined) return def;
    throw new ConfigError(`Missing required env var ${name}`);
  }
  return v.trim();
}

function int(name: string, def?: number, min = 0): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') {
    if (def !== undefined) return def;
    throw new ConfigError(`Missing required env var ${name}`);
  }
  if (!/^-?\d+$/.test(raw.trim())) throw new ConfigError(`${name} must be an integer, got "${raw}"`);
  const n = Number(raw);
  if (n < min) throw new ConfigError(`${name} must be >= ${min}`);
  return n;
}

function list(name: string, required: boolean): string[] {
  const raw = process.env[name] ?? '';
  const out = raw
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  if (required && out.length === 0) throw new ConfigError(`Missing required env var ${name}`);
  return out;
}

/** https://host[:port][/path] -> wss://host[:port][/path]/websocket */
export function rpcToWs(url: string): string {
  const u = new URL(url);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = u.pathname.replace(/\/+$/, '') + '/websocket';
  return u.toString();
}

export function loadConfig(): Config {
  const rpcUrls = list('RPC_URLS', true);
  const explicitWs = list('RPC_WS_URLS', false);
  const enc = str('EVENT_ATTR_ENCODING', 'auto') as AttrEncoding;
  if (!['auto', 'plain', 'base64'].includes(enc)) {
    throw new ConfigError('EVENT_ATTR_ENCODING must be auto|plain|base64');
  }
  const lunaDenom = str('LUNA_DENOM', 'uluna');
  const lunaDecimals = int('LUNA_DECIMALS', 6);
  const opza: Market = {
    symbol: str('SYMBOL', 'OPZALUNA').toUpperCase(),
    pairContract: str('PAIR_CONTRACT'),
    assets: { baseAsset: str('OPZA_ASSET'), baseDecimals: int('OPZA_DECIMALS', 6), quoteAsset: lunaDenom, quoteDecimals: lunaDecimals },
  };
  const binanceRest = list('BINANCE_REST_URLS', false);
  const binance: BinanceMarket = {
    symbol: 'LUNAUSDT',
    restUrls: binanceRest.length ? binanceRest : ['https://api.binance.com', 'https://data-api.binance.vision'],
  };
  const cfg: Config = {
    interval: '1m',
    market: opza,
    binance,
    derived: {
      symbol: 'OPZAUSDT',
      base: opza.symbol,
      quote: binance.symbol,
      pricePrecision: int('DERIVED_PRICE_PRECISION', 12, 0),
    },
    dex: str('DEX', 'astroport').toLowerCase(),
    rpcUrls,
    rpcWsUrls: explicitWs.length ? explicitWs : rpcUrls.map(rpcToWs),
    lcdUrls: list('LCD_URLS', true),
    attrEncoding: enc,
    requestTimeoutMs: int('REQUEST_TIMEOUT_MS', 10_000, 100),
    pollIntervalMs: int('POLL_INTERVAL_MS', 5_000, 500),
    closeGraceMs: int('CANDLE_CLOSE_GRACE_MS', 10_000, 0),
    wsReconnectBaseMs: int('WS_RECONNECT_BASE_MS', 1_000, 100),
    wsReconnectMaxMs: int('WS_RECONNECT_MAX_MS', 30_000, 100),
    wsStaleMs: int('WS_STALE_MS', 30_000, 5_000),
    maxGapBlocks: int('MAX_GAP_BLOCKS', 50_000, 1),
    maxRebuildMinutes: int('MAX_REBUILD_MINUTES', 10_080, 1),
    alignIntervalMs: int('ALIGN_INTERVAL_MS', 300_000, 0),
    alignWindowMinutes: int('ALIGN_WINDOW_MINUTES', 1_440, 1),
    pricePrecision: int('PRICE_PRECISION', 8, 0),
    qtyPrecision: int('QTY_PRECISION', 8, 0),
    httpHost: str('HTTP_HOST', '0.0.0.0'),
    httpPort: int('HTTP_PORT', 8080, 1),
    mysql: {
      host: str('MYSQL_HOST', '127.0.0.1'),
      port: int('MYSQL_PORT', 3306, 1),
      user: str('MYSQL_USER'),
      password: str('MYSQL_PASSWORD'),
      database: str('MYSQL_DATABASE'),
      poolSize: int('MYSQL_POOL_SIZE', 10, 1),
    },
    logLevel: str('LOG_LEVEL', 'info'),
  };
  if (opza.assets.baseAsset.startsWith('<') || opza.pairContract.startsWith('<')) {
    throw new ConfigError('OPZA_ASSET / PAIR_CONTRACT still contain placeholder values - edit .env');
  }
  if (opza.assets.baseAsset === lunaDenom) throw new ConfigError('OPZA_ASSET must differ from LUNA_DENOM');
  if ([binance.symbol, cfg.derived.symbol].includes(opza.symbol)) throw new ConfigError(`SYMBOL must not be ${opza.symbol}`);
  return cfg;
}
