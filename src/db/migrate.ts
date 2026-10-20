import fs from 'node:fs';
import path from 'node:path';
import mysql from 'mysql2/promise';
import type { Config } from '../config';
import type { Logger } from '../util/logger';

/** Locate migrations/ both from src/ (tsx) and dist/ (compiled). */
function migrationsDir(): string {
  const candidates = [
    path.resolve(__dirname, '../../migrations'),
    path.resolve(process.cwd(), 'migrations'),
  ];
  const dir = candidates.find((d) => fs.existsSync(d));
  if (!dir) throw new Error(`migrations directory not found (looked in ${candidates.join(', ')})`);
  return dir;
}

/** Apply every *.sql in migrations/ once, in name order, tracked in schema_migrations. */
export async function runMigrations(cfg: Config['mysql'], log: Logger): Promise<void> {
  const conn = await mysql.createConnection({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    password: cfg.password,
    database: cfg.database,
    multipleStatements: true,
  });
  try {
    await conn.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         name VARCHAR(255) NOT NULL PRIMARY KEY,
         applied_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP)`,
    );
    const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT name FROM schema_migrations');
    const done = new Set(rows.map((r) => r.name as string));
    const dir = migrationsDir();
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    for (const f of files) {
      if (done.has(f)) continue;
      log.info({ migration: f }, 'applying migration');
      await conn.query(fs.readFileSync(path.join(dir, f), 'utf8'));
      await conn.query('INSERT INTO schema_migrations (name) VALUES (?)', [f]);
    }
  } finally {
    await conn.end();
  }
}

// `node dist/db/migrate.js`
if (require.main === module) {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { loadConfig } = require('../config') as typeof import('../config');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createLogger } = require('../util/logger') as typeof import('../util/logger');
  const cfg = loadConfig();
  const log = createLogger(cfg.logLevel);
  runMigrations(cfg.mysql, log)
    .then(() => log.info('migrations complete'))
    .catch((err) => {
      log.error({ err }, 'migration failed');
      process.exit(1);
    });
}
