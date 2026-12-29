/**
 * Shared helpers for connect flows.
 *
 * Consolidates duplicated logic across `vault-connect`, `session-restore`,
 * `wallet-connect`, and `import-identity` flows:
 *
 * - Password resolution chain
 * - Vault init/start lifecycle
 * - Sync interval calculation and startup
 * - `connectedDid` / `delegateDid` derivation from identity metadata
 * - Session finalization (atomic storage persistence + AgentSession construction)
 *
 * @module
 * @internal
 */

import type { GenericMessage } from '@enbox/dwn-sdk-js';
import type { PortableDid } from '@enbox/dids';
import type { AgentSessionIdentity, BearerIdentity, DwnDataEncodedRecordsWriteMessage, EnboxUserAgent, PermissionGrantEntry, SyncLifecycleOptions } from '@enbox/agent';

import type { AuthEventEmitter } from '../events.js';
import type { PasswordProvider } from '../password-provider.js';
import type { RevocationEntry } from './session-state.js';
import type { IdentitySyncModules, RegistrationOptions, StorageAdapter, SyncOption } from '../types.js';

import { AgentSession, DwnInterface, DwnPermissionGrant, HdIdentityVaultRecoveryPhraseMismatchError, normalizeSyncModules } from '@enbox/agent';
import { Convert, runWithCrossContextLock } from '@enbox/common';
import { DataStream, PermissionsModule } from '@enbox/dwn-sdk-js';

import { RecoveryPhraseMismatchError } from '../errors.js';
import { DEFAULT_DWN_ENDPOINTS, INSECURE_DEFAULT_PASSWORD } from '../types.js';
import { persistSessionBinding, readPersistedSession } from './session-state.js';

const AUTH_SESSION_LIFECYCLE_LOCK = 'enbox:auth:session-lifecycle';

/** Serialize persisted auth-session transitions across browser contexts or callers in one process. */
export async function runAuthSessionLifecycle<T>(operation: () => Promise<T>): Promise<T> {
  return runWithCrossContextLock(AUTH_SESSION_LIFECYCLE_LOCK, operation);
}

const ownerSyncRootsBySession = new WeakMap<AgentSession, Readonly<[string, ...string[]]>>();

/** @internal Effective opted-in owner roots for one exact session; absent for literal scopes and delegates. */
export function getOwnerSyncModuleRootsForSession(session: AgentSession): Readonly<[string, ...string[]]> | undefined {
  return ownerSyncRootsBySession.get(session);
}

/** Validate and snapshot the owner policy without broadening literal scopes. */
function ownerRootsFromPolicy(scope: IdentitySyncModules | undefined): Readonly<[string, ...string[]]> | undefined {
  if (scope === undefined || scope === 'all' || Array.isArray(scope)) {
    return undefined;
  }
  if (scope === null || typeof scope !== 'object' || Object.keys(scope).some(key => key !== 'roots') || !Array.isArray(scope.roots)) {
    throw new TypeError('Owner module scope must specify roots as a non-empty module URI array.');
  }
  return Object.freeze(normalizeSyncModules(scope.roots));
}

// ─── FlowContext ─────────────────────────────────────────────────

/**
 * Unified context passed from `AuthManager` to every connect flow.
 *
 * AuthManager owns the required lifecycle guards and serialized mutations.
 * Flow-specific configuration remains optional.
 *
 * @internal
 */
export interface FlowContext {
  userAgent: EnboxUserAgent;
  emitter: AuthEventEmitter;
  storage: StorageAdapter;
  /** Signal owned by the AuthManager for the session this flow may create. */
  sessionSignal: AbortSignal;
  /** Current operation generation, independent from the committed session lifetime. */
  operationSignal: AbortSignal;
  defaultPassword?: string;
  passwordProvider?: PasswordProvider;
  defaultSync?: SyncOption;
  defaultIdentitySyncModules?: IdentitySyncModules;
  defaultDwnEndpoints?: string[];
  registration?: RegistrationOptions;
  /** Throws when teardown invalidated this manager-owned flow. */
  assertActive: () => void;
  /** Serializes a local mutation against session teardown. */
  runMutation: <T>(operation: () => Promise<T>) => Promise<T>;
  /** Serializes terminal finalization and installs the returned session. */
  commitSession: <T extends AgentSession | undefined>(
    operation: () => Promise<T>, options?: { completeVaultSetup?: boolean },
  ) => Promise<T>;
}

// ─── resolvePassword ─────────────────────────────────────────────

/**
 * Resolve a password through the standard chain:
 * explicit option → manager default → provider → insecure fallback.
 *
 * Emits a console warning when the insecure default or an empty string is used,
 * unless `warnOnDefault` is `false` (used by delegated flows where the external
 * wallet retains the user's owner recovery phrase while the dapp persists local
 * credentials such as the delegated identity for session restore and the local
 * agent DID).
 *
 * @param ctx           - The flow context (provides `defaultPassword` and `passwordProvider`).
 * @param explicit      - An explicit password from the caller (highest priority).
 * @param isFirstLaunch - Whether the vault has never been initialized.
 * @param options       - Warning policy options (`warnOnDefault` defaults to `true`).
 * @returns The resolved password string.
 *
 * @internal
 */
