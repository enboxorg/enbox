import { describe, expect, it } from 'bun:test';

import { config as defaultConfig } from '../src/config.js';
import {
  acquireServerDatabaseDialect,
  BackendTypes,
  getDialectFromUrl,
  makePostgresPoolEndIdempotent,
  resolveServerDatabaseDialect,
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
    it('should give each server its own dedicated PostgreSQL pool isolated from other servers and cached DWN/migration dialects', async () => {
      const pgUrl = `postgres://user:pass@localhost:5432/isolated_pool_${crypto.randomUUID().replace(/-/g, '')}`;
      const pgConfig = {
        ...defaultConfig,
        registrationStoreUrl : pgUrl,
        ttlCacheUrl          : pgUrl,
      };

      // Simulate another server's DWN stores or a `runServerMigrationsIfNeeded()` dialect using the shared cache.
      const cachedDialect = resolveServerDatabaseDialect(pgConfig);
      expect(cachedDialect).toBeDefined();

      // Two servers resolving the same URL each get a dedicated dialect/pool distinct from the shared cache and each other.
      const lease1 = acquireServerDatabaseDialect(pgConfig);
      const lease2 = acquireServerDatabaseDialect(pgConfig);
      expect(lease1).toBeDefined();
      expect(lease2).toBeDefined();
      expect(lease1!.dialect).not.toBe(cachedDialect);
      expect(lease2!.dialect).not.toBe(cachedDialect);
      expect(lease1!.dialect).not.toBe(lease2!.dialect);

      // Releasing lease1 closes only lease1's pool (idempotently) without evicting or ending cachedDialect or lease2.
      let destroy1Calls = 0;
      await lease1!.release(async (): Promise<void> => {
        destroy1Calls += 1;
      });
      await lease1!.release(async (): Promise<void> => {
        destroy1Calls += 1;
      });
      expect(destroy1Calls).toBe(1);

      // The shared cache entry used by DWN stores / runServerMigrationsIfNeeded() is still intact and identical.
      expect(resolveServerDatabaseDialect(pgConfig)).toBe(cachedDialect);

      // Clean up lease2 and the cached test dialect.
      let destroy2Calls = 0;
      await lease2!.release(async (): Promise<void> => {
        destroy2Calls += 1;
      });
      expect(destroy2Calls).toBe(1);

      const cachedDriver = cachedDialect!.createDriver();
      await cachedDriver.init();
      await cachedDriver.destroy();
    });
  });
});
