import mysql from 'mysql2/promise';
import type { Config } from '../config';

export function createPool(cfg: Config['mysql']): mysql.Pool {
  return mysql.createPool({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
    connectionLimit: cfg.poolSize,
    waitForConnections: true,
    enableKeepAlive: true,
    timezone: 'Z',
    // DECIMAL columns come back as strings -> straight into decimal.js, never floats.
    decimalNumbers: false,
    supportBigNumbers: true,
    bigNumberStrings: false,
  });
}
