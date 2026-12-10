import { describe, expect, it } from 'bun:test';

import { config as defaultConfig } from '../src/config.js';
import {
  acquireServerDatabaseDialect,
  BackendTypes,
  getDialectFromUrl,
  makePostgresPoolEndIdempotent,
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

  describe('acquireServerDatabaseDialect()', () => {
    it('should keep a shared cached PostgreSQL pool alive until its last server lease is released', async () => {
      const pgUrl = `postgres://user:pass@localhost:5432/refcount_test_${crypto.randomUUID().replace(/-/g, '')}`;
      const pgConfig = {
        ...defaultConfig,
        registrationStoreUrl : pgUrl,
        ttlCacheUrl          : pgUrl,
      };

      const lease1 = acquireServerDatabaseDialect(pgConfig);
      const lease2 = acquireServerDatabaseDialect(pgConfig);
      expect(lease1).toBeDefined();
      expect(lease2).toBeDefined();
      expect(lease1!.dialect).toBe(lease2!.dialect);

      let destroy1Calls = 0;
      let destroy2Calls = 0;

      // Releasing the first server's lease (even twice) must NOT close or evict the cached pool
      // while the second server still holds a lease.
      await lease1!.release(async (): Promise<void> => {
        destroy1Calls += 1;
      });
      await lease1!.release(async (): Promise<void> => {
        destroy1Calls += 1;
      });
      expect(destroy1Calls).toBe(0);

      // A third lease acquired while lease2 is still active reuses the same live cached dialect.
      const lease3 = acquireServerDatabaseDialect(pgConfig);
      expect(lease3!.dialect).toBe(lease2!.dialect);

      // Releasing lease2 still leaves lease3 active, so pool must remain open.
      await lease2!.release(async (): Promise<void> => {
        destroy2Calls += 1;
      });
      expect(destroy2Calls).toBe(0);

      // Releasing the last active lease (lease3) tears down and evicts the cached pool.
      let destroy3Calls = 0;
      await lease3!.release(async (): Promise<void> => {
        destroy3Calls += 1;
      });
      expect(destroy3Calls).toBe(1);

      // A subsequent lease gets a brand-new dialect/pool instance.
      const freshLease = acquireServerDatabaseDialect(pgConfig);
      expect(freshLease).toBeDefined();
      expect(freshLease!.dialect).not.toBe(lease2!.dialect);
      await freshLease!.release();
    });
  });
});