export async function resolvePassword(
  ctx: Pick<FlowContext, 'defaultPassword' | 'passwordProvider'>,
  explicit: string | undefined,
  isFirstLaunch: boolean,
  { warnOnDefault = true }: { warnOnDefault?: boolean } = {},
): Promise<string> {
  let password = explicit ?? ctx.defaultPassword;

  if (!password && ctx.passwordProvider) {
    try {
      password = await ctx.passwordProvider.getPassword({
        reason: isFirstLaunch ? 'create' : 'unlock',
      });
    } catch (error: unknown) {
      // Log the provider error so developers can distinguish "provider
      // threw" from "no provider configured".  We still fall through to
      // the insecure default because the vault must be unlockable for the
      // session to proceed.
      console.error('[@enbox/auth] Password provider threw an error:', error);
    }
  }

  password ??= INSECURE_DEFAULT_PASSWORD;

  // Two cases reach this branch: no password was supplied at any level
  // (and we fell through to the insecure default), or the caller explicitly
  // supplied an empty string. Both produce a vault with effectively zero
  // password protection — surface a single warning on owner-vault flows.
  if (warnOnDefault && (password === INSECURE_DEFAULT_PASSWORD || password.length === 0)) {
    console.warn(
      '[@enbox/auth] SECURITY WARNING: No password set (or an empty string was supplied). ' +
      'Using an insecure default; this leaves the identity vault unprotected. ' +
      'Set a non-empty password via AuthManager.create({ password }) or connect({ password }).'
    );
  }

  return password;
}

// ─── ensureVaultReady ────────────────────────────────────────────

/**
 * Reject statically configured blank passwords on a delegated first launch
 * before prompting the wallet so approval cannot strand grants.
 *
 * Preserves omitted passwords (which resolve via `passwordProvider` or the
 * default password after approval) and explicit empty strings when
 * `passwordProvider` is configured (which fall through to the provider).
 */
function assertConfiguredDelegatePasswordValid(
  ctx: Pick<FlowContext, 'defaultPassword' | 'passwordProvider'>,
  explicitPassword?: string,
): void {
  const configuredPassword = explicitPassword ?? ctx.defaultPassword;
  if (configuredPassword === undefined) {
    return;
  }

  if (configuredPassword.length === 0 && ctx.passwordProvider !== undefined) {
    return;
  }

  if (typeof configuredPassword !== 'string' || configuredPassword.trim().length === 0) {
    throw new Error(
      '[@enbox/auth] Vault password cannot be blank. ' +
      'Provide a non-empty password, configure a passwordProvider, or omit the password.'
    );
  }
}

function wrapPostApprovalVaultError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(
    `[@enbox/auth] Local vault setup failed after wallet approval: ${message} ` +
    'Revoke the approved session in your wallet.',
    { cause: error },
  );
}

async function runVaultStep<T>(
  operation: () => Promise<T>,
  onVaultError?: (error: unknown) => unknown,
): Promise<T> {
  try {
    return await operation();
  } catch (error: unknown) {
    throw onVaultError ? onVaultError(error) : error;
  }
}

/**
 * Prepare the local vault before requesting wallet approval for a delegated
 * connect flow.
 *
 * - **Existing vault (`!firstLaunch`)**: unlocks immediately so a wrong
 *   password fails before the wallet issues grants; returns `false`.
 * - **Brand-new vault (`firstLaunch`)**: validates any statically configured
 *   password up front and defers local vault initialization until after
 *   approval and grant validation; returns `true`.
 *
 * @returns `true` if vault setup was deferred until after approval, `false` if
 *   the existing vault was already opened.
 *
 * @internal
 */
export async function prepareDelegateVaultBeforeApproval(
  ctx: FlowContext,
  explicitPassword?: string,
): Promise<boolean> {
  const isFirstLaunch = await ctx.userAgent.firstLaunch();
  ctx.assertActive();

  if (isFirstLaunch) {
    assertConfiguredDelegatePasswordValid(ctx, explicitPassword);
    return true;
  }

  await openDelegateVault(ctx, explicitPassword, { isFirstLaunch: false });
  return false;
}

/**
 * Complete deferred first-launch local vault setup after wallet approval and
 * grant validation succeed.
 *
 * Re-reads `firstLaunch()` both before password resolution and inside the
 * cross-context lifecycle lock so concurrent managers racing on the same
 * vault initialize once and all unlock cleanly. Unavoidable vault setup
 * failures preserve the original cause and instruct the caller to revoke the
 * approved session in their wallet; manager invalidation errors from
 * `ctx.assertActive()` propagate untouched.
 *
 * @internal
 */
export async function finishDelegateVaultAfterApproval(
  ctx: FlowContext,
  explicitPassword?: string,
): Promise<void> {
  await openDelegateVault(ctx, explicitPassword, { onVaultError: wrapPostApprovalVaultError });
}

