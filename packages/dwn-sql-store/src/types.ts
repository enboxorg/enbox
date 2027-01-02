import type { ColumnType, Generated } from 'kysely';

export type { KeyValues } from '@enbox/dwn-sdk-js';

type MessageStoreTable = {
  id: Generated<number>;
  tenant: string;
  messageCid: string;
  encodedMessageBytes: Uint8Array;
  encodedData: string | null;
  seq: string;
  fingerprintScopes: string;
  // "indexes" start
  interface: string | null;
  method: string | null;
  schema: string | null;
  dataCid: string | null;
  dataSize: number | null;
  dateCreated: string | null;
  messageTimestamp: string | null;
  dataFormat: string | null;
  isLatestBaseState: boolean | null;
  published: boolean | null;
  author: string | null;
  recordId: string | null;
  entryId: string | null;
  datePublished: string | null;
  module: string | null;
  attester: string | null;
  modulePath: string | null;
  recipient: string | null;
  contextId: string | null;
  parentId: string | null;
  permissionGrantId: string | null;
  prune: boolean | null;
  squash: boolean | null;
  // "indexes" end
};

type MessageStoreRecordsTagsTable = {
  id: Generated<number>;
  tag: string;
  messageInsertId: number;
  valueString: string | null;
  valueNumber: number | null;
};

// ─── DataStore tables (content-addressed) ──────────────────────────────────

/**
 * Reference table linking `(tenant, recordId, ownerId)` to a content-addressed `dataCid`.
 * Multiple tenant/record/version owners can reference the same `dataCid` for dedup.
 */
type DataRefsTable = {
  tenant: string;
  recordId: string;
  dataCid: string;
  ownerId: string;
  dataSize: number;
  objectKey: ColumnType<string | null, string | null | undefined, string | null>;
};

/**
 * Content storage table holding individual DAG-PB blocks (~256KB each)
 * keyed by (rootDataCid, blockCid). Shared across all refs to the same dataCid.
 */
type DataBlocksTable = {
  rootDataCid: string;
  blockCid: string;
  data: Uint8Array;
};

/**
 * Transactional outbox table recording retired immutable `objectKey` values
 * whose external object-store deletion is pending or awaiting retry.
 */
type DataPendingDeletesTable = {
  objectKey: string;
  createdAt: number;
};

type ResumableTaskTable = {
  id: string;
  task: string;
  timeout: number;
  retryCount: number;
};

type ReplicationCounterTable = {
  tenant: string;
  seq: string;
};

type ReplicationFingerprintTable = {
  tenant: string;
  scope: string;
  fingerprint: string;
};

type ReplicationMetaTable = {
  key: string;
  value: string;
};

export type DwnDatabaseType = {
  messageStoreMessages: MessageStoreTable;
  messageStoreRecordsTags: MessageStoreRecordsTagsTable;
  dataRefs: DataRefsTable;
  dataBlocks: DataBlocksTable;
  dataPendingDeletes: DataPendingDeletesTable;
  resumableTasks: ResumableTaskTable;
  replicationCounters: ReplicationCounterTable;
  replicationFingerprints: ReplicationFingerprintTable;
  replicationMeta: ReplicationMetaTable;
};
