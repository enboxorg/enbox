import type { RecordsWrite } from '../interfaces/records-write.js';
import type { RecordsWriteMessage } from '../types/records-types.js';
import type { ResolvedModuleNode } from './module-graph.js';
import type { ValidationStateReader } from '../types/validation-state-reader.js';
import type { ContextKeyEncryption, SourceRoleAudienceKeyEncryption } from '../utils/encryption.js';
import type { ModuleDefinition, ModuleRuleSet, ModuleType, ModuleTypes } from '../types/modules-types.js';

import { getRoleAudienceContextId } from './module-role-records.js';
import { KeyDerivationScheme } from '../utils/hd-key.js';
import { ModuleAction } from '../types/modules-types.js';
import { Records } from '../utils/records.js';
import { validateModuleTags } from '../utils/module-tags.js';
import { CONTEXT_DERIVATION_SCHEME, Encryption, ROLE_AUDIENCE_DERIVATION_SCHEME } from '../utils/encryption.js';
import { DwnError, DwnErrorCode } from './dwn-error.js';
import { ENCRYPTION_MODULE_GRANT_KEY_PATH, ENCRYPTION_MODULE_URI } from './constants.js';
import { getPublishableAncestorPath, getTypeName } from '../utils/modules.js';

type ExpectedContextWrap = {
  module: string;
  contextPath: string;
  contextId: string;
  keyId?: string;
};

type ResolvedRoleAudience = {
  contextId: string;
  module: string;
  rolePath: string;
};

type RoleAudienceEntryValidationResult = {
  hasAudience: boolean;
  hasEntry: boolean;
};

/**
 * Verifies the `modulePath` declared in the given message matches the path of actual record chain.
 * For cross-module composition, the parent record may belong to a different module (resolved via `$ref` in the composing module).
 * @throws {DwnError} if fails verification.
 */
export async function verifyModulePathAndContextId(
  tenant: string,
  inboundMessage: RecordsWrite,
  validationStateReader: ValidationStateReader,
  node: ResolvedModuleNode,
): Promise<void> {
  const { parentId, modulePath } = inboundMessage.message.descriptor;
  const expectedParent = node.expectedParent;
  if (parentId === undefined) {
    if (expectedParent !== undefined) {
      throw new DwnError(DwnErrorCode.ModuleAuthorizationParentlessIncorrectModulePath,
        `declared module path '${modulePath}' requires a physical parent.`);
    }
    return;
  }
  if (expectedParent === undefined) {
    throw new DwnError(DwnErrorCode.ModuleAuthorizationIncorrectModulePath,
      `root module path '${modulePath}' cannot have a parent.`);
  }
  const parentMessage = await validationStateReader.fetchParentRecord({
    tenant,
    parentModuleUri: expectedParent.owningModuleUri,
    parentId,
  });
  if (parentMessage === undefined) {
    throw new DwnError(DwnErrorCode.ModuleAuthorizationParentRecordNotFound,
      `could not find parent record '${parentId}' in module '${expectedParent.owningModuleUri}' for '${modulePath}'.`);
  }
  if (parentMessage.descriptor.module !== expectedParent.owningModuleUri ||
      parentMessage.descriptor.modulePath !== expectedParent.owningModulePath) {
    throw new DwnError(DwnErrorCode.ModuleAuthorizationIncorrectModulePath,
      `parent record does not match the resolved parent of module path '${modulePath}'.`);
  }
  const expectedContextId = `${parentMessage.contextId}/${inboundMessage.message.recordId}`;
  if (inboundMessage.message.contextId !== expectedContextId) {
    throw new DwnError(DwnErrorCode.ModuleAuthorizationIncorrectContextId,
      `declared contextId '${inboundMessage.message.contextId}' is not expected context '${expectedContextId}'.`);
  }
}

/**
 * Verifies the `dataFormat` and `schema` declared in the given message (if it is a RecordsWrite) matches dataFormat
 * and schema of the type in the given module.
 * @throws {DwnError} if fails verification.
 */
