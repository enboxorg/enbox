import type { MessageStore } from '../types/message-store.js';
import type { RecordsPermissionScope } from '../types/permission-types.js';
import type { RecordsWrite } from '../interfaces/records-write.js';
import type { ValidationStateReader } from '../types/validation-state-reader.js';
import type { EncryptionControlAudiencePayload, EncryptionControlDeliveryTags, RoleAudienceKeyId } from '../types/encryption-types.js';
import type { Filter, PaginationCursor } from '../types/query-types.js';
import type { ModuleDefinition, ModuleRuleSet } from '../types/modules-types.js';
import type { RecordsCountMessage, RecordsFilter, RecordsQueryMessage, RecordsReadMessage, RecordsSubscribeMessage, RecordsWriteMessage } from '../types/records-types.js';
import type { ResolvedModuleAction, ResolvedModuleGraph, ResolvedModuleNode, ResolvedRoleReference } from './module-graph.js';

import { checkActor } from './module-authorization-action.js';
import { DwnConstant } from './dwn-constant.js';
import { Encoder } from '../utils/encoder.js';
import { Encryption } from '../utils/encryption.js';
import { EncryptionControlDeliveryRecipientAuthority } from '../types/encryption-types.js';
import { GrantAuthorization } from './grant-authorization.js';
import { Jws } from '../utils/jws.js';
import { lexicographicalCompare } from '../utils/string.js';
import { Message } from './message.js';
import { PermissionGrant } from '../modules/permission-grant.js';
import { PermissionScopeMatcher } from '../utils/permission-scope.js';
import { Records } from '../utils/records.js';
import { RecordsGrantAuthorization } from './records-grant-authorization.js';
import { resolveModuleGraph } from './module-graph.js';
import { selectOccupantRecordIds } from '../utils/record-limit-occupancy.js';
import { SortDirection } from '../types/query-types.js';
import { validateJsonSchema } from '../schema-validator.js';
import { DwnError, DwnErrorCode } from './dwn-error.js';
import { DwnInterfaceName, DwnMethodName } from '../enums/dwn-interface-method.js';
import { ENCRYPTION_CONTROL_AUDIENCE_PATH, ENCRYPTION_CONTROL_DELIVERY_PATH, isEncryptionControlPath } from './constants.js';
import { getRoleAudienceContextId, getRoleContextPrefix } from './module-role-records.js';
import { grantKeyScopeCoversDeliveredScope, isGrantKeyEligibleRecordsScope } from '../utils/grant-key-coverage.js';
import { loadModuleGraph, preloadModuleDefinitionsWithoutCloning } from './module-graph-loader.js';
import { ModuleAction, ModuleActor } from '../types/modules-types.js';

type RoleAudienceDefinition = {
  moduleDefinition: ModuleDefinition;
  ruleSet: ModuleRuleSet;
  graph: ResolvedModuleGraph;
  node: ResolvedModuleNode;
};

type ValidatedAudiencePayload = {
  payload: EncryptionControlAudiencePayload;
  tags: RoleAudienceKeyId;
};

type EffectiveControlActor = {
  did: string | undefined;
  /** A grant from the tenant that the actor invoked by `permissionGrantId`. */
  grant?: PermissionGrant;
};

type ExactAudienceFilterTuple = Omit<RoleAudienceKeyId, 'keyId'> & {
  keyId?: string;
};

type AudienceTuple = Omit<RoleAudienceKeyId, 'keyId'>;

type ControlReadMessage =
  | RecordsCountMessage
  | RecordsReadMessage
  | RecordsQueryMessage
  | RecordsSubscribeMessage;

type ControlFilterMessage =
  | RecordsCountMessage
  | RecordsQueryMessage
  | RecordsSubscribeMessage;

type ControlFilterInput<T extends RecordsWriteMessage> = {
  tenant: string;
  incomingMessage: ControlFilterMessage;
  requester: string | undefined;
  recordsWriteMessages: T[];
  validationStateReader: ValidationStateReader;
};

type ResolvedControlReadGrants = {
  author: string | undefined;
  delegatedGrant?: PermissionGrant;
  tenantGrant?: PermissionGrant;
};

type ControlReadCache = {
  grantsPromise?: Promise<ResolvedControlReadGrants>;
  moduleGraphsByUri: Map<string, Promise<ResolvedModuleGraph>>;
  moduleDefinitionsByUri: Map<string, Promise<ModuleDefinition>>;
  invokedRole?: string;
  invokedRoleDecoded?: boolean;
};

type ControlRecordVisibilityInput<T extends RecordsWriteMessage> = Omit<ControlFilterInput<T>, 'recordsWriteMessages'> & {
  recordsWriteMessage: T;
  cache?: ControlReadCache;
};

export class EncryptionControl {
  public static isControlMessage(message: RecordsWriteMessage): boolean {
    return isEncryptionControlPath(message.descriptor.modulePath);
  }

  public static isAudienceControlMessage(message: RecordsWriteMessage): boolean {
    return message.descriptor.modulePath === ENCRYPTION_CONTROL_AUDIENCE_PATH;
  }

  public static isExactAudienceFilter(filter: RecordsFilter): boolean {
    return EncryptionControl.getExactAudienceFilterTuple(filter) !== undefined;
  }

  public static filterTargetsOnlyControlRecords(filter: RecordsFilter): boolean {
    return typeof filter.modulePath === 'string' && isEncryptionControlPath(filter.modulePath);
  }

  public static async authorizeControlReadRequest(input: {
    tenant: string;
    incomingMessage: ControlReadMessage;
    requester: string | undefined;
    validationStateReader: ValidationStateReader;
  }): Promise<void> {
    if (input.requester === undefined || input.requester === input.tenant) {
      return;
    }

    await EncryptionControl.resolveControlReadGrants({
      requester             : input.requester,
      incomingMessage       : input.incomingMessage,
      tenant                : input.tenant,
      validationStateReader : input.validationStateReader,
    });
  }

  public static buildAudienceRecordFilters(filters: Filter[]): Filter[] {
    const audienceFilters: Filter[] = [];
    for (const filter of filters) {
      const modulePath = filter.modulePath;
      if (modulePath === undefined) {
        audienceFilters.push({ ...filter, modulePath: ENCRYPTION_CONTROL_AUDIENCE_PATH });
        continue;
      }

      if (typeof modulePath === 'string') {
        if (modulePath === ENCRYPTION_CONTROL_AUDIENCE_PATH) {
          audienceFilters.push(filter);
        }
        continue;
      }

      if (Array.isArray(modulePath) && modulePath.includes(ENCRYPTION_CONTROL_AUDIENCE_PATH)) {
        audienceFilters.push({ ...filter, modulePath: ENCRYPTION_CONTROL_AUDIENCE_PATH });
      }
    }

    return audienceFilters;
  }

