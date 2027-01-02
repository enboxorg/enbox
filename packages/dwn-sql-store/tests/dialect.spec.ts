import type { DwnDatabaseType } from '../src/types.js';
import type { Transaction } from 'kysely';

import { join } from 'node:path';
import { TestDataGenerator } from '@enbox/dwn-sdk-js/testing';
import { tmpdir } from 'node:os';
import { createBunSqliteDatabase, SQLITE_LOCK_KEY } from '../src/dialect/bun-sqlite-adapter.js';
import { describe, expect, it } from 'bun:test';
import { executeWithTransaction, isRetryableTransactionError, retryDelayMs } from '../src/utils/transaction.js';
import { existsSync, unlinkSync } from 'node:fs';
import { getTestSqliteDialect, testMysqlDialect, testPostgresDialect, testSqliteDialect } from './test-dialects.js';
import { Kysely, sql } from 'kysely';

function unlinkIfExists(path: string): void {
  if (existsSync(path)) {
    unlinkSync(path);
  }
}

describe('Dialect tests', () => {
  const databaseDialects = [testMysqlDialect, testPostgresDialect, testSqliteDialect];
  for (const dialect of databaseDialects) {
    it(`hasTable() should work: ${dialect.name}`, async () => {
      const database = new Kysely<DwnDatabaseType>({ dialect });

      const randomTableName = `test_table_${TestDataGenerator.randomString(10)}`;

      let tableExists = await dialect.hasTable(database, randomTableName);
      expect(tableExists).toBe(false);

      await database.schema
        .createTable(randomTableName)
        .addColumn('anyColumn', 'text')
        .execute();

      tableExists = await dialect.hasTable(database, randomTableName);
      expect(tableExists).toBe(true);

      await database.schema.dropTable(randomTableName).execute();

      tableExists = await dialect.hasTable(database, randomTableName);
      expect(tableExists).toBe(false);
    });

    if (dialect.name === 'MySQL' || dialect.name === 'PostgreSQL') {
      it(`hasTable() should ignore identically named tables in sibling schemas: ${dialect.name}`, async () => {
        const database = new Kysely<DwnDatabaseType>({ dialect });
        const siblingSchema = `other_dialect_${Date.now()}_${Math.floor(Math.random() * 10_000)}`;
        const tableName = `scoped_table_${TestDataGenerator.randomString(8)}`;

        try {
          if (dialect.name === 'MySQL') {
            await sql`CREATE DATABASE ${sql.id(siblingSchema)}`.execute(database);
            await sql`CREATE TABLE ${sql.id(siblingSchema)}.${sql.id(tableName)} (id integer)`.execute(database);
          } else {
            await sql`CREATE SCHEMA ${sql.id(siblingSchema)}`.execute(database);
            await sql`CREATE TABLE ${sql.id(siblingSchema)}.${sql.id(tableName)} (id integer)`.execute(database);
          }

          // Must NOT see the sibling schema's table from the active schema.
          expect(await dialect.hasTable(database, tableName)).toBe(false);

          await database.schema.createTable(tableName).addColumn('id', 'integer').execute();
          expect(await dialect.hasTable(database, tableName)).toBe(true);

          await database.schema.dropTable(tableName).execute();
          expect(await dialect.hasTable(database, tableName)).toBe(false);
        } finally {
          if (dialect.name === 'MySQL') {
            await sql`DROP DATABASE IF EXISTS ${sql.id(siblingSchema)}`.execute(database);
          } else {
            await sql`DROP SCHEMA IF EXISTS ${sql.id(siblingSchema)} CASCADE`.execute(database);
          }
          await database.destroy();
        }
      });
    }

    if (dialect.name === 'PostgreSQL') {
      it('hasTable() should resolve tables visible via search_path (e.g. app, public) while ignoring hidden schemas', async () => {
        const database = new Kysely<DwnDatabaseType>({ dialect });
        const appSchema = `app_sp_${Date.now()}_${Math.floor(Math.random() * 10_000)}`;
        const hiddenSchema = `hidden_sp_${Date.now()}_${Math.floor(Math.random() * 10_000)}`;
        const publicTable = `publicVisible_${TestDataGenerator.randomString(6)}`;
        const hiddenTable = `hiddenOnly_${TestDataGenerator.randomString(6)}`;

        try {
          await sql`CREATE SCHEMA ${sql.id(appSchema)}`.execute(database);
          await sql`CREATE SCHEMA ${sql.id(hiddenSchema)}`.execute(database);
          await sql`CREATE TABLE public.${sql.id(publicTable)} (id integer)`.execute(database);
          await sql`CREATE TABLE ${sql.id(hiddenSchema)}.${sql.id(hiddenTable)} (id integer)`.execute(database);

          await database.transaction().execute(async (tx): Promise<void> => {
            await sql`SET LOCAL search_path TO ${sql.id(appSchema)}, public`.execute(tx);
            expect(await dialect.hasTable(tx, publicTable)).toBe(true);
            expect(await dialect.hasTable(tx, hiddenTable)).toBe(false);
          });
        } finally {
          await sql`DROP TABLE IF EXISTS public.${sql.id(publicTable)}`.execute(database);
          await sql`DROP SCHEMA IF EXISTS ${sql.id(appSchema)} CASCADE`.execute(database);
          await sql`DROP SCHEMA IF EXISTS ${sql.id(hiddenSchema)} CASCADE`.execute(database);
          await database.destroy();
        }
      });
    }

    it(`executeWithTransaction() should rethrow errors: ${dialect.name}`,
      async (): Promise<void> => {
        const database = new Kysely<DwnDatabaseType>({ dialect });
        const operation = async (_transaction): Promise<void> => {
          throw new Error('Some error');
        };

        const executePromise = executeWithTransaction(database, operation);
        await expect(executePromise).rejects.toThrow('Some error');
      });
  }

  it('executeWithTransaction() should retry transient transaction errors', async () => {
    let attempts = 0;
    const deadlock = new Error('Deadlock found when trying to get lock');
    (deadlock as any).errno = 1213;

    const database = {
      transaction: (): { execute<T>(operation: (transaction: Transaction<DwnDatabaseType>) => Promise<T>): Promise<T> } => ({
        execute: async <T>(operation: (transaction: Transaction<DwnDatabaseType>) => Promise<T>): Promise<T> => {
          attempts++;
          if (attempts < 3) {
            throw deadlock;
          }
          return operation({} as Transaction<DwnDatabaseType>);
        },
      }),
    } as Kysely<DwnDatabaseType>;

    await expect(executeWithTransaction(database, async (): Promise<string> => 'ok')).resolves.toBe('ok');
    expect(attempts).toBe(3);
  });

  it('retryDelayMs() should apply bounded jittered backoff', () => {
    const cases = [
      { attempt: 1, min: 5, max: 10 },
      { attempt: 2, min: 10, max: 20 },
      { attempt: 10, min: 50, max: 100 },
    ];

    for (const testCase of cases) {
      for (let i = 0; i < 20; i++) {
        const delay = retryDelayMs(testCase.attempt);
        expect(delay).toBeGreaterThanOrEqual(testCase.min);
        expect(delay).toBeLessThanOrEqual(testCase.max);
      }
    }
  });

  it('executeWithTransaction() should stop retrying after maxAttempts', async () => {
    let attempts = 0;
    const deadlock = new Error('Deadlock found when trying to get lock');
    (deadlock as any).errno = 1213;

    const database = {
      transaction: (): { execute<T>(operation: (transaction: Transaction<DwnDatabaseType>) => Promise<T>): Promise<T> } => ({
        execute: async <T>(): Promise<T> => {
          attempts++;
          throw deadlock;
        },
      }),
    } as Kysely<DwnDatabaseType>;

    await expect(executeWithTransaction(database, async (): Promise<string> => 'ok', { maxAttempts: 2 }))
      .rejects.toThrow('Deadlock found');
    expect(attempts).toBe(2);
  });

  it('isRetryableTransactionError() should not match unique constraint errors', () => {
    const duplicate = new Error('duplicate key value violates unique constraint "index_tenant_messageCid"');
    (duplicate as any).code = '23505';

    expect(isRetryableTransactionError(duplicate)).toBe(false);
  });

  it('createBunSqliteDatabase() should configure file-backed write databases for contention and attach per-file lock keys', () => {
    const path = join(tmpdir(), `enbox-sqlite-${TestDataGenerator.randomString(10)}.db`);
    const database1 = createBunSqliteDatabase(path);
    const database2 = createBunSqliteDatabase(path);
    const mem1 = createBunSqliteDatabase(':memory:');
    const mem2 = createBunSqliteDatabase(':memory:');

    try {
      const timeout = database1.prepare('PRAGMA busy_timeout').all([])[0] as { timeout: number };
      const journalMode = database1.prepare('PRAGMA journal_mode').all([])[0] as { journal_mode: string };

      expect(timeout.timeout).toBe(5_000);
      expect(journalMode.journal_mode).toBe('wal');
      expect(database1[SQLITE_LOCK_KEY]).toBe(database2[SQLITE_LOCK_KEY]);
      expect(mem1[SQLITE_LOCK_KEY]).not.toBe(mem2[SQLITE_LOCK_KEY]);
    } finally {
      database1.close();
      database2.close();
      mem1.close();
      mem2.close();
      unlinkIfExists(path);
      unlinkIfExists(`${path}-shm`);
      unlinkIfExists(`${path}-wal`);
    }
  });

  it('SqliteDialect should hold the per-file write queue across a failed COMMIT until rollback so queued handles do not stall', async () => {
    const path = join(tmpdir(), `enbox-sqlite-commit-fail-${TestDataGenerator.randomString(10)}.db`);
    const dbA = new Kysely<any>({ dialect: getTestSqliteDialect(path) });
    const dbB = new Kysely<any>({ dialect: getTestSqliteDialect(path) });

    try {
      await sql.raw('PRAGMA foreign_keys = ON').execute(dbA);
      await sql.raw('CREATE TABLE parent (id INTEGER PRIMARY KEY)').execute(dbA);
      await sql.raw('CREATE TABLE child (id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)').execute(dbA);

      const startedAt = Date.now();
      for (let round = 0; round < 3; round += 1) {
        let queuedWrite!: Promise<void>;
        await expect(
          dbA.transaction().execute(async (tx) => {
            await sql`INSERT INTO child VALUES (999)`.execute(tx);
            queuedWrite = sql.raw('INSERT INTO parent DEFAULT VALUES').execute(dbB).then((): void => {});
            await new Promise((resolve) => setTimeout(resolve, 15));
          })
        ).rejects.toThrow(/FOREIGN KEY/i);

        await expect(queuedWrite).resolves.toBeUndefined();
      }

      // Without holding queue ownership until rollback, each failed COMMIT stalls the queued handle for 5_000ms.
      expect(Date.now() - startedAt).toBeLessThan(2_000);
      const parents = await sql<{ id: number }>`SELECT id FROM parent`.execute(dbB);
      expect(parents.rows).toHaveLength(3);
    } finally {
      await dbA.destroy().catch((): void => {});
      await dbB.destroy().catch((): void => {});
      unlinkIfExists(path);
      unlinkIfExists(`${path}-shm`);
      unlinkIfExists(`${path}-wal`);
    }
  });
});
