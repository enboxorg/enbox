/**
 * @module @enbox/auth
 * Public types for the authentication and identity management SDK.
 */

import type { ServerInfo } from '@enbox/dwn-clients';
import type { AgentSessionIdentity, ConnectionStatus, DwnModuleDefinition, EnboxUserAgent, GetConnectionStatusOptions, HdIdentityVault, LocalDwnStrategy, PortableIdentity, SyncDrainOptions, SyncDrainResult } from '@enbox/agent';
import type { ConnectClientMetadata, ConnectPermissionRequest, ConnectRequestType, ConnectResult, ConnectVerificationSymbol } from '@enbox/connect';
import type { DidDhtNetworkConfig, PortableDid } from '@enbox/dids';

import type { PasswordProvider } from './password-provider.js';

export type { ConnectionState, ConnectionStatus, ConnectionStatusGrant, GetConnectionStatusOptions } from '@enbox/agent';

// Re-export types that consumers will need
export type {
  ConnectAuthenticationFailure,
  ConnectAuthenticationParams,
  ConnectAuthenticationReplayStore,
  ConnectAuthenticationResolver,
  ConnectAuthenticationResult,
  ConnectClientMetadata,
  ConnectPermissionRequest,
  ConnectRequestType,
  ConnectResult,
  ConnectVerificationSymbol,
  VerifiedConnectAuthentication,
} from '@enbox/connect';
export type { HdIdentityVault, LocalDwnStrategy, PortableIdentity } from '@enbox/agent';

// Re-export EnboxUserAgent so consumers don't need a direct @enbox/agent dep
export type { EnboxUserAgent } from '@enbox/agent';

// ─── Sync ────────────────────────────────────────────────────────

/** Interval string such as `'30s'`, `'2m'`, `'1h'`. */
export type SyncIntervalString = `${number}${'s' | 'm' | 'h'}`;

/**
 * Controls DWN synchronisation behaviour. Sync is always live (real-time
 * WebSocket delivery); the interval only paces the engine's periodic durable
 * feed settle check (default `'5m'`).
 *
 * - `undefined` (omitted) — Live sync at the default settle-check cadence.
 * - `'off'` — Sync disabled entirely.
 * - `'live'` — Live sync, explicitly, at the default settle-check cadence.
 * - `{ interval? }` or a bare interval string such as `'30s'` — Live sync
 *   with the settle check paced at that interval.
 */
export type SyncOption =
  | 'off'
  | 'live'
  | SyncIntervalString
  | { interval?: SyncIntervalString };

/**
 * Module scope used when auth registers a local identity for sync.
 *
 * Auth never chooses `'all'` implicitly. Applications that truly want a
 * full-DWN replica must pass `'all'` explicitly; product-scoped apps should
 * pass an exact module URI list, or `{ roots }` to include its retained dependency closure.
 */
export type IdentitySyncModules = 'all' | [string, ...string[]] | OwnerSyncModuleRoots;

/**
 * Owner registration policy that resolves these roots through retained local
 * module history each time auth registers the identity. It never expands a
 * delegate's grant-derived scope. ConnectionStore also reconciles its managed
 * defaults after installation and cold pull; direct AuthManager callers can
 * re-register when newly admitted metadata changes the closure.
 */
export type OwnerSyncModuleRoots = { roots: [string, ...string[]] };

// ─── Auth State Machine ─────────────────────────────────────────

/**
 * The possible states of the auth manager.
 *
 * State transitions:
 * ```
 * uninitialized → locked → unlocked → connected
 *                   ↑          ↑          │
 *                   └──────────┴──────────┘ (disconnect / lock)
 * ```
 */
export type AuthState =
  | 'uninitialized' // No vault exists, no identities
  | 'locked' // Vault exists but is locked (password required)
  | 'unlocked' // Vault unlocked, no active session
  | 'connected'; // Active session with an identity

// ─── Events ──────────────────────────────────────────────────────