export function verifyType(
  inboundMessage: RecordsWriteMessage,
  moduleTypes: ModuleTypes,
  typeName?: string,
): ModuleType {
  const declaredTypeName = typeName ?? getTypeName(inboundMessage.descriptor.modulePath);
  const typeNames = Object.keys(moduleTypes);

  if (!typeNames.includes(declaredTypeName)) {
    throw new DwnError(DwnErrorCode.ModuleAuthorizationInvalidType,
      `record with type ${declaredTypeName} not allowed in module`);
  }

  const moduleType: ModuleType = moduleTypes[declaredTypeName];

  // no `schema` specified in module definition means that any schema is allowed
  const { schema } = inboundMessage.descriptor;
  if (moduleType.schema !== undefined && moduleType.schema !== schema) {
    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationInvalidSchema,
      `type '${declaredTypeName}' must have schema '${moduleType.schema}', \
      instead has '${schema}'`
    );
  }

  // no `dataFormats` specified in module definition means that all dataFormats are allowed
  const { dataFormat } = inboundMessage.descriptor;
  if (moduleType.dataFormats !== undefined && !moduleType.dataFormats.includes(dataFormat)) {
    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationIncorrectDataFormat,
      `type '${declaredTypeName}' must have data format in (${moduleType.dataFormats}), \
      instead has '${dataFormat}'`
    );
  }

  // enforce encryption when the module type requires it
  if (moduleType.encryptionRequired === true && inboundMessage.encryption === undefined) {
    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationEncryptionRequired,
      `type '${declaredTypeName}' requires encryption but message has no encryption metadata`
    );
  }

  if (moduleType.encryptionRequired !== true && inboundMessage.encryption !== undefined) {
    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationEncryptionNotAllowed,
      `type '${declaredTypeName}' requires plaintext but message has encryption metadata`
    );
  }

  return moduleType;
}

export async function verifyModulePathEncryptionIfNeeded(
  tenant: string,
  inboundMessage: RecordsWriteMessage,
  moduleDefinition: ModuleDefinition,
  resolvedNode: ResolvedModuleNode,
  moduleType: ModuleType,
  validationStateReader: ValidationStateReader,
): Promise<void> {
  if (moduleType.encryptionRequired !== true) {
    return;
  }

  const ruleSet = resolvedNode.ruleSet;
  if (ruleSet?.$keyAgreement?.publicKeyJwk === undefined) {
    const usesDynamicCoreRecipientKey = moduleDefinition.module === ENCRYPTION_MODULE_URI &&
      inboundMessage.descriptor.modulePath === ENCRYPTION_MODULE_GRANT_KEY_PATH;
    if (usesDynamicCoreRecipientKey) {
      verifyPublishableEncryptionPolicy(inboundMessage, moduleDefinition, resolvedNode, undefined);
      return;
    }

    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationEncryptionKeyAgreementMissing,
      `encrypted module path '${inboundMessage.descriptor.modulePath}' has no $keyAgreement`
    );
  }

  const publicKeyJwk = ruleSet.$keyAgreement.publicKeyJwk;
  const keyId = await Encryption.getKeyId(publicKeyJwk);
  const hasModulePathEntry = inboundMessage.encryption!.keyEncryption.some((entry): boolean =>
    entry.derivationScheme === KeyDerivationScheme.ModulePath && entry.keyId === keyId
  );

  if (!hasModulePathEntry) {
    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationEncryptionModulePathEntryMissing,
      `encrypted record is missing a modulePath keyEncryption entry for '${inboundMessage.descriptor.modulePath}'`
    );
  }

  verifyPublishableEncryptionPolicy(inboundMessage, moduleDefinition, resolvedNode, keyId);
  await verifyRoleAudienceEncryptionIfNeeded(tenant, inboundMessage, resolvedNode, validationStateReader);
}

/**
 * Config-owned publishable encryption checks shared by live admission and stored-initial-write
 * revalidation. Performs zero parent store reads — derives the single expected context wrap purely
 * from `moduleDefinition` and `inboundMessage.contextId`.
 */
