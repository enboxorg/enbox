import type * as AwsClientS3 from '@aws-sdk/client-s3';
import type * as AwsLibStorage from '@aws-sdk/lib-storage';
import type { Dialect } from './dialect/dialect.js';
import type { DwnDatabaseType } from './types.js';
import type {
  DataStore,
  DataStoreDeleteOptions,
  DataStoreGetResult,
  DataStorePutOptions,
  DataStorePutResult,
} from '@enbox/dwn-sdk-js';

import * as DataRefs from './utils/data-refs.js';
import { createRequire } from 'node:module';
import { executeWithTransaction } from './utils/transaction.js';
import { Kysely } from 'kysely';
import { Readable } from 'node:stream';
import { assertTablesExist, requireOpenDb } from './utils/store-db.js';

const MIN_PART_SIZE = 5 * 1024 * 1024;
const DEFAULT_PART_SIZE = MIN_PART_SIZE;
const DEFAULT_QUEUE_SIZE = 4;
const require = createRequire(import.meta.url);

type AwsS3Modules = {
  DeleteObjectCommand : typeof AwsClientS3.DeleteObjectCommand;
  DeleteObjectsCommand : typeof AwsClientS3.DeleteObjectsCommand;
  GetObjectCommand : typeof AwsClientS3.GetObjectCommand;
  HeadObjectCommand : typeof AwsClientS3.HeadObjectCommand;
  ListObjectsV2Command : typeof AwsClientS3.ListObjectsV2Command;
  S3Client : typeof AwsClientS3.S3Client;
  Upload : typeof AwsLibStorage.Upload;
};

let awsS3Modules: AwsS3Modules | undefined;

function loadAwsS3Modules(): AwsS3Modules {
  if (awsS3Modules !== undefined) {
    return awsS3Modules;
  }

  try {
    const clientS3 = require('@aws-sdk/client-s3') as typeof AwsClientS3;
    const libStorage = require('@aws-sdk/lib-storage') as typeof AwsLibStorage;

    awsS3Modules = {
      DeleteObjectCommand  : clientS3.DeleteObjectCommand,
      DeleteObjectsCommand : clientS3.DeleteObjectsCommand,
      GetObjectCommand     : clientS3.GetObjectCommand,
      HeadObjectCommand    : clientS3.HeadObjectCommand,
      ListObjectsV2Command : clientS3.ListObjectsV2Command,
      S3Client             : clientS3.S3Client,
      Upload               : libStorage.Upload,
    };
    return awsS3Modules;
  } catch {
    throw new Error(
      'DataStoreS3 requires @aws-sdk/client-s3 and @aws-sdk/lib-storage. Install them alongside @enbox/dwn-sql-store.'
    );
  }
}

function isS3NotFoundError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') {
    return false;
  }

  const err = error as { name?: unknown; Code?: unknown; $metadata?: { httpStatusCode?: unknown } };
  if (err.name === 'NoSuchBucket' || err.Code === 'NoSuchBucket') {
    return false;
  }

  if (
    err.name === 'NotFound' ||
    err.name === 'NoSuchKey' ||
    err.Code === 'NotFound' ||
    err.Code === 'NoSuchKey'
  ) {
    return true;
  }

  return err.$metadata?.httpStatusCode === 404 &&
    err.Code === undefined &&
    (err.name === undefined || err.name === '404');
}

function isS3NoSuchKeyError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') {
    return false;
  }

  const err = error as { name?: unknown; Code?: unknown };
  return err.name === 'NoSuchKey' || err.Code === 'NoSuchKey';
}

/**
 * Outcome of {@link DataStoreS3.retryPendingDeletes}.
 */
export type DataStoreS3RetryPendingDeletesResult = {
  /** Retired immutable object keys confirmed deleted and removed from `dataPendingDeletes`. */
  deleted: string[];
  /** Pending object deletions whose S3 deletion failed again and remain queued. */
  failed: Array<{ objectKey: string; error: unknown }>;
};

