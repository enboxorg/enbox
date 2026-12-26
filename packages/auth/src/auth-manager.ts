/**
 * AuthManager — the primary entry point for `@enbox/auth`.
 *
 * Provides the composable, multi-identity-aware auth system used by Enbox
 * connection stores and advanced direct integrations in browser and CLI environments.
 *
 * NOTE: this file is also exposed as the `@enbox/auth/auth-manager` subpath
 * export so `@enbox/api` can import the AuthManager class without pulling in
 * the full barrel. The subpath is **internal to the monorepo** — external
 * consumers should import from `@enbox/auth` (or `@enbox/browser`) instead;
 * the subpath's file layout is not part of any stability guarantee.
 *
 * @internal
 * @module
 */

import type { AgentSessionIdentity, BearerIdentity, HdIdentityVault, PortableIdentity } from '@enbox/agent';

import type { FlowContext } from './connect/lifecycle.js';
import type { PasswordProvider } from './password-provider.js';
import type {
  AuthEvent,
  AuthEventHandler,
  AuthManagerOptions,
  AuthState,
  ConnectHandler,
  ConnectionMonitorOptions,
  ConnectionStatus,
  ConnectOptions,
  DisconnectOptions,
  DwnTenantRegistrationOptions,
  DwnTenantRegistrationResult,
  GetConnectionStatusOptions,
  HandlerConnectOptions,
  HeadlessConnectOptions,
  IdentitySyncModules,
  ImportFromPortableOptions,
  LocalNodeEjectOptions,
  LocalNodeEjectResult,
  RefreshOptions,
  RegistrationOptions,
  RestoreFromPhraseOptions,
  RestoreSessionOptions,
  ShutdownOptions,
  StorageAdapter,
  SyncOption,
  SyncRemoteGrantsOptions,
  SyncRemoteGrantsResult,
  VaultConnectOptions,
  WalletConnectOptions,
} from './types.js';
import type {
  LocalDwnPairingRecord,
  LocalDwnPairingRequestResult,
  LocalDwnProbeResult,
} from './discovery.js';

import { AgentSession, EnboxUserAgent, isDidResolutionUnavailableError } from '@enbox/agent';

import { AuthEventEmitter } from './events.js';
import { ConnectDeniedError } from './errors.js';
import { createDefaultStorage } from './storage/default-storage.js';
import { fetchConnectionStatus } from './connect/status.js';
import { importFromPortable } from './connect/import.js';
import { normalizeModuleRequests } from './permissions.js';
import { STORAGE_KEYS } from './types.js';
import { validateConnectResultGrants } from './connect/validate-grants.js';
import { vaultConnect } from './connect/vault.js';
import { walletConnect } from './connect/wallet.js';
import { abortPendingRegistrations, clearRegistrationCredentials, registerDwnTenants } from './registration.js';
import { applyIdentitySyncScope, deriveActiveSyncScope, ensureVaultReady, finalizeDelegateSession, finalizeSession, getOwnerSyncModuleRootsForSession, importDelegateAndSetupSync, processDelegateGrantsForExistingIdentity, resolveIdentityDids, resolvePassword, runAuthSessionLifecycle, startSyncInBackgroundIfEnabled } from './connect/lifecycle.js';
import {
  clearLocalDwnEjection,
  createLocalDwnRpcClient,
  discoverLocalDwnPairing,
  persistLocalDwnEjectionRecord,
  probeLocalDwn,
  readLocalDwnEjectionRecordForPairing,
  requestLocalDwnPairing,
} from './discovery.js';
import { createEmptySyncRemoteGrantsResult, syncRemoteDelegateGrants } from './connect/remote-grants.js';
import {
  disconnectPersistedSessionWithinLifecycle,
  restoreSession,
} from './connect/restore.js';
import { readPersistedSession, readRevocationRetryEntries } from './connect/session-state.js';

type ConnectionMonitorState = {
  options: ConnectionMonitorOptions;
  lastStatusKey?: string;
  timer?: ReturnType<typeof setInterval>;
  isPolling: boolean;
  autoRefreshAttempts: Set<string>;
};

type ConnectionAttemptGuard = {
  lifecycleSignal: AbortSignal;
  monitor?: ConnectionMonitorState;
  sessionLifetime: AbortController;
};

function assertNoRecoveryPhrase(options: unknown, method: 'connect' | 'connectVault'): void {
  if (typeof options === 'object' && options !== null && 'recoveryPhrase' in options) {
    throw new TypeError(`AuthManager.${method}: recoveryPhrase is accepted only by restoreFromPhrase().`);
  }
}

function assertModuleOptionNames(options: unknown, method: string): void {
  if (typeof options !== 'object' || options === null) {
    return;
  }
  for (const key of ['protocols', 'identitySyncProtocols']) {
    if (key in options) {
      throw new TypeError(`AuthManager.${method}: '${key}' is not supported; use module-based options.`);
    }
  }
}

function assertRestoreFromPhraseOptions(options: unknown): asserts options is RestoreFromPhraseOptions {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TypeError('AuthManager.restoreFromPhrase: options must be an object.');
  }
  if (!('recoveryPhrase' in options)
    || typeof options.recoveryPhrase !== 'string'
    || options.recoveryPhrase.trim().length === 0) {
    throw new TypeError('AuthManager.restoreFromPhrase: recoveryPhrase must be a non-empty string.');
  }
}

/**
 * The primary entry point for authentication and identity management.
 *
 * `AuthManager` manages vault lifecycle, identity CRUD, session persistence,
 * and all connection flows (local DID, wallet connect, import, restore). Most
 * applications use it through `createConnectionStore()` from `@enbox/api`;
 * advanced integrations can own it directly.
 *
 * @example Basic usage
 * ```ts
 * import { AuthManager } from '@enbox/auth';
 *
 * const auth = await AuthManager.create();
 *
 * // First time: creates a new identity
 * // Subsequent times: restores the previous session
 * const session = await auth.restoreSession() ?? await auth.connectVault({ createIdentity: true });
 *
 * // session.agent  — the authenticated Enbox agent
 * // session.did    — the connected DID URI
 * // session.identity — metadata about the connected identity
 * ```
 *
 * @example Wallet connect
 * ```ts
 * const session = await auth.walletConnect({
 *   displayName: 'My App',
 *   connectServerUrl: 'https://dev.dwn.enbox.id/connect',
 *   permissionRequests: [{ moduleDefinition: MyModule.definition }],
 *   onWalletUriReady: (uri) => showQRCode(uri),
 *   onVerificationReady: (symbols) => showVerificationSymbols(symbols),
 * });
 * ```
 */
export class AuthManager {
  private readonly _userAgent: EnboxUserAgent;
  private readonly _emitter: AuthEventEmitter;
  private readonly _storage: StorageAdapter;
  private _session: AgentSession | undefined;
  private _state: AuthState = 'uninitialized';
  private _isConnecting = false;
  private _isShutDown = false;
  private _isShuttingDown = false;
  private _connectionMonitor?: ConnectionMonitorState;
  private _sessionLifetime?: AbortController;
  private _lifecycleController = new AbortController();
  private _preSessionController?: AbortController;
  private _lifecycleCommitTail: Promise<void> = Promise.resolve();
  private _shutdownPromise?: Promise<void>;
  private _remoteGrantSync?: { session: AgentSession; promise: Promise<SyncRemoteGrantsResult> };
  private _lastRemoteGrantSync?: { session: AgentSession; at: number };

  // Default options from create()
  private readonly _defaultPassword?: string;
  private readonly _passwordProvider?: PasswordProvider;
  private readonly _defaultSync?: SyncOption;
  private readonly _defaultIdentitySyncModules?: IdentitySyncModules;
  private readonly _defaultDwnEndpoints?: string[];
  private readonly _registration?: RegistrationOptions;
  private readonly _connectHandler?: ConnectHandler;

  /**
   * The local DWN server endpoint discovered during `create()`, if any.
   * `undefined` means no local server was found. This is set before any
   * event listeners are attached, so consumers should check this property
   * after `create()` returns rather than relying solely on events.
   */
  private _localDwnEndpoint?: string;
  private _localDwnPairing?: LocalDwnPairingRecord;