function verifyPublishableEncryptionPolicy(
  inboundMessage: RecordsWriteMessage,
  moduleDefinition: ModuleDefinition,
  resolvedNode: ResolvedModuleNode,
  pathKeyAgreementKeyId: string | undefined,
): void {
  const encryption = inboundMessage.encryption!;
  const publishable = resolvedNode.ruleSet.$publishable;
  const contextEntries = encryption.keyEncryption.filter(
    (entry): entry is ContextKeyEncryption => entry.derivationScheme === CONTEXT_DERIVATION_SCHEME
  );

  if (publishable !== true) {
    const modulePath = inboundMessage.descriptor.modulePath;
    const reason = publishable === 'inherit'
      ? `$publishable: 'inherit' module path '${modulePath}'`
      : `encrypted module path '${modulePath}' without $publishable: true`;
    verifyDisallowedPublishableFields(inboundMessage, reason);

    if (publishable === undefined) {
      if (contextEntries.length > 0) {
        throw new DwnError(
          DwnErrorCode.ModuleAuthorizationEncryptionContextEntryNotAllowed,
          `derivationScheme: 'context' keyEncryption entries are not allowed on module path '${modulePath}' without $publishable.`
        );
      }
      return;
    }

    const expectedAncestor = buildExpectedAncestorContextWrap(inboundMessage, moduleDefinition, resolvedNode);
    verifySingleContextWrap(contextEntries, expectedAncestor, modulePath);
    return;
  }

  verifyDirectPublishableEncryption(inboundMessage, contextEntries, pathKeyAgreementKeyId);
}

function verifyDisallowedPublishableFields(
  inboundMessage: RecordsWriteMessage,
  reason: string,
): void {
  const encryption = inboundMessage.encryption!;
  if (inboundMessage.descriptor.published === true) {
    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationEncryptionPublishNotAllowed,
      `published: true is not allowed on ${reason}.`
    );
  }
  if (encryption.contextKey !== undefined) {
    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationEncryptionContextKeyNotAllowed,
      `encryption.contextKey is not allowed on ${reason}.`
    );
  }
}

function verifyDirectPublishableEncryption(
  inboundMessage: RecordsWriteMessage,
  contextEntries: readonly ContextKeyEncryption[],
  pathKeyAgreementKeyId: string | undefined,
): void {
  const encryption = inboundMessage.encryption!;
  const modulePath = inboundMessage.descriptor.modulePath;
  const contextKey = encryption.contextKey;
  if (contextKey === undefined) {
    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationEncryptionContextKeyMissing,
      `encrypted $publishable: true record at '${modulePath}' is missing encryption.contextKey.`
    );
  }

  if (contextKey.sealedPrivateKey.keyId !== pathKeyAgreementKeyId) {
    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationEncryptionContextKeySealMismatch,
      `encryption.contextKey.sealedPrivateKey.keyId '${contextKey.sealedPrivateKey.keyId}' ` +
      `does not match $keyAgreement keyId '${pathKeyAgreementKeyId}' for module path '${modulePath}'.`
    );
  }

  if (inboundMessage.descriptor.published === true) {
    const publicKeys = encryption.publicKeys;
    if (publicKeys === undefined || publicKeys.length === 0 || !publicKeys.every((pk): boolean => pk.keyId === contextKey.keyId)) {
      throw new DwnError(
        DwnErrorCode.ModuleAuthorizationEncryptionPublicKeysMissing,
        `published: true on encrypted $publishable: true path '${modulePath}' requires encryption.publicKeys matching contextKey.keyId.`
      );
    }
  } else if (encryption.publicKeys !== undefined) {
    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationEncryptionPublicKeysNotAllowed,
      `encryption.publicKeys is not allowed when descriptor.published is not true on '${modulePath}'.`
    );
  }

  verifySingleContextWrap(contextEntries, {
    module      : inboundMessage.descriptor.module,
    contextPath : modulePath,
    contextId   : inboundMessage.contextId,
    keyId       : contextKey.keyId,
  }, modulePath);
}

function buildExpectedAncestorContextWrap(
  inboundMessage: RecordsWriteMessage,
  moduleDefinition: ModuleDefinition,
  resolvedNode: ResolvedModuleNode,
): ExpectedContextWrap {
  const modulePath = inboundMessage.descriptor.modulePath;
  const ancestorPath = getPublishableAncestorPath(moduleDefinition, modulePath);
  if (ancestorPath === undefined) {
    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationEncryptionContextEntryNotAllowed,
      `$publishable: 'inherit' module path '${modulePath}' has no publishable ancestor.`
    );
  }

  const segments = inboundMessage.contextId.split('/');
  if (segments.length !== resolvedNode.physicalDepth || segments.includes('')) {
    if (inboundMessage.descriptor.parentId === undefined && resolvedNode.expectedParent !== undefined) {
      throw new DwnError(
        DwnErrorCode.ModuleAuthorizationParentlessIncorrectModulePath,
        `declared module path '${modulePath}' requires a physical parent.`
      );
    }
    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationIncorrectContextId,
      `declared contextId '${inboundMessage.contextId}' does not match expected depth ${resolvedNode.physicalDepth}.`
    );
  }

  const ancestorDepth = ancestorPath.split('/').length;
  return {
    module      : inboundMessage.descriptor.module,
    contextPath : ancestorPath,
    contextId   : segments.slice(0, ancestorDepth).join('/'),
  };
}

