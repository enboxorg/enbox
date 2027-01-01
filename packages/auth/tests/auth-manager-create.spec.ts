/**
 * Tests for AuthManager.create() and walletConnect() — the two uncovered methods.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';

import sinon from 'sinon';

import { EnboxUserAgent } from '@enbox/agent';

import { AuthManager } from '../src/auth-manager.js';
import { MemoryStorage } from '../src/storage/storage.js';
import { STORAGE_KEYS } from '../src/types.js';
import { WalletConnect } from '../src/wallet-connect-client.js';
import { createLocalNodeServerInfo, LocalDwnRpcFixture } from './helpers/local-dwn-rpc.js';
import { createMockAgent, createMockIdentity } from './helpers/mock-agent.js';
import {
  persistLocalDwnEjectionRecord,
  persistLocalDwnPairingRecord,
  readLocalDwnEjectionRecord,
  readLocalDwnPairingRecord,
} from '../src/discovery.js';

function createInitClientResult(): any {
  return {
    delegatePortableDid : { uri: 'did:dht:delegate123' },
    connectedDid        : 'did:dht:connected456',
    delegateGrants      : [],
  };
}

let initClientStub: sinon.SinonStub;
let userAgentCreateStub: sinon.SinonStub;

function setupStubs(): void {
  initClientStub = sinon.stub(WalletConnect, 'initClient').resolves(createInitClientResult());
  userAgentCreateStub = sinon.stub(EnboxUserAgent, 'create').resolves(createMockAgent() as any);
}

function jsonResponse(body: unknown, status: number = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json' },
    status,
  });
}

describe('AuthManager.create()', () => {
  beforeEach((): void => {
    setupStubs();
  });

  afterEach((): void => {
    sinon.restore();
  });

  test('creates instance with default options', async () => {
    const agent = createMockAgent({ vaultIsInitialized: async () => false });
    userAgentCreateStub.onFirstCall().resolves(agent as any);

    const manager = await AuthManager.create({ storage: new MemoryStorage() });

    expect(manager).toBeInstanceOf(AuthManager);
    expect(manager.state).toBe('uninitialized');
    expect(manager.agent).toBe(agent);
    expect(manager.localDwnStatus).toEqual({ status: 'unavailable' });
  });

  test('creates instance with custom options', async () => {
    const storage = new MemoryStorage();
    const agent = createMockAgent({ vaultIsInitialized: async () => false });
    userAgentCreateStub.onFirstCall().resolves(agent as any);

    const manager = await AuthManager.create({
      storage,
      password            : 'secure-pass',
      sync                : '30s',
      dwnEndpoints        : ['https://dwn.example.com'],
      identitySyncModules : ['https://modules.example/notes'],
      dataPath            : '/custom/path',
    });

    expect(manager).toBeInstanceOf(AuthManager);
    expect(manager.state).toBe('uninitialized');
  });

  test('warns once when remote dwnEndpoints are configured without identitySyncModules', async () => {
    const warnStub = sinon.stub(console, 'warn');
    const agent = createMockAgent({ vaultIsInitialized: async () => false });
    userAgentCreateStub.resolves(agent as any);

    await AuthManager.create({
      storage      : new MemoryStorage(),
      dwnEndpoints : ['https://dev.dwn.enbox.id'],
    });

    expect(warnStub.callCount).toBe(1);
    expect(warnStub.firstCall.args[0]).toContain('identitySyncModules');
    expect(warnStub.firstCall.args[0]).toContain('createConnectionStore');

    // Empty array or empty roots also warns once.
    warnStub.resetHistory();
    await AuthManager.create({
      storage             : new MemoryStorage(),
      dwnEndpoints        : ['https://dev.dwn.enbox.id'],
      identitySyncModules : [] as any,
    });
    expect(warnStub.callCount).toBe(1);

    warnStub.resetHistory();
    await AuthManager.create({
      storage             : new MemoryStorage(),
      dwnEndpoints        : ['https://dev.dwn.enbox.id'],
      identitySyncModules : { roots: [] as any },
    });
    expect(warnStub.callCount).toBe(1);

    // Silent when identitySyncModules is provided, sync is off, connectHandler is used, or no dwnEndpoints are set.
    warnStub.resetHistory();
    await AuthManager.create({
      storage             : new MemoryStorage(),
      dwnEndpoints        : ['https://dev.dwn.enbox.id'],
      identitySyncModules : ['https://modules.example/notes'],
    });
    await AuthManager.create({
      storage             : new MemoryStorage(),
      dwnEndpoints        : ['https://dev.dwn.enbox.id'],
      identitySyncModules : 'all',
    });
    await AuthManager.create({
      storage             : new MemoryStorage(),
      dwnEndpoints        : ['https://dev.dwn.enbox.id'],
      identitySyncModules : { roots: ['https://modules.example/notes'] },
    });
    await AuthManager.create({
      storage      : new MemoryStorage(),
      dwnEndpoints : ['https://dev.dwn.enbox.id'],
      sync         : 'off',
    });
    await AuthManager.create({
      storage        : new MemoryStorage(),
      dwnEndpoints   : ['https://dev.dwn.enbox.id'],
      connectHandler : { requestAccess: async () => undefined },
    });
    await AuthManager.create({
      storage: new MemoryStorage(),
    });
    expect(warnStub.callCount).toBe(0);
  });

  test('detects locked vault state', async () => {
    const agent = createMockAgent({
      vaultIsInitialized : async () => true,
      vaultIsLocked      : () => true,
    });
    userAgentCreateStub.onFirstCall().resolves(agent as any);

    const manager = await AuthManager.create({ storage: new MemoryStorage() });

    expect(manager.state).toBe('locked');
  });

  test('detects unlocked vault state', async () => {
    const agent = createMockAgent({
      vaultIsInitialized : async () => true,
      vaultIsLocked      : () => false,
    });
    userAgentCreateStub.onFirstCall().resolves(agent as any);

    const manager = await AuthManager.create({ storage: new MemoryStorage() });

    expect(manager.state).toBe('unlocked');
  });

  for (const locked of [false, true]) {
    test(`erases plaintext credentials at startup for an existing ${locked ? 'locked' : 'unlocked'} vault`, async (): Promise<void> => {
      const storage = new MemoryStorage();
      await storage.set(STORAGE_KEYS.REGISTRATION_TOKENS, 'old plaintext bearer credentials');
      const read = sinon.spy(storage, 'get');
      const agent = createMockAgent({ vaultIsLocked: (): boolean => locked });
      const encrypted = new Uint8Array([1, 2, 3]);
      await agent.secrets.put(STORAGE_KEYS.REGISTRATION_TOKENS, encrypted);
      const secretRead = sinon.spy(agent.secrets, 'get');
      const secretWrite = sinon.spy(agent.secrets, 'put');
      const secretDelete = sinon.spy(agent.secrets, 'delete');
      const network = sinon.spy(agent.rpc, 'getServerInfo');

      const manager = await AuthManager.create({ agent, storage });

      expect(manager.state).toBe(locked ? 'locked' : 'unlocked');
      expect(read.calledWith(STORAGE_KEYS.REGISTRATION_TOKENS)).toBe(false);
      expect(await storage.get(STORAGE_KEYS.REGISTRATION_TOKENS)).toBeNull();
      expect(network.called).toBe(false);
      expect(secretRead.called || secretWrite.called || secretDelete.called).toBe(false);
      expect(await agent.secrets.get(STORAGE_KEYS.REGISTRATION_TOKENS)).toEqual(encrypted);
    });
  }

  test('starts normally when old plaintext credential erasure fails', async (): Promise<void> => {
    const storage = new MemoryStorage();
    const remove = sinon.stub(storage, 'remove').rejects(new Error('storage unavailable'));
    const agent = createMockAgent({ vaultIsLocked: (): boolean => true });

    const manager = await AuthManager.create({ agent, storage });

    expect(manager.state).toBe('locked');
    expect(remove.calledOnceWithExactly(STORAGE_KEYS.REGISTRATION_TOKENS)).toBe(true);
  });

  test('passes dataPath to EnboxUserAgent.create', async () => {
    let capturedOptions: any;
    userAgentCreateStub.onFirstCall().callsFake((...args: any[]): any => {
      capturedOptions = args[0];
      return Promise.resolve(createMockAgent());
    });

    await AuthManager.create({ dataPath: '/my/data', storage: new MemoryStorage() });

    expect(capturedOptions.dataPath).toBe('/my/data');
  });

  test('uses pre-built agent when provided', async () => {
    const customAgent = createMockAgent({ vaultIsInitialized: async () => false });
    const callsBefore = userAgentCreateStub.callCount;

    const manager = await AuthManager.create({
      agent   : customAgent as any,
      storage : new MemoryStorage(),
    });

    // EnboxUserAgent.create() should NOT have been called.
    expect(userAgentCreateStub.callCount).toBe(callsBefore);
    expect(manager.agent).toBe(customAgent);
    expect(manager.state).toBe('uninitialized');
  });

  test('rejects DID DHT network configuration with a pre-built agent', async () => {
    const customAgent = createMockAgent({ vaultIsInitialized: async () => false });

    await expect(AuthManager.create({
      agent         : customAgent as any,
      didDhtNetwork : { gatewayUri: 'http://127.0.0.1:7527', allowPrivateGatewayUri: true },
      storage       : new MemoryStorage(),
    })).rejects.toThrow('didDhtNetwork cannot be combined with a pre-built agent');
  });

  test('agent option ignores dataPath, agentVault, and localDwnStrategy', async () => {
    const customAgent = createMockAgent({ vaultIsInitialized: async () => true, vaultIsLocked: () => false });
    const callsBefore = userAgentCreateStub.callCount;

    const manager = await AuthManager.create({
      agent            : customAgent as any,
      dataPath         : '/should/be/ignored',
      agentVault       : { fake: 'vault' } as any,
      localDwnStrategy : 'prefer' as any,
      storage          : new MemoryStorage(),
    });

    // EnboxUserAgent.create() should NOT have been called.
    expect(userAgentCreateStub.callCount).toBe(callsBefore);
    expect(manager.agent).toBe(customAgent);
    expect(manager.state).toBe('unlocked');
  });

  test('passes agentVault to EnboxUserAgent.create', async () => {
    let capturedOptions: any;
    userAgentCreateStub.onFirstCall().callsFake((...args: any[]): any => {
      capturedOptions = args[0];
      return Promise.resolve(createMockAgent());
    });

    const fakeVault = { fake: 'vault' } as any;
    await AuthManager.create({ agentVault: fakeVault, storage: new MemoryStorage() });

    expect(capturedOptions.agentVault).toBe(fakeVault);
  });

  test('passes localDwnStrategy to EnboxUserAgent.create', async () => {
    let capturedOptions: any;
    userAgentCreateStub.onFirstCall().callsFake((...args: any[]): any => {
      capturedOptions = args[0];
      return Promise.resolve(createMockAgent());
    });

    await AuthManager.create({ localDwnStrategy: 'prefer' as any, storage: new MemoryStorage() });

    expect(capturedOptions.localDwnStrategy).toBe('prefer');
  });

  test('passes all agent creation options together', async () => {
    let capturedOptions: any;
    userAgentCreateStub.onFirstCall().callsFake((...args: any[]): any => {
      capturedOptions = args[0];
      return Promise.resolve(createMockAgent());
    });

    const fakeVault = { fake: 'vault' } as any;
    const didDhtNetwork = {
      gatewayUri             : 'http://127.0.0.1:7527',
      allowPrivateGatewayUri : true,
    };
    await AuthManager.create({
      dataPath         : '/custom/path',
      agentVault       : fakeVault,
      didDhtNetwork,
      localDwnStrategy : 'only' as any,
      storage          : new MemoryStorage(),
    });

    expect(capturedOptions.dataPath).toBe('/custom/path');
    expect(capturedOptions.agentVault).toBe(fakeVault);
    expect(capturedOptions.didDhtNetwork).toBe(didDhtNetwork);
    expect(capturedOptions.localDwnStrategy).toBe('only');
  });

  test('does not create remote-mode agent from a stored pairing before eject', async () => {
    const storage = new MemoryStorage();
    await persistLocalDwnPairingRecord(storage, {
      createdAt    : 123,
      endpoint     : 'http://127.0.0.1:55500',
      pairedOrigin : 'https://app.example',
      token        : 'paired-token',
    });

    sinon.stub(globalThis, 'fetch').callsFake(async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const href = url.toString();
      if (href.endsWith('/info')) {
        return jsonResponse(createLocalNodeServerInfo());
      }

      expect((init?.headers as Record<string, string>).authorization).toBe('Bearer paired-token');
      return jsonResponse({ localNode: true, paired: true });
    });

    let capturedOptions: any;
    userAgentCreateStub.onFirstCall().callsFake((...args: any[]): any => {
      capturedOptions = args[0];
      return Promise.resolve(createMockAgent());
    });

    const manager = await AuthManager.create({ storage });

    expect(capturedOptions.localDwnEndpoint).toBeUndefined();
    expect(capturedOptions.rpcClient).toBeUndefined();
    expect(manager.localDwnEndpoint).toBeUndefined();
    expect(manager.localDwnStatus).toEqual({
      endpoint     : 'http://127.0.0.1:55500',
      pairedOrigin : 'https://app.example',
      status       : 'paired',
    });
  });

  test('creates remote-mode agent with a stored local-node pairing after eject', async () => {
    const storage = new MemoryStorage();
    await persistLocalDwnPairingRecord(storage, {
      createdAt    : 123,
      endpoint     : 'http://127.0.0.1:55500',
      pairedOrigin : 'https://app.example',
      token        : 'paired-token',
    });
    await persistLocalDwnEjectionRecord(storage, {
      completedAt : 456,
      endpoint    : 'http://127.0.0.1:55500',
    });

    sinon.stub(globalThis, 'fetch').callsFake(async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const href = url.toString();
      if (href.endsWith('/info')) {
        return jsonResponse(createLocalNodeServerInfo());
      }

      expect((init?.headers as Record<string, string>).authorization).toBe('Bearer paired-token');
      return jsonResponse({ localNode: true, paired: true });
    });

    let capturedOptions: any;
    userAgentCreateStub.onFirstCall().callsFake((...args: any[]): any => {
      capturedOptions = args[0];
      return Promise.resolve(createMockAgent());
    });

    const manager = await AuthManager.create({ storage });

    expect(capturedOptions.localDwnEndpoint).toBe('http://127.0.0.1:55500');
    expect(capturedOptions.rpcClient).toBeDefined();
    expect(manager.localDwnEndpoint).toBe('http://127.0.0.1:55500');
    expect(manager.localDwnStatus).toEqual({
      endpoint     : 'http://127.0.0.1:55500',
      pairedOrigin : 'https://app.example',
      status       : 'paired',
    });
  });

  test('falls back to an in-process agent without discarding an unavailable pairing', async () => {
    const storage = new MemoryStorage();
    const pairing = {
      createdAt    : 123,
      endpoint     : 'http://127.0.0.1:55500',
      pairedOrigin : 'https://app.example',
      token        : 'paired-token',
    };
    await persistLocalDwnPairingRecord(storage, pairing);
    await persistLocalDwnEjectionRecord(storage, {
      completedAt : 456,
      endpoint    : pairing.endpoint,
    });

    const fetchStub = sinon.stub(globalThis, 'fetch').rejects(new Error('connection refused'));
    let capturedOptions: any;
    userAgentCreateStub.onFirstCall().callsFake((...args: any[]): any => {
      capturedOptions = args[0];
      return Promise.resolve(createMockAgent());
    });

    const manager = await AuthManager.create({ storage });

    expect(capturedOptions.localDwnEndpoint).toBeUndefined();
    expect(capturedOptions.rpcClient).toBeUndefined();
    expect(manager.localDwnStatus).toEqual({ status: 'unavailable' });
    expect(await readLocalDwnPairingRecord(storage)).toEqual(pairing);
    expect(await readLocalDwnEjectionRecord(storage)).toBeUndefined();

    fetchStub.callsFake(async (url: string | URL | Request): Promise<Response> => {
      return url.toString().endsWith('/info')
        ? jsonResponse(createLocalNodeServerInfo())
        : jsonResponse({ localNode: true, paired: true });
    });
    userAgentCreateStub.onSecondCall().resolves(createMockAgent() as any);

    const restoredManager = await AuthManager.create({ storage });
    expect(restoredManager.localDwnStatus).toEqual({
      endpoint     : pairing.endpoint,
      pairedOrigin : pairing.pairedOrigin,
      status       : 'paired',
    });
    expect(restoredManager.localDwnEndpoint).toBeUndefined();
  });

  test('enableLocalNode pairs and emits local-dwn-available', async () => {
    const storage = new MemoryStorage();
    userAgentCreateStub.onFirstCall().resolves(createMockAgent() as any);
    let pollCount = 0;

    sinon.stub(globalThis, 'fetch').callsFake(async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const href = url.toString();
      if (href.endsWith('/info')) {
        return jsonResponse(createLocalNodeServerInfo());
      }

      if (href.endsWith('/local/pair') && init?.method === 'POST') {
        return jsonResponse({ requestId: 'request-1', status: 'pending' });
      }

      pollCount++;
      return pollCount === 1
        ? jsonResponse({ origin: 'https://app.example', status: 'pending' })
        : jsonResponse({ origin: 'https://app.example', status: 'approved', token: 'new-token' });
    });

    const manager = await AuthManager.create({ storage });
    const events: any[] = [];
    manager.on('local-dwn-available', (event) => { events.push(event); });

    const result = await manager.enableLocalNode({
      endpoint       : 'http://127.0.0.1:55500',
      origin         : 'https://app.example',
      pollIntervalMs : 0,
      timeoutMs      : 100,
    });

    expect(result.status).toBe('paired');
    expect(events).toEqual([{ endpoint: 'http://127.0.0.1:55500', paired: true }]);
    expect(manager.localDwnEndpoint).toBeUndefined();
    expect(manager.localDwnStatus).toEqual({
      endpoint     : 'http://127.0.0.1:55500',
      pairedOrigin : 'https://app.example',
      status       : 'paired',
    });
  });

  test('probeLocalNode returns unsupported when fetch is unavailable', async () => {
    const manager = await AuthManager.create({ storage: new MemoryStorage() });

    await withoutGlobalFetch(async (): Promise<void> => {
      expect(await manager.probeLocalNode()).toEqual({ reason: 'no-fetch', status: 'unsupported' });
    });
  });

  test('enableLocalNode emits unavailable when endpoint is not a local node', async () => {
    const storage = new MemoryStorage();
    userAgentCreateStub.onFirstCall().resolves(createMockAgent() as any);
    sinon.stub(globalThis, 'fetch').resolves(jsonResponse({ ...createLocalNodeServerInfo(), localNode: false }));

    const manager = await AuthManager.create({ storage });
    const unavailableEvents: any[] = [];
    manager.on('local-dwn-unavailable', (event) => { unavailableEvents.push(event); });

    const result = await manager.enableLocalNode({ endpoint: 'http://127.0.0.1:55500' });

    expect(result).toEqual({ status: 'not-found' });
    expect(unavailableEvents).toEqual([{}]);
    expect(manager.localDwnStatus).toEqual({ status: 'unavailable' });
  });

  test('enableLocalNode updates remote-mode agent RPC client and cached endpoint', async () => {
    const storage = new MemoryStorage();
    const endpointCalls: string[] = [];
    const agent = createMockAgent({
      dwnIsRemoteMode              : true,
      dwnSetCachedLocalDwnEndpoint : async (endpoint): Promise<boolean> => {
        endpointCalls.push(endpoint);
        return true;
      },
    });
    const originalRpc = (agent as any).rpc;
    userAgentCreateStub.onFirstCall().resolves(agent as any);
    let pollCount = 0;

    sinon.stub(globalThis, 'fetch').callsFake(async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const href = url.toString();
      if (href.endsWith('/info')) {
        return jsonResponse(createLocalNodeServerInfo());
      }

      if (href.endsWith('/local/pair') && init?.method === 'POST') {
        return jsonResponse({ requestId: 'request-1', status: 'pending' });
      }

      pollCount++;
      return pollCount === 1
        ? jsonResponse({ origin: 'https://app.example', status: 'pending' })
        : jsonResponse({ origin: 'https://app.example', status: 'approved', token: 'remote-token' });
    });

    const manager = await AuthManager.create({ storage });
    const result = await manager.enableLocalNode({
      endpoint       : 'http://127.0.0.1:55500',
      origin         : 'https://app.example',
      pollIntervalMs : 0,
      timeoutMs      : 100,
    });

    expect(result.status).toBe('paired');
    expect(manager.localDwnEndpoint).toBe('http://127.0.0.1:55500');
    expect(endpointCalls).toEqual(['http://127.0.0.1:55500']);
    expect((agent as any).rpc).not.toBe(originalRpc);
    expect(manager.localDwnStatus).toEqual({
      endpoint     : 'http://127.0.0.1:55500',
      pairedOrigin : 'https://app.example',
      status       : 'paired',
    });
  });

  test('ejectToLocalNode drains paired endpoint and marks the next session for remote mode', async () => {
    const storage = new MemoryStorage();
    await persistLocalDwnPairingRecord(storage, {
      createdAt    : 123,
      endpoint     : 'http://127.0.0.1:55500',
      pairedOrigin : 'https://app.example',
      token        : 'paired-token',
    });

    const rpcAuthorizationHeaders: Array<string | undefined> = [];
    sinon.stub(globalThis, 'fetch').callsFake(async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const href = url.toString();
      if (href.endsWith('/info')) {
        return jsonResponse(createLocalNodeServerInfo());
      }

      const authorization = (init?.headers as Record<string, string>).authorization;
      if (href.endsWith('/local/status')) {
        expect(authorization).toBe('Bearer paired-token');
        return jsonResponse({ localNode: true, paired: true });
      }

      rpcAuthorizationHeaders.push(authorization);
      return jsonResponse({
        id      : 'test',
        jsonrpc : '2.0',
        result  : { result: { kind: 'Applied' } },
      });
    });

    const drainCalls: string[] = [];
    const fallbackCalls: string[] = [];
    const agent = createMockAgent();
    const originalRpc = agent.rpc;
    originalRpc.sendDwnRequest = async (request): Promise<any> => {
      fallbackCalls.push(request.dwnUrl);
      return { status: { code: 200, detail: 'Custom transport' } };
    };
    agent.sync.drainTo = async (endpoint): Promise<any> => {
      drainCalls.push(endpoint);
      await agent.rpc.applyReplicatedMessage({
        dwnUrl    : endpoint,
        message   : { descriptor: {} } as any,
        targetDid : 'did:dht:alice',
      });
      await agent.rpc.sendDwnRequest({
        dwnUrl    : 'custom://remote.example',
        message   : { descriptor: {} } as any,
        targetDid : 'did:dht:alice',
      });

      return {
        completed : true,
        endpoint,
        targets   : [{
          completed      : true,
          converged      : true,
          remoteEndpoint : endpoint,
          tenantDid      : 'did:dht:alice',
        }],
      };
    };
    userAgentCreateStub.onFirstCall().resolves(agent as any);

    const manager = await AuthManager.create({ storage });
    const result = await manager.ejectToLocalNode();

    expect(result.status).toBe('completed');
    expect(result.nextSessionRemoteMode).toBe(true);
    expect(drainCalls).toEqual(['http://127.0.0.1:55500']);
    expect(rpcAuthorizationHeaders).toEqual(['Bearer paired-token']);
    expect(fallbackCalls).toEqual(['custom://remote.example']);
    expect(agent.rpc).not.toBe(originalRpc);
    expect(manager.localDwnEndpoint).toBeUndefined();
    expect(await readLocalDwnEjectionRecord(storage)).toEqual({
      completedAt : expect.any(Number),
      endpoint    : 'http://127.0.0.1:55500',
    });

    let capturedOptions: any;
    userAgentCreateStub.onSecondCall().callsFake((...args: any[]): any => {
      capturedOptions = args[0];
      return Promise.resolve(createMockAgent());
    });

    const nextManager = await AuthManager.create({ storage });

    expect(capturedOptions.localDwnEndpoint).toBe('http://127.0.0.1:55500');
    expect(capturedOptions.rpcClient).toBeDefined();
    expect(nextManager.localDwnEndpoint).toBe('http://127.0.0.1:55500');
  });

  test('ejectToLocalNode does not persist remote-mode marker when drain is incomplete', async () => {
    const storage = new MemoryStorage();
    await persistLocalDwnPairingRecord(storage, {
      createdAt    : 123,
      endpoint     : 'http://127.0.0.1:55500',
      pairedOrigin : 'https://app.example',
      token        : 'paired-token',
    });

    sinon.stub(globalThis, 'fetch').callsFake(async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const href = url.toString();
      if (href.endsWith('/info')) {
        return jsonResponse(createLocalNodeServerInfo());
      }

      expect((init?.headers as Record<string, string>).authorization).toBe('Bearer paired-token');
      return jsonResponse({ localNode: true, paired: true });
    });

    const agent = createMockAgent({
      syncDrainTo: async (endpoint): Promise<any> => ({
        completed : false,
        endpoint,
        targets   : [{
          completed      : false,
          converged      : false,
          error          : 'push failed',
          remoteEndpoint : endpoint,
          tenantDid      : 'did:dht:alice',
        }],
      }),
    });
    userAgentCreateStub.onFirstCall().resolves(agent as any);

    const manager = await AuthManager.create({ storage });
    const result = await manager.ejectToLocalNode();

    expect(result.status).toBe('incomplete');
    expect(result.nextSessionRemoteMode).toBe(false);
    expect(await readLocalDwnEjectionRecord(storage)).toBeUndefined();

    let capturedOptions: any;
    userAgentCreateStub.onSecondCall().callsFake((...args: any[]): any => {
      capturedOptions = args[0];
      return Promise.resolve(createMockAgent());
    });

    const nextManager = await AuthManager.create({ storage });

    expect(capturedOptions.localDwnEndpoint).toBeUndefined();
    expect(capturedOptions.rpcClient).toBeUndefined();
    expect(nextManager.localDwnEndpoint).toBeUndefined();
  });

  test('ejectToLocalNode returns unavailable and clears stale marker without a pairing', async () => {
    const storage = new MemoryStorage();
    await persistLocalDwnEjectionRecord(storage, {
      completedAt : 456,
      endpoint    : 'http://127.0.0.1:55500',
    });

    userAgentCreateStub.onFirstCall().resolves(createMockAgent() as any);

    const manager = await AuthManager.create({ storage });
    const events: any[] = [];
    manager.on('local-dwn-unavailable', (event): void => {
      events.push(event);
    });

    const result = await manager.ejectToLocalNode();

    expect(result).toEqual({
      nextSessionRemoteMode : false,
      reason                : 'not-paired',
      status                : 'unavailable',
    });
    expect(events).toEqual([{}]);
    expect(await readLocalDwnEjectionRecord(storage)).toBeUndefined();
  });

  test('ejectToLocalNode rejects remote-mode agents before draining', async () => {
    const storage = new MemoryStorage();
    await persistLocalDwnPairingRecord(storage, {
      createdAt    : 123,
      endpoint     : 'http://127.0.0.1:55500',
      pairedOrigin : 'https://app.example',
      token        : 'paired-token',
    });

    sinon.stub(globalThis, 'fetch').callsFake(async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const href = url.toString();
      if (href.endsWith('/info')) {
        return jsonResponse(createLocalNodeServerInfo());
      }

      expect((init?.headers as Record<string, string>).authorization).toBe('Bearer paired-token');
      return jsonResponse({ localNode: true, paired: true });
    });

    let drainCalls = 0;
    userAgentCreateStub.onFirstCall().resolves(createMockAgent({
      dwnIsRemoteMode : true,
      syncDrainTo     : async (): Promise<any> => {
        drainCalls += 1;
        return { completed: true, endpoint: 'http://127.0.0.1:55500', targets: [] };
      },
    }) as any);

    const manager = await AuthManager.create({ storage });

    await expect(manager.ejectToLocalNode()).rejects.toThrow(
      '[@enbox/auth] Local node eject requires an in-process DWN. The current agent is already in remote mode.'
    );
    expect(drainCalls).toBe(0);
  });

  test('enableLocalNode wraps setter-only custom RPC so switching local nodes never leaks stale tokens', async () => {
    const pairedOrigin = 'https://app.example';
    const pairingA = { endpoint: 'http://127.0.0.1:55500', token: 'token-a', pairedOrigin, createdAt: 123 };
    const pairingB = { ...pairingA, endpoint: 'http://127.0.0.1:55501', token: 'token-b' };
    const fixture = new LocalDwnRpcFixture([pairingA, pairingB]);
    const agent = createMockAgent();
    agent.rpc = fixture.rpc;
    userAgentCreateStub.resolves(agent as any);
    sinon.stub(globalThis, 'fetch').callsFake(fixture.fetch);

    const manager = await AuthManager.create({ storage: new MemoryStorage() });
    const options = { origin: pairedOrigin, pollIntervalMs: 0, timeoutMs: 100 };
    expect((await manager.enableLocalNode({ ...options, endpoint: pairingA.endpoint })).status).toBe('paired');
    const wrappedRpc = agent.rpc;
    expect(wrappedRpc).not.toBe(fixture.rpc);
    expect(fixture.tokens.size).toBe(0);
    expect((await manager.enableLocalNode({ ...options, endpoint: pairingB.endpoint })).status).toBe('paired');
    expect(agent.rpc).toBe(wrappedRpc);
    await fixture.checkRoute(agent.rpc, pairingA.endpoint);
    await fixture.checkRoute(agent.rpc, pairingB.endpoint, pairingB.token);
  });
});

describe('AuthManager.walletConnect()', () => {
  beforeEach((): void => {
    setupStubs();
  });

  afterEach((): void => {
    sinon.restore();
  });

  test('initializes agent on first launch', async () => {
    const initCalls: any[] = [];
    const startCalls: any[] = [];
    const identity = createMockIdentity({
      did      : { uri: 'did:dht:delegate123' },
      metadata : { name: 'Default', tenant: 'did:dht:testagent', connectedDid: 'did:dht:connected456' },
    });

    const agent = createMockAgent({
      firstLaunch    : async () => true,
      initialize     : async (params) => { initCalls.push(params); return 'phrase'; },
      start          : async (params) => { startCalls.push(params); },
      identityImport : async () => identity,
    });
    userAgentCreateStub.onFirstCall().resolves(agent as any);

    initClientStub.onFirstCall().resolves(createInitClientResult());

    const manager = await AuthManager.create({ storage: new MemoryStorage() });
    const session = await manager.walletConnect({
      displayName         : 'Test App',
      connectServerUrl    : 'https://relay.example.com',
      permissionRequests  : [],
      onWalletUriReady    : () => {},
      onVerificationReady : () => {},
    });

    expect(initCalls).toHaveLength(1);
    expect(initCalls[0].password).toBe('insecure-static-phrase');
    expect(startCalls).toHaveLength(1);
    expect(session.did).toBe('did:dht:connected456');
    expect(manager.state).toBe('connected');
    expect(manager.session).toBe(session);
  });

  test('skips initialize when not first launch', async () => {
    const initCalls: any[] = [];
    const identity = createMockIdentity({
      did      : { uri: 'did:dht:delegate123' },
      metadata : { name: 'Default', tenant: 'did:dht:testagent', connectedDid: 'did:dht:connected456' },
    });

    const agent = createMockAgent({
      firstLaunch    : async () => false,
      initialize     : async (params) => { initCalls.push(params); return 'phrase'; },
      identityImport : async () => identity,
    });
    userAgentCreateStub.onFirstCall().resolves(agent as any);

    initClientStub.onFirstCall().resolves(createInitClientResult());

    const manager = await AuthManager.create({ storage: new MemoryStorage() });
    await manager.walletConnect({
      displayName         : 'Test App',
      connectServerUrl    : 'https://relay.example.com',
      permissionRequests  : [],
      onWalletUriReady    : () => {},
      onVerificationReady : () => {},
    });

    expect(initCalls).toHaveLength(0);
  });

  test('uses manager default password for agent init', async () => {
    const initCalls: any[] = [];
    const identity = createMockIdentity({
      did      : { uri: 'did:dht:delegate123' },
      metadata : { name: 'Default', tenant: 'did:dht:testagent', connectedDid: 'did:dht:connected456' },
    });

    const agent = createMockAgent({
      firstLaunch    : async () => true,
      initialize     : async (params) => { initCalls.push(params); return 'phrase'; },
      identityImport : async () => identity,
    });
    userAgentCreateStub.onFirstCall().resolves(agent as any);

    initClientStub.onFirstCall().resolves(createInitClientResult());

    const manager = await AuthManager.create({ password: 'my-password', storage: new MemoryStorage() });
    await manager.walletConnect({
      displayName         : 'Test App',
      connectServerUrl    : 'https://relay.example.com',
      permissionRequests  : [],
      onWalletUriReady    : () => {},
      onVerificationReady : () => {},
    });

    expect(initCalls[0].password).toBe('my-password');
  });

  test('emits vault-unlocked event', async () => {
    const events: string[] = [];
    const identity = createMockIdentity({
      did      : { uri: 'did:dht:delegate123' },
      metadata : { name: 'Default', tenant: 'did:dht:testagent', connectedDid: 'did:dht:connected456' },
    });

    const agent = createMockAgent({
      firstLaunch    : async () => false,
      identityImport : async () => identity,
    });
    userAgentCreateStub.onFirstCall().resolves(agent as any);

    initClientStub.onFirstCall().resolves(createInitClientResult());

    const manager = await AuthManager.create({ storage: new MemoryStorage() });
    manager.on('vault-unlocked', () => { events.push('vault-unlocked'); });

    await manager.walletConnect({
      displayName         : 'Test App',
      connectServerUrl    : 'https://relay.example.com',
      permissionRequests  : [],
      onWalletUriReady    : () => {},
      onVerificationReady : () => {},
    });

    expect(events).toContain('vault-unlocked');
  });

  test('concurrency guard prevents parallel walletConnect', async () => {
    const identity = createMockIdentity({
      did      : { uri: 'did:dht:delegate123' },
      metadata : { name: 'Default', tenant: 'did:dht:testagent', connectedDid: 'did:dht:connected456' },
    });

    const agent = createMockAgent({
      firstLaunch    : async () => false,
      start          : async () => { await new Promise((r) => setTimeout(r, 50)); },
      identityImport : async () => identity,
    });
    userAgentCreateStub.onFirstCall().resolves(agent as any);

    initClientStub.onFirstCall().resolves(createInitClientResult());

    const manager = await AuthManager.create({ storage: new MemoryStorage() });

    const first = manager.walletConnect({
      displayName         : 'Test App',
      connectServerUrl    : 'https://relay.example.com',
      permissionRequests  : [],
      onWalletUriReady    : () => {},
      onVerificationReady : () => {},
    });

    await expect(
      manager.walletConnect({
        displayName         : 'Test App 2',
        connectServerUrl    : 'https://relay.example.com',
        permissionRequests  : [],
        onWalletUriReady    : () => {},
        onVerificationReady : () => {},
      })
    ).rejects.toThrow('A connection attempt is already in progress');

    await first;
  });

  test('resets isConnecting on walletConnect failure', async () => {
    const agent = createMockAgent({
      firstLaunch : async () => false,
      start       : async () => { throw new Error('start failed'); },
    });
    userAgentCreateStub.onFirstCall().resolves(agent as any);

    const manager = await AuthManager.create({ storage: new MemoryStorage() });

    try {
      await manager.walletConnect({
        displayName         : 'Test App',
        connectServerUrl    : 'https://relay.example.com',
        permissionRequests  : [],
        onWalletUriReady    : () => {},
        onVerificationReady : () => {},
      });
    } catch { /* expected */ }

    expect(manager.isConnecting).toBe(false);
  });

  test('passes defaultSync to walletConnect flow', async () => {
    const syncCalls: any[] = [];
    const identity = createMockIdentity({
      did      : { uri: 'did:dht:delegate123' },
      metadata : { name: 'Default', tenant: 'did:dht:testagent', connectedDid: 'did:dht:connected456' },
    });

    const agent = createMockAgent({
      firstLaunch    : async () => false,
      identityImport : async () => identity,
      syncStartSync  : async (params) => { syncCalls.push(params); },
    });
    userAgentCreateStub.onFirstCall().resolves(agent as any);

    initClientStub.onFirstCall().resolves(createInitClientResult());

    const manager = await AuthManager.create({ sync: '20s', storage: new MemoryStorage() });
    await manager.walletConnect({
      displayName         : 'Test App',
      connectServerUrl    : 'https://relay.example.com',
      permissionRequests  : [],
      onWalletUriReady    : () => {},
      onVerificationReady : () => {},
    });

    expect(syncCalls).toHaveLength(1);
    expect(syncCalls[0].interval).toBe('20s');
  });
});

type FetchLike = typeof fetch;

async function withoutGlobalFetch<T>(run: () => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;

  delete (globalThis as { fetch?: FetchLike }).fetch;

  try {
    return await run();
  } finally {
    Object.defineProperty(globalThis, 'fetch', {
      configurable : true,
      value        : originalFetch,
      writable     : true,
    });
  }
}