  private constructor(params: {
    userAgent: EnboxUserAgent;
    emitter: AuthEventEmitter;
    storage: StorageAdapter;
    defaultPassword?: string;
    passwordProvider?: PasswordProvider;
    defaultSync?: SyncOption;
    defaultIdentitySyncModules?: IdentitySyncModules;
    defaultDwnEndpoints?: string[];
    registration?: RegistrationOptions;
    localDwnEndpoint?: string;
    localDwnPairing?: LocalDwnPairingRecord;
    connectHandler?: ConnectHandler;
  }) {
    this._userAgent = params.userAgent;
    this._emitter = params.emitter;
    this._storage = params.storage;
    this._defaultPassword = params.defaultPassword;
    this._passwordProvider = params.passwordProvider;
    this._defaultSync = params.defaultSync;
    this._defaultIdentitySyncModules = params.defaultIdentitySyncModules;
    this._defaultDwnEndpoints = params.defaultDwnEndpoints;
    this._registration = params.registration;
    this._localDwnEndpoint = params.localDwnEndpoint;
    this._localDwnPairing = params.localDwnPairing;
    this._connectHandler = params.connectHandler;
  }

  /**
   * Create a new AuthManager instance.
   *
   * When a pre-built `agent` is provided, it is used as-is and
   * `dataPath`, `agentVault`, and `localDwnStrategy` are ignored.
   * Otherwise, a new `EnboxUserAgent` is created with the given options.
   *
   * @param options - Configuration options for the auth manager.
   * @returns A ready-to-use AuthManager instance.
   */
  static async create(options: AuthManagerOptions = {}): Promise<AuthManager> {
    assertModuleOptionNames(options, 'create');
    if (options.agent !== undefined && options.didDhtNetwork !== undefined) {
      throw new Error('AuthManager: didDhtNetwork cannot be combined with a pre-built agent. Configure the agent directly.');
    }
    const emitter = new AuthEventEmitter();
    const storage = options.storage ?? createDefaultStorage();
    // Erase old plaintext credentials even when startup never unlocks or registers.
    try { await storage.remove(STORAGE_KEYS.REGISTRATION_TOKENS); } catch { /* best-effort credential erasure */ }

    // Run local DWN discovery BEFORE creating the agent. Discovery has
    // zero vault/DWN dependencies — it reads the persisted pairing record
    // and validates it via GET /info plus authenticated /local/status.
    //
    // A stored pairing alone is not enough to change the agent's storage mode:
    // pairing establishes trust, while the ejection marker proves the local
    // in-process DWN has drained to the paired node. Only then does the next
    // session boot in remote mode.
    let localDwnEndpoint: string | undefined;
    let localDwnPairing: LocalDwnPairingRecord | undefined;
    if (!options.agent && options.localDwnStrategy !== 'off') {
      localDwnPairing = await discoverLocalDwnPairing(storage);
      if (localDwnPairing !== undefined) {
        const ejection = await readLocalDwnEjectionRecordForPairing(storage, localDwnPairing);
        localDwnEndpoint = ejection === undefined ? undefined : localDwnPairing.endpoint;
      }
      // NOTE: We intentionally do NOT emit 'local-dwn-available' here
      // because event listeners aren't attached yet. Consumers should
      // check `authManager.localDwnEndpoint` after create() returns.
    }

    // Use a pre-built agent or create one with the given options.
    const userAgent = options.agent ?? await EnboxUserAgent.create({
      dataPath         : options.dataPath,
      agentVault       : options.agentVault,
      didDhtNetwork    : options.didDhtNetwork,
      localDwnStrategy : options.localDwnStrategy,
      localDwnEndpoint,
      rpcClient        : localDwnEndpoint === undefined || localDwnPairing === undefined
        ? undefined
        : createLocalDwnRpcClient(localDwnPairing),
    });

    const manager = new AuthManager({
      userAgent,
      emitter,
      storage,
      defaultPassword            : options.password,
      passwordProvider           : options.passwordProvider,
      defaultSync                : options.sync,
      defaultIdentitySyncModules : options.identitySyncModules,
      defaultDwnEndpoints        : options.dwnEndpoints,
      registration               : options.registration,
      localDwnEndpoint,
      localDwnPairing,
      connectHandler             : options.connectHandler,
    });

    // Determine initial state.
    if (await userAgent.vault.isInitialized()) {
      manager._setState(userAgent.vault.isLocked() ? 'locked' : 'unlocked');
    } else {
      manager._setState('uninitialized');
    }

    return manager;
  }

  // ─── Connection flows ──────────────────────────────────────────

  /**
   * Connect to a wallet or create a local session.
   *
   * This is the primary entry point for dapps. It routes to the
   * appropriate flow based on the options:
   *
   * **Handler-based connect** (dapps): Delegates credential acquisition
   * to a {@link ConnectHandler}. Triggered when `modules` or
   * `connectHandler` is provided.
   *
   * **Local connect** (wallets / CLI): Creates or unlocks a local vault.
   * Triggered otherwise.
   *
   * `connect()` first attempts to restore a previous session. Use
   * {@link restoreFromPhrase} for explicit recovery.
   *
   * @example Dapp (browser)
   * ```ts
   * import { BrowserConnectHandler } from '@enbox/browser';
   *
   * const auth = await AuthManager.create({
   *   connectHandler: BrowserConnectHandler(),
   * });
   * const session = await auth.connect({
   *   modules: [NotesModule],
   * });
   * ```
   *
   * @example Wallet / CLI
   * ```ts
   * const session = await auth.connect({
   *   password: userPin,
   *   createIdentity: true,
   * });
   * ```
   *
   * @param options - Connection options. The shape determines the flow.
   * @returns An active AgentSession.
   * @throws If a connection attempt is already in progress.
   * @throws If handler-based connect is attempted without a handler.
   */
  async connect(options?: ConnectOptions): Promise<AgentSession> {
    assertModuleOptionNames(options, 'connect');
    assertNoRecoveryPhrase(options, 'connect');
    return this._withConnectionAttempt(async (guard) => {
      // 1. Try to restore a previous session first.
      const restored = await restoreSession(this._flowContext(guard));
      if (restored) { return restored; }
      this._assertConnectionAttemptActive(guard);

      // 2. Route to the appropriate flow. `_isVaultConnect` is a type guard
      // so the two branches receive correctly narrowed `options` types
      // without casts.
      if (this._isVaultConnect(options)) {
        return vaultConnect(this._flowContext(guard), options);
      }

      return this._handlerConnect(options, guard);
    });
  }

  /**
   * Create or reconnect an identity via the local HD vault.
   *
   * Use this when you explicitly want the vault flow, bypassing
   * auto-detection. This is the preferred method for wallet apps
   * and CLI tools that own the identity vault directly.
   *
   * @param options - Vault connect options.
   * @returns An active AgentSession.
   * @throws If a connection attempt is already in progress.
   */
  async connectVault(options?: VaultConnectOptions): Promise<AgentSession> {
    assertModuleOptionNames(options, 'connectVault');
    assertNoRecoveryPhrase(options, 'connectVault');
    return this._withConnectionAttempt((guard) => vaultConnect(this._flowContext(guard), options));
  }

  /**
   * Restore or re-unlock the local vault from a BIP-39 recovery phrase.
   *
   * - Fresh device: initializes the vault from the phrase and recovers remote identities.
   * - Same local vault: verifies the phrase matches, resets the local password, and preserves data.
   * - Different local vault: throws without clearing or replacing the existing vault.
   */
  async restoreFromPhrase(options: RestoreFromPhraseOptions): Promise<AgentSession> {
    assertModuleOptionNames(options, 'restoreFromPhrase');
    assertRestoreFromPhraseOptions(options);
    return this._withConnectionAttempt((guard) => vaultConnect(this._flowContext(guard), options));
  }

  /**
   * Connect to an external wallet via the Enbox Connect relay protocol.
   *
   * This runs the full WalletConnect flow: generates a URI for QR display,
   * derives pre-approval SAS verification symbols, imports the delegated DID,
   * and processes grants.
   *
   * @param options - Wallet connect configuration.
   * @returns An active AgentSession with delegated permissions.
   * @throws If sync is disabled (required for wallet connect).
   * @throws If a connection attempt is already in progress.
   */
  async walletConnect(options: WalletConnectOptions): Promise<AgentSession> {
    assertModuleOptionNames(options, 'walletConnect');
    return this._withConnectionAttempt((guard) => walletConnect(this._flowContext(guard), options));
  }

  /**
   * Import an identity from a PortableIdentity JSON object.
   *
   * The portable identity contains the DID's private keys and metadata.
   */
  async importFromPortable(options: ImportFromPortableOptions): Promise<AgentSession> {
    assertModuleOptionNames(options, 'importFromPortable');
    return this._withConnectionAttempt((guard) => importFromPortable(this._flowContext(guard), options));
  }

