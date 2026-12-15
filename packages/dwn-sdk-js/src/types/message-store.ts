import type { DataStoreTransactionContext } from './data-store.js';
import type { Filter, KeyValues, PaginationCursor } from './query-types.js';
import type { GenericMessage, MessageSort, Pagination } from './message-types.js';
import type { ProgressToken, ReplicationFeedReader } from './subscriptions.js';

export interface MessageStoreOptions {
  signal?: AbortSignal;
}

/**
 * Read-time `$recordLimit` occupancy policy for one concrete module path.
 *
 * Stores partition matching latest RecordsWrites by `parentId`, rank each
 * partition by `dateCreated` then `recordId` ascending, and apply `max`
 * before the caller's filters, sort, and pagination.
 */
export type RecordLimitOccupancy = {
  module: string;
  modulePath: string;
  /**
   * Root of the candidate context subtree. An exact-record request supplies
   * its direct-parent context here so sibling candidates still consume slots.
   * Omitted for root module paths and selections scoped only by direct parent.
   */
  contextId?: string;
  /**
   * Direct-parent groups selected by the Records filter. Including this in
   * the candidate population keeps each selected group's ranking complete.
   */
  parentId?: string | string[];
  max: number;
};

export interface MessageStoreQueryOptions extends MessageStoreOptions {
  recordLimit?: RecordLimitOccupancy;
}

/**
 * Result of a {@link MessageStore.put} operation.
 */
export type MessageStorePutResult = {
  /**
   * `inserted` when a new row was created; `duplicate` when a row for the same
   * `(tenant, messageCid)` already exists.
   */
  status: 'inserted' | 'duplicate';

  /**
   * The inserted row's log position. Present for stores that maintain a
   * replication log; omitted for duplicates or implementations that do not
   * return the committed position from the mutation.
   */
  position?: ProgressToken;
};

/** Result of completing a previously data-less RecordsWrite. */
export type MessageStoreCompleteDataResult =
  | { status: 'completed'; position: ProgressToken }
  | { status: 'duplicate' | 'superseded' };

/**
 * Optimistic concurrency guard for {@link MessageStore.commitLatestState}.
 *
 * Verified atomically under the store's per-tenant write lock before any row is
 * inserted, updated, or deleted: the currently stored Records message CIDs for
 * `(tenant, recordId)` must match `messageCids` as a set, otherwise the store
 * throws {@link DwnErrorCode.MessageStoreLatestStateConflict} without mutating state.
 */
export type MessageStoreExpectedRecordState = {
  /** Logical `recordId` being transitioned. */
  recordId: string;

  /**
   * Exact set of message CIDs observed for `(tenant, interface='Records', recordId)`
   * when the caller computed `put`, `retains`, and `deletes`.
   */
  messageCids: string[];
};

/**
 * Store-coordinated lifecycle hooks executed inside a {@link MessageStore} mutation's
 * per-tenant commit boundary (`commitLatestState` or `completeData`).
 *
 * Implementations MUST invoke supplied hooks as part of the `MessageStore` contract:
 * - Co-located SQL stores (`MessageStoreSql` + `DataStoreSql` / `DataStoreS3` / `DataStoreGcs`)
 *   run both hooks inside the same SQL transaction under the tenant's replication-counter lock,
 *   so message metadata and `dataRefs` commit or roll back together atomically.
 * - `MessageStoreLevel` runs `beforeCommit` right before writing the Level batch and `afterCommit`
 *   right after writing the Level batch, both inside the tenant's cross-context write lock.
 */
export type MessageStoreCommitHooks = {
  /**
   * Runs inside the store's commit boundary AFTER `expectedRecordState` / target validation
   * succeeds and BEFORE the message mutation is persisted. Used to publish staged blob data
   * and attach its `(tenant, recordId, dataCid)` reference.
   *
   * MUST be idempotent so database transaction retries can safely re-run it.
   */
  beforeCommit?: (context?: DataStoreTransactionContext) => Promise<void>;

  /**
   * Runs inside the same commit boundary AFTER the message mutation is applied (inside the
   * same SQL transaction on SQL stores, or inside the tenant write lock right after the Level
   * batch on `MessageStoreLevel`). Used to remove displaced `(tenant, recordId, dataCid)` refs.
   */
  afterCommit?: (context?: DataStoreTransactionContext) => Promise<void>;
};

/**
 * Options for {@link MessageStore.completeData}.
 */
export interface MessageStoreCompleteDataOptions extends MessageStoreOptions {
  /** Optional store-coordinated data commit hooks executed inside the completion boundary. */
  commitHooks?: MessageStoreCommitHooks;
}

/**
 * A latest-state transition applied by {@link MessageStore.commitLatestState}: the insert of a new
 * message together with the displacement of the messages it supersedes.
 */
