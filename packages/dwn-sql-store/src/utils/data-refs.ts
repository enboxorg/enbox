import type { Dialect } from '../dialect/dialect.js';
import type { DwnDatabaseType } from '../types.js';
import type { Kysely, Transaction } from 'kysely';

import { executeWithTransaction } from './transaction.js';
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
    if (verifyBackingPresent !== undefined && !(await verifyBackingPresent())) {
      return undefined;
    }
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

// ─── S3 immutable object-key & outbox helpers (DataStoreS3) ─────────────────

export type LiveDataRefRow = {
  objectKey: string;
  dataSize: number;
};

function isMysqlDuplicateEntryError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') {
    return false;
  }
  const err = error as { errno?: unknown; code?: unknown };
  return err.errno === 1062 || err.code === 'ER_DUP_ENTRY';
}

async function tryMysqlInsert(insert: () => Promise<unknown>): Promise<boolean> {
  try {
    await insert();
    return true;
  } catch (error: unknown) {
    if (isMysqlDuplicateEntryError(error)) {
      return false;
    }
    throw error;
  }
}

export async function tryInsertDataRef(
  tx: Transaction<DwnDatabaseType>,
  dialect: Dialect,
  key: DataRefKey & { objectKey: string },
  dataSize: number,
): Promise<boolean> {
  const values = {
    tenant    : key.tenant,
    recordId  : key.recordId,
    dataCid   : key.dataCid,
    ownerId   : key.ownerId ?? '',
    dataSize,
    objectKey : key.objectKey,
  };

  if (dialect.name === 'MySQL') {
    return tryMysqlInsert((): Promise<unknown> => tx.insertInto('dataRefs').values(values).execute());
  }

  const res = await tx
    .insertInto('dataRefs')
    .values(values)
    .onConflict((oc) => oc.columns(['tenant', 'recordId', 'dataCid', 'ownerId']).doNothing())
    .executeTakeFirst();
  return (res.numInsertedOrUpdatedRows ?? 0n) > 0n;
}

export async function listLiveDataRefs(
  db: SqlExecutor,
  { tenant, recordId, dataCid, ownerId }: DataRefKey,
  options?: { forUpdate?: Dialect },
): Promise<LiveDataRefRow[]> {
  let query = db
    .selectFrom('dataRefs')
    .select(['objectKey', 'dataSize'])
    .where('tenant', '=', tenant)
    .where('recordId', '=', recordId)
    .where('dataCid', '=', dataCid)
    .where('objectKey', 'is not', null);

  if (ownerId !== undefined) {
    query = query.where('ownerId', '=', ownerId);
  }
  if (options?.forUpdate !== undefined && options.forUpdate.name !== 'SQLite') {
    query = query.forUpdate();
  }

  const rows = await query.execute();
  const byObjectKey = new Map<string, number>();
  for (const row of rows) {
    if (row.objectKey !== null && !byObjectKey.has(row.objectKey)) {
      byObjectKey.set(row.objectKey, Number(row.dataSize));
    }
  }

  return Array.from(byObjectKey.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([objectKey, dataSize]): LiveDataRefRow => ({ objectKey, dataSize }));
}

export async function updateDataRefObjectKey(
  tx: Transaction<DwnDatabaseType>,
  { tenant, recordId, dataCid, ownerId }: Required<DataRefKey>,
  objectKey: string,
  dataSize: number,
): Promise<void> {
  await tx
    .updateTable('dataRefs')
    .set({ objectKey, dataSize })
    .where('tenant', '=', tenant)
    .where('recordId', '=', recordId)
    .where('dataCid', '=', dataCid)
    .where('ownerId', '=', ownerId)
    .execute();
}

export async function deleteDataRefReturningObjectKeys(
  tx: Transaction<DwnDatabaseType>,
  dialect: Dialect,
  key: DataRefKey,
): Promise<string[]> {
  if (dialect.name !== 'MySQL') {
    let query = tx
      .deleteFrom('dataRefs')
      .where('tenant', '=', key.tenant)
      .where('recordId', '=', key.recordId)
      .where('dataCid', '=', key.dataCid);

    if (key.ownerId !== undefined) {
      query = query.where('ownerId', '=', key.ownerId);
    }

    const rows = await query.returning('objectKey').execute();
    const keys = new Set<string>();
    for (const row of rows) {
      if (row.objectKey !== null) {
        keys.add(row.objectKey);
      }
    }
    return Array.from(keys).sort((a, b) => a.localeCompare(b));
  }

  const refs = await listLiveDataRefs(tx, key, { forUpdate: dialect });
  if (refs.length === 0) {
    return [];
  }
  const objectKeys = refs.map((ref): string => ref.objectKey);
  let deleteQuery = tx
    .deleteFrom('dataRefs')
    .where('tenant', '=', key.tenant)
    .where('recordId', '=', key.recordId)
    .where('dataCid', '=', key.dataCid)
    .where('objectKey', 'in', objectKeys);

  if (key.ownerId !== undefined) {
    deleteQuery = deleteQuery.where('ownerId', '=', key.ownerId);
  }
  await deleteQuery.execute();
  return objectKeys;
}

export async function hasAnyDataRefForObjectKey(
  db: SqlExecutor,
  objectKey: string,
  options?: { forUpdate?: Dialect },
): Promise<boolean> {
  let query = db
    .selectFrom('dataRefs')
    .select('dataCid')
    .where('objectKey', '=', objectKey)
    .limit(1);

  if (options?.forUpdate !== undefined && options.forUpdate.name !== 'SQLite') {
    query = query.forUpdate();
  }

  const row = await query.executeTakeFirst();
  return row !== undefined;
}

export async function hasLegacyNullObjectKeyRef(
  db: SqlExecutor,
): Promise<boolean> {
  const row = await db
    .selectFrom('dataRefs')
    .select('dataCid')
    .where('objectKey', 'is', null)
    .limit(1)
    .executeTakeFirst();

  return row !== undefined;
}

export async function insertPendingDeleteIfAbsent(
  db: SqlExecutor,
  dialect: Dialect,
  objectKey: string,
  createdAt: number = Date.now(),
): Promise<void> {
  const values = { objectKey, createdAt };
  if (dialect.name === 'MySQL') {
    await tryMysqlInsert((): Promise<unknown> => db.insertInto('dataPendingDeletes').values(values).execute());
    return;
  }

  await db
    .insertInto('dataPendingDeletes')
    .values(values)
    .onConflict((oc) => oc.column('objectKey').doNothing())
    .execute();
}

export async function deletePendingDelete(
  db: SqlExecutor,
  objectKey: string,
): Promise<boolean> {
  const result = await db
    .deleteFrom('dataPendingDeletes')
    .where('objectKey', '=', objectKey)
    .executeTakeFirst();

  return (result.numDeletedRows ?? 0n) > 0n;
}

export async function listPendingDeletes(
  db: SqlExecutor,
): Promise<string[]> {
  const rows = await db
    .selectFrom('dataPendingDeletes')
    .select('objectKey')
    .orderBy('createdAt', 'asc')
    .execute();

  return rows.map((row): string => row.objectKey);
}
