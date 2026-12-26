import type { ConnectionStatus, SyncRemoteGrantsResult } from '../src/types.js';
import type { DwnDataEncodedRecordsWriteMessage, EnboxUserAgent, PermissionGrantEntry } from '@enbox/agent';

import sinon from 'sinon';
import { afterEach, describe, expect, test } from 'bun:test';

import { Convert } from '@enbox/common';
import { PermissionsModule } from '@enbox/dwn-sdk-js';
import { AgentSession, DwnPermissionGrant } from '@enbox/agent';

import { AuthEventEmitter } from '../src/events.js';
import { AuthManager } from '../src/auth-manager.js';
import { FifoMutex } from '../src/fifo-mutex.js';
import { MemoryStorage } from '../src/storage/storage.js';
import { setStoredSession } from './helpers/session.js';
import { createMockAgent, createMockIdentity } from './helpers/mock-agent.js';
import { mergePersistedSessionRevocations, readPersistedSession } from '../src/connect/session-state.js';

const OWNER_DID = 'did:dht:owner';
const DELEGATE_DID = 'did:dht:delegate';
const NOTES_MODULE = 'https://example.com/notes';
const PLACES_MODULE = 'https://example.com/places';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((promiseResolve): void => {
    resolve = promiseResolve;
  });
  return { promise, resolve };
}

