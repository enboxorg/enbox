import type { Dialect } from '@enbox/dwn-sql-store';
import type { Kysely } from 'kysely';

import { assertServerTablesExist, resolveSqlDatabase } from '../lib/sql-utils.js';

/**
 * Detects whether an error is a primary-key or unique constraint violation
 * across PostgreSQL, MySQL, and SQLite dialects.
 */
function isDuplicateKeyError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') {
    return false;
  }

  const err = error as Record<string, unknown>;
  const code = err.code;
  const errno = err.errno;
  const message = typeof err.message === 'string' ? err.message : '';

  if (code === '23505' || code === 'ER_DUP_ENTRY' || errno === 1062) {
    return true;
  }

  if (typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT')) {
    return code === 'SQLITE_CONSTRAINT_UNIQUE'
      || code === 'SQLITE_CONSTRAINT_PRIMARYKEY'
      || message.includes('UNIQUE')
      || message.includes('PRIMARY KEY');
  }

  return message.includes('duplicate key') || message.includes('Duplicate entry');
}

/**
 * The SqlTtlCache is responsible for storing and retrieving cache data with TTL (Time-to-Live).
 */
export class SqlTtlCache {
  private static readonly cacheTableName = 'cacheEntries';
  private static readonly cleanupIntervalInSeconds = 60;

  private readonly db: Kysely<CacheDatabase>;
  private cleanupTimer: NodeJS.Timeout;

  private constructor(sqlDialectOrDb: Dialect | Kysely<any>) {
    this.db = resolveSqlDatabase<CacheDatabase>(sqlDialectOrDb).db;
  }

  /**
   * Creates a new SqlTtlCache instance.
   */
  public static async create(sqlDialectOrDb: Dialect | Kysely<any>): Promise<SqlTtlCache> {
    const cacheManager = new SqlTtlCache(sqlDialectOrDb);

    await cacheManager.initialize();

    return cacheManager;
  }

  /**
   * Verifies that the required table exists and starts the cleanup timer.
   * Throws a clear error directing the caller to run server migrations first.
   */
  private async initialize(): Promise<void> {
    await assertServerTablesExist(this.db, 'SqlTtlCache', [SqlTtlCache.cacheTableName]);

    // Start the cleanup timer
    this.startCleanupTimer();
  }

  /**
   * Starts a timer to periodically clean up expired cache entries.
   */
  private startCleanupTimer(): void {
    this.cleanupTimer = setInterval(async () => {
      await this.cleanUpExpiredEntries();
    }, SqlTtlCache.cleanupIntervalInSeconds * 1000);
  }

  /**
   * Inserts a cache entry.
   * @param ttl The time-to-live in seconds.
   */
  public async insert(key: string, value: unknown, ttl: number): Promise<void> {
    const expiry = Date.now() + (ttl * 1000);

    const objectString = JSON.stringify(value);

    await this.db
      .insertInto(SqlTtlCache.cacheTableName)
      .values({ key, value: objectString, expiry })
      .execute();
  }

  /**
   * Inserts a cache entry only if no non-expired entry already exists for `key`.
   * Removes any expired entry for `key` first so reusing an expired key succeeds.
   *
   * @returns `{ inserted: true }` when inserted, or `{ inserted: false, existing }`
   *          when a live entry already exists.
   */
  public async insertIfAbsent(
    key: string,
    value: unknown,
    ttl: number,
  ): Promise<{ inserted: boolean; existing?: unknown }> {
    const maxAttempts = 3;
    const objectString = JSON.stringify(value);

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const now = Date.now();
      await this.db // NOSONAR: S9382 — bounded sequential retry loop for concurrent expiry/insert races
        .deleteFrom(SqlTtlCache.cacheTableName)
        .where('key', '=', key)
        .where('expiry', '<=', now)
        .execute();

      const expiry = now + (ttl * 1000);
      try {
        await this.db // NOSONAR: S9382 — sequential insert attempt after expired-row cleanup
          .insertInto(SqlTtlCache.cacheTableName)
          .values({ key, value: objectString, expiry })
          .execute();
        return { inserted: true };
      } catch (error: unknown) {
        if (!isDuplicateKeyError(error)) {
          throw error;
        }
        const existing = await this.get(key); // NOSONAR: S9382 — check live conflicting row before retrying
        if (existing !== undefined) {
          return { inserted: false, existing };
        }
      }
    }

    throw new Error(`SqlTtlCache: failed to insert key '${key}' after ${maxAttempts} attempts.`);
  }

  /**
   * Retrieves a cache entry if it is not expired and cleans up expired entries.
   */
  public async get(key: string): Promise<unknown> {
    const result = await this.db
      .selectFrom(SqlTtlCache.cacheTableName)
      .select('key')
      .select('value')
      .select('expiry')
      .where('key', '=', key)
      .execute();

    if (result.length === 0) {
      return undefined;
    }

    const entry = result[0];

    // If the entry is expired, don't return it and conditionally delete only
    // expired rows so a concurrently inserted fresh row is never wiped.
    const expiry = typeof entry.expiry === 'string' ? Number.parseInt(entry.expiry, 10) : entry.expiry;
    const now = Date.now();
    if (now >= expiry) {
      await this.db
        .deleteFrom(SqlTtlCache.cacheTableName)
        .where('key', '=', key)
        .where('expiry', '<=', now)
        .execute();
      return undefined;
    }

    try {
      return JSON.parse(entry.value);
    } catch {
      // Corrupt entry — remove it and return undefined.
      await this.delete(key);
      return undefined;
    }
  }

  /**
   * Atomically retrieves and deletes a non-expired cache entry across SQLite,
   * PostgreSQL, and MySQL. Returns `undefined` when the key does not exist,
   * has expired, or was already consumed by a concurrent reader.
   */
  public async getAndDelete(key: string): Promise<unknown> {
    const entry = await this.db
      .selectFrom(SqlTtlCache.cacheTableName)
      .select(['value', 'expiry'])
      .where('key', '=', key)
      .executeTakeFirst();

    if (entry === undefined) {
      return undefined;
    }

    const expiry = typeof entry.expiry === 'string' ? Number.parseInt(entry.expiry, 10) : entry.expiry;
    const deleteResult = await this.db
      .deleteFrom(SqlTtlCache.cacheTableName)
      .where('key', '=', key)
      .where('expiry', '=', expiry)
      .executeTakeFirst();

    if (expiry <= Date.now() || Number(deleteResult.numDeletedRows) !== 1) {
      return undefined;
    }

    try {
      return JSON.parse(entry.value);
    } catch {
      return undefined;
    }
  }

  /**
   * Deletes a cache entry.
   */
  public async delete(key: string): Promise<void> {
    await this.db
      .deleteFrom(SqlTtlCache.cacheTableName)
      .where('key', '=', key)
      .execute();
  }

  /**
   * Cleans up expired cache entries.
   */
  public async cleanUpExpiredEntries(): Promise<void> {
    await this.db
      .deleteFrom(SqlTtlCache.cacheTableName)
      .where('expiry', '<', Date.now())
      .execute();
  }

  /**
   * Stops the background cleanup timer. The underlying database connection is
   * NOT destroyed here because the dialect is shared with other components
   * (e.g. DWN stores, registration store) and its lifecycle is managed by the
   * dialect owner.
   */
  public close(): void {
    clearInterval(this.cleanupTimer);
  }
}

interface CacheEntry {
  key: string;
  value: string;
  expiry: number | string; // bigint is returned as string by PostgreSQL driver
}

interface CacheDatabase {
  cacheEntries: CacheEntry;
}