/**
 * S3-backed {@link DataStore} using immutable object keys (`${dataCid}/${uuid}`)
 * tracked in `dataRefs.objectKey` and a durable `dataPendingDeletes` outbox.
 *
 * Every upload streams directly to its own immutable S3 key (no `CopyObject`,
 * no DB locks held across S3 I/O, no cross-record S3 deduplication). When the
 * last `dataRefs` row referencing an `objectKey` is deleted, a short SQL
 * transaction queues `objectKey` in `dataPendingDeletes` before any S3 delete
 * runs, then drains it best-effort — so lost or delayed S3 deletes can never
 * remove a newer upload, and transient S3 outages never break DWN deletes.
 *
 * **Operational notes:**
 * - Run `runDwnStoreMigrations` before {@link open}. Fresh S3 database & bucket
 *   required (`open()` fails fast if any `dataRefs` row has `objectKey IS NULL`).
 * - Schedule {@link retryPendingDeletes} periodically / on startup and monitor
 *   failures and backlog depth.
 * - Live objects and rare abandoned pre-publication uploads (e.g. `SIGKILL` or
 *   mid-commit drop) share the untagged `${dataCid}/${uuid}` key format: never
 *   configure age- or prefix-based bucket expiration on completed objects.
 *   Reclaim abandoned objects via a quiesced, auditable bucket-inventory vs.
 *   SQL `dataRefs.objectKey` reconciliation.
 * - A rejected staged `commit()` is terminal for that handle (even if SQL
 *   committed with a lost acknowledgement) so retries can never reattach a
 *   retired key; callers must create a fresh upload to retry.
 */
export class DataStoreS3 implements DataStore {
  readonly #dialect: Dialect;
  readonly #aws: AwsS3Modules;
  #db: Kysely<DwnDatabaseType> | null = null;
  readonly #s3: AwsClientS3.S3Client;
  readonly #bucket: string;
  readonly #partSize: number;
  readonly #queueSize: number;

  constructor(config: DataStoreS3Config) {
    this.#aws = loadAwsS3Modules();
    this.#dialect = config.dialect;
    this.#bucket = config.bucket;
    this.#partSize = config.partSize ?? DEFAULT_PART_SIZE;
    this.#queueSize = config.queueSize ?? DEFAULT_QUEUE_SIZE;

    if (!Number.isInteger(this.#partSize) || this.#partSize < MIN_PART_SIZE) {
      throw new Error('DataStoreS3: partSize must be at least 5 MiB.');
    }

    if (!Number.isInteger(this.#queueSize) || this.#queueSize <= 0) {
      throw new Error('DataStoreS3: queueSize must be a positive integer.');
    }

    this.#s3 = config.s3Client ?? new this.#aws.S3Client({
      region         : config.region ?? 'us-east-1',
      endpoint       : config.endpoint,
      forcePathStyle : config.forcePathStyle ?? false,
      credentials    : config.credentials,
    });
  }

