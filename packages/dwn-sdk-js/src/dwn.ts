import type { CoreModule } from './core/core-module.js';
import type { DataStore } from './types/data-store.js';
import type { DidResolver } from '@enbox/dids';
import type { MessageStore } from './types/message-store.js';
import type { ResolvedModuleGraph } from './core/module-graph.js';
import type { ResumableTaskStore } from './types/resumable-task-store.js';
import type { TenantGate } from './core/tenant-gate.js';
import type { UnionMessageReply } from './core/message-reply.js';
import type { ValidationStateReader } from './types/validation-state-reader.js';
import type { EventLog, SubscriptionListener } from './types/subscriptions.js';
import type { GenericMessage, GenericMessageReply } from './types/message-types.js';
import type { HandlerDependencies, MethodHandler } from './types/method-handler.js';
import type {
  MessagesQueryMessage,
  MessagesQueryReply,
  MessagesReadMessage,
  MessagesReadReply,
  MessagesSubscribeMessage,
  MessagesSubscribeMessageOptions,
  MessagesSubscribeReply,
} from './types/messages-types.js';
import type { ModulesConfigureMessage, ModulesQueryMessage, ModulesQueryReply } from './types/modules-types.js';
import type {
  RecordsCountMessage,
  RecordsCountReply,
  RecordsDeleteMessage,
  RecordsQueryMessage,
  RecordsQueryReply,
  RecordsQueryReplyEntry,
  RecordsReadMessage,
  RecordsReadReply,
  RecordsSubscribeMessage,
  RecordsSubscribeMessageOptions,
  RecordsSubscribeReply,
  RecordsWriteMessage,
  RecordsWriteMessageOptions
} from './types/records-types.js';
import type { ReplicationApplyOptions, ReplicationApplyResult } from './core/replication-apply.js';

import { AllowAllTenantGate } from './core/tenant-gate.js';
import { Cid } from './utils/cid.js';
import { CoreModuleRegistry } from './core/core-module.js';
import { DataStream } from './utils/data-stream.js';
import { DwnConstant } from './core/dwn-constant.js';
import { EncryptionModule } from './modules/encryption.js';
import { loadModuleGraph } from './core/module-graph-loader.js';
import { Message } from './core/message.js';
import { messageReplyFromError } from './core/message-reply.js';
import { MessagesQueryHandler } from './handlers/messages-query.js';
import { MessagesReadHandler } from './handlers/messages-read.js';
import { MessagesSubscribeHandler } from './handlers/messages-subscribe.js';
import { ModulesConfigureHandler } from './handlers/modules-configure.js';
import { ModulesQueryHandler } from './handlers/modules-query.js';
import { PermissionsModule } from './modules/permissions.js';
import { Records } from './utils/records.js';
import { RecordsCountHandler } from './handlers/records-count.js';
import { RecordsDelete } from './interfaces/records-delete.js';
import { RecordsDeleteHandler } from './handlers/records-delete.js';
import { RecordsQueryHandler } from './handlers/records-query.js';
import { RecordsReadHandler } from './handlers/records-read.js';
import { RecordsSubscribeHandler } from './handlers/records-subscribe.js';
import { RecordsWrite } from './interfaces/records-write.js';
import { RecordsWriteHandler } from './handlers/records-write.js';
import { ResumableTaskManager } from './core/resumable-task-manager.js';
import { StorageController } from './store/storage-controller.js';
import { StoreValidationStateReader } from './core/validation-state-reader.js';
import { DidDht, DidJwk, DidKey, DidResolverCacheMemory, DidWeb, UniversalResolver } from '@enbox/dids';
import { DwnError, DwnErrorCode } from './core/dwn-error.js';
import { DwnInterfaceName, DwnMethodName } from './enums/dwn-interface-method.js';
import { missingAncestorRecordIdsFromReply, parentRecordPrunedFromReply, replicationApplyResultFromReply } from './core/replication-apply.js';

/**
 * Structural shape for `DidResolver` implementations that expose
 * optional lifecycle hooks (e.g. cache-backed resolvers that need to
 * open/close a store). The base `DidResolver` interface in
 * `@enbox/dids` doesn't declare these methods, so `Dwn.open()` /
 * `Dwn.close()` probe via this narrowly-typed cast (no `any`).
 */