  /**
   * Resolves the current audience record for a role-audience tuple.
   *
   * Current-key projection orders stored audience records by:
   * tenant-authored actual signer first, then oldest `dateCreated`, then `recordId` ascending.
   */
  public static async resolveCurrentAudienceRecord(input: {
    messageStore: MessageStore;
    tenant: string;
    module: string;
    rolePath: string;
    contextId: string;
  }): Promise<RecordsWriteMessage | undefined> {
    const records = await EncryptionControl.queryStoredAudienceRecordsForTuple(input);
    const currentRecordIds = selectOccupantRecordIds({
      records,
      max            : 1,
      getScopeKey    : (record): string => EncryptionControl.getAudienceTupleKey(EncryptionControl.getRoleAudienceKeyId(record, 'audience')),
      compareRecords : (left, right): number => EncryptionControl.compareAudienceProjectionCandidates(input.tenant, left, right),
    });
    const currentRecordId = currentRecordIds.values().next().value as string | undefined;
    return records.find((record): boolean => record.recordId === currentRecordId);
  }

  public static async projectCurrentAudienceRecords<T extends RecordsWriteMessage>(input: {
    messageStore: MessageStore;
    tenant: string;
    recordsWriteMessages: T[];
    bypassFilters?: Filter[];
    currentAudienceRecordIdCache?: Map<string, string | undefined>;
  }): Promise<T[]> {
    const currentRecordIds = new Set<string>();
    const tupleKeys = new Set<string>();

    for (const record of input.recordsWriteMessages) {
      if (!EncryptionControl.shouldProjectAudienceRecord(record, input.bypassFilters ?? [])) {
        continue;
      }

      const tags = EncryptionControl.getRoleAudienceKeyId(record, 'audience');
      tupleKeys.add(EncryptionControl.getAudienceTupleKey(tags));
    }

    for (const tupleKey of tupleKeys) {
      const tuple = EncryptionControl.parseAudienceTupleKey(tupleKey);
      const currentRecordId = await EncryptionControl.resolveCurrentAudienceRecordId({
        ...tuple,
        currentAudienceRecordIdCache : input.currentAudienceRecordIdCache,
        messageStore                 : input.messageStore,
        tenant                       : input.tenant,
      });
      if (currentRecordId !== undefined) {
        currentRecordIds.add(currentRecordId);
      }
    }

    return input.recordsWriteMessages.filter((record): boolean =>
      !EncryptionControl.shouldProjectAudienceRecord(record, input.bypassFilters ?? []) ||
      currentRecordIds.has(record.recordId)
    );
  }

  public static async projectCurrentAudienceRecordPage<T extends RecordsWriteMessage>(input: {
    messageStore: MessageStore;
    tenant: string;
    filters: Filter[];
    result: { messages: T[], cursor?: PaginationCursor };
    currentAudienceRecordIdCache?: Map<string, string | undefined>;
  }): Promise<{ messages: T[], cursor?: PaginationCursor }> {
    return {
      messages: await EncryptionControl.projectCurrentAudienceRecords({
        currentAudienceRecordIdCache : input.currentAudienceRecordIdCache,
        messageStore                 : input.messageStore,
        tenant                       : input.tenant,
        recordsWriteMessages         : input.result.messages,
        bypassFilters                : input.filters,
      }),
      cursor: input.result.cursor,
    };
  }

  public static async filterVisibleControlRecords<T extends RecordsWriteMessage>(input: ControlFilterInput<T>): Promise<T[]> {
    if (input.recordsWriteMessages.length === 0) {
      return [];
    }

    const cache: ControlReadCache = {
      moduleGraphsByUri      : new Map(),
      moduleDefinitionsByUri : new Map(),
    };
    const visibleRecordsWrites: T[] = [];
    for (const recordsWrite of input.recordsWriteMessages) {
      const visible = await EncryptionControl.isVisibleControlRecord({
        incomingMessage       : input.incomingMessage,
        recordsWriteMessage   : recordsWrite,
        requester             : input.requester,
        tenant                : input.tenant,
        validationStateReader : input.validationStateReader,
        cache,
      });

      if (visible) {
        visibleRecordsWrites.push(recordsWrite);
      }
    }

    return visibleRecordsWrites;
  }

  public static async authorizeRead(input: {
    tenant: string;
    incomingMessage: ControlReadMessage;
    requester: string | undefined;
    recordsWriteMessage: RecordsWriteMessage;
    validationStateReader: ValidationStateReader;
  }): Promise<void> {
    if (await EncryptionControl.canRead(input)) {
      return;
    }

    throw new DwnError(
      DwnErrorCode.EncryptionControlReadUnauthorized,
      'requester is not authorized to read the encryption control record.'
    );
  }

  public static async canRead(input: {
    tenant: string;
    incomingMessage: ControlReadMessage;
    requester: string | undefined;
    recordsWriteMessage: RecordsWriteMessage;
    validationStateReader: ValidationStateReader;
  }): Promise<boolean> {
    return EncryptionControl.canReadWithCache(input);
  }

  private static async canReadWithCache(input: {
    tenant: string;
    incomingMessage: ControlReadMessage;
    requester: string | undefined;
    recordsWriteMessage: RecordsWriteMessage;
    validationStateReader: ValidationStateReader;
    cache?: ControlReadCache;
  }): Promise<boolean> {
    const { requester, recordsWriteMessage, tenant } = input;
    if (!EncryptionControl.isControlMessage(recordsWriteMessage)) {
      return true;
    }

    if (requester === tenant) {
      return true;
    }

    if (requester === undefined) {
      return false;
    }

    const recordType = EncryptionControl.getRecordType(recordsWriteMessage);
    if (recordType === 'delivery') {
      if (requester === recordsWriteMessage.descriptor.recipient ||
          requester === Message.getAuthor(recordsWriteMessage)) {
        return true;
      }

      return EncryptionControl.canReadDeliveryByDelegatedGrant({
        tenant,
        incomingMessage       : input.incomingMessage,
        requester,
        recordsWriteMessage,
        tags                  : EncryptionControl.getDeliveryTags(recordsWriteMessage),
        validationStateReader : input.validationStateReader,
        cache                 : input.cache,
      });
    }

    const tags = EncryptionControl.getRoleAudienceKeyId(recordsWriteMessage, 'audience');
    if (EncryptionControl.exactAudienceRequestMatchesRecord(input.incomingMessage, tags, recordsWriteMessage.recordId)) {
      return true;
    }

    return EncryptionControl.canEnumerateAudience({
      tenant,
      requester,
      incomingMessage       : input.incomingMessage,
      tags,
      validationStateReader : input.validationStateReader,
      cache                 : input.cache,
    });
  }