  /**
   * Restore a previous session from persisted storage.
   *
   * Returns `undefined` if no previous session exists.
   * This replaces the manual `previouslyConnected` localStorage pattern.
   */
  async restoreSession(options?: RestoreSessionOptions): Promise<AgentSession | undefined> {
    assertModuleOptionNames(options, 'restoreSession');
    return this._withConnectionAttempt((guard) => restoreSession(this._flowContext(guard), options));
  }

  /**
   * Inspect the newest locally-visible delegated connect session.
   *
   * A session is considered locally complete only when its user-facing grant
   * IDs match in the owner and delegate partitions. Revocation detection is
   * best-effort: it diffs those grants against the active owner-partition set
   * visible after sync. Pass `checkRevoked: false` to skip that active query.
   */
  async getConnectionStatus(options: GetConnectionStatusOptions = {}): Promise<ConnectionStatus> {
    this._guardShutdown();

    const connectedDid = this._session?.did;
    const delegateDid = this._session?.delegateDid;
    if (connectedDid === undefined || delegateDid === undefined) {
      return { state: 'none' };
    }

    return fetchConnectionStatus({
      connectedDid,
      delegateDid,
      options,
      permissions: this._userAgent.permissions,
    });
  }

  /**
   * Add fresh grants for the current delegated session's existing delegate DID.
   *
   * The delegate's local keys and identity record are reused. Prior grants
   * remain valid until they expire or are revoked; local revocation metadata,
   * sync scope, and persisted session are updated for the new approval. A
   * successful refresh replaces the active `AgentSession` and aborts the prior
   * session signal; use the returned session for subsequent work. A failed or
   * denied refresh leaves the existing session active.
   */
  async refresh(options: RefreshOptions): Promise<AgentSession> {
    assertModuleOptionNames(options, 'refresh');
    return this._refresh(options);
  }

  /**
   * Synchronize out-of-band remote grants issued to the active delegated
   * session into local storage, persisting any discovered session revocation
   * grants, clearing cached permissions, expanding the delegate sync scope, and
   * emitting `'grants-updated'` when new grants are imported.
   *
   * No-op when not in an active delegated session. Concurrent calls for the
   * same session share a single in-flight sync.
   */
  async syncRemoteGrants(options: SyncRemoteGrantsOptions = {}): Promise<SyncRemoteGrantsResult> {
    this._guardShutdown();

    const cooldownMs = options.cooldownMs ?? 0;
    if (!Number.isFinite(cooldownMs) || cooldownMs < 0) {
      throw new RangeError('Remote grant sync cooldown must be a non-negative finite number.');
    }

    const session = this._session;
    const connectedDid = session?.did;
    const delegateDid = session?.delegateDid;
    if (session === undefined || connectedDid === undefined || delegateDid === undefined || session.signal.aborted) {
      return createEmptySyncRemoteGrantsResult();
    }

    const isSessionCurrent = (): boolean =>
      this._session === session &&
      !session.signal.aborted &&
      !this._isShuttingDown &&
      !this._isShutDown;

    const inFlight = this._remoteGrantSync;
    if (inFlight?.session === session) {
      if (!options.force) {
        return inFlight.promise;
      }
      try {
        await inFlight.promise;
      } catch {
        // The forced sync below owns its own query and error handling.
      }
      if (!isSessionCurrent()) {
        return createEmptySyncRemoteGrantsResult();
      }
      if (this._remoteGrantSync?.session === session) {
        return this._remoteGrantSync.promise;
      }
    }

    if (
      !options.force &&
      cooldownMs > 0 &&
      this._lastRemoteGrantSync?.session === session &&
      Date.now() - this._lastRemoteGrantSync.at < cooldownMs
    ) {
      return createEmptySyncRemoteGrantsResult();
    }

    const run = (async (): Promise<SyncRemoteGrantsResult> => {
      const result = await syncRemoteDelegateGrants({
        userAgent : this._userAgent,
        storage   : this._storage,
        connectedDid,
        delegateDid,
        runCommit : async <T>(operation: () => Promise<T>): Promise<T | undefined> => {
          if (!isSessionCurrent()) {
            return undefined;
          }
          const releaseCommit = await this._acquireLifecycleCommit();
          try {
            if (!isSessionCurrent()) {
              return undefined;
            }
            return await runAuthSessionLifecycle(async (): Promise<T | undefined> => {
              if (!isSessionCurrent()) {
                return undefined;
              }
              return operation();
            });
          } finally {
            releaseCommit();
          }
        },
      });

      if (isSessionCurrent()) {
        this._lastRemoteGrantSync = { session, at: Date.now() };
        if (result.importedCount > 0) {
          this._emitter.emit('grants-updated', {
            connectedDid,
            delegateDid,
            importedCount : result.importedCount,
            addedModules  : result.addedModules,
          });
        }
      }

      return result;
    })();

    const entry = { session, promise: run };
    this._remoteGrantSync = entry;
    try {
      return await run;
    } finally {
      if (this._remoteGrantSync === entry) {
        this._remoteGrantSync = undefined;
      }
    }
  }

  /**
   * Start opt-in polling for delegated connection expiry and revocation.
   *
   * Events are emitted only when the newest session enters a new state.
   * Automatic refresh is attempted at most once per session and state, and is
   * never attempted for a revoked session. A successful automatic refresh has
   * the same session-replacement and prior-signal-abort semantics as
   * {@link refresh}.
   *
   * @returns A function that stops this monitor instance.
   */
  startConnectionMonitor(options: ConnectionMonitorOptions = {}): () => void {
    this._guardShutdown();

    const intervalMs = options.intervalMs ?? 5 * 60 * 1000;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
      throw new RangeError('Connection monitor interval must be a positive finite number.');
    }

    this.stopConnectionMonitor();

    const monitor: ConnectionMonitorState = {
      options,
      isPolling           : false,
      autoRefreshAttempts : new Set<string>(),
    };
    monitor.timer = setInterval((): void => {
      void this._pollConnectionMonitor(monitor);
    }, intervalMs);
    this._connectionMonitor = monitor;
    void this._pollConnectionMonitor(monitor);

