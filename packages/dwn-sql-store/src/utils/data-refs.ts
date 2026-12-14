import type { DwnDatabaseType } from '../types.js';
import type { Kysely } from 'kysely';

import { isDuplicateKeyError } from './duplicate-key-error.js';

export type DataRefKey = {
  tenant: string;
  recordId: string;
  dataCid: string;
  ownerId?: string;
};

export async function getDataRefSize(
  db: Kysely<DwnDatabaseType>,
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
  db: Kysely<DwnDatabaseType>,
  dataCid: string,
): Promise<number | undefined> {
  const ref = await db
    .selectFrom('dataRefs')
    .select('dataSize')
    .where('dataCid', '=', dataCid)
    .executeTakeFirst();

  return ref === undefined ? undefined : Number(ref.dataSize);
}

export async function insertDataRef(
  db: Kysely<DwnDatabaseType>,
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
  db: Kysely<DwnDatabaseType>,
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
  db: Kysely<DwnDatabaseType>,
  dataCid: string,
): Promise<boolean> {
  const ref = await db
    .selectFrom('dataRefs')
    .select('dataCid')
    .where('dataCid', '=', dataCid)
    .executeTakeFirst();

  return ref !== undefined;
}
