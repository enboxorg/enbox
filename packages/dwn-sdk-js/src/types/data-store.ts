/**
 * Options for {@link DataStore.put}.
 */
export type DataStorePutOptions = {
  /**
   * Optional unique owner identifier scoping this reference to
   * `(tenant, recordId, dataCid, ownerId)` (for example, the owning `RecordsWrite`
   * message CID). Prevents a delayed displaced-data delete or failed upload cleanup
   * from removing a reference owned by another version referencing the same `dataCid`.
   */
  ownerId?: string;

  /**
   * When `true`, stores that support staged uploads isolate incoming bytes outside
   * live references and content slots until the caller verifies integrity and invokes
   * {@link DataStorePutResult.commit} (or discards them via {@link DataStorePutResult.abort}).
   */
  staged?: boolean;
};

/**
 * Options for {@link DataStore.delete}.
 */
export type DataStoreDeleteOptions = {
  /**
   * When provided, removes ONLY the reference owned by `ownerId` for
   * `(tenant, recordId, dataCid)`. When omitted, removes all references for
   * `(tenant, recordId, dataCid)`.
   */
  ownerId?: string;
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
   * @param options Optional owner-scoping and staged-upload controls.
   */
  put(
    tenant: string,
    recordId: string,
    dataCid: string,
    dataStream: ReadableStream<Uint8Array>,
    options?: DataStorePutOptions
  ): Promise<DataStorePutResult>;

  /**
   * Attaches an additional `ownerId`-scoped reference to data already stored for
   * `(tenant, recordId, dataCid)` (used by dataless metadata updates reusing prior bytes).
   * Returns `{ dataSize }` if a live reference exists, or `undefined` if not found.
   */
  associate?(
    tenant: string,
    recordId: string,
    dataCid: string,
    ownerId: string
  ): Promise<DataStorePutResult | undefined>;

  /**
   * Fetches the specified data.
   * @param recordId The logical ID of the record that references the data.
   * @param dataCid The IPFS CID of the data.
   * @returns the data size and data stream if found, otherwise `undefined`.
   */
  get(tenant: string, recordId: string, dataCid: string): Promise<DataStoreGetResult | undefined>;

  /**
   * Deletes the specified data. No-op if the data does not exist.
   * @param recordId The logical ID of the record that references the data.
   * @param dataCid The IPFS CID of the data.
   * @param options When `ownerId` is set, removes only that owner's reference.
   */
  delete(
    tenant: string,
    recordId: string,
    dataCid: string,
    options?: DataStoreDeleteOptions
  ): Promise<void>;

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
   * Present when `put(..., { staged: true })` staged the upload. Call after verifying
   * CID and size integrity to publish the verified content and attach a reference
   * owned by `ownerId`.
   */
  commit?: (ownerId: string) => Promise<void>;

  /**
   * Present when `put(..., { staged: true })` staged the upload. Call on integrity
   * mismatch or upload failure to discard only this attempt's staged payload without
   * modifying any live references.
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
