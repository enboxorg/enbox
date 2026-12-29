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
import { finalizeDelegateSession, importDelegateAndSetupSync, withDelegateVault } from './lifecycle.js';

/**
 * Execute the wallet connect flow.
 *
 * 1. Gets and validates relay approval, opening the local vault around it.
 * 2. Imports the delegate DID, processes grants, and sets up sync.
 * 3. Persists revocation metadata and returns an AgentSession.
 */
export async function walletConnect(
  ctx: FlowContext,
  options: WalletConnectOptions,
): Promise<AgentSession> {
  const { userAgent, emitter, storage } = ctx;
  const sync = options.sync ?? ctx.defaultSync;
  ctx.assertActive();

  const result = await withDelegateVault(ctx, undefined, async () => {
    const approval = await WalletConnect.initClient({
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
    if (!approval) {
      throw new ConnectDeniedError('[@enbox/auth] Connection was denied by the wallet.');
    }
    validateConnectResultGrants(approval, options.permissionRequests);
    return approval;
  });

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