/** All event names emitted by the auth manager. */
export type AuthEvent =
  | 'state-change'
  | 'session-start'
  | 'session-end'
  | 'identity-added'
  | 'identity-removed'
  | 'vault-locked'
  | 'vault-unlocked'
  | 'local-dwn-available'
  | 'local-dwn-unavailable'
  | 'connection-expiring'
  | 'connection-expired'
  | 'grants-updated';

/** Payload type for each event, keyed by event name. */
export interface AuthEventMap {
  'state-change': { previous: AuthState; current: AuthState };
  /** Wake indicating that consumers should read the emitting manager's authoritative active session. */
  'session-start': Record<string, never>;
  'session-end': { did: string };
  'identity-added': { identity: AgentSessionIdentity };
  'identity-removed': { didUri: string };
  'vault-locked': Record<string, never>;
  'vault-unlocked': Record<string, never>;
  /** Emitted when a local DWN server is discovered and validated. */
  'local-dwn-available': { endpoint: string; paired?: boolean };
  /** Emitted when no local DWN server could be discovered or a previously known one is no longer reachable. */
  'local-dwn-unavailable': Record<string, never>;
  /** Emitted when the newest delegated connect session enters `expiring-soon`. */
  'connection-expiring': { status: ConnectionStatus };
  /** Emitted when the newest delegated connect session becomes expired or revoked. */
  'connection-expired': { status: ConnectionStatus };
  /** Emitted when remote grant synchronization imports new delegated grants locally. */
  'grants-updated': {
    connectedDid: string;
    delegateDid: string;
    importedCount: number;
    addedModules: string[];
  };
}

/** A type-safe event handler for a specific event. */
export type AuthEventHandler<E extends AuthEvent = AuthEvent> =
  (payload: AuthEventMap[E]) => void;

// ─── Registration ────────────────────────────────────────────────

/** Parameters passed to the onProviderAuthRequired callback. */
export interface ProviderAuthParams {
  /** Full authorize URL to open in a browser (query params already appended). */
  authorizeUrl: string;
  /** The DWN endpoint URL this auth is for (informational). */
  dwnEndpoint: string;
  /** CSRF nonce — the provider will return this unchanged in the redirect. */
  state: string;
}

/** Result returned by the app after the user completes provider auth. */
export interface ProviderAuthResult {
  /** Authorization code from the provider's redirect. */
  code: string;
  /** Must match the state from ProviderAuthParams (CSRF validation). */
  state: string;
}

/** Persisted registration token data for a DWN endpoint. */
export interface RegistrationTokenData {
  /** Opaque registration token for POST /registration. */
  registrationToken: string;
  /** Refresh token for obtaining new registration tokens. */
  refreshToken?: string;
  /** Unix timestamp (ms) when the token expires. Undefined = never expires. */
  expiresAt?: number;
  /** Provider's refresh URL (needed for token refresh). */
  refreshUrl?: string;
}

/** Parameters passed to a {@link CustomDwnRegistrationHandler}. */
export type CustomDwnRegistrationParams = {
  /** The tenant DID being registered. */
  did: string;
  /** Normalized DWN endpoint URL. */
  endpoint: string;
  /** The advertised requirement name from `serverInfo.registrationRequirements` that matched this handler. */
  requirement: string;
  /** Full `/info` document returned by the DWN server, including any custom admission metadata. */
  serverInfo: ServerInfo;
  /** AbortSignal tied to the registration operation lifecycle (aborted on vault lock or disconnect). */
  signal: AbortSignal;
};

/**
 * Custom tenant registration handler for non-built-in DWN registration
 * requirements (for example `'blind-token-v1'`, L402, or custom OIDC flows).
 */
export type CustomDwnRegistrationHandler = (params: CustomDwnRegistrationParams) => Promise<void>;

// ─── Options ─────────────────────────────────────────────────────

/** Explicit topology request: every requested DID is registered at every requested endpoint. */
export type DwnTenantRegistrationOptions = {
  /** Agent DID or locally managed owner identity DIDs. Delegates are rejected. */
  dids: readonly string[];
  /** HTTP(S) DWN URLs without queries or fragments. */
  dwnEndpoints: readonly string[];
  /**
   * Optional SHA-256 hex terms-of-service hashes accepted by the user for this
   * registration call, keyed by DWN endpoint URL. Overrides any matching entry
   * in {@link RegistrationOptions.termsOfServiceHashes}.
   */
  termsOfServiceHashes?: Record<string, string>;
};

