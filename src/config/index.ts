import 'dotenv/config';

export type AttrEncoding = 'auto' | 'plain' | 'base64';

export interface Config {
  symbol: string;
  interval: '1m';
  opzaAsset: string;
  opzaDecimals: number;
  lunaDenom: string;
  lunaDecimals: number;
  pairContract: string;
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
  const cfg: Config = {
    symbol: str('SYMBOL', 'OPZALUNA').toUpperCase(),
    interval: '1m',
    opzaAsset: str('OPZA_ASSET'),
    opzaDecimals: int('OPZA_DECIMALS', 6),
    lunaDenom: str('LUNA_DENOM', 'uluna'),
    lunaDecimals: int('LUNA_DECIMALS', 6),
    pairContract: str('PAIR_CONTRACT'),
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
  if (cfg.opzaAsset.startsWith('<') || cfg.pairContract.startsWith('<')) {
    throw new ConfigError('OPZA_ASSET / PAIR_CONTRACT still contain placeholder values - edit .env');
  }
  if (cfg.opzaAsset === cfg.lunaDenom) throw new ConfigError('OPZA_ASSET must differ from LUNA_DENOM');
  return cfg;
}
