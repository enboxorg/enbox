import type { GenericMessage } from '../types/message-types.js';
import type { ProgressToken } from '../types/subscriptions.js';
import type { DataStore, DataStorePutResult, DataStoreTransactionContext } from '../types/data-store.js';
import type { Filter, KeyValues } from '../types/query-types.js';
import type { MessageStore, MessageStoreCommitHooks, MessageStorePutResult } from '../types/message-store.js';
import type { RecordsDeleteMessage, RecordsWriteMessage } from '../types/records-types.js';

import { DwnConstant } from '../core/dwn-constant.js';
import { Message } from '../core/message.js';
import { Records } from '../utils/records.js';
import { RecordsDelete } from '../interfaces/records-delete.js';
import { RecordsWrite } from '../interfaces/records-write.js';
import { DwnError, DwnErrorCode } from '../core/dwn-error.js';
import { DwnInterfaceName, DwnMethodName } from '../enums/dwn-interface-method.js';

const MAX_LATEST_STATE_COMMIT_RETRIES = 16;


export type ResumableRecordsDeleteData = {
  tenant: string;
  message: RecordsDeleteMessage;
};

export type ResumableRecordsSquashData = {
  tenant: string;
  message: RecordsWriteMessage;
};

export type RecordsDeleteTaskResult = {
  position?: ProgressToken;
  /** `true` when the delete lost to a competing tombstone (or exact duplicate) before commit. */
  beaten?: boolean;
};

/**
 * A class that provides an abstraction for coordinated MessageStore and DataStore mutations.
 */
export class StorageController {

  private readonly messageStore: MessageStore;
  private readonly dataStore: DataStore;

  public constructor({ messageStore, dataStore }: {
    messageStore : MessageStore,
    dataStore : DataStore,
  }
  ) {
    this.messageStore = messageStore;
    this.dataStore = dataStore;
  }

  public async performRecordsDelete({ tenant, message }: ResumableRecordsDeleteData): Promise<RecordsDeleteTaskResult> {
    const query = {
      interface : DwnInterfaceName.Records,
      recordId  : message.descriptor.recordId
    };
    const recordsDelete = await RecordsDelete.parse(message);

    let position: ProgressToken | undefined;
    for (let attempt = 0; ; attempt += 1) {
      // get existing records matching the `recordId`
      const { messages: existingMessages } = await this.messageStore.query(tenant, [ query ]);

      // find which message is the newest, and if the incoming message is the newest
      const newestExistingMessage = await Message.getNewestMessage(existingMessages);

      if (newestExistingMessage === undefined) {
        return {};
      }

      // Same tombstone-lattice gate as the RecordsDelete handler: state can advance between
      // acceptance and task replay, and a beaten delete accepted earlier must not displace the
      // tombstone that has since become the record's canonical winner.
      if (await Records.isDeleteBeatenByExistingTombstone(message, newestExistingMessage)) {
        return { beaten: true };
      }

      // NOTE: code above is duplicated from `RecordsDeleteHandler` and is already performed if this was invoked by the `RecordsDeleteHandler`,
      // But we repeat the logic for the code path when the ResumableTaskManager resumes the task.
      // We make the two different code paths to share this same method to reduce code duplication, there might be a better way to refactor this.

      const initialWrite = await RecordsWrite.getInitialWrite(existingMessages);
      const newestPreDeleteWrite = await Records.getNewestRecordsWrite(existingMessages) ?? initialWrite;

      // Tombstone mutable query-visibility facts (`tag.*`, `published`, `datePublished`) come from
      // the newest retained RecordsWrite. This remains true when replacing an existing tombstone:
      // tombstones carry no visibility facts in their descriptors, so the retained write is the
      // durable source of truth for later prune/replay/replication index reconstruction.
      const indexes = recordsDelete.constructIndexes(initialWrite, newestPreDeleteWrite);

      // store the tombstone and displace every other message for this record in one atomic commit,
      // retaining the writes needed for replay and future tombstone visibility
      try {
        const result = await StorageController.commitLatestStateTransition(
          tenant, existingMessages, { message, indexes }, [newestPreDeleteWrite], this.messageStore, this.dataStore
        );
        position = result.position;
        break;
      } catch (error: unknown) {
        if (
          error instanceof DwnError &&
          error.code === DwnErrorCode.MessageStoreLatestStateConflict &&
          attempt < MAX_LATEST_STATE_COMMIT_RETRIES
        ) {
          continue;
        }
        throw error;
      }
    }

    if (message.descriptor.prune) {
      // purge/hard-delete all descendant records. Cascade is intentionally module-agnostic:
      // `parentContextId` is a structural link, and a prune removes the whole subtree regardless
      // of which module a descendant lives in. Cross-module composing children (linked via
      // `$ref`/`uses`) participate in the cascade. See issue #298 for the design discussion.
      await StorageController.purgeRecordDescendants(
        tenant, message.descriptor.recordId, this.messageStore, this.dataStore
      );
    }

    return { position };
  }