export type MessageStoreLatestStateTransition = {
  /**
   * The new message to insert, with its insert-time indexes.
   */
  put: { message: GenericMessage; indexes: KeyValues };

  /**
   * Displaced writes retained as non-latest state: same-CID in-place replacements
   * (same row, same log sequence) applied with the insert.
   */
  retains?: { messageCid: string; message: GenericMessage; indexes: KeyValues }[];

  /**
   * Message CIDs of displaced messages that are not retained, deleted with the insert.
   */
  deletes?: string[];

  /**
   * Optional expected record-state guard. When supplied, the store verifies under its
   * per-tenant write lock that the stored message CIDs for `recordId` still match
   * `messageCids` before applying the transition.
   */
  expectedRecordState?: MessageStoreExpectedRecordState;

  /**
   * Optional store-coordinated data commit hooks executed inside the transition's
   * per-tenant lock / SQL transaction.
   */
  commitHooks?: MessageStoreCommitHooks;
};

/** Durable message storage together with its ordered replication feed. */
export interface MessageStore extends ReplicationFeedReader {
  /**
   * opens a connection to the underlying store
   */
  open(): Promise<void>;

  /**
   * closes the connection to the underlying store
   */
  close(): Promise<void>;

  /**
   * adds a message to the underlying store. Uses the message's cid as the key
   * @param indexes indexes (key-value pairs) to be included as part of this put operation
   */
  put(
    tenant: string,
    message: GenericMessage,
    indexes: KeyValues,
    options?: MessageStoreOptions
  ): Promise<MessageStorePutResult>;

  /**
   * Atomically inserts a new message and displaces the messages it supersedes: retained writes are
   * replaced in place with their demoted state, and the remaining displaced rows are deleted, all
   * in one commit. Readers can never observe an intermediate state where both the new message and
   * a displaced message carry latest-state indexes.
   *
   * When the new message already exists, returns `duplicate` and still applies the retains and
   * deletes, so replaying a transition heals one that was only partially planned before a crash.
   */
  commitLatestState(
    tenant: string,
    transition: MessageStoreLatestStateTransition,
    options?: MessageStoreOptions
  ): Promise<MessageStorePutResult>;

  /**
   * Fetches a single message by `cid` from the underlying store.
   * Returns `undefined` no message was found.
   */
  get(tenant: string, cid: string, options?: MessageStoreOptions): Promise<GenericMessage | undefined>;

  /**
   * Queries the underlying store for messages that matches the provided filters.
   * Supplying multiple filters establishes an OR condition between the filters.
   */
  query(
    tenant: string,
    filters: Filter[],
    messageSort?: MessageSort,
    pagination?: Pagination,
    options?: MessageStoreQueryOptions
  ): Promise<{ messages: GenericMessage[], cursor?: PaginationCursor}>;

  /**
   * Counts the number of messages matching the provided filters without loading full message data.
   * More efficient than query() when only the count is needed, especially when compound indexes are available.
   */
  count(
    tenant: string,
    filters: Filter[],
    messageSort?: MessageSort,
    options?: MessageStoreQueryOptions
  ): Promise<number>;

  /**
   * Replaces the indexes of an existing message in place: same row and same log
   * sequence.
   */
  updateIndexes(
    tenant: string,
    messageCid: string,
    indexes: KeyValues,
    options?: MessageStoreOptions
  ): Promise<void>;

  /**
   * Replaces the stored same-CID message payload and indexes in place: same
   * row and same log sequence. The replacement message must resolve to
   * `messageCid` under DWN CID rules.
   */
  updateMessageAndIndexes(
    tenant: string,
    messageCid: string,
    message: GenericMessage,
    indexes: KeyValues,
    options?: MessageStoreOptions
  ): Promise<void>;

  /**
   * Completes an existing ancestry-only RecordsWrite and atomically moves its live feed row to a
   * new position. Readers past the old position can observe the completion, while a fresh replay
   * sees the completed row only once. The target must be the record's only stored message; the
   * operation is idempotent and refuses to promote state after the record has advanced.
   *
   * The caller must validate the body against the signed `dataCid` and `dataSize`, persist external
   * data when applicable, and derive `indexes` from the exact write. This low-level operation trusts
   * `encodedData` and `indexes`; it does not repeat RecordsWrite validation.
   */
  completeData(
    tenant: string,
    messageCid: string,
    indexes: KeyValues,
    encodedData?: string,
    options?: MessageStoreCompleteDataOptions
  ): Promise<MessageStoreCompleteDataResult>;

  /**
   * Deletes the message associated with the id provided.
   */
  delete(tenant: string, cid: string, options?: MessageStoreOptions): Promise<void>;

  /**
   * Clears the entire store. Mainly used for cleaning up in test environment.
   */
  clear(): Promise<void>;
}
