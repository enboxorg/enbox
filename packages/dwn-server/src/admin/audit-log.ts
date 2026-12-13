import type { Dialect } from '@enbox/dwn-sql-store';

import log from 'loglevel';
import { Kysely, sql } from 'kysely';

import { escapeLikeWildcards } from '../lib/sql-utils.js';

/**
 * Input for recording a new audit event.
 */
export type AuditEventInput = {
  /** The actor that performed the action (`system` or an admin identifier). */
  actor : string;
  /** Dot-delimited action identifier (e.g. `tenant.suspend`, `quota.update`). */
  action : string;
  /** Target of the action (typically a tenant DID or resource identifier). */
  target? : string;
  /** Additional detail — stored as a JSON string. */
  detail? : string;
};

/**
 * A persisted audit event row.
 */
export type AuditEvent = AuditEventInput & {
  /** Auto-incremented row ID. */
  id : number;
  /** ISO-8601 timestamp when the event was recorded. */
  timestamp : string;
};

/**
 * Query options for retrieving audit events.
 */
export type AuditQueryOptions = {
  /** Return events with timestamp >= this ISO-8601 value. */
  since? : string;
  /** Filter by action (exact match or prefix with `*`). */
  action? : string;
  /** Filter by target DID or resource. */
  target? : string;
  /** Maximum number of results. Default: 50. */
  limit? : number;
  /** Cursor (row ID) for keyset pagination. */
  cursor? : number;
};

/**
 * Persistent, append-only audit log backed by a SQL table.
 *
 * Records significant admin and system events. Queryable via
 * `GET /admin/api/audit`.
 *
 * @see https://github.com/enboxorg/enbox/issues/327
 */
/**
 * Configuration for audit log retention.
 *
 * @see https://github.com/enboxorg/enbox/issues/394
 */
export type AuditRetentionConfig = {
  /** Maximum age in days. 0 = no limit. */
  maxAgeDays : number;
  /** Maximum row count. 0 = no limit. */
  maxRows : number;
};

export class AuditLog {
  static readonly #tableName = 'adminAuditLog';
  /** Cleanup runs every hour. */
  static readonly #CLEANUP_INTERVAL_MS = 60 * 60 * 1000;

  readonly #db: Kysely<AuditDatabase>;
  readonly #ownsDb: boolean;
  #retentionConfig: AuditRetentionConfig | undefined;
  #cleanupInterval: ReturnType<typeof setInterval> | undefined;

  private constructor(dialectOrDb: Dialect | Kysely<any>) {
    if (dialectOrDb instanceof Kysely) {
      this.#db = dialectOrDb as Kysely<AuditDatabase>;
      this.#ownsDb = false;
    } else {
      this.#db = new Kysely<AuditDatabase>({ dialect: dialectOrDb });
      this.#ownsDb = true;
    }
  }

  /**
   * Creates and initializes an `AuditLog` instance.
   * Creates the `adminAuditLog` table if it does not already exist.
   * If `retentionConfig` is provided, starts periodic cleanup.
   * When a `Kysely` instance is supplied, it is borrowed and not destroyed on `close()`.
   */
  public static async create(dialectOrDb: Dialect | Kysely<any>, retentionConfig?: AuditRetentionConfig): Promise<AuditLog> {
    const auditLog = new AuditLog(dialectOrDb);
    await auditLog.#initialize();

    if (retentionConfig && (retentionConfig.maxAgeDays > 0 || retentionConfig.maxRows > 0)) {
      auditLog.#retentionConfig = retentionConfig;
      auditLog.#startRetentionCleanup();
    }

    return auditLog;
  }

  /**
   * Verifies that the required table exists. Throws a clear error directing
   * the caller to run server migrations first.
   */
  async #initialize(): Promise<void> {
    try {
      await sql`SELECT 1 FROM ${sql.table(AuditLog.#tableName)} LIMIT 0`.execute(this.#db);
    } catch {
      throw new Error(
        `AuditLog: table '${AuditLog.#tableName}' does not exist. Run server migrations before starting.`
      );
    }
  }

