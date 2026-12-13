import { join } from 'node:path';
import pg from 'pg';
import { tmpdir } from 'node:os';
import { describe, expect, it, spyOn } from 'bun:test';
import { Kysely, sql, SqliteDriver } from 'kysely';
import { mkdtempSync, rmSync } from 'node:fs';

import { config as defaultConfig } from '../src/config.js';
import {
  BackendTypes,
  createServerDatabase,
  getDialectFromUrl,
  makePostgresPoolEndIdempotent,
  runServerMigrationsIfNeeded,
} from '../src/storage.js';

describe('storage', () => {
  describe('getDialectFromUrl()', () => {
    it.each([
      ['SqliteDialect', 'sqlite://'],
      ['MysqlDialect', 'mysql://user:pass@localhost:3306/db'],
      ['PostgresDialect', 'postgres://user:pass@localhost:5432/db'],
    ] as const)('should return a %s for its URL scheme', (_name, url) => {
      const dialect = getDialectFromUrl(new URL(url));
      expect(dialect).toBeDefined();
    });

    it('should throw for an unsupported module', () => {
      expect(() => getDialectFromUrl(new URL('redis://localhost:6379'))).toThrow('Unsupported database protocol');
    });
  });

  describe('BackendTypes', () => {
    it('should have the expected enum values', () => {
      expect(BackendTypes.LEVEL).toBe('level');
      expect(BackendTypes.SQLITE).toBe('sqlite');
      expect(BackendTypes.MYSQL).toBe('mysql');
      expect(BackendTypes.POSTGRES).toBe('postgres');
    });
  });

  describe('makePostgresPoolEndIdempotent()', () => {
    it('should share one shutdown across concurrent Kysely-style callers', async () => {
      let endCalls = 0;
      let releaseEnd!: () => void;
      const ending = new Promise<void>((resolve): void => {
        releaseEnd = resolve;
      });
      const fakePool = {
        end: (): Promise<void> => {
          endCalls++;
          return ending;
        },
      };

      makePostgresPoolEndIdempotent(fakePool);
      const first = fakePool.end();
      const second = fakePool.end();

      expect(first).toBe(second);
      expect(endCalls).toBe(1);
      releaseEnd();
      await Promise.all([first, second]);
    });

    it('should evict before ending and memoize a rejected shutdown', async () => {
      const order: string[] = [];
      const failure = new Error('shutdown failed');
      const fakePool = {
        end: (): Promise<void> => {
          order.push('end');
          return Promise.reject(failure);
        },
      };
      makePostgresPoolEndIdempotent(fakePool, (): void => {
        order.push('evict');
      });

      const first = fakePool.end();
      expect(order).toEqual(['evict', 'end']);
      await expect(first).rejects.toBe(failure);
      await expect(fakePool.end()).rejects.toBe(failure);
      expect(order).toEqual(['evict', 'end']);
    });
  });

  describe('createServerDatabase() and runServerMigrationsIfNeeded()', () => {
    it('should give each createServerDatabase() call an independent PostgreSQL pool', async () => {
      const pgUrl = `postgres://user:pass@localhost:5432/isolated_pool_${crypto.randomUUID().replace(/-/g, '')}`;
      const pgConfig = {
        ...defaultConfig,
        registrationStoreUrl : pgUrl,
        ttlCacheUrl          : pgUrl,
      };

      const serverDb1 = createServerDatabase(pgConfig);
      const serverDb2 = createServerDatabase(pgConfig);
      expect(serverDb1).toBeDefined();
      expect(serverDb2).toBeDefined();
      expect(serverDb1!.dialect).not.toBe(serverDb2!.dialect);
      expect(serverDb1!.db).not.toBe(serverDb2!.db);

      await serverDb1!.db.destroy();
      await serverDb2!.db.destroy();
    });

    it('should close the migration driver on file-backed SQLite while returning a usable dialect', async () => {
      const tempDir = mkdtempSync(join(tmpdir(), 'dwn-storage-mig-sqlite-'));
      const dbPath = join(tempDir, 'server.sqlite');
      const initSpy = spyOn(SqliteDriver.prototype, 'init');
      const destroySpy = spyOn(SqliteDriver.prototype, 'destroy');

      try {
        const dialect = await runServerMigrationsIfNeeded({
          ...defaultConfig,
          registrationStoreUrl : `sqlite://${dbPath}`,
          ttlCacheUrl          : `sqlite://${dbPath}`,
        });
        expect(dialect).toBeDefined();
        expect(initSpy).toHaveBeenCalledTimes(1);
        expect(destroySpy).toHaveBeenCalledTimes(1);

        // The returned dialect can still open a fresh caller-owned connection.
        const callerDb = new Kysely<Record<string, unknown>>({ dialect: dialect! });
        try {
          const result = await sql<{ name: string }>`SELECT name FROM sqlite_master WHERE type='table' AND name='cacheEntries'`.execute(callerDb);
          expect(result.rows).toHaveLength(1);
        } finally {
          await callerDb.destroy();
        }
        expect(initSpy).toHaveBeenCalledTimes(2);
        expect(destroySpy).toHaveBeenCalledTimes(2);
      } finally {
        initSpy.mockRestore();
        destroySpy.mockRestore();
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('should close the dedicated PostgreSQL pool if runServerMigrationsIfNeeded() fails', async () => {
      const endSpy = spyOn(pg.Pool.prototype, 'end');

      try {
        const failingPgUrl = `postgres://user:pass@127.0.0.1:1/fail_mig_${crypto.randomUUID().replace(/-/g, '')}`;
        await expect(runServerMigrationsIfNeeded({
          ...defaultConfig,
          registrationStoreUrl : failingPgUrl,
          ttlCacheUrl          : failingPgUrl,
        })).rejects.toThrow();
        expect(endSpy).toHaveBeenCalledTimes(1);
      } finally {
        endSpy.mockRestore();
      }
    });
  });
});