  public static async authorizeWrite(
    tenant: string,
    recordsWrite: RecordsWrite,
    validationStateReader: ValidationStateReader,
  ): Promise<void> {
    const recordType = EncryptionControl.getRecordType(recordsWrite.message);
    const tags = EncryptionControl.getRoleAudienceKeyId(recordsWrite.message, recordType);
    const { graph, node } = await EncryptionControl.verifyRoleAudienceDefinition(
      tenant, tags, recordsWrite.message, validationStateReader, recordType
    );
    const actor = await EncryptionControl.resolveEffectiveControlActor(tenant, recordsWrite, tags, validationStateReader);

    await EncryptionControl.verifyActorCanCreateRole({
      tenant,
      actor,
      tags,
      graph,
      node,
      validationStateReader,
      message: recordsWrite.message,
    });
  }

  public static async validateReferentialIntegrity(
    tenant: string,
    recordsWrite: RecordsWrite,
    validationStateReader: ValidationStateReader,
  ): Promise<void> {
    if (!await recordsWrite.isInitialWrite()) {
      throw new DwnError(
        DwnErrorCode.EncryptionControlValidateUnexpectedRecord,
        'encryption control records are immutable.'
      );
    }

    EncryptionControl.verifyInlineControlRecord(recordsWrite.message);

    const recordType = EncryptionControl.getRecordType(recordsWrite.message);
    if (recordType === 'audience') {
      const tags = EncryptionControl.getRoleAudienceKeyId(recordsWrite.message, 'audience');
      await EncryptionControl.verifyRoleAudienceDefinition(tenant, tags, recordsWrite.message, validationStateReader, 'audience');
      return;
    }

    const tags = EncryptionControl.getDeliveryTags(recordsWrite.message);
    await EncryptionControl.verifyRoleAudienceDefinition(tenant, tags, recordsWrite.message, validationStateReader, 'delivery');
    const audiences = await validationStateReader.queryAudienceRecords({
      tenant,
      module    : tags.module,
      rolePath  : tags.rolePath,
      contextId : tags.contextId,
      keyId     : tags.keyId,
    });
    if (audiences.length === 0) {
      throw new DwnError(
        DwnErrorCode.EncryptionControlValidateDeliveryAudienceMissing,
        'delivery control record references a missing audience.'
      );
    }
  }

  /**
   * Validates the config-owned invariants of a stored encryption control record.
   *
   * The definition governing the record timestamp is replayed first so a newly learned historical
   * config cannot leave a record that would have failed admission under the complete history. The
   * newest definition then decides whether the role still exists. Live dependency checks (audience
   * lookups, role records, parent chains) are deliberately excluded, and the newest definition does
   * not need `$keyAgreement`: a current definition missing it is recoverable and must not destroy
   * historically valid sealed key material.
   *
   * @returns The role rule set that governed the stored record's timestamp.
   */
  public static async validateStoredControlRecord(
    tenant: string,
    recordsWrite: RecordsWrite,
    validationStateReader: ValidationStateReader,
  ): Promise<ModuleRuleSet> {
    const message = recordsWrite.message;
    const recordType = EncryptionControl.getRecordType(message);
    const tags = EncryptionControl.getRoleAudienceKeyId(message, recordType);

    const { ruleSet: governingRuleSet } = await EncryptionControl.verifyRoleAudienceDefinition(
      tenant, tags, message, validationStateReader, recordType
    );
    const encodedData = (message as RecordsWriteMessage & { encodedData?: string }).encodedData;
    if (recordType === 'audience' && encodedData !== undefined) {
      const { payload } = await EncryptionControl.validateAudiencePayload(
        message, Encoder.base64UrlToBytes(encodedData)
      );
      await EncryptionControl.verifyAudienceSealKey(payload, governingRuleSet);
    }

    const newestDefinition = await validationStateReader.fetchModuleDefinition(tenant, tags.module);
    const newestDefinitions = await preloadModuleDefinitionsWithoutCloning(newestDefinition,
      uri => validationStateReader.fetchModuleDefinition(tenant, uri));
    const newestGraph = resolveModuleGraph(newestDefinition, uri => newestDefinitions.get(uri), { requireKeyAgreement: false });
    const newestNode = newestGraph.nodesByDeclaredPath.get(tags.rolePath);
    if (newestNode?.kind !== 'record' || newestNode.ruleSet.$role !== true) {
      throw new DwnError(
        DwnErrorCode.EncryptionControlValidateAudienceRolePathInvalid,
        `role audience path '${tags.rolePath}' no longer exists as a role in module '${tags.module}'.`
      );
    }

    return governingRuleSet;
  }

  public static async preProcessWrite(
    tenant: string,
    message: RecordsWriteMessage,
    validationStateReader: ValidationStateReader,
  ): Promise<void> {
    EncryptionControl.verifyInlineControlRecord(message);

    switch (message.descriptor.modulePath) {
    case ENCRYPTION_CONTROL_AUDIENCE_PATH:
      await EncryptionControl.preProcessAudience(tenant, message, validationStateReader);
      return;
    case ENCRYPTION_CONTROL_DELIVERY_PATH:
      await EncryptionControl.preProcessDelivery(tenant, message, validationStateReader);
      return;
    default:
      throw new DwnError(
        DwnErrorCode.EncryptionControlValidateUnexpectedRecord,
        `unexpected encryption control path '${message.descriptor.modulePath}'.`
      );
    }
  }

  public static async validateRecord(input: {
    tenant: string;
    message: RecordsWriteMessage;
    dataBytes: Uint8Array;
    validationStateReader: ValidationStateReader;
  }): Promise<void> {
    const { tenant, message, dataBytes, validationStateReader } = input;

    switch (message.descriptor.modulePath) {
    case ENCRYPTION_CONTROL_AUDIENCE_PATH:
      await EncryptionControl.validateAudience(tenant, message, dataBytes, validationStateReader);
      return;
    case ENCRYPTION_CONTROL_DELIVERY_PATH:
      EncryptionControl.verifyEncryptedDelivery(message);
      return;
    default:
      throw new DwnError(
        DwnErrorCode.EncryptionControlValidateUnexpectedRecord,
        `unexpected encryption control path '${message.descriptor.modulePath}'.`
      );
    }
  }

  public static mapErrorToStatusCode(errorCode: string): number | undefined {
    if (errorCode.startsWith('EncryptionControlValidate')) {
      return 400;
    }

    return undefined;
  }

  private static async preProcessAudience(
    tenant: string,
    message: RecordsWriteMessage,
    validationStateReader: ValidationStateReader,
  ): Promise<void> {
    if (message.encryption !== undefined) {
      throw new DwnError(
        DwnErrorCode.EncryptionControlValidateUnexpectedRecord,
        'audience control records must be plaintext.'
      );
    }

    const tags = EncryptionControl.getRoleAudienceKeyId(message, 'audience');
    await EncryptionControl.verifyRoleAudienceDefinition(tenant, tags, message, validationStateReader, 'audience');
  }

