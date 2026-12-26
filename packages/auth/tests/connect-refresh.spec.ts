import type { DwnModuleDefinition, EnboxUserAgent } from '@enbox/agent';

import type { ConnectHandler, ConnectionStatus } from '../src/types.js';

import sinon from 'sinon';
import { afterEach, describe, expect, test } from 'bun:test';

import { AgentSession } from '@enbox/agent';
import { AuthEventEmitter } from '../src/events.js';
import { AuthManager } from '../src/auth-manager.js';
import { Convert } from '@enbox/common';
import { DidResolutionErrorCause } from '@enbox/dids';
import { FifoMutex } from '../src/fifo-mutex.js';
import { MemoryStorage } from '../src/storage/storage.js';
import { setStoredSession } from './helpers/session.js';
import { STORAGE_KEYS } from '../src/types.js';
import { WalletConnect } from '../src/wallet-connect-client.js';
import { ConnectDeniedError, isConnectDeniedError } from '../src/errors.js';
import { createMockAgent, createMockIdentity } from './helpers/mock-agent.js';

const OWNER_DID = 'did:dht:owner';
const DELEGATE_DID = 'did:dht:delegate';
const MODULES: DwnModuleDefinition[] = [{
  module    : 'https://example.com/notes',
  published : true,
  types     : {},
  structure : {},
}];

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((promiseResolve) => { resolve = promiseResolve; });
  return { promise, resolve };
}

class BlockingMemoryStorage extends MemoryStorage {
  public readonly setStarted = createDeferred<void>();
  private readonly _setRelease = createDeferred<void>();

  public releaseSets(): void {
    this._setRelease.resolve();
  }

  public override async set(key: string, value: string): Promise<void> {
    this.setStarted.resolve();
    await this._setRelease.promise;
    await super.set(key, value);
  }
}

function createTestManager(agent: EnboxUserAgent, options: {
  connectHandler?: ConnectHandler;
  delegatedSession?: boolean;
  storage?: MemoryStorage;
} = {}): AuthManager {
  const manager = Object.create(AuthManager.prototype) as AuthManager;
  const internals = manager as any;
  internals._userAgent = agent;
  internals._emitter = new AuthEventEmitter();
  internals._storage = options.storage ?? new MemoryStorage();
  internals._state = options.delegatedSession === false ? 'unlocked' : 'connected';
  internals._isConnecting = false;
  internals._isShutDown = false;
  internals._isShuttingDown = false;
  internals._lifecycleController = new AbortController();
  internals._lifecycleCommitMutex = new FifoMutex();
  internals._shutdownPromise = undefined;
  internals._connectHandler = options.connectHandler;
  internals._defaultPassword = 'test-password';
  const sessionLifetime = options.delegatedSession === false ? undefined : new AbortController();
  internals._sessionLifetime = sessionLifetime;
  internals._session = sessionLifetime === undefined
    ? undefined
    : new AgentSession({
      agent,
      did         : OWNER_DID,
      delegateDid : DELEGATE_DID,
      identity    : {
        didUri       : OWNER_DID,
        name         : 'Connected identity',
        connectedDid : OWNER_DID,
      },
      signal: sessionLifetime.signal,
    });

  return manager;
}

function createCoveringGrantMessage(): any {
  const grantBytes = Convert.object({
    dateExpires : '2040-01-01T00:00:00.000000Z',
    delegated   : true,
    scope       : {
      interface : 'Records',
      method    : 'Write',
      module    : 'https://example.com/notes',
    },
  }).toUint8Array();
  return {
    recordId    : 'refresh-grant-1',
    contextId   : 'refresh-grant-1',
    encodedData : Convert.uint8Array(grantBytes).toBase64Url(),
    descriptor  : {
      interface   : 'Records',
      method      : 'Write',
      module      : 'https://identity.foundation/dwn/permissions',
      modulePath  : 'grant',
      recipient   : DELEGATE_DID,
      dateCreated : '2026-07-13T00:00:00.000000Z',
      dataFormat  : 'application/json',
      dataCid     : 'bafytest',
      dataSize    : grantBytes.byteLength,
    },
    authorization: {
      signature: {
        signatures: [{
          protected: Convert.object({ kid: `${OWNER_DID}#key-1` }).toBase64Url(),
        }],
      },
    },
  };
}

function createRefreshResult(overrides: Record<string, unknown> = {}): any {
  return {
    delegatePortableDid: {
      uri      : DELEGATE_DID,
      document : { id: DELEGATE_DID },
      metadata : {},
    },
    delegateGrants     : [createCoveringGrantMessage()],
    connectedDid       : OWNER_DID,
    sessionRevocations : [],
    ...overrides,
  };
}

