export type * from './types/agent.js';
export * from './types/dwn.js';
export type * from './types/identity.js';
export type * from './types/identity-vault.js';
export type * from './types/key-manager.js';
export type * from './types/permissions.js';
export type * from './types/sync.js';
export type { FollowedModuleScope, FollowedSyncSource, FollowedSyncSourceInput } from './followed-sync-source.js';
export {
  followedModuleScopeEqual,
  followedModuleSelectionEqual,
  followedSyncSourceActiveEqual,
} from './followed-sync-source.js';
export { FollowedSourceNotReadyError } from './sync-role-replication-support.js';
export {
  areReplicationLinksCurrent,
  computeAuthorizationEpoch,
  computeProjectionId,
  normalizeSyncModules,
  projectReplicationCurrentness,
  modulesForSyncScope,
  singleModuleForSyncScope,
  syncEventCoversModule,
  syncRegistrationCoversModule,
  syncScopeCoversModule,
  syncScopeFromModules,
} from './types/sync.js';
export { SyncRunCancelledError } from './sync-runtime-errors.js';
export { resolveSyncConnectivityState } from './sync-connectivity-manager.js';
export * from './agent-session.js';
export * from './anonymous-dwn-api.js';
export * from './bearer-identity.js';
export * from './crypto-api.js';
export * from './did-api.js';
export * from './did-resolution-error.js';
export * from './dwn-api.js';
export * from './dwn-discovery-file.js';
export * from './dwn-discovery-payload.js';
export {
  AudienceDecryptError,
  audienceDeliveryWrapsKeyId,
  buildEncryptionInput,
  buildFixedPrivateKeyDecrypter,
  buildKmsDecryptCallback,
  buildModulePathSubtreeDecrypter,
  createAudienceDeliveryRecord,
  createAudienceRecord,
  createGrantKeyRecordsForGrants,
  createPublicAudienceBundle,
  decryptRecordData,
  encryptAndComputeCid,
  generateAudienceKey,
  getAudienceDecryptionKeyCacheKey,
  getEncryptionKeyDeriver,
  getEncryptionKeyInfo,
  getKeyDecrypter,
  hasAudienceSealCoverage,
  isEncryptionControlRecordFor,
  ivLength,
  queryAudienceDeliveryMessages,
  queryAudienceDeliveryMessagesDetailed,
  resolveAudienceDecryptionKey,
  resolveKeyDecrypter,
  unsealAudienceKey,
  unsealPublicAudiencePrivateKey,
  verifyAudienceKeyMaterial,
  verifyAuthenticatedPublicAudienceRootRecord,
  verifyPublishedPublicAudienceRoot,
} from './dwn-encryption.js';
export type {
  AudienceDecryptFailureCause,
  AudienceDecryptionKeyCache,
  AudienceDecryptionKeyEntry,
  AudienceDeliveryReadActor,
  AudienceKeyPayload,
  DelegateDecryptionKeyEntry,
  EncodedRecordsWriteMessage,
  QueryAudienceDeliveryMessagesParams,
  VerifiedPublicAudienceContext,
} from './dwn-encryption.js';
export * from './dwn-type-guards.js';
export * from './hd-identity-vault.js';
export * from './identity-api.js';
export * from './local-dwn.js';
export * from './local-key-manager.js';
export * from './permissions-api.js';
export * from './secret-store.js';
export {
  publishServiceConfigNotice,
  ServiceConfigModuleDefinition,
  isServiceConfigNoticeDelivery,
} from './service-config.js';
export * from './store-data.js';
export * from './store-did.js';
export * from './store-identity.js';
export * from './store-key.js';
export * from './utils.js';
export * from './connect-approval.js';
export * from './connect-authentication.js';
export { inspectConnectModule } from './connect-module-preparation.js';
export type {
  ConnectModuleInspection,
  InspectConnectModuleParams,
  ModuleSetupStatus,
} from './connect-module-preparation.js';
export * from './connect-status.js';
export * from './enbox-user-agent.js';
export { IdentityModuleDefinition, JwkModuleDefinition } from './store-data-modules.js';
