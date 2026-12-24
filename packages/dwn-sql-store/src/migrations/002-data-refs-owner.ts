import type { Dialect } from '../dialect/dialect.js';
import type { DwnMigrationFactory } from '../migration-provider.js';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';

import { sql } from 'kysely';

async function mysqlIndexExists(db: Kysely<any>, tableName: string, indexName: string): Promise<{ exists: boolean; unique: boolean }> {
  const result = await sql<{ nonUnique: number }>`
    SELECT non_unique AS nonUnique
    FROM information_schema.statistics
    WHERE table_schema = DATABASE()
      AND table_name = ${tableName}
      AND index_name = ${indexName}
    LIMIT 1
  `.execute(db);

  if (result.rows.length === 0) {
    return { exists: false, unique: false };
  }
  return { exists: true, unique: Number(result.rows[0].nonUnique) === 0 };
}

async function hasColumn(db: Kysely<any>, dialect: Dialect, tableName: string, columnName: string): Promise<boolean> {
  if (dialect.name === 'SQLite') {
    const result = await sql<{ name: string }>`PRAGMA table_info(${sql.table(tableName)})`.execute(db);
    return result.rows.some((row): boolean => row.name === columnName);
  }

  if (dialect.name === 'MySQL') {
    const result = await sql<{ cnt: number }>`
      SELECT count(*) AS cnt
      FROM information_schema.columns
      WHERE table_schema = DATABASE()
        AND table_name = ${tableName}
        AND column_name = ${columnName}
    `.execute(db);
    return Number(result.rows[0]?.cnt ?? 0) > 0;
  }

  const result = await sql<{ cnt: number }>`
    SELECT count(*) AS cnt
    FROM information_schema.columns
    WHERE table_schema = current_schema()
      AND table_name = ${tableName}
      AND column_name = ${columnName}
  `.execute(db);
  return Number(result.rows[0]?.cnt ?? 0) > 0;
}

async function backfillLegacyDataRefOwners(db: Kysely<any>, dialect: Dialect): Promise<void> {
  if (!(await dialect.hasTable(db, 'messageStoreMessages'))) {
    return;
  }

  const legacyRefs = await db
    .selectFrom('dataRefs')
    .select(['tenant', 'recordId', 'dataCid'])
    .where('ownerId', '=', '')
    .execute();

  const latestValue = dialect.name === 'SQLite' ? 1 : true;
  for (const ref of legacyRefs) {
    const latestWrite = await db
      .selectFrom('messageStoreMessages')
      .select('messageCid')
      .where('tenant', '=', ref.tenant)
      .where('recordId', '=', ref.recordId)
      .where('dataCid', '=', ref.dataCid)
      .where('method', '=', 'Write')
      .where('isLatestBaseState', '=', latestValue)
      .executeTakeFirst();

    if (latestWrite?.messageCid) {
      await db
        .updateTable('dataRefs')
        .set({ ownerId: latestWrite.messageCid })
        .where('tenant', '=', ref.tenant)
        .where('recordId', '=', ref.recordId)
        .where('dataCid', '=', ref.dataCid)
        .where('ownerId', '=', '')
        .execute();
    }
  }
}

async function replaceDataRefsIndexes(db: Kysely<any>, dialect: Dialect): Promise<void> {
  if (dialect.name === 'MySQL') {
    const oldIdx = await mysqlIndexExists(db, 'dataRefs', 'index_dataRefs_tenant_recordId_dataCid');
    if (oldIdx.exists && oldIdx.unique) {
      await db.schema
        .dropIndex('index_dataRefs_tenant_recordId_dataCid')
        .on('dataRefs')
        .execute();
    }

    const ownerIdx = await mysqlIndexExists(db, 'dataRefs', 'index_dataRefs_tenant_recordId_dataCid_ownerId');
    if (!ownerIdx.exists) {
      await db.schema
        .createIndex('index_dataRefs_tenant_recordId_dataCid_ownerId')
        .on('dataRefs')
        .columns(['tenant', 'recordId', 'dataCid', 'ownerId'])
        .unique()
        .execute();
    }

    const lookupIdx = await mysqlIndexExists(db, 'dataRefs', 'index_dataRefs_tenant_recordId_dataCid');
    if (!lookupIdx.exists) {
      await db.schema
        .createIndex('index_dataRefs_tenant_recordId_dataCid')
        .on('dataRefs')
        .columns(['tenant', 'recordId', 'dataCid'])
        .execute();
    }
    return;
  }

  await db.schema
    .dropIndex('index_dataRefs_tenant_recordId_dataCid')
    .ifExists()
    .execute();

  await db.schema
    .createIndex('index_dataRefs_tenant_recordId_dataCid_ownerId')
    .ifNotExists()
    .on('dataRefs')
    .columns(['tenant', 'recordId', 'dataCid', 'ownerId'])
    .unique()
    .execute();

  await db.schema
    .createIndex('index_dataRefs_tenant_recordId_dataCid')
    .ifNotExists()
    .on('dataRefs')
    .columns(['tenant', 'recordId', 'dataCid'])
    .execute();
}

/**
 * Adds version-owned `ownerId` scoping to `dataRefs` so each `RecordsWrite`
 * owns its own `(tenant, recordId, dataCid, ownerId)` reference row.
 *
 * Prevents delayed displaced-data deletes or failed-upload cleanups from
 * deleting a reference owned by a newer version reusing the same `dataCid`.
 */
export const migration002DataRefsOwner: DwnMigrationFactory = (dialect: Dialect): Migration => ({
  async up(db: Kysely<any>): Promise<void> {
    if (!(await dialect.hasTable(db, 'dataRefs'))) {
      return;
    }

    // 1. Add `ownerId` column if not already present (using catalog metadata so we never
    //    abort a PostgreSQL transaction or hit SQLite's double-quoted string-literal quirk).
    if (!(await hasColumn(db, dialect, 'dataRefs', 'ownerId'))) {
      await db.schema
        .alterTable('dataRefs')
        .addColumn('ownerId', 'varchar(128)', (col) => col.notNull().defaultTo(''))
        .execute();
    }

    // 2. Backfill legacy rows (`ownerId = ''`) with their current latest RecordsWrite CID.
    await backfillLegacyDataRefOwners(db, dialect);

    // 3. Replace legacy 3-column unique index with 4-column unique index + 3-column lookup index.
    await replaceDataRefsIndexes(db, dialect);
  },
});