export type DwnTenantRegistrationPair = { did: string; endpoint: string };
export type DwnTenantRegistrationFailure = DwnTenantRegistrationPair & { error: unknown };

/** Completed pair outcomes, also carried by DwnTenantRegistrationError on partial failure. */
export type DwnTenantRegistrationResult = {
  registered: DwnTenantRegistrationPair[];
  failed: DwnTenantRegistrationFailure[];
};

/** Provider authorization and encrypted token policy shared by creation and explicit registration. */
export type RegistrationOptions = {
  /** App-owned OAuth UI. Required for provider-only servers without usable saved credentials. */
  onProviderAuthRequired?: (params: ProviderAuthParams) => Promise<ProviderAuthResult>;
  /**
   * Custom handlers keyed by requirement name in `serverInfo.registrationRequirements`
   * (e.g. `'blind-token-v1'`). Checked in advertised requirement order before falling
   * back to built-in `'provider-auth-v0'` or `'proof-of-work-sha256-v0'` handling.
   */
  customRegistrationHandlers?: Record<string, CustomDwnRegistrationHandler>;
  /** Initial credentials for persistTokens:false. Later calls on the same agent use the latest rotated credentials. */
  registrationTokens?: Record<string, RegistrationTokenData>;
  /**
   * Receive updated credentials, including during partial network failure.
   * With persistTokens:false this is the caller-owned persistence boundary;
   * an exception rejects registration as a persistence failure.
   */
  onRegistrationTokens?: (tokens: Record<string, RegistrationTokenData>) => void | Promise<void>;
  /**
   * Optional SHA-256 hex terms-of-service hashes already accepted by the user,
   * keyed by DWN endpoint URL. When supplied for an endpoint whose server
   * requires `'terms-of-service'`, the accepted hash is forwarded to
   * `DwnRegistrar.registerTenant` and `DwnRegistrar.registerTenantWithToken`.
   */
  termsOfServiceHashes?: Record<string, string>;
  /**
   * Restore and merge credentials in the unlocked agent's encrypted SecretStore.
   * Defaults to true. Set false only when the caller deliberately owns token persistence
   * through registrationTokens and onRegistrationTokens. Plaintext storage is never read.
   */
  persistTokens?: boolean;
};

// ─── Connect Handler ─────────────────────────────────────────────

// `ConnectResult` — the delegated credentials every connect handler (browser
// popup, relay, CLI, etc.) returns on success — is canonical in
// `@enbox/connect` and re-exported above.

/**
 * A connect handler obtains delegated credentials from a wallet.
 *
 * Different environments provide different implementations:
 * - **Browser**: popup + postMessage (`BrowserConnectHandler` from `@enbox/browser`)
 * - **Relay**: QR/SAS relay flow (`WalletConnect.initClient` from `@enbox/auth`)
 * - **CLI**: terminal QR/URL + polling (custom handler)
 * - **Desktop**: native window management (custom handler)
 *
 * @example
 * ```ts
 * import { BrowserConnectHandler } from '@enbox/browser';
 * const auth = await AuthManager.create({
 *   connectHandler: BrowserConnectHandler(),
 * });
 * ```
 */
export interface ConnectHandler {
  /**
   * Obtain delegated credentials from a wallet.
   *
   * @param params.permissionRequests - Agent-level permission requests.
   * @returns The delegate credentials, or `undefined` if the user denied.
   */
  requestAccess(params: {
    permissionRequests: ConnectPermissionRequest[];
    /** Existing delegate credentials to re-grant during a refresh flow. */
    delegatePortableDid?: PortableDid;
    /** Explicit wallet UI signal. Omitted for an initial connect. */
    requestType?: Exclude<ConnectRequestType, 'authenticate'>;
    /** Wallet profile DID that a refresh must renew. */
    expectedProviderDid?: string;
  }): Promise<ConnectResult | undefined>;
}