  private static async preProcessDelivery(
    tenant: string,
    message: RecordsWriteMessage,
    validationStateReader: ValidationStateReader,
  ): Promise<void> {
    EncryptionControl.verifyEncryptedDelivery(message);

    if (message.descriptor.recipient === undefined) {
      throw new DwnError(
        DwnErrorCode.EncryptionControlValidateDeliveryRecipientMissing,
        'delivery control records must have a recipient.'
      );
    }

    const tags = EncryptionControl.getDeliveryTags(message);
    const { graph } = await EncryptionControl.verifyRoleAudienceDefinition(tenant, tags, message, validationStateReader, 'delivery');
    const audiences = await validationStateReader.queryAudienceRecords({
      tenant,
      module    : tags.module,
      rolePath  : tags.rolePath,
      contextId : tags.contextId,
      keyId     : tags.keyId,
    });
    if (audiences.length === 0) {
      throw new DwnError(
        DwnErrorCode.EncryptionControlValidateDeliveryAudienceMissing,
        'delivery control record references a missing audience.'
      );
    }

    await EncryptionControl.verifyDeliveryRecipientAuthority({
      tenant,
      message,
      tags,
      graph,
      validationStateReader,
    });
  }

  private static async validateAudience(
    tenant: string,
    message: RecordsWriteMessage,
    dataBytes: Uint8Array,
    validationStateReader: ValidationStateReader,
  ): Promise<void> {
    const { payload, tags } = await EncryptionControl.validateAudiencePayload(message, dataBytes);
    const { ruleSet } = await EncryptionControl.verifyRoleAudienceDefinition(tenant, tags, message, validationStateReader, 'audience');
    await EncryptionControl.verifyAudienceSealKey(payload, ruleSet);
  }

  private static async validateAudiencePayload(
    message: RecordsWriteMessage,
    dataBytes: Uint8Array,
  ): Promise<ValidatedAudiencePayload> {
    if (message.encryption !== undefined) {
      throw new DwnError(
        DwnErrorCode.EncryptionControlValidateUnexpectedRecord,
        'audience control records must be plaintext.'
      );
    }

    const dataObject = JSON.parse(Encoder.bytesToString(dataBytes)) as EncryptionControlAudiencePayload;
    validateJsonSchema('Audience', dataObject);

    const tags = EncryptionControl.getRoleAudienceKeyId(message, 'audience');
    EncryptionControl.verifyAudiencePayloadMatchesTags(dataObject, tags);

    const audienceKeyId = await Encryption.getKeyId(dataObject.publicKeyJwk);
    if (audienceKeyId !== dataObject.keyId) {
      throw new DwnError(
        DwnErrorCode.EncryptionControlValidateAudienceKeyIdMismatch,
        'audience keyId must match publicKeyJwk thumbprint.'
      );
    }

    return { payload: dataObject, tags };
  }

  private static async verifyAudienceSealKey(
    payload: EncryptionControlAudiencePayload,
    ruleSet: ModuleRuleSet,
  ): Promise<void> {
    const sealingKeyId = await Encryption.getKeyId(ruleSet.$keyAgreement!.publicKeyJwk);
    if (Object.is(sealingKeyId, payload.sealedPrivateKey.keyId)) {
      return;
    }

    throw new DwnError(
      DwnErrorCode.EncryptionControlValidateAudienceSealKeyIdMismatch,
      'audience seal keyId must match the role path $keyAgreement public key thumbprint.'
    );
  }

  private static verifyEncryptedDelivery(message: RecordsWriteMessage): void {
    if (message.encryption === undefined) {
      throw new DwnError(
        DwnErrorCode.EncryptionControlValidateUnexpectedRecord,
        'delivery control records must be encrypted.'
      );
    }
  }

  private static verifyInlineControlRecord(message: RecordsWriteMessage): void {
    if (message.descriptor.published === true) {
      throw new DwnError(
        DwnErrorCode.EncryptionControlValidateUnexpectedRecord,
        'encryption control records must not be published.'
      );
    }

    if (message.descriptor.squash !== undefined) {
      throw new DwnError(
        DwnErrorCode.EncryptionControlValidateUnexpectedRecord,
        'encryption control records must not be squash records.'
      );
    }

    if (message.descriptor.parentId !== undefined) {
      throw new DwnError(
        DwnErrorCode.EncryptionControlValidateUnexpectedRecord,
        'encryption control records must not specify parentId.'
      );
    }

    if (message.descriptor.dataSize > DwnConstant.maxDataSizeAllowedToBeEncoded) {
      throw new DwnError(
        DwnErrorCode.EncryptionControlValidateUnexpectedRecord,
        'encryption control records must be small enough for inline validation.'
      );
    }
  }

  private static verifyAudiencePayloadMatchesTags(payload: RoleAudienceKeyId, tags: RoleAudienceKeyId): void {
    if (payload.module !== tags.module ||
        payload.rolePath !== tags.rolePath ||
        payload.contextId !== tags.contextId ||
        payload.keyId !== tags.keyId) {
      throw new DwnError(
        DwnErrorCode.EncryptionControlValidateAudienceTagsMismatch,
        'audience tags must match payload fields.'
      );
    }
  }

  private static async verifyRoleAudienceDefinition(
    tenant: string,
    tags: RoleAudienceKeyId,
    message: RecordsWriteMessage,
    validationStateReader: ValidationStateReader,
    recordType: 'audience' | 'delivery',
  ): Promise<RoleAudienceDefinition> {
    if (tags.module !== message.descriptor.module) {
      const errorCode = recordType === 'audience'
        ? DwnErrorCode.EncryptionControlValidateAudienceTagsMismatch
        : DwnErrorCode.EncryptionControlValidateDeliveryTagsMismatch;
      throw new DwnError(
        errorCode,
        'control record module tag must match descriptor module.'
      );
    }

    return EncryptionControl.resolveRoleAudienceDefinition({
      tenant,
      tags,
      messageTimestamp: message.descriptor.messageTimestamp,
      validationStateReader,
    });
  }

  private static verifyRoleAudienceContext(role: Pick<ResolvedRoleReference, 'parentPhysicalDepth'>, contextId: string): void {
    if (getRoleAudienceContextId(role, contextId) !== contextId) {
      throw new DwnError(DwnErrorCode.EncryptionControlValidateAudienceContextIdInvalid,
        'role audience contextId must identify the role\'s resolved physical parent.');
    }
  }