type LifecycleResolver = {
  open: () => Promise<void>;
  close: () => Promise<void>;
};

type ReplicationApplyModuleDefinitionLookup = {
  module: string;
  messageTimestamp?: string;
};

type ReplicatedWriteState =
  | 'materialized'
  | 'record-data-unavailable'
  | 'storage-unavailable'
  | 'superseded-materialized'
  | 'unconfirmed';

type DwnStorage = {
  dataStore: DataStore;
  messageStore: MessageStore;
  eventLog: EventLog | undefined;
};

export class Dwn {
  private readonly methodHandlers: { [key:string]: MethodHandler };
  private readonly didResolver: DidResolver;
  private readonly messageStore: MessageStore;
  private readonly dataStore: DataStore;
  private readonly resumableTaskStore: ResumableTaskStore;
  private readonly tenantGate: TenantGate;
  private readonly eventLog?: EventLog;
  private readonly storageController: StorageController;
  private readonly resumableTaskManager: ResumableTaskManager;
  private readonly _coreModules: CoreModuleRegistry;
  private readonly validationStateReader: ValidationStateReader;

  /** Whether the DWN owns the resolver's lifecycle (i.e., created it via defaults). */
  private readonly ownsResolver: boolean;
  private readonly skipResumeOnOpen: boolean;
  private activeResumeTasks?: Promise<void>;

  private constructor(config: DwnConfig) {
    this.didResolver = config.didResolver!;
    this.ownsResolver = config.ownsResolver ?? false;
    this.skipResumeOnOpen = config.skipResumeOnOpen ?? false;
    this.tenantGate = config.tenantGate!;
    this.messageStore = config.messageStore;
    this.dataStore = config.dataStore;
    this.resumableTaskStore = config.resumableTaskStore;

    // Initialize the core module registry with built-in system modules.
    this._coreModules = new CoreModuleRegistry();
    this._coreModules.register(new EncryptionModule());
    this._coreModules.register(new PermissionsModule());

    // The single narrow surface through which validation logic reads state (replay-basis closure).
    const validationStateReader = new StoreValidationStateReader({
      messageStore : this.messageStore,
      dataStore    : this.dataStore,
      coreModules  : this._coreModules,
    });
    this.validationStateReader = config.instrumentValidationStateReader?.(validationStateReader) ?? validationStateReader;

    this.eventLog = config.eventLog;

    this.storageController = new StorageController({
      messageStore : this.messageStore,
      dataStore    : this.dataStore,
    });
    this.resumableTaskManager = new ResumableTaskManager(
      config.resumableTaskStore,
      this.storageController
    );

    // Build the shared dependency bag once; every handler receives the same object
    // and accesses only the dependencies it needs.
    const deps: HandlerDependencies = {
      didResolver           : this.didResolver,
      messageStore          : this.messageStore,
      validationStateReader : this.validationStateReader,
      dataStore             : this.dataStore,
      resumableTaskManager  : this.resumableTaskManager,
      coreModules           : this._coreModules,
      eventLog              : this.eventLog,
    };

    this.methodHandlers = {
      [DwnInterfaceName.Messages + DwnMethodName.Read]      : new MessagesReadHandler(deps),
      [DwnInterfaceName.Messages + DwnMethodName.Query]     : new MessagesQueryHandler(deps),
      [DwnInterfaceName.Messages + DwnMethodName.Subscribe] : new MessagesSubscribeHandler(deps),
      [DwnInterfaceName.Modules + DwnMethodName.Configure]  : new ModulesConfigureHandler(deps),
      [DwnInterfaceName.Modules + DwnMethodName.Query]      : new ModulesQueryHandler(deps),
      [DwnInterfaceName.Records + DwnMethodName.Count]      : new RecordsCountHandler(deps),
      [DwnInterfaceName.Records + DwnMethodName.Delete]     : new RecordsDeleteHandler(deps),
      [DwnInterfaceName.Records + DwnMethodName.Query]      : new RecordsQueryHandler(deps),
      [DwnInterfaceName.Records + DwnMethodName.Read]       : new RecordsReadHandler(deps),
      [DwnInterfaceName.Records + DwnMethodName.Subscribe]  : new RecordsSubscribeHandler(deps),
      [DwnInterfaceName.Records + DwnMethodName.Write]      : new RecordsWriteHandler(deps),
    };
  }

