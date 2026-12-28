import type { ConnectionStatus, SyncRemoteGrantsResult } from '../src/types.js';
import type { DwnDataEncodedRecordsWriteMessage, EnboxUserAgent, PermissionGrantEntry } from '@enbox/agent';
import type { DwnRpcRequest, DwnRpcResponse } from '@enbox/dwn-clients';

import sinon from 'sinon';

import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';

import { Convert } from '@enbox/common';
import { AgentSession, DwnPermissionGrant } from '@enbox/agent';
import { DwnInterfaceName, DwnMethodName, PermissionsModule, Time } from '@enbox/dwn-sdk-js';

import { createLocalDwnRpc } from '../../agent/tests/utils/local-dwn-rpc-shim.js';
import { DwnInterface } from '../../agent/src/types/dwn.js';
import { PlatformAgentTestHarness } from '../../agent/src/test-harness.js';
import { EnboxUserAgent as RealEnboxUserAgent } from '../../agent/src/enbox-user-agent.js';

import { AuthEventEmitter } from '../src/events.js';
import { AuthManager } from '../src/auth-manager.js';
import { FifoMutex } from '../src/fifo-mutex.js';
import { MemoryStorage } from '../src/storage/storage.js';
import { setStoredSession } from './helpers/session.js';
import { syncRemoteDelegateGrants } from '../src/connect/remote-grants.js';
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
    const permissionsFetchRevokedGrantIds = sinon.spy(async (): Promise<Set<string>> => new Set());
    const syncEnsureIdentityOptions = sinon.spy(async (): Promise<boolean> => true);

    const agent = createMockAgent({
      identityList: async () => [createMockIdentity({
        did      : { uri: DELEGATE_DID },
        metadata : { name: 'Delegate', tenant: 'did:dht:agent', connectedDid: OWNER_DID },
      })],
      processDwnRequest,
      dwnProcessRawMessage,
      permissionsFetchGrants,
      permissionsFetchRevokedGrantIds,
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
    expect(permissionsFetchGrants.firstCall.args[0]).toMatchObject({
      remote       : true,
      activeOnly   : true,
      checkRevoked : false,
    });
    expect(permissionsFetchRevokedGrantIds.calledOnce).toBe(true);
    expect(permissionsFetchRevokedGrantIds.firstCall.args[0]).toEqual({
      author         : DELEGATE_DID,
      target         : OWNER_DID,
      grantRecordIds : ['grant-places-write', 'grant-places-sync', 'revocation-places-write'],
      remote         : true,
    });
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

    // Second run is a clean idempotent no-op with zero revocation queries.
    const second = await manager.syncRemoteGrants();
    expect(second).toEqual({
      importedCount    : 0,
      addedModules     : [],
      addedRevocations : 0,
      syncScopeUpdated : false,
    });
    expect(permissionsFetchRevokedGrantIds.calledOnce).toBe(true);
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

  test('drops a revoked new primary grant along with its companion session-revocation grant', async () => {
    const activeGrant = createGrantEntry({
      id    : 'grant-active-notes',
      scope : { interface: 'Messages', method: 'Read', module: NOTES_MODULE },
    });
    const revokedPrimary = createGrantEntry({
      id    : 'grant-revoked-places',
      scope : { interface: 'Records', method: 'Write', module: PLACES_MODULE },
    });
    const companionRevocation = createGrantEntry({
      id    : 'revocation-for-revoked-places',
      scope : {
        interface : 'Records',
        method    : 'Write',
        module    : PermissionsModule.uri,
        contextId : 'grant-revoked-places',
      },
    });

    let currentLocalGrants: PermissionGrantEntry[] = [];
    const importedIds: string[] = [];
    const permissionsFetchRevokedGrantIds = sinon.spy(async (): Promise<Set<string>> => new Set(['grant-revoked-places']));

    const agent = createMockAgent({
      permissionsFetchGrants: async (params: any): Promise<PermissionGrantEntry[]> =>
        params.remote === true ? [activeGrant, revokedPrimary, companionRevocation] : currentLocalGrants,
      permissionsFetchRevokedGrantIds,
      processDwnRequest: async (params: any): Promise<any> => {
        if (params.messageType === 'RecordsWrite') {
          importedIds.push(params.rawMessage.recordId);
          currentLocalGrants = [...currentLocalGrants, activeGrant];
        }
        return { reply: { status: { code: 202, detail: 'Accepted' } } };
      },
    });

    const storage = new MemoryStorage();
    await setStoredSession(storage, OWNER_DID, DELEGATE_DID, []);

    const result = await syncRemoteDelegateGrants({
      userAgent    : agent,
      storage,
      connectedDid : OWNER_DID,
      delegateDid  : DELEGATE_DID,
      runCommit    : async <T>(operation: () => Promise<T>): Promise<T> => operation(),
    });

    expect(importedIds).toEqual(['grant-active-notes']);
    expect(result).toEqual({
      importedCount    : 1,
      addedModules     : [NOTES_MODULE],
      addedRevocations : 0,
      syncScopeUpdated : true,
    });
    expect((await readPersistedSession(storage))?.revocations).toEqual([]);
  });

  test('drops a revoked companion session-revocation grant while still importing its non-revoked primary grant', async () => {
    const primaryGrant = createGrantEntry({
      id    : 'grant-places-primary',
      scope : { interface: 'Messages', method: 'Read', module: PLACES_MODULE },
    });
    const revokedCompanion = createGrantEntry({
      id    : 'revocation-places-revoked',
      scope : {
        interface : 'Records',
        method    : 'Write',
        module    : PermissionsModule.uri,
        contextId : 'grant-places-primary',
      },
    });

    let currentLocalGrants: PermissionGrantEntry[] = [];
    const importedIds: string[] = [];
    const permissionsFetchRevokedGrantIds = sinon.spy(async (): Promise<Set<string>> => new Set(['revocation-places-revoked']));

    const agent = createMockAgent({
      permissionsFetchGrants: async (params: any): Promise<PermissionGrantEntry[]> =>
        params.remote === true ? [primaryGrant, revokedCompanion] : currentLocalGrants,
      permissionsFetchRevokedGrantIds,
      processDwnRequest: async (params: any): Promise<any> => {
        if (params.messageType === 'RecordsWrite') {
          importedIds.push(params.rawMessage.recordId);
          currentLocalGrants = [...currentLocalGrants, primaryGrant];
        }
        return { reply: { status: { code: 202, detail: 'Accepted' } } };
      },
    });

    const storage = new MemoryStorage();
    await setStoredSession(storage, OWNER_DID, DELEGATE_DID, []);

    const result = await syncRemoteDelegateGrants({
      userAgent    : agent,
      storage,
      connectedDid : OWNER_DID,
      delegateDid  : DELEGATE_DID,
      runCommit    : async <T>(operation: () => Promise<T>): Promise<T> => operation(),
    });

    expect(importedIds).toEqual(['grant-places-primary']);
    expect(result).toEqual({
      importedCount    : 1,
      addedModules     : [PLACES_MODULE],
      addedRevocations : 0,
      syncScopeUpdated : true,
    });
    expect((await readPersistedSession(storage))?.revocations).toEqual([]);
  });

  test('returns empty result without calling runCommit when all new candidates are revoked', async () => {
    const revokedPrimary = createGrantEntry({
      id    : 'grant-revoked-only',
      scope : { interface: 'Records', method: 'Write', module: PLACES_MODULE },
    });
    const companionRevocation = createGrantEntry({
      id    : 'revocation-for-revoked-only',
      scope : {
        interface : 'Records',
        method    : 'Write',
        module    : PermissionsModule.uri,
        contextId : 'grant-revoked-only',
      },
    });

    const permissionsFetchRevokedGrantIds = sinon.spy(async (): Promise<Set<string>> => new Set(['grant-revoked-only']));
    const runCommit = sinon.spy(async <T>(operation: () => Promise<T>): Promise<T> => operation());

    const agent = createMockAgent({
      permissionsFetchGrants: async (params: any): Promise<PermissionGrantEntry[]> =>
        params.remote === true ? [revokedPrimary, companionRevocation] : [],
      permissionsFetchRevokedGrantIds,
    });

    const result = await syncRemoteDelegateGrants({
      userAgent    : agent,
      storage      : new MemoryStorage(),
      connectedDid : OWNER_DID,
      delegateDid  : DELEGATE_DID,
      runCommit,
    });

    expect(permissionsFetchRevokedGrantIds.calledOnce).toBe(true);
    expect(permissionsFetchRevokedGrantIds.firstCall.args[0]).toEqual({
      author         : DELEGATE_DID,
      target         : OWNER_DID,
      grantRecordIds : ['grant-revoked-only', 'revocation-for-revoked-only'],
      remote         : true,
    });
    expect(result).toEqual({
      importedCount    : 0,
      addedModules     : [],
      addedRevocations : 0,
      syncScopeUpdated : false,
    });
    expect(runCommit.called).toBe(false);
  });

  test('drops a new companion revocation grant when its already-local target grant was revoked remotely', async () => {
    const existingLocalPrimary = createGrantEntry({
      id    : 'grant-local-primary',
      scope : { interface: 'Messages', method: 'Read', module: NOTES_MODULE },
    });
    const newCompanionRevocation = createGrantEntry({
      id    : 'revocation-for-local-primary',
      scope : {
        interface : 'Records',
        method    : 'Write',
        module    : PermissionsModule.uri,
        contextId : 'grant-local-primary',
      },
    });

    const permissionsFetchRevokedGrantIds = sinon.spy(async (): Promise<Set<string>> => new Set(['grant-local-primary']));
    const runCommit = sinon.spy(async <T>(operation: () => Promise<T>): Promise<T> => operation());
    const agent = createMockAgent({
      permissionsFetchGrants: async (params: any): Promise<PermissionGrantEntry[]> =>
        params.remote === true ? [existingLocalPrimary, newCompanionRevocation] : [existingLocalPrimary],
      permissionsFetchRevokedGrantIds,
    });

    const storage = new MemoryStorage();
    await setStoredSession(storage, OWNER_DID, DELEGATE_DID, []);

    const result = await syncRemoteDelegateGrants({
      userAgent    : agent,
      storage,
      connectedDid : OWNER_DID,
      delegateDid  : DELEGATE_DID,
      runCommit,
    });

    expect(permissionsFetchRevokedGrantIds.calledOnce).toBe(true);
    expect(permissionsFetchRevokedGrantIds.firstCall.args[0]).toEqual({
      author         : DELEGATE_DID,
      target         : OWNER_DID,
      grantRecordIds : ['revocation-for-local-primary', 'grant-local-primary'],
      remote         : true,
    });
    expect(result).toEqual({
      importedCount    : 0,
      addedModules     : [],
      addedRevocations : 0,
      syncScopeUpdated : false,
    });
    expect(runCommit.called).toBe(false);
    expect((await readPersistedSession(storage))?.revocations).toEqual([]);
  });

  test('drops an orphan companion revocation grant whose target is neither local nor a surviving primary candidate', async () => {
    const expiredPrimary = createGrantEntry({
      id          : 'grant-expired-primary',
      dateExpires : '2020-01-01T00:00:00.000000Z',
      scope       : { interface: 'Records', method: 'Write', module: PLACES_MODULE },
    });
    const orphanCompanion = createGrantEntry({
      id    : 'revocation-for-expired-primary',
      scope : {
        interface : 'Records',
        method    : 'Write',
        module    : PermissionsModule.uri,
        contextId : 'grant-expired-primary',
      },
    });

    const permissionsFetchRevokedGrantIds = sinon.spy(async (): Promise<Set<string>> => new Set());
    const runCommit = sinon.spy(async <T>(operation: () => Promise<T>): Promise<T> => operation());
    const agent = createMockAgent({
      permissionsFetchGrants: async (params: any): Promise<PermissionGrantEntry[]> =>
        params.remote === true ? [expiredPrimary, orphanCompanion] : [],
      permissionsFetchRevokedGrantIds,
    });

    const result = await syncRemoteDelegateGrants({
      userAgent    : agent,
      storage      : new MemoryStorage(),
      connectedDid : OWNER_DID,
      delegateDid  : DELEGATE_DID,
      runCommit,
    });

    expect(result).toEqual({
      importedCount    : 0,
      addedModules     : [],
      addedRevocations : 0,
      syncScopeUpdated : false,
    });
    expect(runCommit.called).toBe(false);
  });

  test('propagates fetchRevokedGrantIds errors without calling runCommit or starting AuthManager cooldown', async () => {
    const newGrant = createGrantEntry({
      id    : 'grant-places-retry',
      scope : { interface: 'Messages', method: 'Read', module: PLACES_MODULE },
    });

    const directRunCommit = sinon.spy(async <T>(operation: () => Promise<T>): Promise<T> => operation());
    const directAgent = createMockAgent({
      permissionsFetchGrants: async (params: any): Promise<PermissionGrantEntry[]> =>
        params.remote === true ? [newGrant] : [],
      permissionsFetchRevokedGrantIds: async (): Promise<Set<string>> => {
        throw new Error('remote revocation query failed');
      },
    });

    await expect(syncRemoteDelegateGrants({
      userAgent    : directAgent,
      storage      : new MemoryStorage(),
      connectedDid : OWNER_DID,
      delegateDid  : DELEGATE_DID,
      runCommit    : directRunCommit,
    })).rejects.toThrow('remote revocation query failed');
    expect(directRunCommit.called).toBe(false);

    // Through AuthManager.syncRemoteGrants(), a revocation-check failure must not start cooldown.
    const clock = sinon.useFakeTimers({ now: 1_000_000 });
    try {
      let revocationChecks = 0;
      let currentLocalGrants: PermissionGrantEntry[] = [];
      const processDwnRequest = sinon.spy(async (params: any): Promise<any> => {
        if (params.messageType === 'RecordsWrite') {
          currentLocalGrants = [...currentLocalGrants, newGrant];
        }
        return { reply: { status: { code: 202, detail: 'Accepted' } } };
      });
      const permissionsFetchRevokedGrantIds = sinon.spy(async (): Promise<Set<string>> => {
        revocationChecks++;
        if (revocationChecks === 1) {
          throw new Error('remote revocation query failed');
        }
        return new Set();
      });

      const manager = createTestManager(createMockAgent({
        permissionsFetchGrants: async (params: any): Promise<PermissionGrantEntry[]> =>
          params.remote === true ? [newGrant] : currentLocalGrants,
        permissionsFetchRevokedGrantIds,
        processDwnRequest,
      }));

      await expect(manager.syncRemoteGrants({ cooldownMs: 60_000 })).rejects.toThrow('remote revocation query failed');
      expect(processDwnRequest.called).toBe(false);

      // Immediate retry within the 60s window executes and succeeds because cooldown was not recorded.
      const retryResult = await manager.syncRemoteGrants({ cooldownMs: 60_000 });
      expect(permissionsFetchRevokedGrantIds.calledTwice).toBe(true);
      expect(retryResult).toEqual({
        importedCount    : 1,
        addedModules     : [PLACES_MODULE],
        addedRevocations : 0,
        syncScopeUpdated : true,
      });
    } finally {
      clock.restore();
    }
  });

  test('integrates syncRemoteDelegateGrants with real AgentPermissionsApi and DWN revocations', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'enbox-remote-grants-'));
    const harness = await PlatformAgentTestHarness.setup({
      agentClass       : RealEnboxUserAgent,
      agentStores      : 'memory',
      testDataLocation : directory,
    });

    try {
      await harness.createAgentDid({ publish: false });
      const agent = harness.agent;
      const owner = await harness.createIdentity({
        name        : 'Owner',
        publish     : false,
        testDwnUrls : ['http://localhost:9999'],
      });
      const delegate = await agent.identity.create({
        didMethod : 'jwk',
        metadata  : { name: 'Delegate', connectedDid: owner.did.uri },
      });

      const recordedRpcRequests: DwnRpcRequest[] = [];
      const rpc = createLocalDwnRpc(harness.dwn);
      const sendRpc = rpc.sendDwnRequest.bind(rpc);
      rpc.sendDwnRequest = async (request: DwnRpcRequest): Promise<DwnRpcResponse> => {
        recordedRpcRequests.push(request);
        return sendRpc(request);
      };
      agent.rpc = rpc;

      const ensureIdentityOptions = sinon.stub(agent.sync, 'ensureIdentityOptions').resolves(true);
      const storeGrantLocallyForDelegate = async (grantMessage: DwnDataEncodedRecordsWriteMessage): Promise<void> => {
        const { encodedData, ...rawMessage } = grantMessage;
        const { reply } = await agent.processDwnRequest({
          target      : delegate.did.uri,
          author      : delegate.did.uri,
          signAsOwner : true,
          messageType : DwnInterface.RecordsWrite,
          rawMessage,
          dataStream  : new Blob([Convert.base64Url(encodedData).toUint8Array() as BlobPart]),
        });
        expect(reply.status.code).toBe(202);
      };

      const expires = Time.createOffsetTimestamp({ seconds: 3600 });

      // Phase 1: steady state when the only remote grant is already stored locally -> 0 revocation queries.
      const localActiveGrant = await agent.permissions.createGrant({
        store       : true,
        author      : owner.did.uri,
        grantedTo   : delegate.did.uri,
        delegated   : true,
        dateExpires : expires,
        scope       : { interface: DwnInterfaceName.Messages, method: DwnMethodName.Read, module: NOTES_MODULE },
      });
      await storeGrantLocallyForDelegate(localActiveGrant.message);
      await agent.permissions.clear();

      const storage = new MemoryStorage();
      await setStoredSession(storage, owner.did.uri, delegate.did.uri, []);
      const steadyRunCommit = sinon.spy(async <T>(operation: () => Promise<T>): Promise<T> => operation());

      const steadyResult = await syncRemoteDelegateGrants({
        userAgent    : agent as unknown as EnboxUserAgent,
        storage,
        connectedDid : owner.did.uri,
        delegateDid  : delegate.did.uri,
        runCommit    : steadyRunCommit,
      });

      expect(steadyResult).toEqual({
        importedCount    : 0,
        addedModules     : [],
        addedRevocations : 0,
        syncScopeUpdated : false,
      });
      expect(steadyRunCommit.called).toBe(false);
      expect(recordedRpcRequests).toHaveLength(1);
      expect((recordedRpcRequests[0].message as any).descriptor.filter.modulePath).toBe(PermissionsModule.grantPath);

      // Phase 2: real batched fetchRevokedGrantIds() against PR #1993 revocations (recipient: grant.grantee).
      const activePlacesGrant = await agent.permissions.createGrant({
        store       : true,
        author      : owner.did.uri,
        grantedTo   : delegate.did.uri,
        delegated   : true,
        dateExpires : expires,
        scope       : { interface: DwnInterfaceName.Messages, method: DwnMethodName.Read, module: PLACES_MODULE },
      });
      const activePlacesCompanion = await agent.permissions.createGrant({
        store       : true,
        author      : owner.did.uri,
        grantedTo   : delegate.did.uri,
        delegated   : true,
        dateExpires : expires,
        scope       : {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Write,
          module    : PermissionsModule.uri,
          contextId : activePlacesGrant.grant.id,
        },
      });

      const revokedPlacesGrant = await agent.permissions.createGrant({
        store       : true,
        author      : owner.did.uri,
        grantedTo   : delegate.did.uri,
        delegated   : true,
        dateExpires : expires,
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: PLACES_MODULE },
      });
      const revokedPlacesCompanion = await agent.permissions.createGrant({
        store       : true,
        author      : owner.did.uri,
        grantedTo   : delegate.did.uri,
        delegated   : true,
        dateExpires : expires,
        scope       : {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Write,
          module    : PermissionsModule.uri,
          contextId : revokedPlacesGrant.grant.id,
        },
      });
      const primaryRevocation = await agent.permissions.createRevocation({
        store  : true,
        author : owner.did.uri,
        grant  : revokedPlacesGrant.grant,
      });
      expect(primaryRevocation.message.descriptor.recipient).toBe(delegate.did.uri);

      // Already-local grant revoked remotely, plus a newly discovered companion targeting it.
      const localRevokedGrant = await agent.permissions.createGrant({
        store       : true,
        author      : owner.did.uri,
        grantedTo   : delegate.did.uri,
        delegated   : true,
        dateExpires : expires,
        scope       : { interface: DwnInterfaceName.Records, method: DwnMethodName.Write, module: NOTES_MODULE },
      });
      await storeGrantLocallyForDelegate(localRevokedGrant.message);
      const localRevocation = await agent.permissions.createRevocation({
        store  : true,
        author : owner.did.uri,
        grant  : localRevokedGrant.grant,
      });
      expect(localRevocation.message.descriptor.recipient).toBe(delegate.did.uri);

      const companionForLocalRevoked = await agent.permissions.createGrant({
        store       : true,
        author      : owner.did.uri,
        grantedTo   : delegate.did.uri,
        delegated   : true,
        dateExpires : expires,
        scope       : {
          interface : DwnInterfaceName.Records,
          method    : DwnMethodName.Write,
          module    : PermissionsModule.uri,
          contextId : localRevokedGrant.grant.id,
        },
      });

      // Clear permission caches so revocation checks must hit the real DWN over RPC.
      await agent.permissions.clear();
      recordedRpcRequests.length = 0;

      const syncResult = await syncRemoteDelegateGrants({
        userAgent    : agent as unknown as EnboxUserAgent,
        storage,
        connectedDid : owner.did.uri,
        delegateDid  : delegate.did.uri,
        runCommit    : async <T>(operation: () => Promise<T>): Promise<T> => operation(),
      });

      expect(syncResult).toEqual({
        importedCount    : 2,
        addedModules     : [PLACES_MODULE],
        addedRevocations : 1,
        syncScopeUpdated : true,
      });
      expect((await readPersistedSession(storage))?.revocations).toEqual([{
        grantId           : activePlacesGrant.grant.id,
        revocationGrantId : activePlacesCompanion.grant.id,
      }]);

      const localAfter = await agent.permissions.fetchGrants({
        author  : delegate.did.uri,
        target  : delegate.did.uri,
        grantor : owner.did.uri,
        grantee : delegate.did.uri,
        remote  : false,
      });
      expect(localAfter.map(({ grant }): string => grant.id).sort()).toEqual([
        localActiveGrant.grant.id,
        localRevokedGrant.grant.id,
        activePlacesGrant.grant.id,
        activePlacesCompanion.grant.id,
      ].sort());

      const queryRequests = recordedRpcRequests.filter((req): boolean =>
        (req.message as any).descriptor.interface === DwnInterfaceName.Records &&
        (req.message as any).descriptor.method === DwnMethodName.Query
      );
      const readRequests = recordedRpcRequests.filter((req): boolean =>
        (req.message as any).descriptor.interface === DwnInterfaceName.Records &&
        (req.message as any).descriptor.method === DwnMethodName.Read
      );
      expect(readRequests).toHaveLength(0);
      expect(queryRequests).toHaveLength(2);

      const revocationQuery = queryRequests.find((req): boolean =>
        (req.message as any).descriptor.filter.modulePath === PermissionsModule.revocationPath
      );
      expect(revocationQuery).toBeDefined();
      expect([...((revocationQuery!.message as any).descriptor.filter.parentId as string[])].sort()).toEqual([
        activePlacesGrant.grant.id,
        activePlacesCompanion.grant.id,
        revokedPlacesGrant.grant.id,
        revokedPlacesCompanion.grant.id,
        companionForLocalRevoked.grant.id,
        localRevokedGrant.grant.id,
      ].sort());

      expect(ensureIdentityOptions.calledOnce).toBe(true);
      expect(ensureIdentityOptions.firstCall.args[0]).toEqual({
        did     : owner.did.uri,
        options : {
          delegateDid : delegate.did.uri,
          modules     : [NOTES_MODULE, PLACES_MODULE],
        },
      });
    } finally {
      await harness.closeStorage();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