function verifySingleContextWrap(
  contextEntries: readonly ContextKeyEncryption[],
  expected: ExpectedContextWrap,
  modulePath: string,
): void {
  if (contextEntries.length === 0) {
    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationEncryptionContextEntryMissing,
      `missing required derivationScheme: 'context' keyEncryption entry for ` +
      `(${expected.module}, ${expected.contextPath}, ${expected.contextId}) on module path '${modulePath}'.`
    );
  }

  if (contextEntries.length > 1) {
    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationEncryptionContextEntryNotAllowed,
      `expected exactly one derivationScheme: 'context' keyEncryption entry on module path '${modulePath}'.`
    );
  }

  const [entry] = contextEntries;
  if (
    entry.module !== expected.module ||
    entry.contextPath !== expected.contextPath ||
    entry.contextId !== expected.contextId
  ) {
    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationEncryptionContextEntryNotAllowed,
      `unexpected derivationScheme: 'context' keyEncryption entry for ` +
      `(${entry.module}, ${entry.contextPath}, ${entry.contextId}) on module path '${modulePath}'.`
    );
  }

  if (expected.keyId !== undefined && entry.keyId !== expected.keyId) {
    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationEncryptionContextKeyMismatch,
      `context keyEncryption entry for '${modulePath}' (${entry.contextId}) has keyId '${entry.keyId}' ` +
      `which does not match encryption.contextKey.keyId '${expected.keyId}'.`
    );
  }
}

/**
 * Live-ancestry `keyId` binding check for the single `$publishable: true` ancestor of a
 * `$publishable: 'inherit'` record.
 *
 * Runs strictly AFTER `verifyModulePathAndContextId` during live admission (`validateReferentialIntegrity`)
 * and NEVER during stored-initial-write config repair (`validateStoredInitialWrite`).
 * Reads the ancestor's retained `initialWrite` directly via `fetchInitialWrite` so admission works
 * identically when the ancestor is a dataless `204` ancestry stub or soft-deleted (`prune: false`).
 */
export async function verifyPublishableAncestorKeyBindingIfNeeded(
  tenant: string,
  inboundMessage: RecordsWriteMessage,
  moduleDefinition: ModuleDefinition,
  resolvedNode: ResolvedModuleNode,
  moduleType: ModuleType,
  validationStateReader: ValidationStateReader,
): Promise<void> {
  if (moduleType.encryptionRequired !== true || resolvedNode.ruleSet.$publishable !== 'inherit') {
    return;
  }

  const ancestorPath = getPublishableAncestorPath(moduleDefinition, inboundMessage.descriptor.modulePath);
  if (ancestorPath === undefined) {
    return;
  }

  const ancestorDepth = ancestorPath.split('/').length;
  const segments = inboundMessage.contextId.split('/');
  const ancestorRecordId = segments[ancestorDepth - 1];
  const ancestorContextId = segments.slice(0, ancestorDepth).join('/');

  const ancestorInitialWrite = await validationStateReader.fetchInitialWrite(tenant, ancestorRecordId);
  if (ancestorInitialWrite === undefined) {
    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationParentNotFoundConstructingRecordChain,
      `no publishable ancestor found with ID ${ancestorRecordId} when verifying context key binding.`
    );
  }

  const expectedKeyId = ancestorInitialWrite.encryption?.contextKey?.keyId;
  const contextEntry = inboundMessage.encryption!.keyEncryption.find(
    (entry): entry is ContextKeyEncryption => entry.derivationScheme === CONTEXT_DERIVATION_SCHEME
  );

  if (
    expectedKeyId === undefined ||
    ancestorInitialWrite.contextId !== ancestorContextId ||
    contextEntry?.keyId !== expectedKeyId
  ) {
    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationEncryptionContextKeyMismatch,
      `context keyEncryption entry for publishable ancestor '${ancestorPath}' (${ancestorContextId}) ` +
      `has keyId '${contextEntry?.keyId}' which does not match ancestor contextKey.keyId '${expectedKeyId}'.`
    );
  }
}

