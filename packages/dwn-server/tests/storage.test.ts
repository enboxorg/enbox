import pg from 'pg';
import { describe, expect, it } from 'bun:test';

import { config as defaultConfig } from '../src/config.js';
import {
  acquireServerDatabaseDialect,
  BackendTypes,
  getDialectFromUrl,
  makePostgresPoolEndIdempotent,
  resolveServerDatabaseDialect,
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

  describe('acquireServerDatabaseDialect() and resolveServerDatabaseDialect()', () => {
    it('should give each server and migration helper an independent PostgreSQL pool isolated from DWN stores and other servers', async () => {
      const pgUrl = `postgres://user:pass@localhost:5432/isolated_pool_${crypto.randomUUID().replace(/-/g, '')}`;
      const pgConfig = {
        ...defaultConfig,
        registrationStoreUrl : pgUrl,
        ttlCacheUrl          : pgUrl,
      };

      // Each call to resolveServerDatabaseDialect (backing runServerMigrationsIfNeeded) and
      // acquireServerDatabaseDialect returns an independent dedicated PostgreSQL pool/dialect,
      // never sharing postgresDialectCache with DWN stores or other servers.
      const migrationDialect1 = resolveServerDatabaseDialect(pgConfig);
      const migrationDialect2 = resolveServerDatabaseDialect(pgConfig);
      const lease1 = acquireServerDatabaseDialect(pgConfig);
      const lease2 = acquireServerDatabaseDialect(pgConfig);
      expect(migrationDialect1).toBeDefined();
      expect(migrationDialect2).toBeDefined();
      expect(lease1).toBeDefined();
      expect(lease2).toBeDefined();
      expect(migrationDialect1).not.toBe(migrationDialect2);
      expect(lease1!.dialect).not.toBe(migrationDialect1);
      expect(lease2!.dialect).not.toBe(migrationDialect1);
      expect(lease1!.dialect).not.toBe(lease2!.dialect);

      // Releasing lease1 closes only lease1's pool (idempotently) without affecting lease2 or migrationDialect1.
      let destroy1Calls = 0;
      await lease1!.release(async (): Promise<void> => {
        destroy1Calls += 1;
      });
      await lease1!.release(async (): Promise<void> => {
        destroy1Calls += 1;
      });
      expect(destroy1Calls).toBe(1);

      let destroy2Calls = 0;
      await lease2!.release(async (): Promise<void> => {
        destroy2Calls += 1;
      });
      expect(destroy2Calls).toBe(1);

      // Clean up the dedicated migration pools created in this test.
      for (const dialect of [migrationDialect1!, migrationDialect2!]) {
        const driver = dialect.createDriver();
        await driver.init();
        await driver.destroy();
      }
    });

    it('should close the dedicated PostgreSQL pool if runServerMigrationsIfNeeded() fails', async () => {
      let poolEndCalls = 0;
      const originalEnd = pg.Pool.prototype.end;
      pg.Pool.prototype.end = function wrappedEnd(this: pg.Pool, ...args: unknown[]): Promise<void> {
        poolEndCalls += 1;
        return (originalEnd as (...a: unknown[]) => Promise<void>).apply(this, args);
      } as typeof pg.Pool.prototype.end;

      try {
        const failingPgUrl = `postgres://user:pass@127.0.0.1:1/fail_mig_${crypto.randomUUID().replace(/-/g, '')}`;
        await expect(runServerMigrationsIfNeeded({
          ...defaultConfig,
          registrationStoreUrl : failingPgUrl,
          ttlCacheUrl          : failingPgUrl,
        })).rejects.toThrow();
        expect(poolEndCalls).toBe(1);
      } finally {
        pg.Pool.prototype.end = originalEnd;
      }
    });
  });
});