  /**
   * Resolves the DID whose authority to create the role governs the write. A delegated grant only
   * proves that its grantee signed for its grantor, so it must cover the role path but never
   * authorizes the write by itself: the grantor is evaluated as if it had signed directly.
   */
  private static async resolveEffectiveControlActor(
    tenant: string,
    recordsWrite: RecordsWrite,
    tags: RoleAudienceKeyId,
    validationStateReader: ValidationStateReader,
  ): Promise<EffectiveControlActor> {
    const { authorDelegatedGrant, ownerDelegatedGrant } = recordsWrite.message.authorization;
    if (authorDelegatedGrant !== undefined) {
      await EncryptionControl.verifyDelegatedGrantCoversRole({
        message         : recordsWrite.message,
        delegatedGrant  : PermissionGrant.parse(authorDelegatedGrant),
        expectedGrantor : recordsWrite.author!,
        expectedGrantee : recordsWrite.signer!,
        tags,
        validationStateReader,
      });
    }

    if (ownerDelegatedGrant !== undefined) {
      await EncryptionControl.verifyDelegatedGrantCoversRole({
        message         : recordsWrite.message,
        delegatedGrant  : PermissionGrant.parse(ownerDelegatedGrant),
        expectedGrantor : recordsWrite.owner!,
        expectedGrantee : recordsWrite.ownerSignatureSigner!,
        tags,
        validationStateReader,
      });
    }

    // RecordsWriteHandler has already rejected an owner other than the tenant.
    if (recordsWrite.owner !== undefined) {
      return { did: recordsWrite.owner };
    }

    // As in ordinary write authorization, the tenant needs no grant, so a grant it invokes is not evaluated.
    if (recordsWrite.author === tenant) {
      return { did: tenant };
    }

    const directGrantId = recordsWrite.signaturePayload === undefined
      ? undefined
      : Message.getPermissionGrantId(recordsWrite.signaturePayload);
    if (directGrantId === undefined) {
      return { did: recordsWrite.author };
    }

    const grant = await validationStateReader.fetchGrant(tenant, directGrantId);
    await GrantAuthorization.performBaseValidation({
      incomingMessage : recordsWrite.message,
      expectedGrantor : tenant,
      expectedGrantee : recordsWrite.author!,
      permissionGrant : grant,
      validationStateReader,
    });
    RecordsGrantAuthorization.verifyConditions(recordsWrite.message, grant.conditions);
    return { did: recordsWrite.author, grant };
  }

  private static async verifyDelegatedGrantCoversRole(input: {
    message: RecordsWriteMessage;
    delegatedGrant: PermissionGrant;
    expectedGrantor: string;
    expectedGrantee: string;
    tags: RoleAudienceKeyId;
    validationStateReader: ValidationStateReader;
  }): Promise<void> {
    const { message, delegatedGrant, expectedGrantor, expectedGrantee, tags, validationStateReader } = input;
    await GrantAuthorization.performBaseValidation({
      incomingMessage : message,
      expectedGrantor,
      expectedGrantee,
      permissionGrant : delegatedGrant,
      validationStateReader,
    });
    RecordsGrantAuthorization.verifyConditions(message, delegatedGrant.conditions);
    if (!EncryptionControl.grantCoversRoleCreate(delegatedGrant, tags)) {
      throw new DwnError(
        DwnErrorCode.EncryptionControlValidateAudienceWriterUnauthorized,
        'a delegated grant for a control record must cover the referenced role path.'
      );
    }
  }

  private static async verifyActorCanCreateRole(input: {
    tenant: string;
    actor: EffectiveControlActor;
    tags: RoleAudienceKeyId;
    graph: ResolvedModuleGraph;
    node: ResolvedModuleNode;
    validationStateReader: ValidationStateReader;
    message: RecordsWriteMessage;
  }): Promise<void> {
    const { tenant, actor, tags, graph, node, validationStateReader, message } = input;
    const signaturePayload = Jws.decodePlainObjectPayload(message.authorization.signature);
    if (await EncryptionControl.actorCanCreateRole({
      tenant,
      actor,
      tags,
      graph,
      node,
      validationStateReader,
      invokedRole           : signaturePayload.moduleRole,
      rejectPrunedAncestors : true,
    })) {
      return;
    }

    throw new DwnError(
      DwnErrorCode.EncryptionControlValidateAudienceWriterUnauthorized,
      'control records must be written by a DID authorized to create the referenced role.'
    );
  }

  private static async actorCanCreateRole(input: {
    tenant: string;
    actor: EffectiveControlActor;
    tags: RoleAudienceKeyId;
    graph: ResolvedModuleGraph;
    node: ResolvedModuleNode;
    validationStateReader: ValidationStateReader;
    invokedRole: string | undefined;
    rejectPrunedAncestors?: boolean;
  }): Promise<boolean> {
    const {
      tenant,
      actor,
      tags,
      graph,
      node,
      validationStateReader,
      invokedRole,
      rejectPrunedAncestors = false,
    } = input;
    if (actor.did === tenant) {
      return true;
    }

    if (actor.did === undefined) {
      return false;
    }

    if (actor.grant !== undefined && EncryptionControl.grantCoversRoleCreate(actor.grant, tags)) {
      return true;
    }

    const recordChain = await EncryptionControl.constructRoleParentChain({
      tenant,
      tags,
      node,
      validationStateReader,
      rejectPrunedAncestors,
    });
    if (recordChain === undefined) {
      return false;
    }
    for (const action of node.actions) {
      const actionRule = action.rule;
      if (!actionRule.can.includes(ModuleAction.Create)) {
        continue;
      }

      if (actionRule.who === ModuleActor.Anyone) {
        return true;
      }

      if (await EncryptionControl.roleRuleAllowsActor(
        tenant,
        actor.did,
        action,
        tags.contextId,
        graph,
        validationStateReader,
        invokedRole,
      )) {
        return true;
      }

      if (await checkActor(actor.did, action, recordChain)) {
        return true;
      }
    }

    return false;
  }

  private static async verifyDeliveryRecipientAuthority(input: {
    tenant: string;
    message: RecordsWriteMessage;
    tags: EncryptionControlDeliveryTags;
    graph: ResolvedModuleGraph;
    validationStateReader: ValidationStateReader;
  }): Promise<void> {
    const { tags } = input;

    if (tags.recipientAuthority !== EncryptionControlDeliveryRecipientAuthority.RoleHolder) {
      throw new DwnError(
        DwnErrorCode.EncryptionControlValidateDeliveryRecipientAuthorityInvalid,
        `unsupported delivery recipient authority '${tags.recipientAuthority}'.`
      );
    }

    if (!await EncryptionControl.deliveryRecipientIsRoleHolder(input)) {
      throw new DwnError(
        DwnErrorCode.EncryptionControlValidateDeliveryRecipientRoleRecordMissing,
        'delivery recipient role record is missing.'
      );
    }
  }

  private static async deliveryRecipientIsRoleHolder(input: {
    tenant: string;
    message: RecordsWriteMessage;
    tags: EncryptionControlDeliveryTags;
    graph: ResolvedModuleGraph;
    validationStateReader: ValidationStateReader;
  }): Promise<boolean> {
    const role = input.graph.resolveInvokedRole(input.tags.rolePath);
    return EncryptionControl.hasRoleRecord(
      input.tenant, input.message.descriptor.recipient!, role, input.tags.contextId, input.validationStateReader,
    );
  }

  private static grantCoversRoleCreate(grant: PermissionGrant, tags: RoleAudienceKeyId): boolean {
    const scope = grant.scope as RecordsPermissionScope;
    if (scope.interface !== DwnInterfaceName.Records || scope.method !== DwnMethodName.Write) {
      return false;
    }

    return PermissionScopeMatcher.matches(scope, {
      module     : tags.module,
      modulePath : tags.rolePath,
    });
  }

