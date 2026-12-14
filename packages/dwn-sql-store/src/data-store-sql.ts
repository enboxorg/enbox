import type { Dialect } from './dialect/dialect.js';
import type { DwnDatabaseType } from './types.js';
import type { ImportResult } from 'ipfs-unixfs-importer';
import type {
  DataStore,
  DataStoreDeleteOptions,
  DataStoreGetResult,
  DataStorePutOptions,
  DataStorePutResult,
} from '@enbox/dwn-sdk-js';

import * as DataRefs from './utils/data-refs.js';
import { BlockstoreSql } from './blockstore-sql.js';
import { CID } from 'multiformats';
import { DataStream } from '@enbox/dwn-sdk-js';
import { drainReadableStream } from './utils/stream.js';
import { exporter } from 'ipfs-unixfs-exporter';
import { importer } from 'ipfs-unixfs-importer';
import { isDuplicateKeyError } from './utils/duplicate-key-error.js';
import { Kysely, sql } from 'kysely';

/**
 * SQL-backed implementation of {@link DataStore} with content-addressed
 * deduplication.
 *
 * Data is stored as DAG-PB blocks (via `ipfs-unixfs-importer`) in the
 * `dataBlocks` table, keyed by `(rootDataCid, blockCid)`. A separate
 * `dataRefs` table maps `(tenant, recordId, dataCid)` to content. When
 * multiple records share the same `dataCid`, blocks are stored only once.
 *
 * On `delete()`, the ref is removed and blocks are garbage-collected only
 * when the last ref to a `dataCid` is gone.
 */
export class DataStoreSql implements DataStore {
  readonly #dialect: Dialect;
  #db: Kysely<DwnDatabaseType> | null = null;

  constructor(dialect: Dialect) {
    this.#dialect = dialect;
  }

  public async open(): Promise<void> {
    if (this.#db) {
      return;
    }

    this.#db = new Kysely<DwnDatabaseType>({ dialect: this.#dialect });

    // Fail fast if migrations have not been run — tables must already exist.
    await this.#assertTablesExist();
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
    const db = this.#getDb('get');

    const dataSize = await DataRefs.getDataRefSize(db, { tenant, recordId, dataCid });
    if (dataSize === undefined) {
      return undefined;
    }

    const blockstore = new BlockstoreSql(db, dataCid);

    // Use ipfs-unixfs-exporter to stream data from DAG-PB blocks.
    const dataDagRoot = await exporter(dataCid, blockstore);
    if (dataDagRoot.type !== 'file' && dataDagRoot.type !== 'raw' && dataDagRoot.type !== 'identity') {
      throw new Error(`DataStoreSql: Expected UnixFS file content for '${dataCid}', got '${dataDagRoot.type}'.`);
    }

    const dataStream = DataStream.fromAsyncIterable(dataDagRoot.content());

    return {
      dataSize,
      dataStream,
    };
  }

  public async put(
    tenant: string,
    recordId: string,
    dataCid: string,
    dataStream: ReadableStream<Uint8Array>,
    options?: DataStorePutOptions,
  ): Promise<DataStorePutResult> {
    const db = this.#getDb('put');

    if (options?.staged === true) {
      return this.#putStaged(db, tenant, recordId, dataCid, dataStream);
    }

    const ownerId = options?.ownerId ?? '';

    const existingDataSize = await DataRefs.getDataRefSize(db, { tenant, recordId, dataCid, ownerId });
    if (existingDataSize !== undefined) {
      // Drain the stream — caller expects it to be consumed.
      await drainReadableStream(dataStream);
      return { dataSize: existingDataSize };
    }

    // Check if blocks for this dataCid already exist (dedup path).
    const blockstore = new BlockstoreSql(db, dataCid);
    const rootCid = CID.parse(dataCid);
    const blocksExist = await blockstore.has(rootCid);

    let dataSize: number;

    if (blocksExist) {
      // Blocks already stored by a previous ref with the same dataCid.
      // Get the data size from that existing ref.
      const otherDataSize = await DataRefs.getAnyDataRefSize(db, dataCid);
      if (otherDataSize === undefined) {
        // Edge case: blocks exist but no ref (interrupted previous put).
        // Count bytes without full buffering.
        dataSize = await DataStoreSql.#countStreamBytes(dataStream);
      } else {
        dataSize = otherDataSize;
        // Drain the stream — caller expects it to be consumed.
        await drainReadableStream(dataStream);
      }
    } else {
      // New data — clean up any partial blocks from interrupted imports,
      // then chunk the data into DAG-PB blocks via the importer.
      await blockstore.clear();

      const asyncDataBlocks = importer(
        [{ content: DataStream.asAsyncIterable(dataStream) }],
        blockstore,
        { cidVersion: 1 },
      );

      // The last block yielded contains the root CID and file size info.
      let dataDagRoot!: ImportResult;
      for await (dataDagRoot of asyncDataBlocks) { ; }

      dataSize = Number(dataDagRoot.unixfs?.fileSize() ?? dataDagRoot.size);
    }

    dataSize = await DataRefs.insertDataRef(db, { tenant, recordId, dataCid, ownerId }, dataSize);
    return { dataSize };
  }