  /**
   * Creates an instance of the DWN.
   */
  public static async create(config: DwnConfig): Promise<Dwn> {
    if (!config.didResolver) {
      config.didResolver = new UniversalResolver({
        didResolvers : [ DidDht, DidJwk, DidKey, DidWeb ],
        cache        : new DidResolverCacheMemory(),
      });
      config.ownsResolver = true;
    }
    config.tenantGate ??= new AllowAllTenantGate();

    const dwn = new Dwn(config);
    await dwn.open();
    return dwn;
  }

  /**
   * Initializes the DWN instance and opens the connection to it.
   */
  public async open(): Promise<void> {
    // Open the resolver's cache if the DWN owns it (created via defaults).
    // The base `DidResolver` interface in `@enbox/dids` doesn't declare
    // optional lifecycle hooks; cache-backed implementations expose them
    // structurally. Narrowly-typed probe (no `any`).
    const lifecycleResolver = this.didResolver as Partial<LifecycleResolver>;
    if (this.ownsResolver && typeof lifecycleResolver.open === 'function') {
      await lifecycleResolver.open();
    }

    await this.messageStore.open();
    await this.dataStore.open();
    await this.resumableTaskStore.open();
    await this.eventLog?.open();

    if (!this.skipResumeOnOpen) {
      await this.resumeTasks();
    }
  }

  /**
   * Resumes any pending resumable tasks and waits for them to complete.
   * Called automatically during `open()` unless `skipResumeOnOpen` is `true`,
   * and may be invoked explicitly by background workers in serverless deployments.
   * Overlapping calls on the same instance share the active recovery promise so
   * tasks are not double-claimed.
   */
  public async resumeTasks(): Promise<void> {
    if (this.activeResumeTasks !== undefined) {
      return this.activeResumeTasks;
    }

    const active = this.resumableTaskManager.resumeTasksAndWaitForCompletion().finally((): void => {
      if (this.activeResumeTasks === active) {
        this.activeResumeTasks = undefined;
      }
    });
    this.activeResumeTasks = active;
    return active;
  }

  public async close(): Promise<void> {
    await this.eventLog?.close();
    await this.messageStore.close();
    await this.dataStore.close();
    await this.resumableTaskStore.close();

    // Close the resolver's cache if the DWN owns it.
    const lifecycleResolver = this.didResolver as Partial<LifecycleResolver>;
    if (this.ownsResolver && typeof lifecycleResolver.close === 'function') {
      await lifecycleResolver.close();
    }
  }

  /**
   * The registry of core modules (hardcoded, immutable, always-installed).
   * Used by handlers and utilities that need to check whether a module URI
   * belongs to a core module or to dispatch lifecycle hooks.
   */
  public get coreModules(): CoreModuleRegistry {
    return this._coreModules;
  }

  /**
   * Returns the internal storage components for advanced operations that
   * cannot be expressed through the standard `processMessage()` pipeline.
   *
   * Callers are responsible for maintaining consistency across stores.
   */
  public get storage(): DwnStorage {
    return {
      dataStore    : this.dataStore,
      messageStore : this.messageStore,
      eventLog     : this.eventLog,
    };
  }

