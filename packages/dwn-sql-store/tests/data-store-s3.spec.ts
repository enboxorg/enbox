/* eslint-disable mocha/no-top-level-hooks -- describe.skipIf() is not recognised by eslint-plugin-mocha */
import type { DataStoreGetResult } from '@enbox/dwn-sdk-js';
import type { DwnDatabaseType } from '../src/types.js';

import { DataStoreS3 } from '../src/data-store-s3.js';
import { getTestSqliteDialect } from './test-dialects.js';
import { Kysely } from 'kysely';
import { runDwnStoreMigrations } from '../src/migration-runner.js';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { Cid, DataStream, TestDataGenerator } from '@enbox/dwn-sdk-js';
import { CreateBucketCommand, ListBucketsCommand, S3Client } from '@aws-sdk/client-s3';

// ---------------------------------------------------------------------------
// MinIO / S3 test configuration
// ---------------------------------------------------------------------------

const S3_ENDPOINT = process.env.S3_ENDPOINT ?? 'http://localhost:9000';
const S3_BUCKET = 'dwn-test-data';
const S3_CREDENTIALS = {
  accessKeyId     : process.env.S3_ACCESS_KEY ?? 'minioadmin',
  secretAccessKey : process.env.S3_SECRET_KEY ?? 'minioadmin',
};

/**
 * Probe whether a usable S3-compatible service is reachable at {@link S3_ENDPOINT}.
 * Returns `true` when the ListBuckets call succeeds within 2 seconds.
 */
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

const s3Available = await isS3Available();

