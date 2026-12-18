import Cursor from 'pg-cursor';
import pg from 'pg';

import { createBunSqliteDatabase } from '../src/dialect/bun-sqlite-adapter.js';
import { createPool } from 'mysql2';
import { MysqlDialect } from '../src/dialect/mysql-dialect.js';
import { PostgresDialect } from '../src/dialect/postgres-dialect.js';
import { SqliteDialect } from '../src/dialect/sqlite-dialect.js';

export const testMysqlDialect = new MysqlDialect({
  pool: async (): Promise<ReturnType<typeof createPool>> => createPool({
    host                    : 'localhost',
    port                    : 3306,
    database                : 'dwn',
    user                    : 'root',
    password                : 'dwn',
    // Local/CI MySQL 8 test containers run over loopback without TLS using
    // caching_sha2_password; mysql2@3.27+ disables public-key retrieval by default.
    allowPublicKeyRetrieval : true,
    // Disable mysql2's setTimeout-based connectTimeout in tests so Sinon fake timer
    // ticks (e.g. resumable-tasks tests) do not prematurely fire connect ETIMEDOUT.
    connectTimeout          : 0,
  })
});

export const testPostgresDialect = new PostgresDialect({
  pool: async (): Promise<pg.Pool> => new pg.Pool({
    host     : 'localhost',
    port     : 5432,
    database : 'dwn',
    user     : 'root',
    password : 'dwn'
  }),
  cursor: Cursor
});

export const testSqliteDialect = new SqliteDialect({
  database: async (): Promise<ReturnType<typeof createBunSqliteDatabase>> => createBunSqliteDatabase('dwn.sqlite', { create: true }),
});

/**
 * Creates a fresh SQLite dialect with the given database file name.
 * Useful for tests that need an isolated database (e.g., DataStoreS3 tests).
 */
export function getTestSqliteDialect(filename = 'dwn-s3-test.sqlite'): SqliteDialect {
  return new SqliteDialect({
    database: async (): Promise<ReturnType<typeof createBunSqliteDatabase>> => createBunSqliteDatabase(filename, { create: true }),
  });
}