  /**
   * Processes the given DWN message and returns with a reply.
   * @param tenant The tenant DID to route the given message to.
   */
  public async processMessage(
    tenant: string, rawMessage: MessagesSubscribeMessage, options?: MessagesSubscribeMessageOptions): Promise<MessagesSubscribeReply>;
  public async processMessage(tenant: string, rawMessage: MessagesReadMessage): Promise<MessagesReadReply>;
  public async processMessage(tenant: string, rawMessage: MessagesQueryMessage): Promise<MessagesQueryReply>;
  public async processMessage(tenant: string, rawMessage: ModulesConfigureMessage): Promise<GenericMessageReply>;
  public async processMessage(tenant: string, rawMessage: ModulesQueryMessage): Promise<ModulesQueryReply>;
  public async processMessage(tenant: string, rawMessage: RecordsCountMessage): Promise<RecordsCountReply>;
  public async processMessage(tenant: string, rawMessage: RecordsDeleteMessage): Promise<GenericMessageReply>;
  public async processMessage(tenant: string, rawMessage: RecordsQueryMessage): Promise<RecordsQueryReply>;
  public async processMessage(
    tenant: string, rawMessage: RecordsSubscribeMessage, options: RecordsSubscribeMessageOptions): Promise<RecordsSubscribeReply>;
  public async processMessage(tenant: string, rawMessage: RecordsReadMessage): Promise<RecordsReadReply>;
  public async processMessage(tenant: string, rawMessage: RecordsWriteMessage, options?: RecordsWriteMessageOptions): Promise<GenericMessageReply>;
  public async processMessage(tenant: string, rawMessage: unknown, options?: MessageOptions): Promise<UnionMessageReply>;
  public async processMessage(tenant: string, rawMessage: GenericMessage, options: MessageOptions = {}): Promise<UnionMessageReply> {
    const errorMessageReply = await this.validateTenant(tenant) ?? await this.validateMessageIntegrity(rawMessage);
    if (errorMessageReply !== undefined) {
      return errorMessageReply;
    }

    const { dataStream, subscriptionHandler, subscriptionSignal } = options;

    const handlerKey = rawMessage.descriptor.interface + rawMessage.descriptor.method;
    const methodHandlerReply = await this.methodHandlers[handlerKey].handle({
      tenant,
      message: rawMessage,
      dataStream,
      subscriptionHandler,
      subscriptionSignal,
    });

    return methodHandlerReply;
  }

  /**
   * Applies a message obtained through replication and returns a structured
   * outcome instead of an HTTP-like handler status. Normal authoring still
   * uses `processMessage`; sync uses this entry point so missing local
   * dependencies can be fetched and retried without treating the replicated
   * message as permanently invalid. RecordsWrite handling applies the same
   * exact-message data-completion rule for authored and replicated delivery.
   */
  public async applyReplicatedMessage(
    tenant: string,
    rawMessage: GenericMessage,
    options: ReplicationApplyOptions = {},
  ): Promise<ReplicationApplyResult> {
    const tenantError = await this.validateTenant(tenant);
    if (tenantError !== undefined) {
      return { kind: 'Deferred', reason: 'tenant-inactive' };
    }

    const integrityError = await this.validateMessageIntegrity(rawMessage);
    if (integrityError !== undefined) {
      return { kind: 'Invalid', reason: integrityError.status.detail };
    }

    const messageAlreadyStored = await this.replicatedMessageAlreadyStored(tenant, rawMessage);
    const isRecordsWriteWithData = Records.isRecordsWrite(rawMessage) && options.dataStream !== undefined;
    const duplicateState = messageAlreadyStored &&
      (isRecordsWriteWithData || options.includeMaterializationConfirmation === true)
      ? await this.replicatedWriteState(
        tenant,
        rawMessage,
        options.includeMaterializationConfirmation === true,
      )
      : 'unconfirmed';
    if (options.includeMaterializationConfirmation === true && duplicateState === 'superseded-materialized') {
      await options.dataStream?.cancel().catch((): void => {});
      return { kind: 'Superseded', currentWriteMaterialized: true };
    }
    if (isRecordsWriteWithData && duplicateState === 'record-data-unavailable') {
      await options.dataStream?.cancel().catch((): void => {});
      return { kind: 'Deferred', reason: 'record-data-unavailable' };
    }
    if (isRecordsWriteWithData && duplicateState === 'storage-unavailable') {
      await options.dataStream?.cancel().catch((): void => {});
      return { kind: 'Deferred', reason: 'storage' };
    }
    const duplicateResult: Extract<ReplicationApplyResult, { kind: 'Duplicate' }> =
      duplicateState === 'materialized' &&
      (options.includeMaterializationConfirmation === true || isRecordsWriteWithData)
        ? { kind: 'Duplicate', materialized: true }
        : { kind: 'Duplicate' };
    if (messageAlreadyStored && (!isRecordsWriteWithData || duplicateResult.materialized === true)) {
      if (duplicateResult.materialized === true) {
        await options.dataStream?.cancel().catch((): void => {});
      }
      return duplicateResult;
    }

    const reply = await this.processMessage(tenant, rawMessage, options);
    // A stored RecordsWrite with newly supplied data deliberately enters the
    // handler. A concurrent completion can make its 409 a false negative for
    // the earlier confirmation, which is safe: this caller can retry later.
    if (messageAlreadyStored && reply.status.code === 409) {
      return duplicateResult;
    }
    let result = await this.storeReplicatedWriteBeatenByDelete(tenant, rawMessage, reply, options);
    if (result === undefined) {
      const resolvedGraph = await this.getReplicationApplyModuleGraph(tenant, rawMessage, reply);
      const missingAncestorRecordIds = await this.getReplicationApplyMissingAncestors(tenant, rawMessage, reply);
      const parentRecordPruned = await this.getReplicationApplyParentPruned(tenant, rawMessage, reply);
      result = replicationApplyResultFromReply(rawMessage, reply, {
        resolvedGraph,
        missingAncestorRecordIds,
        parentRecordPruned,
      });
    }
    const confirmedResult = await this.confirmMaterializedSupersession(
      tenant, rawMessage, result, options.includeMaterializationConfirmation,
    );
    if (confirmedResult.kind === 'Superseded') {
      await options.dataStream?.cancel().catch((): void => {});
    }
    return confirmedResult;
  }