  /**
   * Performs the squash processing for a `RecordsWrite` with `squash: true`.
   * Deletes all sibling records at the same module path and parent context whose
   * `messageTimestamp` is strictly older than the squash record's `messageTimestamp`.
   * Unlike normal `RecordsDelete` tombstones, squash targets are fully purged — no initial writes
   * are retained.
   *
   * This method is idempotent — it can be safely re-run on resume after a crash.
   */
  public async performRecordsSquash({ tenant, message }: ResumableRecordsSquashData): Promise<void> {
    const { module, modulePath, messageTimestamp } = message.descriptor;

    // Build a filter to find all sibling records at the same module path and parent context.
    // We query by interface only (not method) so that both RecordsWrite and RecordsDelete messages are found.
    const filter: Filter = {
      interface  : DwnInterfaceName.Records,
      module,
      modulePath : modulePath,
    };

    // Scope by parent context for nested records
    const parentContextId = Records.getParentContextFromOfContextId(message.contextId);
    if (parentContextId !== undefined && parentContextId !== '') {
      filter.contextId = { subtree: parentContextId };
    }

    // Query for all records at this path and context
    const { messages: siblingMessages } = await this.messageStore.query(tenant, [filter]);

    // Group messages by recordId — RecordsWrite messages use `message.recordId`,
    // RecordsDelete messages use `message.descriptor.recordId`.
    const recordIdToMessages = StorageController.groupSquashSiblingsByRecordId(siblingMessages);

    // Delete all records whose newest message timestamp is strictly older than the squash timestamp.
    // Skip the squash record itself.
    for (const [recordId, messages] of recordIdToMessages) {
      if (recordId === message.recordId) {
        continue;
      }

      // Use the newest message's timestamp to determine if the record predates the squash.
      const newestMessage = await Message.getNewestMessage(messages);
      if (newestMessage === undefined) {
        continue;
      }

      const newestTimestamp = newestMessage.descriptor.messageTimestamp;
      if (newestTimestamp < messageTimestamp) {
        // Fully purge this record — all messages (including initial write) and their data
        await StorageController.purgeRecordMessages(tenant, messages, this.messageStore, this.dataStore);
      }
    }
  }

  /**
   * Groups the given messages by `recordId` — RecordsWrite messages use `message.recordId`,
   * RecordsDelete messages use `message.descriptor.recordId`. Used by `performRecordsSquash()`
   * to identify sibling records at the squash record's module path and parent context.
   */
  private static groupSquashSiblingsByRecordId(messages: GenericMessage[]): Map<string, GenericMessage[]> {
    const recordIdToMessages = new Map<string, GenericMessage[]>();
    for (const msg of messages) {
      let recordId: string;
      if (Records.isRecordsWrite(msg)) {
        recordId = msg.recordId;
      } else {
        recordId = (msg as RecordsDeleteMessage).descriptor.recordId;
      }

      const existing = recordIdToMessages.get(recordId);
      if (existing === undefined) {
        recordIdToMessages.set(recordId, [msg]);
      } else {
        existing.push(msg);
      }
    }

    return recordIdToMessages;
  }

  /**
   * Collects the deduplicated external `(recordId, dataCid)` pairs referenced by displaced
   * `RecordsWrite` messages that are no longer referenced by `newestMessage`.
   */
  private static collectDisplacedExternalData(
    displacedMessages: GenericMessage[],
    newestMessage: GenericMessage,
  ): Array<{ recordId: string; dataCid: string }> {
    const newestDataCid = newestMessage.descriptor.method === DwnMethodName.Write
      ? (newestMessage as RecordsWriteMessage).descriptor.dataCid
      : undefined;

    const seen = new Set<string>();
    const deletions: Array<{ recordId: string; dataCid: string }> = [];
    for (const message of displacedMessages) {
      if (message.descriptor.method !== DwnMethodName.Write) {
        continue;
      }

      const write = message as RecordsWriteMessage;
      if (
        write.descriptor.dataSize <= DwnConstant.maxDataSizeAllowedToBeEncoded ||
        write.descriptor.dataCid === newestDataCid
      ) {
        continue;
      }

      const key = `${write.recordId}\0${write.descriptor.dataCid}`;
      if (!seen.has(key)) {
        seen.add(key);
        deletions.push({ recordId: write.recordId, dataCid: write.descriptor.dataCid });
      }
    }

    return deletions;
  }

