import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { Config } from './config.js';

export type Db = pg.Pool | pg.PoolClient;

pg.types.setTypeParser(pg.types.builtins.NUMERIC, Number);
pg.types.setTypeParser(pg.types.builtins.INT8, Number);

export function createPool(
  c: Pick<Config, 'DATABASE_URL' | 'DATABASE_SSL' | 'DB_POOL_MAX'>,
): pg.Pool {
  return new pg.Pool({
    connectionString: c.DATABASE_URL,
    max: c.DB_POOL_MAX,
    ssl: c.DATABASE_SSL ? { rejectUnauthorized: true } : undefined,
    statement_timeout: 10_000,
    connectionTimeoutMillis: 10_000,
  });
}

export async function tx<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (e) {
    await client.query('ROLLBACK').catch((err: Error) => (broken = err));
    throw e;
  } finally {
    client.release(broken);
  }
}

const MIGRATIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../migrations');

/** Applies pending migrations in order, each in its own transaction, under an advisory lock. */
export async function migrate(pool: pg.Pool): Promise<string[]> {
  const applied: string[] = [];
  const lock = await pool.connect();
  try {
    await lock.query('SELECT pg_advisory_lock(727001)');
    await lock.query(
      'CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const done = new Set(
      (await lock.query('SELECT name FROM schema_migrations')).rows.map((r) => r.name),
    );
    for (const f of (await readdir(MIGRATIONS)).filter((n) => n.endsWith('.sql')).sort()) {
      if (done.has(f)) continue;
      const sql = await readFile(path.join(MIGRATIONS, f), 'utf8');
      await tx(pool, async (c) => {
        await c.query(sql);
        await c.query('INSERT INTO schema_migrations (name) VALUES ($1)', [f]);
      });
      applied.push(f);
    }
  } finally {
    await lock.query('SELECT pg_advisory_unlock(727001)').catch(() => undefined);
    lock.release();
  }
  return applied;
}