  /** Enrich Superseded only after admission has independently proven that the input is obsolete. */
  private async confirmMaterializedSupersession(
    tenant: string,
    message: GenericMessage,
    result: ReplicationApplyResult,
    requested: boolean | undefined,
  ): Promise<ReplicationApplyResult> {
    if (requested !== true || result.kind !== 'Superseded' || !Records.isRecordsWrite(message)) {
      return result;
    }
    return await this.replicatedWriteState(tenant, message, true) === 'superseded-materialized'
      ? { kind: 'Superseded', currentWriteMaterialized: true }
      : result;
  }

  /** Inspect whether this or a superseding current RecordsWrite is queryable with data. */
  private async replicatedWriteState(
    tenant: string,
    message: GenericMessage,
    includeSupersedingWrite: boolean,
  ): Promise<ReplicatedWriteState> {
    if (!Records.isRecordsWrite(message)) {
      return 'unconfirmed';
    }

    try {
      const { messages } = await this.messageStore.query(tenant, [{
        interface         : DwnInterfaceName.Records,
        isLatestBaseState : true,
        recordId          : message.recordId,
      }], undefined, { limit: 2 });
      if (messages.length === 0) {
        return await RecordsWrite.isInitialWrite(message)
          ? 'unconfirmed'
          : 'record-data-unavailable';
      }
      if (messages.length !== 1 || !Records.isRecordsWrite(messages[0])) {
        return 'unconfirmed';
      }

      const current = messages[0] as RecordsQueryReplyEntry;
      const isExactWrite = await Message.getCid(current) === await Message.getCid(message);
      if (!isExactWrite && !includeSupersedingWrite) {
        return 'unconfirmed';
      }
      if (current.encodedData === undefined) {
        const data = await this.dataStore.get(tenant, current.recordId, current.descriptor.dataCid);
        if (data === undefined) {
          return isExactWrite ? 'record-data-unavailable' : 'unconfirmed';
        }
        await data.dataStream.cancel();
        if (data.dataSize !== current.descriptor.dataSize) {
          return isExactWrite ? 'record-data-unavailable' : 'unconfirmed';
        }
      }

      return isExactWrite ? 'materialized' : 'superseded-materialized';
    } catch {
      return 'storage-unavailable';
    }
  }

  /**
   * Determines whether a parent-missing reply is terminal because the referenced parent record is
   * pruned locally. This lets the receiver classify the generic on-wire missing-parent error
   * as `Invalid` without the reply itself revealing that a tombstone exists.
   */
  private async getReplicationApplyParentPruned(
    tenant: string,
    message: GenericMessage,
    reply: { status: { detail?: string } },
  ): Promise<boolean> {
    try {
      return await parentRecordPrunedFromReply(tenant, message, reply, this.validationStateReader);
    } catch {
      return false;
    }
  }

  /**
   * Computes the layer-batched missing-ancestor set for a replicated message that failed on a
   * missing ancestor (immediate parent or record-chain construction), so the resulting
   * `Incomplete` names every locally-absent ancestor at once. Returns `undefined`
   * (single-ancestor emission) when the set cannot be computed.
   */
  private async getReplicationApplyMissingAncestors(
    tenant: string,
    message: GenericMessage,
    reply: { status: { detail?: string } },
  ): Promise<string[] | undefined> {
    try {
      return await missingAncestorRecordIdsFromReply(tenant, message, reply, this.validationStateReader);
    } catch {
      return undefined;
    }
  }

