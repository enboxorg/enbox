import type { DwnDatabaseType } from '../src/types.js';

import { createBunSqliteDatabase } from '../src/dialect/bun-sqlite-adapter.js';
import { DataStoreLevel } from '@enbox/dwn-sdk-js/stores/level';
import { DataStoreSql } from '../src/data-store-sql.js';
import { join } from 'node:path';
import { Kysely } from 'kysely';
import { MessageStoreSql } from '../src/message-store-sql.js';
import { ResumableTaskStoreSql } from '../src/resumable-task-store-sql.js';
import { runDwnStoreMigrations } from '../src/migration-runner.js';
import { SqliteDialect } from '../src/dialect/sqlite-dialect.js';
import { tmpdir } from 'node:os';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { Cid, DataStream, Dwn, DwnConstant, Jws, Message, RecordsRead, TestDataGenerator, Time } from '@enbox/dwn-sdk-js';
import { mkdtempSync, rmSync } from 'node:fs';
import { testMysqlDialect, testPostgresDialect, testSqliteDialect } from './test-dialects.js';

describe('DataStoreSql — content-addressed dedup', () => {
  const databaseDialects = [testMysqlDialect, testPostgresDialect, testSqliteDialect];

  for (const dialect of databaseDialects) {
    describe(`${dialect.name}`, () => {
      let store: DataStoreSql;
      let db: Kysely<DwnDatabaseType>;

      beforeAll(async () => {
        db = new Kysely<DwnDatabaseType>({ dialect });
        await runDwnStoreMigrations(db, dialect);

        store = new DataStoreSql(dialect);
        await store.open();
      });

      afterEach(async () => {
        await store.clear();
      });

      afterAll(async () => {
        await store.close();
        await db.destroy();
      });

      /**
       * Helper: compute a dataCid from bytes and create a ReadableStream.
       */
      async function prepareData(content: string): Promise<{ dataCid: string; dataStream: ReadableStream<Uint8Array>; bytes: Uint8Array }> {
        const bytes = new TextEncoder().encode(content);
        const dataCid = await Cid.computeDagPbCidFromBytes(bytes);
        const dataStream = new ReadableStream<Uint8Array>({
          start(controller): void {
            controller.enqueue(bytes);
            controller.close();
          },
        });
        return { dataCid, dataStream, bytes };
      }

      /**
       * Helper: create a fresh ReadableStream from bytes.
       */
      function streamFrom(bytes: Uint8Array): ReadableStream<Uint8Array> {
        return new ReadableStream<Uint8Array>({
          start(controller): void {
            controller.enqueue(bytes);
            controller.close();
          },
        });
      }

      // ─── Dedup on put ───────────────────────────────────────────────

      it('should deduplicate blocks when two records share the same dataCid', async () => {
        const { dataCid, dataStream, bytes } = await prepareData('shared content for dedup test');

        // First put stores blocks.
        const result1 = await store.put('did:example:alice', 'rec-1', dataCid, dataStream);
        expect(result1.dataSize).toBe(bytes.length);

        // Second put with the same dataCid should skip block storage.
        const result2 = await store.put('did:example:bob', 'rec-2', dataCid, streamFrom(bytes));
        expect(result2.dataSize).toBe(bytes.length);

        // Verify: two refs exist.
        const refs = await db.selectFrom('dataRefs').selectAll().execute();
        expect(refs).toHaveLength(2);

        // Verify: blocks are stored only once (one set of blocks for this dataCid).
        const blocks = await db
          .selectFrom('dataBlocks')
          .selectAll()
          .where('rootDataCid', '=', dataCid)
          .execute();

        // For small data, the importer produces 1 block (root = leaf).
        expect(blocks).toHaveLength(1);

        // Both records should be readable.
        const get1 = await store.get('did:example:alice', 'rec-1', dataCid);
        expect(get1).toBeDefined();
        expect(get1!.dataSize).toBe(bytes.length);
        const readBytes1 = await DataStream.toBytes(get1!.dataStream);
        expect(new TextDecoder().decode(readBytes1)).toBe('shared content for dedup test');

        const get2 = await store.get('did:example:bob', 'rec-2', dataCid);
        expect(get2).toBeDefined();
        expect(get2!.dataSize).toBe(bytes.length);
      });

      it('should return correct dataSize on dedup put', async () => {
        const { dataCid, dataStream, bytes } = await prepareData('size verification data');

        await store.put('did:example:t1', 'rec-a', dataCid, dataStream);
        const result = await store.put('did:example:t2', 'rec-b', dataCid, streamFrom(bytes));

        expect(result.dataSize).toBe(bytes.length);
      });

      it('should be idempotent — putting the same (tenant, recordId, dataCid) twice is a no-op', async () => {
        const { dataCid, dataStream, bytes } = await prepareData('idempotent data');

        const result1 = await store.put('did:example:alice', 'rec-1', dataCid, dataStream);
        const result2 = await store.put('did:example:alice', 'rec-1', dataCid, streamFrom(bytes));

        expect(result1.dataSize).toBe(result2.dataSize);

        // Only one ref should exist.
        const refs = await db.selectFrom('dataRefs').selectAll().execute();
        expect(refs).toHaveLength(1);
      });

      it('should be idempotent when duplicate puts overlap', async () => {
        const { dataCid, bytes } = await prepareData('overlapping idempotent data');

        const [result1, result2] = await Promise.all([
          store.put('did:example:alice', 'rec-1', dataCid, streamFrom(bytes)),
          store.put('did:example:alice', 'rec-1', dataCid, streamFrom(bytes)),
        ]);

        expect(result1.dataSize).toBe(bytes.length);
        expect(result2.dataSize).toBe(bytes.length);

        const refs = await db.selectFrom('dataRefs').selectAll().execute();
        expect(refs).toHaveLength(1);
      });

      // ─── GC on delete ──────────────────────────────────────────────

      it('should keep blocks when deleting one ref but another ref still exists', async () => {
        const { dataCid, dataStream, bytes } = await prepareData('gc test data');

        await store.put('did:example:alice', 'rec-1', dataCid, dataStream);
        await store.put('did:example:bob', 'rec-2', dataCid, streamFrom(bytes));

        // Delete Alice's ref.
        await store.delete('did:example:alice', 'rec-1', dataCid);

        // Blocks should still exist (Bob's ref keeps them alive).
        const blocks = await db
          .selectFrom('dataBlocks')
          .selectAll()
          .where('rootDataCid', '=', dataCid)
          .execute();
        expect(blocks.length).toBeGreaterThan(0);

        // Bob can still read the data.
        const get = await store.get('did:example:bob', 'rec-2', dataCid);
        expect(get).toBeDefined();
        expect(get!.dataSize).toBe(bytes.length);
      });

      it('should garbage-collect blocks when the last ref is deleted', async () => {
        const { dataCid, dataStream, bytes } = await prepareData('gc cleanup data');

        await store.put('did:example:alice', 'rec-1', dataCid, dataStream);
        await store.put('did:example:bob', 'rec-2', dataCid, streamFrom(bytes));

        // Delete both refs.
        await store.delete('did:example:alice', 'rec-1', dataCid);
        await store.delete('did:example:bob', 'rec-2', dataCid);

        // Blocks should be garbage-collected.
        const blocks = await db
          .selectFrom('dataBlocks')
          .selectAll()
          .where('rootDataCid', '=', dataCid)
          .execute();
        expect(blocks).toHaveLength(0);

        // No refs should remain.
        const refs = await db.selectFrom('dataRefs').selectAll().execute();
        expect(refs).toHaveLength(0);
      });

      it('should garbage-collect blocks when single ref is deleted', async () => {
        const { dataCid, dataStream } = await prepareData('single ref gc');

        await store.put('did:example:alice', 'rec-1', dataCid, dataStream);
        await store.delete('did:example:alice', 'rec-1', dataCid);

        const blocks = await db
          .selectFrom('dataBlocks')
          .selectAll()
          .where('rootDataCid', '=', dataCid)
          .execute();
        expect(blocks).toHaveLength(0);
      });

      // ─── Isolation between different dataCids ──────────────────────

      it('should store different dataCids independently', async () => {
        const data1 = await prepareData('content A');
        const data2 = await prepareData('content B');

        await store.put('did:example:alice', 'rec-1', data1.dataCid, data1.dataStream);
        await store.put('did:example:alice', 'rec-2', data2.dataCid, data2.dataStream);

        // Each dataCid has its own blocks.
        const blocks1 = await db
          .selectFrom('dataBlocks')
          .selectAll()
          .where('rootDataCid', '=', data1.dataCid)
          .execute();
        const blocks2 = await db
          .selectFrom('dataBlocks')
          .selectAll()
          .where('rootDataCid', '=', data2.dataCid)
          .execute();

        expect(blocks1.length).toBeGreaterThan(0);
        expect(blocks2.length).toBeGreaterThan(0);

        // Deleting one doesn't affect the other.
        await store.delete('did:example:alice', 'rec-1', data1.dataCid);

        const get2 = await store.get('did:example:alice', 'rec-2', data2.dataCid);
        expect(get2).toBeDefined();
        expect(get2!.dataSize).toBe(data2.bytes.length);

        // Blocks for dataCid1 are GC'd, dataCid2 blocks remain.
        const remainingBlocks1 = await db
          .selectFrom('dataBlocks')
          .selectAll()
          .where('rootDataCid', '=', data1.dataCid)
          .execute();
        expect(remainingBlocks1).toHaveLength(0);

        const remainingBlocks2 = await db
          .selectFrom('dataBlocks')
          .selectAll()
          .where('rootDataCid', '=', data2.dataCid)
          .execute();
        expect(remainingBlocks2.length).toBeGreaterThan(0);
      });

      // ─── get returns undefined for missing refs ────────────────────

      it('should return undefined for a non-existent ref', async () => {
        const result = await store.get('did:example:nobody', 'no-record', 'bafkreinotfound');
        expect(result).toBeUndefined();
      });

      // ─── delete is a no-op for non-existent refs ───────────────────

      it('should not throw when deleting a non-existent ref', async () => {
        await expect(store.delete('did:example:nobody', 'no-record', 'bafkreinotfound')).resolves.toBeUndefined();
      });

      // ─── Orphaned blocks edge case ──────────────────────────────────

      it('should handle orphaned blocks — blocks exist but no reference row', async () => {
        // This tests the edge case at data-store-sql.ts lines 137-140:
        // blocks exist for a dataCid but no ref row exists (e.g. interrupted previous put).
        // The code path falls through to counting stream bytes.
        const { dataCid, dataStream, bytes } = await prepareData('orphan test data');

        // First, store the data normally to create both blocks and a ref.
        await store.put('did:example:alice', 'rec-1', dataCid, dataStream);

        // Now delete ONLY the ref, leaving blocks orphaned.
        await db
          .deleteFrom('dataRefs')
          .where('dataCid', '=', dataCid)
          .execute();

        // Verify blocks still exist but refs are gone.
        const blocksAfterDelete = await db
          .selectFrom('dataBlocks')
          .selectAll()
          .where('rootDataCid', '=', dataCid)
          .execute();
        expect(blocksAfterDelete.length).toBeGreaterThan(0);

        const refsAfterDelete = await db
          .selectFrom('dataRefs')
          .selectAll()
          .where('dataCid', '=', dataCid)
          .execute();
        expect(refsAfterDelete).toHaveLength(0);

        // Now put again with same dataCid — should hit the orphaned blocks path.
        // blocks exist (blocksExist=true) but no ref (otherRef=undefined),
        // so it uses countStreamBytes to get the data size.
        const result = await store.put('did:example:bob', 'rec-2', dataCid, streamFrom(bytes));
        expect(result.dataSize).toBe(bytes.length);

        // A new ref should have been created.
        const newRefs = await db
          .selectFrom('dataRefs')
          .selectAll()
          .where('dataCid', '=', dataCid)
          .execute();
        expect(newRefs).toHaveLength(1);
        expect(newRefs[0].recordId).toBe('rec-2');
      });

      // ─── clear removes everything ──────────────────────────────────

      it('should remove all refs and blocks on clear', async () => {
        const data1 = await prepareData('clear test A');
        const data2 = await prepareData('clear test B');

        await store.put('did:example:alice', 'rec-1', data1.dataCid, data1.dataStream);
        await store.put('did:example:bob', 'rec-2', data2.dataCid, data2.dataStream);

        await store.clear();

        const refs = await db.selectFrom('dataRefs').selectAll().execute();
        const blocks = await db.selectFrom('dataBlocks').selectAll().execute();

        expect(refs).toHaveLength(0);
        expect(blocks).toHaveLength(0);
      });

      // ─── GC vs content reuse serialization ─────────────────────────

      it('should serialize physical block GC against concurrent content reuse', async () => {
        const { dataCid, bytes } = await prepareData('concurrent-gc-reuse-payload-'.repeat(400));

        // Repeat concurrent delete-last-ref vs staged-commit-reuse across multiple rounds
        // (including two independent DataStoreSql instances sharing the same database).
        const secondStore = new DataStoreSql(dialect);
        await secondStore.open();
        try {
          for (let round = 0; round < 8; round += 1) {
            const oldRec = `rec-old-${round}`;
            const newRec = `rec-new-${round}`;
            await store.put('did:example:alice', oldRec, dataCid, streamFrom(bytes));

            const staged = await secondStore.put('did:example:bob', newRec, dataCid, streamFrom(bytes), { staged: true });

            // Race deleting the last existing reference against committing the new reference.
            await Promise.all([
              store.delete('did:example:alice', oldRec, dataCid),
              staged.commit!(),
            ]);

            // Physical blocks MUST exist for the surviving `newRec` reference.
            const blocks = await db
              .selectFrom('dataBlocks')
              .select('blockCid')
              .where('rootDataCid', '=', dataCid)
              .execute();
            expect(blocks.length).toBeGreaterThan(0);

            const readResult = await store.get('did:example:bob', newRec, dataCid);
            expect(readResult).toBeDefined();
            expect(await DataStream.toBytes(readResult!.dataStream)).toEqual(bytes);

            await store.delete('did:example:bob', newRec, dataCid);
          }
        } finally {
          await secondStore.close();
        }
      });

      it('should support staged abort and idempotent staged commit', async () => {
        const { dataCid, bytes } = await prepareData('staged-abort-and-commit');

        // Staged abort leaves zero refs and zero blocks.
        const aborted = await store.put('did:example:alice', 'rec-1', dataCid, streamFrom(bytes), { staged: true });
        await aborted.abort!();
        await aborted.abort!(); // idempotent
        expect(await store.get('did:example:alice', 'rec-1', dataCid)).toBeUndefined();

        // Staged commit publishes blocks + ref and cleans up staging blocks.
        const committed = await store.put('did:example:alice', 'rec-1', dataCid, streamFrom(bytes), { staged: true });
        await committed.commit!();
        await committed.commit!(); // idempotent
        await committed.abort!(); // safe no-op after commit

        const afterCommit = await store.get('did:example:alice', 'rec-1', dataCid);
        expect(afterCommit).toBeDefined();
        expect(await DataStream.toBytes(afterCommit!.dataStream)).toEqual(bytes);

        await store.delete('did:example:alice', 'rec-1', dataCid);
        expect(await store.get('did:example:alice', 'rec-1', dataCid)).toBeUndefined();
      });

      it('should observe concurrent cross-tenant refs committed after transaction start during coordinated GC', async () => {
        // Reproduces MySQL REPEATABLE READ stale snapshot GC: MessageStoreSql executes a SELECT
        // at the start of `commitLatestState` (pinning an MVCC snapshot under REPEATABLE READ).
        // If another tenant commits a new ref to `dataCid` before `afterCommit` acquires the
        // per-CID lock and checks `hasAnyDataRef()`, GC MUST see the new ref and preserve blocks.
        const messageStore = new MessageStoreSql(dialect);
        await messageStore.open();
        const concurrentDataStore = new DataStoreSql(dialect);
        await concurrentDataStore.open();
        try {
          const { dataCid, bytes } = await prepareData('cross-tenant-snapshot-gc-'.repeat(400));
          const alice = await TestDataGenerator.generateDidKeyPersona();
          const initialWrite = await TestDataGenerator.generateRecordsWrite({ author: alice, data: bytes });
          const nextWrite = await TestDataGenerator.generateFromRecordsWrite({
            author        : alice,
            existingWrite : initialWrite.recordsWrite,
            data          : new TextEncoder().encode('replacement-inline-data'),
          });

          await store.put(alice.did, initialWrite.message.recordId, dataCid, streamFrom(bytes));
          await messageStore.put(alice.did, initialWrite.message, await initialWrite.recordsWrite.constructIndexes(true));

          // Run a coordinated transition on Tenant A; inside `beforeCommit` (which executes AFTER
          // MessageStoreSql's `SELECT messageCid FROM messageStoreMessages` pinned any RR snapshot),
          // Tenant B commits a new reference to `dataCid` on an independent connection.
          const existingMessages = (await messageStore.query(alice.did, [{ recordId: initialWrite.message.recordId }])).messages;
          expect(existingMessages).toHaveLength(1);
          const existingCid = await Message.getCid(existingMessages[0]);

          let tenantBCommitted = false;
          await messageStore.commitLatestState(alice.did, {
            put: {
              message : nextWrite.message,
              indexes : await nextWrite.recordsWrite.constructIndexes(true),
            },
            expectedRecordState: {
              recordId    : initialWrite.message.recordId,
              messageCids : [existingCid],
            },
            commitHooks: {
              beforeCommit: async (): Promise<void> => {
                // SQLite is single-writer across connections, so skip concurrent cross-connection
                // write inside an open SQLite write transaction; MySQL and PostgreSQL run it live.
                if (dialect.name !== 'SQLite') {
                  await concurrentDataStore.put('did:example:tenant-b', 'rec-b', dataCid, streamFrom(bytes));
                  tenantBCommitted = true;
                }
              },
              afterCommit: async (txContext): Promise<void> => {
                await store.delete(alice.did, initialWrite.message.recordId, dataCid, { transactionContext: txContext });
              },
            },
          });

          if (tenantBCommitted) {
            // Tenant B's ref and underlying blocks MUST survive Tenant A's displaced GC.
            const readB = await concurrentDataStore.get('did:example:tenant-b', 'rec-b', dataCid);
            expect(readB).toBeDefined();
            expect(await DataStream.toBytes(readB!.dataStream)).toEqual(bytes);
          }
        } finally {
          await messageStore.clear();
          await messageStore.close();
          await concurrentDataStore.close();
        }
      });

      it('should serialize split-storage (SQL MessageStore + DataStoreLevel) deferred cleanup against A -> B -> A reuse', async () => {
        const tmpDir = mkdtempSync(join(tmpdir(), `dwn-split-${dialect.name.toLowerCase()}-`));
        const messageStore = new MessageStoreSql(dialect);
        const levelDataStore = new DataStoreLevel({ blockstoreLocation: join(tmpDir, 'DATASTORE') });
        const resumableTaskStore = new ResumableTaskStoreSql(dialect);
        const dwn = await Dwn.create({ messageStore, dataStore: levelDataStore, resumableTaskStore });

        try {
          const alice = await TestDataGenerator.generateDidKeyPersona();
          await TestDataGenerator.installDefaultTestModule(dwn, alice);

          const bytesA = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 2048);
          const bytesB = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 4096);

          const write1 = await TestDataGenerator.generateRecordsWrite({ author: alice, data: bytesA });
          expect((await dwn.processMessage(alice.did, write1.message, { dataStream: DataStream.fromBytes(bytesA) })).status.code).toBe(202);

          await Time.minimalSleep();
          const write2 = await TestDataGenerator.generateFromRecordsWrite({
            author        : alice,
            existingWrite : write1.recordsWrite,
            data          : bytesB,
          });
          await Time.minimalSleep();
          const write3 = await TestDataGenerator.generateFromRecordsWrite({
            author        : alice,
            existingWrite : write2.recordsWrite,
            data          : bytesA,
          });

          // Pause write2's split-storage cleanup AFTER `isDataCidCurrent` already returned `false`
          // and right before `levelDataStore.delete()` executes — reproducing the exact window
          // where an unlocked verification could race with a concurrent `write3` reusing `bytesA`.
          let enteredDelete!: () => void;
          const deleteEntered = new Promise<void>((resolve): void => { enteredDelete = resolve; });
          let resumeDelete!: () => void;
          const allowDelete = new Promise<void>((resolve): void => { resumeDelete = resolve; });

          const origDelete = levelDataStore.delete.bind(levelDataStore);
          let pauseOnce = true;
          levelDataStore.delete = async (tenant, recordId, dataCid): Promise<void> => {
            if (pauseOnce && dataCid === write1.message.descriptor.dataCid) {
              pauseOnce = false;
              enteredDelete();
              await allowDelete;
            }
            return origDelete(tenant, recordId, dataCid);
          };

          const write2Promise = dwn.processMessage(alice.did, write2.message, { dataStream: DataStream.fromBytes(bytesB) });
          await deleteEntered;

          // Launch write3 (reusing bytesA) concurrently while write2's cleanup is paused between
          // verification and deletion. The tenant replication-counter lock must serialize write3
          // behind write2's cleanup so write2 never deletes write3's newly committed bytesA.
          let write3Finished = false;
          const write3Promise = dwn.processMessage(alice.did, write3.message, { dataStream: DataStream.fromBytes(bytesA) })
            .then((reply): Awaited<ReturnType<Dwn['processMessage']>> => {
              write3Finished = true;
              return reply;
            });

          await new Promise((resolve) => setTimeout(resolve, 40));
          expect(write3Finished).toBe(false);

          resumeDelete();
          const [reply2, reply3] = await Promise.all([write2Promise, write3Promise]);
          expect(reply2.status.code).toBe(202);
          expect(reply3.status.code).toBe(202);

          const read = await RecordsRead.create({ signer: Jws.createSigner(alice), filter: { recordId: write1.message.recordId } });
          const readReply = await dwn.processMessage(alice.did, read.message);
          expect(readReply.status.code).toBe(200);
          expect(await DataStream.toBytes(readReply.entry!.data!)).toEqual(bytesA);
        } finally {
          await messageStore.clear();
          await resumableTaskStore.clear();
          await dwn.close();
          rmSync(tmpDir, { recursive: true, force: true });
        }
      });
    });
  }
});