/**
 * Create or unlock the local vault used by a delegated connect flow without
 * emitting the owner-vault default-password warning.
 *
 * Reads `userAgent.firstLaunch()` internally unless `options.isFirstLaunch` is
 * supplied, and re-checks `firstLaunch()` inside the cross-context lifecycle
 * lock on first launch.
 *
 * @internal
 */
export async function openDelegateVault(
  ctx: FlowContext,
  explicitPassword?: string,
  options: {
    isFirstLaunch?: boolean;
    onVaultError?: (error: unknown) => unknown;
  } = {},
): Promise<void> {
  const { userAgent, emitter } = ctx;
  const isFirstLaunch = options.isFirstLaunch ?? await runVaultStep(
    () => userAgent.firstLaunch(),
    options.onVaultError,
  );
  if (options.isFirstLaunch === undefined) {
    ctx.assertActive();
  }

  const password = await resolvePassword(ctx, explicitPassword, isFirstLaunch, { warnOnDefault: false });
  ctx.assertActive();
  await ctx.runMutation(() => runVaultStep(
    () => ensureVaultReady({
      userAgent,
      emitter,
      password,
      isFirstLaunch,
      recheckFirstLaunchInLock: isFirstLaunch,
    }),
    options.onVaultError,
  ));
}

/**
 * Initialize or recover the vault, start the agent, then emit `vault-unlocked`.
 *
 * When `recoveryPhrase` is supplied for an already-initialized vault, the phrase is verified
 * against the stored agent DID and the vault password is reset without replacing local data.
 *
 * When `recheckFirstLaunchInLock` is `true` and `isFirstLaunch` is `true`, `userAgent.firstLaunch()`
 * is re-checked inside the cross-context lifecycle lock immediately before initialization so a
 * competing context that initialized the same vault store first causes this caller to unlock
 * via `userAgent.start()` instead of attempting a duplicate initialization.
 *
 * @returns The recovery phrase if the vault was just initialized, otherwise `undefined`.
 *
 * @internal
 */
export async function ensureVaultReady(params: {
  userAgent: EnboxUserAgent;
  emitter: AuthEventEmitter;
  password: string;
  isFirstLaunch: boolean;
  recheckFirstLaunchInLock?: boolean;
  recoveryPhrase?: string;
  pendingSetup?: { registrationRequired: boolean };
  dwnEndpoints?: string[];
  deferDwnEndpointBootstrap?: boolean;
  onVaultPasswordCommitted?: () => void;
}): Promise<string | undefined> {
  const { userAgent, emitter, password, isFirstLaunch, recheckFirstLaunchInLock = false } = params;
  let recoveryPhrase: string | undefined;

  await runAuthSessionLifecycle(async (): Promise<void> => {
    if (isFirstLaunch) {
      const shouldInitialize = recheckFirstLaunchInLock
        ? await userAgent.firstLaunch()
        : true;
      if (shouldInitialize) {
        recoveryPhrase = await userAgent.initialize({
          password,
          recoveryPhrase            : params.recoveryPhrase,
          pendingSetup              : params.pendingSetup,
          dwnEndpoints              : params.dwnEndpoints,
          deferDwnEndpointBootstrap : params.deferDwnEndpointBootstrap,
        });
      }
    } else if (params.recoveryPhrase !== undefined) {
      try {
        await userAgent.vault.resetPasswordWithRecoveryPhrase({
          recoveryPhrase              : params.recoveryPhrase,
          password,
          deferDwnEndpointReplacement : true,
          deferDwnEndpointBootstrap   : params.deferDwnEndpointBootstrap,
          ...(params.dwnEndpoints === undefined ? {} : {
            dwnEndpoints: params.dwnEndpoints,
          }),
        });
      } catch (error) {
        if (error instanceof HdIdentityVaultRecoveryPhraseMismatchError) {
          throw new RecoveryPhraseMismatchError();
        }
        throw error;
      }
    }
  });

  if (params.recoveryPhrase !== undefined) {
    params.onVaultPasswordCommitted?.();
  }

  await runAuthSessionLifecycle(() => userAgent.start({ password }));
  emitter.emit('vault-unlocked', {});

  return recoveryPhrase;
}

// ─── Sync startup ───────────────────────────────────────────────

/**
 * Resolve a {@link SyncOption} into explicit `startSync` parameters. Sync is
 * always live; the interval only paces the engine's periodic durable feed
 * settle check. No interval is defaulted here — omitting it defers to the
 * engine's default, keeping that value defined in one place.
 *
 * - `undefined` / `'live'` → the engine's default settle-check interval.
 * - `{ interval? }` → the given settle-check interval, if any.
 * - A bare interval string → that settle-check interval.
 *
 * @internal
 */
export function resolveSyncOption(
  sync: Exclude<SyncOption, 'off'> | undefined,
): { interval?: string } {
  if (sync === undefined || sync === 'live') {
    return {};
  }

  if (typeof sync === 'object') {
    return sync.interval === undefined ? {} : { interval: sync.interval };
  }

  return { interval: sync };
}