  private static async deleteDisplacedExternalData(
    messageStore: MessageStore,
    dataStore: DataStore,
    tenant: string,
    deletions: Array<{ recordId: string; dataCid: string }>,
    transactionContext?: DataStoreTransactionContext,
  ): Promise<void> {
    const joinsTransaction =
      transactionContext?.transaction !== undefined &&
      dataStore.canJoinTransaction?.(transactionContext) === true;

    if (joinsTransaction) {
      // Inside a shared SQL transaction, propagate errors so the transaction rolls back cleanly
      // rather than silently committing an aborted PostgreSQL transaction (`25P02`).
      for (const { recordId, dataCid } of deletions) {
        await dataStore.delete(tenant, recordId, dataCid, { transactionContext });
      }
      return;
    }

    const runIndependentDeletions = async (verifyStillDisplaced: boolean): Promise<void> => {
      for (const { recordId, dataCid } of deletions) {
        try {
          if (verifyStillDisplaced) {
            // Another write may have reused `dataCid` on this record after metadata committed
            // and before this deferred cleanup ran; keep the ref if it is now current again.
            const { messages } = await messageStore.query(tenant, [{ interface: DwnInterfaceName.Records, recordId }]);
            const newest = await Message.getNewestMessage(messages);
            if (newest?.descriptor.method === DwnMethodName.Write && (newest as RecordsWriteMessage).descriptor.dataCid === dataCid) {
              continue;
            }
          }
          await dataStore.delete(tenant, recordId, dataCid);
        } catch {
          // Leave displaced data for background reconciliation rather than failing a committed transition.
        }
      }
    };

    if (transactionContext?.transaction !== undefined && transactionContext.onAfterCommit !== undefined) {
      // Separate databases: defer independent data deletion until AFTER metadata actually commits
      // so a rolled-back SQL transaction can never permanently delete live data.
      transactionContext.onAfterCommit((): Promise<void> => runIndependentDeletions(true));
      return;
    }

    // Outside a SQL transaction (e.g. LevelDB, where MessageStoreLevel already committed inside
    // its tenant write lock), clean up displaced data immediately on a best-effort basis.
    await runIndependentDeletions(false);
  }

  /**
   * Purges (permanent hard-delete) all descendants of the given `recordId`, recursively.
   *
   * The cascade is intentionally module-agnostic: `parentContextId` is a structural link,
   * so pruning a parent removes every record hanging off it regardless of which module a
   * descendant lives in. Cross-module composing children (records in a different module
   * that reference the parent via `$ref` / `uses`) are included in the cascade.
   *
   * Rationale (closes #298 as working-as-intended):
   * - A DWN is tenant-owned storage. The tenant's prune authority extends across the whole
   *   subtree they rooted, regardless of which module a descendant declares itself under.
   * - Preserving cross-module orphans creates a half-alive state (readable but not
   *   updatable, since `validateReferentialIntegrity` requires the pruned parent) that is
   *   worse for callers than simply cascading.
   * - Same-module cascade is already module-agnostic at every hop via `parentId`,
   *   so treating cross-module boundaries differently was inconsistent.
   */
  public static async purgeRecordDescendants(
    tenant: string,
    recordId: string,
    messageStore: MessageStore,
    dataStore: DataStore
  ): Promise<void> {
    const filter: Filter = {
      interface : DwnInterfaceName.Records,
      parentId  : recordId,
    };
    const { messages: childMessages } = await messageStore.query(tenant, [filter]);

    // group the child messages by `recordId`
    const recordIdToMessagesMap = new Map<string, GenericMessage[]>();
    for (const message of childMessages) {
      let recordId;
      if (Records.isRecordsWrite(message)) {
        recordId = message.recordId;
      } else {
        recordId = (message as RecordsDeleteMessage).descriptor.recordId;
      }

      const existingMessages = recordIdToMessagesMap.get(recordId);
      if (existingMessages) {
        existingMessages.push(message);
      } else {
        recordIdToMessagesMap.set(recordId, [message]);
      }
    }

    for (const childRecordId of recordIdToMessagesMap.keys()) {
      await StorageController.purgeRecordDescendants(tenant, childRecordId, messageStore, dataStore);
    }

    for (const childRecordId of recordIdToMessagesMap.keys()) {
      await StorageController.purgeRecordMessages(tenant, recordIdToMessagesMap.get(childRecordId)!, messageStore, dataStore);
    }
  }

