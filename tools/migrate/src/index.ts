import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { adminDatabaseUrl, databaseUrlFor, logger } from '@pariksha/platform';

const { Client } = pg;

const SERVICES = [
  'identity',
  'application',
  'payment',
  'allocation',
  'admitcard',
  'scanning',
  'scoring',
  'notification',
  'readmodel',
] as const;

function databaseName(url: string): string {
  return new URL(url).pathname.replace(/^\//, '');
}

async function ensureDatabase(name: string): Promise<void> {
  const client = new Client({ connectionString: adminDatabaseUrl() });
  await client.connect();
  try {
    const exists = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [name]);
    if (exists.rowCount === 0) {
      await client.query(`CREATE DATABASE "${name}"`);
      logger.info({ database: name }, 'created database');
    }
  } finally {
    await client.end();
  }
}

async function applyService(service: string): Promise<void> {
  const url = databaseUrlFor(service as Exclude<typeof SERVICES[number], never>);
  const name = databaseName(url);
  await ensureDatabase(name);

  const client = new Client({ connectionString: url });
  await client.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version text PRIMARY KEY,
        applied_at timestamptz NOT NULL DEFAULT now()
      )
    `);

    const common = fs.readFileSync(
      path.join(process.cwd(), 'packages/platform/sql/common.sql'),
      'utf8'
    );
    await client.query(common);

    const dir = path.join(process.cwd(), 'services', service, 'migrations');
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    for (const file of files) {
      const applied = await client.query(
        'SELECT 1 FROM schema_migrations WHERE version = $1',
        [file]
      );
      if (applied.rowCount && applied.rowCount > 0) continue;
      const sql = fs.readFileSync(path.join(dir, file), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
        await client.query('COMMIT');
        logger.info({ service, migration: file }, 'migration applied');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    }
  } finally {
    await client.end();
  }
}

async function main(): Promise<void> {
  for (const service of SERVICES) {
    await applyService(service);
  }
  logger.info('all migrations applied');
}

main().catch((error) => {
  logger.error({ err: error }, 'migration failed');
  process.exit(1);
});
