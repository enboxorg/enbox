import type { Dialect } from '../dialect/dialect.js';
import type { DwnDatabaseType } from '../types.js';
import type { Kysely, Transaction } from 'kysely';

import { executeWithTransaction } from './transaction.js';
import { isDuplicateKeyError } from './duplicate-key-error.js';
import { sql } from 'kysely';

type SqlExecutor = Kysely<DwnDatabaseType> | Transaction<DwnDatabaseType>;

const dialectCidLocks = new WeakMap<Dialect, Map<string, Promise<void>>>();

async function withInProcessCidLock<T>(dialect: Dialect, dataCid: string, fn: () => Promise<T>): Promise<T> {
  let locks = dialectCidLocks.get(dialect);
  if (locks === undefined) {
    locks = new Map<string, Promise<void>>();
    dialectCidLocks.set(dialect, locks);
  }

  const prev = locks.get(dataCid) ?? Promise.resolve();
  let release!: () => void;
  const next = new Promise<void>((resolve) => { release = resolve; });
  const chain = prev.catch((): void => {}).then((): Promise<void> => next);
  locks.set(dataCid, chain);

  await prev.catch((): void => {});
  try {
    return await fn();
  } finally {
    release();
    if (locks.get(dataCid) === chain) {
      locks.delete(dataCid);
    }
  }
}

/**
 * Serializes physical content publication (`put` / staged `commit` / `associate`) against
 * garbage collection (`delete`) for the same `dataCid` across both concurrent in-process calls
 * and multiple database clients (PostgreSQL advisory xact locks, MySQL session locks held across
 * transaction commit, and SQLite serialized transactions).
 */
export async function withDataCidLock<T>(
  db: Kysely<DwnDatabaseType>,
  dialect: Dialect,
  dataCid: string,
  operation: (tx: Transaction<DwnDatabaseType>) => Promise<T>,
): Promise<T> {
  return withInProcessCidLock(dialect, dataCid, async (): Promise<T> => {
    const lockKey = `dwn:dataCid:${dataCid}`;

    if (dialect.name === 'PostgreSQL') {
      return executeWithTransaction(db, async (tx): Promise<T> => {
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(tx);
        return operation(tx);
      });
    }

    if (dialect.name === 'MySQL') {
      return db.connection().execute(async (conn): Promise<T> => {
        const lockRes = await sql<{ acquired: number | string | null }>`
          SELECT GET_LOCK(SHA2(${lockKey}, 256), 30) AS acquired
        `.execute(conn);
        if (Number(lockRes.rows[0]?.acquired ?? 0) !== 1) {
          throw new Error(`DataStore: failed to acquire MySQL lock for dataCid '${dataCid}'.`);
        }

        try {
          return await executeWithTransaction(conn, operation);
        } finally {
          await sql`SELECT RELEASE_LOCK(SHA2(${lockKey}, 256))`.execute(conn).catch((): void => {});
        }
      });
    }

    return executeWithTransaction(db, operation);
  });
}

export type DataRefKey = {
  tenant: string;
  recordId: string;
  dataCid: string;
  ownerId?: string;
};

export async function getDataRefSize(
  db: SqlExecutor,
  { tenant, recordId, dataCid, ownerId }: DataRefKey,
): Promise<number | undefined> {
  let query = db
    .selectFrom('dataRefs')
    .select('dataSize')
    .where('tenant', '=', tenant)
    .where('recordId', '=', recordId)
    .where('dataCid', '=', dataCid);

  if (ownerId !== undefined) {
    query = query.where('ownerId', '=', ownerId);
  }

  const ref = await query.executeTakeFirst();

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
 * Transaction-safe idempotent insert for callers already holding `withDataCidLock`:
 * checks for an existing exact `(tenant, recordId, dataCid, ownerId)` row first so
 * PostgreSQL transactions never hit a duplicate-key abort (`25P02`).
 */
export async function insertDataRefIfAbsent(
  tx: Transaction<DwnDatabaseType>,
  key: DataRefKey,
  dataSize: number,
): Promise<number> {
  const ownerId = key.ownerId ?? '';
  const existing = await getDataRefSize(tx, { ...key, ownerId });
  if (existing !== undefined) {
    return existing;
  }

  await tx
    .insertInto('dataRefs')
    .values({
      tenant   : key.tenant,
      recordId : key.recordId,
      dataCid  : key.dataCid,
      ownerId,
      dataSize,
    })
    .execute();

  return dataSize;
}

/**
 * Shared dedup/idempotency check executed inside `withDataCidLock`.
 * Returns the existing `dataSize` (inserting `key` if another ref already holds `dataCid` and
 * `verifyBackingPresent` confirms backing storage exists), or `undefined` when the caller must
 * upload/import fresh content.
 */
export async function tryReuseExistingDataRef(
  tx: Transaction<DwnDatabaseType>,
  key: DataRefKey,
  verifyBackingPresent?: () => Promise<boolean>,
): Promise<number | undefined> {
  const ownerId = key.ownerId ?? '';
  const exactSize = await getDataRefSize(tx, { ...key, ownerId });
  if (exactSize !== undefined) {
    return exactSize;
  }

  const existingSize = await getAnyDataRefSize(tx, key.dataCid);
  if (existingSize === undefined) {
    return undefined;
  }

  if (verifyBackingPresent !== undefined && !(await verifyBackingPresent())) {
    return undefined;
  }

  return insertDataRefIfAbsent(tx, { ...key, ownerId }, existingSize);
}

/**
 * Atomically associates a new `ownerId` reference with data already held for `(tenant, recordId, dataCid)`
 * inside `withDataCidLock` so a concurrent `delete()` cannot remove the last ref and GC backing data in between.
 */
export async function associateDataRefLocked(
  db: Kysely<DwnDatabaseType>,
  dialect: Dialect,
  key: Required<DataRefKey>,
): Promise<number | undefined> {
  return withDataCidLock(db, dialect, key.dataCid, async (tx): Promise<number | undefined> => {
    const existingSize = await getDataRefSize(tx, {
      tenant   : key.tenant,
      recordId : key.recordId,
      dataCid  : key.dataCid,
    });
    if (existingSize === undefined) {
      return undefined;
    }

    return insertDataRefIfAbsent(tx, key, existingSize);
  });
}

export async function insertDataRef(
  db: SqlExecutor,
  key: DataRefKey,
  dataSize: number,
): Promise<number> {
  const ownerId = key.ownerId ?? '';
  try {
    await db
      .insertInto('dataRefs')
      .values({
        tenant   : key.tenant,
        recordId : key.recordId,
        dataCid  : key.dataCid,
        ownerId,
        dataSize,
      })
      .execute();

    return dataSize;
  } catch (error: unknown) {
    if (!isDuplicateKeyError(error)) {
      throw error;
    }

    const racedDataSize = await getDataRefSize(db, { ...key, ownerId });
    if (racedDataSize === undefined) {
      throw error;
    }

    return racedDataSize;
  }
}

export async function deleteDataRef(
  db: SqlExecutor,
  { tenant, recordId, dataCid, ownerId }: DataRefKey,
): Promise<void> {
  let query = db
    .deleteFrom('dataRefs')
    .where('tenant', '=', tenant)
    .where('recordId', '=', recordId)
    .where('dataCid', '=', dataCid);

  if (ownerId !== undefined) {
    query = query.where('ownerId', '=', ownerId);
  }

  await query.execute();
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