  /**
   * Purges (permanent hard-delete) all messages of the SAME `recordId` given and their associated data and events.
   * Assumes that the given `recordMessages` are all of the same `recordId`.
   */
  public static async purgeRecordMessages(
    tenant: string,
    recordMessages: GenericMessage[],
    messageStore: MessageStore,
    dataStore: DataStore
  ): Promise<void> {
    // delete the data from the data store first so no chance of orphaned data (not having a message referencing it) in case of server crash
    // NOTE: only the `RecordsWrite` with latest timestamp can possibly have data associated with it so we do this filtering as an optimization
    // NOTE: however there could still be no data associated with the `RecordsWrite` with newest timestamp, because either:
    //       1. the data is encoded with the message itself; or
    //       2. the newest `RecordsWrite` may not be the "true" latest state due to:
    //          a. sync has yet to write the latest `RecordsWrite`; or
    //          b. `recordMessages` maybe an incomplete page of results if the caller uses the paging in its query
    // Calling dataStore.delete() is a no-op if the data is not found, so we are safe to call it redundantly.
    const recordsWrites = recordMessages.filter((message) => message.descriptor.method === DwnMethodName.Write) as RecordsWriteMessage[];
    if (recordsWrites.length > 0) {
      const newestRecordsWrite = (await Message.getNewestMessage(recordsWrites)) as RecordsWriteMessage;
      await dataStore.delete(tenant, newestRecordsWrite.recordId, newestRecordsWrite.descriptor.dataCid);
    }

    const messageCids = await Promise.all(recordMessages.map((message) => Message.getCid(message)));

    await Promise.all(messageCids.map((messageCid) => messageStore.delete(tenant, messageCid)));
  }