/**
 * Start DWN synchronisation if `sync` is not `'off'` and wait for its initial
 * catch-up. Use this only when subsequent work requires a ready sync runtime;
 * terminal auth paths should use {@link startSyncInBackgroundIfEnabled} so
 * network catch-up is not part of session creation.
 *
 * @internal
 */
export async function startSyncAndWaitIfEnabled(
  userAgent: EnboxUserAgent,
  sync: SyncOption | undefined,
): Promise<void> {
  if (sync === 'off') {
    return;
  }

  if (userAgent.sync.hasActiveSubscriptions) { return; } // setIdentityOptions() hot-adds inline
  await userAgent.sync.startSync(resolveSyncOption(sync));
}

type BackgroundSyncStart = {
  cleanupStarted: boolean;
  restart?: {
    signal: AbortSignal | undefined;
    sync: SyncOption | undefined;
  };
  signal: AbortSignal | undefined;
};

const backgroundSyncStarts = new WeakMap<EnboxUserAgent, BackgroundSyncStart>();

/**
 * Begin DWN synchronisation without making initial network catch-up part of
 * the auth critical path. Startup failures are reported instead of becoming
 * unhandled rejections or invalidating an otherwise usable local session.
 * Concurrent requests share the in-flight startup. If that startup outlives
 * its session, the runtime is stopped after startup settles so a timed-out
 * lock cannot leave sync running behind a locked vault.
 *
 * @internal
 */
export function startSyncInBackgroundIfEnabled(
  userAgent: EnboxUserAgent,
  sync: SyncOption | undefined,
  signal?: AbortSignal,
): void {
  if (sync === 'off' || signal?.aborted) {
    return;
  }

  const activeStart = backgroundSyncStarts.get(userAgent);
  if (activeStart !== undefined) {
    activeStart.signal = signal;
    if (activeStart.cleanupStarted) {
      activeStart.restart = { signal, sync };
    }
    return;
  }

  const start: BackgroundSyncStart = { cleanupStarted: false, signal };
  backgroundSyncStarts.set(userAgent, start);

  void (async (): Promise<void> => {
    try {
      await startSyncAndWaitIfEnabled(userAgent, sync);
    } catch (error: unknown) {
      console.error('[@enbox/auth] Sync failed:', error);
    }

    if (start.signal?.aborted && backgroundSyncStarts.get(userAgent) === start) {
      start.cleanupStarted = true;
      try {
        await userAgent.sync.stopSync();
      } catch (error: unknown) {
        console.error('[@enbox/auth] Sync cleanup failed:', error);
      }
    }
  })().finally((): void => {
    if (backgroundSyncStarts.get(userAgent) === start) {
      backgroundSyncStarts.delete(userAgent);
      if (start.restart !== undefined) {
        startSyncInBackgroundIfEnabled(userAgent, start.restart.sync, start.restart.signal);
      }
    }
  });
}

// ─── createDefaultIdentity ──────────────────────────────────────

/**
 * Create a new `did:dht` identity with Ed25519 signing and X25519
 * encryption keys, and a DWN service endpoint.
 *
 * This consolidates the identical identity creation block that was
 * duplicated across vault recovery and identity import flows.
 *
 * @internal
 */
export async function createDefaultIdentity(
  userAgent: EnboxUserAgent,
  dwnEndpoints: string[] = DEFAULT_DWN_ENDPOINTS,
  name = 'Default',
): Promise<BearerIdentity> {
  return userAgent.identity.create({
    didMethod  : 'dht',
    metadata   : { name },
    didOptions : {
      services: [
        {
          id              : 'dwn',
          type            : 'DecentralizedWebNode',
          serviceEndpoint : dwnEndpoints,
        }
      ],
      verificationMethods: [
        {
          algorithm : 'Ed25519',
          id        : 'sig',
          purposes  : ['assertionMethod', 'authentication'],
        },
        {
          algorithm : 'X25519',
          id        : 'enc',
          purposes  : ['keyAgreement'],
        },
      ],
    },
  });
}

// ─── resolveIdentityDids ────────────────────────────────────────

/**
 * Derive `connectedDid` and `delegateDid` from identity metadata.
 *
 * For a **local** identity: `connectedDid` is the identity's own DID URI
 * and `delegateDid` is `undefined`.
 *
 * For a **wallet-connected** identity: `connectedDid` is the external wallet
 * DID, and `delegateDid` is the local identity's DID URI.
 *
 * @param identity - The bearer identity to extract DIDs from.
 *
 * @internal
 */
export function resolveIdentityDids(
  identity: BearerIdentity,
): {
  connectedDid: string;
  delegateDid: string | undefined;
} {
  const connectedDid = identity.metadata.connectedDid ?? identity.did.uri;
  const delegateDid = identity.metadata.connectedDid
    ? identity.did.uri
    : undefined;
  return { connectedDid, delegateDid };
}

// ─── deriveSyncScopeFromGrants ──────────────────────────────────