  public async open(): Promise<void> {
    if (this.#db) {
      return;
    }

    const db = new Kysely<DwnDatabaseType>({ dialect: this.#dialect });
    try {
      await assertTablesExist(db, 'DataStoreS3', ['dataRefs', 'dataPendingDeletes']);

      if (await DataRefs.hasLegacyNullObjectKeyRef(db)) {
        throw new Error(
          'DataStoreS3: found incompatible dataRefs rows with NULL objectKey (pre-003 bare-CID S3 data or SQL-only rows). ' +
          'DataStoreS3 uses immutable object keys (<dataCid>/<uuid>) and requires a fresh S3 database and bucket; ' +
          'reset both before starting.',
        );
      }

      this.#db = db;
    } catch (error: unknown) {
      await db.destroy().catch((): void => {});
      throw error;
    }
  }

  public async close(): Promise<void> {
    await this.#db?.destroy();
    this.#db = null;
  }

  public async get(
    tenant: string,
    recordId: string,
    dataCid: string,
  ): Promise<DataStoreGetResult | undefined> {
    const db = requireOpenDb(this.#db, 'get');
    const recordKey: DataRefs.DataRefKey = { tenant, recordId, dataCid };

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const refs = await DataRefs.listLiveDataRefs(db, recordKey);
      if (refs.length === 0) {
        return undefined;
      }

      const outcome = await this.#getFromLiveRefs(db, refs);
      if (outcome.status === 'hit') {
        return outcome.result;
      }
      if (outcome.status === 'missing') {
        throw outcome.error;
      }
    }

    return undefined;
  }

  async #getFromLiveRefs(
    db: Kysely<DwnDatabaseType>,
    refs: DataRefs.LiveDataRefRow[],
  ): Promise<
    | { status: 'hit'; result: DataStoreGetResult | undefined }
    | { status: 'retry' }
    | { status: 'missing'; error: unknown }
  > {
    let sawDeleted = false;
    let lastLiveError: unknown;

    for (const ref of refs) {
      const outcome = await this.#tryGetObject(db, ref);
      if (outcome.status === 'hit') {
        return outcome;
      }
      if (outcome.status === 'deleted') {
        sawDeleted = true;
      } else {
        lastLiveError = outcome.error;
      }
    }

    return sawDeleted
      ? { status: 'retry' }
      : { status: 'missing', error: lastLiveError };
  }

  public async put(
    tenant: string,
    recordId: string,
    dataCid: string,
    dataStream: ReadableStream<Uint8Array>,
    options?: DataStorePutOptions,
  ): Promise<DataStorePutResult> {
    const db = requireOpenDb(this.#db, 'put');

    if (options?.staged === true) {
      return this.#putStaged(db, tenant, recordId, dataCid, dataStream);
    }

    const staged = await this.#putStaged(db, tenant, recordId, dataCid, dataStream);
    try {
      await staged.commit!(options?.ownerId ?? '');
      return { dataSize: staged.dataSize };
    } catch (error: unknown) {
      await staged.abort!().catch((): void => {});
      throw error;
    }
  }

  public async associate(
    tenant: string,
    recordId: string,
    dataCid: string,
    ownerId: string,
  ): Promise<DataStorePutResult | undefined> {
    const db = requireOpenDb(this.#db, 'associate');
    const recordKey: DataRefs.DataRefKey = { tenant, recordId, dataCid };

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const verified = await this.#findVerifiedLiveRef(db, recordKey);
      if (verified.status === 'retry') {
        continue;
      }
      if (verified.status === 'missing') {
        return undefined;
      }

      const outcome = await this.#associateVerifiedKey(db, recordKey, verified.objectKey, ownerId);
      if (outcome.status === 'associated') {
        return { dataSize: outcome.dataSize };
      }
      if (outcome.status === 'missing') {
        return undefined;
      }
    }

    return undefined;
  }

  public async delete(
    tenant: string,
    recordId: string,
    dataCid: string,
    options?: DataStoreDeleteOptions,
  ): Promise<void> {
    const db = requireOpenDb(this.#db, 'delete');

    const retiredKeys = await executeWithTransaction(db, async (tx): Promise<string[]> => {
      if (this.#dialect.name !== 'SQLite') {
        // Lock all refs for (tenant, recordId, dataCid) so delete() serializes with associate().
        await DataRefs.listLiveDataRefs(tx, { tenant, recordId, dataCid }, { forUpdate: this.#dialect });
      }

      const deletedKeys = await DataRefs.deleteDataRefReturningObjectKeys(tx, this.#dialect, {
        tenant,
        recordId,
        dataCid,
        ownerId: options?.ownerId,
      });

      const retired: string[] = [];
      for (const objectKey of deletedKeys) {
        if (!(await DataRefs.hasAnyDataRefForObjectKey(tx, objectKey, { forUpdate: this.#dialect }))) {
          await DataRefs.insertPendingDeleteIfAbsent(tx, this.#dialect, objectKey);
          retired.push(objectKey);
        }
      }
      return retired;
    });

    for (const objectKey of retiredKeys) {
      await this.#deletePendingObjectBestEffort(db, objectKey);
    }
  }

  /**
   * Drains retired immutable object keys from `dataPendingDeletes` (for example
   * after a transient S3 outage or process crash). Lock-free and safe across
   * concurrent replicas.
   */
  public async retryPendingDeletes(): Promise<DataStoreS3RetryPendingDeletesResult> {
    const db = requireOpenDb(this.#db, 'retryPendingDeletes');
    const deleted: string[] = [];
    const failed: Array<{ objectKey: string; error: unknown }> = [];

    for (const objectKey of await DataRefs.listPendingDeletes(db)) {
      try {
        await this.#deleteS3Object(objectKey);
        if (await DataRefs.deletePendingDelete(db, objectKey)) {
          deleted.push(objectKey);
        }
      } catch (error: unknown) {
        failed.push({ objectKey, error });
      }
    }

    return { deleted, failed };
  }

  public async clear(): Promise<void> {
    const db = requireOpenDb(this.#db, 'clear');

    await db.deleteFrom('dataRefs').execute();
    await db.deleteFrom('dataPendingDeletes').execute();

    let continuationToken: string | undefined;
    do {
      const list = await this.#s3.send(new this.#aws.ListObjectsV2Command({
        Bucket            : this.#bucket,
        ContinuationToken : continuationToken,
      }));

      const objects = (list.Contents ?? [])
        .filter((obj): obj is { Key: string } => obj.Key !== undefined)
        .map((obj): { Key: string } => ({ Key: obj.Key }));

      if (objects.length > 0) {
        await this.#s3.send(new this.#aws.DeleteObjectsCommand({
          Bucket : this.#bucket,
          Delete : { Objects: objects },
        }));
      }

      continuationToken = list.NextContinuationToken;
    } while (continuationToken);
  }

  // ─── Private helpers ────────────────────────────────────────────────

  async #putStaged(
    db: Kysely<DwnDatabaseType>,
    tenant: string,
    recordId: string,
    dataCid: string,
    dataStream: ReadableStream<Uint8Array>,
  ): Promise<DataStorePutResult> {
    const objectKey = `${dataCid}/${crypto.randomUUID()}`;
    let dataSize: number;
    try {
      dataSize = await this.#uploadToS3(objectKey, dataStream);
    } catch (error: unknown) {
      await this.#deleteOrQueueObject(db, objectKey);
      throw error;
    }

    // A rejected commit() is terminal for this handle (even if SQL committed with a
    // lost acknowledgement) so retries can never reattach an already-retired key;
    // callers must create a fresh upload to retry.
    let state: 'staged' | 'committed' | 'failed' | 'aborted' = 'staged';
    let inFlightCommit: Promise<void> | undefined;

    return {
      dataSize,
      commit: (commitOwnerId: string): Promise<void> => {
        if (state === 'committed') {
          return Promise.resolve();
        }
        if (state === 'aborted') {
          return Promise.reject(new Error(`DataStoreS3: cannot commit aborted staged upload for '${dataCid}'.`));
        }
        if (state === 'failed') {
          return Promise.reject(
            new Error(`DataStoreS3: cannot commit staged upload for '${dataCid}' after a previous commit failed; create a fresh upload instead.`)
          );
        }
        if (inFlightCommit !== undefined) {
          return inFlightCommit;
        }

        const key: Required<DataRefs.DataRefKey> = { tenant, recordId, dataCid, ownerId: commitOwnerId ?? '' };
        inFlightCommit = this.#commitStagedObject(db, key, objectKey, dataSize)
          .then(
            (): void => {
              state = 'committed';
            },
            (error: unknown): never => {
              state = 'failed';
              throw error;
            },
          )
          .finally((): void => {
            inFlightCommit = undefined;
          });
        return inFlightCommit;
      },
      abort: async (): Promise<void> => {
        if (inFlightCommit !== undefined) {
          await inFlightCommit.catch((): void => {});
        }
        if (state !== 'staged') {
          return;
        }
        state = 'aborted';
        await this.#deleteOrQueueObject(db, objectKey);
      },
    };
  }

  async #commitStagedObject(
    db: Kysely<DwnDatabaseType>,
    key: Required<DataRefs.DataRefKey>,
    objectKey: string,
    dataSize: number,
  ): Promise<void> {
    const [existing] = await DataRefs.listLiveDataRefs(db, key);
    let staleKeyToReplace: string | undefined;
    if (existing !== undefined && existing.objectKey !== objectKey && !(await this.#hasS3Object(existing.objectKey))) {
      staleKeyToReplace = existing.objectKey;
    }

    const { unused, retiredStaleKey } = await executeWithTransaction(
      db,
      async (tx): Promise<{ unused: boolean; retiredStaleKey?: string }> => {
        if (staleKeyToReplace !== undefined) {
          if (this.#dialect.name !== 'SQLite') {
            await DataRefs.listLiveDataRefs(
              tx,
              { tenant: key.tenant, recordId: key.recordId, dataCid: key.dataCid },
              { forUpdate: this.#dialect },
            );
          }
          const [current] = await DataRefs.listLiveDataRefs(tx, key, { forUpdate: this.#dialect });
          if (current?.objectKey === staleKeyToReplace) {
            await DataRefs.updateDataRefObjectKey(tx, key, objectKey, dataSize);
            if (!(await DataRefs.hasAnyDataRefForObjectKey(tx, staleKeyToReplace, { forUpdate: this.#dialect }))) {
              await DataRefs.insertPendingDeleteIfAbsent(tx, this.#dialect, staleKeyToReplace);
              return { unused: false, retiredStaleKey: staleKeyToReplace };
            }
            return { unused: false };
          }
        }

        const inserted = await DataRefs.tryInsertDataRef(tx, this.#dialect, { ...key, objectKey }, dataSize);
        if (inserted) {
          return { unused: false };
        }

        const [current] = await DataRefs.listLiveDataRefs(tx, key, { forUpdate: this.#dialect });
        return { unused: current?.objectKey !== objectKey };
      },
    );

    if (retiredStaleKey !== undefined) {
      await this.#deletePendingObjectBestEffort(db, retiredStaleKey);
    }
    if (unused) {
      await this.#deleteOrQueueObject(db, objectKey);
    }
  }

  async #tryGetObject(
    db: Kysely<DwnDatabaseType>,
    ref: DataRefs.LiveDataRefRow,
  ): Promise<
    | { status: 'hit'; result: DataStoreGetResult | undefined }
    | { status: 'deleted' }
    | { status: 'missing'; error: unknown }
  > {
    try {
      const response = await this.#s3.send(new this.#aws.GetObjectCommand({
        Bucket : this.#bucket,
        Key    : ref.objectKey,
      }));
      if (!response.Body) {
        return { status: 'hit', result: undefined };
      }
      return {
        status : 'hit',
        result : {
          dataSize   : ref.dataSize,
          dataStream : response.Body.transformToWebStream() as ReadableStream<Uint8Array>,
        },
      };
    } catch (error: unknown) {
      if (!isS3NotFoundError(error)) {
        throw error;
      }
      if (!(await DataRefs.hasAnyDataRefForObjectKey(db, ref.objectKey))) {
        return { status: 'deleted' };
      }
      return { status: 'missing', error };
    }
  }

  async #findVerifiedLiveRef(
    db: Kysely<DwnDatabaseType>,
    recordKey: DataRefs.DataRefKey,
  ): Promise<{ status: 'live'; objectKey: string } | { status: 'retry' } | { status: 'missing' }> {
    const existing = await DataRefs.listLiveDataRefs(db, recordKey);
    if (existing.length === 0) {
      return { status: 'missing' };
    }

    let sawConcurrentDelete = false;
    for (const ref of existing) {
      if (await this.#hasS3Object(ref.objectKey)) {
        return { status: 'live', objectKey: ref.objectKey };
      }
      if (!(await DataRefs.hasAnyDataRefForObjectKey(db, ref.objectKey))) {
        sawConcurrentDelete = true;
      }
    }

    return sawConcurrentDelete ? { status: 'retry' } : { status: 'missing' };
  }

  #associateVerifiedKey(
    db: Kysely<DwnDatabaseType>,
    recordKey: DataRefs.DataRefKey,
    verifiedObjectKey: string,
    ownerId: string,
  ): Promise<{ status: 'associated'; dataSize: number } | { status: 'retry' } | { status: 'missing' }> {
    return executeWithTransaction(db, async (tx) => {
      const liveRefs = await DataRefs.listLiveDataRefs(tx, recordKey, { forUpdate: this.#dialect });
      const target = liveRefs.find((ref): boolean => ref.objectKey === verifiedObjectKey);
      if (target === undefined) {
        return liveRefs.length > 0 ? { status: 'retry' } : { status: 'missing' };
      }

      await DataRefs.tryInsertDataRef(
        tx,
        this.#dialect,
        { ...recordKey, ownerId, objectKey: target.objectKey },
        target.dataSize,
      );
      return { status: 'associated', dataSize: target.dataSize };
    });
  }

  async #hasS3Object(key: string): Promise<boolean> {
    try {
      await this.#s3.send(new this.#aws.HeadObjectCommand({
        Bucket : this.#bucket,
        Key    : key,
      }));
      return true;
    } catch (error: unknown) {
      if (isS3NotFoundError(error)) {
        return false;
      }
      throw error;
    }
  }

  async #deleteS3Object(key: string): Promise<void> {
    try {
      await this.#s3.send(new this.#aws.DeleteObjectCommand({
        Bucket : this.#bucket,
        Key    : key,
      }));
    } catch (error: unknown) {
      if (isS3NoSuchKeyError(error)) {
        return;
      }
      throw error;
    }
  }

  async #deletePendingObjectBestEffort(db: Kysely<DwnDatabaseType>, objectKey: string): Promise<void> {
    try {
      await this.#deleteS3Object(objectKey);
      await DataRefs.deletePendingDelete(db, objectKey);
    } catch {
      // Already durably recorded in `dataPendingDeletes` for retryPendingDeletes().
    }
  }

