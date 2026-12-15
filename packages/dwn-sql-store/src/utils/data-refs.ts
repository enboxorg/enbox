import type { DataStoreTransactionContext } from '@enbox/dwn-sdk-js';
import type { Dialect } from '../dialect/dialect.js';
import type { DwnDatabaseType } from '../types.js';
import type { Kysely, Transaction } from 'kysely';

import { resolve as resolvePath } from 'node:path';
import { sql } from 'kysely';
import { executeWithRetry, executeWithTransaction } from './transaction.js';

type SqlExecutor = Kysely<DwnDatabaseType> | Transaction<DwnDatabaseType>;

const dialectCidLocks = new WeakMap<Dialect, Map<string, Promise<void>>>();
const sqliteDialectPaths = new WeakMap<Dialect, string | null>();
const sqlitePathCidLocks = new Map<string, Map<string, Promise<void>>>();
const txLockedCids = new WeakMap<object, Set<string>>();

export async function resolveSqliteDbPath(db: SqlExecutor, dialect: Dialect): Promise<string | undefined> {
  if (dialect.name !== 'SQLite') {
    return undefined;
  }

  const cached = sqliteDialectPaths.get(dialect);
  if (cached !== undefined) {
    return cached ?? undefined;
  }

  try {
    const res = await sql<{ name: string; file: string }>`PRAGMA database_list`.execute(db);
    const mainRow = res.rows.find((row): boolean => row.name === 'main');
    const file = mainRow?.file;
    if (typeof file === 'string' && file.length > 0) {
      const normalized = resolvePath(file);
      sqliteDialectPaths.set(dialect, normalized);
      return normalized;
    }
  } catch {
    // Fall back to per-dialect locking when database_list cannot be inspected.
  }

  sqliteDialectPaths.set(dialect, null);
  return undefined;
}

/**
 * Checks whether a transaction's dialect targets the same underlying database as `storeDialect`:
 * exact object identity for all backends, plus matching resolved file path for file-backed SQLite
 * so two separate `SqliteDialect` handles pointing at the same `.sqlite` file join the active
 * transaction instead of self-deadlocking on the per-file write queue.
 */
export function isSameDialectDatabase(txDialect: unknown, storeDialect: Dialect): boolean {
  if (txDialect === storeDialect) {
    return true;
  }

  if (storeDialect.name !== 'SQLite' || txDialect === null || typeof txDialect !== 'object') {
    return false;
  }

  const storePath = sqliteDialectPaths.get(storeDialect);
  const txPath = sqliteDialectPaths.get(txDialect as Dialect);
  return typeof storePath === 'string' && storePath === txPath;
}

function getOrCreateLockMap(dialect: Dialect, sqlitePath: string | undefined): Map<string, Promise<void>> {
  if (sqlitePath !== undefined) {
    let locks = sqlitePathCidLocks.get(sqlitePath);
    if (locks === undefined) {
      locks = new Map<string, Promise<void>>();
      sqlitePathCidLocks.set(sqlitePath, locks);
    }
    return locks;
  }

  let locks = dialectCidLocks.get(dialect);
  if (locks === undefined) {
    locks = new Map<string, Promise<void>>();
    dialectCidLocks.set(dialect, locks);
  }
  return locks;
}

async function acquireSqliteCidLock(db: SqlExecutor, dialect: Dialect, dataCid: string): Promise<() => void> {
  const sqlitePath = await resolveSqliteDbPath(db, dialect);
  const locks = getOrCreateLockMap(dialect, sqlitePath);

  const prev = locks.get(dataCid) ?? Promise.resolve();
  let releaseNext!: () => void;
  const next = new Promise<void>((resolve) => { releaseNext = resolve; });
  const chain = prev.catch((): void => {}).then((): Promise<void> => next);
  locks.set(dataCid, chain);

  await prev.catch((): void => {});

  let released = false;
  return (): void => {
    if (released) {
      return;
    }
    released = true;
    releaseNext();
    if (locks.get(dataCid) === chain) {
      locks.delete(dataCid);
    }
    if (sqlitePath !== undefined && locks.size === 0) {
      sqlitePathCidLocks.delete(sqlitePath);
    }
  };
}

/**
 * Acquires the per-`dataCid` lock inside an already-active SQL transaction `tx`,
 * holding it until after the transaction commits or rolls back:
 * - PostgreSQL: `pg_advisory_xact_lock` (auto-released on COMMIT/ROLLBACK)
 * - MySQL: `GET_LOCK` on the pinned connection, released via `txContext.onAfterFinish`
 * - SQLite: in-process per-`(dbPath, dataCid)` mutex, released via `txContext.onAfterFinish`
 *
 * Re-entrant for the same `(tx, dataCid)` pair.
 */