    return (): void => {
      if (this._connectionMonitor === monitor) {
        this.stopConnectionMonitor();
      }
    };
  }

  /** Stop the active delegated connection monitor, if any. */
  stopConnectionMonitor(): void {
    if (this._connectionMonitor?.timer !== undefined) {
      clearInterval(this._connectionMonitor.timer);
    }
    this._connectionMonitor = undefined;
  }

  /**
   * Lightweight vault unlock for one-shot utilities and subprocesses.
   *
   * Unlocks the vault and retrieves the active (or first available)
   * identity **without** starting sync, DWN registration, or persisting
   * a session. This is the recommended replacement for calling
   * `agent.start({ password })` directly.
   *
   * Typical use cases:
   * - Git credential helpers that need to sign a token and exit
   * - CLI utilities that perform a single operation
   * - Any subprocess that shares a data directory with a long-running daemon
   *
   * @param options - Optional password override.
   * @returns An active AgentSession (with sync disabled).
   *
   * @example
   * ```ts
   * const session = await auth.connectHeadless({ password });
   * const did = session.did; // ready to use
   * await auth.shutdown();   // clean exit
   * ```
   */
  async connectHeadless(options?: HeadlessConnectOptions): Promise<AgentSession> {
    assertModuleOptionNames(options, 'connectHeadless');
    return this._withConnectionAttempt(async (guard) => {
      let password = options?.password ?? this._defaultPassword;
      this._assertConnectionAttemptActive(guard);
      const isFirstLaunch = await this._userAgent.firstLaunch();
      this._assertConnectionAttemptActive(guard);

      // Try the password provider if no explicit password.
      if (!password && this._passwordProvider) {
        password = await this._passwordProvider.getPassword({
          reason: isFirstLaunch ? 'create' : 'unlock',
        });
      }

      if (!password) {
        throw new Error(
          '[@enbox/auth] connectHeadless() requires a password. ' +
          'Provide one via options.password, a passwordProvider, or the AuthManager default.'
        );
      }

      // Unlock the vault (initialise on first launch, always start).
      await this._runConnectionMutation(guard, () => ensureVaultReady({
        userAgent : this._userAgent,
        emitter   : this._emitter,
        password,
        isFirstLaunch,
      }));

      // Find the active identity.
      const identities = await this._userAgent.identity.list();
      if (identities.length === 0) {
        throw new Error('[@enbox/auth] No identities found in vault.');
      }

      // Prefer the previously-active identity, fall back to first.
      const savedSession = await readPersistedSession(this._storage);
      const savedDid = savedSession?.delegateDid ?? savedSession?.connectedDid;
      const identity = (savedDid
        ? identities.find(id => id.did.uri === savedDid)
        : undefined
      ) ?? identities[0];

      const { connectedDid, delegateDid } = resolveIdentityDids(identity);
      const identityInfo: AgentSessionIdentity = {
        didUri       : connectedDid,
        name         : identity.metadata.name,
        connectedDid : identity.metadata.connectedDid,
      };

      // No sync, registration, persisted session, session-start, or identity-added publication.
      return this._commitConnectionResult(guard, (): Promise<AgentSession> => Promise.resolve(new AgentSession({
        agent    : this._userAgent,
        did      : connectedDid,
        delegateDid,
        identity : identityInfo,
        signal   : guard.sessionLifetime.signal,
      })), { publishSessionStart: false });
    });
  }

  // ─── Session management ────────────────────────────────────────

  /** The current active session, or `undefined` if not connected. */
  get session(): AgentSession | undefined {
    return this._session;
  }

  /**
   * Effective dependency-root policy for the current owner session. Literal
   * scopes, delegates, agent-only sessions, and an in-flight replacement expose
   * no roots. Consumers may reconcile this policy after admitting new metadata.
   */
  get ownerSyncModuleRoots(): Readonly<[string, ...string[]]> | undefined {
    const session = this._session;
    if (this._isConnecting || this._isShuttingDown || this._isShutDown ||
        session === undefined || session.signal.aborted || session.delegateDid !== undefined) {
      return undefined;
    }
    return getOwnerSyncModuleRootsForSession(session);
  }


  /**
   * Lock the auth manager.
   *
   * Stops sync, clears the active session, and locks the underlying vault
   * so the password must be provided again to resume. The stored
   * session is preserved so {@link restoreSession} can reconnect after
   * the vault is unlocked again.
   *
   * After locking, the state transitions to `'locked'`.
   *
   * @param options - Optional lock configuration.
   * @param options.timeout - Milliseconds to wait for sync to stop. Default: `2000`.
   */
  async lock(options: { timeout?: number } = {}): Promise<void> {
    if (this._isShuttingDown || this._isShutDown) {
      await this._shutdownPromise;
      return;
    }

    this._invalidateConnectionAttempts();
    this._abortSessionLifetime();
    abortPendingRegistrations(this._userAgent);
    this.stopConnectionMonitor();
    const releaseCommit = await this._acquireLifecycleCommit();
    try {
      await this._lock(options);
    } finally {
      releaseCommit();
    }
  }

  private async _lock(options: { timeout?: number }): Promise<void> {
    const { timeout = 2000 } = options;
    const did = this._session?.did;
    let syncStopError: unknown;

    // Repeat at the lifecycle linearization point so a connection that was
    // already committing when lock() began cannot install a live lifetime
    // behind the eager fence above.
    this._abortSessionLifetime();

    // 1. Stop sync. A transport failure must not leave a connected manager
    // holding an already-aborted session, so remember the error and finish
    // the local authorization teardown before surfacing it.
    try {
      await this._userAgent.sync.stopSync(timeout);
    } catch (error: unknown) {
      syncStopError = error;
    }

    // 2. Clear the session (but keep the stored session for restore).
    this._session = undefined;

    // 3. Lock the vault and abort any sibling registrations started while
    //    sync was stopping or the vault was locking.
    try {
      await this._userAgent.vault.lock();
    } finally {
      abortPendingRegistrations(this._userAgent);
    }
    this._emitter.emit('vault-locked', {});

    // 4. Transition state.
    this._setState('locked');

    // 5. Emit session-end if there was an active session.
    if (did) {
      this._emitter.emit('session-end', { did });
    }

    if (syncStopError !== undefined) {
      throw syncStopError;
    }
  }

  /**
   * Disconnect the current session.
   *
   * @param options - Disconnect options.
   * @param options.clearStorage - If `true`, performs a nuclear wipe:
   *   clears all persisted data (localStorage + IndexedDB). Default: `false`.
   * @param options.timeout - Milliseconds to wait for sync to complete.
   */
  async disconnect(options: DisconnectOptions = {}): Promise<void> {
    if (this._isShuttingDown || this._isShutDown) {
      await this._shutdownPromise;
      return;
    }

    this._invalidateConnectionAttempts();
    this._abortSessionLifetime();
    this.stopConnectionMonitor();
    const releaseCommit = await this._acquireLifecycleCommit();
    try {
      await this._disconnect(options);
    } finally {
      releaseCommit();
    }
  }

  private async _disconnect(options: DisconnectOptions): Promise<void> {
    const { clearStorage = false, timeout = 2000 } = options;
    const did = this._session?.did;

    // Also fence a session committed while disconnect() waited for the
    // lifecycle mutex.
    this._abortSessionLifetime();

    // Stop live sync BEFORE revoking. Revocation delivery uses direct RPC
    // (not the sync engine), and revoking while subscriptions and the
    // repair loop still run under the session's grants makes them fail
    // against the delegate's own revocation.
    try {
      await this._userAgent.sync.stopSync(timeout);
    } catch {
      // Best-effort — sync may never have been started.
    }

    const delegateDid = this._session?.delegateDid;
    const connectedDid = this._session?.did;
    let hasPendingRevocations = false;
    await runAuthSessionLifecycle(async (): Promise<void> => {
      if (clearStorage) {
        // Revocation remains best-effort for an explicit nuclear wipe. Invalid
        // or unwritable retry state must never prevent the requested wipe.
        try {
          await disconnectPersistedSessionWithinLifecycle(
            this._userAgent, this._storage, delegateDid, connectedDid,
          );
        } catch { /* continue with the wipe */ }

        await this._storage.clear();
        await clearRegistrationCredentials(this._userAgent, this._registration);

        if (globalThis.localStorage !== undefined) {
          globalThis.localStorage.clear();
        }
        if (globalThis.indexedDB !== undefined) {
          try {
            const databases = await globalThis.indexedDB.databases();
            for (const db of databases) {
              if (db.name) {
                globalThis.indexedDB.deleteDatabase(db.name);
              }
            }
          } catch {
            // indexedDB.databases() not available in all browsers.
          }
        }
        if (delegateDid !== undefined) {
          await this._retireDelegateIdentity(delegateDid);
        }
        return;
      }

      // Persist the complete retry journal before clearing the stored session.
      // Every later step is either retryable or local best-effort cleanup.
      hasPendingRevocations = await disconnectPersistedSessionWithinLifecycle(
        this._userAgent, this._storage, delegateDid, connectedDid,
      );

      // Retain a delegate identity only while its signing key is required by
      // a durable retry entry.
      if (delegateDid !== undefined && !hasPendingRevocations) {
        await this._retireDelegateIdentity(delegateDid);
      }
    });

    this._session = undefined;
    if (delegateDid !== undefined) {
      this._userAgent.dwn.clearDelegateDecryptionKeys(delegateDid);
    }

    this._setState('unlocked');

    if (did) {
      this._emitter.emit('session-end', { did });
    }
  }

  private async _retireDelegateIdentity(delegateDid: string): Promise<void> {
    try {
      if ((await readPersistedSession(this._storage))?.delegateDid === delegateDid) {
        return;
      }
      const delegateIdentity = await this._userAgent.identity.get({ didUri: delegateDid });
      if (delegateIdentity === undefined) {
        return;
      }
      const { connectedDid } = resolveIdentityDids(delegateIdentity);
      await this._userAgent.sync.removeIdentity(connectedDid, { expectedDelegateDid: delegateDid, timeout: 0 });
      await this._deleteStoredIdentity(delegateIdentity);
    } catch {
      // Best-effort retirement retains metadata for any remaining key material.
    }
  }

  /** Preserve metadata for any remaining key material if DID deletion fails. */
  private async _deleteStoredIdentity(identity: BearerIdentity, didUri = identity.did.uri): Promise<void> {
    await this._userAgent.did.delete({
      didUri    : identity.did.uri,
      tenant    : identity.metadata.tenant,
      deleteKey : true,
    });
    await this._userAgent.identity.delete({ didUri });
  }

  /**
   * Gracefully shut down the auth manager, releasing all resources.
   *
   * This goes beyond {@link disconnect} or {@link lock}: it stops sync,
   * clears the active session, locks the vault, and **closes** the
   * underlying storage handles (e.g. LevelDB) so the process can exit
   * without dangling timers or open file descriptors.
   *
   * After calling `shutdown()`, the `AuthManager` instance should not be
   * reused — create a new one via {@link AuthManager.create} if needed.
   *
   * Idempotent: calling `shutdown()` more than once is safe.
   *
   * @param options - Optional shutdown configuration.
   * @param options.timeout - Milliseconds to wait for sync to stop. Default: `2000`.
   *
   * @example
   * ```ts
   * const session = await auth.connectHeadless({ password });
   * // ... perform work ...
   * await auth.shutdown(); // clean exit, no process.exit() needed
   * ```
   */
  shutdown(options: ShutdownOptions = {}): Promise<void> {
    if (this._shutdownPromise !== undefined) {
      return this._shutdownPromise;
    }
    if (this._isShutDown) {
      return Promise.resolve();
    }

    // Mark intent before the first async boundary. Otherwise a new connect or
    // refresh can enter while teardown is waiting for the lifecycle mutex and
    // reach wallet approval against an agent that is closing.
    this._isShuttingDown = true;
    this._invalidateConnectionAttempts();
    this._abortSessionLifetime();
    abortPendingRegistrations(this._userAgent);
    this.stopConnectionMonitor();
    this._shutdownPromise = this._runShutdown(options);
    return this._shutdownPromise;
  }

  private async _runShutdown(options: ShutdownOptions): Promise<void> {
    const releaseCommit = await this._acquireLifecycleCommit();
    try {
      if (!this._isShutDown) {
        await this._shutdown(options);
      }
    } finally {
      this._isShuttingDown = false;
      releaseCommit();
    }
  }

  private async _shutdown(options: ShutdownOptions): Promise<void> {
    const { timeout = 2000 } = options;
    const did = this._session?.did;

    // Also fence a session committed while shutdown() waited for the
    // lifecycle mutex.
    this._abortSessionLifetime();

    // 1. Tear down the agent: stops sync, drains the RPC socket pool, locks
    //    the vault, and closes the DWN stores, DID resolver cache, and vault
    //    and secret stores. Without the full teardown the process cannot
    //    exit (WebSocket heartbeats keep the event loop alive) and the same
    //    dataPath cannot be reopened in-process.
    try {
      await this._userAgent.shutdown({ syncStopTimeoutMs: timeout });
      this._emitter.emit('vault-locked', {});
    } catch {
      // Best-effort — don't block shutdown on teardown errors.
    } finally {
      abortPendingRegistrations(this._userAgent);
    }

    // 2. Clear the active session.
    this._session = undefined;

    // 3. Close the storage adapter (e.g. LevelDB session store).
    if (typeof this._storage.close === 'function') {
      try {
        await this._storage.close();
      } catch {
        // Best-effort.
      }
    }

    // 4. Mark as shut down and transition state.
    this._isShutDown = true;
    this._setState('locked');

    // 5. Emit session-end if there was an active session.
    if (did) {
      this._emitter.emit('session-end', { did });
    }
  }

  // ─── Multi-identity ────────────────────────────────────────────

  /**
   * List all stored identities.
   *
   * Each identity has a DID URI, name, and optional connected DID
   * (for wallet-connected/delegated identities).
   */
  async listIdentities(): Promise<AgentSessionIdentity[]> {
    const identities = await this._userAgent.identity.list();
    return identities.map((identity: BearerIdentity) => ({
      didUri       : identity.did.uri,
      name         : identity.metadata.name,
      connectedDid : identity.metadata.connectedDid,
    }));
  }

  /**
   * Switch the active identity.
   *
   * Disconnects the current session (if any) and creates a new session
   * for the specified identity.
   */
  async switchIdentity(didUri: string): Promise<AgentSession> {
    return this._withConnectionAttempt(async (guard) => {
      // Disconnect the current session inside this connection attempt so a
      // concurrent lock, disconnect, or shutdown invalidates the entire
      // switch instead of allowing its late result to recreate a session.
      if (this._session !== undefined) {
        this._abortSessionLifetime();
        this.stopConnectionMonitor();
        await this._runConnectionMutation(guard, () => this._disconnect({}));
      }

      const identity = await this._userAgent.identity.get({ didUri });
      this._assertConnectionAttemptActive(guard);
      if (identity === undefined) {
        throw new Error(`[@enbox/auth] Identity not found: ${didUri}`);
      }

      const { connectedDid, delegateDid } = resolveIdentityDids(identity);
      // Resolve the desired sync scope before entering the terminal commit.
      // A teardown that lands while this read is pending invalidates the
      // guard and prevents every mutation below.
      const derivedModules = delegateDid
        ? await deriveActiveSyncScope(this._userAgent, delegateDid)
        : undefined;
      this._assertConnectionAttemptActive(guard);

      return this._commitConnectionResult(guard, async (): Promise<AgentSession> => {
        // Always repair the sync registration regardless of sync state — a
        // stale registration persists on disk and would take effect when
        // sync is later enabled. This matches restoreSession()'s behavior.
        await applyIdentitySyncScope({
          userAgent : this._userAgent,
          connectedDid,
          delegateDid,
          scope     : delegateDid === undefined ? this._defaultIdentitySyncModules : derivedModules,
        });
        const session = await finalizeSession({
          userAgent            : this._userAgent,
          emitter              : this._emitter,
          storage              : this._storage,
          connectedDid,
          delegateDid,
          identityName         : identity.metadata.name,
          identitySyncModules  : this._defaultIdentitySyncModules,
          identityConnectedDid : identity.metadata.connectedDid,
          emitIdentityAdded    : false,
          signal               : guard.sessionLifetime.signal,
        });

        startSyncInBackgroundIfEnabled(
          this._userAgent,
          this._defaultSync,
          guard.sessionLifetime.signal,
        );
        return session;
      });
    });
  }

  /**
   * Register exactly the requested owner DIDs at each requested DWN endpoint.
   * Uses the manager's provider-auth and encrypted-token policy. Unlock/import
   * never perform this operation implicitly; call it for creation or topology repair.
   * @throws DwnTenantRegistrationError with completed pair outcomes on partial failure.
   */
  public async registerDwnTenants(options: DwnTenantRegistrationOptions): Promise<DwnTenantRegistrationResult> {
    this._guardShutdown();
    const lifecycleSignal = this._lifecycleController.signal;
    const lifetime = this._sessionLifetime;
    const assertActive = (): void => {
      this._guardShutdown();
      if (lifecycleSignal !== this._lifecycleController.signal || lifetime !== this._sessionLifetime) {
        throw new Error('[@enbox/auth] DWN registration was invalidated by a session lifecycle change.');
      }
      if (this._userAgent.vault.isLocked()) {
        throw new Error('[@enbox/auth] DWN tenant registration requires an unlocked vault.');
      }
    };
    let operationSignal: AbortSignal;
    if (lifetime === undefined) {
      this._preSessionController ??= new AbortController();
      operationSignal = AbortSignal.any([lifecycleSignal, this._preSessionController.signal]);
    } else {
      operationSignal = AbortSignal.any([lifecycleSignal, lifetime.signal]);
    }
    return registerDwnTenants({
      userAgent   : this._userAgent,
      operationSignal,
      assertActive,
      runMutation : async <T>(operation: () => Promise<T>): Promise<T> => {
        const release = await this._acquireLifecycleCommit();
        try {
          assertActive();
          const result = await operation();
          assertActive();
          return result;
        } finally {
          release();
        }
      },
    }, options, this._registration);
  }

  /**
   * Delete a stored identity.
   *
   * Waits for identity sync to stop and removes its registration before deleting keys or metadata.
   * An active identity is disconnected. Delegate keys needed by pending grant
   * revocations are retained until that work completes.
   *
   * @throws If the vault is locked, the identity is missing, sync removal fails,
   * or the delegate still has pending grant revocations.
   */
  public async deleteIdentity(didUri: string): Promise<void> {
    this._guardShutdown();
    const lifecycleSignal = this._lifecycleController.signal;
    const releaseCommit = await this._acquireLifecycleCommit();
    let removalStarted = false;
    try {
      this._guardShutdown();
      if (lifecycleSignal.aborted || this._userAgent.vault.isLocked()) {
        throw new Error('AuthManager.deleteIdentity: the vault must be unlocked and its lifecycle unchanged.');
      }

      const identity = await this._userAgent.identity.get({ didUri });
      if (identity === undefined) {
        throw new Error(`[@enbox/auth] Identity not found: ${didUri}`);
      }
      if (lifecycleSignal.aborted) {
        throw new Error('AuthManager.deleteIdentity: the identity deletion was invalidated by a lifecycle change.');
      }

      // Prevent a connect that read this identity earlier from committing it
      // after removal. Teardown waits for this mutation to finish before locking.
      this._invalidateConnectionAttempts();
      removalStarted = true;
      const { connectedDid, delegateDid } = resolveIdentityDids(identity);
      await this._userAgent.sync.removeIdentity(
        connectedDid,
        delegateDid === undefined ? undefined : { expectedDelegateDid: delegateDid },
      );

      const isActiveDelegate = this._session?.delegateDid === didUri;
      if (isActiveDelegate || this._session?.did === didUri) {
        this._abortSessionLifetime();
        this.stopConnectionMonitor();
        await this._disconnect({});
      }

      await runAuthSessionLifecycle(async (): Promise<void> => {
        const retryEntries = await readRevocationRetryEntries(this._storage);
        if (retryEntries.some(entry => entry.delegateDid === didUri)) {
          throw new Error('AuthManager.deleteIdentity: delegate keys are required by pending grant revocations.');
        }

        // A successful delegated disconnect may already have retired it.
        if (isActiveDelegate && await this._userAgent.identity.get({ didUri }) === undefined) {
          return;
        }

        await this._deleteStoredIdentity(identity, didUri);
      });
      this._invalidateConnectionAttempts();
      removalStarted = false;
      this._emitter.emit('identity-removed', { didUri });
    } finally {
      if (removalStarted) {
        this._invalidateConnectionAttempts();
      }
      releaseCommit();
    }
  }

  /**
   * Export an identity as a PortableIdentity JSON object.
   *
   * This can be used for backup or transferring the identity
   * to another device.
   */
  async exportIdentity(didUri: string): Promise<PortableIdentity> {
    return this._userAgent.identity.export({ didUri });
  }

  // ─── Vault ─────────────────────────────────────────────────────

  /** Access the underlying identity vault for lock/unlock/backup operations. */
  get vault(): HdIdentityVault {
    return this._userAgent.vault;
  }

  // ─── Events ────────────────────────────────────────────────────

  /**
   * Subscribe to an auth lifecycle event.
   *
   * @param event - The event name.
   * @param handler - The event handler.
   * @returns An unsubscribe function.
   */
  on<E extends AuthEvent>(event: E, handler: AuthEventHandler<E>): () => void {
    return this._emitter.on(event, handler);
  }

  // ─── State ─────────────────────────────────────────────────────

  /** The current auth state. */
  get state(): AuthState {
    return this._state;
  }

  /** Whether an active session exists. */
  get isConnected(): boolean {
    return this._state === 'connected';
  }

  /** Whether the vault is currently locked. */
  get isLocked(): boolean {
    return this._userAgent.vault.isLocked();
  }

  /** Whether a connection attempt is in progress. */
  get isConnecting(): boolean {
    return this._isConnecting;
  }

  /** The underlying EnboxUserAgent (for advanced usage). */
  get agent(): EnboxUserAgent {
    return this._userAgent;
  }

  /**
   * The local DWN server endpoint discovered during `create()`, if any.
   *
   * When set, the agent is operating in remote mode (no in-process DWN).
   * This property is available immediately after `create()` returns,
   * before any event listeners are attached.
   */
  get localDwnEndpoint(): string | undefined {
    return this._localDwnEndpoint;
  }

  /** Current local-node pairing status without exposing the bearer token. */
  get localDwnStatus(): { status: 'paired'; endpoint: string; pairedOrigin: string } | { status: 'unavailable' } {
    if (this._localDwnPairing === undefined) {
      return { status: 'unavailable' };
    }

    return {
      endpoint     : this._localDwnPairing.endpoint,
      pairedOrigin : this._localDwnPairing.pairedOrigin,
      status       : 'paired',
    };
  }

  /**
   * Explicitly probe localhost for an Enbox local-node profile.
   *
   * This method may walk the local-node port list and should be called from a
   * user gesture unless the app is only checking a previously stored pairing.
   */
  async probeLocalNode(): Promise<LocalDwnProbeResult> {
    this._guardShutdown();

    return probeLocalDwn({ storage: this._storage });
  }

  /**
   * Pair this origin with a local node and persist the resulting token.
   *
   * Pairing only establishes trust with the local node. Future
   * `AuthManager.create()` calls boot in authenticated remote mode only after
   * {@link ejectToLocalNode} drains the current in-process DWN and persists the
   * ejection marker. If this manager was already created in remote mode, its
   * RPC client is updated immediately.
   */
  async enableLocalNode(options: {
    endpoint?: string;
    origin?: string;
    pollIntervalMs?: number;
    timeoutMs?: number;
  } = {}): Promise<LocalDwnPairingRequestResult> {
    this._guardShutdown();

    const result = await requestLocalDwnPairing({
      endpoint       : options.endpoint,
      origin         : options.origin,
      pollIntervalMs : options.pollIntervalMs,
      storage        : this._storage,
      timeoutMs      : options.timeoutMs,
    });

    if (result.status !== 'paired') {
      if (result.status === 'not-found' || result.status === 'unsupported') {
        this._emitter.emit('local-dwn-unavailable', {});
      }
      return result;
    }

    this._localDwnPairing = result.pairing;
    this._userAgent.rpc = createLocalDwnRpcClient(result.pairing, this._userAgent.rpc);

    if (this._userAgent.dwn.isRemoteMode) {
      this._localDwnEndpoint = result.endpoint;
      await this._userAgent.dwn.setCachedLocalDwnEndpoint(result.endpoint);
    } else {
      this._localDwnEndpoint = undefined;
      await clearLocalDwnEjection(this._storage);
    }

    this._emitter.emit('local-dwn-available', { endpoint: result.endpoint, paired: true });

    return result;
  }

  /**
   * Drain the current in-process DWN to the paired local node and mark the
   * next session for remote-mode boot.
   *
   * This method deliberately does not mutate the active agent into remote mode.
   * The local/remote switch happens only at the next `AuthManager.create()`
   * boundary, which keeps the running agent's DWN handles and sync state stable.
   */
  async ejectToLocalNode(options: LocalNodeEjectOptions = {}): Promise<LocalNodeEjectResult> {
    this._guardShutdown();

    const pairing = this._localDwnPairing ?? await discoverLocalDwnPairing(this._storage);
    if (pairing === undefined) {
      await clearLocalDwnEjection(this._storage);
      this._emitter.emit('local-dwn-unavailable', {});
      return {
        nextSessionRemoteMode : false,
        reason                : 'not-paired',
        status                : 'unavailable',
      };
    }

    this._localDwnPairing = pairing;

    if (this._userAgent.dwn.isRemoteMode) {
      throw new Error('[@enbox/auth] Local node eject requires an in-process DWN. The current agent is already in remote mode.');
    }

    this._userAgent.rpc = createLocalDwnRpcClient(pairing, this._userAgent.rpc);
    const drain = await this._userAgent.sync.drainTo(pairing.endpoint, options);
    if (!drain.completed) {
      await clearLocalDwnEjection(this._storage);
      return {
        drain,
        endpoint              : drain.endpoint,
        nextSessionRemoteMode : false,
        status                : 'incomplete',
      };
    }

    await persistLocalDwnEjectionRecord(this._storage, {
      completedAt : Date.now(),
      endpoint    : drain.endpoint,
    });

    return {
      drain,
      endpoint              : drain.endpoint,
      nextSessionRemoteMode : true,
      status                : 'completed',
    };
  }

  // ─── Private helpers ───────────────────────────────────────────

  /**
   * Determine whether the given options indicate a vault connect flow.
   *
   * Handler intent is asserted by the presence of a non-empty `modules`
   * array OR a non-null `connectHandler`; everything else (including the
   * no-options case, an empty `modules: []`, and `null` values from JS
   * callers) routes to vault connect. An empty `modules` array is
   * intentionally NOT a handler signal — it carries no permission scopes
   * for the handler to authorize, so treating it as handler-flow would
   * produce a zero-grant "connected" session indistinguishable from a
   * denied connect.
   *
   * Acts as a TypeScript type guard: a `true` return narrows `options` to
   * `VaultConnectOptions | undefined` at call sites, so the routing in
   * {@link AuthManager.connect} can dispatch without unsafe casts.
   */
  private _isVaultConnect(options?: ConnectOptions): options is VaultConnectOptions | undefined {
    if (options === undefined || options === null) { return true; }
    if ('modules' in options && Array.isArray(options.modules) && options.modules.length > 0) { return false; }
    if ('connectHandler' in options && options.connectHandler !== undefined && options.connectHandler !== null) { return false; }
    return true;
  }

  /**
   * Run a handler-based (delegated) connect flow.
   *
   * Handler resolution happens BEFORE any vault I/O so a misconfigured call
   * (no handler reachable) fails fast without mutating on-disk state.
   *
   * 1. Resolve the connect handler (fast-fail when none is reachable).
   * 2. Initialize the vault (agent-only, no identity).
   * 3. Normalize module permission requests.
   * 4. Delegate to the connect handler for credential acquisition.
   * 5. Import the delegate DID, process grants, set up sync.
   * 6. Finalize and return the AgentSession.
   */
  private async _handlerConnect(
    options: HandlerConnectOptions | undefined,
    guard: ConnectionAttemptGuard,
  ): Promise<AgentSession> {
    const ctx = this._flowContext(guard);
    const { userAgent, emitter, storage } = ctx;
    const sync = options?.sync ?? ctx.defaultSync;

    // 1. Resolve the handler FIRST. Anything past this point may mutate the
    //    vault on disk, so misconfiguration must fail before that happens.
    const handler = options?.connectHandler ?? this._connectHandler;
    if (!handler) {
      throw new Error(
        '[@enbox/auth] No connect handler provided. ' +
        'Install @enbox/browser and pass BrowserConnectHandler(), ' +
        'or provide a custom ConnectHandler.'
      );
    }
    this._assertConnectionAttemptActive(guard);

    // 2. Initialize vault (agent-only, no identity). The per-call password
    //    (when supplied via `HandlerConnectOptions.password`) wins over the
    //    manager default, matching the behavior of the vault-connect flow.
    const isFirstLaunch = await userAgent.firstLaunch();
    this._assertConnectionAttemptActive(guard);
    const password = await resolvePassword(ctx, options?.password, isFirstLaunch);
    this._assertConnectionAttemptActive(guard);
    await this._runConnectionMutation(
      guard,
      () => ensureVaultReady({ userAgent, emitter, password, isFirstLaunch }),
    );

    // 3. Normalize module requests.
    const permissionRequests = normalizeModuleRequests(options?.modules);

    // 4. Delegate to the handler.
    const result = await handler.requestAccess({ permissionRequests });
    this._assertConnectionAttemptActive(guard);
    if (!result) {
      throw new ConnectDeniedError('[@enbox/auth] Connect was denied or cancelled by the user.');
    }

    return this._commitConnectionResult(guard, async (): Promise<AgentSession> => {
      // 5. Validate the returned grants against the request before importing
      //    anything — grantee must be the delegate DID and every scope must
      //    have been requested.
      validateConnectResultGrants(result, permissionRequests);

      // 6. Import delegate DID, process grants, set up sync.
      const {
        delegatePortableDid, connectedDid, delegateGrants, sessionRevocations,
      } = result;
      const identity = await importDelegateAndSetupSync({
        userAgent, delegatePortableDid, connectedDid, delegateGrants,
        flowName: 'Connect',
      });

      // 7. Persist this approval's revocation metadata and finalize the session.
      return finalizeDelegateSession({
        userAgent, emitter, storage, identity,
        connectedDid, delegateDid : delegatePortableDid.uri, sync,
        signal      : guard.sessionLifetime.signal,
        sessionRevocations,
      });
    });
  }

  /** Re-grant the current delegated session without replacing its local DID. */
  private async _refresh(
    options: RefreshOptions,
    monitor?: ConnectionMonitorState,
  ): Promise<AgentSession> {
    this._guardShutdown();
    if (this._session?.delegateDid === undefined) {
      throw new Error('[@enbox/auth] refresh() requires an active delegated session.');
    }

    if (this._sessionLifetime === undefined) {
      throw new Error('[@enbox/auth] refresh() requires an active session lifetime.');
    }

    return this._withConnectionAttempt(
      (guard) => this._handlerRefresh(options, guard),
      monitor,
    );
  }

  private async _handlerRefresh(
    options: RefreshOptions,
    guard: ConnectionAttemptGuard,
  ): Promise<AgentSession> {
    const currentSession = this._session;
    const connectedDid = currentSession?.did;
    const delegateDid = currentSession?.delegateDid;
    if (connectedDid === undefined || delegateDid === undefined) {
      throw new Error('[@enbox/auth] refresh() requires an active delegated session.');
    }

    if (!Array.isArray(options?.modules) || options.modules.length === 0) {
      throw new Error('[@enbox/auth] refresh() requires at least one module request.');
    }

    const handler = options.connectHandler ?? this._connectHandler;
    if (handler === undefined) {
      throw new Error(
        '[@enbox/auth] No connect handler provided. ' +
        'Install @enbox/browser and pass BrowserConnectHandler(), ' +
        'or provide a custom ConnectHandler.'
      );
    }

    const identity = await this._userAgent.identity.get({ didUri: delegateDid });
    this._assertConnectionAttemptActive(guard);
    if (identity === undefined || identity.metadata.connectedDid !== connectedDid) {
      throw new Error(
        `[@enbox/auth] Active delegate identity '${delegateDid}' is not connected to '${connectedDid}'.`
      );
    }

    const delegatePortableDid = await this._userAgent.did.export({
      didUri : delegateDid,
      tenant : identity.metadata.tenant,
    });
    this._assertConnectionAttemptActive(guard);
    if (delegatePortableDid.uri !== delegateDid) {
      throw new Error(
        `[@enbox/auth] Exported delegate DID '${delegatePortableDid.uri}', expected '${delegateDid}'.`
      );
    }
    const permissionRequests = normalizeModuleRequests(options.modules);
    const result = await handler.requestAccess({
      permissionRequests,
      delegatePortableDid,
      requestType         : 'refresh',
      expectedProviderDid : connectedDid,
    });
    this._assertConnectionAttemptActive(guard);
    if (result === undefined) {
      throw new ConnectDeniedError('[@enbox/auth] Refresh was denied or cancelled by the user.');
    }

    if (result.connectedDid !== connectedDid) {
      throw new Error(
        `[@enbox/auth] Refresh returned connected DID '${result.connectedDid}', expected '${connectedDid}'.`
      );
    }
    if (result.delegatePortableDid.uri !== delegateDid) {
      throw new Error(
        `[@enbox/auth] Refresh returned delegate DID '${result.delegatePortableDid.uri}', expected '${delegateDid}'.`
      );
    }

    return this._commitConnectionResult(guard, async (): Promise<AgentSession> => {
      validateConnectResultGrants(result, permissionRequests);
      await processDelegateGrantsForExistingIdentity({
        userAgent      : this._userAgent,
        connectedDid,
        delegateDid,
        delegateGrants : result.delegateGrants,
      });
      await this._userAgent.permissions.clear();

      return finalizeDelegateSession({
        userAgent          : this._userAgent,
        emitter            : this._emitter,
        storage            : this._storage,
        identity,
        connectedDid,
        delegateDid,
        sync               : this._defaultSync,
        sessionRevocations : result.sessionRevocations,
        startSync          : false,
        emitIdentityAdded  : false,
        signal             : guard.sessionLifetime.signal,
      });
    });
  }

  /** Run one serialized connection-monitor poll. */
  private async _pollConnectionMonitor(monitor: ConnectionMonitorState): Promise<void> {
    if (this._connectionMonitor !== monitor || monitor.isPolling || this._isConnecting) {
      return;
    }

    const session = this._session;
    monitor.isPolling = true;
    try {
      const status = await this.getConnectionStatus({
        checkRevoked                 : monitor.options.checkRevoked,
        expiringSoonThresholdSeconds : monitor.options.expiringSoonThresholdSeconds,
      });
      if (this._connectionMonitor !== monitor || this._isConnecting || this._session !== session) {
        return;
      }

      await this._handleConnectionMonitorStatus(monitor, status);

      if (
        monitor.options.syncRemoteGrants !== false &&
        status.state !== 'expired' &&
        status.state !== 'revoked' &&
        this._connectionMonitor === monitor &&
        !this._isConnecting &&
        this._session === session
      ) {
        const syncOptions = typeof monitor.options.syncRemoteGrants === 'object'
          ? monitor.options.syncRemoteGrants
          : undefined;
        try {
          await this.syncRemoteGrants(syncOptions);
        } catch {
          // Remote grant discovery in the connection monitor is best-effort;
          // transient offline or remote DWN errors must not fail local status monitoring.
        }
      }
    } catch (error: unknown) {
      this._handleConnectionMonitorError(monitor, error);
    } finally {
      monitor.isPolling = false;
    }
  }

  /** Emit lifecycle events for a resolved connection-status snapshot and trigger auto-refresh when eligible. */
  private async _handleConnectionMonitorStatus(
    monitor: ConnectionMonitorState,
    status: ConnectionStatus,
  ): Promise<void> {
    const statusKey = `${status.connectSessionId ?? 'none'}:${status.state}`;
    if (statusKey === monitor.lastStatusKey) {
      return;
    }

    if (status.state === 'expired' || status.state === 'revoked') {
      const session = this._session;
      const confirmed = await this._userAgent.sync.pauseIdentity({
        did              : status.connectedDid!,
        delegateDid      : status.delegateDid!,
        connectSessionId : status.connectSessionId!,
      });
      if (!confirmed || this._connectionMonitor !== monitor || this._isConnecting || this._session !== session) {
        return;
      }
    }
    monitor.lastStatusKey = statusKey;

    if (status.state === 'expiring-soon') {
      this._emitter.emit('connection-expiring', { status });
    } else if (status.state === 'expired' || status.state === 'revoked') {
      this._emitter.emit('connection-expired', { status });
    }

    const autoRefresh = monitor.options.autoRefresh;
    if (autoRefresh === undefined || this._isConnecting ||
      (status.state !== 'expiring-soon' && status.state !== 'expired')) {
      return;
    }

    const attemptKey = `${status.connectSessionId ?? status.delegateDid ?? 'unknown'}:${status.state}`;
    if (monitor.autoRefreshAttempts.has(attemptKey)) {
      return;
    }
    monitor.autoRefreshAttempts.add(attemptKey);
    await this._refresh(autoRefresh, monitor);
  }

  /** Handle an error thrown while polling a connection monitor. */
  private _handleConnectionMonitorError(monitor: ConnectionMonitorState, error: unknown): void {
    if (this._connectionMonitor !== monitor) {
      return;
    }

    if (monitor.options.onError !== undefined) {
      try {
        monitor.options.onError(error);
      } catch (callbackError: unknown) {
        console.error('[@enbox/auth] Connection monitor error callback failed:', callbackError);
      }
    } else if (!isDidResolutionUnavailableError(error)) {
      console.error('[@enbox/auth] Connection monitor failed:', error);
    }
  }

  /**
   * Build a `FlowContext` from the manager's current state.
   *
   * Replaces the 5 manual inline context constructions that were
   * previously duplicated across `connect()`, `walletConnect()`,
   * `restoreFromPhrase()`, `importFromPortable()`, and `restoreSession()`.
   */
  private _flowContext(guard: ConnectionAttemptGuard): FlowContext {
    return {
      userAgent                  : this._userAgent,
      emitter                    : this._emitter,
      storage                    : this._storage,
      sessionSignal              : guard.sessionLifetime.signal,
      operationSignal            : AbortSignal.any([guard.lifecycleSignal, guard.sessionLifetime.signal]),
      defaultPassword            : this._defaultPassword,
      passwordProvider           : this._passwordProvider,
      defaultSync                : this._defaultSync,
      defaultIdentitySyncModules : this._defaultIdentitySyncModules,
      defaultDwnEndpoints        : this._defaultDwnEndpoints,
      registration               : this._registration,
      assertActive               : (): void => this._assertConnectionAttemptActive(guard),
      runMutation                : <T>(operation: () => Promise<T>): Promise<T> =>
        this._runConnectionMutation(guard, operation),
      commitSession: <T extends AgentSession | undefined>(
        operation: () => Promise<T>, options?: { completeVaultSetup?: boolean },
      ): Promise<T> => this._commitConnectionResult(guard, operation, options),
    };
  }

  /**
   * Template for connection flows that follow the guard → try/finally → setState pattern.
   *
   * Consolidates the duplicated concurrency guard, `_isConnecting` flag management,
   * and unused-lifetime cleanup across `connect()`, `walletConnect()`,
   * `restoreFromPhrase()`, `importFromPortable()`, `restoreSession()`, and
   * `refresh()`.
   *
   * Also short-circuits if the manager has already been shut down — using
   * a closed manager would otherwise fail deep inside sync/storage with an
   * unhelpful error.
   */
  private async _withConnectionAttempt<T extends AgentSession | undefined>(
    fn: (guard: ConnectionAttemptGuard) => Promise<T>,
    monitor?: ConnectionMonitorState,
  ): Promise<T> {
    this._guardShutdown();
    this._guardConcurrency();
    this._isConnecting = true;
    const guard: ConnectionAttemptGuard = {
      lifecycleSignal : this._lifecycleController.signal,
      monitor,
      sessionLifetime : new AbortController(),
    };

    try {
      return await fn(guard);
    } finally {
      if (this._sessionLifetime !== guard.sessionLifetime) {
        guard.sessionLifetime.abort();
      }
      this._isConnecting = false;
    }
  }

  /** Serialize connection mutations against teardown without locking user waits. */
  private async _acquireLifecycleCommit(): Promise<() => void> {
    const previous = this._lifecycleCommitTail;
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    this._lifecycleCommitTail = previous.then(() => gate);
    await previous;

    let released = false;
    return (): void => {
      if (!released) {
        released = true;
        releaseGate();
      }
    };
  }

  /** Run a non-terminal connection mutation at the lifecycle linearization point. */
  private async _runConnectionMutation<T>(
    guard: ConnectionAttemptGuard,
    operation: () => Promise<T>,
  ): Promise<T> {
    const releaseCommit = await this._acquireLifecycleCommit();
    try {
      this._assertConnectionAttemptActive(guard);
      const result = await operation();
      this._assertConnectionAttemptActive(guard);
      return result;
    } finally {
      releaseCommit();
    }
  }

  /** Finalize, install, and publish a connection session before queued teardown can run. */
  private async _commitConnectionResult<T extends AgentSession | undefined>(
    guard: ConnectionAttemptGuard,
    operation: () => Promise<T>,
    options: { publishSessionStart?: boolean; completeVaultSetup?: boolean } = {},
  ): Promise<T> {
    const { publishSessionStart = true, completeVaultSetup = false } = options;
    const assertVaultSetupReady = async (): Promise<void> => {
      const pendingSetup = await this._userAgent.vault.getPendingSetup();
      const vaultDid = await this._userAgent.vault.getDid();
      if (vaultDid.metadata.published === false) {
        throw new Error('Vault recovery endpoints are unpublished. Retry restoreFromPhrase() with explicit dwnEndpoints.');
      }
      if (!completeVaultSetup && pendingSetup !== undefined) {
        throw new Error('Vault setup is incomplete. Retry connectVault() to finish setup and receive the recovery phrase.');
      }
    };
    const releaseCommit = await this._acquireLifecycleCommit();
    try {
      return await runAuthSessionLifecycle(async (): Promise<T> => {
        this._assertConnectionAttemptActive(guard);
        await assertVaultSetupReady();
        this._assertConnectionAttemptActive(guard);
        const session = await operation();
        if (session !== undefined) {
          await assertVaultSetupReady();
          if (completeVaultSetup) {
            await this._userAgent.vault.clearPendingSetup();
          }
          const previousDelegateDid = this._session?.delegateDid;
          if (previousDelegateDid !== undefined && previousDelegateDid !== session.delegateDid) {
            this._userAgent.dwn.clearDelegateDecryptionKeys(previousDelegateDid);
          }
          this._abortSessionLifetime();

          this._session = session;
          this._sessionLifetime = guard.sessionLifetime;
          this._setState('connected');
          if (publishSessionStart) {
            this._emitter.emit('session-start', {});
          }
        }
        return session;
      });
    } finally {
      releaseCommit();
    }
  }

  private _assertConnectionAttemptActive(guard: ConnectionAttemptGuard): void {
    const monitorInvalidated = guard.monitor !== undefined && this._connectionMonitor !== guard.monitor;
    if (guard.lifecycleSignal.aborted || guard.sessionLifetime.signal.aborted ||
      this._isShuttingDown || this._isShutDown || monitorInvalidated) {
      throw new Error('[@enbox/auth] Connection attempt was invalidated by a session lifecycle change.');
    }
  }

  private _invalidateConnectionAttempts(): void {
    this._lifecycleController.abort();
    this._lifecycleController = new AbortController();
  }

  /** Abort and release the current application-session lifetime, if any. */
  private _abortSessionLifetime(): void {
    this._sessionLifetime?.abort();
    this._sessionLifetime = undefined;
    this._preSessionController?.abort();
    this._preSessionController = undefined;
    this._remoteGrantSync = undefined;
    this._lastRemoteGrantSync = undefined;
  }

  private _setState(state: AuthState): void {
    if (state === this._state) {return;}
    const previous = this._state;
    this._state = state;
    this._emitter.emit('state-change', { previous, current: state });
  }

  private _guardConcurrency(): void {
    if (this._isConnecting) {
      throw new Error(
        '[@enbox/auth] A connection attempt is already in progress. ' +
        'Wait for it to complete before starting another.'
      );
    }
  }

  private _guardShutdown(): void {
    if (this._isShuttingDown || this._isShutDown) {
      throw new Error(
        '[@enbox/auth] AuthManager is shutting down or has been shut down and cannot be reused. ' +
        'Create a new instance via AuthManager.create().'
      );
    }
  }
}