  public async associate(
    tenant: string,
    recordId: string,
    dataCid: string,
    ownerId: string,
  ): Promise<DataStorePutResult | undefined> {
    const db = this.#getDb('associate');
    const existingSize = await DataRefs.getDataRefSize(db, { tenant, recordId, dataCid });
    if (existingSize === undefined) {
      return undefined;
    }

    const dataSize = await DataRefs.insertDataRef(db, { tenant, recordId, dataCid, ownerId }, existingSize);
    return { dataSize };
  }

  public async delete(
    tenant: string,
    recordId: string,
    dataCid: string,
    options?: DataStoreDeleteOptions,
  ): Promise<void> {
    const db = this.#getDb('delete');

    await DataRefs.deleteDataRef(db, { tenant, recordId, dataCid, ownerId: options?.ownerId });

    // Garbage-collect blocks if no more refs point to this dataCid.
    if (!await DataRefs.hasAnyDataRef(db, dataCid)) {
      await db
        .deleteFrom('dataBlocks')
        .where('rootDataCid', '=', dataCid)
        .execute();
    }
  }

  public async clear(): Promise<void> {
    const db = this.#getDb('clear');

    await db.deleteFrom('dataRefs').execute();
    await db.deleteFrom('dataBlocks').execute();
  }

  // ─── Private helpers ────────────────────────────────────────────────

  /**
   * Stages an unverified upload into an isolated `stagingRootCid` (`stg:<32 hex>`, <= 60 chars)
   * so corrupt or mismatched uploads never overwrite live `dataBlocks` or touch `dataRefs`.
   */
  async #putStaged(
    db: Kysely<DwnDatabaseType>,
    tenant: string,
    recordId: string,
    dataCid: string,
    dataStream: ReadableStream<Uint8Array>,
  ): Promise<DataStorePutResult> {
    const stagingRootCid = `stg:${crypto.randomUUID().replace(/-/g, '')}`;
    const stagingBlockstore = new BlockstoreSql(db, stagingRootCid);

    let dataSize: number;
    try {
      const asyncDataBlocks = importer(
        [{ content: DataStream.asAsyncIterable(dataStream) }],
        stagingBlockstore,
        { cidVersion: 1 },
      );

      let dataDagRoot!: ImportResult;
      for await (dataDagRoot of asyncDataBlocks) { ; }

      dataSize = Number(dataDagRoot.unixfs?.fileSize() ?? dataDagRoot.size);
    } catch (error) {
      await stagingBlockstore.clear().catch((): void => {});
      throw error;
    }

    let finalized = false;
    return {
      dataSize,
      commit: async (commitOwnerId: string): Promise<void> => {
        if (finalized) {
          return;
        }
        finalized = true;
        try {
          const stagedBlocks = await db
            .selectFrom('dataBlocks')
            .select(['blockCid', 'data'])
            .where('rootDataCid', '=', stagingRootCid)
            .execute();

          for (const blockRow of stagedBlocks) {
            try {
              await db
                .insertInto('dataBlocks')
                .values({
                  rootDataCid : dataCid,
                  blockCid    : blockRow.blockCid,
                  data        : blockRow.data,
                })
                .execute();
            } catch (error: unknown) {
              if (!isDuplicateKeyError(error)) {
                throw error;
              }
            }
          }

          await DataRefs.insertDataRef(db, { tenant, recordId, dataCid, ownerId: commitOwnerId }, dataSize);
        } finally {
          await stagingBlockstore.clear().catch((): void => {});
        }
      },
      abort: async (): Promise<void> => {
        if (finalized) {
          return;
        }
        finalized = true;
        await stagingBlockstore.clear();
      },
    };
  }

  /**
   * Returns the open database instance, or throws if not yet opened.
   */
  #getDb(method: string): Kysely<DwnDatabaseType> {
    if (!this.#db) {
      throw new Error(
        `Connection to database not open. Call \`open\` before using \`${method}\`.`
      );
    }
    return this.#db;
  }

  /**
   * Verifies that the required tables exist by executing a zero-row SELECT.
   * Throws a clear error directing the caller to run migrations first.
   */
  async #assertTablesExist(): Promise<void> {
    const tables = ['dataRefs', 'dataBlocks'] as const;
    for (const table of tables) {
      try {
        await sql`SELECT 1 FROM ${sql.table(table)} LIMIT 0`.execute(this.#db!);
      } catch {
        throw new Error(
          `DataStoreSql: table '${table}' does not exist. Run DWN store migrations before opening stores.`
        );
      }
    }
  }

  /**
   * Counts the number of bytes in a stream without buffering the full content.
   */
  static async #countStreamBytes(stream: ReadableStream<Uint8Array>): Promise<number> {
    const reader = stream.getReader();
    let size = 0;

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          break;
        }
        size += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }

    return size;
  }
}
