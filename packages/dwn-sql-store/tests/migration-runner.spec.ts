import type { DwnDatabaseType } from '../src/types.js';
import type { Migration } from 'kysely/migration';

import { allDwnMigrations } from '../src/migrations/index.js';
import { DataStoreSql } from '../src/data-store-sql.js';
import { migration001InitialSchema } from '../src/migrations/001-initial-schema.js';
import { runDwnStoreMigrations } from '../src/migration-runner.js';
import { afterAll, beforeEach, describe, expect, it } from 'bun:test';
import { Cid, DataStream } from '@enbox/dwn-sdk-js';
import { Kysely, sql } from 'kysely';
import { testMysqlDialect, testPostgresDialect, testSqliteDialect } from './test-dialects.js';

describe('runDwnStoreMigrations (Kysely Migrator)', () => {
  const databaseDialects = [testMysqlDialect, testPostgresDialect, testSqliteDialect];

  for (const dialect of databaseDialects) {
    describe(`${dialect.name}`, () => {
      let db: Kysely<DwnDatabaseType>;

      // Order matters for foreign key constraints.
      const tablesToDrop = [
        'messageStoreRecordsTags',
        'messageStoreMessages',
        'dataRefs',
        'dataBlocks',
        'dataPendingDeletes',
        'resumableTasks',
        'replicationCounters',
        'replicationFingerprints',
        'replicationMeta',
        'kysely_migration',
        'kysely_migration_lock',
      ];

      beforeEach(async () => {
        db = new Kysely<DwnDatabaseType>({ dialect });

        // Clean up all tables that migrations might create, plus Kysely's tracking tables.
        for (const table of tablesToDrop) {
          const exists = await dialect.hasTable(db, table);
          if (exists) {
            await db.schema.dropTable(table).execute();
          }
        }
      });

      afterAll(async () => {
        const cleanupDb = new Kysely<DwnDatabaseType>({ dialect });
        for (const table of tablesToDrop) {
          const exists = await dialect.hasTable(cleanupDb, table);
          if (exists) {
            await cleanupDb.schema.dropTable(table).execute();
          }
        }
        await cleanupDb.destroy();
      });

      // ─── Fresh database tests ───────────────────────────────────────

      it('should create Kysely migration tracking tables on first run', async () => {
        let exists = await dialect.hasTable(db, 'kysely_migration');
        expect(exists).toBe(false);

        await runDwnStoreMigrations(db, dialect);

        exists = await dialect.hasTable(db, 'kysely_migration');
        expect(exists).toBe(true);

        exists = await dialect.hasTable(db, 'kysely_migration_lock');
        expect(exists).toBe(true);
      });

      it('should apply the canonical baseline schema on a fresh database', async () => {
        const applied = await runDwnStoreMigrations(db, dialect);

        expect(applied).toEqual(['001-initial-schema', '002-data-refs-owner', '003-s3-object-keys']);

        expect(await dialect.hasTable(db, 'messageStoreMessages')).toBe(true);
        expect(await dialect.hasTable(db, 'messageStoreRecordsTags')).toBe(true);
        expect(await dialect.hasTable(db, 'dataRefs')).toBe(true);
        expect(await dialect.hasTable(db, 'dataBlocks')).toBe(true);
        expect(await dialect.hasTable(db, 'dataPendingDeletes')).toBe(true);
        expect(await dialect.hasTable(db, 'resumableTasks')).toBe(true);
        expect(await dialect.hasTable(db, 'replicationCounters')).toBe(true);
        expect(await dialect.hasTable(db, 'replicationFingerprints')).toBe(true);
        expect(await dialect.hasTable(db, 'replicationMeta')).toBe(true);
      });

      it('should record applied migrations in the kysely_migration table', async () => {
        await runDwnStoreMigrations(db, dialect);

        const rows = await db
          .selectFrom('kysely_migration' as any)
          .selectAll()
          .orderBy('name', 'asc')
          .execute();

        expect(rows).toHaveLength(3);
        expect((rows[0] as any).name).toBe('001-initial-schema');
        expect((rows[1] as any).name).toBe('002-data-refs-owner');
        expect((rows[2] as any).name).toBe('003-s3-object-keys');
        // Kysely uses `timestamp` column for when migration was applied
        expect((rows[0] as any).timestamp).toBeDefined();
      });

      // ─── Idempotency & incremental runner tests ─────────────────────

      it('should be idempotent — second run returns no new migrations', async () => {
        const firstRun = await runDwnStoreMigrations(db, dialect);
        expect(firstRun).toHaveLength(3);

        const secondRun = await runDwnStoreMigrations(db, dialect);
        expect(secondRun).toHaveLength(0);
      });

      it('should apply only pending migrations when some are already applied', async () => {
        const firstRun = await runDwnStoreMigrations(db, dialect, [allDwnMigrations[0]]);
        expect(firstRun).toEqual(['001-initial-schema']);

        const extendedMigrations: typeof allDwnMigrations = [
          ...allDwnMigrations,
          ['004-custom-column', (): Migration => ({
            async up(migrationDb: Kysely<any>): Promise<void> {
              await migrationDb.schema
                .alterTable('replicationMeta')
                .addColumn('notes', 'text')
                .execute();
            },
          })],
        ];

        const secondRun = await runDwnStoreMigrations(db, dialect, extendedMigrations);
        expect(secondRun).toEqual(['002-data-refs-owner', '003-s3-object-keys', '004-custom-column']);
      });

      it('should upgrade an existing 001+002 SQL-only DataStoreSql database cleanly and preserve stored records', async () => {
        const pre003 = await runDwnStoreMigrations(db, dialect, allDwnMigrations.slice(0, 2));
        expect(pre003).toEqual(['001-initial-schema', '002-data-refs-owner']);

        const sqlStore = new DataStoreSql(dialect);
        await sqlStore.open();
        const existingBytes = new Uint8Array(45_000).map((_, i): number => i % 251);
        const existingCid = await Cid.computeDagPbCidFromBytes(existingBytes);
        await sqlStore.put('did:example:alice', 'rec-pre-003', existingCid, DataStream.fromBytes(existingBytes), { ownerId: 'owner-1' });
        await sqlStore.close();

        const upgraded = await runDwnStoreMigrations(db, dialect);
        expect(upgraded).toEqual(['003-s3-object-keys']);

        const ref = await db.selectFrom('dataRefs').select(['objectKey', 'dataSize']).where('recordId', '=', 'rec-pre-003').executeTakeFirst();
        expect(ref?.objectKey).toBeNull();
        expect(Number(ref?.dataSize)).toBe(existingBytes.byteLength);

        const reopened = new DataStoreSql(dialect);
        await reopened.open();
        try {
          const read = await reopened.get('did:example:alice', 'rec-pre-003', existingCid);
          expect(read).toBeDefined();
          expect(await DataStream.toBytes(read!.dataStream)).toEqual(existingBytes);

          const newBytes = new TextEncoder().encode('post-003-sql-write');
          const newCid = await Cid.computeDagPbCidFromBytes(newBytes);
          const putRes = await reopened.put('did:example:alice', 'rec-post-003', newCid, DataStream.fromBytes(newBytes), { ownerId: 'owner-2' });
          expect(putRes.dataSize).toBe(newBytes.byteLength);
        } finally {
          await reopened.close();
        }
      });

      if (dialect.name !== 'SQLite') {
        it(`should still apply 003-s3-object-keys when identically named tables exist in a sibling ${dialect.name} schema`, async () => {
          const siblingSchema = `enbox_sibling_${Date.now()}`;
          try {
            if (dialect.name === 'MySQL') {
              await sql`CREATE DATABASE ${sql.id(siblingSchema)}`.execute(db);
              await sql`
                CREATE TABLE ${sql.id(siblingSchema)}.${sql.id('dataPendingDeletes')}
                  (objectKey VARCHAR(128) PRIMARY KEY, createdAt BIGINT NOT NULL)
              `.execute(db);
              await sql`CREATE TABLE ${sql.id(siblingSchema)}.${sql.id('dataRefs')} (objectKey VARCHAR(128))`.execute(db);
            } else {
              await sql`CREATE SCHEMA ${sql.id(siblingSchema)}`.execute(db);
              await sql`
                CREATE TABLE ${sql.id(siblingSchema)}.${sql.id('dataPendingDeletes')}
                  ("objectKey" VARCHAR(128) PRIMARY KEY, "createdAt" BIGINT NOT NULL)
              `.execute(db);
              await sql`CREATE TABLE ${sql.id(siblingSchema)}.${sql.id('dataRefs')} ("objectKey" VARCHAR(128))`.execute(db);
            }

            await runDwnStoreMigrations(db, dialect, allDwnMigrations.slice(0, 2));
            const applied = await runDwnStoreMigrations(db, dialect);
            expect(applied).toEqual(['003-s3-object-keys']);
            expect(await dialect.hasTable(db, 'dataPendingDeletes')).toBe(true);
            await db.insertInto('dataRefs').values({
              tenant    : 'did:example:sibling-check',
              recordId  : 'rec-1',
              dataCid   : 'cid-1',
              ownerId   : 'owner-1',
              dataSize  : 10,
              objectKey : 'cid-1/obj',
            }).execute();
          } finally {
            if (dialect.name === 'MySQL') {
              await sql`DROP DATABASE IF EXISTS ${sql.id(siblingSchema)}`.execute(db);
            } else {
              await sql`DROP SCHEMA IF EXISTS ${sql.id(siblingSchema)} CASCADE`.execute(db);
            }
          }
        });
      }

      it('should create hierarchical path columns with byte-stable indexed comparisons', async () => {
        await runDwnStoreMigrations(db, dialect);

        await db.insertInto('messageStoreMessages').values([
          {
            tenant              : 'did:example:alice',
            messageCid          : 'root',
            seq                 : '1',
            fingerprintScopes   : '[]',
            contextId           : 'root',
            modulePath          : 'thread',
            encodedMessageBytes : Buffer.from('root'),
          },
          {
            tenant              : 'did:example:alice',
            messageCid          : 'child',
            seq                 : '2',
            fingerprintScopes   : '[]',
            contextId           : 'root/child',
            modulePath          : 'thread/note',
            encodedMessageBytes : Buffer.from('child'),
          },
          {
            tenant              : 'did:example:alice',
            messageCid          : 'case-variant',
            seq                 : '3',
            fingerprintScopes   : '[]',
            contextId           : 'Root',
            modulePath          : 'Thread',
            encodedMessageBytes : Buffer.from('case-variant'),
          },
          {
            tenant              : 'did:example:alice',
            messageCid          : 'case-variant-child',
            seq                 : '4',
            fingerprintScopes   : '[]',
            contextId           : 'Root/child',
            modulePath          : 'Thread/note',
            encodedMessageBytes : Buffer.from('case-variant-child'),
          },
          {
            tenant              : 'did:example:alice',
            messageCid          : 'padded-path',
            seq                 : '5',
            fingerprintScopes   : '[]',
            contextId           : 'other',
            modulePath          : 'thread ',
            encodedMessageBytes : Buffer.from('padded-path'),
          },
        ]).execute();

        const exact = await db.selectFrom('messageStoreMessages')
          .select('messageCid')
          .where('tenant', '=', 'did:example:alice')
          .where('contextId', '=', 'root')
          .execute();
        expect(exact.map(({ messageCid }) => messageCid)).toEqual(['root']);

        const descendants = await db.selectFrom('messageStoreMessages')
          .select('messageCid')
          .where('tenant', '=', 'did:example:alice')
          .where('contextId', '>=', 'root/')
          .where('contextId', '<', 'root0')
          .execute();
        expect(descendants.map(({ messageCid }) => messageCid)).toEqual(['child']);

        const modulePaths = await db.selectFrom('messageStoreMessages')
          .select('messageCid')
          .where('tenant', '=', 'did:example:alice')
          .where('modulePath', '>=', 'thread/')
          .where('modulePath', '<', 'thread0')
          .execute();
        expect(modulePaths.map(({ messageCid }) => messageCid)).toEqual(['child']);

        const exactModulePath = await db.selectFrom('messageStoreMessages')
          .select('messageCid')
          .where('tenant', '=', 'did:example:alice')
          .where('modulePath', '=', 'thread')
          .execute();
        expect(exactModulePath.map(({ messageCid }) => messageCid)).toEqual(['root']);

        if (dialect.name === 'MySQL') {
          const columns = await sql<{ COLUMN_NAME: string; COLLATION_NAME: string }>`
            SELECT column_name, collation_name
            FROM information_schema.columns
            WHERE table_schema = DATABASE()
              AND table_name = 'messageStoreMessages'
              AND column_name IN ('contextId', 'modulePath')
            ORDER BY column_name
          `.execute(db);
          expect(columns.rows).toEqual([
            { COLUMN_NAME: 'contextId', COLLATION_NAME: 'ascii_bin' },
            { COLUMN_NAME: 'modulePath', COLLATION_NAME: 'utf8mb4_0900_bin' },
          ]);

          const indexColumns = await sql<{ prefixLength: number | null }>`
            SELECT sub_part AS prefixLength
            FROM information_schema.statistics
            WHERE table_schema = DATABASE()
              AND table_name = 'messageStoreMessages'
              AND index_name = 'index_tenant_contextId_messageTimestamp'
              AND column_name = 'contextId'
          `.execute(db);
          expect(indexColumns.rows).toEqual([{ prefixLength: null }]);
        } else if (dialect.name === 'PostgreSQL') {
          const columns = await sql<{ column_name: string; collation_name: string }>`
            SELECT column_name, collation_name
            FROM information_schema.columns
            WHERE table_name = 'messageStoreMessages'
              AND column_name IN ('contextId', 'modulePath')
            ORDER BY column_name
          `.execute(db);
          expect(columns.rows).toEqual([
            { column_name: 'contextId', collation_name: 'C' },
            { column_name: 'modulePath', collation_name: 'C' },
          ]);
        }
      });

      // ─── Failure / rollback tests ───────────────────────────────────

      it('should leave database in last known-good state on migration failure', async () => {
        await runDwnStoreMigrations(db, dialect);

        const failingMigrationList: typeof allDwnMigrations = [
          ...allDwnMigrations,
          ['999-failing-migration', (): Migration => ({
            async up(): Promise<void> {
              throw new Error('intentional migration failure');
            },
          })],
        ];

        await expect(
          runDwnStoreMigrations(db, dialect, failingMigrationList)
        ).rejects.toThrow('intentional migration failure');

        // The failing migration should NOT be recorded
        const rows = await db
          .selectFrom('kysely_migration' as any)
          .selectAll()
          .execute();

        expect(rows).toHaveLength(3);
        const names = rows.map((r: any) => r.name);
        expect(names).not.toContain('999-failing-migration');
      });

      // ─── Existing database adoption tests ───────────────────────────

      it('should adopt an existing database that already has tables but no kysely_migration', async () => {
        const migration001 = migration001InitialSchema(dialect);
        await migration001.up(db);

        expect(await dialect.hasTable(db, 'messageStoreMessages')).toBe(true);
        expect(await dialect.hasTable(db, 'dataRefs')).toBe(true);
        expect(await dialect.hasTable(db, 'kysely_migration')).toBe(false);

        const applied = await runDwnStoreMigrations(db, dialect);
        expect(applied).toEqual(['001-initial-schema', '002-data-refs-owner', '003-s3-object-keys']);

        const rows = await db
          .selectFrom('kysely_migration' as any)
          .selectAll()
          .execute();

        expect(rows).toHaveLength(3);
      });

      // ─── Empty migrations list test ─────────────────────────────────

      it('should handle empty migrations list gracefully', async () => {
        const applied = await runDwnStoreMigrations(db, dialect, []);
        expect(applied).toEqual([]);

        // Kysely creates the tracking tables even with no migrations
        expect(await dialect.hasTable(db, 'kysely_migration')).toBe(true);
      });
    });
  }
});
