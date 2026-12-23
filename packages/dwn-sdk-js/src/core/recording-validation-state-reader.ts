import type { GenericMessage } from '../types/message-types.js';
import type { ModuleDefinition } from '../types/modules-types.js';
import type { PermissionGrant } from '../modules/permission-grant.js';
import type { RecordsWrite } from '../interfaces/records-write.js';
import type { ValidationStateReader } from '../types/validation-state-reader.js';
import type { RecordsDeleteMessage, RecordsWriteMessage } from '../types/records-types.js';

/**
 * One recorded validation-time state read: the reader method invoked.
 */
export type RecordedValidationRead = {
  method: keyof ValidationStateReader;
};

/**
 * A `ValidationStateReader` decorator that records every read before delegating to the wrapped
 * reader. Used by the replay-basis closure tests (and harnesses) to assert that admission
 * performs no validation read outside the reader surface, and to keep recorded read-traces as a
 * regression artifact when validation reads change.
 *
 * Inject via `DwnConfig.instrumentValidationStateReader`.
 */
export class RecordingValidationStateReader implements ValidationStateReader {
  private readonly recordedReads: RecordedValidationRead[] = [];

  public constructor(private readonly inner: ValidationStateReader) { }

  /** All reads recorded since construction or the last `clearRecordedReads()`. */
  public get reads(): RecordedValidationRead[] {
    return [...this.recordedReads];
  }

  /** Clears the recorded reads, e.g. between closure-test scenarios. */
  public clearRecordedReads(): void {
    this.recordedReads.length = 0;
  }

  /** @inheritdoc */
  public async fetchInitialRecordsWrite(tenant: string, recordId: string): Promise<RecordsWrite | undefined> {
    this.recordedReads.push({ method: 'fetchInitialRecordsWrite' });
    return this.inner.fetchInitialRecordsWrite(tenant, recordId);
  }

  /** @inheritdoc */
  public async fetchInitialWrite(tenant: string, recordId: string): Promise<RecordsWriteMessage | undefined> {
    this.recordedReads.push({ method: 'fetchInitialWrite' });
    return this.inner.fetchInitialWrite(tenant, recordId);
  }

  /** @inheritdoc */
  public async constructRecordChain(tenant: string, descendantRecordId: string | undefined): Promise<RecordsWriteMessage[]> {
    this.recordedReads.push({ method: 'constructRecordChain' });
    return this.inner.constructRecordChain(tenant, descendantRecordId);
  }

  /** @inheritdoc */
  public async fetchParentRecord(input: {
    tenant: string;
    parentModuleUri: string;
    parentId: string;
  }): Promise<RecordsWriteMessage | undefined> {
    this.recordedReads.push({ method: 'fetchParentRecord' });
    return this.inner.fetchParentRecord(input);
  }

  /** @inheritdoc */
  public async isRecordPruned(tenant: string, recordId: string): Promise<boolean> {
    this.recordedReads.push({ method: 'isRecordPruned' });
    return this.inner.isRecordPruned(tenant, recordId);
  }

  /** @inheritdoc */
  public async hasMatchingRoleRecord(input: {
    tenant: string;
    module: string;
    modulePath: string;
    recipient: string;
    contextIdPrefix?: string;
  }): Promise<boolean> {
    this.recordedReads.push({ method: 'hasMatchingRoleRecord' });
    return this.inner.hasMatchingRoleRecord(input);
  }

  /** @inheritdoc */
  public async queryLatestRoleRecords(input: {
    tenant: string;
    module: string;
    modulePath: string;
    recipient: string;
    contextIdPrefix?: string;
  }): Promise<RecordsWriteMessage[]> {
    this.recordedReads.push({ method: 'queryLatestRoleRecords' });
    return this.inner.queryLatestRoleRecords(input);
  }

  /** @inheritdoc */
  public async queryAudienceRecords(input: {
    tenant: string;
    module: string;
    rolePath: string;
    contextId: string;
    keyId?: string;
  }): Promise<RecordsWriteMessage[]> {
    this.recordedReads.push({ method: 'queryAudienceRecords' });
    return this.inner.queryAudienceRecords(input);
  }

  /** @inheritdoc */
  public async fetchGrant(tenant: string, permissionGrantId: string): Promise<PermissionGrant> {
    this.recordedReads.push({ method: 'fetchGrant' });
    return this.inner.fetchGrant(tenant, permissionGrantId);
  }

  /** @inheritdoc */
  public async fetchOldestGrantRevocation(tenant: string, permissionGrantId: string): Promise<GenericMessage | undefined> {
    this.recordedReads.push({ method: 'fetchOldestGrantRevocation' });
    return this.inner.fetchOldestGrantRevocation(tenant, permissionGrantId);
  }

  /** @inheritdoc */
  public async fetchNewestRecordsWrite(tenant: string, recordId: string): Promise<RecordsWriteMessage> {
    this.recordedReads.push({ method: 'fetchNewestRecordsWrite' });
    return this.inner.fetchNewestRecordsWrite(tenant, recordId);
  }

  /** @inheritdoc */
  public async fetchLatestRecordState(
    tenant: string,
    recordId: string,
  ): Promise<RecordsWriteMessage | RecordsDeleteMessage | undefined> {
    this.recordedReads.push({ method: 'fetchLatestRecordState' });
    return this.inner.fetchLatestRecordState(tenant, recordId);
  }

  /** @inheritdoc */
  public async fetchModuleDefinition(tenant: string, moduleUri: string, messageTimestamp?: string): Promise<ModuleDefinition> {
    this.recordedReads.push({ method: 'fetchModuleDefinition' });
    return this.inner.fetchModuleDefinition(tenant, moduleUri, messageTimestamp);
  }

  /** @inheritdoc */
  public async fetchLatestSquashRecordAtScope(input: {
    tenant: string;
    module: string;
    modulePath: string;
    contextIdPrefix?: string;
  }): Promise<RecordsWriteMessage | undefined> {
    this.recordedReads.push({ method: 'fetchLatestSquashRecordAtScope' });
    return this.inner.fetchLatestSquashRecordAtScope(input);
  }

  /** @inheritdoc */
  public async hasStoredData(tenant: string, recordId: string, dataCid: string): Promise<boolean> {
    this.recordedReads.push({ method: 'hasStoredData' });
    return this.inner.hasStoredData(tenant, recordId, dataCid);
  }
}