async function verifyRoleAudienceEncryptionIfNeeded(
  tenant: string,
  inboundMessage: RecordsWriteMessage,
  node: ResolvedModuleNode,
  validationStateReader: ValidationStateReader,
): Promise<void> {
  for (const action of node.actions) {
    if (action.resolvedRole === undefined || !action.rule.can.includes(ModuleAction.Read)) {
      continue;
    }
    const role = action.resolvedRole;
    const contextId = getRoleAudienceContextId(role, inboundMessage.contextId);
    if (contextId === undefined) {
      throw new DwnError(DwnErrorCode.ModuleAuthorizationMissingContextId,
        `could not resolve the encryption audience context for '${role.rawRole}'.`);
    }
    await verifyResolvedRoleAudienceEncryption( // NOSONAR: S9382 — bound storage reads and stop at the first invalid role.
      tenant, inboundMessage, {
        module   : role.owningModuleUri,
        rolePath : role.owningModulePath,
        contextId,
      }, validationStateReader);
  }
}

async function verifyResolvedRoleAudienceEncryption(
  tenant: string,
  inboundMessage: RecordsWriteMessage,
  roleAudience: ResolvedRoleAudience,
  validationStateReader: ValidationStateReader,
): Promise<void> {
  const sourceEntryValidation = await validateSourceRoleAudienceEntry(tenant, roleAudience, inboundMessage, validationStateReader);
  if (sourceEntryValidation.hasAudience) {
    return;
  }

  if (!sourceEntryValidation.hasEntry) {
    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationEncryptionRoleAudienceEntryMissing,
      `encrypted record is missing a roleAudience keyEncryption entry for role '${roleAudience.rolePath}'`
    );
  }

  throw new DwnError(
    DwnErrorCode.ModuleAuthorizationEncryptionRoleAudienceMissing,
    `encrypted record references a missing audience for role '${roleAudience.rolePath}'`
  );
}

async function validateSourceRoleAudienceEntry(
  tenant: string,
  roleAudience: ResolvedRoleAudience,
  inboundMessage: RecordsWriteMessage,
  validationStateReader: ValidationStateReader,
): Promise<RoleAudienceEntryValidationResult> {
  const matchingEntries = inboundMessage.encryption!.keyEncryption.filter((entry): entry is SourceRoleAudienceKeyEncryption =>
    entry.derivationScheme === ROLE_AUDIENCE_DERIVATION_SCHEME &&
    entry.module === roleAudience.module &&
    'rolePath' in entry &&
    entry.rolePath === roleAudience.rolePath
  );

  if (matchingEntries.length === 0) {
    return { hasAudience: false, hasEntry: false };
  }

  for (const matchingEntry of matchingEntries) {
    const matchingAudienceRecords = await validationStateReader.queryAudienceRecords({
      tenant,
      module    : roleAudience.module,
      contextId : roleAudience.contextId,
      rolePath  : roleAudience.rolePath,
      keyId     : matchingEntry.keyId,
    });

    if (matchingAudienceRecords.length > 0) {
      return { hasAudience: true, hasEntry: true };
    }
  }

  return { hasAudience: false, hasEntry: true };
}

/**
 * Verifies that writes adhere to the $size constraints if provided
 * @throws {Error} if size is exceeded.
 */
export function verifySizeLimit(
  incomingMessage: RecordsWrite,
  ruleSet: ModuleRuleSet
): void {
  const { min = 0, max } = ruleSet.$size || {};

  const dataSize = incomingMessage.message.descriptor.dataSize;

  if (dataSize < min) {
    throw new DwnError(DwnErrorCode.ModuleAuthorizationMinSizeInvalid, `data size ${dataSize} is less than allowed ${min}`);
  }

  if (max === undefined) {
    return;
  }

  if (dataSize > max) {
    throw new DwnError(DwnErrorCode.ModuleAuthorizationMaxSizeInvalid, `data size ${dataSize} is more than allowed ${max}`);
  }
}

/**
 * Verifies record tags against the `$tags` schema in the rule set.
 * Checks required tags, additional properties, and schema conformance.
 */
export function verifyTagsIfNeeded(
  incomingMessage: RecordsWrite,
  ruleSet: ModuleRuleSet
): void {
  if (ruleSet.$tags !== undefined) {
    const { tags = {}, module, modulePath } = incomingMessage.message.descriptor;
    const schemaError = validateModuleTags(
      ruleSet.$tags,
      tags,
      `${module}/${modulePath}/$tags`,
    );

    if (schemaError !== undefined) {
      throw new DwnError(DwnErrorCode.ModuleAuthorizationTagsInvalidSchema, `tags schema validation error: ${schemaError}`);
    }
  }
}