  /**
   * Records a new audit event.
   */
  public async record(event: AuditEventInput): Promise<void> {
    await this.#db
      .insertInto(AuditLog.#tableName)
      .values({
        timestamp : new Date().toISOString(),
        actor     : event.actor,
        action    : event.action,
        target    : event.target ?? null,
        detail    : event.detail ?? null,
      })
      .execute();
  }

  /**
   * Queries audit events with optional filtering and pagination.
   */
  public async query(options?: AuditQueryOptions): Promise<{ events: AuditEvent[]; cursor?: number }> {
    const limit = Math.min(options?.limit ?? 50, 1000);

    let query = this.#db
      .selectFrom(AuditLog.#tableName)
      .selectAll()
      .orderBy('id', 'desc')
      .limit(limit + 1); // fetch one extra to detect next page

    if (options?.cursor !== undefined) {
      query = query.where('id', '<', options.cursor);
    }

    if (options?.since !== undefined) {
      query = query.where('timestamp', '>=', options.since);
    }

    if (options?.action !== undefined) {
      if (options.action.endsWith('*')) {
        const prefix = escapeLikeWildcards(options.action.slice(0, -1));
        query = query.where('action', 'like', `${prefix}%`);
      } else {
        query = query.where('action', '=', options.action);
      }
    }

    if (options?.target !== undefined) {
      query = query.where('target', '=', options.target);
    }

    const results = await query.execute();

    const events: AuditEvent[] = results.map((row): AuditEvent => ({
      id        : Number(row.id),
      timestamp : row.timestamp,
      actor     : row.actor,
      action    : row.action,
      target    : row.target ?? undefined,
      detail    : row.detail ?? undefined,
    }));

    let cursor: number | undefined;
    if (events.length > limit) {
      events.pop();
      cursor = events.at(-1)!.id;
    }

    return { events, cursor };
  }

  /**
   * Returns the total number of audit events.
   */
  public async count(): Promise<number> {
    const result = await this.#db
      .selectFrom(AuditLog.#tableName)
      .select(this.#db.fn.countAll<number>().as('count'))
      .executeTakeFirstOrThrow();

    return Number(result.count);
  }

  /**
   * Runs retention cleanup: purges entries older than maxAgeDays and trims
   * the table to maxRows. Returns the total number of rows deleted.
   *
   * @see https://github.com/enboxorg/enbox/issues/394
   */
  public async enforceRetention(config?: AuditRetentionConfig): Promise<number> {
    const rc = config ?? this.#retentionConfig;
    if (!rc) {
      return 0;
    }

    let totalDeleted = 0;

    // Purge by age.
    if (rc.maxAgeDays > 0) {
      const cutoff = new Date(Date.now() - rc.maxAgeDays * 24 * 60 * 60 * 1000).toISOString();
      const result = await this.#db
        .deleteFrom(AuditLog.#tableName)
        .where('timestamp', '<', cutoff)
        .executeTakeFirstOrThrow();
      totalDeleted += Number(result.numDeletedRows);
    }

    // Purge excess rows (keep most recent).
    if (rc.maxRows > 0) {
      const currentCount = await this.count();
      if (currentCount > rc.maxRows) {
        const excess = currentCount - rc.maxRows;
        // Delete the oldest `excess` rows using a subquery.
        const oldestRows = await this.#db
          .selectFrom(AuditLog.#tableName)
          .select('id')
          .orderBy('id', 'asc')
          .limit(excess)
          .execute();

        if (oldestRows.length > 0) {
          const maxIdToDelete = oldestRows[oldestRows.length - 1].id;
          const result = await this.#db
            .deleteFrom(AuditLog.#tableName)
            .where('id', '<=', maxIdToDelete)
            .executeTakeFirstOrThrow();
          totalDeleted += Number(result.numDeletedRows);
        }
      }
    }

    return totalDeleted;
  }

  /**
   * Starts the periodic retention cleanup timer.
   */
  #startRetentionCleanup(): void {
    if (this.#cleanupInterval) {
      return;
    }

    this.#cleanupInterval = setInterval((): void => {
      this.enforceRetention().then((deleted): void => {
        if (deleted > 0) {
          log.info(`Audit log retention: purged ${deleted} old entries`);
        }
      }).catch((err): void => {
        log.error('Audit log retention cleanup failed:', err);
      });
    }, AuditLog.#CLEANUP_INTERVAL_MS);
  }

  /**
   * Closes the underlying database connection and stops the retention timer.
   */
  public async close(): Promise<void> {
    if (this.#cleanupInterval) {
      clearInterval(this.#cleanupInterval);
      this.#cleanupInterval = undefined;
    }
    if (this.#ownsDb) {
      await this.#db.destroy();
    }
  }
}

// ---------------------------------------------------------------------------
// Kysely type definitions
// ---------------------------------------------------------------------------

interface AuditLogRow {
  id : number;
  timestamp : string;
  actor : string;
  action : string;
  target : string | null;
  detail : string | null;
}

interface AuditDatabase {
  adminAuditLog : AuditLogRow;
}