export async function lockDataCidInTx(
  tx: Transaction<DwnDatabaseType>,
  dialect: Dialect,
  dataCid: string,
  txContext: DataStoreTransactionContext,
): Promise<void> {
  let held = txLockedCids.get(tx);
  if (held === undefined) {
    held = new Set<string>();
    txLockedCids.set(tx, held);
  }
  if (held.has(dataCid)) {
    return;
  }

  const lockKey = `dwn:dataCid:${dataCid}`;

  if (dialect.name === 'PostgreSQL') {
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(tx);
    held.add(dataCid);
    return;
  }

  if (dialect.name === 'MySQL') {
    const lockRes = await sql<{ acquired: number | string | null }>`
      SELECT GET_LOCK(SHA2(${lockKey}, 256), 30) AS acquired
    `.execute(tx);
    if (Number(lockRes.rows[0]?.acquired ?? 0) !== 1) {
      throw new Error(`DataStore: failed to acquire MySQL lock for dataCid '${dataCid}'.`);
    }
    held.add(dataCid);
    txContext.onAfterFinish?.(async (connection): Promise<void> => {
      const executor = (connection ?? tx) as SqlExecutor;
      await sql`SELECT RELEASE_LOCK(SHA2(${lockKey}, 256))`.execute(executor);
    });
    return;
  }

  const release = await acquireSqliteCidLock(tx, dialect, dataCid);
  held.add(dataCid);
  txContext.onAfterFinish?.((): Promise<void> => {
    release();
    return Promise.resolve();
  });
}

function withMySqlLock<T>(
  db: Kysely<DwnDatabaseType>,
  dataCid: string,
  lockKey: string,
  operation: (conn: Kysely<DwnDatabaseType>) => Promise<T>,
): Promise<T> {
  return db.connection().execute(async (conn): Promise<T> => {
    const lockRes = await sql<{ acquired: number | string | null }>`
      SELECT GET_LOCK(SHA2(${lockKey}, 256), 30) AS acquired
    `.execute(conn);
    if (Number(lockRes.rows[0]?.acquired ?? 0) !== 1) {
      throw new Error(`DataStore: failed to acquire MySQL lock for dataCid '${dataCid}'.`);
    }

    try {
      return await operation(conn);
    } finally {
      await sql`SELECT RELEASE_LOCK(SHA2(${lockKey}, 256))`.execute(conn).catch((): void => {});
    }
  });
}

/**
 * Serializes standalone physical content publication (`put` / staged `commit`) against
 * garbage collection (`delete`) for the same `dataCid` inside a single SQL transaction.
 */
export function withDataCidLock<T>(
  db: Kysely<DwnDatabaseType>,
  dialect: Dialect,
  dataCid: string,
  operation: (tx: Transaction<DwnDatabaseType>) => Promise<T>,
): Promise<T> {
  const lockKey = `dwn:dataCid:${dataCid}`;

  if (dialect.name === 'PostgreSQL') {
    return executeWithTransaction(db, async (tx): Promise<T> => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(tx);
      return operation(tx);
    });
  }

  if (dialect.name === 'MySQL') {
    return withMySqlLock(db, dataCid, lockKey, (conn): Promise<T> =>
      executeWithTransaction(conn, operation, { isolationLevel: 'read committed' })
    );
  }

  // Acquire the SQLite per-CID lock INSIDE the transaction (after `beginTransaction` acquires
  // the per-file write lock) so standalone mutations follow the exact same lock order
  // (`ConnectionMutex -> fileLock -> cidLock`) as coordinated `MessageStoreSql` commits,
  // releasing the CID lock only after COMMIT/ROLLBACK completes.
  return executeWithRetry(async (): Promise<T> => {
    let releaseCidLock: (() => void) | undefined;
    try {
      return await db.transaction().execute(async (tx): Promise<T> => {
        releaseCidLock = await acquireSqliteCidLock(tx, dialect, dataCid);
        return operation(tx);
      });
    } finally {
      releaseCidLock?.();
    }
  });
}

/**
 * Acquires a session-level per-`dataCid` lock held across an external side effect (such as
 * post-commit S3 `DeleteObjectCommand`) without keeping a SQL transaction open.
 *
 * Uses the exact same lock key space as {@link lockDataCidInTx} and {@link withDataCidLock}
 * (`pg_advisory_lock` shares PostgreSQL's lock space with `pg_advisory_xact_lock`), so a
 * post-commit object deletion is strictly serialized against concurrent content reuse.
 */