/** Options for {@link AuthManager.create}. */
export interface AuthManagerOptions {
  /**
   * Provide a pre-built {@link EnboxUserAgent} instance.
   *
   * When provided, `dataPath`, `agentVault`, and `localDwnStrategy` are
   * ignored — the agent is used as-is. This is the escape hatch for
   * advanced scenarios like custom DWN stores (e.g., SQLite-backed DWN).
   *
   * @example
   * ```ts
   * const agent = await EnboxUserAgent.create({ dwnApi: myCustomDwnApi });
   * const auth = await AuthManager.create({ agent });
   * ```
   */
  agent?: EnboxUserAgent;

  /**
   * Provide a custom {@link HdIdentityVault} implementation.
   * Defaults to a LevelDB-backed vault with PBES2-HS512+A256KW encryption.
   * Ignored when `agent` is provided.
   */
  agentVault?: HdIdentityVault;

  /**
   * Gateway configuration applied to every DID DHT operation of the default agent.
   * Private gateways require an explicit `allowPrivateGatewayUri: true` opt-in.
   * Cannot be combined with a pre-built `agent`; configure that agent directly.
   */
  didDhtNetwork?: DidDhtNetworkConfig;

  /**
   * Controls local DWN discovery behavior for remote-target DWN sends/sync.
   * `'prefer'` (default) uses a paired local DWN first, then falls back to
   * DID-document endpoints. `'only'` requires a local server for locally
   * managed DIDs; foreign DIDs still use their advertised endpoints. `'off'`
   * disables local DWN discovery entirely.
   *
   * Discovery is passive by default: the SDK validates only a persisted
   * local-node pairing or the native discovery file. Browser localhost port
   * probing is explicit via `AuthManager.probeLocalNode()` or
   * `AuthManager.enableLocalNode()`.
   *
   * Ignored when `agent` is provided.
   */
  localDwnStrategy?: LocalDwnStrategy;

  /**
   * Data path for agent storage.
   * - Browser default: `'DATA/AGENT'`
   * - CLI default: `'~/.enbox'`
   *
   * Ignored when `agent` is provided.
   */
  dataPath?: string;

  /** Storage adapter for session persistence. Auto-detected if not provided. */
  storage?: StorageAdapter;

  /**
   * Default password for vault operations.
   * If not provided (and no {@link passwordProvider} is set), an insecure
   * default is used — emitting a console security warning for local owner-vault
   * flows, while delegated wallet sessions omit the warning because the external
   * wallet retains the user's owner recovery phrase while the dapp persists local
   * credentials (including the delegated identity for session restore and the
   * local agent DID). Set an explicit password or {@link passwordProvider} when
   * protecting persisted local credentials or sharing an agent across flows.
   *
   * For more flexible password acquisition (env vars, TTY prompts,
   * chained fallbacks), use {@link passwordProvider} instead.
   */
  password?: string;

  /**
   * A composable password provider for obtaining the vault password.
   *
   * When set, this provider is consulted by `connect()`,
   * `restoreSession()`, and `connectHeadless()` whenever a password
   * is needed and none was given explicitly. It takes precedence over
   * the static {@link password} option.
   *
   * @example
   * ```ts
   * import { AuthManager, PasswordProvider } from '@enbox/auth';
   *
   * const auth = await AuthManager.create({
   *   passwordProvider: PasswordProvider.chain([
   *     PasswordProvider.fromEnv('ENBOX_PASSWORD'),
   *     PasswordProvider.fromTty(),
   *   ]),
   * });
   * ```
   */
  passwordProvider?: PasswordProvider;

  /**
   * Sync configuration for DWN synchronization. Sync is always live
   * (WebSocket subscriptions); an interval string sets the cadence of the
   * periodic durable-feed settle check, not a polling loop.
   * - `'off'` — disable sync
   * - `'15s'`, `'1m'`, etc. — live sync with this settle-check cadence
   * - `undefined` — live sync with the default settle-check cadence
   */
  sync?: SyncOption;

