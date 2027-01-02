import type { DataStoreGetResult } from '@enbox/dwn-sdk-js';
import type { DwnDatabaseType } from '../src/types.js';

import * as DataRefs from '../src/utils/data-refs.js';
import { createBunSqliteDatabase } from '../src/dialect/bun-sqlite-adapter.js';
import { DataStoreS3 } from '../src/data-store-s3.js';
import { join } from 'node:path';
import { Kysely } from 'kysely';
import { MessageStoreSql } from '../src/message-store-sql.js';
import { ResumableTaskStoreSql } from '../src/resumable-task-store-sql.js';
import { runDwnStoreMigrations } from '../src/migration-runner.js';
import { SqliteDialect } from '../src/dialect/sqlite-dialect.js';
import { TestDataGenerator } from '@enbox/dwn-sdk-js/testing';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import {
  Cid,
  DataStream,
  Dwn,
  DwnConstant,
  DwnInterfaceName,
  DwnMethodName,
  Jws,
  PermissionGrant,
  PermissionsModule,
  RecordsDelete,
  RecordsQuery,
  RecordsRead,
  RecordsWrite,
  Time,
} from '@enbox/dwn-sdk-js';
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  ListBucketsCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import { getTestSqliteDialect, testMysqlDialect, testPostgresDialect } from './test-dialects.js';
import { mkdtempSync, rmSync } from 'node:fs';

const S3_ENDPOINT = process.env.S3_ENDPOINT ?? 'http://localhost:9000';
const S3_BUCKET = 'dwn-test-data';
const S3_CREDENTIALS = {
  accessKeyId     : process.env.S3_ACCESS_KEY ?? 'minioadmin',
  secretAccessKey : process.env.S3_SECRET_KEY ?? 'minioadmin',
};

async function isS3Available(): Promise<boolean> {
  const probe = new S3Client({
    region         : 'us-east-1',
    endpoint       : S3_ENDPOINT,
    forcePathStyle : true,
    credentials    : S3_CREDENTIALS,
    requestHandler : { requestTimeout: 2_000 } as any,
  });
  try {
    await probe.send(new ListBucketsCommand({}));
    return true;
  } catch {
    return false;
  } finally {
    probe.destroy();
  }
}

function keysForCid(objects: Map<string, Uint8Array>, dataCid: string): string[] {
  return [...objects.keys()].filter((key): boolean => key.startsWith(`${dataCid}/`));
}

function createMockS3Client(bucketObjects: Map<string, Uint8Array>): S3Client {
  const readBodyBytes = async (body: unknown): Promise<Uint8Array> => {
    if (body instanceof Uint8Array) {
      return new Uint8Array(body);
    }
    if (typeof body === 'string') {
      return new TextEncoder().encode(body);
    }
    if (body !== null && typeof body === 'object' && Symbol.asyncIterator in body) {
      const chunks: Uint8Array[] = [];
      let total = 0;
      for await (const chunk of body as AsyncIterable<Uint8Array>) {
        const buf = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
        chunks.push(buf);
        total += buf.byteLength;
      }
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return merged;
    }
    return new Uint8Array(0);
  };

  const client = new S3Client({
    region      : 'us-east-1',
    credentials : { accessKeyId: 'test', secretAccessKey: 'test' },
  });

  (client as any).send = async (command: { constructor: { name: string }; input: Record<string, any> }): Promise<any> => {
    const name = command.constructor.name;
    const input = command.input;
    if (name === 'PutObjectCommand') {
      bucketObjects.set(input.Key, await readBodyBytes(input.Body));
      return { ETag: '"mock-etag"' };
    }
    if (name === 'HeadObjectCommand') {
      if (!bucketObjects.has(input.Key)) {
        throw Object.assign(new Error(`NotFound: ${input.Key}`), {
          name      : 'NotFound',
          $metadata : { httpStatusCode: 404 },
        });
      }
      return { ContentLength: bucketObjects.get(input.Key)!.byteLength };
    }
    if (name === 'GetObjectCommand') {
      const data = bucketObjects.get(input.Key);
      if (data === undefined) {
        throw Object.assign(new Error(`NoSuchKey: ${input.Key}`), {
          name      : 'NoSuchKey',
          Code      : 'NoSuchKey',
          $metadata : { httpStatusCode: 404 },
        });
      }
      return {
        Body: {
          transformToWebStream: (): ReadableStream<Uint8Array> => DataStream.fromBytes(data),
        },
      };
    }
    if (name === 'DeleteObjectCommand') {
      bucketObjects.delete(input.Key);
      return {};
    }
    if (name === 'ListObjectsV2Command') {
      return {
        Contents: [...bucketObjects.keys()].map((Key): { Key: string } => ({ Key })),
      };
    }
    if (name === 'DeleteObjectsCommand') {
      for (const obj of input.Delete?.Objects ?? []) {
        bucketObjects.delete(obj.Key);
      }
      return {};
    }
    throw new Error(`Unsupported mock S3 command: ${name}`);
  };

  return client;
}

async function readRecordBytes(
  dwn: Dwn,
  persona: Awaited<ReturnType<typeof TestDataGenerator.generateDidKeyPersona>>,
  recordId: string,
): Promise<{ code: number; bytes?: Uint8Array }> {
  const read = await RecordsRead.create({ signer: Jws.createSigner(persona), filter: { recordId } });
  const reply = await dwn.processMessage(persona.did, read.message);
  if (reply.status.code !== 200) {
    return { code: reply.status.code };
  }
  return { code: 200, bytes: await DataStream.toBytes(reply.entry!.data!) };
}

async function deleteRecord(
  dwn: Dwn,
  persona: Awaited<ReturnType<typeof TestDataGenerator.generateDidKeyPersona>>,
  recordId: string,
): Promise<number> {
  await Time.minimalSleep();
  const del = await RecordsDelete.create({ signer: Jws.createSigner(persona), recordId });
  return (await dwn.processMessage(persona.did, del.message)).status.code;
}

const s3Available = await isS3Available();