  private static async canEnumerateAudience(input: {
    tenant: string;
    requester: string;
    incomingMessage: ControlReadMessage;
    tags: RoleAudienceKeyId;
    validationStateReader: ValidationStateReader;
    cache?: ControlReadCache;
  }): Promise<boolean> {
    const {
      tenant, requester, incomingMessage, tags, validationStateReader, cache,
    } = input;
    const { author, delegatedGrant, tenantGrant } = await EncryptionControl.getControlReadGrants({
      tenant,
      requester,
      incomingMessage,
      validationStateReader,
      cache,
    });
    if (author === undefined) {
      return false;
    }

    // As with control writes, a delegated grant only proves who signed for the author: it must
    // cover the role path, while authority to enumerate is evaluated for the author.
    if (delegatedGrant !== undefined && !EncryptionControl.grantCoversAudienceEnumeration(delegatedGrant, tags)) {
      return false;
    }

    if (author === tenant) {
      return true;
    }

    if (tenantGrant !== undefined && EncryptionControl.grantCoversAudienceEnumeration(tenantGrant, tags)) {
      return true;
    }

    const { graph, node } = await EncryptionControl.resolveRoleAudienceDefinition({
      tenant,
      tags,
      messageTimestamp: incomingMessage.descriptor.messageTimestamp,
      validationStateReader,
      cache,
    });
    const invokedRole = EncryptionControl.getInvokedRole(incomingMessage, cache);

    return EncryptionControl.actorCanCreateRole({
      tenant,
      actor: { did: author },
      tags,
      graph,
      node,
      validationStateReader,
      invokedRole,
    });
  }

  /**
   * Unlike audience enumeration, delivery reads follow the spec's grant-party rule rather than the
   * author's own rights: a covering grant reaches only deliveries addressed to its grantor or grantee.
   * A delegate therefore reads only its grantor's own deliveries, even when the grantor is the tenant.
   */
  private static async canReadDeliveryByDelegatedGrant(input: {
    tenant: string;
    incomingMessage: ControlReadMessage;
    requester: string;
    recordsWriteMessage: RecordsWriteMessage;
    tags: EncryptionControlDeliveryTags;
    validationStateReader: ValidationStateReader;
    cache?: ControlReadCache;
  }): Promise<boolean> {
    const { tenant, incomingMessage, requester, recordsWriteMessage, tags, validationStateReader, cache } = input;
    const { delegatedGrant, tenantGrant } = await EncryptionControl.getControlReadGrants({
      tenant,
      requester,
      incomingMessage,
      validationStateReader,
      cache,
    });
    const recipient = recordsWriteMessage.descriptor.recipient;
    let moduleDefinition: ModuleDefinition | undefined;

    const grantCoversDeliveredRole = async (grant: PermissionGrant): Promise<boolean> => {
      if (!isGrantKeyEligibleRecordsScope(grant.scope) || grant.scope.method !== DwnMethodName.Read) {
        return false;
      }

      const deliveredScope = {
        module     : tags.module,
        modulePath : tags.rolePath,
      };
      if (grantKeyScopeCoversDeliveredScope({ grantScope: grant.scope, deliveredScope })) {
        return true;
      }

      moduleDefinition ??= await EncryptionControl.getModuleDefinition({
        tenant,
        moduleUri        : tags.module,
        messageTimestamp : incomingMessage.descriptor.messageTimestamp,
        validationStateReader,
        cache,
      });
      return grantKeyScopeCoversDeliveredScope({
        grantScope: grant.scope,
        deliveredScope,
        moduleDefinition,
      });
    };

    const primaryGrant = delegatedGrant ?? tenantGrant;
    if (primaryGrant === undefined) {
      return false;
    }
    if (recipient !== primaryGrant.grantor && recipient !== primaryGrant.grantee) {
      return false;
    }
    if (!await grantCoversDeliveredRole(primaryGrant)) {
      return false;
    }
    return delegatedGrant === undefined || tenantGrant === undefined || await grantCoversDeliveredRole(tenantGrant);
  }

  private static getControlReadGrants(input: {
    tenant: string;
    requester: string;
    incomingMessage: ControlReadMessage;
    validationStateReader: ValidationStateReader;
    cache?: ControlReadCache;
  }): Promise<ResolvedControlReadGrants> {
    if (input.cache !== undefined) {
      input.cache.grantsPromise ??= EncryptionControl.resolveControlReadGrants(input);
      return input.cache.grantsPromise;
    }

    return EncryptionControl.resolveControlReadGrants(input);
  }

  private static getInvokedRole(incomingMessage: ControlReadMessage, cache?: ControlReadCache): string | undefined {
    if (cache?.invokedRoleDecoded === true) {
      return cache.invokedRole;
    }

    const invokedRole = incomingMessage.authorization === undefined
      ? undefined
      : Jws.decodePlainObjectPayload(incomingMessage.authorization.signature).moduleRole;
    if (cache !== undefined) {
      cache.invokedRole = invokedRole;
      cache.invokedRoleDecoded = true;
    }

    return invokedRole;
  }

  private static getModuleGraph(input: {
    tenant: string;
    moduleUri: string;
    messageTimestamp: string;
    validationStateReader: ValidationStateReader;
    cache?: ControlReadCache;
  }): Promise<ResolvedModuleGraph> {
    const { tenant, moduleUri, messageTimestamp, validationStateReader, cache } = input;
    if (cache === undefined) {
      return loadModuleGraph(tenant, moduleUri, validationStateReader, messageTimestamp);
    }

    let graphPromise = cache.moduleGraphsByUri.get(moduleUri);
    if (graphPromise === undefined) {
      graphPromise = loadModuleGraph(tenant, moduleUri, validationStateReader, messageTimestamp);
      cache.moduleGraphsByUri.set(moduleUri, graphPromise);
    }
    return graphPromise;
  }

  private static getModuleDefinition(input: {
    tenant: string;
    moduleUri: string;
    messageTimestamp: string;
    validationStateReader: ValidationStateReader;
    cache?: ControlReadCache;
  }): Promise<ModuleDefinition> {
    const { tenant, moduleUri, messageTimestamp, validationStateReader, cache } = input;
    if (cache === undefined) {
      return validationStateReader.fetchModuleDefinition(tenant, moduleUri, messageTimestamp);
    }

    let definitionPromise = cache.moduleDefinitionsByUri.get(moduleUri);
    if (definitionPromise === undefined) {
      definitionPromise = validationStateReader.fetchModuleDefinition(tenant, moduleUri, messageTimestamp);
      cache.moduleDefinitionsByUri.set(moduleUri, definitionPromise);
    }
    return definitionPromise;
  }