// Wrap entire suite: the `describe.skipIf(...)` call prevents every nested
// test from registering when MinIO is unreachable, so the suite passes
// cleanly and no coverage artefacts are distorted by "store is undefined" errors.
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

    // Ensure the test bucket exists.
    try {
      await s3Client.send(new CreateBucketCommand({ Bucket: S3_BUCKET }));
    } catch (error: any) {
      // BucketAlreadyOwnedByYou / BucketAlreadyExists are fine.
      if (!error.name?.includes('BucketAlready')) {
        throw error;
      }
    }

    const dialect = getTestSqliteDialect();

    // Run migrations before opening the store — the dataRefs table must exist.
    const db = new Kysely<DwnDatabaseType>({ dialect });
    await runDwnStoreMigrations(db, dialect);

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
    await store.clear();
    await store.close();
    s3Client.destroy();
  });

  // ---------------------------------------------------------------------------
  // put + get round-trip
  // ---------------------------------------------------------------------------

  describe('put', () => {
    it('should return the correct data size after storing', async () => {
      const tenant = await TestDataGenerator.randomCborSha256Cid();
      const recordId = await TestDataGenerator.randomCborSha256Cid();

      const dataBytes = TestDataGenerator.randomBytes(1_000);
      const dataCid = await Cid.computeDagPbCidFromBytes(dataBytes);

      const { dataSize } = await store.put(tenant, recordId, dataCid, DataStream.fromBytes(dataBytes));
      expect(dataSize).toBe(1_000);

      // Round-trip: read back and verify content.
      const result = (await store.get(tenant, recordId, dataCid))!;
      expect(result).toBeDefined();
      expect(result.dataSize).toBe(1_000);

      const storedBytes = await DataStream.toBytes(result.dataStream);
      expect(storedBytes).toEqual(dataBytes);
    });

    it('should handle large data via multipart upload', async () => {
      const tenant = await TestDataGenerator.randomCborSha256Cid();
      const recordId = await TestDataGenerator.randomCborSha256Cid();

      // 6 MB — exceeds the default 5 MB part size to trigger multipart.
      const dataBytes = TestDataGenerator.randomBytes(6 * 1024 * 1024);
      const dataCid = await Cid.computeDagPbCidFromBytes(dataBytes);

      const { dataSize } = await store.put(tenant, recordId, dataCid, DataStream.fromBytes(dataBytes));
      expect(dataSize).toBe(6 * 1024 * 1024);

      const result = (await store.get(tenant, recordId, dataCid))!;
      expect(result).toBeDefined();
      const storedBytes = await DataStream.toBytes(result.dataStream);
      expect(storedBytes).toEqual(dataBytes);
    });
  });

  // ---------------------------------------------------------------------------
  // get
  // ---------------------------------------------------------------------------

  describe('get', () => {
    it('should return undefined for a non-existent record', async () => {
      const tenant = await TestDataGenerator.randomCborSha256Cid();
      const recordId = await TestDataGenerator.randomCborSha256Cid();
      const dataCid = await TestDataGenerator.randomCborSha256Cid();

      const result = await store.get(tenant, recordId, dataCid);
      expect(result).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------------
  // dedup
  // ---------------------------------------------------------------------------

  describe('dedup', () => {
    it('should deduplicate same data across tenants', async () => {
      const alice = await TestDataGenerator.randomCborSha256Cid();
      const bob = await TestDataGenerator.randomCborSha256Cid();

      const dataBytes = TestDataGenerator.randomBytes(500);
      const dataCid = await Cid.computeDagPbCidFromBytes(dataBytes);

      const aliceRecordId = await TestDataGenerator.randomCborSha256Cid();
      const bobRecordId = await TestDataGenerator.randomCborSha256Cid();

      await store.put(alice, aliceRecordId, dataCid, DataStream.fromBytes(dataBytes));
      await store.put(bob, bobRecordId, dataCid, DataStream.fromBytes(dataBytes));

      // Both tenants can read the data.
      const aliceResult = (await store.get(alice, aliceRecordId, dataCid))!;
      expect(aliceResult).toBeDefined();
      expect(await DataStream.toBytes(aliceResult.dataStream)).toEqual(dataBytes);

      const bobResult = (await store.get(bob, bobRecordId, dataCid))!;
      expect(bobResult).toBeDefined();
      expect(await DataStream.toBytes(bobResult.dataStream)).toEqual(dataBytes);
    });

    it('should be idempotent for the same (tenant, recordId, dataCid)', async () => {
      const tenant = await TestDataGenerator.randomCborSha256Cid();
      const recordId = await TestDataGenerator.randomCborSha256Cid();

      const dataBytes = TestDataGenerator.randomBytes(500);
      const dataCid = await Cid.computeDagPbCidFromBytes(dataBytes);

      const result1 = await store.put(tenant, recordId, dataCid, DataStream.fromBytes(dataBytes));
      const result2 = await store.put(tenant, recordId, dataCid, DataStream.fromBytes(dataBytes));

      expect(result1.dataSize).toBe(500);
      expect(result2.dataSize).toBe(500);

      // Only one S3 object should exist — the same one.
      const readResult = (await store.get(tenant, recordId, dataCid))!;
      expect(readResult).toBeDefined();
      expect(await DataStream.toBytes(readResult.dataStream)).toEqual(dataBytes);
    });
  });

  // ---------------------------------------------------------------------------
  // delete + GC
  // ---------------------------------------------------------------------------

  describe('delete', () => {
    it('should keep S3 object when deleting one ref but other refs remain', async () => {
      const alice = await TestDataGenerator.randomCborSha256Cid();
      const bob = await TestDataGenerator.randomCborSha256Cid();

      const dataBytes = TestDataGenerator.randomBytes(500);
      const dataCid = await Cid.computeDagPbCidFromBytes(dataBytes);

      const aliceRecordId = await TestDataGenerator.randomCborSha256Cid();
      const bobRecordId = await TestDataGenerator.randomCborSha256Cid();

      await store.put(alice, aliceRecordId, dataCid, DataStream.fromBytes(dataBytes));
      await store.put(bob, bobRecordId, dataCid, DataStream.fromBytes(dataBytes));

      // Delete alice's ref — bob should still be able to read.
      await store.delete(alice, aliceRecordId, dataCid);

      expect(await store.get(alice, aliceRecordId, dataCid)).toBeUndefined();

      const bobResult = (await store.get(bob, bobRecordId, dataCid))!;
      expect(bobResult).toBeDefined();
      expect(await DataStream.toBytes(bobResult.dataStream)).toEqual(dataBytes);
    });

    it('should garbage-collect S3 object when last ref is deleted', async () => {
      const alice = await TestDataGenerator.randomCborSha256Cid();
      const bob = await TestDataGenerator.randomCborSha256Cid();

      const dataBytes = TestDataGenerator.randomBytes(500);
      const dataCid = await Cid.computeDagPbCidFromBytes(dataBytes);

      const aliceRecordId = await TestDataGenerator.randomCborSha256Cid();
      const bobRecordId = await TestDataGenerator.randomCborSha256Cid();

      await store.put(alice, aliceRecordId, dataCid, DataStream.fromBytes(dataBytes));
      await store.put(bob, bobRecordId, dataCid, DataStream.fromBytes(dataBytes));

      await store.delete(alice, aliceRecordId, dataCid);
      await store.delete(bob, bobRecordId, dataCid);

      // Both refs gone — S3 object should be deleted.
      expect(await store.get(alice, aliceRecordId, dataCid)).toBeUndefined();
      expect(await store.get(bob, bobRecordId, dataCid)).toBeUndefined();

      // A new put for the same dataCid should have to re-upload (not find an existing ref).
      const newTenant = await TestDataGenerator.randomCborSha256Cid();
      const newRecordId = await TestDataGenerator.randomCborSha256Cid();
      const result = await store.put(newTenant, newRecordId, dataCid, DataStream.fromBytes(dataBytes));
      expect(result.dataSize).toBe(500);
    });

    it('should be a no-op when deleting a non-existent ref', async () => {
      await expect(store.delete('did:key:nonexistent', 'no-record', 'no-cid')).resolves.toBeUndefined();
    });

    it('should only delete the specified ref without affecting other records', async () => {
      const alice = await TestDataGenerator.randomCborSha256Cid();
      const bob = await TestDataGenerator.randomCborSha256Cid();

      const dataBytes = TestDataGenerator.randomBytes(500);
      const dataCid = await Cid.computeDagPbCidFromBytes(dataBytes);

      const recordId1 = await TestDataGenerator.randomCborSha256Cid();
      const recordId2 = await TestDataGenerator.randomCborSha256Cid();
      const recordId3 = await TestDataGenerator.randomCborSha256Cid();
      const recordId4 = await TestDataGenerator.randomCborSha256Cid();

      await store.put(alice, recordId1, dataCid, DataStream.fromBytes(dataBytes));
      await store.put(alice, recordId2, dataCid, DataStream.fromBytes(dataBytes));
      await store.put(bob, recordId3, dataCid, DataStream.fromBytes(dataBytes));
      await store.put(bob, recordId4, dataCid, DataStream.fromBytes(dataBytes));

      // Delete one at a time, verifying others remain.
      await store.delete(alice, recordId1, dataCid);
      expect(await store.get(alice, recordId1, dataCid)).toBeUndefined();
      expect(await store.get(alice, recordId2, dataCid)).toBeDefined();
      expect(await store.get(bob, recordId3, dataCid)).toBeDefined();
      expect(await store.get(bob, recordId4, dataCid)).toBeDefined();

      // Consume remaining streams to avoid leaks.
      await DataStream.toBytes((await store.get(alice, recordId2, dataCid) as DataStoreGetResult).dataStream);
      await DataStream.toBytes((await store.get(bob, recordId3, dataCid) as DataStoreGetResult).dataStream);
      await DataStream.toBytes((await store.get(bob, recordId4, dataCid) as DataStoreGetResult).dataStream);
    });
  });

  // ---------------------------------------------------------------------------
  // clear
  // ---------------------------------------------------------------------------

  describe('clear', () => {
    it('should remove all refs and S3 objects', async () => {
      const tenant = await TestDataGenerator.randomCborSha256Cid();

      // Store two different pieces of data.
      const data1 = TestDataGenerator.randomBytes(100);
      const data2 = TestDataGenerator.randomBytes(200);
      const cid1 = await Cid.computeDagPbCidFromBytes(data1);
      const cid2 = await Cid.computeDagPbCidFromBytes(data2);
      const rec1 = await TestDataGenerator.randomCborSha256Cid();
      const rec2 = await TestDataGenerator.randomCborSha256Cid();

      await store.put(tenant, rec1, cid1, DataStream.fromBytes(data1));
      await store.put(tenant, rec2, cid2, DataStream.fromBytes(data2));

      await store.clear();

      expect(await store.get(tenant, rec1, cid1)).toBeUndefined();
      expect(await store.get(tenant, rec2, cid2)).toBeUndefined();
    });
  });
});

// Always-run unit tests using an in-memory S3Client mock so staged uploads, owner-scoped refs,
// associate, and GC serialization are exercised even when MinIO is not running.
describe('DataStoreS3 (in-memory S3 mock)', () => {
  let store: DataStoreS3;
  let objects: Map<string, Uint8Array>;
  let mockS3Client: S3Client;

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
        for (const c of chunks) {
          merged.set(c, offset);
          offset += c.byteLength;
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
      if (name === 'CopyObjectCommand') {
        const sourceKey = String(input.CopySource).replace(`${input.Bucket}/`, '');
        const data = bucketObjects.get(sourceKey);
        if (data === undefined) {
          throw new Error(`NoSuchKey: ${sourceKey}`);
        }
        bucketObjects.set(input.Key, new Uint8Array(data));
        return {};
      }
      if (name === 'GetObjectCommand') {
        const data = bucketObjects.get(input.Key);
        if (data === undefined) {
          return { Body: undefined };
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
          Contents: [...bucketObjects.keys()].map((Key) => ({ Key })),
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

  beforeAll(async () => {
    objects = new Map<string, Uint8Array>();
    mockS3Client = createMockS3Client(objects);
    const dialect = getTestSqliteDialect();
    const db = new Kysely<DwnDatabaseType>({ dialect });
    await runDwnStoreMigrations(db, dialect);
    await db.destroy();

    store = new DataStoreS3({
      dialect,
      bucket   : S3_BUCKET,
      s3Client : mockS3Client,
    });
    await store.open();
  });

  beforeEach(async () => {
    await store.clear();
  });

  afterAll(async () => {
    await store.clear();
    await store.close();
  });

  it('supports staged put commit/abort, associate, dedup, and owner-scoped delete', async () => {
    const tenant = 'did:example:s3-alice';
    const recordId = 'rec-s3-1';
    const bytes = new TextEncoder().encode('s3-staged-owner-payload');
    const dataCid = await Cid.computeDagPbCidFromBytes(bytes);

    // Staged abort deletes staging object without publishing or inserting a ref.
    const aborted = await store.put(tenant, recordId, dataCid, DataStream.fromBytes(bytes), { staged: true });
    expect(objects.has(dataCid)).toBe(false);
    await aborted.abort!();
    await aborted.abort!(); // idempotent
    expect(objects.size).toBe(0);
    expect(await store.associate(tenant, recordId, dataCid, 'owner-missing')).toBeUndefined();

    // Staged commit publishes object and cleans up staging key.
    const staged = await store.put(tenant, recordId, dataCid, DataStream.fromBytes(bytes), { staged: true });
    await staged.commit!('owner-1');
    await staged.commit!('owner-1'); // idempotent
    expect(objects.has(dataCid)).toBe(true);
    expect([...objects.keys()].filter((k) => k.startsWith('staging/'))).toHaveLength(0);

    // Associate adds a second owner ref; non-staged put dedups cleanly.
    const assoc = await store.associate(tenant, recordId, dataCid, 'owner-2');
    expect(assoc?.dataSize).toBe(bytes.byteLength);
    const dedup = await store.put('did:example:s3-bob', 'rec-s3-2', dataCid, DataStream.fromBytes(bytes), { ownerId: 'owner-bob' });
    expect(dedup.dataSize).toBe(bytes.byteLength);

    // Deleting owner-1 preserves owner-2 and bob.
    await store.delete(tenant, recordId, dataCid, { ownerId: 'owner-1' });
    const read = await store.get(tenant, recordId, dataCid);
    expect(read?.dataSize).toBe(bytes.byteLength);
    expect(await DataStream.toBytes(read!.dataStream)).toEqual(bytes);

    // Deleting remaining refs garbage-collects the S3 object.
    await store.delete(tenant, recordId, dataCid, { ownerId: 'owner-2' });
    expect(objects.has(dataCid)).toBe(true);
    await store.delete('did:example:s3-bob', 'rec-s3-2', dataCid, { ownerId: 'owner-bob' });
    expect(objects.has(dataCid)).toBe(false);
  });

  it('serializes S3 object GC against concurrent content reuse', async () => {
    const tenant = 'did:example:s3-race';
    const recordId = 'rec-s3-race';
    const bytes = new TextEncoder().encode('s3-concurrent-gc-reuse');
    const dataCid = await Cid.computeDagPbCidFromBytes(bytes);

    for (let round = 0; round < 5; round += 1) {
      const ownerOld = `old-${round}`;
      const ownerNew = `new-${round}`;
      await store.put(tenant, recordId, dataCid, DataStream.fromBytes(bytes), { ownerId: ownerOld });
      const staged = await store.put(tenant, recordId, dataCid, DataStream.fromBytes(bytes), { staged: true });

      await Promise.all([
        store.delete(tenant, recordId, dataCid, { ownerId: ownerOld }),
        staged.commit!(ownerNew),
      ]);

      expect(objects.has(dataCid)).toBe(true);
      const read = await store.get(tenant, recordId, dataCid);
      expect(read).toBeDefined();
      expect(await DataStream.toBytes(read!.dataStream)).toEqual(bytes);
      await store.delete(tenant, recordId, dataCid, { ownerId: ownerNew });
    }
  });
});
