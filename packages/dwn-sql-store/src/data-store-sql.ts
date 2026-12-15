import type { Dialect } from './dialect/dialect.js';
import type { DwnDatabaseType } from './types.js';
import type { ImportResult } from 'ipfs-unixfs-importer';
import type { Transaction } from 'kysely';
import type {
  DataStore,
  DataStoreCommitOptions,
  DataStoreDeleteOptions,
  DataStoreGetResult,
  DataStorePutOptions,
  DataStorePutResult,
  DataStoreTransactionContext,
} from '@enbox/dwn-sdk-js';

import * as DataRefs from './utils/data-refs.js';
import { BlockstoreSql } from './blockstore-sql.js';
import { DataStream } from '@enbox/dwn-sdk-js';
import { drainReadableStream } from './utils/stream.js';
import { exporter } from 'ipfs-unixfs-exporter';
import { importer } from 'ipfs-unixfs-importer';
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
 * When invoked via `MessageStoreSql`'s `commitHooks` with a matching
 * `transactionContext`, staged publication and displaced-ref garbage
 * collection execute inside the same SQL transaction as `messageStoreMessages`.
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
    await DataRefs.resolveSqliteDbPath(this.#db, this.#dialect);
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

    const reusedSize = await DataRefs.withDataCidLock(db, this.#dialect, dataCid, async (tx): Promise<number | undefined> => {
      return DataRefs.tryReuseExistingDataRef(tx, { tenant, recordId, dataCid }, async (): Promise<boolean> => {
        const rootBlock = await tx
          .selectFrom('dataBlocks')
          .select('blockCid')
          .where('rootDataCid', '=', dataCid)
          .where('blockCid', '=', dataCid)
          .executeTakeFirst();
        return rootBlock !== undefined;
      });
    });

    if (reusedSize !== undefined) {
      await drainReadableStream(dataStream);
      return { dataSize: reusedSize };
    }

    // Import into an isolated staging root OUTSIDE the per-CID lock so streaming never
    // blocks concurrent readers/writers, then publish blocks + ref atomically under lock.
    const { stagingRootCid, stagingBlockstore, dataSize } = await this.#importToStaging(db, dataStream);
    try {
      const committedSize = await this.#publishStagedBlocks(
        db,
        stagingRootCid,
        { tenant, recordId, dataCid },
        dataSize,
      );
      return { dataSize: committedSize };
    } finally {
      await stagingBlockstore.clear().catch((): void => {});
    }
  }

  public async delete(
    tenant: string,
    recordId: string,
    dataCid: string,
    options?: DataStoreDeleteOptions,
  ): Promise<void> {
    const db = this.#getDb('delete');
    const shared = this.#resolveSharedTx(options?.transactionContext);

    if (shared !== undefined) {
      await DataRefs.lockDataCidInTx(shared.tx, this.#dialect, dataCid, shared.ctx);
      await this.#deleteInTx(shared.tx, { tenant, recordId, dataCid });
      return;
    }

    await DataRefs.withDataCidLock(db, this.#dialect, dataCid, async (tx): Promise<void> => {
      await this.#deleteInTx(tx, { tenant, recordId, dataCid });
    });
  }

  public canJoinTransaction(transactionContext: DataStoreTransactionContext): boolean {
    return this.#resolveSharedTx(transactionContext) !== undefined;
  }

  public async clear(): Promise<void> {
    const db = this.#getDb('clear');

    await db.deleteFrom('dataRefs').execute();
    await db.deleteFrom('dataBlocks').execute();
  }

  // ─── Private helpers ────────────────────────────────────────────────

  #resolveSharedTx(
    txContext?: DataStoreTransactionContext,
  ): { tx: Transaction<DwnDatabaseType>; ctx: DataStoreTransactionContext } | undefined {
    if (
      txContext !== undefined &&
      DataRefs.isSameDialectDatabase(txContext.dialect, this.#dialect) &&
      txContext.transaction !== undefined &&
      txContext.onAfterFinish !== undefined
    ) {
      return { tx: txContext.transaction as Transaction<DwnDatabaseType>, ctx: txContext };
    }
    return undefined;
  }

  async #deleteInTx(tx: Transaction<DwnDatabaseType>, key: DataRefs.DataRefKey): Promise<void> {
    await DataRefs.deleteDataRef(tx, key);

    // Garbage-collect blocks atomically under the same per-CID lock and transaction
    // so a concurrent `put()` / staged `commit()` can never lose its blocks.
    if (!await DataRefs.hasAnyDataRef(tx, key.dataCid)) {
      await tx
        .deleteFrom('dataBlocks')
        .where('rootDataCid', '=', key.dataCid)
        .execute();
    }
  }

  async #importToStaging(
    db: Kysely<DwnDatabaseType>,
    dataStream: ReadableStream<Uint8Array>,
  ): Promise<{ stagingRootCid: string; stagingBlockstore: BlockstoreSql; dataSize: number }> {
    const stagingRootCid = `stg:${crypto.randomUUID().replace(/-/g, '')}`;
    const stagingBlockstore = new BlockstoreSql(db, stagingRootCid);

    try {
      const asyncDataBlocks = importer(
        [{ content: DataStream.asAsyncIterable(dataStream) }],
        stagingBlockstore,
        { cidVersion: 1 },
      );

      let dataDagRoot!: ImportResult;
      for await (dataDagRoot of asyncDataBlocks) { ; }

      const dataSize = Number(dataDagRoot.unixfs?.fileSize() ?? dataDagRoot.size);
      return { stagingRootCid, stagingBlockstore, dataSize };
    } catch (error) {
      await stagingBlockstore.clear().catch((): void => {});
      throw error;
    }
  }

  async #publishStagedBlocksCore(
    tx: Transaction<DwnDatabaseType>,
    stagingRootCid: string,
    key: DataRefs.DataRefKey,
    dataSize: number,
  ): Promise<number> {
    const stagedBlocks = await tx
      .selectFrom('dataBlocks')
      .select(['blockCid', 'data'])
      .where('rootDataCid', '=', stagingRootCid)
      .execute();

    const existingBlockRows = await tx
      .selectFrom('dataBlocks')
      .select('blockCid')
      .where('rootDataCid', '=', key.dataCid)
      .execute();
    const existingBlockCids = new Set(existingBlockRows.map((row): string => row.blockCid));

    for (const blockRow of stagedBlocks) {
      if (!existingBlockCids.has(blockRow.blockCid)) {
        await tx
          .insertInto('dataBlocks')
          .values({
            rootDataCid : key.dataCid,
            blockCid    : blockRow.blockCid,
            data        : blockRow.data,
          })
          .execute();
      }
    }

    return DataRefs.insertDataRefIfAbsent(tx, key, dataSize);
  }

  async #publishStagedBlocks(
    db: Kysely<DwnDatabaseType>,
    stagingRootCid: string,
    key: DataRefs.DataRefKey,
    dataSize: number,
  ): Promise<number> {
    return DataRefs.withDataCidLock(db, this.#dialect, key.dataCid, (tx): Promise<number> =>
      this.#publishStagedBlocksCore(tx, stagingRootCid, key, dataSize)
    );
  }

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
    const { stagingRootCid, stagingBlockstore, dataSize } = await this.#importToStaging(db, dataStream);

    let stagingCleared = false;
    const cleanupStaging = async (): Promise<void> => {
      if (stagingCleared) {
        return;
      }
      stagingCleared = true;
      await stagingBlockstore.clear();
    };

    return {
      dataSize,
      commit: async (commitOptions?: DataStoreCommitOptions): Promise<void> => {
        const key: DataRefs.DataRefKey = { tenant, recordId, dataCid };
        const shared = this.#resolveSharedTx(commitOptions?.transactionContext);

        if (shared !== undefined) {
          await DataRefs.lockDataCidInTx(shared.tx, this.#dialect, dataCid, shared.ctx);
          await this.#publishStagedBlocksCore(shared.tx, stagingRootCid, key, dataSize);
        } else {
          await this.#publishStagedBlocks(db, stagingRootCid, key, dataSize);
        }

        if (commitOptions?.transactionContext?.onAfterCommit !== undefined) {
          commitOptions.transactionContext.onAfterCommit(cleanupStaging);
        } else {
          await cleanupStaging().catch((): void => {});
        }
      },
      abort: async (): Promise<void> => {
        await cleanupStaging();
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
}
