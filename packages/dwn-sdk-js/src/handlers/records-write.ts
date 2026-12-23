import type { CoreModule } from '../core/core-module.js';
import type { DataStorePutResult } from '../types/data-store.js';
import type { ModuleRuleSet } from '../types/modules-types.js';
import type { ProgressToken } from '../types/subscriptions.js';
import type { GenericMessage, GenericMessageReply } from '../types/message-types.js';
import type { HandlerDependencies, MethodHandler } from '../types/method-handler.js';
import type { RecordsQueryReplyEntry, RecordsWriteMessage } from '../types/records-types.js';

import { authenticate } from '../core/auth.js';
import { canonicalJsonStringify } from '@enbox/common';
import { Cid } from '../utils/cid.js';
import { DataStream } from '../utils/data-stream.js';
import { DwnConstant } from '../core/dwn-constant.js';
import { Encoder } from '../utils/encoder.js';
import { EncryptionControl } from '../core/encryption-control.js';
import { Message } from '../core/message.js';
import { messageReplyFromError } from '../core/message-reply.js';
import { ModuleAuthorization } from '../core/module-authorization.js';
import { Records } from '../utils/records.js';
import { RecordsGrantAuthorization } from '../core/records-grant-authorization.js';
import { RecordsWrite } from '../interfaces/records-write.js';
import { ResumableTaskName } from '../core/resumable-task-manager.js';
import { StorageController } from '../store/storage-controller.js';
import { DwnError, DwnErrorCode } from '../core/dwn-error.js';
import { DwnInterfaceName, DwnMethodName } from '../enums/dwn-interface-method.js';

type HandlerArgs = { tenant: string, message: RecordsWriteMessage, dataStream?: ReadableStream<Uint8Array> };

const MAX_LATEST_STATE_COMMIT_RETRIES = 16;

export class RecordsWriteHandler implements MethodHandler {

  constructor(private readonly deps: HandlerDependencies) { }

  public async handle({
    tenant,
    message,
    dataStream,
  }: HandlerArgs): Promise<GenericMessageReply> {
    let recordsWrite: RecordsWrite;
    try {
      recordsWrite = await RecordsWrite.parse(message);
    } catch (e) {
      return messageReplyFromError(e, 400);
    }

    // get existing messages matching the `recordId`
    const query = {
      interface : DwnInterfaceName.Records,
      recordId  : message.recordId
    };
    const { messages: existingMessages } = await this.deps.messageStore.query(tenant, [ query ]);

    const incomingCid = await Message.getCid(message);
    const existingMessage = await this.findMessageByCid(existingMessages, incomingCid);
    if (existingMessage !== undefined) {
      return this.handleExistingRecordsWrite({
        dataStream,
        existingMessage,
        recordHasAdvanced: existingMessages.length > 1,
        incomingCid,
        recordsWrite,
        tenant,
      });
    }

    const newMessageIsInitialWrite = await recordsWrite.isInitialWrite();

    let initialWrite: RecordsWriteMessage | undefined;
    try {
      initialWrite = await this.getInitialWrite(existingMessages, newMessageIsInitialWrite);
    } catch (e) {
      return messageReplyFromError(e, 400);
    }

    let moduleRuleSet: ModuleRuleSet;
    try {
      moduleRuleSet = await ModuleAuthorization.validateReferentialIntegrity(
        tenant,
        recordsWrite,
        this.deps.validationStateReader,
      );
    } catch (e) {
      return messageReplyFromError(e, 400);
    }

    // authentication & authorization
    try {
      await authenticate(message.authorization, this.deps.didResolver, message.attestation);
      await this.authorizeRecordsWrite(tenant, recordsWrite, moduleRuleSet);
    } catch (e) {
      return messageReplyFromError(e, 401);
    }

    const immutablePropertyReply = this.verifyImmutablePropertiesReply(initialWrite, message);
    if (immutablePropertyReply !== undefined) {
      return immutablePropertyReply;
    }

    // Squash backstop: if the module path has $squash: true, reject any write whose
    // messageTimestamp is <= the most recent squash record at the same path and parent context.
    // The squash record acts as a temporal floor — no record older than the latest squash can exist.
    try {
      await this.enforceSquashBackstop(tenant, message, moduleRuleSet);
    } catch (e) {
      return messageReplyFromError(e, 409);
    }

    const newestExistingMessage = await Message.getNewestMessage(existingMessages);

    const incomingMessageIsNewest =
      newestExistingMessage === undefined || await Message.isNewer(message, newestExistingMessage);
    if (!incomingMessageIsNewest) {
      // existing message is the same age or newer than the incoming message
      return {
        status: { code: 409, detail: 'Conflict' }
      };
    }

    // Look up the core module (if any) for the incoming message so that lifecycle hooks
    // can be dispatched generically rather than checking for specific module URIs.
    const coreModule = this.getCoreModuleForWrite(message);
    let commitResult: { status: 'committed' | 'completed'; position?: ProgressToken } | { status: 'conflict' };

    try {
      commitResult = await this.commitRecordsWrite({
        coreModule,
        dataStream,
        existingMessages,
        incomingCid,
        message,
        newestExistingMessage,
        newMessageIsInitialWrite,
        recordsWrite,
        tenant,
      });
    } catch (error) {
      return this.mapCommitWriteErrorToReply(error);
    }

    if (commitResult.status === 'conflict') {
      return {
        status: { code: 409, detail: 'Conflict' }
      };
    }

    if (commitResult.status === 'completed') {
      return {
        status   : { code: 202, detail: 'Accepted' },
        position : commitResult.position,
      };
    }

    const messageReply = {
      // In order to discern between something that was accepted as a queryable write and something that was accepted
      // as an initial state we use separate response codes. See https://github.com/enboxorg/enbox/issues/695
      // for more details.
      status: (newMessageIsInitialWrite && dataStream === undefined) ?
        { code: 204, detail: 'No Content' } :
        { code: 202, detail: 'Accepted' },
      position: commitResult.position,
    };

    await this.runPostCommitHooks(tenant, message, recordsWrite, coreModule);

    return messageReply;
  };