  private async storeReplicatedWriteBeatenByDelete(
    tenant: string,
    message: GenericMessage,
    reply: { status: { detail?: string } },
    options: ReplicationApplyOptions,
  ): Promise<ReplicationApplyResult | undefined> {
    const detail = reply.status.detail ?? '';
    if (!detail.startsWith(`${DwnErrorCode.RecordsWriteNotAllowedAfterDelete}:`) || !Records.isRecordsWrite(message)) {
      return undefined;
    }

    const query = {
      interface : DwnInterfaceName.Records,
      recordId  : message.recordId,
    };
    const { messages: existingMessages } = await this.messageStore.query(tenant, [query]);
    const initialWrite = await RecordsWrite.getInitialWrite(existingMessages);
    const existingDelete = await Records.getNewestRecordsDelete(existingMessages);
    if (existingDelete === undefined) {
      return undefined;
    }

    const validationReply = await this.validateReplicatedWriteBeatenByDelete(tenant, message, existingMessages, options);
    if (validationReply !== undefined) {
      return replicationApplyResultFromReply(message, validationReply);
    }

    const recordsWrite = await RecordsWrite.parse(message);
    const storedWriteMessage: RecordsWriteMessage & { encodedData?: string } = { ...message };
    delete storedWriteMessage.encodedData;
    const recordsWriteIndexes = await recordsWrite.constructIndexes(false);
    await this.messageStore.put(tenant, storedWriteMessage, recordsWriteIndexes);

    const recordsDelete = await RecordsDelete.parse(existingDelete);
    const visibilitySourceWrite = await Records.getNewestRecordsWrite([...existingMessages, storedWriteMessage]) ?? initialWrite;
    const recordsDeleteIndexes = recordsDelete.constructIndexes(initialWrite, visibilitySourceWrite);
    const recordsDeleteCid = await Message.getCid(existingDelete);
    await this.messageStore.updateIndexes(tenant, recordsDeleteCid, recordsDeleteIndexes);

    return { kind: 'Superseded' };
  }

  private async validateReplicatedWriteBeatenByDelete(
    tenant: string,
    message: RecordsWriteMessage,
    existingMessages: GenericMessage[],
    options: ReplicationApplyOptions,
  ): Promise<GenericMessageReply | undefined> {
    try {
      await this.validateReplicatedWriteBeatenByDeleteOrThrow(tenant, message, existingMessages, options);
      return undefined;
    } catch (error) {
      const statusCode = error instanceof DwnError
        ? this._coreModules.mapErrorToStatusCode(error.code) ?? 400
        : 400;
      return messageReplyFromError(error, statusCode);
    }
  }

  private async validateReplicatedWriteBeatenByDeleteOrThrow(
    tenant: string,
    message: RecordsWriteMessage,
    existingMessages: GenericMessage[],
    options: ReplicationApplyOptions,
  ): Promise<void> {
    const coreModule = message.descriptor.module === undefined
      ? undefined
      : this._coreModules.get(message.descriptor.module);

    if (coreModule?.preProcessWrite !== undefined) {
      await coreModule.preProcessWrite(tenant, message, this.validationStateReader);
    }

    if (options.dataStream !== undefined) {
      await Dwn.validateReplicatedWriteBeatenByDeleteDataStream(message, options.dataStream, coreModule);
      return;
    }

    if (await RecordsWrite.isInitialWrite(message)) {
      return;
    }

    await this.validateReplicatedWriteBeatenByDeleteExistingData(tenant, message, existingMessages);
  }