/**
 * Derive the sync module scope from a set of parsed permission grants.
 *
 * Only `Messages.Read` grants authorize feed sync operations. Other grant types
 * (Records.Write, Modules.Query, etc.) are ignored even if they contain a
 * `module` field — they do not authorize message-feed reads.
 *
 * - Unscoped `Messages.Read` (no `module`) → `'all'` (full replica)
 * - Scoped `Messages.Read` grants → collected module URIs
 * - No sync-relevant grants → `[]` (caller should unregister)
 *
 * Expired grants are excluded.
 *
 * @internal
 */
export function deriveSyncScopeFromGrants(grants: DwnPermissionGrant[]): 'all' | string[] {
  const now = new Date().toISOString();
  const modules = new Set<string>();

  for (const grant of grants) {
    // Only Messages.Read grants authorize sync. The discriminated union
    // (`PermissionScope = Messages | Modules | Records`) narrows
    // `scope.module` to `string | undefined` after the interface +
    // method checks — no cast needed.
    const { scope } = grant;
    if (scope.interface !== 'Messages' || scope.method !== 'Read') {
      continue;
    }

    // Skip expired grants.
    if (grant.dateExpires && grant.dateExpires <= now) {
      continue;
    }

    const module = scope.module;
    if (module === undefined) {
      // Unrestricted Messages.Read — delegate can sync all modules.
      return 'all';
    }
    if (module !== PermissionsModule.uri) {
      if (scope.modulePath !== undefined || scope.contextId !== undefined) {
        continue;
      }
      modules.add(module);
    }
  }

  return [...modules];
}

/**
 * Query the delegate's stored grants and revocations, filter out revoked
 * and expired grants, and derive the sync module scope.
 *
 * Used by both `restoreSession()` and `switchIdentity()` to compute the
 * correct sync registration from persisted grant state. Callers may bound
 * the read-only lookup; a timed-out query can finish in the background but
 * cannot continue into sync-registration mutation.
 *
 * @internal
 */
export async function deriveActiveSyncScope(
  userAgent: EnboxUserAgent,
  delegateDid: string,
  timeout?: number,
): Promise<'all' | string[]> {
  const grantQuery = userAgent.permissions.fetchGrants({
    author       : delegateDid,
    target       : delegateDid,
    grantee      : delegateDid,
    checkRevoked : true,
    activeOnly   : true,
  });
  const grantEntries: PermissionGrantEntry[] = timeout === undefined
    ? await grantQuery
    : await new Promise<PermissionGrantEntry[]>((resolve, reject) => {
      const timeoutId = setTimeout((): void => {
        reject(new Error(`[@enbox/auth] Sync scope query timed out after ${timeout} milliseconds.`));
      }, timeout);
      void grantQuery.then(
        (entries): void => {
          clearTimeout(timeoutId);
          resolve(entries);
        },
        (error: unknown): void => {
          clearTimeout(timeoutId);
          reject(error);
        },
      );
    });

  return deriveSyncScopeFromGrants(grantEntries.map(({ grant }) => grant));
}

// ─── applyIdentitySyncScope ─────────────────────────────────────

/**
 * Apply auth's sync registration policy for one identity scope.
 *
 * An omitted scope leaves application-owned registration unchanged, an empty
 * derived scope removes stale delegate registration, and every usable scope is
 * registered with the optional delegate DID.
 *
 * @returns Whether the identity was registered for sync.
 * @internal
 */
export async function applyIdentitySyncScope(params: {
  userAgent: EnboxUserAgent;
  connectedDid: string;
  delegateDid?: string;
  scope: IdentitySyncModules | string[] | undefined;
  lifecycleOptions?: SyncLifecycleOptions;
  skipIfUnchanged?: boolean;
}): Promise<boolean> {
  const { userAgent, connectedDid, delegateDid, scope, lifecycleOptions, skipIfUnchanged = false } = params;
  if (scope === undefined) {
    return false;
  }
  if (delegateDid !== undefined && Array.isArray(scope) && scope.length === 0) {
    await userAgent.sync.removeIdentity(connectedDid, lifecycleOptions);
    return false;
  }

  let modules: 'all' | [string, ...string[]];
  let registrationOptions = lifecycleOptions;
  if (scope === 'all' || Array.isArray(scope)) {
    modules = scope as 'all' | [string, ...string[]];
  } else {
    if (delegateDid !== undefined) {
      throw new TypeError('Owner module roots cannot replace a delegate grant-derived sync scope.');
    }
    const roots = ownerRootsFromPolicy(scope)!;
    const startedAt = Date.now();
    modules = await userAgent.sync.resolveOwnerModuleScope({ did: connectedDid, roots: [...roots] }, lifecycleOptions);
    if (lifecycleOptions?.timeout !== undefined) {
      registrationOptions = { timeout: Math.max(0, lifecycleOptions.timeout - (Date.now() - startedAt)) };
    }
  }
  const options = delegateDid === undefined
    ? { modules }
    : { delegateDid, modules };
  if (skipIfUnchanged) {
    await userAgent.sync.ensureIdentityOptions({ did: connectedDid, options }, registrationOptions);
  } else {
    await userAgent.sync.setIdentityOptions({ did: connectedDid, options }, registrationOptions);
  }
  return true;
}