  /**
   * Module scope to register for local identity sync.
   *
   * Omit this to leave local identities unregistered by auth. Use `'all'`
   * only for applications that explicitly mirror the entire identity DWN.
   */
  identitySyncModules?: IdentitySyncModules;

  /** Default DWN endpoints for new identities. */
  dwnEndpoints?: string[];

  /** DWN registration configuration. */
  registration?: RegistrationOptions;

  /**
   * Default connect handler for delegated connect flows.
   *
   * Used by `connect()` when the caller provides `modules` (or other
   * non-vault-connect options) but does not pass a per-call handler.
   *
   * @example
   * ```ts
   * import { BrowserConnectHandler } from '@enbox/browser';
   *
   * const auth = await AuthManager.create({
   *   connectHandler: BrowserConnectHandler(),
   * });
   *
   * // Later — uses the default handler automatically
   * const session = await auth.connect({ modules: [NotesModule] });
   * ```
   */
  connectHandler?: ConnectHandler;
}

export type LocalNodeEjectOptions = SyncDrainOptions;

export type LocalNodeEjectResult =
  | {
    status: 'completed';
    endpoint: string;
    drain: SyncDrainResult;
    nextSessionRemoteMode: true;
  }
  | {
    status: 'incomplete';
    endpoint: string;
    drain: SyncDrainResult;
    nextSessionRemoteMode: false;
  }
  | {
    status: 'unavailable';
    reason: 'not-paired';
    nextSessionRemoteMode: false;
  };

/** Options for {@link AuthManager.connectVault}. */
export interface VaultConnectOptions {
  /** Recovery phrases are accepted only by {@link AuthManager.restoreFromPhrase}. */
  recoveryPhrase?: never;

  /** Vault password (overrides manager default). */
  password?: string;

  /** Override manager default sync interval. */
  sync?: SyncOption;

  /** Override manager default local identity sync scope. */
  identitySyncModules?: IdentitySyncModules;

  /** Override manager default DWN endpoints. */
  dwnEndpoints?: string[];

  /** Identity metadata. */
  metadata?: { name?: string };

  /**
   * Whether to create a default identity if none exist.
   *
   * - `false` (default) — Skip automatic identity creation. The session is
   *   returned with the **agent DID** as the connected DID and no identity
   *   metadata. Use this when the app manages identity creation separately
   *   (e.g. a web wallet with an explicit "Create Identity" flow after
   *   vault setup).
   *
   * - `true` — If no identities exist after vault initialisation, a new
   *   `did:dht` identity is created automatically. Use this when vault
   *   setup and identity creation are combined into a single step (e.g.
   *   Electrobun's create wizard).
   *
   * @default false
   */
  createIdentity?: boolean;
}

/** Options for {@link AuthManager.restoreFromPhrase}. */
export interface RestoreFromPhraseOptions extends Omit<VaultConnectOptions, 'dwnEndpoints' | 'password' | 'recoveryPhrase'> {
  /** The BIP-39 recovery phrase for the existing or remote wallet vault. */
  recoveryPhrase: string;

  /**
   * Password to protect the restored vault locally.
   *
   * If the local vault already belongs to this phrase, this becomes the new local unlock password.
   */
  password: string;

  /** Deliberately replace owned DID endpoints after recovery; omitted to preserve advertised endpoints. */
  dwnEndpoints?: string[];

  /**
   * Called after the recovered vault has durably adopted `password`, before
   * remote identity recovery and session finalization continue.
   *
   * Credential providers can use this boundary to distinguish a failure that
   * left the previous vault password intact from one that happened after the
   * new password committed.
   */
  onVaultPasswordCommitted?: () => void;
}

// ─── DWeb Connect ────────────────────────────────────────────────

/** Shorthand permission names for DWN module scopes. */
export type Permission = 'write' | 'read' | 'delete';

/** Default permissions granted when only a module definition is provided. */
export const DEFAULT_PERMISSIONS: Permission[] = ['read', 'write', 'delete'];

/**
 * Dependency-neutral structural shape for an object that carries a module
 * definition.
 *
 * Higher-level packages can add their own fields (for example runtime codecs)
 * without `@enbox/auth` depending on those packages. Only `definition` crosses
 * the auth/connect boundary.
 */
