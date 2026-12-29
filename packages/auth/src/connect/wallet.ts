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
import { finalizeDelegateSession, importDelegateAndSetupSync, openDelegateVault } from './lifecycle.js';

/**
 * Execute the wallet connect flow.
 *
 * An already-initialized vault is unlocked before the relay prompt so a wrong
 * password fails before grants are issued; a brand-new vault is created only
 * after relay approval and grant validation so denied/cancelled prompts or
 * invalid grant bundles never mutate on-disk vault state.
 *
 * 1. Unlocks an existing local vault before the wallet prompt (if already initialized).
 * 2. Passes the permission requests directly to `WalletConnect.initClient()`.
 * 3. Validates the returned grants against the requested scopes.
 * 4. Initializes the local agent vault on first launch (re-checking firstLaunch
 *    in case another context initialized it during approval).
 * 5. Imports the delegate DID, processes grants, and sets up sync.
 * 6. Persists revocation metadata and returns an AgentSession.
 */
export async function walletConnect(
  ctx: FlowContext,
  options: WalletConnectOptions,
): Promise<AgentSession> {
  const { userAgent, emitter, storage } = ctx;
  const sync = options.sync ?? ctx.defaultSync;
  ctx.assertActive();

  // Unlock an existing vault before the wallet issues grants, so a wrong password
  // cannot strand them. Create a new vault only once the wallet has approved.
  const isFirstLaunch = await userAgent.firstLaunch();
  ctx.assertActive();
  if (!isFirstLaunch) {
    await openDelegateVault(ctx, false);
  }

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

  if (isFirstLaunch) {
    const stillFirstLaunch = await userAgent.firstLaunch();
    ctx.assertActive();
    await openDelegateVault(ctx, stillFirstLaunch);
  }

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
