import sinon from 'sinon';
import { describe, expect, test } from 'bun:test';

import { DwnPermissionGrant } from '@enbox/agent';

import { AGENT_DID_SYNC_MODULES } from '../src/connect/recovery.js';
import { AuthEventEmitter } from '../src/events.js';
import { createFlowContext } from './helpers/flow-context.js';
import { MemoryStorage } from '../src/storage/storage.js';
import { PasswordProvider } from '../src/password-provider.js';
import { persistLocalDwnPairingRecord } from '../src/discovery.js';
import { restoreSession as runRestoreSession } from '../src/connect/restore.js';
import { STORAGE_KEYS } from '../src/types.js';
import { createMockAgent, createMockIdentity } from './helpers/mock-agent.js';
import { readPersistedSession, readRevocationRetryEntries } from '../src/connect/session-state.js';
import { setStoredRetryContext, setStoredSession } from './helpers/session.js';

function restoreSession(
  context: Parameters<typeof createFlowContext>[0],
  options?: Parameters<typeof runRestoreSession>[1],
): ReturnType<typeof runRestoreSession> {
  return runRestoreSession(createFlowContext(context), options);
}

describe('restoreSession', () => {
  test('returns undefined when no previous session exists', async () => {
    const emitter = new AuthEventEmitter();
    const storage = new MemoryStorage();
    const agent = createMockAgent();

    const session = await restoreSession({ userAgent: agent, emitter, storage });
    expect(session).toBeUndefined();
  });

  test('returns undefined when vault does not exist (stale flag)', async () => {
    const emitter = new AuthEventEmitter();
    const storage = new MemoryStorage();
    await setStoredSession(storage, 'did:dht:testuser123');

    const agent = createMockAgent({ firstLaunch: async () => true });

    const session = await restoreSession({ userAgent: agent, emitter, storage });
    expect(session).toBeUndefined();

    // Stale flag should be cleaned up
    expect(await storage.get(STORAGE_KEYS.SESSION)).toBeNull();
  });

  test('retains revocation retry evidence when the vault is missing', async () => {
    const emitter = new AuthEventEmitter();
    const storage = new MemoryStorage();
    const retryContext = JSON.stringify([{
      delegateDid  : 'did:jwk:missing-delegate',
      connectedDid : 'did:dht:owner',
      revocations  : [{ grantId: 'grant-1', revocationGrantId: 'rev-grant-1' }],
    }]);
    await setStoredSession(storage, 'did:dht:testuser123');
    await setStoredRetryContext(storage, retryContext);
    const agent = createMockAgent({ firstLaunch: async () => true });

    expect(await restoreSession({ userAgent: agent, emitter, storage })).toBeUndefined();
    expect(await storage.get(STORAGE_KEYS.SESSION)).toBeNull();
    expect(await storage.get(STORAGE_KEYS.REVOCATION_RETRY_CONTEXT)).toBe(retryContext);
  });

  test('returns undefined when no identity found and not an agent-only session', async () => {
    const emitter = new AuthEventEmitter();
    const storage = new MemoryStorage();
    await setStoredSession(storage, 'did:dht:testuser123');

    const agent = createMockAgent({
      firstLaunch               : async () => false,
      identityConnectedIdentity : async () => undefined,
      identityGet               : async () => undefined,
      identityList              : async () => [],
    });

    const session = await restoreSession({ userAgent: agent, emitter, storage });
    expect(session).toBeUndefined();

    // All session data should be cleaned up
    expect(await storage.get(STORAGE_KEYS.SESSION)).toBeNull();
  });

  test('restores agent-only session when active identity is the agent DID and starts sync', async () => {
    const emitter = new AuthEventEmitter();
    const storage = new MemoryStorage();
    await setStoredSession(storage, 'did:dht:testagent');

    const ensureCalls: Array<{ params: any; options: any }> = [];
    const syncCalls: any[] = [];
    let finishCatchUp!: () => void;
    const catchUp = new Promise<void>((resolve) => { finishCatchUp = resolve; });

    const agent = createMockAgent({
      firstLaunch               : async () => false,
      identityConnectedIdentity : async () => undefined,
      identityGet               : async () => undefined,
      identityList              : async () => [createMockIdentity()],
      syncEnsureIdentityOptions : async (params, options) => {
        ensureCalls.push({ params, options });
        return false;
      },
      syncStartSync: (params) => {
        syncCalls.push(params);
        return catchUp;
      },
    });

    const session = await restoreSession({ userAgent: agent, emitter, storage, defaultSync: '30s' });
    expect(session).toBeDefined();
    expect(session!.did).toBe('did:dht:testagent');
    expect(session!.identity.name).toBe('Agent');
    expect(ensureCalls).toEqual([{
      params  : { did: 'did:dht:testagent', options: { modules: [...AGENT_DID_SYNC_MODULES] } },
      options : { timeout: 10_000 },
    }]);
    expect(syncCalls).toEqual([{ interval: '30s' }]);
    finishCatchUp();
    await catchUp;
  });

  test('skips agent DID sync registration and startup when restoring an agent-only session with sync off', async () => {
    const emitter = new AuthEventEmitter();
    const storage = new MemoryStorage();
    await setStoredSession(storage, 'did:dht:testagent');

    const ensureCalls: any[] = [];
    const syncCalls: any[] = [];
    const agent = createMockAgent({
      firstLaunch               : async () => false,
      identityConnectedIdentity : async () => undefined,
      identityGet               : async () => undefined,
      identityList              : async () => [],
      syncEnsureIdentityOptions : async (params) => { ensureCalls.push(params); return false; },
      syncStartSync             : async (params) => { syncCalls.push(params); },
    });

    const session = await restoreSession({ userAgent: agent, emitter, storage, defaultSync: 'off' });
    expect(session).toBeDefined();
    expect(session!.did).toBe('did:dht:testagent');
    expect(ensureCalls).toHaveLength(0);
    expect(syncCalls).toHaveLength(0);
  });

  test('restores agent-only session locally without starting sync when agent DID sync repair fails', async () => {
    const emitter = new AuthEventEmitter();
    const storage = new MemoryStorage();
    await setStoredSession(storage, 'did:dht:testagent');

    const syncCalls: any[] = [];
    const agent = createMockAgent({
      firstLaunch               : async () => false,
      identityConnectedIdentity : async () => undefined,
      identityGet               : async () => undefined,
      identityList              : async () => [],
      syncEnsureIdentityOptions : async () => { throw new Error('storage unavailable'); },
      syncStartSync             : async (params) => { syncCalls.push(params); },
    });

    const session = await restoreSession({ userAgent: agent, emitter, storage, defaultSync: 'live' });
    expect(session).toBeDefined();
    expect(session!.did).toBe('did:dht:testagent');
    expect(syncCalls).toHaveLength(0);
  });

  test('restores session from connected identity', async () => {
    const emitter = new AuthEventEmitter();
    const storage = new MemoryStorage();
    await setStoredSession(storage, 'did:dht:external', 'did:dht:testuser123');

    const identity = createMockIdentity({
      metadata: { name: 'Wallet', tenant: 'did:dht:testagent', connectedDid: 'did:dht:external' },
    });

    const agent = createMockAgent({
      firstLaunch : async () => false,
      identityGet : async () => identity,
    });

    const context = createFlowContext({ userAgent: agent, emitter, storage });
    const session = await runRestoreSession(context);
    expect(session).toBeDefined();
    expect(session!.did).toBe('did:dht:external');
    expect(session!.delegateDid).toBe('did:dht:testuser123');
    expect(session!.signal).toBe(context.sessionSignal);
    expect((await readPersistedSession(storage))?.delegateDid).toBe('did:dht:testuser123');
    expect((await readPersistedSession(storage))?.connectedDid).toBe('did:dht:external');
  });

  test('restores session from active identity DID', async () => {
    const emitter = new AuthEventEmitter();
    const storage = new MemoryStorage();
    await setStoredSession(storage, 'did:dht:specific');


    const identity = createMockIdentity({
      did: { uri: 'did:dht:specific' },
    });

    const agent = createMockAgent({
      firstLaunch               : async () => false,
      identityConnectedIdentity : async () => undefined,
      identityGet               : async (params: any) => {
        if (params.didUri === 'did:dht:specific') { return identity; }
        return undefined;
      },
    });

    const session = await restoreSession({ userAgent: agent, emitter, storage });
    expect(session).toBeDefined();
    expect(session!.did).toBe('did:dht:specific');
  });

  test('clears a missing persisted identity without selecting another identity', async () => {
    const emitter = new AuthEventEmitter();
    const storage = new MemoryStorage();
    await setStoredSession(storage, 'did:dht:missing');


    const identity = createMockIdentity();

    const agent = createMockAgent({
      firstLaunch               : async () => false,
      identityConnectedIdentity : async () => undefined,
      identityGet               : async () => undefined,
      identityList              : async () => [identity],
    });

    const session = await restoreSession({ userAgent: agent, emitter, storage });
    expect(session).toBeUndefined();
    expect(await readPersistedSession(storage)).toBeNull();
  });

  test('emits vault-unlocked while session publication remains manager-owned', async () => {
    const emitter = new AuthEventEmitter();
    const storage = new MemoryStorage();
    await setStoredSession(storage, 'did:dht:testuser123');
    const events: string[] = [];

    emitter.on('vault-unlocked', () => { events.push('vault-unlocked'); });
    emitter.on('session-start', () => { events.push('session-start'); });

    const agent = createMockAgent({ firstLaunch: async () => false });

    await restoreSession({ userAgent: agent, emitter, storage });

    expect(events).toEqual(['vault-unlocked']);
  });

  test('applies local DWN discovery from stored pairing', async () => {
    const emitter = new AuthEventEmitter();
    const storage = new MemoryStorage();
    await setStoredSession(storage, 'did:dht:testuser123');

    await persistLocalDwnPairingRecord(storage, {
      createdAt    : 123,
      endpoint     : 'http://127.0.0.1:55557',
      pairedOrigin : 'https://app.example',
      token        : 'paired-token',
    });

    const setCalls: string[] = [];
    const agent = createMockAgent({
      firstLaunch                  : async () => false,
      dwnSetCachedLocalDwnEndpoint : async (endpoint) => { setCalls.push(endpoint); return true; },
    });

    const session = await restoreSession({ userAgent: agent, emitter, storage });
    expect(session).toBeDefined();

    // The stored endpoint should have been injected into the agent.
    expect(setCalls).toEqual(['http://127.0.0.1:55557']);
  });

  test('uses insecure default password and emits security warning for local owner session when none provided', async () => {
    const warnStub = sinon.stub(console, 'warn');
    try {
      const emitter = new AuthEventEmitter();
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:testuser123');
      const startCalls: any[] = [];

      const agent = createMockAgent({
        firstLaunch : async () => false,
        start       : async (params) => { startCalls.push(params); },
      });

      await restoreSession({ userAgent: agent, emitter, storage });

      expect(startCalls[0].password).toBe('insecure-static-phrase');
      expect(warnStub.calledOnce).toBe(true);
      expect(String(warnStub.firstCall.args[0])).toContain('SECURITY WARNING');
    } finally {
      warnStub.restore();
    }
  });

  test('does not emit security warning when restoring a delegated session with omitted password', async () => {
    const warnStub = sinon.stub(console, 'warn');
    try {
      const emitter = new AuthEventEmitter();
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:external', 'did:dht:testuser123');
      const startCalls: any[] = [];
      const identity = createMockIdentity({
        metadata: { name: 'Wallet', tenant: 'did:dht:testagent', connectedDid: 'did:dht:external' },
      });

      const agent = createMockAgent({
        firstLaunch : async () => false,
        identityGet : async () => identity,
        start       : async (params) => { startCalls.push(params); },
      });

      const session = await restoreSession({ userAgent: agent, emitter, storage });

      expect(session).toBeDefined();
      expect(session!.delegateDid).toBe('did:dht:testuser123');
      expect(startCalls[0].password).toBe('insecure-static-phrase');
      expect(warnStub.called).toBe(false);
    } finally {
      warnStub.restore();
    }
  });

  test('falls through to passwordProvider when restoring a delegated session with an empty password', async () => {
    const warnStub = sinon.stub(console, 'warn');
    try {
      const emitter = new AuthEventEmitter();
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:external', 'did:dht:testuser123');
      const startCalls: any[] = [];
      const identity = createMockIdentity({
        metadata: { name: 'Wallet', tenant: 'did:dht:testagent', connectedDid: 'did:dht:external' },
      });

      const agent = createMockAgent({
        firstLaunch : async () => false,
        identityGet : async () => identity,
        start       : async (params) => { startCalls.push(params); },
      });
      const provider = PasswordProvider.fromCallback(async () => 'provider-restore-pw');

      const session = await restoreSession(
        { userAgent: agent, emitter, storage, passwordProvider: provider },
        { password: '' },
      );

      expect(session).toBeDefined();
      expect(startCalls[0].password).toBe('provider-restore-pw');
      expect(warnStub.called).toBe(false);
    } finally {
      warnStub.restore();
    }
  });

  test('does not emit security warning for delegate-only revocation retry maintenance with omitted password', async () => {
    const warnStub = sinon.stub(console, 'warn');
    try {
      const emitter = new AuthEventEmitter();
      const storage = new MemoryStorage();
      await setStoredRetryContext(storage, JSON.stringify([{
        delegateDid  : 'did:jwk:delegate1',
        connectedDid : 'did:dht:owner1',
        revocations  : [{ grantId: 'grant-1', revocationGrantId: 'rev-grant-1' }],
      }]));

      const agent = createMockAgent({
        firstLaunch: async () => false,
      });

      const session = await restoreSession({ userAgent: agent, emitter, storage, defaultSync: 'off' });

      expect(session).toBeUndefined();
      expect(warnStub.called).toBe(false);
    } finally {
      warnStub.restore();
    }
  });

  test('rejects an identity that disagrees with its stored delegate binding', async () => {
    const emitter = new AuthEventEmitter();
    const storage = new MemoryStorage();
    await setStoredSession(storage, 'did:dht:owner', 'did:dht:testuser123');
    const agent = createMockAgent({ firstLaunch: async () => false });

    await expect(restoreSession({ userAgent: agent, emitter, storage })).rejects.toThrow(
      'Stored identity does not match the persisted session',
    );
    expect(await readPersistedSession(storage)).toEqual({
      connectedDid: 'did:dht:owner', delegateDid: 'did:dht:testuser123', revocations: [],
    });
  });

  test('starts sync with the bare-interval settle-check cadence when set', async () => {
    const emitter = new AuthEventEmitter();
    const storage = new MemoryStorage();
    await setStoredSession(storage, 'did:dht:testuser123');
    const syncCalls: any[] = [];

    const agent = createMockAgent({
      firstLaunch   : async () => false,
      syncStartSync : async (params) => { syncCalls.push(params); },
    });

    await restoreSession({ userAgent: agent, emitter, storage, defaultSync: '30s' });

    expect(syncCalls).toHaveLength(1);
    expect(syncCalls[0].interval).toBe('30s');
  });

  test('restores the session before initial sync catch-up finishes', async () => {
    const emitter = new AuthEventEmitter();
    const storage = new MemoryStorage();
    await setStoredSession(storage, 'did:dht:testuser123');
    let finishCatchUp!: () => void;
    const catchUp = new Promise<void>((resolve) => { finishCatchUp = resolve; });
    const agent = createMockAgent({
      firstLaunch   : async () => false,
      syncStartSync : () => catchUp,
    });

    const session = await restoreSession({ userAgent: agent, emitter, storage });

    expect(session).toBeDefined();
    finishCatchUp();
    await catchUp;
  });

  test('skips sync when sync is off', async () => {
    const emitter = new AuthEventEmitter();
    const storage = new MemoryStorage();
    await setStoredSession(storage, 'did:dht:testuser123');
    const syncCalls: any[] = [];

    const agent = createMockAgent({
      firstLaunch   : async () => false,
      syncStartSync : async (params) => { syncCalls.push(params); },
    });

    await restoreSession({ userAgent: agent, emitter, storage, defaultSync: 'off' });

    expect(syncCalls).toHaveLength(0);
  });

  test('skips startSync when sync is already running', async () => {
    const emitter = new AuthEventEmitter();
    const storage = new MemoryStorage();
    await setStoredSession(storage, 'did:dht:testuser123');
    const syncCalls: any[] = [];

    const agent = createMockAgent({
      firstLaunch                : async () => false,
      syncStartSync              : async (params) => { syncCalls.push(params); },
      syncHasActiveSubscriptions : true,
    });

    await restoreSession({ userAgent: agent, emitter, storage });

    // startSync should not be called because sync is already running.
    expect(syncCalls).toHaveLength(0);
  });

  describe('onPasswordRequired callback', () => {
    test('calls onPasswordRequired when no password is provided', async () => {
      const emitter = new AuthEventEmitter();
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:testuser123');
      const startCalls: any[] = [];

      const agent = createMockAgent({
        firstLaunch : async () => false,
        start       : async (params) => { startCalls.push(params); },
      });

      await restoreSession(
        { userAgent: agent, emitter, storage },
        { onPasswordRequired: async () => 'callback-password' },
      );

      expect(startCalls[0].password).toBe('callback-password');
    });

    test('prefers explicit password over onPasswordRequired', async () => {
      const emitter = new AuthEventEmitter();
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:testuser123');
      const startCalls: any[] = [];
      let callbackCalled = false;

      const agent = createMockAgent({
        firstLaunch : async () => false,
        start       : async (params) => { startCalls.push(params); },
      });

      await restoreSession(
        { userAgent: agent, emitter, storage },
        {
          password           : 'explicit-password',
          onPasswordRequired : async () => { callbackCalled = true; return 'callback-password'; },
        },
      );

      expect(startCalls[0].password).toBe('explicit-password');
      expect(callbackCalled).toBe(false);
    });

    test('prefers manager default password over onPasswordRequired', async () => {
      const emitter = new AuthEventEmitter();
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:testuser123');
      const startCalls: any[] = [];
      let callbackCalled = false;

      const agent = createMockAgent({
        firstLaunch : async () => false,
        start       : async (params) => { startCalls.push(params); },
      });

      await restoreSession(
        { userAgent: agent, emitter, storage, defaultPassword: 'manager-default' },
        { onPasswordRequired: async () => { callbackCalled = true; return 'callback-password'; } },
      );

      expect(startCalls[0].password).toBe('manager-default');
      expect(callbackCalled).toBe(false);
    });

    test('falls back to insecure default when callback not provided', async () => {
      const emitter = new AuthEventEmitter();
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:testuser123');
      const startCalls: any[] = [];

      const agent = createMockAgent({
        firstLaunch : async () => false,
        start       : async (params) => { startCalls.push(params); },
      });

      await restoreSession(
        { userAgent: agent, emitter, storage },
        {},
      );

      expect(startCalls[0].password).toBe('insecure-static-phrase');
    });
  });

  describe('refreshSyncRegistration', () => {
    test('registers sync successfully when delegate has grants', async () => {
      const emitter = new AuthEventEmitter();
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:external', 'did:dht:testuser123');

      const identity = createMockIdentity({
        metadata: { name: 'Wallet', tenant: 'did:dht:testagent', connectedDid: 'did:dht:external' },
      });

      const registerCalls: any[] = [];
      const setCalls: any[] = [];
      const lifecycleOptions: any[] = [];
      const agent = createMockAgent({
        firstLaunch               : async () => false,
        identityGet               : async () => identity,
        syncSetIdentityOptions    : async (params) => { setCalls.push(params); },
        syncEnsureIdentityOptions : async (params, options) => {
          registerCalls.push(params);
          lifecycleOptions.push(options);
          return true;
        },
        processDwnRequest: async (params: any) => {
          if (params?.messageType === 'RecordsQuery') {
            return {
              reply: {
                status  : { code: 200, detail: 'OK' },
                entries : [buildMockGrantEntry('https://modules.example.com/notes')],
              },
            };
          }
          return { reply: { status: { code: 202, detail: 'Accepted' } } };
        },
      });

      const session = await restoreSession(
        { userAgent: agent, emitter, storage, defaultSync: '15s' },
      );

      expect(session).toBeDefined();
      expect(setCalls).toHaveLength(0);
      expect(registerCalls).toHaveLength(1);
      expect(registerCalls[0].options.modules).toContain('https://modules.example.com/notes');
      expect(lifecycleOptions).toHaveLength(1);
      expect(lifecycleOptions[0].timeout).toBeGreaterThan(0);
      expect(lifecycleOptions[0].timeout).toBeLessThanOrEqual(10_000);
    });

    test('restores locally when delegated grant scope lookup exceeds its repair budget', async () => {
      const clock = sinon.useFakeTimers();
      const emitter = new AuthEventEmitter();
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:external', 'did:dht:testuser123');

      const identity = createMockIdentity({
        metadata: { name: 'Wallet', tenant: 'did:dht:testagent', connectedDid: 'did:dht:external' },
      });
      let markQueryStarted!: () => void;
      const queryStarted = new Promise<void>((resolve) => { markQueryStarted = resolve; });
      const unregisterCalls: Array<{ did: string; options: unknown }> = [];
      const syncStartCalls: unknown[] = [];
      const agent = createMockAgent({
        firstLaunch       : async () => false,
        identityGet       : async () => identity,
        processDwnRequest : () => {
          markQueryStarted();
          return new Promise(() => {});
        },
        syncRemoveIdentity: async (did, options) => {
          unregisterCalls.push({ did, options });
        },
        syncStartSync: async (params) => { syncStartCalls.push(params); },
      });

      try {
        const restore = restoreSession(
          { userAgent: agent, emitter, storage, defaultSync: '15s' },
        );
        await queryStarted;
        await clock.tickAsync(10_000);

        const session = await restore;

        expect(session).toBeDefined();
        expect(unregisterCalls).toEqual([{
          did     : 'did:dht:external',
          options : { timeout: 0 },
        }]);
        expect(syncStartCalls).toHaveLength(0);
      } finally {
        clock.restore();
      }
    });

    test('does not start sync when ensureIdentityOptions fails', async () => {
      const emitter = new AuthEventEmitter();
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:external', 'did:dht:testuser123');

      const identity = createMockIdentity({
        metadata: { name: 'Wallet', tenant: 'did:dht:testagent', connectedDid: 'did:dht:external' },
      });

      const syncStartCalls: any[] = [];
      const agent = createMockAgent({
        firstLaunch               : async () => false,
        identityGet               : async () => identity,
        syncEnsureIdentityOptions : async () => { throw new Error('database unavailable'); },
        syncStartSync             : async (params) => { syncStartCalls.push(params); },
        processDwnRequest         : async (params: any) => {
          if (params?.messageType === 'RecordsQuery') {
            return {
              reply: {
                status  : { code: 200, detail: 'OK' },
                entries : [buildMockGrantEntry('https://modules.example.com/notes')],
              },
            };
          }
          return { reply: { status: { code: 202, detail: 'Accepted' } } };
        },
      });

      // Restore succeeds but sync should NOT start — repair failed.
      const session = await restoreSession(
        { userAgent: agent, emitter, storage, defaultSync: '15s' },
      );

      expect(session).toBeDefined();
      expect(syncStartCalls).toHaveLength(0);
    });

    test('removes sync when delegate has zero grants', async () => {
      const emitter = new AuthEventEmitter();
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:external', 'did:dht:testuser123');

      const identity = createMockIdentity({
        metadata: { name: 'Wallet', tenant: 'did:dht:testagent', connectedDid: 'did:dht:external' },
      });

      const registerCalls: any[] = [];
      const unregisterCalls: string[] = [];
      const agent = createMockAgent({
        firstLaunch               : async () => false,
        identityGet               : async () => identity,
        syncEnsureIdentityOptions : async (params) => { registerCalls.push(params); return true; },
        syncRemoveIdentity        : async (did) => { unregisterCalls.push(did); },
        // Default processDwnRequest returns empty entries for RecordsQuery,
        // so deriveModulesFromGrants returns [] → unregister stale registration.
      });

      const session = await restoreSession(
        { userAgent: agent, emitter, storage, defaultSync: '15s' },
      );

      expect(session).toBeDefined();
      expect(registerCalls).toHaveLength(0);
      expect(unregisterCalls).toHaveLength(1);
      expect(unregisterCalls[0]).toBe('did:dht:external');
    });
  });

  describe('deriveModulesFromGrants', () => {
    test('filters out PermissionsModule.uri from derived modules', async () => {
      const emitter = new AuthEventEmitter();
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:external', 'did:dht:testuser123');

      const identity = createMockIdentity({
        metadata: { name: 'Wallet', tenant: 'did:dht:testagent', connectedDid: 'did:dht:external' },
      });

      // Build grant entries that include one with PermissionsModule.uri scope
      // and one with a normal module.
      const permissionsModuleUri = 'https://identity.foundation/dwn/permissions';
      const customModuleUri = 'https://myapp.example/module';

      const registerCalls: any[] = [];
      const agent = createMockAgent({
        firstLaunch               : async () => false,
        identityGet               : async () => identity,
        syncEnsureIdentityOptions : async (params) => { registerCalls.push(params); return true; },
        processDwnRequest         : async (params: any) => {
          if (params?.messageType === 'RecordsQuery') {
            return {
              reply: {
                status  : { code: 200, detail: 'OK' },
                entries : [
                  buildMockGrantEntry(customModuleUri),
                  buildMockGrantEntry(permissionsModuleUri),
                ],
              },
            };
          }
          return { reply: { status: { code: 202, detail: 'Accepted' } } };
        },
      });

      const session = await restoreSession(
        { userAgent: agent, emitter, storage, defaultSync: '15s' },
      );

      expect(session).toBeDefined();
      expect(registerCalls).toHaveLength(1);
      // Only the custom module should appear, not the permissions module.
      expect(registerCalls[0].options.modules).toContain(customModuleUri);
      expect(registerCalls[0].options.modules).not.toContain(permissionsModuleUri);
    });

    test('requests revocation-filtered grants for the restored delegate sync scope', async () => {
      const emitter = new AuthEventEmitter();
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:external', 'did:dht:testuser123');

      const identity = createMockIdentity({
        metadata: { name: 'Wallet', tenant: 'did:dht:testagent', connectedDid: 'did:dht:external' },
      });

      const registerCalls: any[] = [];
      const grantRequests: any[] = [];
      const agent = createMockAgent({
        firstLaunch               : async () => false,
        identityGet               : async () => identity,
        syncEnsureIdentityOptions : async (params) => { registerCalls.push(params); return true; },
        permissionsFetchGrants    : async (params) => {
          grantRequests.push(params);
          const validGrant = buildMockGrantEntry('https://modules.example/valid');
          return [{ grant: DwnPermissionGrant.parse(validGrant), message: validGrant }];
        },
      });

      const session = await restoreSession(
        { userAgent: agent, emitter, storage, defaultSync: '15s' },
      );

      expect(session).toBeDefined();
      expect(grantRequests).toEqual([{
        author       : 'did:dht:testuser123',
        target       : 'did:dht:testuser123',
        grantee      : 'did:dht:testuser123',
        checkRevoked : true,
        activeOnly   : true,
      }]);
      expect(registerCalls).toHaveLength(1);
      expect(registerCalls[0].options.modules).toContain('https://modules.example/valid');
    });

    test('returns all for an unscoped grant (no module in scope)', async () => {
      const emitter = new AuthEventEmitter();
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:external', 'did:dht:testuser123');

      const identity = createMockIdentity({
        metadata: { name: 'Wallet', tenant: 'did:dht:testagent', connectedDid: 'did:dht:external' },
      });

      const registerCalls: any[] = [];
      const agent = createMockAgent({
        firstLaunch               : async () => false,
        identityGet               : async () => identity,
        syncEnsureIdentityOptions : async (params) => { registerCalls.push(params); return true; },
        processDwnRequest         : async (params: any) => {
          if (params?.messageType === 'RecordsQuery') {
            return {
              reply: {
                status  : { code: 200, detail: 'OK' },
                entries : [buildUnscopedMockGrantEntry('grant-unrestricted')],
              },
            };
          }
          return { reply: { status: { code: 202, detail: 'Accepted' } } };
        },
      });

      const session = await restoreSession(
        { userAgent: agent, emitter, storage, defaultSync: '15s' },
      );

      expect(session).toBeDefined();
      expect(registerCalls).toHaveLength(1);
      expect(registerCalls[0].options.modules).toBe('all');
    });

    test('removes stale registration when repair fails so later sync cannot use it', async () => {
      const emitter = new AuthEventEmitter();
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:external', 'did:dht:testuser123');

      const identity = createMockIdentity({
        metadata: { name: 'Wallet', tenant: 'did:dht:testagent', connectedDid: 'did:dht:external' },
      });

      const unregisterCalls: string[] = [];
      const syncStartCalls: any[] = [];
      const agent = createMockAgent({
        firstLaunch        : async () => false,
        identityGet        : async () => identity,
        syncStartSync      : async (params) => { syncStartCalls.push(params); },
        syncRemoveIdentity : async (did) => { unregisterCalls.push(did); },
        // Make grant derivation fail to trigger the repair-failure path.
        processDwnRequest  : async () => { throw new Error('store unavailable'); },
      });

      const session = await restoreSession(
        { userAgent: agent, emitter, storage, defaultSync: '15s' },
      );

      expect(session).toBeDefined();
      // Repair failed → sync should not start.
      expect(syncStartCalls).toHaveLength(0);
      // Stale registration should be best-effort removed so a later
      // manual startSync() cannot use stale scope.
      expect(unregisterCalls).toHaveLength(1);
      expect(unregisterCalls[0]).toBe('did:dht:external');
    });

    test('sets syncRepairFailed when ensureIdentityOptions throws non-registration error', async () => {
      const emitter = new AuthEventEmitter();
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:external', 'did:dht:testuser123');

      const identity = createMockIdentity({
        metadata: { name: 'Wallet', tenant: 'did:dht:testagent', connectedDid: 'did:dht:external' },
      });

      const grantData = JSON.stringify({
        dateExpires : '2040-06-25T16:09:16.693356Z',
        scope       : { interface: 'Messages', method: 'Read', module: 'https://modules.example/chat' },
        delegated   : true,
      });
      const grantBytes = new TextEncoder().encode(grantData);
      const encoded = btoa(grantData).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      const grantEntry = {
        recordId    : 'grant-1',
        contextId   : 'grant-1',
        encodedData : encoded,
        descriptor  : {
          interface   : 'Records',
          method      : 'Write',
          module      : 'https://identity.foundation/dwn/permissions',
          modulePath  : 'grant',
          recipient   : 'did:dht:external',
          dateCreated : '2025-01-01T00:00:00.000000Z',
          dataFormat  : 'application/json',
          dataCid     : 'bafytest',
          dataSize    : grantBytes.byteLength,
        },
        authorization: { signature: { signatures: [{ protected: btoa(JSON.stringify({ kid: 'did:dht:owner1#sig' })) }] } },
      };

      const syncStartCalls: any[] = [];
      const unregisterCalls: string[] = [];
      const cleanupLifecycleOptions: any[] = [];
      const agent = createMockAgent({
        firstLaunch               : async () => false,
        identityGet               : async () => identity,
        syncEnsureIdentityOptions : async () => { throw new Error('database write error'); },
        syncRemoveIdentity        : async (did, options) => {
          unregisterCalls.push(did);
          cleanupLifecycleOptions.push(options);
        },
        syncStartSync     : async (params) => { syncStartCalls.push(params); },
        processDwnRequest : async () => ({
          reply: { status: { code: 200 }, entries: [grantEntry] },
        }),
      });

      const session = await restoreSession(
        { userAgent: agent, emitter, storage, defaultSync: '15s' },
      );

      expect(session).toBeDefined();
      expect(syncStartCalls).toHaveLength(0);
      expect(unregisterCalls).toHaveLength(1);
      expect(cleanupLifecycleOptions).toEqual([{ timeout: 0 }]);
    });

    test('sets syncRepairFailed when zero-grant unregister throws I/O error', async () => {
      const emitter = new AuthEventEmitter();
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:external', 'did:dht:testuser123');

      const identity = createMockIdentity({
        metadata: { name: 'Wallet', tenant: 'did:dht:testagent', connectedDid: 'did:dht:external' },
      });

      const syncStartCalls: any[] = [];
      const agent = createMockAgent({
        firstLaunch        : async () => false,
        identityGet        : async () => identity,
        syncRemoveIdentity : async () => { throw new Error('LEVEL_IO_ERROR'); },
        syncStartSync      : async (params) => { syncStartCalls.push(params); },
        processDwnRequest  : async () => ({
          reply: { status: { code: 200 }, entries: [] },
        }),
      });

      const session = await restoreSession(
        { userAgent: agent, emitter, storage, defaultSync: '15s' },
      );

      expect(session).toBeDefined();
      expect(syncStartCalls).toHaveLength(0);
    });

    test('repairs delegate registration even when sync is off', async () => {
      const emitter = new AuthEventEmitter();
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:external', 'did:dht:testuser123');

      const identity = createMockIdentity({
        metadata: { name: 'Wallet', tenant: 'did:dht:testagent', connectedDid: 'did:dht:external' },
      });

      const unregisterCalls: string[] = [];
      const agent = createMockAgent({
        firstLaunch        : async () => false,
        identityGet        : async () => identity,
        syncRemoveIdentity : async (did) => { unregisterCalls.push(did); },
      });

      // Sync is off — repair should still run to clean up stale registrations.
      const session = await restoreSession(
        { userAgent: agent, emitter, storage, defaultSync: 'off' },
      );

      expect(session).toBeDefined();
      // Zero grants (default mock) → unregister called.
      expect(unregisterCalls).toHaveLength(1);
      expect(unregisterCalls[0]).toBe('did:dht:external');
    });
  });

  describe('readRevocationRetryEntries', () => {
    test('retains and rejects an empty truncated value', async () => {
      const emitter = new AuthEventEmitter();
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:testuser123');
      await setStoredRetryContext(storage, '');
      const agent = createMockAgent({ firstLaunch: async () => false });

      await expect(readRevocationRetryEntries(storage)).rejects.toThrow(
        'AuthManager: Revocation retry context is invalid.',
      );
      await expect(restoreSession({ userAgent: agent, emitter, storage })).rejects.toThrow(
        'AuthManager: Revocation retry context is invalid.',
      );
      expect(await storage.get(STORAGE_KEYS.REVOCATION_RETRY_CONTEXT)).toBe('');
      expect(await readPersistedSession(storage)).not.toBeNull();
    });

    test('retains and rejects an unsupported single-entry object', async () => {
      const emitter = new AuthEventEmitter();
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:testuser123');
      const unsupportedObject = JSON.stringify({
        connectedDid : 'did:dht:owner1',
        delegateDid  : 'did:jwk:delegate1',
        revocations  : [{ grantId: 'grant-1', revocationGrantId: 'rev-grant-1' }],
      });
      await setStoredRetryContext(storage, unsupportedObject);

      const agent = createMockAgent({ firstLaunch: async () => false });

      await expect(readRevocationRetryEntries(storage)).rejects.toThrow(
        'AuthManager: Revocation retry context is invalid.',
      );
      await expect(restoreSession({ userAgent: agent, emitter, storage })).rejects.toThrow(
        'AuthManager: Revocation retry context is invalid.',
      );

      expect(await storage.get(STORAGE_KEYS.REVOCATION_RETRY_CONTEXT)).toBe(unsupportedObject);
      expect(await readPersistedSession(storage)).not.toBeNull();
    });

  });

  describe('revocation retry maintenance', () => {
    test('clears retry state when entries are empty after load', async () => {
      const storage = new MemoryStorage();
      // An empty array is valid JSON but results in zero entries.
      await setStoredRetryContext(storage, '[]');

      const identity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate1' },
        metadata : { name: 'Delegate', tenant: 'did:dht:testagent', connectedDid: 'did:dht:owner1' },
      });
      const agent = createMockAgent({ identityList: async () => [identity] });

      await restoreSession({
        userAgent       : agent,
        emitter         : new AuthEventEmitter(),
        storage,
        defaultPassword : 'test',
        defaultSync     : 'off',
      });

      expect(await storage.get(STORAGE_KEYS.REVOCATION_RETRY_CONTEXT)).toBeNull();
    });

    test('sends revocation grant to remote endpoints during retry', async () => {
      const storage = new MemoryStorage();
      const rpcCalls: any[] = [];

      // Seed a retry entry with one grant to revoke.
      await setStoredRetryContext(storage, JSON.stringify([{
        delegateDid  : 'did:jwk:delegate1',
        connectedDid : 'did:dht:owner1',
        revocations  : [{ grantId: 'grant-1', revocationGrantId: 'rev-grant-1' }],
      }]));

      const grantRecord = buildMockGrantRecord('grant-1');

      const identity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate1' },
        metadata : { name: 'Delegate', tenant: 'did:dht:testagent', connectedDid: 'did:dht:owner1' },
      });
      const agent = createMockAgent({ identityList: async () => [identity] });
      // Override dwn.processRequest to return grant data for RecordsRead.
      (agent.dwn as any).processRequest = async (req: any): Promise<any> => {
        if (req.messageParams?.filter?.recordId) {
          const recordId = req.messageParams.filter.recordId;
          if (recordId === 'grant-1' || recordId === 'rev-grant-1') {
            const record = grantRecord;
            const encodedData = record.encodedData;
            const dataBytes = encodedData
              ? Uint8Array.from(atob(encodedData), (c: string): number => c.charCodeAt(0))
              : new Uint8Array(0);
            return {
              reply: {
                status : { code: 200 },
                entry  : {
                  recordsWrite : record,
                  data         : new ReadableStream({
                    start(controller: ReadableStreamDefaultController): void {
                      controller.enqueue(dataBytes);
                      controller.close();
                    },
                  }),
                },
              },
            };
          }
        }
        return { reply: { status: { code: 404 } } };
      };

      // Mock remote endpoint resolution.
      (agent.dwn as any).getRemoteDwnEndpointUrls = async (): Promise<string[]> =>
        ['https://dwn.example.com'];

      // Mock permissions.createRevocation.
      (agent as any).permissions = {
        createRevocation: async (params: any): Promise<any> => ({
          message: {
            recordId    : `rev-${params.grant.id}`,
            encodedData : btoa('{}'),
            descriptor  : {},
          },
        }),
      };

      // Mock rpc.sendDwnRequest to confirm delivery.
      (agent.rpc as any).sendDwnRequest = async (params: any): Promise<any> => {
        rpcCalls.push(params);
        return { status: { code: 202 } };
      };

      await restoreSession({
        userAgent       : agent,
        emitter         : new AuthEventEmitter(),
        storage,
        defaultPassword : 'test',
        defaultSync     : 'off',
      });

      // Revocation should have been sent to the remote endpoint.
      expect(rpcCalls.length).toBeGreaterThanOrEqual(1);
      expect(rpcCalls[0].dwnUrl).toBe('https://dwn.example.com');

      // Retry context should be cleared after success.
      expect(await storage.get(STORAGE_KEYS.REVOCATION_RETRY_CONTEXT)).toBeNull();
    });

    test('keeps retry state when remote endpoint resolution fails', async () => {
      const storage = new MemoryStorage();
      const retryContext = JSON.stringify([{
        delegateDid  : 'did:jwk:delegate1',
        connectedDid : 'did:dht:owner1',
        revocations  : [{ grantId: 'grant-1', revocationGrantId: 'rev-grant-1' }],
      }]);
      await setStoredRetryContext(storage, retryContext);

      const identity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate1' },
        metadata : { name: 'Delegate', tenant: 'did:dht:testagent', connectedDid: 'did:dht:owner1' },
      });
      const agent = createMockAgent({ identityList: async () => [identity] });
      (agent.dwn as any).getRemoteDwnEndpointUrls = async (): Promise<string[]> => {
        throw new Error('resolution failed');
      };

      await restoreSession({
        userAgent       : agent,
        emitter         : new AuthEventEmitter(),
        storage,
        defaultPassword : 'test',
        defaultSync     : 'off',
      });

      expect(await storage.get(STORAGE_KEYS.REVOCATION_RETRY_CONTEXT)).toBe(retryContext);
    });

    test('retains retry state when the delegate identity is bound to a different owner', async () => {
      const storage = new MemoryStorage();
      const retryContext = JSON.stringify([{
        delegateDid  : 'did:jwk:delegate1',
        connectedDid : 'did:dht:owner1',
        revocations  : [{ grantId: 'grant-1', revocationGrantId: 'rev-grant-1' }],
      }]);
      await setStoredRetryContext(storage, retryContext);
      const identity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate1' },
        metadata : { name: 'Delegate', tenant: 'did:dht:testagent', connectedDid: 'did:dht:different-owner' },
      });
      let endpointResolutions = 0;
      let identityDeletes = 0;
      const agent = createMockAgent({
        identityList   : async () => [identity],
        identityDelete : async () => { identityDeletes++; },
      });
      (agent.dwn as any).getRemoteDwnEndpointUrls = async (): Promise<string[]> => {
        endpointResolutions++;
        return ['https://dwn.example.com'];
      };

      await restoreSession({
        userAgent       : agent,
        emitter         : new AuthEventEmitter(),
        storage,
        defaultPassword : 'test',
        defaultSync     : 'off',
      });

      expect(endpointResolutions).toBe(0);
      expect(identityDeletes).toBe(0);
      expect(await storage.get(STORAGE_KEYS.REVOCATION_RETRY_CONTEXT)).toBe(retryContext);
    });
  });
});