  private async runPostCommitHooks(
    tenant: string,
    message: RecordsWriteMessage,
    recordsWrite: RecordsWrite,
    coreModule: CoreModule | undefined,
  ): Promise<void> {
    // Squash processing: if the incoming write is a squash, delete all older sibling records
    // at the same module path and parent context. Uses the resumable task system for crash safety.
    if (message.descriptor.squash === true) {
      await this.deps.resumableTaskManager!.run({
        name : ResumableTaskName.RecordsSquash,
        data : { tenant, message }
      });
    }

    // Dispatch post-processing hooks to the core module, if applicable.
    // This allows core modules to perform cascading side effects after a successful write
    // (e.g. deleting messages authorized by a revoked grant).
    if (coreModule?.postProcessWrite !== undefined) {
      await coreModule.postProcessWrite(tenant, recordsWrite, {
        messageStore : this.deps.messageStore,
        dataStore    : this.deps.dataStore!,
      });
    }
  }

  /** Handles an exact message replay without repeating mutable admission checks or lifecycle hooks. */
  private async handleExistingRecordsWrite(input: {
    tenant: string;
    recordsWrite: RecordsWrite;
    existingMessage: GenericMessage;
    recordHasAdvanced: boolean;
    incomingCid: string;
    dataStream?: ReadableStream<Uint8Array>;
  }): Promise<GenericMessageReply> {
    const { tenant, recordsWrite, existingMessage, recordHasAdvanced, incomingCid, dataStream } = input;
    // Only a sole, dataless initial write can be completed in place.
    if (
      dataStream === undefined ||
      !Records.isRecordsWrite(existingMessage) ||
      !await RecordsWrite.isInitialWrite(existingMessage) ||
      recordHasAdvanced ||
      await this.hasStoredData(tenant, existingMessage)
    ) {
      await dataStream?.cancel().catch((): void => {});
      return { status: { code: 409, detail: 'Conflict' } };
    }

    let ownsExternalDataRef = false;
    try {
      const completedMessage = await this.processMessageWithDataStream(tenant, recordsWrite.message, dataStream, incomingCid);
      ownsExternalDataRef = recordsWrite.message.descriptor.dataSize > DwnConstant.maxDataSizeAllowedToBeEncoded;
      const indexes = await recordsWrite.constructIndexes(true);
      const result = await this.deps.messageStore.completeData(
        tenant,
        incomingCid,
        indexes,
        completedMessage.encodedData,
      );
      if (result.status !== 'completed') {
        if (ownsExternalDataRef && result.status === 'superseded') {
          await this.releaseUncommittedExternalData(tenant, recordsWrite.message, incomingCid);
        }
        return { status: { code: 409, detail: 'Conflict' } };
      }

      return {
        status   : { code: 202, detail: 'Accepted' },
        position : result.position,
      };
    } catch (error: unknown) {
      if (ownsExternalDataRef) {
        await this.releaseUncommittedExternalData(tenant, recordsWrite.message, incomingCid);
      }
      if (error instanceof DwnError && error.code === DwnErrorCode.MessageStoreCompleteDataInvalidTarget) {
        return { status: { code: 409, detail: 'Conflict' } };
      }
      return this.mapCommitWriteErrorToReply(error);
    }
  }

  private async hasStoredData(tenant: string, message: RecordsWriteMessage): Promise<boolean> {
    if ((message as RecordsQueryReplyEntry).encodedData !== undefined) {
      return true;
    }
    return this.deps.validationStateReader.hasStoredData(
      tenant,
      message.recordId,
      message.descriptor.dataCid,
    );
  }

  /**
   * Verifies that immutable properties are unchanged relative to the `initialWrite`, returning a
   * 400 reply if verification fails. Returns `undefined` (skipping verification) when there is no
   * `initialWrite` to compare against, i.e. the incoming message is itself the initial write.
   */
  private verifyImmutablePropertiesReply(
    initialWrite: RecordsWriteMessage | undefined,
    message: RecordsWriteMessage,
  ): GenericMessageReply | undefined {
    if (initialWrite === undefined) {
      return undefined;
    }

    try {
      this.verifyImmutableProperties(initialWrite, message);
      return undefined;
    } catch (e) {
      return messageReplyFromError(e, 400);
    }
  }

  /**
   * Looks up the core module (if any) for the incoming message so that lifecycle hooks
   * can be dispatched generically rather than checking for specific module URIs.
   */
  private getCoreModuleForWrite(message: RecordsWriteMessage): CoreModule | undefined {
    if (message.descriptor.module === undefined) {
      return undefined;
    }

    return this.deps.coreModules?.get(message.descriptor.module);
  }