  private static async resolveControlReadGrants(input: {
    tenant: string;
    requester: string;
    incomingMessage: ControlReadMessage;
    validationStateReader: ValidationStateReader;
  }): Promise<ResolvedControlReadGrants> {
    const author = Message.getAuthor(input.incomingMessage);
    if (author === undefined) {
      return { author: undefined };
    }

    let delegatedGrant: PermissionGrant | undefined;
    if (Message.isSignedByAuthorDelegate(input.incomingMessage)) {
      delegatedGrant = PermissionGrant.parse(input.incomingMessage.authorization!.authorDelegatedGrant!);
      await GrantAuthorization.performBaseValidation({
        incomingMessage       : input.incomingMessage,
        expectedGrantor       : author,
        expectedGrantee       : input.requester,
        permissionGrant       : delegatedGrant,
        validationStateReader : input.validationStateReader,
      });
    }

    const { descriptor } = input.incomingMessage;
    const grantId = 'permissionGrantId' in descriptor ? descriptor.permissionGrantId : undefined;
    if (grantId === undefined || author === input.tenant) {
      return { author, delegatedGrant };
    }

    const tenantGrant = await input.validationStateReader.fetchGrant(input.tenant, grantId);
    await GrantAuthorization.performBaseValidation({
      incomingMessage       : input.incomingMessage,
      expectedGrantor       : input.tenant,
      expectedGrantee       : author,
      permissionGrant       : tenantGrant,
      validationStateReader : input.validationStateReader,
    });
    return { author, delegatedGrant, tenantGrant };
  }

  private static grantCoversAudienceEnumeration(grant: PermissionGrant, tags: RoleAudienceKeyId): boolean {
    const scope = grant.scope as RecordsPermissionScope;
    if (scope.interface !== DwnInterfaceName.Records || scope.method !== DwnMethodName.Read) {
      return false;
    }

    return PermissionScopeMatcher.matches(scope, {
      module     : tags.module,
      modulePath : tags.rolePath,
    });
  }

  private static async resolveRoleAudienceDefinition(input: {
    tenant: string;
    tags: RoleAudienceKeyId;
    messageTimestamp: string;
    validationStateReader: ValidationStateReader;
    cache?: ControlReadCache;
  }): Promise<RoleAudienceDefinition> {
    const { tenant, tags, messageTimestamp, validationStateReader, cache } = input;
    const graph = await EncryptionControl.getModuleGraph({
      tenant,
      moduleUri: tags.module,
      messageTimestamp,
      validationStateReader,
      cache,
    });
    const node = graph.nodesByDeclaredPath.get(tags.rolePath);
    if (node?.kind !== 'record' || node.ruleSet.$role !== true || node.ruleSet.$keyAgreement === undefined) {
      throw new DwnError(DwnErrorCode.EncryptionControlValidateAudienceRolePathInvalid,
        `role audience path '${tags.rolePath}' must be a locally owned role path with $keyAgreement.`);
    }
    EncryptionControl.verifyRoleAudienceContext(node, tags.contextId);
    return { graph, node, moduleDefinition: graph.definitionsByUri.get(tags.module)!, ruleSet: node.ruleSet };
  }

  private static async constructRoleParentChain(input: {
    tenant: string;
    tags: RoleAudienceKeyId;
    node: ResolvedModuleNode;
    validationStateReader: ValidationStateReader;
    rejectPrunedAncestors: boolean;
  }): Promise<RecordsWriteMessage[] | undefined> {
    const { tenant, tags, node, validationStateReader, rejectPrunedAncestors } = input;
    if (node.physicalAncestors.length === 0) {
      return [];
    }

    // Callers validate non-empty `tags.contextId` via `verifyRoleAudienceContext()` before calling this helper.
    const parentRecordId = tags.contextId.split('/').at(-1)!;
    const recordChain = await validationStateReader.constructRecordChain(tenant, parentRecordId);
    if (recordChain.length !== node.physicalAncestors.length || recordChain.at(-1)!.contextId !== tags.contextId) {
      return undefined;
    }

    for (let i = 0; i < node.physicalAncestors.length; i += 1) {
      const ancestor = node.physicalAncestors[i];
      const record = recordChain[i];
      if (record.descriptor.module !== ancestor.owningModuleUri ||
          record.descriptor.modulePath !== ancestor.owningModulePath) {
        return undefined;
      }

      if (rejectPrunedAncestors && await validationStateReader.isRecordPruned(tenant, record.recordId)) {
        return undefined;
      }
    }

    return recordChain;
  }

  private static async roleRuleAllowsActor(
    tenant: string,
    actor: string,
    action: ResolvedModuleAction,
    contextId: string,
    graph: ResolvedModuleGraph,
    validationStateReader: ValidationStateReader,
    invokedRole: string | undefined,
  ): Promise<boolean> {
    const expected = action.resolvedRole;
    if (expected === undefined || invokedRole === undefined) {
      return false;
    }
    let invoked;
    try {
      invoked = graph.resolveInvokedRole(invokedRole);
    } catch (error) {
      if (error instanceof DwnError && [
        DwnErrorCode.ModulesConfigureInvalidRefAlias,
        DwnErrorCode.ModulesConfigureInvalidRefModulePath,
        DwnErrorCode.ModulesConfigureRoleDoesNotExistAtGivenPath,
      ].includes(error.code as DwnErrorCode)) {
        return false;
      }
      throw error;
    }
    if (expected.owningModuleUri !== invoked.owningModuleUri || expected.owningModulePath !== invoked.owningModulePath) {
      return false;
    }
    return EncryptionControl.hasRoleRecord(tenant, actor, invoked, contextId, validationStateReader);
  }

  private static async hasRoleRecord(
    tenant: string,
    actor: string,
    role: ResolvedRoleReference,
    contextId: string,
    validationStateReader: ValidationStateReader,
  ): Promise<boolean> {
    const contextIdPrefix = getRoleContextPrefix(role, contextId);
    if (role.parentPhysicalDepth > 0 && contextIdPrefix === undefined) {
      return false;
    }
    return validationStateReader.hasMatchingRoleRecord({
      tenant,
      module     : role.owningModuleUri,
      modulePath : role.owningModulePath,
      recipient  : actor,
      contextIdPrefix,
    });
  }

  private static getRoleAudienceKeyId(message: RecordsWriteMessage, recordType: 'audience' | 'delivery'): RoleAudienceKeyId {
    return {
      module    : EncryptionControl.getRequiredStringTag(message, 'module', recordType),
      rolePath  : EncryptionControl.getRequiredStringTag(message, 'rolePath', recordType),
      contextId : EncryptionControl.getRequiredStringTag(message, 'contextId', recordType),
      keyId     : EncryptionControl.getRequiredStringTag(message, 'keyId', recordType),
    };
  }

  private static getDeliveryTags(message: RecordsWriteMessage): EncryptionControlDeliveryTags {
    const tags = EncryptionControl.getRoleAudienceKeyId(message, 'delivery');
    return {
      ...tags,
      recipientAuthority: EncryptionControl.getRequiredStringTag(message, 'recipientAuthority', 'delivery') as EncryptionControlDeliveryTags['recipientAuthority'],
    };
  }

