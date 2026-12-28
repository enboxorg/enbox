import { afterAll, beforeAll, describe, expect, it } from 'bun:test';

import { createMigratedInMemoryDialect } from '../utils.js';
import { SqlTtlCache } from '../../src/connect/sql-ttl-cache.js';

describe('SqlTtlCache', () => {
  let cache: SqlTtlCache;

  beforeAll(async () => {
    const dialect = await createMigratedInMemoryDialect();
    cache = await SqlTtlCache.create(dialect);
  });

  afterAll(async () => {
    // Clean up any remaining entries.
    await cache.cleanUpExpiredEntries();
  });

  describe('create()', () => {
    it('should create a SqlTtlCache instance via static factory', async () => {
      const dialect = await createMigratedInMemoryDialect();
      const instance = await SqlTtlCache.create(dialect);
      expect(instance).toBeInstanceOf(SqlTtlCache);
    });
  });

  describe('insert() and get()', () => {
    it('should store and retrieve a value by key', async () => {
      const key = 'test-key-insert';
      const value = { hello: 'world', nested: { num: 42 } };

      await cache.insert(key, value, 60);
      const result = await cache.get(key);

      expect(result).toEqual(value);

      // Clean up.
      await cache.delete(key);
    });

    it('should return undefined for a non-existent key', async () => {
      const result = await cache.get('does-not-exist');
      expect(result).toBeUndefined();
    });
  });

  describe('delete()', () => {
    it('should delete an entry and verify it is gone', async () => {
      const key = 'test-key-delete';
      await cache.insert(key, { data: 'to-delete' }, 60);

      // Verify it exists first.
      const before = await cache.get(key);
      expect(before).toEqual({ data: 'to-delete' });

      // Delete and verify.
      await cache.delete(key);
      const after = await cache.get(key);
      expect(after).toBeUndefined();
    });

    it('should not throw when deleting a non-existent key', async () => {
      await expect(cache.delete('non-existent-key')).resolves.toBeUndefined();
    });
  });

  describe('cleanUpExpiredEntries()', () => {
    it('should clear all expired entries', async () => {
      // Insert an already-expired entry (TTL of 0 seconds means it expires immediately).
      const key = 'test-key-expired-cleanup';
      await cache.insert(key, { expired: true }, 0);

      // Wait briefly for the expiry timestamp to be in the past.
      await new Promise((resolve): ReturnType<typeof setTimeout> => setTimeout(resolve, 10));

      await cache.cleanUpExpiredEntries();

      const result = await cache.get(key);
      expect(result).toBeUndefined();
    });
  });

  describe('TTL expiration', () => {
    it('should return undefined for an expired entry', async () => {
      const key = 'test-key-ttl-expired';
      // Use a TTL of 0 seconds — entry expires at insertion time.
      await cache.insert(key, { shouldExpire: true }, 0);

      // Wait briefly for Date.now() to advance past the expiry.
      await new Promise((resolve): ReturnType<typeof setTimeout> => setTimeout(resolve, 10));

      const result = await cache.get(key);
      expect(result).toBeUndefined();
    });

    it('should return the value when TTL has not expired', async () => {
      const key = 'test-key-ttl-valid';
      await cache.insert(key, { valid: true }, 300);

      const result = await cache.get(key);
      expect(result).toEqual({ valid: true });

      // Clean up.
      await cache.delete(key);
    });
  });

  describe('insertIfAbsent()', () => {
    it('inserts once, returns existing value on duplicate, and replaces expired rows', async () => {
      const key = 'test-key-insert-if-absent';
      const first = await cache.insertIfAbsent(key, { v: 1 }, 60);
      expect(first).toEqual({ inserted: true });

      const duplicate = await cache.insertIfAbsent(key, { v: 2 }, 60);
      expect(duplicate).toEqual({ inserted: false, existing: { v: 1 } });

      // Replace an already-expired key cleanly.
      await cache.delete(key);
      await cache.insert(key, { v: 'stale' }, 0);
      await new Promise((resolve): ReturnType<typeof setTimeout> => setTimeout(resolve, 10));

      const replaced = await cache.insertIfAbsent(key, { v: 'fresh' }, 60);
      expect(replaced).toEqual({ inserted: true });
      expect(await cache.get(key)).toEqual({ v: 'fresh' });

      await cache.delete(key);
    });

    it('handles concurrent insertIfAbsent calls cleanly without throwing', async () => {
      const key = 'test-key-insert-if-absent-race';
      const results = await Promise.all([
        cache.insertIfAbsent(key, { winner: 'a' }, 60),
        cache.insertIfAbsent(key, { winner: 'b' }, 60),
        cache.insertIfAbsent(key, { winner: 'c' }, 60),
      ]);

      expect(results.filter((r) => r.inserted)).toHaveLength(1);
      expect(results.filter((r) => !r.inserted && r.existing !== undefined)).toHaveLength(2);
      await cache.delete(key);
    });
  });

  describe('getAndDelete()', () => {
    it('returns and deletes a live entry once, and returns undefined for missing or expired entries', async () => {
      expect(await cache.getAndDelete('missing-key')).toBeUndefined();

      const liveKey = 'test-key-get-and-delete-live';
      await cache.insert(liveKey, 'opaque-jwe-token', 60);
      expect(await cache.getAndDelete(liveKey)).toBe('opaque-jwe-token');
      expect(await cache.getAndDelete(liveKey)).toBeUndefined();
      expect(await cache.get(liveKey)).toBeUndefined();

      const expiredKey = 'test-key-get-and-delete-expired';
      await cache.insert(expiredKey, { stale: true }, 0);
      await new Promise((resolve): ReturnType<typeof setTimeout> => setTimeout(resolve, 10));
      expect(await cache.getAndDelete(expiredKey)).toBeUndefined();
      expect(await cache.get(expiredKey)).toBeUndefined();
    });

    it('hands the entry to exactly one caller under concurrent reads', async () => {
      const key = 'test-key-get-and-delete-race';
      await cache.insert(key, { singleUse: true }, 60);

      const results = await Promise.all([
        cache.getAndDelete(key),
        cache.getAndDelete(key),
        cache.getAndDelete(key),
      ]);

      expect(results.filter((r) => r !== undefined)).toEqual([{ singleUse: true }]);
      expect(results.filter((r) => r === undefined)).toHaveLength(2);
    });
  });
});