  /**
   * Stores the new latest message and displaces every other message in `existingMessages` as ONE
   * atomic message-store commit: the initial write and the caller-supplied writes are retained as
   * non-latest state for future replay and tombstone visibility reconstruction, and the remaining
   * displaced messages are deleted. Readers can never observe an intermediate state where both the
   * new message and a displaced message carry latest-state indexes.
   *
   * Displacement is deliberately NOT a timestamp comparison: a RecordsDelete displaces even a
   * newer RecordsWrite (delete-wins convergence), and on resumable-task replay the new message
   * itself is back in `existingMessages` and must survive — so membership is decided by CID.
   *
   * When `stagedData` is supplied or displaced external data must be removed, both data mutations
   * are coordinated inside the `MessageStore`'s commit boundary (`commitHooks`):
   * - Co-located SQL stores commit message metadata, new `dataRefs`, and displaced `dataRefs`
   *   deletions inside ONE SQL transaction under the tenant's replication-counter lock.
   * - `MessageStoreLevel` commits staged data right before the Level batch and deletes displaced
   *   refs right after it, both inside the tenant's cross-context write lock.
   */
  public static async commitLatestStateTransition(
    tenant: string,
    existingMessages: GenericMessage[],
    newMessage: { message: GenericMessage, indexes: KeyValues },
    additionalRetainedRecordsWrites: RecordsWriteMessage[],
    messageStore: MessageStore,
    dataStore: DataStore,
    stagedData?: DataStorePutResult,
  ): Promise<MessageStorePutResult> {
    const newMessageCid = await Message.getCid(newMessage.message);
    const additionalRetainedRecordsWriteCids = new Set<string>();
    for (const retainedRecordsWrite of additionalRetainedRecordsWrites) {
      additionalRetainedRecordsWriteCids.add(await Message.getCid(retainedRecordsWrite));
    }

    // NOTE: under normal operation, there should only be at most two existing records per `recordId` (initial + a potential subsequent write/delete),
    // but the plan-then-commit shape below heals any lingering rows a previous partial application left behind.
    const retains: { messageCid: string, message: GenericMessage, indexes: KeyValues }[] = [];
    const deletes: string[] = [];
    const displacedMessages: GenericMessage[] = [];
    const existingMessageCids: string[] = [];
    for (const message of existingMessages) {
      const messageCid = await Message.getCid(message);
      existingMessageCids.push(messageCid);
      const messageIsDisplaced = messageCid !== newMessageCid;
      if (!messageIsDisplaced) {
        continue;
      }

      displacedMessages.push(message);

      // Retained writes must stay in the message store and state index so future deletes and
      // replicas can reconstruct tombstone visibility, but they must no longer be latest state.
      const shouldKeepAsNonLatestWrite =
        await RecordsWrite.isInitialWrite(message) ||
        additionalRetainedRecordsWriteCids.has(messageCid);
      if (shouldKeepAsNonLatestWrite) {
        const retainedRecordsWriteMessage = StorageController.stripInlineData(message as RecordsWriteMessage);
        const existingRecordsWrite = await RecordsWrite.parse(retainedRecordsWriteMessage);
        const isLatestBaseState = false;
        const indexes = await existingRecordsWrite.constructIndexes(isLatestBaseState);
        retains.push({ messageCid, message: retainedRecordsWriteMessage, indexes });
      } else {
        deletes.push(messageCid);
      }
    }

    const recordId = StorageController.getRecordId(newMessage.message);
    const expectedRecordState = recordId === undefined
      ? undefined
      : { recordId, messageCids: existingMessageCids };

    const displacedDataDeletions = StorageController.collectDisplacedExternalData(displacedMessages, newMessage.message);
    const { commitHooks, hookState } = StorageController.buildCommitHooks(
      tenant, messageStore, dataStore, stagedData, displacedDataDeletions,
    );

    const putResult = await messageStore.commitLatestState(tenant, {
      put: newMessage,
      retains,
      deletes,
      expectedRecordState,
      commitHooks,
    });

    // Fallback for custom or stubbed MessageStore implementations that do not invoke `commitHooks`.
    if (putResult.status === 'inserted' && stagedData?.commit !== undefined && !hookState.beforeRan) {
      await stagedData.commit();
    }
    if (displacedDataDeletions.length > 0 && !hookState.afterRan) {
      await StorageController.deleteDisplacedExternalData(messageStore, dataStore, tenant, displacedDataDeletions);
    }

    return putResult;
  }

  private static buildCommitHooks(
    tenant: string,
    messageStore: MessageStore,
    dataStore: DataStore,
    stagedData: DataStorePutResult | undefined,
    displacedDataDeletions: Array<{ recordId: string; dataCid: string }>,
  ): { commitHooks: MessageStoreCommitHooks | undefined; hookState: { beforeRan: boolean; afterRan: boolean } } {
    const hookState = { beforeRan: false, afterRan: false };
    if (stagedData?.commit === undefined && displacedDataDeletions.length === 0) {
      return { commitHooks: undefined, hookState };
    }

    const commitHooks: MessageStoreCommitHooks = {};
    if (stagedData?.commit !== undefined) {
      const commitStaged = stagedData.commit;
      commitHooks.beforeCommit = async (transactionContext?: DataStoreTransactionContext): Promise<void> => {
        hookState.beforeRan = true;
        await commitStaged({ transactionContext });
      };
    }
    if (displacedDataDeletions.length > 0) {
      commitHooks.afterCommit = async (transactionContext?: DataStoreTransactionContext): Promise<void> => {
        hookState.afterRan = true;
        await StorageController.deleteDisplacedExternalData(messageStore, dataStore, tenant, displacedDataDeletions, transactionContext);
      };
    }

    return { commitHooks, hookState };
  }

  private static getRecordId(message: GenericMessage): string | undefined {
    if (Records.isRecordsWrite(message)) {
      return message.recordId;
    }
    if (message.descriptor.interface === DwnInterfaceName.Records && message.descriptor.method === DwnMethodName.Delete) {
      return (message as RecordsDeleteMessage).descriptor.recordId;
    }
    return undefined;
  }

  private static stripInlineData(message: RecordsWriteMessage): RecordsWriteMessage {
    const retainedMessage = { ...message } as RecordsWriteMessage & { encodedData?: string };
    delete retainedMessage.encodedData;
    return retainedMessage;
  }
}