  private static async validateReplicatedWriteBeatenByDeleteDataStream(
    message: RecordsWriteMessage,
    dataStream: ReadableStream<Uint8Array>,
    coreModule: CoreModule | undefined,
  ): Promise<void> {
    if (message.descriptor.dataSize <= DwnConstant.maxDataSizeAllowedToBeEncoded) {
      const dataBytes = await DataStream.toBytes(dataStream);
      const dataCid = await Cid.computeDagPbCidFromBytes(dataBytes);
      RecordsWrite.validateDataIntegrity(message.descriptor.dataCid, message.descriptor.dataSize, dataCid, dataBytes.length);

      if (coreModule?.validateRecord !== undefined) {
        await coreModule.validateRecord(message, dataBytes);
      }

      return;
    }

    const [dataCidStream, dataSizeStream] = DataStream.duplicateDataStream(dataStream, 2);
    const [dataCid, dataSize] = await Promise.all([
      Cid.computeDagPbCidFromStream(dataCidStream),
      Dwn.getDataStreamByteLength(dataSizeStream),
    ]);
    RecordsWrite.validateDataIntegrity(message.descriptor.dataCid, message.descriptor.dataSize, dataCid, dataSize);
  }

  private async validateReplicatedWriteBeatenByDeleteExistingData(
    tenant: string,
    message: RecordsWriteMessage,
    existingMessages: GenericMessage[],
  ): Promise<void> {
    const newestExistingWrite = await Records.getNewestRecordsWrite(existingMessages);
    if (newestExistingWrite === undefined) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteGetInitialWriteNotFound,
        `initial write is missing for record ${message.recordId}`
      );
    }

    const { dataCid, dataSize } = message.descriptor;
    RecordsWrite.validateDataIntegrity(dataCid, dataSize, newestExistingWrite.descriptor.dataCid, newestExistingWrite.descriptor.dataSize);

    if (dataSize <= DwnConstant.maxDataSizeAllowedToBeEncoded) {
      const newestExistingWriteWithData = newestExistingWrite as RecordsQueryReplyEntry;
      if (newestExistingWriteWithData.encodedData === undefined) {
        throw new DwnError(
          DwnErrorCode.RecordsWriteMissingEncodedDataInPrevious,
          `No dataStream was provided and unable to get data from previous message`
        );
      }

      return;
    }

    const priorDataExists = await this.validationStateReader.hasStoredData(tenant, newestExistingWrite.recordId, dataCid);
    if (!priorDataExists) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteMissingDataInPrevious,
        `No dataStream was provided and unable to get data from previous message`
      );
    }
  }

  private static async getDataStreamByteLength(dataStream: ReadableStream<Uint8Array>): Promise<number> {
    let byteLength = 0;
    for await (const chunk of DataStream.asAsyncIterable(dataStream)) {
      byteLength += chunk.length;
    }

    return byteLength;
  }

  private async getReplicationApplyModuleGraph(
    tenant: string,
    message: GenericMessage,
    reply: { status: { detail?: string } },
  ): Promise<ResolvedModuleGraph | undefined> {
    const detail = reply.status.detail ?? '';
    const graphRelevantErrors = [
      DwnErrorCode.ModuleAuthorizationMatchingRoleRecordNotFound,
      DwnErrorCode.ModuleAuthorizationParentRecordNotFound,
      DwnErrorCode.ModuleAuthorizationParentNotFoundConstructingRecordChain,
      DwnErrorCode.ModuleAuthorizationEncryptionRoleAudienceMissing,
    ];
    if (!graphRelevantErrors.some(code => detail.startsWith(`${code}:`))) {
      return undefined;
    }

    const lookup = Dwn.getReplicationApplyModuleDefinitionLookup(message);
    if (lookup === undefined) {
      return undefined;
    }

    try {
      return await loadModuleGraph(tenant, lookup.module, this.validationStateReader, lookup.messageTimestamp);
    } catch {
      return undefined;
    }
  }

  private static getReplicationApplyModuleDefinitionLookup(
    message: GenericMessage,
  ): ReplicationApplyModuleDefinitionLookup | undefined {
    if (Dwn.isRecordsWriteMessage(message)) {
      const taggedModule = Dwn.getEncryptionRecordTaggedModule(message);
      if (taggedModule !== undefined) {
        return {
          module           : taggedModule,
          messageTimestamp : message.descriptor.messageTimestamp,
        };
      }

      return {
        module           : message.descriptor.module,
        messageTimestamp : message.descriptor.messageTimestamp,
      };
    }

    const module = Dwn.getMessageModuleForReplicationApply(message);
    return module === undefined ? undefined : { module };
  }

  private static getEncryptionRecordTaggedModule(message: RecordsWriteMessage): string | undefined {
    if (message.descriptor.module !== EncryptionModule.uri) {
      return undefined;
    }

    const module = message.descriptor.tags?.module;
    return typeof module === 'string' ? module : undefined;
  }

  private static getMessageModuleForReplicationApply(message: GenericMessage): string | undefined {
    const descriptor = message.descriptor as { module?: unknown; filter?: { module?: unknown } };
    if (typeof descriptor.module === 'string') {
      return descriptor.module;
    }
    if (typeof descriptor.filter?.module === 'string') {
      return descriptor.filter.module;
    }
  }

  private static isRecordsWriteMessage(message: GenericMessage): message is RecordsWriteMessage {
    return message.descriptor.interface === DwnInterfaceName.Records &&
      message.descriptor.method === DwnMethodName.Write;
  }

  private async replicatedMessageAlreadyStored(tenant: string, message: GenericMessage): Promise<boolean> {
    const incomingCid = await Message.getCid(message);
    return (await this.messageStore.get(tenant, incomingCid)) !== undefined;
  }

  /**
   * Checks tenant gate to see if tenant is allowed.
   * @param tenant The tenant DID to route the given message to.
   * @returns GenericMessageReply if the message has an integrity error, otherwise undefined.
   */
  public async validateTenant(tenant: string): Promise<GenericMessageReply | undefined> {
    const result = await this.tenantGate.isActiveTenant(tenant);
    if (!result.isActiveTenant) {
      const detail = result.detail ?? `DID ${tenant} is not an active tenant.`;
      return {
        status: { code: 401, detail }
      };
    }
  }

  /**
   * Validates structure of DWN message
   * @param tenant The tenant DID to route the given message to.
   * @param dwnMessageInterface The interface of DWN message.
   * @param dwnMessageMethod The interface of DWN message.

   * @returns GenericMessageReply if the message has an integrity error, otherwise undefined.
   */
  public async validateMessageIntegrity(
    rawMessage: any,
  ): Promise<GenericMessageReply | undefined> {
    // Verify interface and method
    const dwnInterface = rawMessage?.descriptor?.interface;
    const dwnMethod = rawMessage?.descriptor?.method;

    if (dwnInterface === undefined || dwnMethod === undefined) {
      return {
        status: { code: 400, detail: `Both interface and method must be present, interface: ${dwnInterface}, method: ${dwnMethod}` }
      };
    }

    // validate message structure
    try {
      // consider to push this down to individual handlers
      Message.validateJsonSchema(rawMessage);
    } catch (error) {
      return messageReplyFromError(error, 400);
    }
  }
};