/**
 * If the given RecordsWrite is not a role record, this method does nothing and succeeds immediately.
 *
 * Else it verifies the validity of the given `RecordsWrite` as a role record, including:
 * 1. The same role has not been assigned to the same entity/recipient.
 */
export async function verifyAsRoleRecordIfNeeded(
  tenant: string,
  incomingMessage: RecordsWrite,
  node: ResolvedModuleNode,
  validationStateReader: ValidationStateReader,
): Promise<void> {
  if (!node.ruleSet.$role) {
    return;
  }

  // else this is a role record

  const incomingRecordsWrite = incomingMessage;
  const recipient = incomingRecordsWrite.message.descriptor.recipient;
  if (recipient === undefined) {
    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationRoleMissingRecipient,
      'Role records must have a recipient'
    );
  }

  const modulePath = incomingRecordsWrite.message.descriptor.modulePath;
  const parentContextId = Records.getParentContextFromOfContextId(incomingRecordsWrite.message.contextId)!;

  // if this is not the root record, scope the role-record query to the parent context
  const matchingRecords = await validationStateReader.queryLatestRoleRecords({
    tenant,
    module          : incomingRecordsWrite.message.descriptor.module,
    modulePath,
    recipient,
    contextIdPrefix : parentContextId === '' ? undefined : parentContextId,
  });

  const matchingRecordsExceptIncomingRecordId = matchingRecords.filter((recordsWriteMessage: RecordsWriteMessage): boolean =>
    recordsWriteMessage.recordId !== incomingRecordsWrite.message.recordId
  );
  if (matchingRecordsExceptIncomingRecordId.length > 0) {
    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationDuplicateRoleRecipient,
      `DID '${recipient}' is already recipient of a role record at module path '${modulePath} under the parent context ${parentContextId}.`
    );
  }
}

/**
 * Verifies that a `RecordsWrite` with `squash: true` is eligible:
 * 1. The module rule set at the record's `modulePath` must have `$squash: true`.
 * 2. The squash write must be an initial write (a new record, not an update).
 *
 * @throws {DwnError} with `ModuleAuthorizationSquashNotEnabled` if `$squash` is not enabled.
 * @throws {DwnError} with `ModuleAuthorizationSquashNotInitialWrite` if the squash write is not an initial write.
 */
export async function verifySquashEligibility(
  incomingMessage: RecordsWrite,
  ruleSet: ModuleRuleSet,
): Promise<void> {
  const squash = incomingMessage.message.descriptor.squash;

  if (squash !== true) {
    return;
  }

  // squash write must be at a module path with $squash: true
  if (ruleSet.$squash !== true) {
    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationSquashNotEnabled,
      `squash writes are not enabled at module path '${incomingMessage.message.descriptor.modulePath}': ` +
      `rule set must have $squash: true.`
    );
  }

  // squash write must be an initial write (a new record, not an update)
  const isInitialWrite = await incomingMessage.isInitialWrite();
  if (!isInitialWrite) {
    throw new DwnError(
      DwnErrorCode.ModuleAuthorizationSquashNotInitialWrite,
      `squash write must be an initial write (a new record): updates cannot be squash writes.`
    );
  }
}

/**
 * Verifies that an update is not attempted on a record whose module path has `$immutable: true`.
 *
 * Only non-initial writes (updates) are rejected — initial writes are always allowed.
 * `RecordsDelete` is not affected by this check; immutability prevents data mutation, not removal.
 *
 * @throws {DwnError} with `ModuleAuthorizationImmutableRecord` if an update is attempted on an immutable record.
 */
export async function verifyImmutability(
  incomingMessage: RecordsWrite,
  ruleSet: ModuleRuleSet,
): Promise<void> {
  if (ruleSet.$immutable !== true) {
    return;
  }

  const isInitialWrite = await incomingMessage.isInitialWrite();
  if (isInitialWrite) {
    return;
  }

  throw new DwnError(
    DwnErrorCode.ModuleAuthorizationImmutableRecord,
    `record at module path '${incomingMessage.message.descriptor.modulePath}' is immutable: updates are not allowed.`
  );
}
