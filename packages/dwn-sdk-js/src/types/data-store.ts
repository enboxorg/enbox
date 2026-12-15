/**
 * Opaque transaction context forwarded by a {@link MessageStore} to co-located
 * {@link DataStore} hooks during an atomic state transition.
 *
 * Stores sharing the same underlying database (for example, `MessageStoreSql` and
 * `DataStoreSql` / `DataStoreS3` / `DataStoreGcs` sharing a Kysely dialect) execute
 * `dataRefs` mutations directly inside `transaction` so message metadata and blob
 * references commit or roll back atomically.
 *
 * Stores that do not recognize `dialect` (or when `transactionContext` is omitted)
 * fall back to executing against their own connection.
 */
export type DataStoreTransactionContext = {
  /** Backing store/dialect identity used to confirm the transaction targets the same DB. */
  dialect?: unknown;

  /** Active database transaction handle (for example, a Kysely `Transaction`). */
  transaction?: unknown;

  /**
   * Registers a best-effort task to run ONLY AFTER the enclosing transaction commits
   * (for example, deleting a private staging payload or deleting an unreferenced external
   * S3 object). Discarded if the transaction rolls back or retries.
   */
  onAfterCommit?: (task: () => Promise<void>) => void;

  /**
   * Registers a best-effort post-commit task that executes ONLY AFTER the enclosing
   * transaction commits, inside a fresh transaction holding the tenant's write lock
   * (for example, `MessageStoreSql`'s `replicationCounters` row lock).
   *
   * Used for split-storage deployments (such as PostgreSQL `MessageStoreSql` paired with
   * `DataStoreLevel`) so displaced-data verification and independent deletion cannot race
   * with a concurrent `A -> B -> A` write that reuses the same `dataCid`.
   *
   * `isDataCidCurrent(recordId, dataCid)` checks on the locked transaction whether
   * `(tenant, recordId)` currently has a latest `RecordsWrite` referencing `dataCid`.
   */
  onAfterCommitWithTenantLock?: (
    task: (isDataCidCurrent: (recordId: string, dataCid: string) => Promise<boolean>) => Promise<void>
  ) => void;

  /**
   * Registers a release callback to run AFTER the enclosing transaction finishes
   * (whether it committed or rolled back — for example, releasing a MySQL session lock
   * or an in-process SQLite per-CID lock held across commit).
   */
  onAfterFinish?: (release: (connection?: unknown) => Promise<void>) => void;
};

/**
 * Options for {@link DataStore.put}.
 */
export type DataStorePutOptions = {
  /**
   * When `true`, stores that support staged uploads isolate incoming bytes outside
   * live references and content slots until the caller verifies integrity and invokes
   * {@link DataStorePutResult.commit} (or discards them via {@link DataStorePutResult.abort}).
   */
  staged?: boolean;
};

/**
 * Options for {@link DataStorePutResult.commit}.
 */
export type DataStoreCommitOptions = {
  /** Optional transaction context forwarded by a co-located {@link MessageStore}. */
  transactionContext?: DataStoreTransactionContext;
};

/**
 * Options for {@link DataStore.delete}.
 */
export type DataStoreDeleteOptions = {
  /** Optional transaction context forwarded by a co-located {@link MessageStore}. */
  transactionContext?: DataStoreTransactionContext;
};

/**
 * The interface that defines how to store and fetch data associated with a message.
 */
export interface DataStore {
  /**
   * Opens a connection to the underlying store.
   */
  open(): Promise<void>;

  /**
   * Closes the connection to the underlying store.
   */
  close(): Promise<void>;

  /**
   * Stores the given data.
   * @param recordId The logical ID of the record that references the data.
   * @param dataCid The IPFS CID of the data.
   * @param options Optional staged-upload controls.
   */
  put(
    tenant: string,
    recordId: string,
    dataCid: string,
    dataStream: ReadableStream<Uint8Array>,
    options?: DataStorePutOptions
  ): Promise<DataStorePutResult>;

  /**
   * Fetches the specified data.
   * @param recordId The logical ID of the record that references the data.
   * @param dataCid The IPFS CID of the data.
   * @returns the data size and data stream if found, otherwise `undefined`.
   */
  get(tenant: string, recordId: string, dataCid: string): Promise<DataStoreGetResult | undefined>;

  /**
   * Deletes the specified data reference `(tenant, recordId, dataCid)` and garbage-collects
   * backing content when the last reference to `dataCid` is removed. No-op if not found.
   * @param recordId The logical ID of the record that references the data.
   * @param dataCid The IPFS CID of the data.
   * @param options Optional transaction context for co-located SQL commits.
   */
  delete(
    tenant: string,
    recordId: string,
    dataCid: string,
    options?: DataStoreDeleteOptions
  ): Promise<void>;

  /**
   * Optional capability check indicating whether this store can execute mutations inside
   * `transactionContext.transaction` (i.e. shares the same underlying database as the
   * enclosing `MessageStore` commit).
   *
   * When omitted or returning `false`, `StorageController` defers displaced-data deletions
   * onto `transactionContext.onAfterCommit` so a rolled-back metadata transaction can never
   * delete live data on an independent data store.
   */
  canJoinTransaction?(transactionContext: DataStoreTransactionContext): boolean;

  /**
   * Clears the entire store. Mainly used for testing to cleaning up in test environments.
   */
  clear(): Promise<void>;
}

/**
 * Result of a data store `put()` method call.
 */
export type DataStorePutResult = {
  /**
   * The number of bytes of the data stored.
   */
  dataSize: number;

  /**
   * Present when `put(..., { staged: true })` staged the upload. Call inside the
   * enclosing message-store commit boundary to publish the verified content and attach
   * the `(tenant, recordId, dataCid)` reference.
   *
   * Implementations MUST make `commit()` idempotent and defer removing the private
   * staging payload to `transactionContext.onAfterCommit` (when provided) so database
   * transaction retries can safely re-run `commit()`.
   */
  commit?: (options?: DataStoreCommitOptions) => Promise<void>;

  /**
   * Present when `put(..., { staged: true })` staged the upload. Discards ONLY this
   * attempt's private staged payload without modifying any live references. Safe to
   * call unconditionally in a `finally` block whether `commit()` succeeded or failed.
   */
  abort?: () => Promise<void>;
};

/**
 * Result of a data store `get()` method call if the data exists.
 */
export type DataStoreGetResult = {
  /**
   * The number of bytes of the data stored.
   */
  dataSize: number;
  dataStream: ReadableStream<Uint8Array>;
};