// ─── registerSyncScopeForIdentity ───────────────────────────────

/**
 * Set or clear an identity's sync registration based on its derived module
 * scope.
 *
 * - For a **delegate session**: queries the delegate's active grants via
 *   {@link deriveActiveSyncScope}, then registers with `modules: 'all'` or a
 *   scoped list when grants are present, or unregisters the identity when no
 *   sync-relevant grants remain so revoked modules stop syncing.
 *
 * - For a **local session** (no `delegateDid`): registers only when the
 *   caller supplied an explicit module scope. If no scope is supplied, auth
 *   leaves local identity sync registration to the application.
 *
 * @returns Whether the identity was registered for sync.
 * @internal
 */
export async function registerSyncScopeForIdentity(params: {
  userAgent: EnboxUserAgent;
  connectedDid: string;
  delegateDid?: string;
  identitySyncModules?: IdentitySyncModules;
  lifecycleOptions?: SyncLifecycleOptions;
  skipIfUnchanged?: boolean;
}): Promise<boolean> {
  const { userAgent, connectedDid, delegateDid, identitySyncModules, lifecycleOptions, skipIfUnchanged } = params;
  const repairStartedAt = Date.now();
  const timeout = lifecycleOptions?.timeout;
  const scope = delegateDid === undefined
    ? identitySyncModules
    : await deriveActiveSyncScope(userAgent, delegateDid, timeout);

  const remainingLifecycleOptions = timeout === undefined
    ? lifecycleOptions
    : { timeout: Math.max(0, timeout - (Date.now() - repairStartedAt)) };

  return applyIdentitySyncScope({
    userAgent,
    connectedDid,
    delegateDid,
    scope,
    lifecycleOptions: remainingLifecycleOptions,
    skipIfUnchanged,
  });
}

// ─── processConnectedGrants ─────────────────────────────────────

/**
 * Process connected grants by storing them in the local DWN as the owner.
 *
 * This is the agent-level equivalent of `Enbox.processConnectedGrants()`.
 * It stores each grant, signed as owner, and returns the deduplicated
 * list of module URIs represented by the grants.
 *
 * @internal
 */
export async function processConnectedGrants(params: {
  agent: EnboxUserAgent;
  connectedDid: string;
  delegateDid: string;
  grants: DwnDataEncodedRecordsWriteMessage[];
}): Promise<'all' | string[]> {
  const { agent, connectedDid, delegateDid, grants } = params;

  // Two-phase write strategy:
  //
  // Phase 1 — delegate partition (rollbackable): write all grants into
  // the delegateDid's partition using the delegate's signing key. If any
  // write fails, delete the ones that succeeded and throw.
  //
  // Phase 2 — connected partition (not rollbackable): write grants into
  // the connectedDid's partition using processRawMessage (the delegate
  // agent doesn't hold the connectedDid's signing key, so it cannot
  // create a signed RecordsDelete to roll these back). Phase 2 only
  // runs after all phase-1 writes succeed, minimizing the orphan window.
  //
  // Both phases process grants concurrently with allSettled so a single
  // failure doesn't leave other writes racing against cleanup.

  // Prepare decoded grant data for both phases.
  const parsed = grants.map((grantMessage) => {
    const grant = DwnPermissionGrant.parse(grantMessage);
    const { encodedData, ...rawMessage } = grantMessage;
    return { grant, rawMessage, encodedData };
  });

  // ── Phase 1: delegate partition ───────────────────────────────────

  // Track which grants were actually created (202) vs already existed (409).
  // Only newly created grants should be rolled back on failure.
  const createdInPhase1 = new Set<number>();

  const delegateResults = await Promise.allSettled(parsed.map(async ({ rawMessage, encodedData }, index) => {
    const dataStream = new Blob([Convert.base64Url(encodedData).toUint8Array() as BlobPart]);
    const { reply } = await agent.processDwnRequest({
      store       : true,
      author      : delegateDid,
      target      : delegateDid,
      messageType : DwnInterface.RecordsWrite,
      signAsOwner : true,
      rawMessage,
      dataStream,
    });

    if (reply.status.code === 202) {
      createdInPhase1.add(index);
    } else if (reply.status.code !== 409) {
      throw new Error(
        `[@enbox/auth] Failed to store grant in delegate partition: ${reply.status.detail}`
      );
    }
  }));

  const rollbackPhase1Grants = async (): Promise<void> => {
    await Promise.allSettled(parsed.map(async ({ rawMessage }, index) => {
      if (!createdInPhase1.has(index)) { return; }
      try {
        await agent.processDwnRequest({
          author        : delegateDid,
          target        : delegateDid,
          messageType   : DwnInterface.RecordsDelete,
          messageParams : { recordId: rawMessage.recordId },
        });
      } catch { /* best-effort rollback */ }
    }));
  };

  const delegateFailure = delegateResults.find(
    (r): r is PromiseRejectedResult => r.status === 'rejected',
  );
  if (delegateFailure) {
    // Roll back only the grants we actually created (202), not
    // pre-existing ones that returned 409.
    await rollbackPhase1Grants();
    throw delegateFailure.reason;
  }

  // ── Phase 2: connected partition ──────────────────────────────────

  const connectedResults = await Promise.allSettled(parsed.map(async ({ rawMessage, encodedData }) => {
    const connectedReply = await agent.dwn.processRawMessage(
      connectedDid,
      rawMessage as GenericMessage,
      { dataStream: DataStream.fromBytes(Convert.base64Url(encodedData).toUint8Array()) },
    );

    if (connectedReply.status.code !== 202 && connectedReply.status.code !== 409) {
      throw new Error(
        `[@enbox/auth] Failed to store grant in connected partition: ${connectedReply.status.detail}`
      );
    }
  }));

  const connectedFailure = connectedResults.find(
    (r): r is PromiseRejectedResult => r.status === 'rejected',
  );
  if (connectedFailure) {
    // Connected-partition grants cannot be rolled back (the delegate
    // agent cannot sign RecordsDelete as connectedDid). The orphaned
    // records are harmless: the connect flow will throw, the imported
    // identity is cleaned up by importDelegateAndSetupSync(), and
    // without a registered sync identity the grants are never used.
    // Roll back only the delegate-partition grants we actually created.
    await rollbackPhase1Grants();
    throw connectedFailure.reason;
  }

  // ── Derive sync scope from the processed grants ──────────────────

  return deriveSyncScopeFromGrants(parsed.map((p) => p.grant));
}