  private static getRecordType(message: RecordsWriteMessage): 'audience' | 'delivery' {
    return message.descriptor.modulePath === ENCRYPTION_CONTROL_DELIVERY_PATH ? 'delivery' : 'audience';
  }

  private static async isVisibleControlRecord<T extends RecordsWriteMessage>(input: ControlRecordVisibilityInput<T>): Promise<boolean> {
    if (!EncryptionControl.isControlMessage(input.recordsWriteMessage)) {
      return true;
    }

    try {
      return await EncryptionControl.canReadWithCache({
        tenant                : input.tenant,
        incomingMessage       : input.incomingMessage,
        requester             : input.requester,
        recordsWriteMessage   : input.recordsWriteMessage,
        validationStateReader : input.validationStateReader,
        cache                 : input.cache,
      });
    } catch (error) {
      if (error instanceof DwnError) {
        return false;
      }
      throw error;
    }
  }

  private static exactAudienceFilterMatchesRecord(filter: RecordsFilter, tags: RoleAudienceKeyId, recordId: string): boolean {
    if (filter.recordId === recordId) {
      return true;
    }

    const tuple = EncryptionControl.getExactAudienceFilterTuple(filter);
    if (tuple === undefined) {
      return false;
    }

    return tuple.module === tags.module &&
      tuple.rolePath === tags.rolePath &&
      tuple.contextId === tags.contextId &&
      (tuple.keyId === undefined || tuple.keyId === tags.keyId);
  }

  private static getExactAudienceFilterTuple(filter: RecordsFilter): ExactAudienceFilterTuple | undefined {
    if (filter.module === undefined || filter.modulePath !== ENCRYPTION_CONTROL_AUDIENCE_PATH) {
      return undefined;
    }

    const module = EncryptionControl.getExactFilterTag(filter, 'module');
    const rolePath = EncryptionControl.getExactFilterTag(filter, 'rolePath');
    const contextId = EncryptionControl.getExactFilterTag(filter, 'contextId');
    if (module !== filter.module || rolePath === undefined || contextId === undefined) {
      return undefined;
    }

    const keyId = EncryptionControl.getExactFilterTag(filter, 'keyId');
    if (keyId === undefined) {
      return { module, rolePath, contextId };
    }

    return { module, rolePath, contextId, keyId };
  }

  private static exactAudienceRequestMatchesRecord(
    incomingMessage: ControlReadMessage,
    tags: RoleAudienceKeyId,
    recordId: string,
  ): boolean {
    const { descriptor } = incomingMessage;
    if ('filter' in descriptor) {
      return EncryptionControl.exactAudienceFilterMatchesRecord(descriptor.filter, tags, recordId);
    }

    return false;
  }

  private static getExactFilterTag(filter: RecordsFilter, tag: string): string | undefined {
    const value = filter.tags?.[tag];
    return typeof value === 'string' ? value : undefined;
  }

  private static async queryStoredAudienceRecordsForTuple(input: {
    messageStore: MessageStore;
    tenant: string;
    module: string;
    rolePath: string;
    contextId: string;
  }): Promise<RecordsWriteMessage[]> {
    const filter: Filter = {
      interface         : DwnInterfaceName.Records,
      method            : DwnMethodName.Write,
      isLatestBaseState : true,
      module            : input.module,
      modulePath        : ENCRYPTION_CONTROL_AUDIENCE_PATH,
      'tag.module'      : input.module,
      'tag.rolePath'    : input.rolePath,
      'tag.contextId'   : input.contextId,
    };
    const { messages } = await input.messageStore.query(input.tenant, [filter], { dateCreated: SortDirection.Ascending });
    return messages.filter(Records.isRecordsWrite);
  }

  private static async resolveCurrentAudienceRecordId(input: {
    messageStore: MessageStore;
    tenant: string;
    module: string;
    rolePath: string;
    contextId: string;
    currentAudienceRecordIdCache?: Map<string, string | undefined>;
  }): Promise<string | undefined> {
    const tupleKey = EncryptionControl.getAudienceTupleKey(input);
    if (input.currentAudienceRecordIdCache?.has(tupleKey) === true) {
      return input.currentAudienceRecordIdCache.get(tupleKey);
    }

    const current = await EncryptionControl.resolveCurrentAudienceRecord(input);
    const currentRecordId = current?.recordId;
    input.currentAudienceRecordIdCache?.set(tupleKey, currentRecordId);
    return currentRecordId;
  }

  private static shouldProjectAudienceRecord(message: RecordsWriteMessage, bypassFilters: Filter[]): boolean {
    return EncryptionControl.isAudienceControlMessage(message) &&
      !bypassFilters.some((filter): boolean => EncryptionControl.audienceProjectionBypassFilterMatchesRecord(filter, message));
  }

  private static audienceProjectionBypassFilterMatchesRecord(filter: Filter, message: RecordsWriteMessage): boolean {
    if (filter.recordId === message.recordId) {
      return true;
    }

    const tags = EncryptionControl.getRoleAudienceKeyId(message, 'audience');
    return filter.module === tags.module &&
      filter.modulePath === ENCRYPTION_CONTROL_AUDIENCE_PATH &&
      filter['tag.module'] === tags.module &&
      filter['tag.rolePath'] === tags.rolePath &&
      filter['tag.contextId'] === tags.contextId &&
      filter['tag.keyId'] === tags.keyId;
  }

  private static getAudienceTupleKey(input: AudienceTuple): string {
    return JSON.stringify([input.module, input.rolePath, input.contextId]);
  }

  private static parseAudienceTupleKey(key: string): AudienceTuple {
    const [module, rolePath, contextId] = JSON.parse(key) as string[];
    return { module, rolePath, contextId };
  }

  public static compareAudienceProjectionCandidates(
    tenant: string,
    left: RecordsWriteMessage,
    right: RecordsWriteMessage,
  ): number {
    const leftIsTenantSigned = Message.getSigner(left) === tenant;
    const rightIsTenantSigned = Message.getSigner(right) === tenant;
    if (leftIsTenantSigned !== rightIsTenantSigned) {
      return leftIsTenantSigned ? -1 : 1;
    }

    const dateComparison = lexicographicalCompare(left.descriptor.dateCreated, right.descriptor.dateCreated);
    if (dateComparison !== 0) {
      return dateComparison;
    }

    return lexicographicalCompare(left.recordId, right.recordId);
  }

  private static getRequiredStringTag(message: RecordsWriteMessage, tag: string, recordType: 'audience' | 'delivery'): string {
    const value = message.descriptor.tags?.[tag];
    if (typeof value !== 'string') {
      const errorCode = recordType === 'audience'
        ? DwnErrorCode.EncryptionControlValidateAudienceMissingRequiredTag
        : DwnErrorCode.EncryptionControlValidateDeliveryMissingRequiredTag;
      throw new DwnError(
        errorCode,
        `${recordType} control records must include string tag '${tag}'.`
      );
    }

    return value;
  }
}