/**
 *  MessageOptions that are used when processing a message.
 */
export interface MessageOptions {
  dataStream?: ReadableStream<Uint8Array>;
  subscriptionHandler?: SubscriptionListener;
  /** Local lifetime for subscription setup and delivery; never serialized into a DWN message. */
  subscriptionSignal?: AbortSignal;
};

/**
 * DWN configuration.
 */
export type DwnConfig = {
  didResolver?: DidResolver;
  tenantGate?: TenantGate;

  /**
   * Internal flag indicating the DWN created and owns the resolver's lifecycle.
   * When true, the DWN will call open()/close() on the resolver during its own lifecycle.
   * Set automatically by `Dwn.create()` when it creates a default resolver.
   * @internal
   */
  ownsResolver?: boolean;

  /**
   * Persistent event log with cursor-based reads and in-process subscriptions.
   * Optional — if not provided, subscriptions will not be supported.
   */
  eventLog?: EventLog;

  /**
   * When `true`, `open()` does not automatically run `resumeTasks()`.
   * Useful for short-lived serverless HTTP workers that delegate task recovery
   * to a dedicated always-on background worker calling `dwn.resumeTasks()`.
   * Defaults to `false`.
   */
  skipResumeOnOpen?: boolean;

  /**
   * Instrumentation seam: wraps the internally constructed `ValidationStateReader` before it is
   * handed to the handlers (e.g. with a `RecordingValidationStateReader`). Used by the
   * replay-basis closure tests and harnesses to record every validation-time state read.
   */
  instrumentValidationStateReader?: (validationStateReader: ValidationStateReader) => ValidationStateReader;

  messageStore: MessageStore;
  dataStore: DataStore;
  resumableTaskStore: ResumableTaskStore;
};