// ─── importDelegateAndSetupSync ─────────────────────────────────

/**
 * Import a delegated DID, process its grants, and register sync.
 *
 * This is the shared post-connect lifecycle used by both the DWeb Connect
 * and relay WalletConnect flows. On failure, the imported identity is
 * cleaned up before re-throwing.
 *
 * @internal
 */
export async function importDelegateAndSetupSync(params: {
  userAgent: EnboxUserAgent;
  delegatePortableDid: PortableDid;
  connectedDid: string;
  delegateGrants: DwnDataEncodedRecordsWriteMessage[];
  flowName: string;
}): Promise<BearerIdentity> {
  const {
    userAgent, delegatePortableDid, connectedDid, delegateGrants, flowName,
  } = params;

  let identity: BearerIdentity | undefined;
  try {
    identity = await userAgent.identity.import({
      portableIdentity: {
        portableDid : delegatePortableDid,
        metadata    : {
          connectedDid,
          name   : 'Default',
          uri    : delegatePortableDid.uri,
          tenant : userAgent.agentDid.uri,
        },
      },
    });

    await processDelegateGrantsForExistingIdentity({
      userAgent,
      connectedDid,
      delegateDid: delegatePortableDid.uri,
      delegateGrants,
    });

    // No explicit sync('pull') here — startSyncInBackgroundIfEnabled() in the caller
    // runs an immediate sync cycle (both pull and push) when it starts.
    // Doing a manual pull first would double the startup burst and can
    // trigger rate limits on the remote DWN.

    return identity;
  } catch (error: unknown) {
    if (identity) {
      await deleteStoredIdentity(userAgent, identity, { continueOnDidDeleteError: true });
    }

    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`[@enbox/auth] ${flowName} failed: ${message}`, { cause: error });
  }
}

// ─── Identity deletion / delegate retirement ────────────────────

/**
 * Delete a stored DID (including its key material) and its identity record.
 *
 * By default, stops if DID deletion fails so identity metadata is preserved
 * for any remaining key material. Set `continueOnDidDeleteError` to attempt
 * identity cleanup even when DID deletion throws (e.g. rolling back a failed
 * import).
 *
 * @internal
 */
export async function deleteStoredIdentity(
  userAgent: EnboxUserAgent,
  identity: BearerIdentity,
  options: { didUri?: string; continueOnDidDeleteError?: boolean } = {},
): Promise<void> {
  const didUri = options.didUri ?? identity.did.uri;
  const run = async (step: () => Promise<void>): Promise<void> => {
    try {
      await step();
    } catch (error: unknown) {
      if (!options.continueOnDidDeleteError) {
        throw error;
      }
    }
  };

  await run(() => userAgent.did.delete({
    didUri    : identity.did.uri,
    tenant    : identity.metadata.tenant,
    deleteKey : true,
  }));
  await run(() => userAgent.identity.delete({ didUri }));
}

/**
 * Best-effort local retirement of a delegate identity once it is no longer
 * the active persisted session. Removes its sync registration, deletes its
 * DID/keys, and deletes the identity record.
 *
 * @internal
 */
export async function retireDelegateIdentity(params: {
  userAgent: EnboxUserAgent;
  storage: StorageAdapter;
  delegateDid: string;
  connectedDid?: string;
  identity?: BearerIdentity;
}): Promise<void> {
  const { userAgent, storage, delegateDid } = params;
  try {
    if ((await readPersistedSession(storage))?.delegateDid === delegateDid) {
      return;
    }
    const identity = params.identity ?? await userAgent.identity.get({ didUri: delegateDid });
    if (identity === undefined) {
      return;
    }
    const connectedDid = params.connectedDid ?? resolveIdentityDids(identity).connectedDid;
    await userAgent.sync.removeIdentity(connectedDid, { expectedDelegateDid: delegateDid, timeout: 0 });
    await deleteStoredIdentity(userAgent, identity);
  } catch {
    // Best-effort retirement retains metadata for any remaining key material.
  }
}