  async #deleteOrQueueObject(db: Kysely<DwnDatabaseType>, objectKey: string): Promise<void> {
    try {
      await this.#deleteS3Object(objectKey);
    } catch {
      await DataRefs.insertPendingDeleteIfAbsent(db, this.#dialect, objectKey).catch((): void => {});
    }
  }

  async #uploadToS3(objectKey: string, dataStream: ReadableStream<Uint8Array>): Promise<number> {
    let dataSize = 0;

    const reader = dataStream.getReader();
    let readerReleased = false;
    const releaseReader = (): void => {
      if (!readerReleased) {
        reader.releaseLock();
        readerReleased = true;
      }
    };
    const cancelReader = async (reason?: unknown): Promise<void> => {
      if (readerReleased) {
        return;
      }

      try {
        await reader.cancel(reason);
      } finally {
        releaseReader();
      }
    };

    const nodeStream = new Readable({
      async read(): Promise<void> {
        try {
          const { done, value } = await reader.read();
          if (done) {
            releaseReader();
            this.push(null);
          } else {
            dataSize += value.byteLength;
            this.push(Buffer.from(value));
          }
        } catch (error: unknown) {
          try {
            await cancelReader(error);
          } catch {
            // Preserve the original stream read error.
          }
          this.destroy(error as Error);
        }
      },
      destroy(error: Error | null, callback: (error?: Error | null) => void): void {
        void (async (): Promise<void> => {
          try {
            await cancelReader(error ?? undefined);
            callback(error);
          } catch (cancelError: unknown) {
            callback((error ?? cancelError) as Error);
          }
        })();
      },
    });