describe('delegated connection lifecycle', () => {
  afterEach(() => {
    sinon.restore();
  });

  describe('AuthManager delegated connection status', () => {
    test('reconciles delegate grants against raw and active owner-partition grants', async () => {
      const queryParams: any[] = [];
      const grant = {
        id             : 'grant-1',
        grantor        : OWNER_DID,
        grantee        : DELEGATE_DID,
        dateExpires    : '2040-01-01T00:00:00.000000Z',
        connectSession : {
          id        : 'session-1',
          createdAt : '2026-07-13T00:00:00.000000Z',
          expiresAt : '2040-01-01T00:00:00.000000Z',
        },
      };
      const agent = createMockAgent({
        permissionsFetchGrants: async (params: any): Promise<any[]> => {
          queryParams.push(params);
          return params.checkRevoked === true ? [] : [{ grant, message: { recordId: grant.id } }];
        },
      });
      const manager = createTestManager(agent);

      const status = await manager.getConnectionStatus();

      expect(status.state).toBe('revoked');
      expect(queryParams).toHaveLength(3);
      for (const params of queryParams) {
        expect(params).toMatchObject({
          author  : DELEGATE_DID,
          grantor : OWNER_DID,
          grantee : DELEGATE_DID,
        });
      }
      expect(queryParams.filter(params => params.target === OWNER_DID)).toHaveLength(2);
      expect(queryParams.filter(params => params.target === DELEGATE_DID)).toHaveLength(1);
      expect(queryParams.some(params => params.checkRevoked === true)).toBe(true);
    });

    test('returns none without an active delegated session', async () => {
      const manager = createTestManager(createMockAgent(), { delegatedSession: false });

      await expect(manager.getConnectionStatus()).resolves.toEqual({ state: 'none' });
    });
  });

  describe('AuthManager.refresh', () => {
    test('re-grants to the local delegate and atomically replaces its authorization lifetime', async () => {
      const identity = createMockIdentity({
        did      : { uri: DELEGATE_DID },
        metadata : { name: 'Delegate', tenant: 'did:dht:agent', connectedDid: OWNER_DID },
      });
      const exportedDelegate = {
        uri         : DELEGATE_DID,
        document    : { id: DELEGATE_DID },
        metadata    : {},
        privateKeys : [],
      };
      const identityImport = sinon.spy(async (): Promise<typeof identity> => identity);
      const identityDelete = sinon.spy(async (): Promise<void> => {});
      const didDelete = sinon.spy(async (): Promise<void> => {});
      const permissionsClear = sinon.spy(async (): Promise<void> => {});
      const syncStart = sinon.spy(async (): Promise<void> => {});
      const syncUnregister = sinon.spy(async (): Promise<void> => {});
      const agent = createMockAgent({
        identityList       : async () => [identity],
        identityImport,
        identityDelete,
        didExport          : async () => exportedDelegate,
        didDelete,
        permissionsClear,
        syncStartSync      : syncStart,
        syncRemoveIdentity : syncUnregister,
      });
      const requestAccess = sinon.spy(async (): Promise<any> => createRefreshResult());
      const storage = new MemoryStorage();
      await setStoredSession(storage, OWNER_DID, DELEGATE_DID, [{ grantId: 'prior-grant', revocationGrantId: 'prior-revoker' }]);
      const manager = createTestManager(agent, { connectHandler: { requestAccess }, storage });
      const originalSession = manager.session!;
      let identityAdded = 0;
      let sessionStarted = 0;
      let sessionAtEvent: AgentSession | undefined;
      let stateAtEvent = manager.state;
      manager.on('identity-added', () => { identityAdded++; });
      manager.on('session-start', () => {
        sessionStarted++;
        sessionAtEvent = manager.session;
        stateAtEvent = manager.state;
      });

      const session = await manager.refresh({ modules: MODULES });

      expect(session).not.toBe(originalSession);
      expect(manager.session).toBe(session);
      expect(originalSession.signal.aborted).toBe(true);
      expect(session.signal.aborted).toBe(false);
      expect(sessionAtEvent).toBe(session);
      expect(stateAtEvent).toBe('connected');
      expect(session.did).toBe(OWNER_DID);
      expect(session.delegateDid).toBe(DELEGATE_DID);
      expect(requestAccess.callCount).toBe(1);
      expect(requestAccess.firstCall.args[0]).toMatchObject({
        requestType         : 'refresh',
        expectedProviderDid : OWNER_DID,
      });
      expect(requestAccess.firstCall.args[0].delegatePortableDid).toBe(exportedDelegate);
      expect(requestAccess.firstCall.args[0].permissionRequests.length).toBeGreaterThan(0);
      expect(identityImport.called).toBe(false);
      expect(identityDelete.called).toBe(false);
      expect(didDelete.called).toBe(false);
      expect(permissionsClear.calledOnce).toBe(true);
      expect(syncUnregister.calledOnceWith(OWNER_DID)).toBe(true);
      expect(syncStart.called).toBe(false);
      expect(identityAdded).toBe(0);
      expect(sessionStarted).toBe(1);
      expect(JSON.parse((await storage.get(STORAGE_KEYS.SESSION))!).revocations).toEqual([]);
      expect(await storage.get(STORAGE_KEYS.REVOCATION_RETRY_CONTEXT)).toBeNull();
    });

    test('rejects a different connected DID or delegate DID returned by the handler', async () => {
      const identity = createMockIdentity({
        did      : { uri: DELEGATE_DID },
        metadata : { name: 'Delegate', tenant: 'did:dht:agent', connectedDid: OWNER_DID },
      });
      const agent = createMockAgent({ identityList: async () => [identity] });

      const ownerMismatch = createTestManager(agent, {
        connectHandler: {
          requestAccess: async (): Promise<any> => createRefreshResult({ connectedDid: 'did:dht:other-owner' }),
        },
      });
      await expect(ownerMismatch.refresh({ modules: MODULES })).rejects.toThrow('expected');

      const delegateMismatch = createTestManager(agent, {
        connectHandler: {
          requestAccess: async (): Promise<any> => createRefreshResult({
            delegatePortableDid: {
              uri      : 'did:dht:other-delegate',
              document : { id: 'did:dht:other-delegate' },
              metadata : {},
            },
          }),
        },
      });
      await expect(delegateMismatch.refresh({ modules: MODULES })).rejects.toThrow('expected');
    });

    test('preserves the active delegate identity when grant processing fails', async () => {
      const identity = createMockIdentity({
        did      : { uri: DELEGATE_DID },
        metadata : { name: 'Delegate', tenant: 'did:dht:agent', connectedDid: OWNER_DID },
      });
      const identityDelete = sinon.spy(async (): Promise<void> => {});
      const didDelete = sinon.spy(async (): Promise<void> => {});
      const agent = createMockAgent({
        identityList       : async () => [identity],
        identityDelete,
        didDelete,
        syncRemoveIdentity : async (): Promise<void> => {
          throw new Error('sync store unavailable');
        },
      });
      const manager = createTestManager(agent, {
        connectHandler: { requestAccess: async (): Promise<any> => createRefreshResult() },
      });
      const previousSession = manager.session!;

      await expect(manager.refresh({ modules: MODULES })).rejects.toThrow('sync store unavailable');

      expect(manager.session).toBe(previousSession);
      expect(previousSession.signal.aborted).toBe(false);
      expect(manager.state).toBe('connected');
      expect(identityDelete.called).toBe(false);
      expect(didDelete.called).toBe(false);
    });

    test('rejects an empty refresh grant bundle for non-empty module requests', async () => {
      const identity = createMockIdentity({
        did      : { uri: DELEGATE_DID },
        metadata : { name: 'Delegate', tenant: 'did:dht:agent', connectedDid: OWNER_DID },
      });
      const manager = createTestManager(createMockAgent({ identityList: async () => [identity] }), {
        connectHandler: {
          requestAccess: async (): Promise<any> => createRefreshResult({ delegateGrants: [] }),
        },
      });
      await expect(manager.refresh({ modules: MODULES })).rejects.toThrow('returned no grants');
    });

    test('rejects a denied refresh with a typed ConnectDeniedError and preserves the message', async () => {
      const identity = createMockIdentity({
        did      : { uri: DELEGATE_DID },
        metadata : { name: 'Delegate', tenant: 'did:dht:agent', connectedDid: OWNER_DID },
      });
      const manager = createTestManager(createMockAgent({ identityList: async () => [identity] }), {
        connectHandler: {
          requestAccess: async (): Promise<undefined> => undefined,
        },
      });
      const originalSession = manager.session!;

      let caught: unknown;
      try {
        await manager.refresh({ modules: MODULES });
      } catch (error: unknown) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ConnectDeniedError);
      expect(isConnectDeniedError(caught)).toBe(true);
      expect((caught as Error).message).toBe('[@enbox/auth] Refresh was denied or cancelled by the user.');
      expect(manager.session).toBe(originalSession);
      expect(originalSession.signal.aborted).toBe(false);
    });

    for (const teardown of ['lock', 'disconnect', 'shutdown'] as const) {
      test(`does not resume a handler-wait refresh after ${teardown}`, async () => {
        const identity = createMockIdentity({
          did      : { uri: DELEGATE_DID },
          metadata : { name: 'Delegate', tenant: 'did:dht:agent', connectedDid: OWNER_DID },
        });
        const handlerStarted = createDeferred<void>();
        const handlerResult = createDeferred<any>();
        const processDwnRequest = sinon.spy(async (): Promise<any> => ({
          reply: { status: { code: 202, detail: 'Accepted' } },
        }));
        const processRawMessage = sinon.spy(async (): Promise<any> => ({
          status: { code: 202, detail: 'Accepted' },
        }));
        const permissionsClear = sinon.spy(async (): Promise<void> => {});
        const agent = createMockAgent({
          identityList         : async () => [identity],
          processDwnRequest,
          dwnProcessRawMessage : processRawMessage,
          permissionsClear,
        });
        const manager = createTestManager(agent, {
          connectHandler: {
            requestAccess: async (): Promise<any> => {
              handlerStarted.resolve();
              return handlerResult.promise;
            },
          },
        });

        const refreshPromise = manager.refresh({ modules: MODULES });
        await handlerStarted.promise;
        const refreshErrorPromise = refreshPromise.then(
          () => undefined,
          (error: unknown) => error,
        );
        const teardownPromise = manager[teardown]();
        handlerResult.resolve(createRefreshResult());
        const refreshError = await refreshErrorPromise;
        await teardownPromise;

        expect(refreshError).toBeInstanceOf(Error);
        expect((refreshError as Error).message).toContain('invalidated');
        expect(manager.session).toBeUndefined();
        expect(processDwnRequest.called).toBe(false);
        expect(processRawMessage.called).toBe(false);
        expect(permissionsClear.called).toBe(false);
      });
    }

    test('completes terminal refresh finalization before queued disconnect cleanup', async () => {
      const identity = createMockIdentity({
        did      : { uri: DELEGATE_DID },
        metadata : { name: 'Delegate', tenant: 'did:dht:agent', connectedDid: OWNER_DID },
      });
      const storage = new BlockingMemoryStorage();
      const agent = createMockAgent({ identityList: async () => [identity] });
      const manager = createTestManager(agent, {
        connectHandler: { requestAccess: async (): Promise<any> => createRefreshResult() },
        storage,
      });
      const sessionEnds: string[] = [];
      manager.on('session-end', ({ did }) => { sessionEnds.push(did); });

      const refreshPromise = manager.refresh({ modules: MODULES });
      await storage.setStarted.promise;
      let disconnectSettled = false;
      const disconnectPromise = manager.disconnect().finally(() => { disconnectSettled = true; });
      await Promise.resolve();

      expect(disconnectSettled).toBe(false);
      storage.releaseSets();

      const refreshedSession = await refreshPromise;
      await disconnectPromise;

      expect(refreshedSession.did).toBe(OWNER_DID);
      expect(refreshedSession.delegateDid).toBe(DELEGATE_DID);
      expect(sessionEnds).toEqual([OWNER_DID]);
      expect(manager.session).toBeUndefined();
      expect(manager.state).toBe('unlocked');
      expect(await storage.get(STORAGE_KEYS.SESSION)).toBeNull();
    });

    test('rejects new connect and refresh attempts as soon as shutdown starts', async () => {
      const shutdownStarted = createDeferred<void>();
      const releaseShutdown = createDeferred<void>();
      const identity = createMockIdentity({
        did      : { uri: DELEGATE_DID },
        metadata : { name: 'Delegate', tenant: 'did:dht:agent', connectedDid: OWNER_DID },
      });
      const requestAccess = sinon.spy(async (): Promise<any> => createRefreshResult());
      const agent = createMockAgent({
        identityList : async () => [identity],
        shutdown     : async (): Promise<void> => {
          shutdownStarted.resolve();
          await releaseShutdown.promise;
        },
      });
      const manager = createTestManager(agent, { connectHandler: { requestAccess } });

      const shutdownPromise = manager.shutdown();
      await shutdownStarted.promise;

      await expect(manager.connect()).rejects.toThrow('shutting down');
      await expect(manager.refresh({ modules: MODULES })).rejects.toThrow('shutting down');
      expect(requestAccess.called).toBe(false);

      releaseShutdown.resolve();
      await shutdownPromise;
      expect(manager.state).toBe('locked');
    });

    for (const teardown of ['lock', 'disconnect'] as const) {
      test(`does not run ${teardown} after shutdown has started`, async () => {
        const shutdownStarted = createDeferred<void>();
        const releaseShutdown = createDeferred<void>();
        const agent = createMockAgent({
          shutdown: async (): Promise<void> => {
            shutdownStarted.resolve();
            await releaseShutdown.promise;
          },
        });
        const manager = createTestManager(agent);
        const innerTeardown = sinon.spy(manager as any, teardown === 'lock' ? '_lock' : '_disconnect');

        const shutdownPromise = manager.shutdown();
        await shutdownStarted.promise;
        const teardownPromise = manager[teardown]();
        releaseShutdown.resolve();
        await Promise.all([shutdownPromise, teardownPromise]);

        expect(innerTeardown.called).toBe(false);
        expect(manager.session).toBeUndefined();
        expect(manager.state).toBe('locked');
      });
    }

    test('requires an active delegated session, a handler, and non-empty modules', async () => {
      const noSession = createTestManager(createMockAgent(), { delegatedSession: false });
      await expect(noSession.refresh({ modules: MODULES })).rejects.toThrow('active delegated session');

      const identity = createMockIdentity({
        did      : { uri: DELEGATE_DID },
        metadata : { name: 'Delegate', tenant: 'did:dht:agent', connectedDid: OWNER_DID },
      });
      const noHandler = createTestManager(createMockAgent({ identityList: async () => [identity] }));
      await expect(noHandler.refresh({ modules: MODULES })).rejects.toThrow('No connect handler');

      const requestAccess = sinon.spy(async (): Promise<any> => createRefreshResult());
      const emptyModules = createTestManager(createMockAgent({ identityList: async () => [identity] }), {
        connectHandler: { requestAccess },
      });
      await expect(emptyModules.refresh({ modules: [] })).rejects.toThrow('at least one module');
      expect(requestAccess.called).toBe(false);
    });
  });

  describe('AuthManager initial handler connect lifecycle', () => {
    for (const teardown of ['lock', 'disconnect', 'shutdown'] as const) {
      test(`${teardown} completes during requestAccess and prevents terminal connect side effects`, async () => {
        const handlerStarted = createDeferred<void>();
        const handlerResult = createDeferred<any>();
        const identityImport = sinon.spy(async (): Promise<any> => createMockIdentity());
        const processDwnRequest = sinon.spy(async (): Promise<any> => ({
          reply: { status: { code: 202, detail: 'Accepted' } },
        }));
        const processRawMessage = sinon.spy(async (): Promise<any> => ({
          status: { code: 202, detail: 'Accepted' },
        }));
        const permissionsClear = sinon.spy(async (): Promise<void> => {});
        const clearDelegateDecryptionKeys = sinon.spy((): void => {});
        const syncSetIdentityOptions = sinon.spy(async (): Promise<void> => {});
        const syncStart = sinon.spy(async (): Promise<void> => {});
        const storage = new MemoryStorage();
        const storageSet = sinon.spy(storage, 'set');
        const agent = createMockAgent({
          identityImport,
          processDwnRequest,
          dwnProcessRawMessage           : processRawMessage,
          permissionsClear,
          dwnClearDelegateDecryptionKeys : clearDelegateDecryptionKeys,
          syncSetIdentityOptions,
          syncStartSync                  : syncStart,
        });
        const manager = createTestManager(agent, { delegatedSession: false, storage });
        const requestAccess = async (): Promise<any> => {
          handlerStarted.resolve();
          return handlerResult.promise;
        };
        let sessionStarts = 0;
        manager.on('session-start', () => { sessionStarts++; });

        const connectPromise = manager.connect({
          connectHandler : { requestAccess },
          password       : 'test-password',
          modules        : MODULES,
        });
        let connectSettled = false;
        void connectPromise.then(
          () => { connectSettled = true; },
          () => { connectSettled = true; },
        );
        await handlerStarted.promise;

        await manager[teardown]();
        expect(connectSettled).toBe(false);

        const callsAfterTeardown = {
          cacheClear      : clearDelegateDecryptionKeys.callCount,
          grantProcess    : processDwnRequest.callCount,
          grantRawWrite   : processRawMessage.callCount,
          identityImport  : identityImport.callCount,
          permissionClear : permissionsClear.callCount,
          storageSet      : storageSet.callCount,
          syncRegister    : syncSetIdentityOptions.callCount,
          syncStart       : syncStart.callCount,
        };
        handlerResult.resolve(createRefreshResult());

        await expect(connectPromise).rejects.toThrow('invalidated');
        expect(manager.session).toBeUndefined();
        expect(manager.state).toBe(teardown === 'disconnect' ? 'unlocked' : 'locked');
        expect(sessionStarts).toBe(0);
        expect(clearDelegateDecryptionKeys.callCount).toBe(callsAfterTeardown.cacheClear);
        expect(processDwnRequest.callCount).toBe(callsAfterTeardown.grantProcess);
        expect(processRawMessage.callCount).toBe(callsAfterTeardown.grantRawWrite);
        expect(identityImport.callCount).toBe(callsAfterTeardown.identityImport);
        expect(permissionsClear.callCount).toBe(callsAfterTeardown.permissionClear);
        expect(storageSet.callCount).toBe(callsAfterTeardown.storageSet);
        expect(syncSetIdentityOptions.callCount).toBe(callsAfterTeardown.syncRegister);
        expect(syncStart.callCount).toBe(callsAfterTeardown.syncStart);
      });
    }
  });

  describe('AuthManager wallet connect lifecycle', () => {
    test('disconnect completes during initClient and prevents terminal wallet side effects', async () => {
      const initClientStarted = createDeferred<void>();
      const initClientResult = createDeferred<any>();
      sinon.stub(WalletConnect, 'initClient').callsFake(async (): Promise<any> => {
        initClientStarted.resolve();
        return initClientResult.promise;
      });

      const identityImport = sinon.spy(async (): Promise<any> => createMockIdentity());
      const processDwnRequest = sinon.spy(async (): Promise<any> => ({
        reply: { status: { code: 202, detail: 'Accepted' } },
      }));
      const processRawMessage = sinon.spy(async (): Promise<any> => ({
        status: { code: 202, detail: 'Accepted' },
      }));
      const syncSetIdentityOptions = sinon.spy(async (): Promise<void> => {});
      const syncStart = sinon.spy(async (): Promise<void> => {});
      const storage = new MemoryStorage();
      const storageSet = sinon.spy(storage, 'set');
      const agent = createMockAgent({
        identityImport,
        processDwnRequest,
        dwnProcessRawMessage : processRawMessage,
        syncSetIdentityOptions,
        syncStartSync        : syncStart,
      });
      const manager = createTestManager(agent, { delegatedSession: false, storage });
      let sessionStarts = 0;
      manager.on('session-start', () => { sessionStarts++; });

      const walletConnectPromise = manager.walletConnect({
        displayName         : 'Test App',
        connectServerUrl    : 'https://relay.example.com',
        permissionRequests  : [],
        onWalletUriReady    : () => {},
        onVerificationReady : () => {},
      });
      let walletConnectSettled = false;
      void walletConnectPromise.then(
        () => { walletConnectSettled = true; },
        () => { walletConnectSettled = true; },
      );
      await initClientStarted.promise;

      await manager.disconnect();
      expect(walletConnectSettled).toBe(false);
      initClientResult.resolve(createRefreshResult({ delegateGrants: [] }));

      await expect(walletConnectPromise).rejects.toThrow('invalidated');
      expect(identityImport.called).toBe(false);
      expect(processDwnRequest.called).toBe(false);
      expect(processRawMessage.called).toBe(false);
      expect(syncSetIdentityOptions.called).toBe(false);
      expect(syncStart.called).toBe(false);
      expect(storageSet.called).toBe(false);
      expect(sessionStarts).toBe(0);
      expect(manager.session).toBeUndefined();
      expect(manager.state).toBe('unlocked');
    });
  });

  describe('AuthManager connection monitor', () => {
    test('preserves custom error callbacks and unexpected monitor diagnostics', async () => {
      const clock = sinon.useFakeTimers();
      const manager = createTestManager(createMockAgent());
      const unavailable = new Error('grant read failed', {
        cause: { info: { errorCause: DidResolutionErrorCause.NetworkUnavailable } },
      });
      const unexpected = new Error('invalid local signature');
      const getStatus = sinon.stub(manager, 'getConnectionStatus').rejects(unavailable);
      const onError = sinon.spy();
      const report = sinon.stub(console, 'error');
      let stop = manager.startConnectionMonitor({ intervalMs: 1000, onError });
      try {
        await clock.tickAsync(0);
        expect(onError.calledOnceWithExactly(unavailable)).toBe(true);
        stop();
        getStatus.rejects(unexpected);
        stop = manager.startConnectionMonitor({ intervalMs: 1000 });
        await clock.tickAsync(0);
        expect(report.calledOnceWithExactly('[@enbox/auth] Connection monitor failed:', unexpected)).toBe(true);
      } finally {
        stop();
        clock.restore();
      }
    });

    test.each([
      ['expiring-soon', 'connection-expiring'],
      ['expired', 'connection-expired'],
    ] as const)('defers unavailable polls and refreshes once after a confirmed %s result', async (state, eventType) => {
      const clock = sinon.useFakeTimers();
      const agent = createMockAgent();
      const pause = sinon.spy(agent.sync, 'pauseIdentity');
      const manager = createTestManager(agent);
      const previousSession = manager.session;
      const status: ConnectionStatus = {
        state,
        connectSessionId   : 'session-1',
        connectedDid       : OWNER_DID,
        delegateDid        : DELEGATE_DID,
        expiresAt          : '2026-07-13T13:00:00.000000Z',
        secondsUntilExpiry : state === 'expired' ? 0 : 600,
      };
      const unavailable = new Error('grant read failed', {
        cause: { info: { errorCause: DidResolutionErrorCause.NetworkUnavailable } },
      });
      const getStatus = sinon.stub(manager, 'getConnectionStatus').resolves(status);
      getStatus.onCall(0).resolves({ state: 'active', connectSessionId: 'session-1' });
      getStatus.onCall(1).rejects(unavailable);
      getStatus.onCall(2).rejects(unavailable);
      const refresh = sinon.stub(manager as never, '_refresh').resolves(previousSession);
      const report = sinon.stub(console, 'error');
      const emitted: [string, ConnectionStatus][] = [];
      manager.on('connection-expiring', ({ status: result }) => { emitted.push(['connection-expiring', result]); });
      manager.on('connection-expired', ({ status: result }) => { emitted.push(['connection-expired', result]); });

      const stop = manager.startConnectionMonitor({
        intervalMs  : 1000,
        autoRefresh : { modules: MODULES },
      });
      try {
        await clock.tickAsync(2000);
        expect(getStatus.callCount).toBe(3);
        expect(manager.session).toBe(previousSession);
        expect(emitted).toEqual([]);
        expect(refresh.notCalled).toBe(true);
        expect(report.notCalled).toBe(true);

        await clock.tickAsync(5000);
        expect(emitted).toEqual([[eventType, status]]);
        expect(pause.callCount).toBe(state === 'expired' ? 1 : 0);
        if (state === 'expired') {
          expect(pause.calledOnceWithExactly({ did: OWNER_DID, delegateDid: DELEGATE_DID, connectSessionId: 'session-1' })).toBe(true);
        }
        expect(refresh.calledOnce).toBe(true);
      } finally {
        stop();
        clock.restore();
      }
    });

    test('does not publish expiry or auto-refresh when sync rejects the approval as stale', async () => {
      const clock = sinon.useFakeTimers();
      const agent = createMockAgent();
      const pause = sinon.stub(agent.sync, 'pauseIdentity').resolves(false);
      const manager = createTestManager(agent);
      const session = manager.session;
      sinon.stub(manager, 'getConnectionStatus').resolves({
        state            : 'expired',
        connectSessionId : 'old-session',
        connectedDid     : OWNER_DID,
        delegateDid      : DELEGATE_DID,
      });
      const expired = sinon.spy();
      manager.on('connection-expired', expired);
      const refresh = sinon.stub(manager as never, '_refresh').resolves(session);
      const stop = manager.startConnectionMonitor({ intervalMs: 1000, autoRefresh: { modules: MODULES } });
      try {
        await clock.tickAsync(0);
        expect(pause.calledOnce).toBe(true);
        expect(manager.session).toBe(session);
        expect(expired.notCalled).toBe(true);
        expect(refresh.notCalled).toBe(true);
      } finally {
        stop();
        clock.restore();
      }
    });

    test('reports revoked sessions as invalid but never auto-refreshes them', async () => {
      const clock = sinon.useFakeTimers();
      const agent = createMockAgent();
      const pause = sinon.spy(agent.sync, 'pauseIdentity');
      const manager = createTestManager(agent);
      const status: ConnectionStatus = {
        state            : 'revoked',
        connectSessionId : 'session-1',
        connectedDid     : OWNER_DID,
        delegateDid      : DELEGATE_DID,
      };
      sinon.stub(manager, 'getConnectionStatus').resolves(status);
      const refresh = sinon.stub(manager as any, '_refresh').resolves(manager.session!);
      const emitted: ConnectionStatus[] = [];
      manager.on('connection-expired', ({ status: eventStatus }) => { emitted.push(eventStatus); });

      const stop = manager.startConnectionMonitor({
        intervalMs  : 1000,
        autoRefresh : { modules: MODULES },
      });
      await clock.tickAsync(3000);

      expect(emitted).toEqual([status]);
      expect(pause.calledOnce).toBe(true);
      expect(refresh.called).toBe(false);
      stop();
      clock.restore();
    });

    test('stopping the monitor invalidates its handler-wait automatic refresh', async () => {
      const identity = createMockIdentity({
        did      : { uri: DELEGATE_DID },
        metadata : { name: 'Delegate', tenant: 'did:dht:agent', connectedDid: OWNER_DID },
      });
      const handlerStarted = createDeferred<void>();
      const handlerResult = createDeferred<any>();
      const onError = sinon.spy((_error: unknown): void => {});
      const processDwnRequest = sinon.spy(async (): Promise<any> => ({
        reply: { status: { code: 202, detail: 'Accepted' } },
      }));
      const permissionsClear = sinon.spy(async (): Promise<void> => {});
      const agent = createMockAgent({
        identityList: async () => [identity],
        processDwnRequest,
        permissionsClear,
      });
      const manager = createTestManager(agent, {
        connectHandler: {
          requestAccess: async (): Promise<any> => {
            handlerStarted.resolve();
            return handlerResult.promise;
          },
        },
      });
      const previousSession = manager.session;
      sinon.stub(manager, 'getConnectionStatus').resolves({
        state            : 'expiring-soon',
        connectSessionId : 'session-1',
      });
      const pollConnectionMonitor = sinon.spy(manager as any, '_pollConnectionMonitor');

      const stop = manager.startConnectionMonitor({
        intervalMs  : 60_000,
        autoRefresh : { modules: MODULES },
        onError,
      });
      await handlerStarted.promise;
      stop();
      handlerResult.resolve(createRefreshResult());
      await pollConnectionMonitor.firstCall.returnValue;

      expect(onError.called).toBe(false);
      expect(manager.session).toBe(previousSession);
      expect(processDwnRequest.called).toBe(false);
      expect(permissionsClear.called).toBe(false);
    });

    test('does not overlap slow polls or apply a result from a replaced session', async () => {
      const clock = sinon.useFakeTimers();
      const agent = createMockAgent();
      const pause = sinon.spy(agent.sync, 'pauseIdentity');
      const manager = createTestManager(agent);
      const expired = sinon.spy();
      manager.on('connection-expired', expired);
      let resolveFirst!: (status: ConnectionStatus) => void;
      const firstPoll = new Promise<ConnectionStatus>((resolve) => { resolveFirst = resolve; });
      const getStatus = sinon.stub(manager, 'getConnectionStatus');
      getStatus.onFirstCall().returns(firstPoll);
      getStatus.onSecondCall().resolves({ state: 'active', connectSessionId: 'session-1' });

      const stop = manager.startConnectionMonitor({ intervalMs: 1000 });
      await clock.tickAsync(3000);
      expect(getStatus.callCount).toBe(1);

      manager['_session'] = { ...manager.session! };
      resolveFirst({
        state            : 'expired',
        connectSessionId : 'old-session',
        connectedDid     : OWNER_DID,
        delegateDid      : DELEGATE_DID,
      });
      await clock.tickAsync(0);
      await clock.tickAsync(1000);
      expect(getStatus.callCount).toBe(2);
      expect(pause.notCalled).toBe(true);
      expect(expired.notCalled).toBe(true);
      stop();
      clock.restore();
    });

    test('stops monitoring when locking, disconnecting, or shutting down', async () => {
      const managers = [
        createTestManager(createMockAgent(), { delegatedSession: false }),
        createTestManager(createMockAgent(), { delegatedSession: false }),
        createTestManager(createMockAgent(), { delegatedSession: false }),
      ];
      const stopSpies = managers.map(manager => sinon.spy(manager, 'stopConnectionMonitor'));
      managers.forEach(manager => manager.startConnectionMonitor({ intervalMs: 60_000 }));
      stopSpies.forEach(spy => spy.resetHistory());

      await managers[0].lock();
      await managers[1].disconnect();
      await managers[2].shutdown();

      expect(stopSpies.every(spy => spy.calledOnce)).toBe(true);
    });
  });
});