/**
 * Process a new grant bundle and repair sync for a delegate identity that is
 * already stored locally.
 *
 * Unlike {@link importDelegateAndSetupSync}, this helper never imports or
 * deletes identity/key material. A failed refresh must leave the active
 * delegate identity usable by its previous grants.
 *
 * @internal
 */
export async function processDelegateGrantsForExistingIdentity(params: {
  userAgent: EnboxUserAgent;
  connectedDid: string;
  delegateDid: string;
  delegateGrants: DwnDataEncodedRecordsWriteMessage[];
}): Promise<void> {
  const { userAgent, connectedDid, delegateDid, delegateGrants } = params;
  const connectedModules = await processConnectedGrants({
    agent: userAgent, connectedDid, delegateDid, grants: delegateGrants,
  });

  await applyIdentitySyncScope({
    userAgent,
    connectedDid,
    delegateDid,
    scope: connectedModules,
  });
}

// ─── finalizeDelegateSession ────────────────────────────────────

/**
 * Build an `AgentSession` for a delegated connect flow (DWeb Connect or
 * relay WalletConnect). Optionally starts sync and persists delegate/connected
 * DID binding.
 *
 * @internal
 */
export async function finalizeDelegateSession(params: {
  userAgent: EnboxUserAgent;
  emitter: AuthEventEmitter;
  storage: StorageAdapter;
  identity: BearerIdentity;
  connectedDid: string;
  delegateDid: string;
  sync: SyncOption | undefined;
  /** Revocation metadata persisted in the delegate session record. */
  sessionRevocations?: RevocationEntry[];
  /** Whether to start sync as part of finalization. Defaults to `true`. */
  startSync?: boolean;
  /** Whether to emit `identity-added`. Defaults to `true`. */
  emitIdentityAdded?: boolean;
  /** Signal owned by the manager for this session. */
  signal: AbortSignal;
}): Promise<AgentSession> {
  const {
    userAgent, emitter, storage, identity, connectedDid, delegateDid, sync,
    sessionRevocations, startSync = true, emitIdentityAdded = true,
    signal,
  } = params;

  const session = await finalizeSession({
    userAgent,
    emitter,
    storage,
    connectedDid,
    delegateDid,
    identityName         : identity.metadata.name,
    identityConnectedDid : identity.metadata.connectedDid,
    emitIdentityAdded,
    signal,
    sessionRevocations   : sessionRevocations ?? [],
  });

  if (startSync) {
    startSyncInBackgroundIfEnabled(userAgent, sync, signal);
  }

  return session;
}

// ─── finalizeSession ────────────────────────────────────────────

/**
 * Persist the complete session, build an `AgentSession`, and emit identity events.
 *
 * @param params.emitIdentityAdded - Whether to emit `identity-added`. Defaults to `true`.
 *   Set to `false` for session-restore (identity was already added in the original flow).
 * @param params.sessionRevocations - Approval metadata to replace. Omission preserves a matching delegated session's metadata.
 *
 * @internal
 */
export async function finalizeSession(params: {
  userAgent: EnboxUserAgent;
  emitter: AuthEventEmitter;
  storage: StorageAdapter;
  connectedDid: string;
  delegateDid?: string;
  recoveryPhrase?: string;
  identityName?: string;
  identitySyncModules?: IdentitySyncModules;
  identityConnectedDid?: string;
  emitIdentityAdded?: boolean;
  signal: AbortSignal;
  sessionRevocations?: RevocationEntry[];
}): Promise<AgentSession> {
  const {
    userAgent,
    emitter,
    storage,
    connectedDid,
    delegateDid,
    recoveryPhrase,
    identityName,
    identityConnectedDid,
    emitIdentityAdded = true,
    signal,
    sessionRevocations,
  } = params;

  await persistSessionBinding({ userAgent, storage, connectedDid, delegateDid, sessionRevocations });

  // When identityName is undefined, no user identity exists (agent-only session).
  // Build an AgentSessionIdentity with the agent DID as a fallback.
  const identityInfo: AgentSessionIdentity = {
    didUri       : connectedDid,
    name         : identityName ?? 'Agent',
    connectedDid : identityConnectedDid,
  };

  const session = new AgentSession({
    agent    : userAgent,
    did      : connectedDid,
    delegateDid,
    recoveryPhrase,
    identity : identityInfo,
    signal,
  });
  if (delegateDid === undefined && identityName !== undefined) {
    const roots = ownerRootsFromPolicy(params.identitySyncModules);
    if (roots !== undefined) {
      ownerSyncRootsBySession.set(session, roots);
    }
  }


  if (emitIdentityAdded && identityName !== undefined) {
    emitter.emit('identity-added', { identity: identityInfo });
  }

  return session;
}