// Core MinIO CRUD + real MinIO recovery & SQLite concurrency suite (skipped when MinIO is unreachable).
describe.skipIf(!s3Available)('DataStoreS3', () => {
  let store: DataStoreS3;
  let s3Client: S3Client;

  beforeAll(async () => {
    s3Client = new S3Client({
      region         : 'us-east-1',
      endpoint       : S3_ENDPOINT,
      forcePathStyle : true,
      credentials    : S3_CREDENTIALS,
    });

    try {
      await s3Client.send(new CreateBucketCommand({ Bucket: S3_BUCKET }));
    } catch (error: any) {
      if (!error.name?.includes('BucketAlready')) {
        throw error;
      }
    }

    const dialect = getTestSqliteDialect();
    const db = new Kysely<DwnDatabaseType>({ dialect });
    try {
      await runDwnStoreMigrations(db, dialect);
    } finally {
      await db.destroy();
    }

    store = new DataStoreS3({
      dialect,
      bucket         : S3_BUCKET,
      s3Client,
      forcePathStyle : true,
    });
    await store.open();
  });

  beforeEach(async () => {
    await store.clear();
  });

  afterAll(async () => {
    await store.clear().catch((): void => {});
    await store.close().catch((): void => {});
    s3Client.destroy();
  });

  describe('put, get, delete, clear', () => {
    it('should store, read, and handle multipart uploads', async () => {
      const tenant = await TestDataGenerator.randomCborSha256Cid();
      const recordId = await TestDataGenerator.randomCborSha256Cid();
      const dataBytes = TestDataGenerator.randomBytes(1_000);
      const dataCid = await Cid.computeDagPbCidFromBytes(dataBytes);

      const { dataSize } = await store.put(tenant, recordId, dataCid, DataStream.fromBytes(dataBytes));
      expect(dataSize).toBe(1_000);
      const result = (await store.get(tenant, recordId, dataCid))!;
      expect(result.dataSize).toBe(1_000);
      expect(await DataStream.toBytes(result.dataStream)).toEqual(dataBytes);

      // 6 MB — exceeds the default 5 MB part size to trigger multipart upload.
      const largeRecordId = await TestDataGenerator.randomCborSha256Cid();
      const largeBytes = TestDataGenerator.randomBytes(6 * 1024 * 1024);
      const largeCid = await Cid.computeDagPbCidFromBytes(largeBytes);
      expect((await store.put(tenant, largeRecordId, largeCid, DataStream.fromBytes(largeBytes))).dataSize).toBe(largeBytes.byteLength);
      const largeResult = (await store.get(tenant, largeRecordId, largeCid))!;
      expect(await DataStream.toBytes(largeResult.dataStream)).toEqual(largeBytes);

      expect(await store.get(tenant, 'missing-rec', 'missing-cid')).toBeUndefined();
      await expect(store.delete('did:key:nonexistent', 'no-record', 'no-cid')).resolves.toBeUndefined();
    });

    it('should be idempotent for the same (tenant, recordId, dataCid) and keep records independent across tenants', async () => {
      const alice = await TestDataGenerator.randomCborSha256Cid();
      const bob = await TestDataGenerator.randomCborSha256Cid();
      const dataBytes = TestDataGenerator.randomBytes(500);
      const dataCid = await Cid.computeDagPbCidFromBytes(dataBytes);
      const aliceRec = await TestDataGenerator.randomCborSha256Cid();
      const bobRec = await TestDataGenerator.randomCborSha256Cid();

      expect((await store.put(alice, aliceRec, dataCid, DataStream.fromBytes(dataBytes))).dataSize).toBe(500);
      expect((await store.put(alice, aliceRec, dataCid, DataStream.fromBytes(dataBytes))).dataSize).toBe(500);
      expect((await store.put(bob, bobRec, dataCid, DataStream.fromBytes(dataBytes))).dataSize).toBe(500);

      await store.delete(alice, aliceRec, dataCid);
      expect(await store.get(alice, aliceRec, dataCid)).toBeUndefined();
      expect(await DataStream.toBytes((await store.get(bob, bobRec, dataCid) as DataStoreGetResult).dataStream)).toEqual(dataBytes);

      await store.clear();
      expect(await store.get(bob, bobRec, dataCid)).toBeUndefined();
    });
  });

  describe('real MinIO delete recovery and SQLite concurrency', () => {
    it('recovers across 3x control + lost S3 delete ack and delayed S3 deletes without corrupting re-uploads', async () => {
      const tmpDir = mkdtempSync(join(tmpdir(), 'dwn-s3-minio-recovery-'));
      const bucket = `dwn-s3-${crypto.randomUUID()}`;
      const client = new S3Client({
        region         : 'us-east-1',
        endpoint       : S3_ENDPOINT,
        forcePathStyle : true,
        credentials    : S3_CREDENTIALS,
      });
      const rawSend = client.send.bind(client);
      const dbPath = join(tmpDir, 'test.sqlite');
      let db: Kysely<DwnDatabaseType> | undefined;
      let dwn: Dwn | undefined;
      let dataStore: DataStoreS3 | undefined;
      let releaseLateDelete: (() => void) | undefined;
      let lateDeletePromise: Promise<any> | undefined;

      try {
        await rawSend(new CreateBucketCommand({ Bucket: bucket }));
        const dialect = getTestSqliteDialect(dbPath);
        db = new Kysely<DwnDatabaseType>({ dialect });
        await runDwnStoreMigrations(db, dialect);
        dataStore = new DataStoreS3({ dialect, bucket, s3Client: client });
        dwn = await Dwn.create({
          dataStore,
          messageStore       : new MessageStoreSql(dialect),
          resumableTaskStore : new ResumableTaskStoreSql(dialect),
        });

        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwn, alice);

        // 3x control + 3x lost S3 delete acknowledgement.
        for (let round = 0; round < 3; round += 1) {
          for (const injectLostReply of [false, true]) {
            const bytes = TestDataGenerator.randomBytes(45_000);
            const first = await TestDataGenerator.generateRecordsWrite({ author: alice, data: bytes });
            const cid = first.message.descriptor.dataCid;

            let injected = false;
            (client as any).send = async (command: any): Promise<any> => {
              const response = await rawSend(command);
              if (injectLostReply && !injected && command.constructor.name === 'DeleteObjectCommand' && String(command.input.Key).startsWith(`${cid}/`)) {
                injected = true;
                throw new Error('simulated lost S3 delete reply');
              }
              return response;
            };

            expect((await dwn.processMessage(alice.did, first.message, { dataStream: DataStream.fromBytes(bytes) })).status.code).toBe(202);
            expect(await deleteRecord(dwn, alice, first.message.recordId)).toBe(202);
            expect(injected).toBe(injectLostReply);
            expect((await readRecordBytes(dwn, alice, first.message.recordId)).code).toBe(404);

            (client as any).send = rawSend;
            const second = await TestDataGenerator.generateRecordsWrite({ author: alice, data: bytes });
            expect((await dwn.processMessage(alice.did, second.message, { dataStream: DataStream.fromBytes(bytes) })).status.code).toBe(202);
            expect(await readRecordBytes(dwn, alice, second.message.recordId)).toEqual({ code: 200, bytes });

            await dataStore.retryPendingDeletes();
            expect(await DataRefs.listPendingDeletes(db)).toEqual([]);
            expect(await readRecordBytes(dwn, alice, second.message.recordId)).toEqual({ code: 200, bytes });
          }
        }

        // Delayed / timed-out S3 delete arriving AFTER a fresh re-upload of the same payload.
        const lateBytes = TestDataGenerator.randomBytes(45_000);
        const firstLate = await TestDataGenerator.generateRecordsWrite({ author: alice, data: lateBytes });
        const lateCid = firstLate.message.descriptor.dataCid;
        expect((await dwn.processMessage(alice.did, firstLate.message, { dataStream: DataStream.fromBytes(lateBytes) })).status.code).toBe(202);

        const lateGate = new Promise<void>((resolve) => { releaseLateDelete = resolve; });
        let timedOutKey: string | undefined;

        (client as any).send = async (command: any): Promise<any> => {
          if (lateDeletePromise === undefined && command.constructor.name === 'DeleteObjectCommand' && String(command.input.Key).startsWith(`${lateCid}/`)) {
            timedOutKey = String(command.input.Key);
            lateDeletePromise = lateGate.then((): Promise<any> => rawSend(command));
            throw new Error('simulated S3 delete timeout');
          }
          return rawSend(command);
        };

        expect(await deleteRecord(dwn, alice, firstLate.message.recordId)).toBe(202);
        expect(timedOutKey).toBeDefined();
        (client as any).send = rawSend;

        const secondLate = await TestDataGenerator.generateRecordsWrite({ author: alice, data: lateBytes });
        expect((await dwn.processMessage(alice.did, secondLate.message, { dataStream: DataStream.fromBytes(lateBytes) })).status.code).toBe(202);

        // Execute the timed-out delete late — must NOT touch secondLate's immutable key.
        releaseLateDelete?.();
        await lateDeletePromise;
        lateDeletePromise = undefined;

        expect(await readRecordBytes(dwn, alice, secondLate.message.recordId)).toEqual({ code: 200, bytes: lateBytes });
        expect(await dataStore.retryPendingDeletes()).toEqual({ deleted: [timedOutKey!], failed: [] });
        const remainingKeys = ((await rawSend(new ListObjectsV2Command({ Bucket: bucket, Prefix: `${lateCid}/` }))).Contents ?? [])
          .map((obj): string | undefined => obj.Key);
        expect(remainingKeys).toHaveLength(1);
        expect(remainingKeys[0]).not.toBe(timedOutKey);
      } finally {
        releaseLateDelete?.();
        await lateDeletePromise?.catch((): void => {});
        (client as any).send = rawSend;
        await dataStore?.clear().catch((): void => {});
        await dwn?.close().catch((): void => {});
        await db?.destroy().catch((): void => {});
        await rawSend(new DeleteBucketCommand({ Bucket: bucket })).catch((): void => {});
        client.destroy();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }, 30_000);

    it('handles 10 concurrent 40KB RecordsWrites sharing one SQLite file across two Dwn instances with zero SQLITE_BUSY', async () => {
      const tmpDir = mkdtempSync(join(tmpdir(), 'dwn-s3-sqlite-conc-'));
      const bucket = `dwn-s3-${crypto.randomUUID()}`;
      const client = new S3Client({
        region         : 'us-east-1',
        endpoint       : S3_ENDPOINT,
        forcePathStyle : true,
        credentials    : S3_CREDENTIALS,
      });
      const dbPath = join(tmpDir, 'shared.sqlite');
      let dwnA: Dwn | undefined;
      let dwnB: Dwn | undefined;
      let dsA: DataStoreS3 | undefined;

      try {
        await client.send(new CreateBucketCommand({ Bucket: bucket }));
        const initDialect = getTestSqliteDialect(dbPath);
        const initDb = new Kysely<DwnDatabaseType>({ dialect: initDialect });
        try {
          await runDwnStoreMigrations(initDb, initDialect);
        } finally {
          await initDb.destroy();
        }

        const makeDwn = async (): Promise<{ dwn: Dwn; ds: DataStoreS3 }> => {
          const d = getTestSqliteDialect(dbPath);
          const ds = new DataStoreS3({ dialect: d, bucket, s3Client: client });
          const instance = await Dwn.create({
            dataStore          : ds,
            messageStore       : new MessageStoreSql(d),
            resumableTaskStore : new ResumableTaskStoreSql(d),
          });
          return { dwn: instance, ds };
        };

        const a = await makeDwn();
        const b = await makeDwn();
        dwnA = a.dwn;
        dsA = a.ds;
        dwnB = b.dwn;
        const dwns = [dwnA, dwnB];

        const alice = await TestDataGenerator.generateDidKeyPersona();
        await TestDataGenerator.installDefaultTestModule(dwnA, alice);

        const writes = await Promise.all(
          Array.from({ length: 10 }, () =>
            TestDataGenerator.generateRecordsWrite({ author: alice, data: TestDataGenerator.randomBytes(40_000) })
          ),
        );

        const startedAt = Date.now();
        const replies = await Promise.all(
          writes.map((write, index) =>
            dwns[index % dwns.length].processMessage(alice.did, write.message, { dataStream: write.dataStream })
          ),
        );
        const elapsedMs = Date.now() - startedAt;

        expect(replies.map((r): number => r.status.code)).toEqual(Array(10).fill(202));
        expect(elapsedMs).toBeLessThan(5_000);

        for (const write of writes) {
          expect(await readRecordBytes(dwnA, alice, write.message.recordId)).toEqual({
            code  : 200,
            bytes : write.dataBytes,
          });
        }
      } finally {
        await dsA?.clear().catch((): void => {});
        await dwnA?.close().catch((): void => {});
        await dwnB?.close().catch((): void => {});
        await client.send(new DeleteBucketCommand({ Bucket: bucket })).catch((): void => {});
        client.destroy();
        rmSync(tmpDir, { recursive: true, force: true });
      }
    }, 30_000);
  });
});

