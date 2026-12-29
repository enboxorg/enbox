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
import { finalizeDelegateSession, finishDelegateVaultAfterApproval, importDelegateAndSetupSync, prepareDelegateVaultBeforeApproval } from './lifecycle.js';

/**
 * Execute the wallet connect flow.
 *
 * An already-initialized vault is unlocked before the relay prompt so a wrong
 * password fails before grants are issued; a brand-new vault validates any
 * configured password up front and defers local vault creation (storing the
 * local agent DID and persisted delegated identity) until after relay approval
 * and grant validation so denied/cancelled prompts or invalid grant bundles
 * never mutate on-disk vault state.
 *
 * 1. Unlocks an existing local vault before the wallet prompt, or validates
 *    any statically configured password before deferring first-launch setup.
 * 2. Passes the permission requests directly to `WalletConnect.initClient()`.
 * 3. Validates the returned grants against the requested scopes.
 * 4. On first launch, completes local vault setup (re-checking `firstLaunch()`
 *    inside the lifecycle lock in case another context initialized it concurrently).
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

  // Unlock an existing vault before the wallet issues grants, or reject
  // statically blank passwords before deferring new-vault setup.
  const deferVaultInit = await prepareDelegateVaultBeforeApproval(ctx);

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

  if (deferVaultInit) {
    await finishDelegateVaultAfterApproval(ctx);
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