export type ModuleDefinitionCarrier = {
  readonly definition: DwnModuleDefinition;
};

/** A module request with an explicit permission policy. */
export type ModulePermissionRequest =
  | {
    /** A raw definition, preserving the original explicit request shape. */
    readonly definition: DwnModuleDefinition | ModuleDefinitionCarrier;
    readonly permissions: readonly Permission[];
    /** Install a dependency without grants. Requires an explicit empty permissions array. */
    readonly installationOnly?: true;
  }
  | {
    /** A raw definition or higher-level definition carrier. */
    readonly module: DwnModuleDefinition | ModuleDefinitionCarrier;
    readonly permissions: readonly Permission[];
    /** Install a dependency without grants. Requires an explicit empty permissions array. */
    readonly installationOnly?: true;
  };

/**
 * A module permission request in simplified form.
 *
 * Dapp developers can pass a raw definition or any structural
 * {@link ModuleDefinitionCarrier} with default permissions, or pair either
 * form with an explicit permission policy.
 */
export type ModuleRequest =
  | DwnModuleDefinition
  | ModuleDefinitionCarrier
  | ModulePermissionRequest;

/**
 * Options for a handler-based (delegated) connect flow.
 *
 * Used when `connect()` delegates credential acquisition to a
 * {@link ConnectHandler}. The handler is responsible for the
 * environment-specific transport (popup, relay, CLI, etc.).
 */
export interface HandlerConnectOptions {
  /**
   * Modules to request access to.
   *
   * Each entry can be a raw definition or a structural definition carrier
   * (uses default permissions), or an object with explicit permissions.
   *
   * @example
   * ```ts
   * // Default permissions (read, write, delete)
   * modules: [NotesDefinition, NotesModule]
   *
   * // Explicit permissions
   * modules: [
   *   { definition: NotesDefinition, permissions: ['read', 'write'] },
   *   { module: PhotosModule, permissions: ['read'] },
   * ]
   * ```
   */
  modules?: readonly ModuleRequest[];

  /**
   * Connect handler for this call. Overrides the default handler set
   * on `AuthManager.create()`.
   */
  connectHandler?: ConnectHandler;

  /**
   * Vault password for this call (overrides the manager default).
   *
   * The handler flow still needs to unlock the local agent's vault to receive
   * delegated grants — passing `password` per-call lets callers override the
   * default supplied to `AuthManager.create()`.
   */
  password?: string;

  /** Override manager default sync interval. */
  sync?: SyncOption;
}

// ─── Delegated connection status + refresh ───────────────────────

/** Options for adding fresh grants to an existing delegated session. */
export type RefreshOptions = {
  /** Non-empty module list. Pass the same module requests used for the initial connect. */
  modules: readonly ModuleRequest[];
  /** Per-call handler override. Defaults to the manager's configured handler. */
  connectHandler?: ConnectHandler;
};

/** Options for {@link AuthManager.syncRemoteGrants}. */
export type SyncRemoteGrantsOptions = {
  /**
   * Minimum elapsed milliseconds since the previous successful remote grant
   * sync before querying remote DWNs again. Defaults to `0` (always query).
   */
  cooldownMs?: number;
  /**
   * Bypass `cooldownMs` and, if an older sync is already in flight, wait for it
   * to settle before querying again.
   */
  force?: boolean;
};

/** Result returned by {@link AuthManager.syncRemoteGrants}. */
export type SyncRemoteGrantsResult = {
  /** Number of newly discovered remote grants imported locally. */
  importedCount: number;
  /** Sorted, deduplicated non-permissions module URIs whose grants were imported. */
  addedModules: string[];
  /** Number of newly discovered session revocation entries persisted. */
  addedRevocations: number;
  /** Whether the delegate identity's sync registration options were updated. */
  syncScopeUpdated: boolean;
};