// ── Helpers ──────────────────────────────────────────────────────

/**
 * Build a mock grant entry as returned by RecordsQuery (DwnDataEncodedRecordsWriteMessage).
 * Used by deriveModulesFromGrants tests.
 */
function buildMockGrantEntry(module: string): any {
  const grantData = JSON.stringify({
    dateExpires : '2040-06-25T16:09:16.693356Z',
    scope       : { interface: 'Messages', method: 'Read', module },
    delegated   : true,
  });
  const grantBytes = new TextEncoder().encode(grantData);
  const encoded = btoa(grantData).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return {
    recordId    : `grant-${module}`,
    contextId   : `grant-${module}`,
    encodedData : encoded,
    descriptor  : {
      interface   : 'Records',
      method      : 'Write',
      module      : 'https://identity.foundation/dwn/permissions',
      modulePath  : 'grant',
      recipient   : 'did:dht:testuser123',
      dateCreated : '2025-01-01T00:00:00.000000Z',
      dataFormat  : 'application/json',
      dataCid     : 'bafytest',
      dataSize    : grantBytes.byteLength,
    },
    authorization: {
      signature: {
        signatures: [{ protected: btoa(JSON.stringify({ kid: 'did:dht:testagent#sig' })) }],
      },
    },
  };
}

/** Build an unscoped grant entry — no module in scope (unrestricted). */
function buildUnscopedMockGrantEntry(grantId: string): any {
  const grantData = JSON.stringify({
    dateExpires : '2040-06-25T16:09:16.693356Z',
    scope       : { interface: 'Messages', method: 'Read' },
    delegated   : true,
  });
  const grantBytes = new TextEncoder().encode(grantData);
  const encoded = btoa(grantData).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return {
    recordId    : grantId,
    contextId   : grantId,
    encodedData : encoded,
    descriptor  : {
      interface   : 'Records',
      method      : 'Write',
      module      : 'https://identity.foundation/dwn/permissions',
      modulePath  : 'grant',
      recipient   : 'did:dht:testuser123',
      dateCreated : '2025-01-01T00:00:00.000000Z',
      dataFormat  : 'application/json',
      dataCid     : 'bafytest',
      dataSize    : grantBytes.byteLength,
    },
    authorization: {
      signature: {
        signatures: [{ protected: btoa(JSON.stringify({ kid: 'did:dht:testagent#sig' })) }],
      },
    },
  };
}

/**
 * Build a mock grant record for RecordsRead (used by retryOrphanedRevocations).
 */
function buildMockGrantRecord(grantId: string): any {
  const grantData = JSON.stringify({
    dateExpires : '2040-06-25T16:09:16.693356Z',
    scope       : { interface: 'Messages', method: 'Read', module: 'https://test.xyz' },
    delegated   : true,
  });
  const grantBytes = new TextEncoder().encode(grantData);
  return {
    recordId    : grantId,
    contextId   : grantId,
    encodedData : btoa(grantData),
    descriptor  : {
      interface   : 'Records',
      method      : 'Write',
      module      : 'https://identity.foundation/dwn/permissions',
      modulePath  : 'grant',
      recipient   : 'did:jwk:delegate1',
      dateCreated : '2025-01-01T00:00:00.000000Z',
      dataFormat  : 'application/json',
      dataCid     : 'bafytest',
      dataSize    : grantBytes.byteLength,
    },
    authorization: {
      signature: {
        signatures: [{ protected: btoa(JSON.stringify({ kid: 'did:dht:owner1#sig' })) }],
      },
    },
  };
}