function createTestManager(agent: EnboxUserAgent, options: {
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

function createGrantMessage(params: {
  id: string;
  grantor?: string;
  grantee?: string;
  dateExpires?: string;
  scope: Record<string, unknown>;
  encodedData?: string;
}): DwnDataEncodedRecordsWriteMessage {
  const {
    id,
    grantor = OWNER_DID,
    grantee = DELEGATE_DID,
    dateExpires = '2040-01-01T00:00:00.000000Z',
    scope,
  } = params;

  const grantBytes = Convert.object({
    dateExpires,
    delegated: true,
    scope,
  }).toUint8Array();
  const encodedData = params.encodedData ?? Convert.uint8Array(grantBytes).toBase64Url();

  return {
    recordId   : id,
    contextId  : id,
    encodedData,
    descriptor : {
      interface   : 'Records',
      method      : 'Write',
      module      : PermissionsModule.uri,
      modulePath  : PermissionsModule.grantPath,
      recipient   : grantee,
      dateCreated : '2026-07-13T00:00:00.000000Z',
      dataFormat  : 'application/json',
      dataCid     : `bafy-${id}`,
      dataSize    : grantBytes.byteLength,
    },
    authorization: {
      signature: {
        signatures: [{
          protected : Convert.object({ kid: `${grantor}#key-1` }).toBase64Url(),
          signature : 'mock-signature',
        }],
      },
    },
  } as unknown as DwnDataEncodedRecordsWriteMessage;
}

function createGrantEntry(params: {
  id: string;
  grantor?: string;
  grantee?: string;
  dateExpires?: string;
  scope: Record<string, unknown>;
  encodedData?: string;
}): PermissionGrantEntry {
  const message = createGrantMessage(params);
  const grant = DwnPermissionGrant.parse(message);
  return { grant, message };
}

describe('AuthManager remote delegate grant synchronization', () => {
  afterEach((): void => {
    sinon.restore();
  });

  test('imports new remote grants, merges revocations, clears cache, widens sync scope, and emits grants-updated', async () => {
    const existingNotesEntry = createGrantEntry({
      id    : 'grant-notes-read',
      scope : { interface: 'Messages', method: 'Read', module: NOTES_MODULE },
    });
    const placesWriteEntry = createGrantEntry({
      id    : 'grant-places-write',
      scope : { interface: 'Records', method: 'Write', module: PLACES_MODULE },
    });
    const placesSyncEntry = createGrantEntry({
      id    : 'grant-places-sync',
      scope : { interface: 'Messages', method: 'Read', module: PLACES_MODULE },
    });
    const placesRevocationEntry = createGrantEntry({
      id    : 'revocation-places-write',
      scope : {
        interface : 'Records',
        method    : 'Write',
        module    : PermissionsModule.uri,
        contextId : 'grant-places-write',
      },
    });

    const remoteGrants = [existingNotesEntry, placesWriteEntry, placesSyncEntry, placesRevocationEntry];
    const localGrants = [existingNotesEntry];
    const delegateWrites: string[] = [];
    const connectedWrites: string[] = [];
    let currentLocalGrants = [...localGrants];

    const processDwnRequest = sinon.spy(async (params: any): Promise<any> => {
      if (params.messageType === 'RecordsWrite') {
        const recordId = params.rawMessage.recordId as string;
        delegateWrites.push(recordId);
        const imported = remoteGrants.find((entry): boolean => entry.grant.id === recordId);
        if (imported && !currentLocalGrants.some((entry): boolean => entry.grant.id === recordId)) {
          currentLocalGrants = [...currentLocalGrants, imported];
        }
        return { reply: { status: { code: 202, detail: 'Accepted' } } };
      }
      return { reply: { status: { code: 200, detail: 'OK' }, entries: [] } };
    });

    const dwnProcessRawMessage = sinon.spy(async (_tenant: string, message: any): Promise<any> => {
      connectedWrites.push(message.recordId);
      return { status: { code: 202, detail: 'Accepted' } };
    });

    const permissionsFetchGrants = sinon.spy(async (params: any): Promise<PermissionGrantEntry[]> => {
      if (params.remote === true) {
        return remoteGrants;
      }
      return currentLocalGrants;
    });

    const permissionsClear = sinon.spy(async (): Promise<void> => {});
    const syncEnsureIdentityOptions = sinon.spy(async (): Promise<boolean> => true);

    const agent = createMockAgent({
      identityList: async () => [createMockIdentity({
        did      : { uri: DELEGATE_DID },
        metadata : { name: 'Delegate', tenant: 'did:dht:agent', connectedDid: OWNER_DID },
      })],
      processDwnRequest,
      dwnProcessRawMessage,
      permissionsFetchGrants,
      permissionsClear,
      syncEnsureIdentityOptions,
    });

    const storage = new MemoryStorage();
    await setStoredSession(storage, OWNER_DID, DELEGATE_DID, [
      { grantId: 'grant-notes-read', revocationGrantId: 'revocation-notes-read' },
    ]);

    const manager = createTestManager(agent, { storage });
    const events: Array<{ connectedDid: string; delegateDid: string; importedCount: number; addedModules: string[] }> = [];
    manager.on('grants-updated', (payload): void => {
      events.push(payload);
    });

    const result = await manager.syncRemoteGrants();

    expect(result).toEqual({
      importedCount    : 3,
      addedModules     : [PLACES_MODULE],
      addedRevocations : 1,
      syncScopeUpdated : true,
    });
    expect(delegateWrites.sort()).toEqual(['grant-places-sync', 'grant-places-write', 'revocation-places-write']);
    expect(connectedWrites.sort()).toEqual(['grant-places-sync', 'grant-places-write', 'revocation-places-write']);
    expect(permissionsClear.calledOnce).toBe(true);
    expect(syncEnsureIdentityOptions.calledOnce).toBe(true);
    expect(syncEnsureIdentityOptions.firstCall.args[0]).toEqual({
      did     : OWNER_DID,
      options : {
        delegateDid : DELEGATE_DID,
        modules     : [NOTES_MODULE, PLACES_MODULE],
      },
    });
    expect(events).toEqual([{
      connectedDid  : OWNER_DID,
      delegateDid   : DELEGATE_DID,
      importedCount : 3,
      addedModules  : [PLACES_MODULE],
    }]);

    const persisted = await readPersistedSession(storage);
    expect(persisted?.revocations).toEqual([
      { grantId: 'grant-notes-read', revocationGrantId: 'revocation-notes-read' },
      { grantId: 'grant-places-write', revocationGrantId: 'revocation-places-write' },
    ]);

    // Second run is a clean idempotent no-op.
    const second = await manager.syncRemoteGrants();
    expect(second).toEqual({
      importedCount    : 0,
      addedModules     : [],
      addedRevocations : 0,
      syncScopeUpdated : false,
    });
    expect(permissionsClear.calledOnce).toBe(true);
    expect(syncEnsureIdentityOptions.calledOnce).toBe(true);
    expect(events).toHaveLength(1);
  });

  test('filters out grants with wrong grantor/grantee, expired timestamps, or empty payloads', async () => {
    const valid = createGrantEntry({
      id    : 'grant-valid',
      scope : { interface: 'Messages', method: 'Read', module: PLACES_MODULE },
    });
    const wrongGrantor = createGrantEntry({
      id      : 'grant-wrong-grantor',
      grantor : 'did:dht:attacker',
      scope   : { interface: 'Messages', method: 'Read', module: PLACES_MODULE },
    });
    const wrongGrantee = createGrantEntry({
      id      : 'grant-wrong-grantee',
      grantee : 'did:jwk:other-delegate',
      scope   : { interface: 'Messages', method: 'Read', module: PLACES_MODULE },
    });
    const expired = createGrantEntry({
      id          : 'grant-expired',
      dateExpires : '2020-01-01T00:00:00.000000Z',
      scope       : { interface: 'Messages', method: 'Read', module: PLACES_MODULE },
    });
    const emptyPayloadEntry = createGrantEntry({
      id    : 'grant-empty-payload',
      scope : { interface: 'Messages', method: 'Read', module: PLACES_MODULE },
    });
    const emptyPayload = {
      grant   : emptyPayloadEntry.grant,
      message : { ...emptyPayloadEntry.message, encodedData: '' },
    } as unknown as PermissionGrantEntry;

    let currentLocal: PermissionGrantEntry[] = [];
    const importedIds: string[] = [];
    const agent = createMockAgent({
      permissionsFetchGrants: async (params: any): Promise<PermissionGrantEntry[]> => {
        if (params.remote === true) {
          return [wrongGrantor, wrongGrantee, expired, emptyPayload, valid];
        }
        return currentLocal;
      },
      processDwnRequest: async (params: any): Promise<any> => {
        if (params.messageType === 'RecordsWrite') {
          importedIds.push(params.rawMessage.recordId);
          currentLocal = [valid];
        }
        return { reply: { status: { code: 202, detail: 'Accepted' } } };
      },
    });

    const manager = createTestManager(agent);
    const result = await manager.syncRemoteGrants();

    expect(importedIds).toEqual(['grant-valid']);
    expect(result.importedCount).toBe(1);
    expect(result.addedModules).toEqual([PLACES_MODULE]);
  });

  test('isolates individual grant import failures and skips revocations for unimported grants', async () => {
    const badGrant = createGrantEntry({
      id    : 'grant-failing',
      scope : { interface: 'Records', method: 'Write', module: NOTES_MODULE },
    });
    const orphanRevocation = createGrantEntry({
      id    : 'revocation-for-failing-grant',
      scope : {
        interface : 'Records',
        method    : 'Write',
        module    : PermissionsModule.uri,
        contextId : 'grant-failing',
      },
    });
    const healthyGrant = createGrantEntry({
      id    : 'grant-healthy',
      scope : { interface: 'Messages', method: 'Read', module: PLACES_MODULE },
    });

    let currentLocal: PermissionGrantEntry[] = [];
    const permissionsClear = sinon.spy(async (): Promise<void> => {});
    const agent = createMockAgent({
      permissionsFetchGrants: async (params: any): Promise<PermissionGrantEntry[]> =>
        params.remote === true ? [badGrant, orphanRevocation, healthyGrant] : currentLocal,
      processDwnRequest: async (params: any): Promise<any> => {
        if (params.messageType === 'RecordsWrite' && params.rawMessage.recordId === 'grant-failing') {
          return { reply: { status: { code: 400, detail: 'Malformed grant' } } };
        }
        if (params.messageType === 'RecordsWrite' && params.rawMessage.recordId === 'grant-healthy') {
          currentLocal = [...currentLocal, healthyGrant];
          return { reply: { status: { code: 202, detail: 'Accepted' } } };
        }
        return { reply: { status: { code: 202, detail: 'Accepted' } } };
      },
      permissionsClear,
    });

    const storage = new MemoryStorage();
    await setStoredSession(storage, OWNER_DID, DELEGATE_DID, []);
    const manager = createTestManager(agent, { storage });
    const result = await manager.syncRemoteGrants();

    expect(result).toEqual({
      importedCount    : 2,
      addedModules     : [PLACES_MODULE],
      addedRevocations : 0,
      syncScopeUpdated : true,
    });
    expect(permissionsClear.calledOnce).toBe(true);
    const persisted = await readPersistedSession(storage);
    expect(persisted?.revocations).toEqual([]);
  });

  test('deduplicates concurrent in-flight syncRemoteGrants calls and enforces cooldownMs and force', async () => {
    const clock = sinon.useFakeTimers({ now: 1_000_000 });
    const remoteDeferred = createDeferred<PermissionGrantEntry[]>();
    let remoteCalls = 0;

    const agent = createMockAgent({
      permissionsFetchGrants: async (params: any): Promise<PermissionGrantEntry[]> => {
        if (params.remote === true) {
          remoteCalls++;
          if (remoteCalls === 1) {
            return remoteDeferred.promise;
          }
        }
        return [];
      },
    });
    const manager = createTestManager(agent);

    try {
      const first = manager.syncRemoteGrants({ cooldownMs: 5_000 });
      const second = manager.syncRemoteGrants({ cooldownMs: 5_000 });
      expect(remoteCalls).toBe(1);

      remoteDeferred.resolve([]);
      const [firstResult, secondResult] = await Promise.all([first, second]);
      expect(firstResult).toEqual<SyncRemoteGrantsResult>({
        importedCount    : 0,
        addedModules     : [],
        addedRevocations : 0,
        syncScopeUpdated : false,
      });
      expect(secondResult).toEqual(firstResult);

      // Within cooldown window -> short-circuits cleanly.
      const withinCooldown = await manager.syncRemoteGrants({ cooldownMs: 5_000 });
      expect(withinCooldown.importedCount).toBe(0);
      expect(remoteCalls).toBe(1);

      // Force bypasses cooldown.
      await manager.syncRemoteGrants({ cooldownMs: 5_000, force: true });
      expect(remoteCalls).toBe(2);

      // Elapsed cooldown allows another query.
      await clock.tickAsync(5_000);
      await manager.syncRemoteGrants({ cooldownMs: 5_000 });
      expect(remoteCalls).toBe(3);

      await expect(manager.syncRemoteGrants({ cooldownMs: -1 })).rejects.toThrow(RangeError);

      // Failed remote fetch must not start cooldown.
      let failingCalls = 0;
      const retryAfterFailureManager = createTestManager(createMockAgent({
        permissionsFetchGrants: async (params: any): Promise<PermissionGrantEntry[]> => {
          if (params.remote === true) {
            failingCalls++;
            if (failingCalls === 1) {
              throw new Error('transient remote DWN failure');
            }
          }
          return [];
        },
      }));
      await expect(retryAfterFailureManager.syncRemoteGrants({ cooldownMs: 60_000 }))
        .rejects.toThrow('transient remote DWN failure');
      await expect(retryAfterFailureManager.syncRemoteGrants({ cooldownMs: 60_000 }))
        .resolves.toMatchObject({ importedCount: 0 });
      expect(failingCalls).toBe(2);

      // force: true waits for an in-flight query to settle and runs a fresh query.
      const preApprovalDeferred = createDeferred<PermissionGrantEntry[]>();
      const lateGrant = createGrantEntry({
        id    : 'grant-late-arrival',
        scope : { interface: 'Messages', method: 'Read', module: PLACES_MODULE },
      });
      let forcedCalls = 0;
      const forceManager = createTestManager(createMockAgent({
        permissionsFetchGrants: async (params: any): Promise<PermissionGrantEntry[]> => {
          if (params.remote === true) {
            forcedCalls++;
            return forcedCalls === 1 ? preApprovalDeferred.promise : [lateGrant];
          }
          return [];
        },
      }));
      const inFlight = forceManager.syncRemoteGrants();
      const forced = forceManager.syncRemoteGrants({ force: true });
      expect(forcedCalls).toBe(1);
      preApprovalDeferred.resolve([]);
      const [inFlightResult, forcedResult] = await Promise.all([inFlight, forced]);
      expect(forcedCalls).toBe(2);
      expect(inFlightResult.importedCount).toBe(0);
      expect(forcedResult.importedCount).toBe(1);
    } finally {
      clock.restore();
    }
  });

  test('fences in-flight remote sync against disconnect() and skips non-delegated sessions', async () => {
    const disconnected = createTestManager(createMockAgent(), { delegatedSession: false });
    await expect(disconnected.syncRemoteGrants()).resolves.toEqual({
      importedCount    : 0,
      addedModules     : [],
      addedRevocations : 0,
      syncScopeUpdated : false,
    });

    const remoteEntry = createGrantEntry({
      id    : 'grant-after-disconnect',
      scope : { interface: 'Messages', method: 'Read', module: PLACES_MODULE },
    });
    const remoteStarted = createDeferred<void>();
    const remoteDeferred = createDeferred<PermissionGrantEntry[]>();
    const processDwnRequest = sinon.spy(async (): Promise<any> => ({
      reply: { status: { code: 202, detail: 'Accepted' } },
    }));

    const agent = createMockAgent({
      permissionsFetchGrants: async (params: any): Promise<PermissionGrantEntry[]> => {
        if (params.remote === true) {
          remoteStarted.resolve();
          return remoteDeferred.promise;
        }
        return [];
      },
      processDwnRequest,
    });

    const storage = new MemoryStorage();
    await setStoredSession(storage, OWNER_DID, DELEGATE_DID, []);
    const manager = createTestManager(agent, { storage });
    const grantsUpdated = sinon.spy();
    manager.on('grants-updated', grantsUpdated);

    const pendingSync = manager.syncRemoteGrants();
    await remoteStarted.promise;

    await manager.disconnect();
    remoteDeferred.resolve([remoteEntry]);

    await expect(pendingSync).resolves.toEqual({
      importedCount    : 0,
      addedModules     : [],
      addedRevocations : 0,
      syncScopeUpdated : false,
    });
    expect(processDwnRequest.called).toBe(false);
    expect(grantsUpdated.called).toBe(false);

    await manager.shutdown();
    await expect(manager.syncRemoteGrants()).rejects.toThrow('shut down');
  });

  test('skips duplicate or conflicting revocation mappings without corrupting persisted session revocations', async () => {
    const storage = new MemoryStorage();
    await setStoredSession(storage, OWNER_DID, DELEGATE_DID, [
      { grantId: 'grant-1', revocationGrantId: 'rev-1' },
    ]);

    const added = await mergePersistedSessionRevocations({
      storage,
      connectedDid : OWNER_DID,
      delegateDid  : DELEGATE_DID,
      revocations  : [
        { grantId: 'grant-1', revocationGrantId: 'rev-conflicting' },
        { grantId: 'grant-other', revocationGrantId: 'rev-1' },
        { grantId: 'grant-2', revocationGrantId: 'rev-2' },
      ],
    });

    expect(added).toBe(1);
    const persisted = await readPersistedSession(storage);
    expect(persisted?.revocations).toEqual([
      { grantId: 'grant-1', revocationGrantId: 'rev-1' },
      { grantId: 'grant-2', revocationGrantId: 'rev-2' },
    ]);
  });

  test('runs remote grant sync during active and legacy monitor polls while isolating failures', async () => {
    const clock = sinon.useFakeTimers();
    const agent = createMockAgent();
    const manager = createTestManager(agent);
    const getStatus = sinon.stub(manager, 'getConnectionStatus');
    const syncRemoteGrants = sinon.stub(manager, 'syncRemoteGrants').resolves({
      importedCount    : 0,
      addedModules     : [],
      addedRevocations : 0,
      syncScopeUpdated : false,
    });
    const onError = sinon.spy();
    const report = sinon.stub(console, 'error');

    try {
      getStatus.resolves({ state: 'active', connectSessionId: 'session-1' } as ConnectionStatus);
      let stop = manager.startConnectionMonitor({ intervalMs: 60_000, onError });
      await clock.tickAsync(0);
      expect(syncRemoteGrants.calledOnce).toBe(true);

      // Legacy sessions without connectSession metadata report state: 'none' but still sync remote grants.
      getStatus.resolves({ state: 'none' } as ConnectionStatus);
      await clock.tickAsync(60_000);
      expect(syncRemoteGrants.calledTwice).toBe(true);

      // Transient remote grant sync failures must not bubble to onError/console.error.
      syncRemoteGrants.rejects(new Error('transient remote DWN failure'));
      await clock.tickAsync(60_000);
      expect(onError.called).toBe(false);
      expect(report.called).toBe(false);
      stop();

      syncRemoteGrants.resetHistory();
      syncRemoteGrants.resolves({
        importedCount    : 0,
        addedModules     : [],
        addedRevocations : 0,
        syncScopeUpdated : false,
      });
      getStatus.resolves({ state: 'active', connectSessionId: 'session-1' } as ConnectionStatus);
      stop = manager.startConnectionMonitor({ intervalMs: 60_000, syncRemoteGrants: false });
      await clock.tickAsync(0);
      expect(syncRemoteGrants.called).toBe(false);
      stop();

      syncRemoteGrants.resetHistory();
      getStatus.resolves({
        state            : 'revoked',
        connectSessionId : 'session-1',
        connectedDid     : OWNER_DID,
        delegateDid      : DELEGATE_DID,
      });
      stop = manager.startConnectionMonitor({ intervalMs: 60_000 });
      await clock.tickAsync(0);
      expect(syncRemoteGrants.called).toBe(false);
      stop();
    } finally {
      clock.restore();
    }
  });
});
