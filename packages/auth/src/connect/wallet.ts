/**
 * Wallet connect (Enbox Connect relay) flow.
 *
 * Connects to an external wallet via the Enbox Connect relay module,
 * importing a delegated DID with permission grants.
 * This implements the delegated path used by `AuthManager` and Enbox
 * connection stores.
 * @module
 */

import type { AgentSession } from '@enbox/agent';
import type { FlowContext } from './lifecycle.js';
import type { WalletConnectOptions } from '../types.js';

import { ConnectDeniedError } from '../errors.js';
import { validateConnectResultGrants } from './validate-grants.js';
import { WalletConnect } from '../wallet-connect-client.js';
import { ensureVaultReady, finalizeDelegateSession, importDelegateAndSetupSync, resolvePassword } from './lifecycle.js';

/**
 * Execute the wallet connect flow.
 *
 * Relay approval and grant validation run BEFORE any vault I/O so a denied or
 * cancelled prompt or an invalid grant bundle never mutates on-disk vault state.
 *
 * 1. Passes the permission requests directly to `WalletConnect.initClient()`.
 * 2. Validates the returned grants against the requested scopes.
 * 3. Initializes/unlocks the local agent vault (agent-only, no identity).
 * 4. Imports the delegate DID, processes grants, and sets up sync.
 * 5. Persists revocation metadata and returns an AgentSession.
 */
export async function walletConnect(
  ctx: FlowContext,
  options: WalletConnectOptions,
): Promise<AgentSession> {
  const { userAgent, emitter, storage } = ctx;
  const sync = options.sync ?? ctx.defaultSync;
  ctx.assertActive();

  // Run the Enbox Connect relay flow BEFORE touching the local vault so a
  // denied/cancelled flow or invalid grant bundle never mutates on-disk state.
  const result = await WalletConnect.initClient({
    displayName                : options.displayName,
    appIcon                    : options.appIcon,
    applicationId              : options.applicationId,
    clientMetadata             : options.clientMetadata,
    requestedSessionTtlSeconds : options.requestedSessionTtlSeconds,
    preSupplyDelegateDid       : options.preSupplyDelegateDid,
    delegatePortableDid        : options.delegatePortableDid,
    connectServerUrl           : options.connectServerUrl,
    walletUri                  : options.walletUri ?? 'enbox://connect',
    permissionRequests         : options.permissionRequests,
    onWalletUriReady           : options.onWalletUriReady,
    onVerificationReady        : options.onVerificationReady,
    timeoutMs                  : options.timeoutMs,
    pollIntervalMs             : options.pollIntervalMs,
  });

  ctx.assertActive();

  if (!result) {
    throw new ConnectDeniedError('[@enbox/auth] Connection was denied by the wallet.');
  }

  // Validate the returned grants before any local or provider-side mutation.
  validateConnectResultGrants(result, options.permissionRequests);

  // Initialize/unlock the local agent vault now that wallet approval succeeded.
  const isFirstLaunch = await userAgent.firstLaunch();
  ctx.assertActive();
  const password = await resolvePassword(ctx, undefined, isFirstLaunch, {
    warnOnDefault: false,
  });
  ctx.assertActive();
  const prepareAgent = (): Promise<string | undefined> => ensureVaultReady({
    userAgent, emitter, password, isFirstLaunch,
  });
  await ctx.runMutation(prepareAgent);

  const {
    delegatePortableDid, connectedDid, delegateGrants, sessionRevocations,
  } = result;

  return ctx.commitSession(async (): Promise<AgentSession> => {
    // Import delegate DID, process grants, and set up sync.
    const identity = await importDelegateAndSetupSync({
      userAgent, delegatePortableDid, connectedDid, delegateGrants,
      flowName: 'Wallet connect',
    });

    // Persist this approval's revocation metadata when finalizing the session.
    return finalizeDelegateSession({
      userAgent, emitter, storage, identity,
      connectedDid, delegateDid : delegatePortableDid.uri, sync,
      signal      : ctx.sessionSignal,
      sessionRevocations,
    });
  });
}