describe('Store-coordinated commit regressions', () => {
  const openSqliteFile = (dbPath: string): (() => Promise<ReturnType<typeof createBunSqliteDatabase>>) =>
    async (): Promise<ReturnType<typeof createBunSqliteDatabase>> => createBunSqliteDatabase(dbPath);

  it('joins transactions when separate SqliteDialect instances target the same .sqlite file', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dwn-sqlite-two-dialects-'));
    const dbPath = join(tmpDir, 'shared.sqlite');
    const dialectMsg = new SqliteDialect({ database: openSqliteFile(dbPath) });
    const dialectData = new SqliteDialect({ database: openSqliteFile(dbPath) });
    const dialectTasks = new SqliteDialect({ database: openSqliteFile(dbPath) });

    const migrateDb = new Kysely<DwnDatabaseType>({ dialect: dialectMsg });
    await runDwnStoreMigrations(migrateDb, dialectMsg);
    await migrateDb.destroy();

    const dwn = await Dwn.create({
      messageStore       : new MessageStoreSql(dialectMsg),
      dataStore          : new DataStoreSql(dialectData),
      resumableTaskStore : new ResumableTaskStoreSql(dialectTasks),
    });

    try {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      await TestDataGenerator.installDefaultTestModule(dwn, alice);

      const bytesA = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 2048);
      const writeA = await TestDataGenerator.generateRecordsWrite({ author: alice, data: bytesA });
      expect((await dwn.processMessage(alice.did, writeA.message, { dataStream: DataStream.fromBytes(bytesA) })).status.code).toBe(202);

      await Time.minimalSleep();
      const bytesB = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 4096);
      const writeB = await TestDataGenerator.generateFromRecordsWrite({
        author        : alice,
        existingWrite : writeA.recordsWrite,
        data          : bytesB,
      });
      expect((await dwn.processMessage(alice.did, writeB.message, { dataStream: DataStream.fromBytes(bytesB) })).status.code).toBe(202);

      const read = await RecordsRead.create({ signer: Jws.createSigner(alice), filter: { recordId: writeA.message.recordId } });
      const readReply = await dwn.processMessage(alice.did, read.message);
      expect(readReply.status.code).toBe(200);
      expect(await DataStream.toBytes(readReply.entry!.data!)).toEqual(bytesB);
    } finally {
      await dwn.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves live data on separate databases when metadata commit fails or content is reused before deferred cleanup', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dwn-separate-dbs-'));
    const msgDbPath = join(tmpDir, 'messages.sqlite');
    const dataDbPath = join(tmpDir, 'data.sqlite');

    let failNextCommit = false;
    class FailingCommitSqliteDialect extends SqliteDialect {
      public override createDriver(): ReturnType<SqliteDialect['createDriver']> {
        const inner = super.createDriver();
        return {
          ...inner,
          async commitTransaction(conn): Promise<void> {
            if (failNextCommit) {
              failNextCommit = false;
              throw new Error('injected commit failure');
            }
            return inner.commitTransaction(conn);
          },
        };
      }
    }

    const msgDialect = new FailingCommitSqliteDialect({ database: openSqliteFile(msgDbPath) });
    const dataDialect = new SqliteDialect({ database: openSqliteFile(dataDbPath) });

    for (const d of [msgDialect, dataDialect]) {
      const mdb = new Kysely<DwnDatabaseType>({ dialect: d });
      await runDwnStoreMigrations(mdb, d);
      await mdb.destroy();
    }

    const messageStore = new MessageStoreSql(msgDialect);
    const dataStore = new DataStoreSql(dataDialect);
    const dwn = await Dwn.create({
      messageStore,
      dataStore,
      resumableTaskStore: new ResumableTaskStoreSql(msgDialect),
    });

    try {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      await TestDataGenerator.installDefaultTestModule(dwn, alice);

      const bytesA = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 2048);
      const bytesB = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 4096);

      const write1 = await TestDataGenerator.generateRecordsWrite({ author: alice, data: bytesA });
      expect((await dwn.processMessage(alice.did, write1.message, { dataStream: DataStream.fromBytes(bytesA) })).status.code).toBe(202);

      // 1) Inject a COMMIT failure on the message DB during V1 -> V2 update.
      await Time.minimalSleep();
      const write2 = await TestDataGenerator.generateFromRecordsWrite({
        author        : alice,
        existingWrite : write1.recordsWrite,
        data          : bytesB,
      });
      failNextCommit = true;
      await expect(
        dwn.processMessage(alice.did, write2.message, { dataStream: DataStream.fromBytes(bytesB) })
      ).rejects.toThrow('injected commit failure');

      // V1 metadata survived rollback — its external data on the separate DB MUST still be readable (200, not 410).
      const readAfterFailure = await RecordsRead.create({ signer: Jws.createSigner(alice), filter: { recordId: write1.message.recordId } });
      const replyAfterFailure = await dwn.processMessage(alice.did, readAfterFailure.message);
      expect(replyAfterFailure.status.code).toBe(200);
      expect(await DataStream.toBytes(replyAfterFailure.entry!.data!)).toEqual(bytesA);

      // 2) Delayed cleanup vs A -> B -> A content reuse on separate DBs: pause V2's post-commit
      //    queue BEFORE `runPostCommitWithTenantLock` runs, let V3 (reusing bytesA) commit first,
      //    then release V2's real locked cleanup — it MUST see V3 and keep bytesA intact.
      let cleanupReachedResolve!: () => void;
      const cleanupReached = new Promise<void>((resolve): void => { cleanupReachedResolve = resolve; });
      let allowCleanupResolve!: () => void;
      const allowCleanup = new Promise<void>((resolve): void => { allowCleanupResolve = resolve; });
      const origCommitLatestState = messageStore.commitLatestState.bind(messageStore);
      let interceptOnce = true;
      messageStore.commitLatestState = async (tenant, transition, opts): Promise<any> => {
        if (!interceptOnce || transition.commitHooks?.afterCommit === undefined) {
          return origCommitLatestState(tenant, transition, opts);
        }
        interceptOnce = false;
        const origAfterCommit = transition.commitHooks.afterCommit;
        return origCommitLatestState(tenant, {
          ...transition,
          commitHooks: {
            ...transition.commitHooks,
            afterCommit: async (txCtx): Promise<void> => {
              // Queue a gate task ahead of the real `onAfterCommitWithTenantLock` task.
              txCtx?.onAfterCommit?.(async (): Promise<void> => {
                cleanupReachedResolve();
                await allowCleanup;
              });
              await origAfterCommit(txCtx);
            },
          },
        }, opts);
      };

      const write2Promise = dwn.processMessage(alice.did, write2.message, { dataStream: DataStream.fromBytes(bytesB) });
      await cleanupReached;

      await Time.minimalSleep();
      const write3 = await TestDataGenerator.generateFromRecordsWrite({
        author        : alice,
        existingWrite : write2.recordsWrite,
        data          : bytesA,
      });
      expect((await dwn.processMessage(alice.did, write3.message, { dataStream: DataStream.fromBytes(bytesA) })).status.code).toBe(202);

      // Now let V2's real locked cleanup run — `isDataCidCurrent` MUST see V3 and preserve bytesA.
      allowCleanupResolve();
      expect((await write2Promise).status.code).toBe(202);

      const readV3 = await RecordsRead.create({ signer: Jws.createSigner(alice), filter: { recordId: write1.message.recordId } });
      const replyV3 = await dwn.processMessage(alice.did, readV3.message);
      expect(replyV3.status.code).toBe(200);
      expect(await DataStream.toBytes(replyV3.entry!.data!)).toEqual(bytesA);
    } finally {
      await dwn.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not deadlock when coordinated SQLite writes race standalone dataStore mutations on the same CID', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dwn-sqlite-lock-order-'));
    const dbPath = join(tmpDir, 'lock-order.sqlite');
    const dialect = new SqliteDialect({ database: openSqliteFile(dbPath) });

    const migrateDb = new Kysely<DwnDatabaseType>({ dialect });
    await runDwnStoreMigrations(migrateDb, dialect);
    await migrateDb.destroy();

    const dataStore = new DataStoreSql(dialect);
    const dwn = await Dwn.create({
      messageStore       : new MessageStoreSql(dialect),
      dataStore,
      resumableTaskStore : new ResumableTaskStoreSql(dialect),
    });

    try {
      const alice = await TestDataGenerator.generateDidKeyPersona();
      await TestDataGenerator.installDefaultTestModule(dwn, alice);

      const sharedBytes = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 2048);
      const sharedCid = await Cid.computeDagPbCidFromBytes(sharedBytes);

      for (let i = 0; i < 8; i += 1) {
        const externalRec = `standalone-rec-${i}`;
        await dataStore.put('did:example:other', externalRec, sharedCid, DataStream.fromBytes(sharedBytes));

        const write = await TestDataGenerator.generateRecordsWrite({ author: alice, data: sharedBytes });

        // Race a coordinated Dwn write (`fileLock -> cidLock`) against a standalone dataStore delete
        // and standalone dataStore put on the EXACT same `sharedCid`.
        const [writeReply] = await Promise.all([
          dwn.processMessage(alice.did, write.message, { dataStream: DataStream.fromBytes(sharedBytes) }),
          dataStore.delete('did:example:other', externalRec, sharedCid),
          dataStore.put('did:example:other2', externalRec, sharedCid, DataStream.fromBytes(sharedBytes)),
        ]);
        expect(writeReply.status.code).toBe(202);

        const read = await RecordsRead.create({ signer: Jws.createSigner(alice), filter: { recordId: write.message.recordId } });
        const readReply = await dwn.processMessage(alice.did, read.message);
        expect(readReply.status.code).toBe(200);
        expect(await DataStream.toBytes(readReply.entry!.data!)).toEqual(sharedBytes);

        await dataStore.delete('did:example:other2', externalRec, sharedCid);
      }
    } finally {
      await dwn.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