/** Options for the opt-in delegated connection monitor. */
export type ConnectionMonitorOptions = GetConnectionStatusOptions & {
  /** Poll interval in milliseconds. Defaults to five minutes. */
  intervalMs?: number;
  /** Automatically refresh expiring or expired grants. Revoked grants are never auto-refreshed. */
  autoRefresh?: RefreshOptions;
  /**
   * Synchronize out-of-band remote delegate grants (e.g. from cross-device
   * inheritance or sibling fan-out) during active monitor polls.
   * Defaults to enabled; pass `false` to disable or a {@link SyncRemoteGrantsOptions}
   * object to configure throttling.
   */
  syncRemoteGrants?: boolean | SyncRemoteGrantsOptions;
  /** Receives polling or automatic-refresh failures. */
  onError?: (error: unknown) => void;
};

/**
 * Unified options for {@link AuthManager.connect}.
 *
 * `connect()` routes to the appropriate flow based on the options:
 *
 * - **Handler-based connect** (dapps): triggered when `modules` or
 *   `connectHandler` is provided.
 *   Delegates to the connect handler for credential acquisition.
 *
 * - **Vault connect** (wallets / CLI): triggered otherwise.
 *
 * `connect()` first attempts to restore a previous session from storage.
 * Use {@link AuthManager.restoreFromPhrase} for explicit recovery.
 */
export type ConnectOptions = HandlerConnectOptions | VaultConnectOptions;

/** Options for {@link AuthManager.walletConnect}. */
export interface WalletConnectOptions {
  /** Display name shown in the wallet during the connect flow. */
  displayName: string;

  /** Optional icon URL shown in the wallet during the connect flow. */
  appIcon?: string;

  /** Stable application identifier hint available to the wallet during approval. */
  applicationId?: string;

  /** Optional client/environment metadata for wallet session display. */
  clientMetadata?: ConnectClientMetadata;

  /**
   * Advisory preferred session TTL in seconds. The provider-approved lifetime
   * is authoritative and may be shorter or longer, subject to provider policy.
   */
  requestedSessionTtlSeconds?: number;

  /**
   * Generate a local delegate DID and request wallet grants to that DID.
   *
   * If omitted, the wallet mints and returns the delegate DID as before.
   */
  preSupplyDelegateDid?: boolean;

  /**
   * Existing local delegate DID to request grants for. Takes precedence over
   * `preSupplyDelegateDid` and must include private keys.
   */
  delegatePortableDid?: PortableDid;

  /** URL of the connect relay server. */
  connectServerUrl: string;

  /** Wallet URI scheme. Defaults to `'enbox://connect'`. */
  walletUri?: string;

  /**
   * Module permission requests for the wallet connect flow.
   *
   * Each entry is a `ConnectPermissionRequest` containing a
   * `moduleDefinition` and `permissionScopes`. Use
   * `WalletConnect.createPermissionRequestForModule()` from `@enbox/auth`
   * to build these.
   */
  permissionRequests: ConnectPermissionRequest[];

  /** Called when the wallet URI is ready (render as QR code). */
  onWalletUriReady: (uri: string) => Promise<void> | void;

  /**
   * Called once the wallet publishes its ephemeral handshake key and the 3
   * pre-approval SAS verification symbols are ready to display.
   */
  onVerificationReady: (symbols: readonly ConnectVerificationSymbol[]) => Promise<void> | void;

  /**
   * Milliseconds to wait for wallet approval.
   * Defaults to the relay client's 300 second poll TTL.
   */
  timeoutMs?: number;

  /**
   * Milliseconds between relay polling attempts.
   * Defaults to 3000.
   */
  pollIntervalMs?: number;

  /** Override manager default sync interval. */
  sync?: SyncOption;
}

/** Options for {@link AuthManager.importFromPortable}. */
export interface ImportFromPortableOptions {
  /** The portable identity JSON to import. */
  portableIdentity: PortableIdentity;

  /** Override manager default sync interval. */
  sync?: SyncOption;

  /** Override manager default local identity sync scope. */
  identitySyncModules?: IdentitySyncModules;
}

/** Options for {@link AuthManager.restoreSession}. */
export interface RestoreSessionOptions {
  /** Password to unlock the vault (needed if vault is locked). */
  password?: string;