    const upload = new this.#aws.Upload({
      client : this.#s3,
      params : {
        Bucket : this.#bucket,
        Key    : objectKey,
        Body   : nodeStream,
      },
      queueSize : this.#queueSize,
      partSize  : this.#partSize,
    });

    await upload.done();

    return dataSize;
  }
}

/**
 * Configuration for {@link DataStoreS3}.
 */
export type DataStoreS3Config = {
  /** SQL dialect for storing `dataRefs` and `dataPendingDeletes`. */
  dialect : Dialect;
  /** S3 bucket name. */
  bucket : string;
  /** AWS region (defaults to `'us-east-1'`). */
  region? : string;
  /** Custom S3 endpoint URL (for MinIO, Cloudflare R2, LocalStack, etc.). */
  endpoint? : string;
  /** Force path-style addressing (`true` for MinIO / LocalStack). */
  forcePathStyle? : boolean;
  /** S3 credentials. Omit to use default AWS credential chain. */
  credentials? : {
    accessKeyId : string;
    secretAccessKey : string;
  };
  /** Pre-configured S3Client instance (overrides region/endpoint/credentials). */
  s3Client? : AwsClientS3.S3Client;
  /** Part size in bytes for multipart uploads (minimum and default: 5 MiB). */
  partSize? : number;
  /** Maximum concurrent part uploads (default: 4). */
  queueSize? : number;
};