export function withDataCidSessionLock<T>(
  db: Kysely<DwnDatabaseType>,
  dialect: Dialect,
  dataCid: string,
  operation: (executor: SqlExecutor) => Promise<T>,
): Promise<T> {
  const lockKey = `dwn:dataCid:${dataCid}`;

  if (dialect.name === 'PostgreSQL') {
    return db.connection().execute(async (conn): Promise<T> => {
      await sql`SELECT pg_advisory_lock(hashtextextended(${lockKey}, 0))`.execute(conn);
      try {
        return await operation(conn);
      } finally {
        await sql`SELECT pg_advisory_unlock(hashtextextended(${lockKey}, 0))`.execute(conn).catch((): void => {});
      }
    });
  }

  if (dialect.name === 'MySQL') {
    return withMySqlLock(db, dataCid, lockKey, (conn): Promise<T> => operation(conn));
  }

  // Acquire the Kysely connection before the per-CID lock (`ConnectionMutex -> cidLock`) so
  // read-only checks inside `operation(conn)` never invert lock order against `withDataCidLock`.
  return db.connection().execute(async (conn): Promise<T> => {
    const release = await acquireSqliteCidLock(conn, dialect, dataCid);
    try {
      return await operation(conn);
    } finally {
      release();
    }
  });
}

export type DataRefKey = {
  tenant: string;
  recordId: string;
  dataCid: string;
};

export async function getDataRefSize(
  db: SqlExecutor,
  { tenant, recordId, dataCid }: DataRefKey,
): Promise<number | undefined> {
  const ref = await db
    .selectFrom('dataRefs')
    .select('dataSize')
    .where('tenant', '=', tenant)
    .where('recordId', '=', recordId)
    .where('dataCid', '=', dataCid)
    .executeTakeFirst();

  return ref === undefined ? undefined : Number(ref.dataSize);
}

export async function getAnyDataRefSize(
  db: SqlExecutor,
  dataCid: string,
): Promise<number | undefined> {
  const ref = await db
    .selectFrom('dataRefs')
    .select('dataSize')
    .where('dataCid', '=', dataCid)
    .executeTakeFirst();

  return ref === undefined ? undefined : Number(ref.dataSize);
}

/**
 * Transaction-safe idempotent insert for callers already holding a per-`dataCid` lock:
 * checks for an existing `(tenant, recordId, dataCid)` row first so PostgreSQL transactions
 * never hit a duplicate-key abort (`25P02`).
 */
export async function insertDataRefIfAbsent(
  tx: Transaction<DwnDatabaseType>,
  key: DataRefKey,
  dataSize: number,
): Promise<number> {
  const existing = await getDataRefSize(tx, key);
  if (existing !== undefined) {
    return existing;
  }

  await tx
    .insertInto('dataRefs')
    .values({
      tenant   : key.tenant,
      recordId : key.recordId,
      dataCid  : key.dataCid,
      dataSize,
    })
    .execute();

  return dataSize;
}

/**
 * Shared dedup/idempotency check executed inside a per-`dataCid` lock.
 * Returns the existing `dataSize` (inserting `key` if another ref already holds `dataCid` and
 * `verifyBackingPresent` confirms backing storage exists), or `undefined` when the caller must
 * upload/import fresh content.
 */
export async function tryReuseExistingDataRef(
  tx: Transaction<DwnDatabaseType>,
  key: DataRefKey,
  verifyBackingPresent?: () => Promise<boolean>,
): Promise<number | undefined> {
  const exactSize = await getDataRefSize(tx, key);
  if (exactSize !== undefined) {
    if (verifyBackingPresent === undefined || await verifyBackingPresent()) {
      return exactSize;
    }
    return undefined;
  }

  const existingSize = await getAnyDataRefSize(tx, key.dataCid);
  if (existingSize === undefined) {
    return undefined;
  }

  if (verifyBackingPresent !== undefined && !(await verifyBackingPresent())) {
    return undefined;
  }

  return insertDataRefIfAbsent(tx, key, existingSize);
}

export async function deleteDataRef(
  db: SqlExecutor,
  { tenant, recordId, dataCid }: DataRefKey,
): Promise<void> {
  await db
    .deleteFrom('dataRefs')
    .where('tenant', '=', tenant)
    .where('recordId', '=', recordId)
    .where('dataCid', '=', dataCid)
    .execute();
}

export async function hasAnyDataRef(
  db: SqlExecutor,
  dataCid: string,
): Promise<boolean> {
  const ref = await db
    .selectFrom('dataRefs')
    .select('dataCid')
    .where('dataCid', '=', dataCid)
    .executeTakeFirst();

  return ref !== undefined;
}