  /**
   * Runs the pre-processing hooks, resolves whether the write is queryable (`isLatestBaseState`),
   * and commits the new message and its indexes as the latest state transition for the record.
   *
   * Consumes `dataStream` at most once. If another concurrent write or delete changes the record's
   * stored messages before commit, `commitLatestState` throws `MessageStoreLatestStateConflict`
   * and this method re-queries and re-evaluates DWN ordering under a bounded retry loop.
   */
  private async commitRecordsWrite(input: {
    coreModule: CoreModule | undefined;
    dataStream?: ReadableStream<Uint8Array>;
    existingMessages: GenericMessage[];
    incomingCid: string;
    message: RecordsWriteMessage;
    newestExistingMessage: GenericMessage | undefined;
    newMessageIsInitialWrite: boolean;
    recordsWrite: RecordsWrite;
    tenant: string;
  }): Promise<{ status: 'committed' | 'completed'; position?: ProgressToken } | { status: 'conflict' }> {
    const { coreModule, dataStream, incomingCid, message, newMessageIsInitialWrite, recordsWrite, tenant } = input;

    this.assertNotWritingAfterDelete(input.newestExistingMessage);
    await this.runWritePreProcessHooks(tenant, message, coreModule, dataStream);

    // Consume `dataStream` once before the optimistic-concurrency retry loop so retries never
    // attempt to re-read an already-locked or drained stream.
    let preparedMessageWithData: RecordsQueryReplyEntry | undefined;
    const ownership = { ownsExternalDataRef: false };
    if (dataStream !== undefined) {
      preparedMessageWithData = await this.processMessageWithDataStream(tenant, message, dataStream, incomingCid);
      ownership.ownsExternalDataRef = message.descriptor.dataSize > DwnConstant.maxDataSizeAllowedToBeEncoded;
    }

    try {
      return await this.executeCommitRetryLoop({
        tenant,
        message,
        incomingCid,
        newMessageIsInitialWrite,
        recordsWrite,
        preparedMessageWithData,
        initialExistingMessages : input.existingMessages,
        initialNewestMessage    : input.newestExistingMessage,
        ownership,
      });
    } finally {
      if (ownership.ownsExternalDataRef) {
        await this.releaseUncommittedExternalData(tenant, message, incomingCid);
      }
    }
  }

  private async executeCommitRetryLoop(input: {
    tenant: string;
    message: RecordsWriteMessage;
    incomingCid: string;
    newMessageIsInitialWrite: boolean;
    recordsWrite: RecordsWrite;
    preparedMessageWithData: RecordsQueryReplyEntry | undefined;
    initialExistingMessages: GenericMessage[];
    initialNewestMessage: GenericMessage | undefined;
    ownership: { ownsExternalDataRef: boolean };
  }): Promise<{ status: 'committed' | 'completed'; position?: ProgressToken } | { status: 'conflict' }> {
    const { tenant, message, incomingCid, newMessageIsInitialWrite, recordsWrite, preparedMessageWithData, ownership } = input;
    let currentExistingMessages = input.initialExistingMessages;
    let currentNewestMessage = input.initialNewestMessage;

    for (let attempt = 0; ; attempt += 1) {
      if (attempt > 0) {
        const refreshed = await this.refreshStateForWriteRetry({
          tenant,
          message,
          incomingCid,
          newMessageIsInitialWrite,
          recordsWrite,
          preparedMessageWithData,
        });
        if (refreshed.action !== 'retry') {
          if (refreshed.preserveOwnerRef) {
            ownership.ownsExternalDataRef = false;
          }
          return refreshed.result;
        }
        currentExistingMessages = refreshed.existingMessages;
        currentNewestMessage = refreshed.newestExistingMessage;
      }

      const committed = await this.tryCommitWriteAttempt({
        tenant,
        message,
        incomingCid,
        newMessageIsInitialWrite,
        recordsWrite,
        preparedMessageWithData,
        currentExistingMessages,
        currentNewestMessage,
        ownership,
        attempt,
      });
      if (committed !== undefined) {
        return committed;
      }
    }
  }

  private async tryCommitWriteAttempt(input: {
    tenant: string;
    message: RecordsWriteMessage;
    incomingCid: string;
    newMessageIsInitialWrite: boolean;
    recordsWrite: RecordsWrite;
    preparedMessageWithData: RecordsQueryReplyEntry | undefined;
    currentExistingMessages: GenericMessage[];
    currentNewestMessage: GenericMessage | undefined;
    ownership: { ownsExternalDataRef: boolean };
    attempt: number;
  }): Promise<{ status: 'committed'; position?: ProgressToken } | undefined> {
    const {
      tenant, message, incomingCid, newMessageIsInitialWrite, recordsWrite,
      preparedMessageWithData, currentExistingMessages, currentNewestMessage, ownership, attempt,
    } = input;

    const { messageToCommit, isLatestBaseState, associatedExternalRef } = await this.resolveCommitPayload({
      tenant,
      message,
      incomingCid,
      newMessageIsInitialWrite,
      preparedMessageWithData,
      newestExistingMessage: currentNewestMessage,
    });
    if (associatedExternalRef) {
      ownership.ownsExternalDataRef = true;
    }
    const indexes = await recordsWrite.constructIndexes(isLatestBaseState);

    try {
      const putResult = await StorageController.commitLatestStateTransition(
        tenant,
        currentExistingMessages,
        { message: messageToCommit, indexes },
        [],
        this.deps.messageStore,
        this.deps.dataStore!,
      );
      ownership.ownsExternalDataRef = false;
      return { status: 'committed', position: putResult.position };
    } catch (error: unknown) {
      if (!this.shouldRetryLatestStateConflict(error, attempt)) {
        throw error;
      }
      return undefined;
    }
  }