  /**
   * Called when the vault is locked and a password is required to proceed.
   *
   * If provided, this callback is invoked instead of falling back to the
   * default password or the insecure static phrase. This is the recommended
   * way to implement interactive password prompts (e.g., a PIN entry dialog
   * or CLI prompt).
   *
   * @returns The password entered by the user.
   *
   * @example Browser PIN dialog
   * ```ts
   * const session = await auth.restoreSession({
   *   onPasswordRequired: async () => {
   *     return await showPinDialog();
   *   },
   * });
   * ```
   */
  onPasswordRequired?: () => Promise<string>;
}

/** Options for {@link AuthManager.connectHeadless}. */
export interface HeadlessConnectOptions {
  /** Vault password (overrides manager default). */
  password?: string;
}

/** Options for {@link AuthManager.shutdown}. */
export interface ShutdownOptions {
  /**
   * Milliseconds to wait for pending sync operations before shutting down.
   * Default: `2000`.
   */
  timeout?: number;
}

/** Options for {@link AuthManager.disconnect}. */
export interface DisconnectOptions {
  /**
   * If `true`, performs a nuclear wipe: clears all localStorage keys,
   * deletes all IndexedDB databases, and removes persisted session data.
   * Default: `false` (clean disconnect — keeps vault and identities).
   */
  clearStorage?: boolean;

  /**
   * Milliseconds to wait for pending sync operations before disconnecting.
   * Default: `2000`.
   */
  timeout?: number;
}

// ─── Storage ─────────────────────────────────────────────────────

/**
 * Platform-agnostic key-value storage adapter for session persistence.
 * Implementations are provided for browser (localStorage) and CLI (file system).
 */
export interface StorageAdapter {
  /** Get a value by key. Returns `null` if not found. */
  get(key: string): Promise<string | null>;

  /** Atomically replace the value for a key. */
  set(key: string, value: string): Promise<void>;

  /** Remove a key. */
  remove(key: string): Promise<void>;

  /** Clear all stored data. */
  clear(): Promise<void>;

  /**
   * Close the underlying storage resources (e.g. LevelDB handles).
   *
   * Optional — not all adapters need cleanup. Called by
   * {@link AuthManager.shutdown} to release resources so the process
   * can exit cleanly.
   */
  close?(): Promise<void>;
}

// ─── Internal helpers ────────────────────────────────────────────

/** The insecure default password used when none is provided. */
export const INSECURE_DEFAULT_PASSWORD = 'insecure-static-phrase';

/** Default DWN endpoints for new identities when none are configured. */
export const DEFAULT_DWN_ENDPOINTS = ['https://dev.dwn.enbox.id'];

/**
 * Storage keys used by the auth manager for session persistence.
 * @internal
 */
export const STORAGE_KEYS = {
  /** Complete session binding and revocation metadata; presence enables restore. */
  SESSION: 'enbox:auth:session',

  /** Local-node pairing record: endpoint, bearer token, origin, and metadata. */
  LOCAL_DWN_ENDPOINT: 'enbox:auth:localDwnEndpoint',

  /** Marker that allows a paired local node to become the next-session local DWN. */
  LOCAL_DWN_EJECTION: 'enbox:auth:localDwnEjection',

  /**
   * JSON-serialised `Record<string, RegistrationTokenData>` for DWN endpoint
   * registration tokens. Automatically loaded before registration and saved
   * after new/refreshed tokens are obtained when `persistTokens` is enabled.
   *
   * @see https://github.com/enboxorg/enbox/issues/690
   */
  REGISTRATION_TOKENS: 'enbox:auth:registrationTokens',

  /**
   * Self-contained collection of revocation retry entries from previous
   * partial disconnects. JSON-serialised array of
   * `{ delegateDid, connectedDid, revocations }` entries, one per delegate.
   *
   * Matching DIDs prove an interrupted disconnect only when the retry entry
   * contains the current approval's complete, nonempty revocation map. Older
   * retry work can coexist with a newer approval for the same delegate.
   */
  REVOCATION_RETRY_CONTEXT: 'enbox:auth:revocationRetryContext',
} as const;
