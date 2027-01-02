import type { Dialect } from '../dialect/dialect.js';
import type { DwnMigrationFactory } from '../migration-provider.js';
import type { Kysely } from 'kysely';
import type { Migration } from 'kysely/migration';

import { sql } from 'kysely';

async function hasColumn(
  db: Kysely<any>,
  dialect: Dialect,
  tableName: string,
  columnName: string,
): Promise<boolean> {
  if (dialect.name === 'PostgreSQL') {
    const result = await sql`
      SELECT 1
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid
      WHERE c.relname = ${tableName}
        AND c.relkind IN ('r', 'p')
        AND pg_catalog.pg_table_is_visible(c.oid)
        AND a.attname = ${columnName}
        AND a.attnum > 0
        AND NOT a.attisdropped
      LIMIT 1
    `.execute(db);
    return result.rows.length > 0;
  }

  if (dialect.name === 'MySQL') {
    const result = await sql`
      SELECT 1
      FROM information_schema.columns
      WHERE table_schema = DATABASE()
        AND table_name = ${tableName}
        AND column_name = ${columnName}
      LIMIT 1
    `.execute(db);
    return result.rows.length > 0;
  }

  const result = await sql<{ name: string }>`PRAGMA table_info(${sql.table(tableName)})`.execute(db);
  return result.rows.some((row): boolean => row.name === columnName);
}

/**
 * Adds immutable S3 object-key tracking to `dataRefs` (`objectKey`, left `NULL` by
 * SQL-only `DataStoreSql`) and creates the `dataPendingDeletes` transactional outbox
 * table for crash-safe S3 object garbage collection.
 */
export const migration003S3ObjectKeys: DwnMigrationFactory = (dialect: Dialect): Migration => ({
  async up(db: Kysely<any>): Promise<void> {
    await db.schema
      .createTable('dataPendingDeletes')
      .ifNotExists()
      .addColumn('objectKey', 'varchar(128)', (col) => col.primaryKey())
      .addColumn('createdAt', 'bigint', (col) => col.notNull())
      .execute();

    if (!(await dialect.hasTable(db, 'dataRefs'))) {
      throw new Error('Migration 003-s3-object-keys requires dataRefs table to exist.');
    }

    if (!(await hasColumn(db, dialect, 'dataRefs', 'objectKey'))) {
      await db.schema
        .alterTable('dataRefs')
        .addColumn('objectKey', 'varchar(128)')
        .execute();

      await db.schema
        .createIndex('index_dataRefs_objectKey')
        .on('dataRefs')
        .column('objectKey')
        .execute();
    }
  },
});