// Always-run unit tests using an in-memory S3Client mock (runs even without MinIO).
describe('DataStoreS3 (in-memory S3 mock)', () => {
  let store: DataStoreS3;
  let objects: Map<string, Uint8Array>;
  let mockS3Client: S3Client;
  let mockDialect: SqliteDialect;
  let inspectDb: Kysely<DwnDatabaseType>;

  beforeAll(async () => {
    objects = new Map<string, Uint8Array>();
    mockS3Client = createMockS3Client(objects);
    mockDialect = getTestSqliteDialect();
    inspectDb = new Kysely<DwnDatabaseType>({ dialect: mockDialect });
    await runDwnStoreMigrations(inspectDb, mockDialect);

    store = new DataStoreS3({
      dialect  : mockDialect,
      bucket   : S3_BUCKET,
      s3Client : mockS3Client,
    });
    await store.open();
  });

  beforeEach(async () => {
    await store.clear();
  });

  afterAll(async () => {
    await store.clear().catch((): void => {});
    await store.close().catch((): void => {});
    await inspectDb.destroy().catch((): void => {});
  });

  it('supports staged put commit/abort, associate sharing a record objectKey, and owner-scoped delete', async () => {
    const tenant = 'did:example:s3-alice';
    const recordId = 'rec-s3-1';
    const bytes = new TextEncoder().encode('s3-staged-owner-payload');
    const dataCid = await Cid.computeDagPbCidFromBytes(bytes);

    // Abort before commit() deletes the uploaded S3 key; commit() after abort() rejects.
    const aborted = await store.put(tenant, recordId, dataCid, DataStream.fromBytes(bytes), { staged: true });
    expect(keysForCid(objects, dataCid)).toHaveLength(1);
    await aborted.abort!();
    await aborted.abort!(); // idempotent
    expect(objects.size).toBe(0);
    await expect(aborted.commit!('owner-after-abort')).rejects.toThrow(/cannot commit aborted staged upload/i);
    expect(await store.associate(tenant, recordId, dataCid, 'owner-missing')).toBeUndefined();

    // Commit publishes directly to immutable <cid>/<uuid> key (no CopyObject).
    const staged = await store.put(tenant, recordId, dataCid, DataStream.fromBytes(bytes), { staged: true });
    await staged.commit!('owner-1');
    await staged.commit!('owner-1'); // idempotent
    expect(keysForCid(objects, dataCid)).toHaveLength(1);

    // Associate shares the same record's S3 objectKey across owner versions.
    const assoc = await store.associate(tenant, recordId, dataCid, 'owner-2');
    expect(assoc?.dataSize).toBe(bytes.byteLength);
    expect(keysForCid(objects, dataCid)).toHaveLength(1);

    // Deleting owner-1 preserves owner-2's shared objectKey; deleting owner-2 retires & deletes it.
    await store.delete(tenant, recordId, dataCid, { ownerId: 'owner-1' });
    const read = await store.get(tenant, recordId, dataCid);
    expect(read?.dataSize).toBe(bytes.byteLength);
    expect(await DataStream.toBytes(read!.dataStream)).toEqual(bytes);

    await store.delete(tenant, recordId, dataCid, { ownerId: 'owner-2' });
    expect(keysForCid(objects, dataCid)).toHaveLength(0);
  });

  it('makes a rejected staged commit() terminal while preserving concurrent/repeated commits and safe no-op abort()', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dwn-s3-terminal-commit-'));
    let localStore: DataStoreS3 | undefined;
    let localDb: Kysely<DwnDatabaseType> | undefined;
    try {
      const dbPath = join(tmpDir, 'terminal.sqlite');
      const baseDialect = getTestSqliteDialect(dbPath);
      localDb = new Kysely<DwnDatabaseType>({ dialect: baseDialect });
      await runDwnStoreMigrations(localDb, baseDialect);

      let failAfterCommit = false;
      const origCreateDriver = baseDialect.createDriver.bind(baseDialect);
      const faultyDialect = new Proxy(baseDialect, {
        get(target, prop, receiver): unknown {
          if (prop === 'createDriver') {
            return (): ReturnType<typeof origCreateDriver> => {
              const driver = origCreateDriver();
              const origCommit = driver.commitTransaction.bind(driver);
              driver.commitTransaction = async (...args): Promise<void> => {
                await origCommit(...args);
                if (failAfterCommit) {
                  failAfterCommit = false;
                  throw new Error('simulated lost SQL commit acknowledgement');
                }
              };
              return driver;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });

      const localObjects = new Map<string, Uint8Array>();
      const client = createMockS3Client(localObjects);
      const rawSend = (client as any).send.bind(client);
      localStore = new DataStoreS3({ dialect: faultyDialect, bucket: S3_BUCKET, s3Client: client });
      await localStore.open();

      const tenant = 'did:example:s3-terminal';
      const bytes = new TextEncoder().encode('terminal-failed-commit-payload');
      const dataCid = await Cid.computeDagPbCidFromBytes(bytes);

      // 1 & 2. Lost SQL commit ack -> delete (both queued pending delete AND completed S3 delete):
      //        retrying commit() on the original handle rejects; abort() is a no-op; fresh upload survives sweep.
      for (const deleteMode of ['queued', 'deleted'] as const) {
        await localStore.clear();
        const staged = await localStore.put(tenant, `rec-${deleteMode}`, dataCid, DataStream.fromBytes(bytes), { staged: true });
        const [firstKey] = keysForCid(localObjects, dataCid);

        failAfterCommit = true;
        await expect(staged.commit!('owner-a')).rejects.toThrow();
        expect(failAfterCommit).toBe(false);

        if (deleteMode === 'queued') {
          (client as any).send = async (cmd: any): Promise<any> => {
            if (cmd.constructor.name === 'DeleteObjectCommand') {
              throw new Error('temporary S3 outage');
            }
            return rawSend(cmd);
          };
        }
        await localStore.delete(tenant, `rec-${deleteMode}`, dataCid, { ownerId: 'owner-a' });
        (client as any).send = rawSend;

        await expect(staged.commit!('owner-a')).rejects.toThrow(/previous commit failed; create a fresh upload instead/i);
        // abort() after failed commit() must emit 0 S3 deletes.
        let deleteCalls = 0;
        (client as any).send = async (cmd: any): Promise<any> => {
          if (cmd.constructor.name === 'DeleteObjectCommand') {
            deleteCalls += 1;
          }
          return rawSend(cmd);
        };
        await staged.abort!();
        (client as any).send = rawSend;
        expect(deleteCalls).toBe(0);
        expect(localObjects.has(firstKey)).toBe(deleteMode === 'queued');

        // Fresh upload succeeds, survives retryPendingDeletes(), and reads back exact bytes.
        await localStore.put(tenant, `rec-${deleteMode}`, dataCid, DataStream.fromBytes(bytes), { ownerId: 'owner-a' });
        const sweep = await localStore.retryPendingDeletes();
        expect(sweep.failed).toEqual([]);
        expect(sweep.deleted).toEqual(deleteMode === 'queued' ? [firstKey] : []);

        const read = await localStore.get(tenant, `rec-${deleteMode}`, dataCid);
        expect(read).toBeDefined();
        expect(await DataStream.toBytes(read!.dataStream)).toEqual(bytes);
      }

      // 3. Concurrent commit() callers share the in-flight commit and repeated commit() after success is idempotent.
      await localStore.clear();
      const concurrent = await localStore.put(tenant, 'rec-conc', dataCid, DataStream.fromBytes(bytes), { staged: true });
      await Promise.all([concurrent.commit!('owner-c'), concurrent.commit!('owner-c')]);
      await concurrent.commit!('owner-c');
      await concurrent.abort!(); // no-op after commit
      expect(await DataStream.toBytes((await localStore.get(tenant, 'rec-conc', dataCid))!.dataStream)).toEqual(bytes);
    } finally {
      await localStore?.close().catch((): void => {});
      await localDb?.destroy().catch((): void => {});
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('leaves the S3 object untouched and queues zero pending deletes when SQL reference deletion fails', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dwn-s3-sql-fail-'));
    let localStore: DataStoreS3 | undefined;
    let localInspectDb: Kysely<DwnDatabaseType> | undefined;
    try {
      const dbPath = join(tmpDir, 'sql-fail.sqlite');
      let failDeleteSqlOnce = false;
      const dialect = new SqliteDialect({
        database: async (): Promise<ReturnType<typeof createBunSqliteDatabase>> => {
          const inner = createBunSqliteDatabase(dbPath, { create: true });
          return {
            close   : (): void => inner.close(),
            prepare : (sqlText: string): ReturnType<typeof inner.prepare> => {
              if (failDeleteSqlOnce && /delete\s+from\s+"?dataRefs"?/i.test(sqlText)) {
                failDeleteSqlOnce = false;
                throw new Error('simulated SQL delete failure');
              }
              return inner.prepare(sqlText);
            },
          };
        },
      });
      localInspectDb = new Kysely<DwnDatabaseType>({ dialect });
      await runDwnStoreMigrations(localInspectDb, dialect);

      const localObjects = new Map<string, Uint8Array>();
      const client = createMockS3Client(localObjects);
      const originalSend = (client as any).send.bind(client);
      let deleteCommandCalls = 0;
      (client as any).send = async (command: any): Promise<any> => {
        if (command.constructor.name === 'DeleteObjectCommand') {
          deleteCommandCalls += 1;
        }
        return originalSend(command);
      };

      localStore = new DataStoreS3({ dialect, bucket: S3_BUCKET, s3Client: client });
      await localStore.open();

      const bytes = new TextEncoder().encode('sql-commit-failure-preserves-s3');
      const dataCid = await Cid.computeDagPbCidFromBytes(bytes);
      await localStore.put('did:example:alice', 'rec-sql-fail', dataCid, DataStream.fromBytes(bytes), { ownerId: 'owner-1' });

      failDeleteSqlOnce = true;
      await expect(
        localStore.delete('did:example:alice', 'rec-sql-fail', dataCid, { ownerId: 'owner-1' })
      ).rejects.toThrow('simulated SQL delete failure');

      expect(deleteCommandCalls).toBe(0);
      expect(keysForCid(localObjects, dataCid)).toHaveLength(1);
      expect(await DataRefs.listPendingDeletes(localInspectDb)).toEqual([]);
      expect(await DataStream.toBytes((await localStore.get('did:example:alice', 'rec-sql-fail', dataCid))!.dataStream)).toEqual(bytes);
    } finally {
      await localStore?.close().catch((): void => {});
      await localInspectDb?.destroy().catch((): void => {});
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('drains delete() best-effort, queues pending deletes on S3 outages, and only clears outbox on explicit NoSuchKey or success', async () => {
    const tenant = 'did:example:s3-outbox';
    const bytes = new TextEncoder().encode('outbox-and-404-handling-payload');
    const dataCid = await Cid.computeDagPbCidFromBytes(bytes);

    await store.put(tenant, 'rec-outbox', dataCid, DataStream.fromBytes(bytes), { ownerId: 'owner-1' });
    const [retiredKey] = keysForCid(objects, dataCid);

    const originalSend = (mockS3Client as any).send.bind(mockS3Client);
    let mode: 'down' | 'no-such-bucket' | 'empty-404' | 'html-404' | 'not-found-404' | 'no-such-key' = 'down';
    (mockS3Client as any).send = async (command: any): Promise<any> => {
      if (command.constructor.name === 'DeleteObjectCommand' && command.input.Key === retiredKey) {
        if (mode === 'down') {
          throw new Error('simulated S3 503');
        }
        if (mode === 'no-such-bucket') {
          throw Object.assign(new Error('The specified bucket does not exist'), {
            name      : 'NoSuchBucket',
            Code      : 'NoSuchBucket',
            $metadata : { httpStatusCode: 404 },
          });
        }
        if (mode === 'empty-404') {
          throw Object.assign(new Error('UnknownError'), { name: '404', $metadata: { httpStatusCode: 404 } });
        }
        if (mode === 'html-404') {
          throw Object.assign(new Error('<html><body>404 Not Found</body></html>'), { $metadata: { httpStatusCode: 404 } });
        }
        if (mode === 'not-found-404') {
          throw Object.assign(new Error('NotFound'), { name: 'NotFound', $metadata: { httpStatusCode: 404 } });
        }
        if (mode === 'no-such-key') {
          objects.delete(retiredKey);
          throw Object.assign(new Error(`NoSuchKey: ${retiredKey}`), {
            name      : 'NoSuchKey',
            Code      : 'NoSuchKey',
            $metadata : { httpStatusCode: 404 },
          });
        }
      }
      return originalSend(command);
    };

    try {
      // delete() succeeds even while S3 DeleteObject fails, queuing the retired key in dataPendingDeletes.
      await store.delete(tenant, 'rec-outbox', dataCid, { ownerId: 'owner-1' });
      expect(await store.get(tenant, 'rec-outbox', dataCid)).toBeUndefined();
      expect(await DataRefs.listPendingDeletes(inspectDb)).toEqual([retiredKey]);
      expect(objects.has(retiredKey)).toBe(true);

      // Misconfigured bucket & wrong-endpoint 404 responses MUST keep the outbox row queued.
      for (const errMode of ['no-such-bucket', 'empty-404', 'html-404', 'not-found-404'] as const) {
        mode = errMode;
        const sweep = await store.retryPendingDeletes();
        expect(sweep.deleted).toEqual([]);
        expect(sweep.failed).toHaveLength(1);
        expect(sweep.failed[0].objectKey).toBe(retiredKey);
        expect(await DataRefs.listPendingDeletes(inspectDb)).toEqual([retiredKey]);
      }

      // Explicit NoSuchKey clears the outbox cleanly.
      mode = 'no-such-key';
      expect(await store.retryPendingDeletes()).toEqual({ deleted: [retiredKey], failed: [] });
      expect(await DataRefs.listPendingDeletes(inspectDb)).toEqual([]);
      expect(objects.has(retiredKey)).toBe(false);
    } finally {
      (mockS3Client as any).send = originalSend;
    }
  });

  it('self-heals exact-match 404 refs on put(), returns undefined from associate() on 404, and propagates ambiguous HeadObject errors', async () => {
    const tenant = 'did:example:s3-heal';
    const recordId = 'rec-heal';
    const bytes = new TextEncoder().encode('exact-match-404-self-heal-payload');
    const dataCid = await Cid.computeDagPbCidFromBytes(bytes);

    await store.put(tenant, recordId, dataCid, DataStream.fromBytes(bytes), { ownerId: 'owner-1' });
    const [initialKey] = keysForCid(objects, dataCid);
    objects.delete(initialKey);

    expect(await store.associate(tenant, recordId, dataCid, 'owner-assoc-missing')).toBeUndefined();

    // Exact-match re-put repairs the broken objectKey and retires the dead key.
    const repaired = await store.put(tenant, recordId, dataCid, DataStream.fromBytes(bytes), { ownerId: 'owner-1' });
    expect(repaired.dataSize).toBe(bytes.byteLength);
    const [repairedKey] = keysForCid(objects, dataCid);
    expect(repairedKey).toBeDefined();
    expect(repairedKey).not.toBe(initialKey);
    expect(await DataStream.toBytes((await store.get(tenant, recordId, dataCid))!.dataStream)).toEqual(bytes);

    const originalSend = (mockS3Client as any).send.bind(mockS3Client);
    (mockS3Client as any).send = async (command: any): Promise<any> => {
      if (command.constructor.name === 'HeadObjectCommand') {
        throw Object.assign(new Error('Forbidden'), { name: 'Forbidden', $metadata: { httpStatusCode: 403 } });
      }
      return originalSend(command);
    };
    try {
      await expect(store.associate(tenant, recordId, dataCid, 'owner-403')).rejects.toThrow('Forbidden');
      await expect(
        store.put(tenant, recordId, dataCid, DataStream.fromBytes(bytes), { ownerId: 'owner-1' })
      ).rejects.toThrow('Forbidden');
    } finally {
      (mockS3Client as any).send = originalSend;
    }
  });

  it('tries all live generations in get(), returns undefined on concurrent delete, and propagates non-404 errors', async () => {
    const tenant = 'did:example:s3-multigen';
    const recordId = 'rec-multigen';
    const bytes = new TextEncoder().encode('multigen-fallback-and-concurrent-delete');
    const dataCid = await Cid.computeDagPbCidFromBytes(bytes);

    const keyA = `${dataCid}/a-first`;
    const keyB = `${dataCid}/b-second`;
    objects.set(keyA, bytes);
    objects.set(keyB, bytes);
    await inspectDb.insertInto('dataRefs').values([
      { tenant, recordId, dataCid, ownerId: 'owner-1', dataSize: bytes.byteLength, objectKey: keyA },
      { tenant, recordId, dataCid, ownerId: 'owner-2', dataSize: bytes.byteLength, objectKey: keyB },
    ]).execute();

    // Missing first generation falls back cleanly to second generation.
    objects.delete(keyA);
    expect(await DataStream.toBytes((await store.get(tenant, recordId, dataCid))!.dataStream)).toEqual(bytes);

    // Missing second generation falls back cleanly to first generation.
    objects.set(keyA, bytes);
    objects.delete(keyB);
    expect(await DataStream.toBytes((await store.get(tenant, recordId, dataCid))!.dataStream)).toEqual(bytes);

    // Both live generations missing -> genuine S3 corruption throws NoSuchKey.
    objects.delete(keyA);
    await expect(store.get(tenant, recordId, dataCid)).rejects.toThrow(/NoSuchKey/i);

    // Concurrent replacement (obj1 -> obj2) between SQL lookup and S3 GetObject retries and returns obj2 bytes.
    objects.set(keyA, bytes);
    await inspectDb.deleteFrom('dataRefs').where('ownerId', '=', 'owner-2').execute();
    const originalSend = (mockS3Client as any).send.bind(mockS3Client);
    let mode: 'concurrent-replace' | 'concurrent-delete' | '503' = 'concurrent-replace';
    (mockS3Client as any).send = async (command: any): Promise<any> => {
      if (command.constructor.name === 'GetObjectCommand') {
        if (mode === 'concurrent-replace' && command.input.Key === keyA) {
          objects.set(keyB, bytes);
          await inspectDb.updateTable('dataRefs').set({ objectKey: keyB }).where('objectKey', '=', keyA).execute();
          objects.delete(keyA);
        } else if (mode === 'concurrent-delete') {
          await inspectDb.deleteFrom('dataRefs').where('objectKey', '=', keyB).execute();
          objects.delete(keyB);
        } else if (mode === '503') {
          throw Object.assign(new Error('ServiceUnavailable'), { name: 'ServiceUnavailable', $metadata: { httpStatusCode: 503 } });
        }
      }
      return originalSend(command);
    };
    try {
      const replacedRead = await store.get(tenant, recordId, dataCid);
      expect(replacedRead).toBeDefined();
      expect(await DataStream.toBytes(replacedRead!.dataStream)).toEqual(bytes);

      mode = 'concurrent-delete';
      expect(await store.get(tenant, recordId, dataCid)).toBeUndefined();

      await store.put(tenant, recordId, dataCid, DataStream.fromBytes(bytes), { ownerId: 'owner-503' });
      mode = '503';
      await expect(store.get(tenant, recordId, dataCid)).rejects.toThrow('ServiceUnavailable');
    } finally {
      (mockS3Client as any).send = originalSend;
    }
  });

  it('supports DWN A -> B -> A updates, grant revocation during S3 outages, and ignores unrelated stuck pending deletes', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dwn-s3-dwn-flow-'));
    let dwn: Dwn | undefined;
    let localDb: Kysely<DwnDatabaseType> | undefined;
    try {
      const dialect = getTestSqliteDialect(join(tmpDir, 'dwn.sqlite'));
      localDb = new Kysely<DwnDatabaseType>({ dialect });
      await runDwnStoreMigrations(localDb, dialect);

      const bucketObjects = new Map<string, Uint8Array>();
      const s3Client = createMockS3Client(bucketObjects);
      const rawSend = (s3Client as any).send.bind(s3Client);
      const dataStore = new DataStoreS3({ dialect, bucket: S3_BUCKET, s3Client });
      dwn = await Dwn.create({
        dataStore,
        messageStore       : new MessageStoreSql(dialect),
        resumableTaskStore : new ResumableTaskStoreSql(dialect),
      });

      const alice = await TestDataGenerator.generateDidKeyPersona();
      const bob = await TestDataGenerator.generateDidKeyPersona();
      await TestDataGenerator.installDefaultTestModule(dwn, alice);

      // A -> B -> A + metadata-only associate() update.
      const bytesA = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 4096);
      const bytesB = TestDataGenerator.randomBytes(DwnConstant.maxDataSizeAllowedToBeEncoded + 6144);
      const writeA1 = await TestDataGenerator.generateRecordsWrite({ author: alice, data: bytesA });
      expect((await dwn.processMessage(alice.did, writeA1.message, { dataStream: DataStream.fromBytes(bytesA) })).status.code).toBe(202);

      await Time.minimalSleep();
      const writeB = await TestDataGenerator.generateFromRecordsWrite({ author: alice, existingWrite: writeA1.recordsWrite, data: bytesB });
      expect((await dwn.processMessage(alice.did, writeB.message, { dataStream: DataStream.fromBytes(bytesB) })).status.code).toBe(202);
      expect(keysForCid(bucketObjects, writeA1.message.descriptor.dataCid)).toHaveLength(0);

      await Time.minimalSleep();
      const writeA2 = await TestDataGenerator.generateFromRecordsWrite({ author: alice, existingWrite: writeB.recordsWrite, data: bytesA });
      expect((await dwn.processMessage(alice.did, writeA2.message, { dataStream: DataStream.fromBytes(bytesA) })).status.code).toBe(202);
      expect(keysForCid(bucketObjects, writeB.message.descriptor.dataCid)).toHaveLength(0);

      await Time.minimalSleep();
      const metaUpdate = await RecordsWrite.createFrom({ recordsWriteMessage: writeA2.message, signer: Jws.createSigner(alice), published: true });
      expect((await dwn.processMessage(alice.did, metaUpdate.message)).status.code).toBe(202);
      expect(await readRecordBytes(dwn, alice, writeA1.message.recordId)).toEqual({ code: 200, bytes: bytesA });

      expect(await deleteRecord(dwn, alice, writeA1.message.recordId)).toBe(202);
      expect(keysForCid(bucketObjects, writeA1.message.descriptor.dataCid)).toHaveLength(0);

      // Grant revocation completes cleanly during S3 503 outage & ignores unrelated stuck outbox keys.
      const moduleDef = { module: 'http://revoke-s3.example', published: false, types: { foo: {} }, structure: { foo: {} } };
      const cfg = await TestDataGenerator.generateModulesConfigure({ author: alice, moduleDefinition: moduleDef });
      expect((await dwn.processMessage(alice.did, cfg.message)).status.code).toBe(202);

      const grant = await PermissionsModule.createGrant({
        signer      : Jws.createSigner(alice),
        grantedTo   : bob.did,
        dateExpires : Time.createOffsetTimestamp({ seconds: 86_400 }),
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: moduleDef.module },
      });
      expect((await dwn.processMessage(alice.did, grant.recordsWrite.message, {
        dataStream: DataStream.fromBytes(grant.permissionGrantBytes),
      })).status.code).toBe(202);

      const future = Time.createOffsetTimestamp({ seconds: 60 });
      const writeGranted = await TestDataGenerator.generateRecordsWrite({
        author            : bob,
        module            : moduleDef.module,
        modulePath        : 'foo',
        data              : bytesA,
        permissionGrantId : grant.recordsWrite.message.recordId,
        dateCreated       : future,
        messageTimestamp  : future,
      });
      expect((await dwn.processMessage(alice.did, writeGranted.message, { dataStream: writeGranted.dataStream })).status.code).toBe(202);
      const [grantedKey] = keysForCid(bucketObjects, writeGranted.message.descriptor.dataCid);
      const stuckOtherKey = `${writeGranted.message.descriptor.dataCid}/other-tenant-stuck`;
      await DataRefs.insertPendingDeleteIfAbsent(localDb, dialect, stuckOtherKey, 1);

      let stuckAttempts = 0;
      (s3Client as any).send = async (command: any): Promise<any> => {
        if (command.constructor.name === 'DeleteObjectCommand') {
          if (command.input.Key === stuckOtherKey) {
            stuckAttempts += 1;
            throw new Error('AccessDenied on stuck key');
          }
          if (command.input.Key === grantedKey) {
            throw new Error('S3 503 SlowDown');
          }
        }
        return rawSend(command);
      };

      const rev = await PermissionsModule.createRevocation({
        signer : Jws.createSigner(alice),
        grant  : PermissionGrant.parse(grant.dataEncodedMessage),
      });
      expect((await dwn.processMessage(alice.did, rev.recordsWrite.message, {
        dataStream: DataStream.fromBytes(rev.permissionRevocationBytes),
      })).status.code).toBe(202);

      expect(stuckAttempts).toBe(0);
      const q = await dwn.processMessage(alice.did, (await RecordsQuery.create({
        signer : Jws.createSigner(alice),
        filter : { module: moduleDef.module },
      })).message);
      expect(q.entries).toHaveLength(0);
      expect((await readRecordBytes(dwn, alice, writeGranted.message.recordId)).code).toBe(404);
      expect(await DataRefs.listPendingDeletes(localDb)).toContain(grantedKey);

      (s3Client as any).send = rawSend;
      expect((await dataStore.retryPendingDeletes()).deleted).toEqual([stuckOtherKey, grantedKey]);
      expect(bucketObjects.size).toBe(0);
    } finally {
      await dwn?.close().catch((): void => {});
      await localDb?.destroy().catch((): void => {});
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('fails fast in open() on legacy pre-003 dataRefs rows with NULL objectKey and destroys the connection handle', async () => {
    const legacyCid = await Cid.computeDagPbCidFromBytes(new TextEncoder().encode('legacy-pre-003'));
    await inspectDb.insertInto('dataRefs').values({
      tenant    : 'did:example:legacy',
      recordId  : 'rec-legacy',
      dataCid   : legacyCid,
      ownerId   : 'owner-legacy',
      dataSize  : 14,
      objectKey : null,
    }).execute();

    const incompatible = new DataStoreS3({ dialect: mockDialect, bucket: S3_BUCKET, s3Client: mockS3Client });
    await expect(incompatible.open()).rejects.toThrow(/incompatible dataRefs rows with NULL objectKey/i);
    // Handle was cleaned up — store remains closed until rows are cleared.
    await expect(incompatible.get('did:example:legacy', 'rec-legacy', legacyCid)).rejects.toThrow('Connection to database not open');

    await inspectDb.deleteFrom('dataRefs').where('dataCid', '=', legacyCid).execute();
    await incompatible.open();
    await incompatible.close();
  });

  for (const sqlDialect of [testMysqlDialect, testPostgresDialect]) {
    it(`supports put/associate/delete/retryPendingDeletes on ${sqlDialect.name}`, async () => {
      const db = new Kysely<DwnDatabaseType>({ dialect: sqlDialect });
      const bucketObjects = new Map<string, Uint8Array>();
      const client = createMockS3Client(bucketObjects);
      const multiStore = new DataStoreS3({ dialect: sqlDialect, bucket: S3_BUCKET, s3Client: client });
      try {
        await runDwnStoreMigrations(db, sqlDialect);
        await multiStore.open();
        await multiStore.clear();

        const bytes = new TextEncoder().encode(`multi-db-${sqlDialect.name}`);
        const dataCid = await Cid.computeDagPbCidFromBytes(bytes);
        await multiStore.put('did:example:alice', 'rec-1', dataCid, DataStream.fromBytes(bytes), { ownerId: 'owner-1' });
        const assoc = await multiStore.associate('did:example:alice', 'rec-1', dataCid, 'owner-2');
        expect(assoc?.dataSize).toBe(bytes.byteLength);

        await multiStore.delete('did:example:alice', 'rec-1', dataCid, { ownerId: 'owner-1' });
        expect(await DataStream.toBytes((await multiStore.get('did:example:alice', 'rec-1', dataCid))!.dataStream)).toEqual(bytes);

        const rawSend = (client as any).send.bind(client);
        let failOnce = true;
        (client as any).send = async (cmd: any): Promise<any> => {
          if (cmd.constructor.name === 'DeleteObjectCommand' && failOnce) {
            failOnce = false;
            throw new Error('transient S3 error');
          }
          return rawSend(cmd);
        };
        await multiStore.delete('did:example:alice', 'rec-1', dataCid, { ownerId: 'owner-2' });
        (client as any).send = rawSend;

        const [pendingKey] = await DataRefs.listPendingDeletes(db);
        expect(pendingKey).toBeDefined();
        expect(await multiStore.retryPendingDeletes()).toEqual({ deleted: [pendingKey], failed: [] });
        expect(bucketObjects.size).toBe(0);
      } finally {
        await multiStore.clear().catch((): void => {});
        await multiStore.close().catch((): void => {});
        await db.destroy().catch((): void => {});
      }
    });
  }
});
