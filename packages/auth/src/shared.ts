/**
 * Shared browser-safe exports used by the root and browser auth entrypoints.
 *
 * @module
 */

export { AgentSession } from '@enbox/agent';
export { ConnectAuthenticationError } from '@enbox/connect';
export type { AgentSessionIdentity } from '@enbox/agent';

export { AuthManager } from './auth-manager.js';
export {
  ConnectDeniedError,
  DwnTenantRegistrationError,
  PasswordProviderUnavailableError,
  RecoveryPhraseMismatchError,
  isConnectDeniedError,
  isRecoveryPhraseMismatchError,
} from './errors.js';

export { processConnectedGrants } from './connect/lifecycle.js';
export {
  SESSION_EXPIRED_ERROR_CODE,
  SESSION_REVOKED_ERROR_CODE,
  isSessionExpiredError,
  isSessionInvalidError,
} from './connect/status.js';
export { normalizePermissionPolicy, normalizeModuleRequests } from './permissions.js';
export { WalletConnect } from './wallet-connect-client.js';
export type { ModulePermissionOptions, WalletAuthenticationClientOptions, WalletConnectClientOptions } from './wallet-connect-client.js';

export {
  initiateLocalDwnPairing,
  pollLocalDwnPairing,
  probeLocalDwn,
  requestLocalDwnPairing,
} from './discovery.js';

export type {
  InitiateLocalDwnPairingOptions,
  LocalDwnPairingInitiateResult,
  LocalDwnPairingPollResult,
  LocalDwnPairingRecord,
  LocalDwnPairingRequestResult,
  LocalDwnProbeResult,
  LocalDwnUnsupportedReason,
  PollLocalDwnPairingOptions,
  ProbeLocalDwnOptions,
  RequestLocalDwnPairingOptions,
} from './discovery.js';

export { BrowserStorage, MemoryStorage } from './storage/storage.js';

export type {
  AuthEvent,
  AuthEventHandler,
  AuthEventMap,
  AuthManagerOptions,
  AuthState,
  ConnectAuthenticationFailure,
  ConnectAuthenticationParams,
  ConnectAuthenticationReplayStore,
  ConnectAuthenticationResolver,
  ConnectAuthenticationResult,
  ConnectClientMetadata,
  ConnectHandler,
  ConnectOptions,
  ConnectPermissionRequest,
  ConnectRequestType,
  ConnectResult,
  ConnectVerificationSymbol,
  ConnectionMonitorOptions,
  ConnectionState,
  ConnectionStatus,
  ConnectionStatusGrant,
  CustomDwnRegistrationHandler,
  CustomDwnRegistrationParams,
  DisconnectOptions,
  DwnTenantRegistrationFailure,
  DwnTenantRegistrationOptions,
  DwnTenantRegistrationPair,
  DwnTenantRegistrationResult,
  HandlerConnectOptions,
  HeadlessConnectOptions,
  ImportFromPortableOptions,
  LocalNodeEjectOptions,
  LocalNodeEjectResult,
  LocalDwnStrategy,
  Permission,
  PortableIdentity,
  ModuleDefinitionCarrier,
  ModulePermissionRequest,
  ModuleRequest,
  ProviderAuthParams,
  ProviderAuthResult,
  RegistrationOptions,
  RegistrationTokenData,
  RefreshOptions,
  GetConnectionStatusOptions,
  RestoreFromPhraseOptions,
  RestoreSessionOptions,
  ShutdownOptions,
  StorageAdapter,
  IdentitySyncModules,
  OwnerSyncModuleRoots,
  SyncIntervalString,
  SyncOption,
  SyncRemoteGrantsOptions,
  SyncRemoteGrantsResult,
  VaultConnectOptions,
  VerifiedConnectAuthentication,
  WalletConnectOptions,
} from './types.js';