  private assertNotWritingAfterDelete(newestExistingMessage: GenericMessage | undefined): void {
    if (newestExistingMessage?.descriptor.method === DwnMethodName.Delete) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteNotAllowedAfterDelete,
        'RecordsWrite is not allowed after a RecordsDelete.'
      );
    }
  }

  private async runWritePreProcessHooks(
    tenant: string,
    message: RecordsWriteMessage,
    coreModule: CoreModule | undefined,
    dataStream?: ReadableStream<Uint8Array>,
  ): Promise<void> {
    if (coreModule?.preProcessWrite !== undefined) {
      await coreModule.preProcessWrite(tenant, message, this.deps.validationStateReader);
    }
    if (EncryptionControl.isControlMessage(message)) {
      await EncryptionControl.preProcessWrite(tenant, message, this.deps.validationStateReader);
      if (dataStream === undefined) {
        throw new DwnError(
          DwnErrorCode.EncryptionControlValidateUnexpectedRecord,
          'encryption control records require data.'
        );
      }
    }
  }

  private async refreshStateForWriteRetry(input: {
    tenant: string;
    message: RecordsWriteMessage;
    incomingCid: string;
    newMessageIsInitialWrite: boolean;
    recordsWrite: RecordsWrite;
    preparedMessageWithData: RecordsQueryReplyEntry | undefined;
  }): Promise<
    | { action: 'retry'; existingMessages: GenericMessage[]; newestExistingMessage: GenericMessage | undefined }
    | { action: 'done'; result: { status: 'completed'; position?: ProgressToken } | { status: 'conflict' }; preserveOwnerRef: boolean }
  > {
    const { tenant, message, incomingCid, newMessageIsInitialWrite, recordsWrite, preparedMessageWithData } = input;
    const { messages: existingMessages } = await this.deps.messageStore.query(tenant, [{
      interface : DwnInterfaceName.Records,
      recordId  : message.recordId,
    }]);

    const matchedExisting = await this.findMessageByCid(existingMessages, incomingCid);
    if (matchedExisting !== undefined) {
      const completed = await this.tryCompleteMatchedInitialWrite({
        tenant,
        incomingCid,
        recordsWrite,
        matchedExisting,
        existingMessages,
        preparedMessageWithData,
      });
      return { action: 'done', result: completed.result, preserveOwnerRef: completed.preserveOwnerRef };
    }

    const refreshedInitialWrite = await this.getInitialWrite(existingMessages, newMessageIsInitialWrite);
    if (refreshedInitialWrite !== undefined) {
      this.verifyImmutableProperties(refreshedInitialWrite, message);
    }

    const newestExistingMessage = await Message.getNewestMessage(existingMessages);
    this.assertNotWritingAfterDelete(newestExistingMessage);

    const stillNewest = newestExistingMessage === undefined || await Message.isNewer(message, newestExistingMessage);
    if (!stillNewest) {
      return { action: 'done', result: { status: 'conflict' }, preserveOwnerRef: false };
    }

    return { action: 'retry', existingMessages, newestExistingMessage };
  }

  private async findMessageByCid(messages: GenericMessage[], targetCid: string): Promise<GenericMessage | undefined> {
    for (const existing of messages) {
      if (await Message.getCid(existing) === targetCid) {
        return existing;
      }
    }
    return undefined;
  }

  private async tryCompleteMatchedInitialWrite(input: {
    tenant: string;
    incomingCid: string;
    recordsWrite: RecordsWrite;
    matchedExisting: GenericMessage;
    existingMessages: GenericMessage[];
    preparedMessageWithData: RecordsQueryReplyEntry | undefined;
  }): Promise<{ result: { status: 'completed'; position?: ProgressToken } | { status: 'conflict' }; preserveOwnerRef: boolean }> {
    const { tenant, incomingCid, recordsWrite, matchedExisting, existingMessages, preparedMessageWithData } = input;
    if (
      preparedMessageWithData === undefined ||
      existingMessages.length !== 1 ||
      !Records.isRecordsWrite(matchedExisting) ||
      !await RecordsWrite.isInitialWrite(matchedExisting)
    ) {
      const newest = await Message.getNewestMessage(existingMessages);
      const preserveOwnerRef = newest !== undefined && await Message.getCid(newest) === incomingCid;
      return { result: { status: 'conflict' }, preserveOwnerRef };
    }

    // Do NOT gate on `dataStore.get()` here: this write has already uploaded its own data
    // before the retry loop, so `messageStore.completeData()` is the atomic source of truth for
    // whether the sole initial write is still an uncompleted ancestry-only row (`isLatestBaseState = false`).
    const completionIndexes = await recordsWrite.constructIndexes(true);
    try {
      const completionResult = await this.deps.messageStore.completeData(
        tenant,
        incomingCid,
        completionIndexes,
        preparedMessageWithData.encodedData,
      );
      if (completionResult.status === 'completed') {
        return {
          result           : { status: 'completed', position: completionResult.position },
          preserveOwnerRef : true,
        };
      }
      return {
        result           : { status: 'conflict' },
        preserveOwnerRef : completionResult.status === 'duplicate',
      };
    } catch (error: unknown) {
      if (error instanceof DwnError && error.code === DwnErrorCode.MessageStoreCompleteDataInvalidTarget) {
        return { result: { status: 'conflict' }, preserveOwnerRef: false };
      }
      throw error;
    }
  }

  private async resolveCommitPayload(input: {
    tenant: string;
    message: RecordsWriteMessage;
    incomingCid: string;
    newMessageIsInitialWrite: boolean;
    preparedMessageWithData: RecordsQueryReplyEntry | undefined;
    newestExistingMessage: GenericMessage | undefined;
  }): Promise<{ messageToCommit: RecordsQueryReplyEntry; isLatestBaseState: boolean; associatedExternalRef: boolean }> {
    const { tenant, message, incomingCid, newMessageIsInitialWrite, preparedMessageWithData, newestExistingMessage } = input;
    if (!newMessageIsInitialWrite && newestExistingMessage !== undefined && Records.isRecordsWrite(newestExistingMessage)) {
      this.verifyEncryptedMetadataUpdateInvariant(
        message,
        newestExistingMessage,
        preparedMessageWithData === undefined,
      );
    }

    if (preparedMessageWithData !== undefined) {
      return { messageToCommit: preparedMessageWithData, isLatestBaseState: true, associatedExternalRef: false };
    }

    if (!newMessageIsInitialWrite) {
      const messageToCommit = await this.processMessageWithoutDataStream(
        tenant, message, newestExistingMessage as RecordsQueryReplyEntry, incomingCid
      );
      const associatedExternalRef = message.descriptor.dataSize > DwnConstant.maxDataSizeAllowedToBeEncoded;
      return { messageToCommit, isLatestBaseState: true, associatedExternalRef };
    }

    // Initial write without data is stored as non-latest ancestry state (`isLatestBaseState = false`).
    return { messageToCommit: message as RecordsQueryReplyEntry, isLatestBaseState: false, associatedExternalRef: false };
  }

  /**
   * Enforces that metadata-only updates to an encrypted record (where ciphertext is unchanged)
   * keep `algorithm`, `initializationVector`, `keyEncryption`, and `publicAudience` deeply equal
   * to the newest existing write. Only `disclosedCek` (and `disclosedAudienceKey` together with
   * it on a `$publicAudience` root) may be added on publish or stripped on withdraw.
   */
  private verifyEncryptedMetadataUpdateInvariant(
    message: RecordsWriteMessage,
    newestExistingWrite: RecordsWriteMessage,
    isDatalessUpdate: boolean,
  ): void {
    if (message.encryption === undefined || newestExistingWrite.encryption === undefined) {
      return;
    }

    const dataUnchanged =
      message.descriptor.dataCid === newestExistingWrite.descriptor.dataCid &&
      (isDatalessUpdate || message.descriptor.dataSize > 0);
    if (!dataUnchanged) {
      return;
    }

    const {
      disclosedCek: incomingDisclosedCek,
      disclosedAudienceKey: incomingDisclosedAudienceKey,
      ...incomingBaseEncryption
    } = message.encryption;
    const {
      disclosedCek: existingDisclosedCek,
      disclosedAudienceKey: existingDisclosedAudienceKey,
      ...existingBaseEncryption
    } = newestExistingWrite.encryption;

    if (canonicalJsonStringify(incomingBaseEncryption) !== canonicalJsonStringify(existingBaseEncryption)) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteEncryptionMetadataMutationNotAllowed,
        'metadata-only updates to an encrypted record must not alter encryption algorithm, initializationVector, keyEncryption, or publicAudience.'
      );
    }

    if (
      incomingDisclosedCek !== undefined &&
      existingDisclosedCek !== undefined &&
      incomingDisclosedCek !== existingDisclosedCek
    ) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteEncryptionMetadataMutationNotAllowed,
        'metadata-only updates to a published encrypted record must not alter encryption.disclosedCek.'
      );
    }

    if (
      incomingDisclosedAudienceKey !== undefined &&
      existingDisclosedAudienceKey !== undefined &&
      incomingDisclosedAudienceKey !== existingDisclosedAudienceKey
    ) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteEncryptionMetadataMutationNotAllowed,
        'metadata-only updates to a published encrypted record must not alter encryption.disclosedAudienceKey.'
      );
    }
  }

  private shouldRetryLatestStateConflict(error: unknown, attempt: number): boolean {
    return (
      error instanceof DwnError &&
      error.code === DwnErrorCode.MessageStoreLatestStateConflict &&
      attempt < MAX_LATEST_STATE_COMMIT_RETRIES
    );
  }

  /**
   * Maps a `commitRecordsWrite()` failure to a 400 or 401 reply when the error is a recognized,
   * client-facing failure; otherwise rethrows the original error.
   */
  private mapCommitWriteErrorToReply(error: unknown): GenericMessageReply {
    if (error instanceof DwnError) {
      const moduleStatusCode = EncryptionControl.mapErrorToStatusCode(error.code) ??
        this.deps.coreModules?.mapErrorToStatusCode(error.code);
      if (moduleStatusCode !== undefined) {
        return messageReplyFromError(error, moduleStatusCode);
      }

      if (error.code === DwnErrorCode.RecordsWriteGetInitialWriteNotFound ||
        error.code === DwnErrorCode.RecordsWriteImmutablePropertyChanged ||
        error.code === DwnErrorCode.RecordsWriteMissingEncodedDataInPrevious ||
        error.code === DwnErrorCode.RecordsWriteMissingDataInPrevious ||
        error.code === DwnErrorCode.RecordsWriteNotAllowedAfterDelete ||
        error.code === DwnErrorCode.RecordsWriteDataCidMismatch ||
        error.code === DwnErrorCode.RecordsWriteDataSizeMismatch ||
        error.code === DwnErrorCode.RecordsWriteEncryptionMetadataMutationNotAllowed ||
        error.code.startsWith('SchemaValidator')) {
        return messageReplyFromError(error, 400);
      }
    }

    // else throw
    throw error;
  }

  /**
   * Returns a `RecordsQueryReplyEntry` with a copy of the incoming message and the incoming data encoded to `Base64URL`.
   */
  public async cloneAndAddEncodedData(message: RecordsWriteMessage, dataBytes: Uint8Array):Promise<RecordsQueryReplyEntry> {
    const recordsWrite: RecordsQueryReplyEntry = { ...message };
    recordsWrite.encodedData = Encoder.bytesToBase64Url(dataBytes);
    return recordsWrite;
  }

  private async processMessageWithDataStream(
    tenant: string,
    message: RecordsWriteMessage,
    dataStream: ReadableStream<Uint8Array>,
    incomingCid?: string,
  ): Promise<RecordsQueryReplyEntry> {
    if (message.descriptor.dataSize <= DwnConstant.maxDataSizeAllowedToBeEncoded) {
      return this.processInlineDataStream(tenant, message, dataStream);
    }

    await this.storeExternalDataStream(tenant, message, dataStream, incomingCid);
    return message;
  }

  private async processInlineDataStream(
    tenant: string,
    message: RecordsWriteMessage,
    dataStream: ReadableStream<Uint8Array>,
  ): Promise<RecordsQueryReplyEntry> {
    const dataBytes = await DataStream.toBytes(dataStream);
    const dataCid = await Cid.computeDagPbCidFromBytes(dataBytes);
    RecordsWrite.validateDataIntegrity(message.descriptor.dataCid, message.descriptor.dataSize, dataCid, dataBytes.length);

    const coreModule = this.getCoreModuleForWrite(message);
    if (coreModule?.validateRecord !== undefined) {
      await coreModule.validateRecord(message, dataBytes);
    }
    if (EncryptionControl.isControlMessage(message)) {
      await EncryptionControl.validateRecord({ tenant, message, dataBytes, validationStateReader: this.deps.validationStateReader });
    }

    return this.cloneAndAddEncodedData(message, dataBytes);
  }

  private async storeExternalDataStream(
    tenant: string,
    message: RecordsWriteMessage,
    dataStream: ReadableStream<Uint8Array>,
    incomingCid?: string,
  ): Promise<void> {
    // split the dataStream into two: one for CID computation and one for storage
    const [dataStreamCopy1, dataStreamCopy2] = DataStream.duplicateDataStream(dataStream, 2);
    const dataStore = this.deps.dataStore!;
    const supportsOwnerRefs = typeof dataStore.associate === 'function';
    const attemptOwnerId = `attempt:${crypto.randomUUID()}`;
    const resolvedOwnerId = incomingCid ?? await Message.getCid(message);
    let putResult: DataStorePutResult | undefined;

    try {
      // perform staged storage and CID computation in parallel; settle both so an early
      // failure on one branch still lets us abort a completed staging upload on the other
      const [cidOutcome, putOutcome] = await Promise.allSettled([
        Cid.computeDagPbCidFromStream(dataStreamCopy1),
        dataStore.put(
          tenant,
          message.recordId,
          message.descriptor.dataCid,
          dataStreamCopy2,
          { ownerId: attemptOwnerId, staged: true },
        ),
      ]);

      if (putOutcome.status === 'fulfilled') {
        putResult = putOutcome.value;
      }
      if (cidOutcome.status === 'rejected') {
        throw cidOutcome.reason;
      }
      if (putOutcome.status === 'rejected') {
        throw putOutcome.reason;
      }

      RecordsWrite.validateDataIntegrity(
        message.descriptor.dataCid,
        message.descriptor.dataSize,
        cidOutcome.value,
        putResult!.dataSize,
      );

      await this.finalizeExternalUpload({
        tenant,
        message,
        putResult: putResult!,
        supportsOwnerRefs,
        attemptOwnerId,
        resolvedOwnerId,
      });
    } catch (error) {
      await this.cleanupFailedExternalUpload({
        tenant,
        message,
        putResult,
        supportsOwnerRefs,
        attemptOwnerId,
      });
      throw error;
    }
  }

  private async finalizeExternalUpload(input: {
    tenant: string;
    message: RecordsWriteMessage;
    putResult: DataStorePutResult;
    supportsOwnerRefs: boolean;
    attemptOwnerId: string;
    resolvedOwnerId: string;
  }): Promise<void> {
    const { tenant, message, putResult, supportsOwnerRefs, attemptOwnerId, resolvedOwnerId } = input;
    const dataStore = this.deps.dataStore!;
    if (putResult.commit !== undefined) {
      await putResult.commit(resolvedOwnerId);
    } else if (supportsOwnerRefs) {
      await dataStore.associate!(tenant, message.recordId, message.descriptor.dataCid, resolvedOwnerId);
      await dataStore.delete(tenant, message.recordId, message.descriptor.dataCid, { ownerId: attemptOwnerId });
    }
  }

  private async cleanupFailedExternalUpload(input: {
    tenant: string;
    message: RecordsWriteMessage;
    putResult: DataStorePutResult | undefined;
    supportsOwnerRefs: boolean;
    attemptOwnerId: string;
  }): Promise<void> {
    const { tenant, message, putResult, supportsOwnerRefs, attemptOwnerId } = input;
    const dataStore = this.deps.dataStore!;
    // Clean up ONLY this attempt's staged payload or attempt-scoped reference so a failed
    // upload can never delete an already-committed version's live data reference.
    if (putResult?.abort !== undefined) {
      await putResult.abort().catch((): void => {});
    } else if (supportsOwnerRefs) {
      await dataStore.delete(
        tenant,
        message.recordId,
        message.descriptor.dataCid,
        { ownerId: attemptOwnerId },
      ).catch((): void => {});
    } else {
      await dataStore.delete(tenant, message.recordId, message.descriptor.dataCid);
    }
  }

  private async releaseUncommittedExternalData(
    tenant: string,
    message: RecordsWriteMessage,
    ownerId: string,
  ): Promise<void> {
    if (
      message.descriptor.dataSize <= DwnConstant.maxDataSizeAllowedToBeEncoded ||
      typeof this.deps.dataStore?.associate !== 'function'
    ) {
      return;
    }

    // Never release an owner ref if this message is already committed as latest state (e.g.
    // a concurrent identical replay won or a post-commit hook failed). If messageStore cannot
    // be queried, fail safe and leave the ref for background reconciliation.
    try {
      const { messages: latestMessages } = await this.deps.messageStore.query(tenant, [{
        interface         : DwnInterfaceName.Records,
        recordId          : message.recordId,
        isLatestBaseState : true,
      }]);
      if (await this.findMessageByCid(latestMessages, ownerId) !== undefined) {
        return;
      }
    } catch {
      return;
    }

    await this.deps.dataStore.delete(tenant, message.recordId, message.descriptor.dataCid, {
      ownerId,
    }).catch((): void => {});
  }

  private async getInitialWrite(
    existingMessages: GenericMessage[],
    newMessageIsInitialWrite: boolean,
  ): Promise<RecordsWriteMessage | undefined> {
    if (newMessageIsInitialWrite) {
      return undefined;
    }

    return RecordsWrite.getInitialWrite(existingMessages);
  }

  private verifyImmutableProperties(
    initialWrite: RecordsWriteMessage,
    message: RecordsWriteMessage,
  ): void {
    try {
      RecordsWrite.verifyEqualityOfImmutableProperties(initialWrite, message);
    } catch (error) {
      if (error instanceof DwnError && error.code === DwnErrorCode.RecordsWriteImmutablePropertyChanged) {
        throw new DwnError(
          DwnErrorCode.RecordsWriteImmutablePropertyChanged,
          'immutable RecordsWrite properties cannot be changed.'
        );
      }

      throw error;
    }
  }

  private async processMessageWithoutDataStream(
    tenant: string,
    message: RecordsWriteMessage,
    newestExistingWrite: RecordsQueryReplyEntry,
    incomingCid?: string,
  ):Promise<RecordsQueryReplyEntry> {
    const messageWithOptionalEncodedData: RecordsQueryReplyEntry = { ...message }; // clone
    const { dataCid, dataSize } = message.descriptor;

    // Since incoming message is not an initial write, and no dataStream is provided, we first check integrity against newest existing write.
    // we preform the dataCid check in case a user attempts to gain access to data by referencing a different known dataCid,
    // so we insure that the data is already associated with the existing newest message
    // See: https://github.com/enboxorg/enbox/issues/359 for more info
    RecordsWrite.validateDataIntegrity(dataCid, dataSize, newestExistingWrite.descriptor.dataCid, newestExistingWrite.descriptor.dataSize);

    if (dataSize <= DwnConstant.maxDataSizeAllowedToBeEncoded) {
      // we encode the data from the original write if it is smaller than the data-store threshold
      if (newestExistingWrite.encodedData === undefined) {
        throw new DwnError(
          DwnErrorCode.RecordsWriteMissingEncodedDataInPrevious,
          `No dataStream was provided and unable to get data from previous message`
        );
      } else {
        messageWithOptionalEncodedData.encodedData = newestExistingWrite.encodedData;
      }
    } else {
      // else just make sure the data is in the data store

      // attempt to retrieve the data from the previous message
      const priorDataExists = await this.deps.validationStateReader.hasStoredData(tenant, newestExistingWrite.recordId, message.descriptor.dataCid);

      if (!priorDataExists) {
        throw new DwnError(
          DwnErrorCode.RecordsWriteMissingDataInPrevious,
          `No dataStream was provided and unable to get data from previous message`
        );
      }

      if (typeof this.deps.dataStore?.associate === 'function') {
        const resolvedOwnerId = incomingCid ?? await Message.getCid(message);
        const associated = await this.deps.dataStore.associate(
          tenant,
          newestExistingWrite.recordId,
          message.descriptor.dataCid,
          resolvedOwnerId,
        );
        if (associated === undefined) {
          throw new DwnError(
            DwnErrorCode.RecordsWriteMissingDataInPrevious,
            `No dataStream was provided and unable to get data from previous message`
          );
        }
      }
    }

    return messageWithOptionalEncodedData;
  }

  /**
   * Enforces the squash backstop: if the incoming message is at a module path with `$squash: true`,
   * and there exists a squash record at the same module path and parent context whose
   * `messageTimestamp` is >= the incoming message's `messageTimestamp`, reject with 409.
   *
   * The rule set is the exact policy already resolved by referential-integrity validation. Reusing
   * it prevents a second store lookup from observing different state or failing open.
   *
   * This check only applies to module-based records at `$squash: true` paths.
   */
  private async enforceSquashBackstop(
    tenant: string,
    message: RecordsWriteMessage,
    ruleSet: ModuleRuleSet,
  ): Promise<void> {
    if (ruleSet.$squash !== true) {
      return;
    }

    const parentContextId = Records.getParentContextFromOfContextId(message.contextId);
    const contextIdPrefix = parentContextId !== undefined && parentContextId !== '' ? parentContextId : undefined;
    const newestSquash = await this.deps.validationStateReader.fetchLatestSquashRecordAtScope({
      tenant,
      module     : message.descriptor.module,
      modulePath : message.descriptor.modulePath,
      contextIdPrefix,
    });

    if (newestSquash === undefined) {
      return;
    }

    // Reject if the incoming message's timestamp is <= the squash record's timestamp
    if (message.descriptor.messageTimestamp <= newestSquash.descriptor.messageTimestamp) {
      throw new DwnError(
        DwnErrorCode.ModuleAuthorizationSquashBackstop,
        `incoming message timestamp '${message.descriptor.messageTimestamp}' is not newer than ` +
        `the most recent squash record timestamp '${newestSquash.descriptor.messageTimestamp}' ` +
        `at module path '${message.descriptor.modulePath}'.`,
        { info: { squashFloorTimestamp: newestSquash.descriptor.messageTimestamp } }
      );
    }
  }

  private async authorizeRecordsWrite(
    tenant: string,
    recordsWrite: RecordsWrite,
    moduleRuleSet: ModuleRuleSet,
  ): Promise<void> {
    // if owner signature is given (`owner` is not `undefined`), it must be the same as the tenant DID
    if (recordsWrite.owner !== undefined && recordsWrite.owner !== tenant) {
      throw new DwnError(
        DwnErrorCode.RecordsWriteOwnerAndTenantMismatch,
        `Owner ${recordsWrite.owner} must be the same as tenant ${tenant} when specified.`
      );
    }

    if (EncryptionControl.isControlMessage(recordsWrite.message)) {
      await EncryptionControl.authorizeWrite(tenant, recordsWrite, this.deps.validationStateReader);
      return;
    }

    if (recordsWrite.isSignedByAuthorDelegate) {
      await recordsWrite.authorizeAuthorDelegate(this.deps.validationStateReader);
    }

    if (recordsWrite.isSignedByOwnerDelegate) {
      await recordsWrite.authorizeOwnerDelegate(this.deps.validationStateReader);
    }

    if (moduleRuleSet.$publicAudience !== undefined && moduleRuleSet.$publicAudience.length > 0) {
      if (recordsWrite.author !== tenant) {
        throw new DwnError(
          DwnErrorCode.ModuleAuthorizationPublicAudienceRootAuthorNotTenant,
          `writes to '$publicAudience' root '${recordsWrite.message.descriptor.modulePath}' must be authored by tenant '${tenant}'.`
        );
      }

      // Direct tenant or verified tenant author-delegate (`authorizeAuthorDelegate` ran above).
      return;
    }

    if (recordsWrite.owner !== undefined) {
      // if incoming message is a write retained by this tenant, we by-design always allow
      // NOTE: the "owner === tenant" check is already done earlier in this method
      return;
    } else if (recordsWrite.author === tenant) {
      // if author is the same as the target tenant, we can directly grant access
      return;
    } else if (recordsWrite.author !== undefined && Message.getPermissionGrantId(recordsWrite.signaturePayload!) !== undefined) {
      const permissionGrantId = Message.getPermissionGrantId(recordsWrite.signaturePayload!)!;
      const permissionGrant = await this.deps.validationStateReader.fetchGrant(tenant, permissionGrantId);
      await RecordsGrantAuthorization.authorizeWrite({
        recordsWriteMessage   : recordsWrite.message,
        expectedGrantor       : tenant,
        expectedGrantee       : recordsWrite.author,
        permissionGrant,
        validationStateReader : this.deps.validationStateReader
      });
    } else {
      await ModuleAuthorization.authorizeWrite(tenant, recordsWrite, this.deps.validationStateReader);
    }
  }
}
