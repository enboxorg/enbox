import sinon from 'sinon';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';

import type { DwnEndpointResolution } from '@enbox/dids';
import type { ModuleDefinition } from '@enbox/dwn-sdk-js';
import type { AuthEvent, AuthEventHandler, AuthEventMap, AuthState, ConnectionStatus } from '@enbox/auth';
import type {
  RemoteSyncStatus,
  ReplicationLinkSnapshot,
  SyncConnectivityState,
  SyncEngine,
  SyncEvent,
  SyncEventListener,
  SyncIdentityOptions,
  SyncIdentityStatus,
} from '@enbox/agent';

import { PlatformAgentTestHarness } from '@enbox/agent/test';
import { AgentSession, AuthManager, ConnectDeniedError, isConnectDeniedError } from '@enbox/auth';
import { EnboxUserAgent, projectReplicationCurrentness } from '@enbox/agent';

import type { ApplicationManifest } from '../src/application-manifest.js';
import type { ConnectionSnapshot, ConnectionStore, ConnectionStoreOptions } from '../src/connection-store.js';

import { createConnectionStore as createApiConnectionStore } from '../src/connection-store.js';
import { defineApplicationManifest } from '../src/application-manifest.js';
import { defineModule } from '../src/define-module.js';
import { Enbox } from '../src/enbox.js';
import { ModuleReadinessError } from '../src/module-readiness.js';
import { ServiceConfigModule } from '../src/service-config-module.js';
import { WalletReapprovalRequiredError } from '../src/typed-enbox.js';

const OWNER_DID = 'did:dht:store-owner';
const DELEGATE_DID = 'did:jwk:store-delegate';

const ApplicationDefinition = {
  module    : 'https://example.com/connection-store/application',
  published : true,
  types     : {},
  structure : {},
} as const satisfies ModuleDefinition;

const ApplicationModule = defineModule({ definition: ApplicationDefinition, codecs: {} });
const APPLICATION = defineApplicationManifest({
  modules: [{ module: ApplicationModule, permissions: ['read'] }],
} as const);
const APPLICATION_REQUESTS = [{ definition: ApplicationDefinition, permissions: ['read'] }];

type TestConnectionStoreOptions = Omit<ConnectionStoreOptions, 'application'> & {
  application?: ApplicationManifest;
};

function createStore(options: TestConnectionStoreOptions = {}): ConnectionStore {
  const { application = APPLICATION, ...storeOptions } = options;
  return createApiConnectionStore({ ...storeOptions, application });
}

const WriteOnlyDefinition = {
  module    : 'https://example.com/connection-store/write-only',
  published : true,
  types     : {},
  structure : {},
} as const satisfies ModuleDefinition;

const WriteOnlyModule = defineModule({ definition: WriteOnlyDefinition, codecs: {} });
const DEFAULT_READ_APPLICATION = defineApplicationManifest({
  modules: [ApplicationModule],
} as const);
const MIXED_APPLICATION = defineApplicationManifest({
  modules: [
    { module: ApplicationModule, permissions: ['read'] },
    { module: WriteOnlyModule, permissions: ['write'] },
  ],
} as const);
const WRITE_ONLY_APPLICATION = defineApplicationManifest({
  modules: [{ module: WriteOnlyModule, permissions: ['write'] }],
} as const);

const COVERED_REGISTRATION: SyncIdentityOptions = {
  delegateDid : DELEGATE_DID,
  modules     : [ApplicationDefinition.module],
};
const UNCOVERED_REGISTRATION: SyncIdentityOptions = {
  delegateDid : DELEGATE_DID,
  modules     : ['https://example.com/other'],
};

const ACTIVE_STATUS: ConnectionStatus = {
  state              : 'active',
  connectSessionId   : 'session-1',
  connectedDid       : OWNER_DID,
  delegateDid        : DELEGATE_DID,
  expiresAt          : '2040-01-01T00:00:00.000000Z',
  secondsUntilExpiry : 86_400,
};

async function waitFor(assertion: () => void): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      assertion();
      return;
    } catch (error: unknown) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }
  throw lastError;
}

type FakeSyncStatusEngine = {
  connectivityState: SyncConnectivityState;
  emit(event: SyncEvent): void;
  linkReads: number;
  links: ReplicationLinkSnapshot[];
  listenerCount(): number;
  optionUpdates: { did: string; options: SyncIdentityOptions }[];
  options?: SyncIdentityOptions;
  remotes: RemoteSyncStatus[];
  readLinks(): Promise<ReplicationLinkSnapshot[]>;
  settledLinkReads: number;
  sync: SyncEngine;
};

function createSyncStatusEngine(): FakeSyncStatusEngine {
  const listeners = new Set<SyncEventListener>();
  const state: FakeSyncStatusEngine = {
    connectivityState : 'unknown',
    emit              : (event): void => {
      for (const listener of listeners) {
        listener(event);
      }
    },
    linkReads        : 0,
    links            : [],
    listenerCount    : (): number => listeners.size,
    optionUpdates    : [],
    options          : { modules: 'all' },
    remotes          : [],
    readLinks        : async (): Promise<ReplicationLinkSnapshot[]> => state.links,
    settledLinkReads : 0,
    sync             : undefined as unknown as SyncEngine,
  };
  const statusEngine: Pick<SyncEngine,
    'connectivityState' | 'resolveOwnerModuleScope' | 'getIdentityOptions' | 'getIdentitySyncStatus' |
    'retryRemoteNow' | 'on' | 'refreshIdentityRouting' | 'setIdentityOptions' | 'ensureIdentityOptions'
  > = {
    get connectivityState(): SyncConnectivityState { return state.connectivityState; },
    resolveOwnerModuleScope : async ({ roots }): Promise<[string, ...string[]]> => [...roots],
    getIdentityOptions      : async (): Promise<SyncIdentityOptions | undefined> => state.options,
    getIdentitySyncStatus   : async (): Promise<SyncIdentityStatus> => {
      const links = await readLinks();
      return identitySyncStatus(state.options, links, state.remotes, state.connectivityState);
    },
    retryRemoteNow : async (): Promise<void> => {},
    on             : (listener: SyncEventListener): (() => void) => {
      listeners.add(listener);
      return (): void => { listeners.delete(listener); };
    },
    refreshIdentityRouting: async (did): Promise<void> => {
      if (state.options !== undefined) {
        state.optionUpdates.push({ did, options: state.options });
      }
    },
    setIdentityOptions: async ({ did, options }): Promise<void> => {
      state.optionUpdates.push({ did, options });
      state.options = options;
    },
    ensureIdentityOptions: async (params): Promise<boolean> => {
      if (JSON.stringify(state.options) === JSON.stringify(params.options)) {
        return false;
      }
      await state.sync.setIdentityOptions(params);
      return true;
    },
  };
  state.sync = statusEngine as SyncEngine;

  async function readLinks(): Promise<ReplicationLinkSnapshot[]> {
    state.linkReads++;
    try {
      return await state.readLinks();
    } finally {
      state.settledLinkReads++;
    }
  }
  return state;
}

function emitRegistrationChange(
  engine: FakeSyncStatusEngine,
  options: SyncIdentityOptions | undefined,
  tenantDid: string = OWNER_DID,
): void {
  engine.emit({ type: 'identity:registration-change', tenantDid, options });
}

function syncLink(overrides: Partial<ReplicationLinkSnapshot> = {}): ReplicationLinkSnapshot {
  return {
    tenantDid      : OWNER_DID,
    remoteEndpoint : 'https://dwn.example',
    scope          : { kind: 'full' },
    status         : 'initializing',
    connectivity   : 'unknown',
    isPullCurrent  : false,
    ...overrides,
  };
}

function serviceConfigNotice(author: string = OWNER_DID): SyncEvent {
  return {
    type           : 'delivery:applied',
    tenantDid      : OWNER_DID,
    remoteEndpoint : 'https://dwn.example',
    messageCid     : 'service-config-notice',
    descriptor     : {
      interface  : 'Records',
      method     : 'Write',
      module     : ServiceConfigModule.definition.module,
      modulePath : 'serviceConfig',
      author,
    },
  };
}

function readyDwn(endpoint = 'https://dwn.example', didUri = OWNER_DID): DwnEndpointResolution {
  return { status: 'ready', didUri, endpoints: [endpoint] };
}

function remoteStatus(overrides: Partial<RemoteSyncStatus> = {}): RemoteSyncStatus {
  return {
    tenantDid                : OWNER_DID,
    remoteEndpoint           : 'https://dwn.example',
    state                    : 'healthy',
    connectivity             : 'online',
    quotaBlockedMessageCount : 0,
    failedMessageCount       : 0,
    ...overrides,
  };
}

function identitySyncStatus(
  registration: SyncIdentityOptions | undefined,
  links: ReplicationLinkSnapshot[] = [],
  remotes: RemoteSyncStatus[] = [],
  fallbackConnectivity: SyncConnectivityState = 'unknown',
): SyncIdentityStatus {
  const activity = links
    .flatMap(({ lastActivityAt }): string[] => lastActivityAt === undefined ? [] : [lastActivityAt])
    .sort()
    .at(-1);
  const connectivity: SyncConnectivityState = links.length === 0
    ? fallbackConnectivity
    : links.some((link): boolean => link.connectivity === 'online')
      ? 'online'
      : links.some((link): boolean => link.connectivity === 'offline')
        ? 'offline'
        : 'unknown';
  return {
    registration,
    connectivity,
    currentness : projectReplicationCurrentness(links),
    health      : {
      connectivity             : 'unknown',
      degradedLinkCount        : 0,
      failedMessageCount       : 0,
      quotaBlockedMessageCount : 0,
      syncHealthy              : true,
    },
    ...(activity === undefined ? {} : { lastActivityAt: activity }),
    links,
    remotes,
  };
}

class TestAuthEventEmitter {
  private readonly _listeners = new Map<AuthEvent, Set<AuthEventHandler<AuthEvent>>>();

  public on<E extends AuthEvent>(event: E, handler: AuthEventHandler<E>): () => void {
    let set = this._listeners.get(event);
    if (set === undefined) {
      set = new Set();
      this._listeners.set(event, set);
    }
    set.add(handler as AuthEventHandler<AuthEvent>);
    return (): void => {
      set!.delete(handler as AuthEventHandler<AuthEvent>);
      if (set!.size === 0) {
        this._listeners.delete(event);
      }
    };
  }

  public emit<E extends AuthEvent>(event: E, payload: AuthEventMap[E]): void {
    for (const handler of this._listeners.get(event) ?? []) {
      handler(payload);
    }
  }
}

/** Duck-typed AuthManager driven by a local test event emitter. */
type FakeAuthManager = {
  agent: EnboxUserAgent;
  emitter: TestAuthEventEmitter;
  state: AuthState;
  session: AgentSession | undefined;
  ownerSyncModuleRoots?: Readonly<[string, ...string[]]>;
  stopMonitorSpy: sinon.SinonSpy;
  on: AuthManager['on'];
  restoreSession: sinon.SinonStub;
  connect: sinon.SinonStub;
  connectVault: sinon.SinonStub;
  refresh: sinon.SinonStub;
  disconnect: sinon.SinonStub;
  shutdown: sinon.SinonStub;
  getConnectionStatus: sinon.SinonStub;
  startConnectionMonitor: sinon.SinonStub;
};

describe('createConnectionStore()', () => {
  let testHarness: PlatformAgentTestHarness;
  let readinessEnboxes: Enbox[] | undefined;
  let ensureReady: sinon.SinonStub;
  let getDwnEndpointStatus: sinon.SinonStub;
  let getIdentitySyncStatus: sinon.SinonStub;

  beforeAll(async () => {
    testHarness = await PlatformAgentTestHarness.setup({
      agentClass  : EnboxUserAgent,
      agentStores : 'memory',
    });
  });

  beforeEach(async () => {
    sinon.restore();
    readinessEnboxes = undefined;
    ensureReady = sinon.stub().resolves();
    const fromSession = Enbox.fromSession;
    sinon.stub(Enbox, 'fromSession').callsFake((session): Enbox => {
      const enbox = fromSession(session);
      readinessEnboxes?.push(enbox);
      enbox.modules = { ensureReady };
      return enbox;
    });
    await testHarness.clearStorage();
    await testHarness.createAgentDid();
    getDwnEndpointStatus = sinon.stub(testHarness.agent.identity, 'getDwnEndpointStatus')
      .callsFake(async ({ didUri }): Promise<DwnEndpointResolution> => readyDwn(undefined, didUri));
    sinon.stub(testHarness.agent.sync, 'getIdentityOptions').resolves(COVERED_REGISTRATION);
    sinon.stub(testHarness.agent.sync, 'refreshIdentityRouting').resolves();
    getIdentitySyncStatus = sinon.stub(testHarness.agent.sync, 'getIdentitySyncStatus')
      .resolves(identitySyncStatus({ delegateDid: DELEGATE_DID, modules: 'all' }));
  });

  afterEach(() => {
    sinon.restore();
  });

  afterAll(async () => {
    sinon.restore();
    await testHarness.clearStorage();
    await testHarness.closeStorage();
  });

  function createFakeAuth(): FakeAuthManager {
    const emitter = new TestAuthEventEmitter();
    const stopMonitorSpy = sinon.spy();

    const fake: FakeAuthManager = {
      agent                  : testHarness.agent as EnboxUserAgent,
      emitter,
      state                  : 'unlocked',
      session                : undefined,
      stopMonitorSpy,
      on                     : emitter.on.bind(emitter) as AuthManager['on'],
      restoreSession         : sinon.stub().resolves(undefined),
      connect                : sinon.stub().resolves(undefined),
      connectVault           : sinon.stub().resolves(undefined),
      refresh                : sinon.stub().resolves(undefined),
      disconnect             : sinon.stub().resolves(),
      shutdown               : sinon.stub().resolves(),
      getConnectionStatus    : sinon.stub().resolves({ ...ACTIVE_STATUS }),
      startConnectionMonitor : sinon.stub().returns(stopMonitorSpy),
    };
    return fake;
  }

  function asAuth(fake: FakeAuthManager): AuthManager {
    return fake as unknown as AuthManager;
  }

  function createSession(params: {
    agent?: EnboxUserAgent;
    did?: string;
    delegateDid?: string;
    name?: string;
    signal?: AbortSignal;
  } = {}): AgentSession {
    const did = params.did ?? OWNER_DID;
    return new AgentSession({
      agent       : params.agent ?? testHarness.agent as EnboxUserAgent,
      did,
      delegateDid : params.delegateDid,
      identity    : { didUri: did, name: params.name ?? 'Store identity' },
      signal      : params.signal ?? new AbortController().signal,
    });
  }

  function stubModuleReadiness(enboxes: Enbox[] = []): sinon.SinonStub {
    readinessEnboxes = enboxes;
    return ensureReady;
  }

  function agentWithSync(sync: SyncEngine): EnboxUserAgent {
    return new Proxy(testHarness.agent as EnboxUserAgent, {
      get: (target, property, receiver): unknown =>
        property === 'sync' ? sync : Reflect.get(target, property, receiver),
    });
  }

  function createManifestSyncStore(
    engine: FakeSyncStatusEngine,
    application: ApplicationManifest = APPLICATION,
    enboxes: Enbox[] = [],
    signal?: AbortSignal,
  ): {
      auth: FakeAuthManager;
      ensureReady: sinon.SinonStub;
      session: AgentSession;
      store: ReturnType<typeof createStore>;
    } {
    const ensureReady = stubModuleReadiness(enboxes);
    const session = createSession({ agent: agentWithSync(engine.sync), delegateDid: DELEGATE_DID, signal });
    const auth = createFakeAuth();
    auth.connect.callsFake(async (): Promise<AgentSession> => {
      auth.session = session;
      return session;
    });
    const store = createStore({ application, auth: asAuth(auth) });
    return { auth, ensureReady, session, store };
  }

  async function connectWithSync(
    engine: FakeSyncStatusEngine,
    params: { did?: string; signal?: AbortSignal } = {},
  ): Promise<{ auth: FakeAuthManager; store: ReturnType<typeof createStore> }> {
    const session = createSession({ agent: agentWithSync(engine.sync), ...params });
    const auth = createFakeAuth();
    auth.connect.callsFake(async (): Promise<AgentSession> => {
      auth.session = session;
      return session;
    });
    const store = createStore({ auth: asAuth(auth) });
    await store.connect();
    return { auth, store };
  }

  describe('snapshot contract', () => {
    it('should start in the initializing phase with a frozen, reference-stable snapshot', () => {
      const store = createStore({ auth: asAuth(createFakeAuth()) });

      const first = store.getSnapshot();
      const second = store.getSnapshot();

      expect(first.phase).toBe('initializing');
      expect(first).toBe(second);
      expect(Object.isFrozen(first)).toBe(true);
    });

    it('should keep the same snapshot reference and skip notification when nothing changed', async () => {
      const fake = createFakeAuth();
      const store = createStore({ auth: asAuth(fake) });
      await store.initialize();

      let notifications = 0;
      store.subscribe(() => { notifications++; });

      fake.emitter.emit('vault-locked', {});
      const afterFirst = store.getSnapshot();
      fake.emitter.emit('vault-locked', {});

      expect(store.getSnapshot()).toBe(afterFirst);
      expect(store.getSnapshot().vaultLocked).toBe(true);
      expect(notifications).toBe(1);
    });

    it('should not notify a listener after it unsubscribes', async () => {
      const fake = createFakeAuth();
      const store = createStore({ auth: asAuth(fake) });
      await store.initialize();

      let notifications = 0;
      const unsubscribe = store.subscribe(() => { notifications++; });
      fake.emitter.emit('vault-locked', {});
      unsubscribe();
      fake.emitter.emit('vault-unlocked', {});

      expect(notifications).toBe(1);
    });

    it('should finish notifying the current listener snapshot when a listener unsubscribes another', async () => {
      const fake = createFakeAuth();
      const store = createStore({ auth: asAuth(fake) });
      await store.initialize();

      let notifications = 0;
      store.subscribe(() => { unsubscribeSecond(); });
      const unsubscribeSecond = store.subscribe(() => { notifications++; });

      fake.emitter.emit('vault-locked', {});
      fake.emitter.emit('vault-unlocked', {});

      expect(notifications).toBe(1);
    });
  });

  describe('owner sync scope reconciliation', () => {
    const rootModule = ApplicationDefinition.module;
    const providerModule = 'https://example.com/connection-store/discovered-provider';

    function deferred<Value>(): { promise: Promise<Value>; resolve(value: Value): void } {
      let resolve!: (value: Value) => void;
      const promise = new Promise<Value>((complete): void => { resolve = complete; });
      return { promise, resolve };
    }

    function publishCaughtUp(engine: FakeSyncStatusEngine): void {
      const modules = engine.options!.modules;
      engine.links = [syncLink({
        scope         : modules === 'all' ? { kind: 'full' } : { kind: 'moduleSet', modules },
        status        : 'live', connectivity  : 'online', isPullCurrent : true,
      })];
      engine.emit({
        type: 'pull:currentness-change', tenantDid: OWNER_DID, remoteEndpoint: 'https://dwn.example', from: false, to: true,
      });
    }

    async function createOwnedRootConnection(): Promise<{
      auth: FakeAuthManager;
      engine: FakeSyncStatusEngine;
      store: ConnectionStore;
    }> {
      const engine = createSyncStatusEngine();
      engine.options = { modules: [rootModule] };
      engine.links = [syncLink({ scope: { kind: 'moduleSet', modules: [rootModule] } })];
      const auth = createFakeAuth();
      const agent = agentWithSync(engine.sync);
      auth.agent = agent;
      const roots = Object.freeze([rootModule] as [string, ...string[]]);
      let effectiveRoots: typeof roots | undefined;
      let replacementActive = false;
      let lifetime: AbortController | undefined;
      Object.defineProperty(auth, 'ownerSyncModuleRoots', {
        get: (): typeof roots | undefined => replacementActive || auth.session === undefined ||
          auth.session.signal.aborted || auth.session.delegateDid !== undefined ? undefined : effectiveRoots,
      });
      engine.sync.setIdentityOptions = async ({ did, options }): Promise<void> => {
        engine.optionUpdates.push({ did, options });
        engine.options = options;
        engine.links = [syncLink({
          scope         : options.modules === 'all' ? { kind: 'full' } : { kind: 'moduleSet', modules: options.modules },
          status        : 'initializing', connectivity  : 'online', isPullCurrent : false,
        })];
        emitRegistrationChange(engine, options, did);
      };
      auth.connectVault.callsFake(async (options?: { identitySyncModules?: 'all' | [string, ...string[]] }): Promise<AgentSession> => {
        replacementActive = true;
        try {
          effectiveRoots = options?.identitySyncModules === undefined ? roots : undefined;
          await engine.sync.setIdentityOptions({ did: OWNER_DID, options: { modules: options?.identitySyncModules ?? [...roots] } });
          const previousLifetime = lifetime;
          lifetime = new AbortController();
          const session = createSession({ agent, signal: lifetime.signal });
          auth.session = session;
          previousLifetime?.abort();
          return session;
        } finally {
          replacementActive = false;
        }
      });
      const endSession = async (): Promise<void> => {
        effectiveRoots = undefined;
        auth.session = undefined;
        lifetime?.abort();
      };
      auth.disconnect.callsFake(endSession);
      auth.shutdown.callsFake(endSession);
      sinon.stub(AuthManager, 'create').resolves(asAuth(auth));
      const store = createStore({ monitor: false });
      const connected = await store.connectVault();
      expect(connected.phase).toBe('connected');
      await waitFor(() => { expect(store.getSnapshot().sync?.state).toBe('syncing'); });
      engine.optionUpdates.length = 0;
      return { auth, engine, store };
    }

    it('does not register a stale expanded owner scope after disconnect', async () => {
      const { auth, engine, store } = await createOwnedRootConnection();
      const closure = deferred<[string, ...string[]]>();
      let settled = false;
      const resolveScope = sinon.stub(engine.sync, 'resolveOwnerModuleScope').returns(closure.promise.then(modules => {
        settled = true;
        return modules;
      }));
      const ensureScope = sinon.spy(engine.sync, 'ensureIdentityOptions');
      try {
        publishCaughtUp(engine);
        await waitFor(() => { expect(resolveScope.calledOnce).toBe(true); });
        const disconnected = await store.disconnect();
        expect(disconnected.phase).toBe('disconnected');
        expect(auth.ownerSyncModuleRoots).toBeUndefined();

        closure.resolve([rootModule, providerModule]);
        await waitFor(() => { expect(settled).toBe(true); });
        expect(ensureScope.called).toBe(false);
        expect(engine.optionUpdates).toEqual([]);
        expect(store.getSnapshot().session).toBeUndefined();
        expect(store.getSnapshot().sync).toBeUndefined();
      } finally {
        closure.resolve([rootModule, providerModule]);
        await store.dispose();
      }
    });

    const explicitScopes: { name: string; modules: 'all' | [string, ...string[]] }[] = [
      { name: 'literal', modules: ['https://example.com/connection-store/explicit-only'] },
      { name: 'full', modules: 'all' },
    ];
    for (const { name, modules: explicitModules } of explicitScopes) {
      it(`keeps a per-call ${name} owner scope after an earlier closure lookup resolves`, async () => {
        const { auth, engine, store } = await createOwnedRootConnection();
        const closure = deferred<[string, ...string[]]>();
        let settled = false;
        const resolveScope = sinon.stub(engine.sync, 'resolveOwnerModuleScope');
        resolveScope.callsFake(async ({ roots }): Promise<[string, ...string[]]> => [...roots]);
        resolveScope.onFirstCall().returns(closure.promise.then(modules => { settled = true; return modules; }));
        const ensureScope = sinon.spy(engine.sync, 'ensureIdentityOptions');
        const setScope = sinon.spy(engine.sync, 'setIdentityOptions');
        try {
          publishCaughtUp(engine);
          await waitFor(() => { expect(resolveScope.calledOnce).toBe(true); });
          const replacement = store.connectVault({ identitySyncModules: explicitModules });
          await waitFor(() => { expect(auth.connectVault.calledTwice).toBe(true); });
          closure.resolve([rootModule, providerModule]);
          expect((await replacement).phase).toBe('connected');
          await waitFor(() => { expect(settled).toBe(true); });

          expect(auth.ownerSyncModuleRoots).toBeUndefined();
          expect(ensureScope.called).toBe(false);
          expect(engine.options).toEqual({ modules: explicitModules });
          expect(setScope.calledOnceWithExactly({ did: OWNER_DID, options: { modules: explicitModules } })).toBe(true);
        } finally {
          closure.resolve([rootModule, providerModule]);
          await store.dispose();
        }
      });
    }

    it('does not publish caught-up state before a discovered owner scope is registered and its new links catch up', async () => {
      const { engine, store } = await createOwnedRootConnection();
      const expanded: [string, ...string[]] = [rootModule, providerModule];
      const closure = deferred<[string, ...string[]]>();
      const registration = deferred<void>();
      const resolveScope = sinon.stub(engine.sync, 'resolveOwnerModuleScope').returns(closure.promise);
      const originalEnsure = engine.sync.ensureIdentityOptions.bind(engine.sync);
      const ensureScope = sinon.stub(engine.sync, 'ensureIdentityOptions').callsFake(async (params): Promise<boolean> => {
        await registration.promise;
        return originalEnsure(params);
      });
      const publishedStates: string[] = [];
      const unsubscribe = store.subscribe(snapshot => {
        if (snapshot.sync !== undefined) {
          publishedStates.push(snapshot.sync.state);
        }
      });
      try {
        publishCaughtUp(engine);
        await waitFor(() => { expect(resolveScope.calledOnce).toBe(true); });
        expect(store.getSnapshot().sync?.state).toBe('syncing');
        expect(publishedStates).not.toContain('caught-up');

        closure.resolve(expanded);
        await waitFor(() => { expect(ensureScope.calledOnce).toBe(true); });
        expect(ensureScope.firstCall.args[0]).toEqual({ did: OWNER_DID, options: { modules: expanded } });
        expect(engine.options).toEqual({ modules: [rootModule] });
        expect(publishedStates).not.toContain('caught-up');

        registration.resolve();
        await waitFor(() => {
          expect(engine.options).toEqual({ modules: expanded });
          expect(engine.settledLinkReads).toBeGreaterThan(2);
        });
        expect(store.getSnapshot().sync?.state).toBe('syncing');
        expect(publishedStates).not.toContain('caught-up');

        publishCaughtUp(engine);
        await waitFor(() => { expect(store.getSnapshot().sync?.state).toBe('caught-up'); });
      } finally {
        closure.resolve(expanded);
        registration.resolve();
        unsubscribe();
        await store.dispose();
      }
    });
  });

  describe('sync status', () => {
    it('should project the selected identity without exposing link topology', async () => {
      const engine = createSyncStatusEngine();
      engine.connectivityState = 'offline';
      const { store } = await connectWithSync(engine);
      await waitFor(() => {
        expect(store.getSnapshot().sync).toMatchObject({ state: 'syncing', connectivity: 'offline' });
      });
      expect(Object.isFrozen(store.getSnapshot().sync)).toBe(true);

      engine.links = [
        syncLink({
          status         : 'live',
          connectivity   : 'online',
          isPullCurrent  : true,
          lastActivityAt : '2026-07-29T10:00:00.000Z',
        }),
        syncLink({
          remoteEndpoint : 'https://backup.example',
          status         : 'live',
          connectivity   : 'online',
          isPullCurrent  : true,
          lastActivityAt : '2026-07-29T11:00:00.000Z',
        }),
      ];
      engine.emit({
        type           : 'pull:currentness-change',
        tenantDid      : OWNER_DID,
        remoteEndpoint : 'https://dwn.example',
        from           : false,
        to             : true,
      });
      await waitFor(() => { expect(store.getSnapshot().sync?.state).toBe('caught-up'); });

      const caughtUp = store.getSnapshot().sync;
      expect(caughtUp?.connectivity).toBe('online');
      expect(caughtUp?.lastActivityAt).toBe('2026-07-29T11:00:00.000Z');
      expect('links' in (caughtUp as object)).toBe(false);

      const settledReads = engine.settledLinkReads;
      engine.emit({
        type           : 'checkpoint:pull-advance',
        tenantDid      : OWNER_DID,
        remoteEndpoint : 'https://dwn.example',
        position       : '1',
      });
      await waitFor(() => { expect(engine.settledLinkReads).toBeGreaterThan(settledReads); });
      expect(store.getSnapshot().sync).toBe(caughtUp);

      engine.links = [
        syncLink({
          status         : 'live',
          connectivity   : 'offline',
          lastActivityAt : '2026-07-29T11:00:00.000Z',
        }),
        syncLink({ remoteEndpoint: 'https://backup.example', status: 'live', connectivity: 'online' }),
      ];
      engine.emit({
        type           : 'link:connectivity-change',
        tenantDid      : OWNER_DID,
        remoteEndpoint : 'https://dwn.example',
        from           : 'online',
        to             : 'offline',
      });
      await waitFor(() => { expect(store.getSnapshot().sync?.state).toBe('syncing'); });
      expect(store.getSnapshot().sync?.connectivity).toBe('online');

      const mixedRead = engine.settledLinkReads;
      engine.links = [syncLink({ status: 'live', connectivity: 'offline' })];
      engine.emit({
        type           : 'link:connectivity-change',
        tenantDid      : OWNER_DID,
        remoteEndpoint : 'https://backup.example',
        from           : 'online',
        to             : 'offline',
      });
      await waitFor(() => { expect(engine.settledLinkReads).toBeGreaterThan(mixedRead); });
      expect(store.getSnapshot().sync?.connectivity).toBe('offline');

      engine.links = [syncLink({
        status       : 'paused',
        connectivity : 'offline',
        recovery     : {
          error    : 'authority endpoint unavailable',
          failedAt : '2026-09-11T12:00:00.000Z',
        },
      })];
      engine.emit({
        type           : 'link:status-change',
        tenantDid      : OWNER_DID,
        remoteEndpoint : 'https://dwn.example',
        from           : 'live',
        to             : 'paused',
      });
      await waitFor(() => { expect(store.getSnapshot().sync?.state).toBe('error'); });
      expect(store.getSnapshot().sync?.error?.message).toContain('paused');
      expect(store.getSnapshot().sync?.error?.message).toContain('authority endpoint unavailable');
    });

    it('should treat an identity without a sync registration as locally caught up', async () => {
      const engine = createSyncStatusEngine();
      engine.options = undefined;
      const { store } = await connectWithSync(engine);
      await waitFor(() => { expect(store.getSnapshot().sync?.state).toBe('caught-up'); });

      expect(store.getSnapshot().sync).toEqual({ state: 'caught-up', connectivity: 'unknown', remotes: [] });

      engine.options = { modules: 'all' };
      emitRegistrationChange(engine, engine.options);
      await waitFor(() => { expect(store.getSnapshot().sync?.state).toBe('syncing'); });
    });

    it('should surface local status-read failures without losing prior activity', async () => {
      const engine = createSyncStatusEngine();
      engine.remotes = [remoteStatus()];
      engine.links = [syncLink({
        status         : 'live',
        connectivity   : 'online',
        isPullCurrent  : true,
        lastActivityAt : '2026-07-29T11:00:00.000Z',
      })];
      const { store } = await connectWithSync(engine);
      await waitFor(() => { expect(store.getSnapshot().sync?.state).toBe('caught-up'); });

      engine.readLinks = async (): Promise<ReplicationLinkSnapshot[]> => {
        throw new Error('local status unavailable');
      };
      engine.emit({
        type           : 'checkpoint:push-advance',
        tenantDid      : OWNER_DID,
        remoteEndpoint : 'https://dwn.example',
        position       : '2',
      });
      await waitFor(() => { expect(store.getSnapshot().sync?.state).toBe('error'); });

      expect(store.getSnapshot().sync).toMatchObject({
        connectivity   : 'online',
        lastActivityAt : '2026-07-29T11:00:00.000Z',
        error          : { message: 'local status unavailable' },
      });
      expect(store.getSnapshot().sync?.remotes).toEqual([remoteStatus()]);
    });

    it('should ignore other identities and fence replaced and locked sessions', async () => {
      const engine = createSyncStatusEngine();
      let resolveLinks!: (links: ReplicationLinkSnapshot[]) => void;
      engine.readLinks = (): Promise<ReplicationLinkSnapshot[]> => new Promise((resolve) => {
        resolveLinks = resolve;
      });
      const { auth, store } = await connectWithSync(engine);
      await waitFor(() => { expect(engine.linkReads).toBe(1); });
      const readsBeforeOtherIdentity = engine.linkReads;

      engine.emit({
        type           : 'checkpoint:pull-advance',
        tenantDid      : 'did:dht:someone-else',
        remoteEndpoint : 'https://dwn.example',
        position       : '1',
      });
      await Promise.resolve();
      expect(engine.linkReads).toBe(readsBeforeOtherIdentity);

      const replacementEngine = createSyncStatusEngine();
      replacementEngine.options = undefined;
      const replacementLifetime = new AbortController();
      const replacementSession = createSession({
        agent  : agentWithSync(replacementEngine.sync),
        did    : 'did:dht:replacement',
        signal : replacementLifetime.signal,
      });
      auth.session = replacementSession;
      auth.emitter.emit('session-start', {});
      await waitFor(() => { expect(store.getSnapshot().session?.did).toBe(replacementSession.did); });
      await waitFor(() => { expect(store.getSnapshot().sync?.state).toBe('caught-up'); });
      expect(engine.listenerCount()).toBe(0);
      expect(replacementEngine.listenerCount()).toBe(1);

      let notifications = 0;
      store.subscribe(() => { notifications++; });
      const replacementSnapshot = store.getSnapshot();

      resolveLinks([syncLink({ status: 'live', connectivity: 'online', isPullCurrent: true })]);
      await Promise.resolve();
      await Promise.resolve();

      expect(store.getSnapshot()).toBe(replacementSnapshot);
      expect(notifications).toBe(0);

      auth.emitter.emit('vault-locked', {});
      expect(store.getSnapshot().sync).toBeUndefined();
      expect(replacementEngine.listenerCount()).toBe(0);
      expect(notifications).toBe(1);

      const lockedSnapshot = store.getSnapshot();
      replacementLifetime.abort();
      expect(store.getSnapshot()).toBe(lockedSnapshot);
      expect(notifications).toBe(1);
    });

    it('should unbind when the active session ends', async () => {
      const engine = createSyncStatusEngine();
      engine.options = undefined;
      const lifetime = new AbortController();
      const { store } = await connectWithSync(engine, { signal: lifetime.signal });
      await waitFor(() => { expect(store.getSnapshot().sync?.state).toBe('caught-up'); });

      let notifications = 0;
      store.subscribe(() => { notifications++; });
      lifetime.abort();

      expect(store.getSnapshot().sync).toBeUndefined();
      expect(engine.listenerCount()).toBe(0);
      expect(notifications).toBe(1);
    });
  });

  describe('remote DWN status', () => {
    it('should expose only current advertised remote health in DID-document order', async () => {
      const engine = createSyncStatusEngine();
      engine.remotes = [
        remoteStatus({ remoteEndpoint: 'https://old.example' }),
        remoteStatus({ remoteEndpoint: 'https://backup.example', state: 'degraded' }),
        remoteStatus({
          nextProbeAt    : '2026-07-29T12:00:00.000Z',
          nextRetryAt    : '2026-07-29T11:30:00.000Z',
          lastError      : 'Quota exceeded',
          lastActivityAt : '2026-07-29T11:00:00.000Z',
        }),
      ];
      getDwnEndpointStatus.resolves({
        status    : 'ready',
        didUri    : OWNER_DID,
        endpoints : ['https://dwn.example', 'https://backup.example'],
      });

      const { store } = await connectWithSync(engine);
      await waitFor(() => { expect(store.getSnapshot().sync?.remotes).toHaveLength(2); });
      const projected = store.getSnapshot().sync;

      expect(projected?.remotes.map(({ remoteEndpoint }) => remoteEndpoint)).toEqual([
        'https://dwn.example',
        'https://backup.example',
      ]);
      expect(Object.isFrozen(projected?.remotes)).toBe(true);
      expect(Object.isFrozen(projected?.remotes[0])).toBe(true);

      const stable = store.getSnapshot();
      const settledReads = engine.settledLinkReads;
      engine.emit({
        type: 'dead-letter:change', tenantDid: OWNER_DID, remoteEndpoint: 'https://dwn.example',
      });
      await waitFor(() => { expect(engine.settledLinkReads).toBeGreaterThan(settledReads); });
      expect(store.getSnapshot()).toBe(stable);

      engine.remotes[2] = remoteStatus({ nextRetryAt: '2026-07-29T11:45:00.000Z' });
      engine.emit({
        type: 'dead-letter:change', tenantDid: OWNER_DID, remoteEndpoint: 'https://dwn.example',
      });
      await waitFor(() => {
        expect(store.getSnapshot().sync?.remotes[0]?.nextRetryAt).toBe('2026-07-29T11:45:00.000Z');
      });

      engine.remotes = [remoteStatus()];
      engine.emit({
        type: 'dead-letter:change', tenantDid: OWNER_DID, remoteEndpoint: 'https://dwn.example',
      });
      await waitFor(() => { expect(store.getSnapshot().sync?.remotes).toHaveLength(1); });
    });

    it('should freshly validate and retry only the exact still-advertised remote', async () => {
      const engine = createSyncStatusEngine();
      engine.remotes = [remoteStatus({ state: 'quota-blocked', quotaBlockedMessageCount: 1 })];
      let resolveRetry!: () => void;
      const retryRemoteNow = sinon.stub(engine.sync, 'retryRemoteNow').returns(
        new Promise<void>((resolve) => { resolveRetry = resolve; }),
      );
      const { store } = await connectWithSync(engine);
      await waitFor(() => { expect(store.getSnapshot().sync?.remotes).toHaveLength(1); });
      let resolveStatus!: (links: ReplicationLinkSnapshot[]) => void;
      const statusRead = new Promise<ReplicationLinkSnapshot[]>((resolve) => { resolveStatus = resolve; });
      engine.readLinks = (): Promise<ReplicationLinkSnapshot[]> => statusRead;

      const retrying = store.retryRemote('https://dwn.example');
      await waitFor(() => { expect(retryRemoteNow.calledOnce).toBe(true); });
      expect(store.getSnapshot().sync?.retryingRemoteEndpoint).toBe('https://dwn.example');
      engine.remotes = [remoteStatus()];
      resolveRetry();

      let retrySettled = false;
      void retrying.then((): void => { retrySettled = true; });
      await Promise.resolve();
      expect(retrySettled).toBe(false);
      expect(store.getSnapshot().sync?.retryingRemoteEndpoint).toBe('https://dwn.example');
      resolveStatus([]);
      const retried = await retrying;

      expect(retried.sync?.retryingRemoteEndpoint).toBeUndefined();
      expect(retried.sync?.remotes[0]?.state).toBe('healthy');
      expect(retryRemoteNow.firstCall.args).toEqual([OWNER_DID, 'https://dwn.example']);

      getDwnEndpointStatus.resolves(readyDwn('https://replacement.example'));
      await store.retryRemote('https://dwn.example');
      expect(retryRemoteNow.calledOnce).toBe(true);
      expect(store.getSnapshot().sync?.remotes).toEqual([]);

      getDwnEndpointStatus.resolves(readyDwn());
      retryRemoteNow.onSecondCall().rejects(new Error('retry failed'));
      const failed = await store.retryRemote('https://dwn.example');
      expect(failed.error?.message).toBe('retry failed');
      expect(failed.sync?.retryingRemoteEndpoint).toBeUndefined();
    });

    it('should reconcile an external session end suppressed during endpoint refresh', async () => {
      const engine = createSyncStatusEngine();
      const lifetime = new AbortController();
      const { auth, store } = await connectWithSync(engine, { signal: lifetime.signal });
      getDwnEndpointStatus.resetHistory();

      let resolveStatus!: (status: DwnEndpointResolution) => void;
      getDwnEndpointStatus.returns(new Promise<DwnEndpointResolution>((resolve) => { resolveStatus = resolve; }));
      const refreshing = store.refreshDwnEndpoints();
      await waitFor(() => { expect(getDwnEndpointStatus.calledOnce).toBe(true); });

      lifetime.abort();
      auth.session = undefined;
      auth.emitter.emit('session-end', { did: OWNER_DID });
      expect(store.getSnapshot().phase).toBe('disconnecting');

      resolveStatus(readyDwn());
      const snapshot = await refreshing;
      expect(snapshot.phase).toBe('disconnected');
      expect(snapshot.session).toBeUndefined();
      expect(snapshot.enbox).toBeUndefined();
    });

    it('should follow an external replacement suppressed during the initial endpoint refresh', async () => {
      const firstEngine = createSyncStatusEngine();
      const firstLifetime = new AbortController();
      const firstSession = createSession({
        agent  : agentWithSync(firstEngine.sync),
        signal : firstLifetime.signal,
      });
      const replacementEngine = createSyncStatusEngine();
      const replacementSession = createSession({
        agent : agentWithSync(replacementEngine.sync),
        did   : 'did:dht:replacement',
        name  : 'Replacement identity',
      });
      const auth = createFakeAuth();
      auth.connect.callsFake(async (): Promise<AgentSession> => {
        auth.session = firstSession;
        return firstSession;
      });
      let resolveInitialStatus!: (status: DwnEndpointResolution) => void;
      getDwnEndpointStatus.resetHistory();
      getDwnEndpointStatus.onFirstCall().returns(
        new Promise<DwnEndpointResolution>((resolve) => { resolveInitialStatus = resolve; }),
      );
      getDwnEndpointStatus.onSecondCall().callsFake(
        async ({ didUri }): Promise<DwnEndpointResolution> => readyDwn('https://replacement.example', didUri),
      );
      const store = createStore({ auth: asAuth(auth) });

      const connecting = store.connect();
      await waitFor(() => { expect(getDwnEndpointStatus.calledOnce).toBe(true); });
      firstLifetime.abort();
      auth.session = replacementSession;
      auth.emitter.emit('session-start', {});
      resolveInitialStatus(readyDwn(undefined, firstSession.did));
      const snapshot = await connecting;

      expect(snapshot.phase).toBe('connected');
      expect(snapshot.session).toBe(replacementSession);
      expect(snapshot.session?.identity?.name).toBe('Replacement identity');
      expect(snapshot.remoteDwn).toEqual(readyDwn('https://replacement.example', replacementSession.did));
      expect(getDwnEndpointStatus.calledTwice).toBe(true);
      expect(firstEngine.listenerCount()).toBe(0);
      expect(replacementEngine.listenerCount()).toBe(1);
    });

    it('should follow an external session end suppressed during the initial endpoint refresh', async () => {
      const engine = createSyncStatusEngine();
      const lifetime = new AbortController();
      const session = createSession({ agent: agentWithSync(engine.sync), signal: lifetime.signal });
      const auth = createFakeAuth();
      auth.connect.callsFake(async (): Promise<AgentSession> => {
        auth.session = session;
        return session;
      });
      let resolveInitialStatus!: (status: DwnEndpointResolution) => void;
      getDwnEndpointStatus.resetHistory();
      getDwnEndpointStatus.returns(
        new Promise<DwnEndpointResolution>((resolve) => { resolveInitialStatus = resolve; }),
      );
      const store = createStore({ auth: asAuth(auth) });

      const connecting = store.connect();
      await waitFor(() => { expect(getDwnEndpointStatus.calledOnce).toBe(true); });
      lifetime.abort();
      auth.session = undefined;
      auth.emitter.emit('session-end', { did: session.did });
      resolveInitialStatus(readyDwn(undefined, session.did));
      const snapshot = await connecting;

      expect(snapshot.phase).toBe('disconnected');
      expect(snapshot.session).toBeUndefined();
      expect(snapshot.enbox).toBeUndefined();
      expect(engine.listenerCount()).toBe(0);
    });

    it('should map replacement readiness failure suppressed during a remote retry', async () => {
      const ensureReady = stubModuleReadiness();
      ensureReady.onSecondCall().rejects(new Error('replacement not ready'));
      const engine = createSyncStatusEngine();
      engine.options = { delegateDid: DELEGATE_DID, modules: 'all' };
      const lifetime = new AbortController();
      let resolveRetry!: () => void;
      const retryRemoteNow = sinon.stub(engine.sync, 'retryRemoteNow').returns(
        new Promise<void>((resolve) => { resolveRetry = resolve; }),
      );
      const session = createSession({
        agent       : agentWithSync(engine.sync),
        delegateDid : DELEGATE_DID,
        signal      : lifetime.signal,
      });
      const auth = createFakeAuth();
      auth.connect.callsFake(async (): Promise<AgentSession> => {
        auth.session = session;
        return session;
      });
      const store = createStore({ application: APPLICATION, auth: asAuth(auth) });
      await store.connect();

      const retrying = store.retryRemote('https://dwn.example');
      await waitFor(() => { expect(retryRemoteNow.calledOnce).toBe(true); });

      const replacementEngine = createSyncStatusEngine();
      const replacementSession = createSession({
        agent : agentWithSync(replacementEngine.sync),
        did   : 'did:dht:replacement',
        name  : 'Replacement identity',
      });
      lifetime.abort();
      auth.session = replacementSession;
      auth.emitter.emit('session-start', {});
      resolveRetry();

      const snapshot = await retrying;
      expect(snapshot.phase).toBe('error');
      expect(snapshot.error?.message).toBe('replacement not ready');
      expect(snapshot.session).toBeUndefined();
      expect(snapshot.enbox).toBeUndefined();
      expect(auth.session).toBe(replacementSession);
    });

    it('should not retry after the final coalesced endpoint resolution fails', async () => {
      const engine = createSyncStatusEngine();
      const retryRemoteNow = sinon.stub(engine.sync, 'retryRemoteNow');
      const { store } = await connectWithSync(engine);
      getDwnEndpointStatus.resetHistory();
      sinon.stub(console, 'error');

      let resolveFirst!: (status: DwnEndpointResolution) => void;
      getDwnEndpointStatus.onFirstCall().returns(
        new Promise<DwnEndpointResolution>((resolve) => { resolveFirst = resolve; }),
      );
      getDwnEndpointStatus.onSecondCall().rejects(new Error('resolver unavailable'));

      let requestedTrailingRefresh = false;
      store.subscribe((snapshot): void => {
        if (!requestedTrailingRefresh
          && snapshot.remoteDwn?.status === 'ready'
          && snapshot.remoteDwn.endpoints.some((endpoint): boolean => endpoint === 'https://backup.example')) {
          requestedTrailingRefresh = true;
          engine.emit(serviceConfigNotice());
        }
      });
      const retrying = store.retryRemote('https://dwn.example');
      await waitFor(() => { expect(getDwnEndpointStatus.calledOnce).toBe(true); });
      resolveFirst({
        status    : 'ready',
        didUri    : OWNER_DID,
        endpoints : ['https://dwn.example', 'https://backup.example'],
      });

      const snapshot = await retrying;
      expect(requestedTrailingRefresh).toBe(true);
      expect(getDwnEndpointStatus.callCount).toBe(2);
      expect(retryRemoteNow.called).toBe(false);
      expect(snapshot.phase).toBe('connected');
      expect(snapshot.error?.message).toBe('resolver unavailable');
      expect(snapshot.sync?.retryingRemoteEndpoint).toBeUndefined();
    });

    it('should preserve a reentrant disconnect as the authoritative action', async () => {
      const engine = createSyncStatusEngine();
      const { store } = await connectWithSync(engine);
      let disconnecting: Promise<ConnectionSnapshot> | undefined;
      store.subscribe((snapshot): void => {
        if (snapshot.sync?.retryingRemoteEndpoint !== undefined && disconnecting === undefined) {
          disconnecting = store.disconnect();
        }
      });

      const retried = await store.retryRemote('https://dwn.example');
      const disconnected = await disconnecting;

      expect(retried).toBe(disconnected);
      expect(disconnected?.phase).toBe('disconnected');
    });

    it('should preserve a reentrant disconnect when endpoint refresh clears an error', async () => {
      const engine = createSyncStatusEngine();
      const { auth, store } = await connectWithSync(engine);
      auth.refresh.rejects(new Error('refresh failed'));
      await store.refresh();
      expect(store.getSnapshot().error?.message).toBe('refresh failed');

      let disconnecting: Promise<ConnectionSnapshot> | undefined;
      store.subscribe((snapshot): void => {
        if (snapshot.error === undefined && disconnecting === undefined) {
          disconnecting = store.disconnect();
        }
      });

      const refreshed = await store.refreshDwnEndpoints();
      const disconnected = await disconnecting;

      expect(refreshed).toBe(disconnected);
      expect(disconnected?.phase).toBe('disconnected');
    });

    it('should settle a superseded retry with the pending disconnect outcome', async () => {
      const engine = createSyncStatusEngine();
      let resolveRetry!: () => void;
      const retryRemoteNow = sinon.stub(engine.sync, 'retryRemoteNow').returns(
        new Promise<void>((resolve) => { resolveRetry = resolve; }),
      );
      const { auth, store } = await connectWithSync(engine);
      let resolveDisconnect!: () => void;
      auth.disconnect.returns(new Promise<void>((resolve) => { resolveDisconnect = resolve; }));

      const retrying = store.retryRemote('https://dwn.example');
      await waitFor(() => { expect(retryRemoteNow.calledOnce).toBe(true); });
      const disconnecting = store.disconnect();
      resolveRetry();

      let retrySettled = false;
      void retrying.then((): void => { retrySettled = true; });
      await Promise.resolve();
      expect(retrySettled).toBe(false);

      resolveDisconnect();
      const disconnected = await disconnecting;
      expect(await retrying).toBe(disconnected);
      expect(disconnected.phase).toBe('disconnected');
    });

    it('should seed from a fresh resolution and retarget sync only for semantic changes', async () => {
      const engine = createSyncStatusEngine();
      const { store } = await connectWithSync(engine);

      expect(store.getSnapshot().remoteDwn).toEqual(readyDwn());
      expect(Object.isFrozen(store.getSnapshot().remoteDwn)).toBe(true);
      expect(Object.isFrozen((store.getSnapshot().remoteDwn as { endpoints: string[] }).endpoints)).toBe(true);
      expect(engine.optionUpdates).toEqual([{ did: OWNER_DID, options: { modules: 'all' } }]);

      engine.optionUpdates.length = 0;
      getDwnEndpointStatus.resolves(readyDwn('https://new-dwn.example'));
      const changed = await store.refreshDwnEndpoints();

      expect(changed.remoteDwn).toEqual(readyDwn('https://new-dwn.example'));
      expect(engine.optionUpdates).toEqual([{ did: OWNER_DID, options: { modules: 'all' } }]);

      const stable = store.getSnapshot();
      await store.refreshDwnEndpoints();
      expect(store.getSnapshot()).toBe(stable);
      expect(engine.optionUpdates).toHaveLength(1);
      expect(getDwnEndpointStatus.alwaysCalledWith({ didUri: OWNER_DID, refresh: true })).toBe(true);
    });

    it('should retry unchanged routing after an update failure', async () => {
      const engine = createSyncStatusEngine();
      const refreshIdentity = sinon.stub(engine.sync, 'refreshIdentityRouting');
      refreshIdentity.onFirstCall().rejects(new Error('routing unavailable'));
      refreshIdentity.onSecondCall().callsFake(async (did): Promise<void> => {
        if (engine.options !== undefined) {
          engine.optionUpdates.push({ did, options: engine.options });
        }
      });
      sinon.stub(console, 'error');

      const { store } = await connectWithSync(engine);
      const initial = store.getSnapshot();
      expect(refreshIdentity.callCount).toBe(1);

      const retried = await store.refreshDwnEndpoints();
      expect(retried).toBe(initial);
      expect(refreshIdentity.callCount).toBe(2);

      await store.refreshDwnEndpoints();
      expect(refreshIdentity.callCount).toBe(2);
    });

    it('should surface routing failures before retrying an endpoint', async () => {
      const engine = createSyncStatusEngine();
      const { store } = await connectWithSync(engine);
      const refreshIdentity = sinon.stub(engine.sync, 'refreshIdentityRouting').rejects(new Error('routing unavailable'));
      const retryRemoteNow = sinon.stub(engine.sync, 'retryRemoteNow');
      sinon.stub(console, 'error');
      getDwnEndpointStatus.resolves(readyDwn('https://new-dwn.example'));

      const failedRefresh = await store.refreshDwnEndpoints();
      expect(failedRefresh.error?.message).toBe('routing unavailable');

      const failedRetry = await store.retryRemote('https://new-dwn.example');
      expect(failedRetry.error?.message).toBe('routing unavailable');
      expect(failedRetry.sync?.retryingRemoteEndpoint).toBeUndefined();
      expect(retryRemoteNow.called).toBe(false);
      expect(refreshIdentity.callCount).toBe(2);

      refreshIdentity.resolves();
      const recovered = await store.retryRemote('https://new-dwn.example');
      expect(recovered.error).toBeUndefined();
      expect(refreshIdentity.callCount).toBe(3);
      expect(retryRemoteNow.calledOnceWithExactly(OWNER_DID, 'https://new-dwn.example')).toBe(true);
    });

    it('should expose missing and failed resolution states without dropping routing on transient failure', async () => {
      const engine = createSyncStatusEngine();
      const { store } = await connectWithSync(engine);
      engine.optionUpdates.length = 0;

      getDwnEndpointStatus.resolves({
        status  : 'service-missing',
        didUri  : OWNER_DID,
        message : `DID '${OWNER_DID}' does not advertise a #dwn service.`,
      });
      await store.refreshDwnEndpoints();
      expect(store.getSnapshot().remoteDwn?.status).toBe('service-missing');
      expect(engine.optionUpdates).toHaveLength(1);

      engine.optionUpdates.length = 0;
      getDwnEndpointStatus.resolves({
        status          : 'resolution-failed',
        didUri          : OWNER_DID,
        message         : 'Resolver unavailable.',
        resolutionError : 'internalError',
      });
      await store.refreshDwnEndpoints();

      expect(store.getSnapshot().remoteDwn).toMatchObject({
        status  : 'resolution-failed',
        message : 'Resolver unavailable.',
      });
      expect(engine.optionUpdates).toHaveLength(0);
    });

    it('should filter and coalesce service-config delivery wakes into fresh resolutions', async () => {
      const engine = createSyncStatusEngine();
      const { store } = await connectWithSync(engine);
      getDwnEndpointStatus.resetHistory();
      engine.optionUpdates.length = 0;

      let resolveFirst!: (status: DwnEndpointResolution) => void;
      const firstRead = new Promise<DwnEndpointResolution>((resolve) => { resolveFirst = resolve; });
      getDwnEndpointStatus.onCall(0).returns(firstRead);
      getDwnEndpointStatus.onCall(1).resolves(readyDwn('https://latest-dwn.example'));

      engine.emit(serviceConfigNotice('did:dht:someone-else'));
      await Promise.resolve();
      expect(getDwnEndpointStatus.callCount).toBe(0);

      engine.emit(serviceConfigNotice());
      await waitFor(() => { expect(getDwnEndpointStatus.callCount).toBe(1); });
      engine.emit(serviceConfigNotice());
      engine.emit(serviceConfigNotice());
      expect(getDwnEndpointStatus.callCount).toBe(1);

      resolveFirst(readyDwn('https://superseded-dwn.example'));
      await waitFor(() => { expect(getDwnEndpointStatus.callCount).toBe(2); });
      await waitFor(() => {
        expect(store.getSnapshot().remoteDwn?.status).toBe('ready');
        expect((store.getSnapshot().remoteDwn as { endpoints: string[] }).endpoints)
          .toEqual(['https://latest-dwn.example']);
      });

      expect(getDwnEndpointStatus.alwaysCalledWith({ didUri: OWNER_DID, refresh: true })).toBe(true);
      expect(engine.optionUpdates).toHaveLength(1);
    });

    it('should discard a late fresh resolution after the exact session aborts', async () => {
      const engine = createSyncStatusEngine();
      const lifetime = new AbortController();
      const { store } = await connectWithSync(engine, { signal: lifetime.signal });
      getDwnEndpointStatus.resetHistory();
      engine.optionUpdates.length = 0;

      let resolveStatus!: (status: DwnEndpointResolution) => void;
      getDwnEndpointStatus.returns(new Promise<DwnEndpointResolution>((resolve) => { resolveStatus = resolve; }));
      engine.emit(serviceConfigNotice());
      await waitFor(() => { expect(getDwnEndpointStatus.calledOnce).toBe(true); });

      lifetime.abort();
      const aborted = store.getSnapshot();
      expect(aborted.remoteDwn).toBeUndefined();
      resolveStatus(readyDwn('https://stale-dwn.example'));
      await Promise.resolve();
      await Promise.resolve();

      expect(store.getSnapshot()).toBe(aborted);
      expect(engine.optionUpdates).toHaveLength(0);
    });
  });

  describe('initialize()', () => {
    it('should resolve disconnected when no previous session can be restored', async () => {
      const fake = createFakeAuth();
      const store = createStore({ auth: asAuth(fake) });

      const snapshot = await store.initialize();

      expect(snapshot.phase).toBe('disconnected');
      expect(snapshot.session).toBeUndefined();
      expect(snapshot.enbox).toBeUndefined();
      expect(snapshot.vaultLocked).toBe(false);
      expect(fake.restoreSession.calledOnce).toBe(true);
    });

    it('should report a locked vault when restore finds no session and the vault is locked', async () => {
      const fake = createFakeAuth();
      fake.state = 'locked';
      const store = createStore({ auth: asAuth(fake) });

      const snapshot = await store.initialize();

      expect(snapshot.phase).toBe('disconnected');
      expect(snapshot.vaultLocked).toBe(true);
    });

    it('should restore a previous session into a connected snapshot', async () => {
      const fake = createFakeAuth();
      const session = createSession({ name: 'Restored identity' });
      fake.restoreSession.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      const store = createStore({ auth: asAuth(fake) });

      const snapshot = await store.initialize();

      expect(snapshot.phase).toBe('connected');
      expect(snapshot.session).toBe(session);
      expect(snapshot.enbox).toBeInstanceOf(Enbox);
      expect(snapshot.session.did).toBe(OWNER_DID);
      expect(snapshot.session?.identity?.name).toBe('Restored identity');
      expect(snapshot.error).toBeUndefined();
      // Non-delegated session: no monitor, no delegated connection status.
      expect(snapshot.connection).toBeUndefined();
      expect(fake.startConnectionMonitor.called).toBe(false);
    });

    it('should forward restore options to AuthManager.restoreSession()', async () => {
      const fake = createFakeAuth();
      const onPasswordRequired = async (): Promise<string> => 'pw';
      const store = createStore({ auth: asAuth(fake), restore: { onPasswordRequired } });

      await store.initialize();

      expect(fake.restoreSession.firstCall.args[0]).toEqual({ onPasswordRequired });
    });

    it('should single-flight concurrent initialize calls onto the same promise', async () => {
      const fake = createFakeAuth();
      let resolveRestore!: (value: undefined) => void;
      fake.restoreSession.returns(new Promise((resolve) => { resolveRestore = resolve; }));
      const store = createStore({ auth: asAuth(fake) });

      const first = store.initialize();
      const second = store.initialize();

      expect(first).toBe(second);
      resolveRestore(undefined);
      const snapshot = await first;
      expect(snapshot.phase).toBe('disconnected');
      expect(fake.restoreSession.calledOnce).toBe(true);
    });

    it('should not re-run session restore once initialized', async () => {
      const fake = createFakeAuth();
      const store = createStore({ auth: asAuth(fake) });

      await store.initialize();
      const snapshot = await store.initialize();

      expect(snapshot).toBe(store.getSnapshot());
      expect(fake.restoreSession.calledOnce).toBe(true);
    });

    it('should map a failed bootstrap to the error phase and allow a retry', async () => {
      const fake = createFakeAuth();
      fake.restoreSession.onFirstCall().rejects(new Error('storage exploded'));
      fake.restoreSession.onSecondCall().resolves(undefined);
      const store = createStore({ auth: asAuth(fake) });

      const failed = await store.initialize();
      expect(failed.phase).toBe('error');
      expect(failed.error?.message).toBe('storage exploded');

      const retried = await store.initialize();
      expect(retried.phase).toBe('disconnected');
      expect(retried.error).toBeUndefined();
      expect(fake.restoreSession.callCount).toBe(2);
    });
  });

  describe('application lifecycle', () => {
    it('should reject an empty application manifest', () => {
      const application = defineApplicationManifest({ modules: [] });

      expect(() => createStore({ application })).toThrow(
        'createConnectionStore requires at least one application module'
      );
    });

    it('should project the registered manifest through delegated connect, refresh, and opted-in auto-refresh', async () => {
      const ensureReady = stubModuleReadiness();
      const fake = createFakeAuth();
      const session = createSession({ delegateDid: DELEGATE_DID });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      const store = createStore({
        application : APPLICATION,
        auth        : asAuth(fake),
        monitor     : { autoRefresh: {} },
      });

      await store.connect();

      expect(fake.connect.firstCall.args[0]).toEqual({ modules: APPLICATION_REQUESTS });
      expect(fake.startConnectionMonitor.firstCall.args[0].autoRefresh).toEqual({
        modules: APPLICATION_REQUESTS,
      });
      expect(ensureReady.firstCall.args[0]).toEqual({ application: APPLICATION, publish: false });

      const refreshedSession = createSession({ delegateDid: DELEGATE_DID, name: 'Refreshed identity' });
      fake.refresh.callsFake(async (): Promise<AgentSession> => {
        fake.session = refreshedSession;
        return refreshedSession;
      });

      await store.refresh();

      expect(fake.refresh.firstCall.args[0]).toEqual({ modules: APPLICATION_REQUESTS });
      expect(ensureReady.callCount).toBe(2);
    });

    describe('delegated manifest sync coverage', () => {
      it.each([
        [
          'require a registration for a manifest module whose permissions are omitted',
          DEFAULT_READ_APPLICATION,
          undefined,
          false,
        ],
        [
          'reject an otherwise complete registration owned by a different delegate',
          APPLICATION,
          { delegateDid: 'did:jwk:another-delegate', modules: 'all' },
          false,
        ],
        [
          'require explicit read scope when a write-only module is covered instead',
          MIXED_APPLICATION,
          { delegateDid: DELEGATE_DID, modules: [WriteOnlyDefinition.module] },
          false,
        ],
        [
          'not require sync coverage for a mixed manifest\'s write-only module',
          MIXED_APPLICATION,
          COVERED_REGISTRATION,
          true,
        ],
        [
          'treat a manifest with only write permissions as vacuously covered',
          WRITE_ONLY_APPLICATION,
          undefined,
          true,
        ],
      ] as const)('should %s', async (_name, application, registration, shouldConnect) => {
        const engine = createSyncStatusEngine();
        engine.options = registration;
        const { auth, ensureReady, session, store } = createManifestSyncStore(engine, application);

        const snapshot = await store.connect();

        expect(snapshot.phase).toBe(shouldConnect ? 'connected' : 'disconnected');
        expect(snapshot.walletReapprovalRequired).toBe(shouldConnect ? undefined : true);
        expect(ensureReady.calledOnce).toBe(shouldConnect);
        if (!shouldConnect) {
          expect(snapshot.session).toBeUndefined();
          expect(snapshot.enbox).toBeUndefined();
          expect(snapshot.error?.name).toBe('ManifestSyncRegistrationCoverageError');
          expect(auth.session).toBe(session);
          expect(auth.disconnect.called).toBe(false);
          expect(auth.startConnectionMonitor.called).toBe(false);
          expect(engine.listenerCount()).toBe(0);
        }
      });

      it('should bypass the coverage gate for owner sessions and write-only manifests', async () => {
        getIdentitySyncStatus.rejects(new Error('sync status unavailable'));
        const ensureReady = stubModuleReadiness();
        const ownerAuth = createFakeAuth();
        const ownerSession = createSession();
        ownerAuth.connectVault.callsFake(async (): Promise<AgentSession> => {
          ownerAuth.session = ownerSession;
          return ownerSession;
        });
        const ownerStore = createStore({ application: APPLICATION, auth: asAuth(ownerAuth) });

        const owner = await ownerStore.connectVault();

        expect(owner.phase).toBe('connected');
        expect(owner.walletReapprovalRequired).toBeUndefined();
        expect(ensureReady.calledOnce).toBe(true);

        const writeOnlyAuth = createFakeAuth();
        const writeOnlySession = createSession({ delegateDid: DELEGATE_DID });
        writeOnlyAuth.connect.callsFake(async (): Promise<AgentSession> => {
          writeOnlyAuth.session = writeOnlySession;
          return writeOnlySession;
        });
        const writeOnlyStore = createStore({ application: WRITE_ONLY_APPLICATION, auth: asAuth(writeOnlyAuth) });

        const writeOnly = await writeOnlyStore.connect();

        expect(writeOnly.phase).toBe('connected');
        expect(writeOnly.walletReapprovalRequired).toBeUndefined();
      });

      it('should connect with valid coverage before surfacing an initial sync-status failure', async () => {
        const engine = createSyncStatusEngine();
        engine.options = { delegateDid: DELEGATE_DID, modules: 'all' };
        let rejectStatus!: (error: Error) => void;
        const statusRead = new Promise<ReplicationLinkSnapshot[]>((_resolve, reject) => { rejectStatus = reject; });
        engine.readLinks = (): Promise<ReplicationLinkSnapshot[]> => statusRead;
        const { auth, ensureReady, session, store } = createManifestSyncStore(engine);

        const snapshot = await store.connect();

        expect(snapshot.phase).toBe('connected');
        expect(snapshot.walletReapprovalRequired).toBeUndefined();
        expect(auth.session).toBe(session);
        expect(auth.disconnect.called).toBe(false);
        expect(ensureReady.calledOnce).toBe(true);
        expect(engine.listenerCount()).toBe(1);

        rejectStatus(new Error('status read failed'));
        await waitFor(() => { expect(store.getSnapshot().sync?.state).toBe('error'); });
        expect(store.getSnapshot().sync?.error?.message).toBe('status read failed');
      });

      it('should recover a hidden repairable session through refresh', async () => {
        const enboxes: Enbox[] = [];
        const engine = createSyncStatusEngine();
        engine.options = undefined;
        const { auth, session, store } = createManifestSyncStore(engine, APPLICATION, enboxes);
        const rejected = await store.connect();
        expect(rejected.walletReapprovalRequired).toBe(true);
        expect(auth.session).toBe(session);

        const refreshedSession = createSession({
          agent       : agentWithSync(engine.sync),
          delegateDid : DELEGATE_DID,
          name        : 'Reapproved identity',
        });
        auth.refresh.callsFake(async (): Promise<AgentSession> => {
          engine.options = COVERED_REGISTRATION;
          auth.session = refreshedSession;
          return refreshedSession;
        });

        const refreshed = await store.refresh();

        expect(refreshed.phase).toBe('connected');
        expect(refreshed.session).toBe(refreshedSession);
        expect(refreshed.walletReapprovalRequired).toBeUndefined();
        expect(refreshed.error).toBeUndefined();
        expect(auth.disconnect.called).toBe(false);
        expect(enboxes).toHaveLength(2);
        expect((enboxes[0] as any)._lifetimeSignal.aborted).toBe(true);
      });

      it('should clear a repaired coverage reason when independent readiness fails', async () => {
        const engine = createSyncStatusEngine();
        engine.options = undefined;
        const { auth, ensureReady, store } = createManifestSyncStore(engine);
        await store.connect();
        const refreshedSession = createSession({
          agent       : agentWithSync(engine.sync),
          delegateDid : DELEGATE_DID,
          name        : 'Covered replacement',
        });
        auth.refresh.callsFake(async (): Promise<AgentSession> => {
          engine.options = COVERED_REGISTRATION;
          auth.session = refreshedSession;
          return refreshedSession;
        });
        const readinessError = new ModuleReadinessError({
          cause     : new Error('local module store unavailable'),
          operation : 'install',
          module    : ApplicationDefinition.module,
          targetDid : OWNER_DID,
        });
        ensureReady.rejects(readinessError);

        const failed = await store.refresh();

        expect(failed.phase).toBe('error');
        expect(failed.error).toBe(readinessError);
        expect(failed.walletReapprovalRequired).toBeUndefined();
        expect(failed.session).toBeUndefined();
        expect(failed.enbox).toBeUndefined();
        expect(auth.session).toBe(refreshedSession);
        expect(auth.disconnect.called).toBe(false);
      });

      it.each([
        [
          'is denied',
          (): Error => new ConnectDeniedError('Refresh denied'),
          'disconnected',
          true,
        ],
        [
          'fails before replacement',
          (): Error => new Error('wallet transport unavailable'),
          'error',
          false,
        ],
      ] as const)(
        'should preserve the coverage reason when refresh %s',
        async (_name, createError, phase, denied) => {
          const engine = createSyncStatusEngine();
          engine.options = undefined;
          const { auth, session, store } = createManifestSyncStore(engine);
          await store.connect();
          const error = createError();
          auth.refresh.rejects(error);

          const snapshot = await store.refresh();

          expect(snapshot.phase).toBe(phase);
          expect(snapshot.error?.message).toBe(error.message);
          expect(snapshot.walletReapprovalRequired).toBe(true);
          expect(isConnectDeniedError(snapshot.error)).toBe(denied);
          expect(auth.session).toBe(session);
          expect(auth.disconnect.called).toBe(false);
        }
      );

      it('should synchronously hide and close a published facade when live coverage is lost', async () => {
        const enboxes: Enbox[] = [];
        const engine = createSyncStatusEngine();
        engine.options = COVERED_REGISTRATION;
        const { auth, session, store } = createManifestSyncStore(engine, APPLICATION, enboxes);
        const connected = await store.connect();
        if (connected.phase !== 'connected') {
          throw connected.error ?? new Error('Expected a connected delegate session.');
        }
        const publishedEnbox = connected.enbox;

        engine.options = UNCOVERED_REGISTRATION;
        emitRegistrationChange(engine, engine.options, session.did);

        const hidden = store.getSnapshot();
        expect(hidden.phase).toBe('disconnected');
        expect(hidden.session).toBeUndefined();
        expect(hidden.enbox).toBeUndefined();
        expect(hidden.walletReapprovalRequired).toBe(true);
        expect(hidden.error?.name).toBe('ManifestSyncRegistrationCoverageError');
        expect(auth.session).toBe(session);
        expect(auth.disconnect.called).toBe(false);
        expect(auth.stopMonitorSpy.calledOnce).toBe(true);
        expect((publishedEnbox as any)._lifetimeSignal.aborted).toBe(true);
        expect(engine.listenerCount()).toBe(0);
      });

      it('should repair a coverage-hidden retained session when connect is retried', async () => {
        const engine = createSyncStatusEngine();
        engine.options = COVERED_REGISTRATION;
        const { auth, session, store } = createManifestSyncStore(engine);
        await store.connect();
        engine.options = UNCOVERED_REGISTRATION;
        emitRegistrationChange(engine, engine.options, session.did);
        expect(store.getSnapshot().phase).toBe('disconnected');

        engine.options = COVERED_REGISTRATION;
        const snapshot = await store.connect();

        expect(snapshot.phase).toBe('connected');
        expect(snapshot.session).toBe(session);
        expect(auth.connect.calledOnce).toBe(true);
        expect(auth.refresh.calledOnceWithExactly({ modules: APPLICATION_REQUESTS })).toBe(true);
      });

      it('should repair an expired retained session when connect is retried', async () => {
        const auth = createFakeAuth();
        const session = createSession({ delegateDid: DELEGATE_DID });
        auth.connect.callsFake(async (): Promise<AgentSession> => {
          auth.session = session;
          return session;
        });
        auth.refresh.resolves(session);
        const store = createStore({ auth: asAuth(auth) });
        await store.connect();
        auth.emitter.emit('connection-expired', {
          status: { ...ACTIVE_STATUS, state: 'expired', secondsUntilExpiry: -1 },
        });

        const snapshot = await store.connect();

        expect(snapshot.phase).toBe('connected');
        expect(snapshot.session).toBe(session);
        expect(snapshot.walletReapprovalRequired).toBeUndefined();
        expect(auth.connect.calledOnce).toBe(true);
        expect(auth.refresh.calledOnceWithExactly({ modules: APPLICATION_REQUESTS })).toBe(true);
      });

      it('should not restart the monitor after live coverage drops during initial remote refresh', async () => {
        const engine = createSyncStatusEngine();
        engine.options = COVERED_REGISTRATION;
        const { auth, session, store } = createManifestSyncStore(engine);
        let resolveRemoteDwn!: (status: DwnEndpointResolution) => void;
        getDwnEndpointStatus.resetHistory();
        getDwnEndpointStatus.returns(new Promise((resolve) => { resolveRemoteDwn = resolve; }));

        const connecting = store.connect();
        await waitFor(() => {
          expect(store.getSnapshot().phase).toBe('connected');
          expect(getDwnEndpointStatus.calledOnce).toBe(true);
        });
        engine.options = UNCOVERED_REGISTRATION;
        emitRegistrationChange(engine, engine.options, session.did);
        expect(store.getSnapshot().walletReapprovalRequired).toBe(true);
        expect(auth.startConnectionMonitor.called).toBe(false);

        resolveRemoteDwn(readyDwn());
        const snapshot = await connecting;

        expect(snapshot.phase).toBe('disconnected');
        expect(snapshot.walletReapprovalRequired).toBe(true);
        expect(auth.startConnectionMonitor.called).toBe(false);
      });

      it('should not let a queued active connection status repopulate a coverage-hidden snapshot', async () => {
        const engine = createSyncStatusEngine();
        engine.options = COVERED_REGISTRATION;
        const { auth, session, store } = createManifestSyncStore(engine);
        let resolveStatus!: (status: ConnectionStatus) => void;
        auth.getConnectionStatus.returns(new Promise((resolve) => { resolveStatus = resolve; }));

        const connecting = store.connect();
        await waitFor(() => { expect(auth.getConnectionStatus.calledOnce).toBe(true); });
        engine.options = UNCOVERED_REGISTRATION;
        emitRegistrationChange(engine, engine.options, session.did);
        resolveStatus(ACTIVE_STATUS);
        const snapshot = await connecting;

        expect(snapshot.phase).toBe('disconnected');
        expect(snapshot.connection).toBeUndefined();
        expect(snapshot.walletReapprovalRequired).toBe(true);

        auth.emitter.emit('connection-expiring', { status: ACTIVE_STATUS });
        expect(store.getSnapshot().connection).toBeUndefined();
        expect(store.getSnapshot().walletReapprovalRequired).toBe(true);
      });

      it('should keep a sufficiently covered live session when a status refresh fails', async () => {
        const engine = createSyncStatusEngine();
        engine.options = COVERED_REGISTRATION;
        const { session, store } = createManifestSyncStore(engine);
        await store.connect();
        await waitFor(() => { expect(engine.settledLinkReads).toBeGreaterThanOrEqual(2); });
        engine.readLinks = (): Promise<ReplicationLinkSnapshot[]> => Promise.reject(new Error('transient read'));

        emitRegistrationChange(engine, engine.options, session.did);
        await waitFor(() => { expect(store.getSnapshot().sync?.state).toBe('error'); });

        expect(store.getSnapshot().phase).toBe('connected');
        expect(store.getSnapshot().session).toBe(session);
        expect(store.getSnapshot().walletReapprovalRequired).toBeUndefined();
      });

      it('should trail a registration wake that lands during the initial registration read', async () => {
        const engine = createSyncStatusEngine();
        engine.options = COVERED_REGISTRATION;
        let resolveFirstRead!: (options: SyncIdentityOptions | undefined) => void;
        const readOptions = sinon.stub(engine.sync, 'getIdentityOptions');
        readOptions.onFirstCall().returns(new Promise((resolve) => { resolveFirstRead = resolve; }));
        readOptions.onSecondCall().callsFake(async (): Promise<SyncIdentityOptions | undefined> => engine.options);
        const { ensureReady, session, store } = createManifestSyncStore(engine);

        const connecting = store.connect();
        await waitFor(() => { expect(readOptions.calledOnce).toBe(true); });
        engine.options = UNCOVERED_REGISTRATION;
        emitRegistrationChange(engine, engine.options, session.did);
        resolveFirstRead(COVERED_REGISTRATION);
        const snapshot = await connecting;

        expect(readOptions.callCount).toBe(2);
        expect(snapshot.phase).toBe('disconnected');
        expect(snapshot.walletReapprovalRequired).toBe(true);
        expect(ensureReady.called).toBe(false);
      });

      it('should skip stale readiness when auth replaces a candidate during its registration read', async () => {
        const enboxes: Enbox[] = [];
        const engine = createSyncStatusEngine();
        engine.options = COVERED_REGISTRATION;
        let resolveOptions!: (options: SyncIdentityOptions | undefined) => void;
        const readOptions = sinon.stub(engine.sync, 'getIdentityOptions').returns(
          new Promise((resolve) => { resolveOptions = resolve; }),
        );
        const { auth, ensureReady, store } = createManifestSyncStore(engine, APPLICATION, enboxes);

        const connecting = store.connect();
        await waitFor(() => { expect(readOptions.calledOnce).toBe(true); });
        const replacement = createSession({
          did  : 'did:dht:replacement',
          name : 'Replacement owner',
        });
        auth.session = replacement;
        resolveOptions(COVERED_REGISTRATION);
        const snapshot = await connecting;

        expect(snapshot.phase).toBe('connected');
        expect(snapshot.session).toBe(replacement);
        expect(ensureReady.calledOnce).toBe(true);
        expect(enboxes).toHaveLength(2);
        expect((enboxes[0] as any)._lifetimeSignal.aborted).toBe(true);
      });

      it('should revalidate a registration wake that lands during readiness', async () => {
        const engine = createSyncStatusEngine();
        engine.options = COVERED_REGISTRATION;
        const readOptions = sinon.stub(engine.sync, 'getIdentityOptions')
          .callsFake(async (): Promise<SyncIdentityOptions | undefined> => engine.options);
        const { ensureReady, session, store } = createManifestSyncStore(engine);
        let resolveReadiness!: () => void;
        ensureReady.returns(new Promise<void>((resolve) => { resolveReadiness = resolve; }));

        const connecting = store.connect();
        await waitFor(() => { expect(ensureReady.calledOnce).toBe(true); });
        engine.options = UNCOVERED_REGISTRATION;
        emitRegistrationChange(engine, engine.options, session.did);
        resolveReadiness();
        const snapshot = await connecting;

        expect(snapshot.phase).toBe('disconnected');
        expect(snapshot.walletReapprovalRequired).toBe(true);
        expect(snapshot.session).toBeUndefined();
        expect(readOptions.callCount).toBe(2);
      });

      it('should preserve coverage-loss precedence when readiness also fails', async () => {
        const engine = createSyncStatusEngine();
        engine.options = COVERED_REGISTRATION;
        const { ensureReady, session, store } = createManifestSyncStore(engine);
        let rejectReadiness!: (error: Error) => void;
        ensureReady.returns(new Promise<void>((_resolve, reject) => { rejectReadiness = reject; }));

        const connecting = store.connect();
        await waitFor(() => { expect(ensureReady.calledOnce).toBe(true); });
        engine.options = UNCOVERED_REGISTRATION;
        emitRegistrationChange(engine, engine.options, session.did);
        rejectReadiness(new Error('independent readiness failure'));
        const snapshot = await connecting;

        expect(snapshot.phase).toBe('disconnected');
        expect(snapshot.walletReapprovalRequired).toBe(true);
        expect(snapshot.error?.name).toBe('ManifestSyncRegistrationCoverageError');
      });

      it('should re-read a registration wake queued between trailing validation and its caller', async () => {
        const engine = createSyncStatusEngine();
        engine.options = COVERED_REGISTRATION;
        const created = createManifestSyncStore(engine);
        const { session } = created;
        const readOptions = sinon.stub(engine.sync, 'getIdentityOptions');
        readOptions.onFirstCall().resolves(COVERED_REGISTRATION);
        readOptions.onSecondCall().callsFake(async (): Promise<SyncIdentityOptions | undefined> => {
          queueMicrotask((): void => {
            queueMicrotask((): void => {
              engine.options = UNCOVERED_REGISTRATION;
              emitRegistrationChange(engine, UNCOVERED_REGISTRATION, session.did);
            });
          });
          return COVERED_REGISTRATION;
        });
        readOptions.onThirdCall().callsFake(async (): Promise<SyncIdentityOptions | undefined> => engine.options);
        let resolveReadiness!: () => void;
        created.ensureReady.returns(new Promise<void>((resolve) => { resolveReadiness = resolve; }));

        const connecting = created.store.connect();
        await waitFor(() => { expect(created.ensureReady.calledOnce).toBe(true); });
        emitRegistrationChange(engine, COVERED_REGISTRATION, session.did);
        resolveReadiness();
        const snapshot = await connecting;

        expect(readOptions.callCount).toBe(3);
        expect(snapshot.phase).toBe('disconnected');
        expect(snapshot.walletReapprovalRequired).toBe(true);
      });

      it('should retain a registration loss queued while readiness rejection resumes', async () => {
        const engine = createSyncStatusEngine();
        engine.options = COVERED_REGISTRATION;
        const created = createManifestSyncStore(engine);
        const { auth, session } = created;
        const readOptions = sinon.stub(engine.sync, 'getIdentityOptions');
        readOptions.onFirstCall().resolves(COVERED_REGISTRATION);
        readOptions.onSecondCall().callsFake(async (): Promise<SyncIdentityOptions | undefined> => {
          queueMicrotask((): void => {
            queueMicrotask((): void => {
              queueMicrotask((): void => {
                engine.options = UNCOVERED_REGISTRATION;
                emitRegistrationChange(engine, UNCOVERED_REGISTRATION, session.did);
              });
            });
          });
          return COVERED_REGISTRATION;
        });
        const readinessError = new ModuleReadinessError({
          cause     : new Error('local module store unavailable'),
          operation : 'install',
          module    : ApplicationDefinition.module,
          targetDid : OWNER_DID,
        });
        let rejectReadiness!: (error: Error) => void;
        created.ensureReady.returns(new Promise<void>((_resolve, reject) => { rejectReadiness = reject; }));

        const connecting = created.store.connect();
        await waitFor(() => { expect(created.ensureReady.calledOnce).toBe(true); });
        emitRegistrationChange(engine, COVERED_REGISTRATION, session.did);
        rejectReadiness(readinessError);
        const snapshot = await connecting;

        expect(readOptions.callCount).toBe(2);
        expect(snapshot.phase).toBe('disconnected');
        expect(snapshot.error).toBe(readinessError);
        expect(snapshot.walletReapprovalRequired).toBe(true);
        expect(auth.session).toBe(session);
        expect(auth.disconnect.called).toBe(false);
      });

      it('should follow a replacement that lands during the trailing coverage read', async () => {
        const enboxes: Enbox[] = [];
        const engine = createSyncStatusEngine();
        engine.options = COVERED_REGISTRATION;
        let resolveTrailingRead!: (options: SyncIdentityOptions | undefined) => void;
        const readOptions = sinon.stub(engine.sync, 'getIdentityOptions');
        readOptions.onFirstCall().resolves(COVERED_REGISTRATION);
        readOptions.onSecondCall().returns(new Promise((resolve) => { resolveTrailingRead = resolve; }));
        const { auth, ensureReady, session, store } = createManifestSyncStore(engine, APPLICATION, enboxes);
        let resolveReadiness!: () => void;
        ensureReady.onFirstCall().returns(new Promise<void>((resolve) => { resolveReadiness = resolve; }));

        const connecting = store.connect();
        await waitFor(() => { expect(ensureReady.calledOnce).toBe(true); });
        emitRegistrationChange(engine, COVERED_REGISTRATION, session.did);
        resolveReadiness();
        await waitFor(() => { expect(readOptions.calledTwice).toBe(true); });

        const replacement = createSession({
          did  : 'did:dht:trailing-replacement',
          name : 'Trailing replacement owner',
        });
        auth.session = replacement;
        resolveTrailingRead(COVERED_REGISTRATION);
        const snapshot = await connecting;

        expect(snapshot.phase).toBe('connected');
        expect(snapshot.session).toBe(replacement);
        expect(ensureReady.callCount).toBe(2);
        expect(enboxes).toHaveLength(2);
        expect((enboxes[0] as any)._lifetimeSignal.aborted).toBe(true);
      });

      it('should release a provisional listener when a candidate aborts during hung readiness', async () => {
        const engine = createSyncStatusEngine();
        engine.options = COVERED_REGISTRATION;
        const lifetime = new AbortController();
        const { ensureReady, store } = createManifestSyncStore(engine, APPLICATION, [], lifetime.signal);
        let resolveReadiness!: () => void;
        ensureReady.returns(new Promise<void>((resolve) => { resolveReadiness = resolve; }));

        const connecting = store.connect();
        await waitFor(() => { expect(ensureReady.calledOnce).toBe(true); });
        expect(engine.listenerCount()).toBe(1);

        lifetime.abort();

        expect(engine.listenerCount()).toBe(0);
        resolveReadiness();
        const snapshot = await connecting;
        expect(snapshot.phase).toBe('disconnected');
        expect(snapshot.session).toBeUndefined();
      });
    });

    it('should keep hosted readiness opt-in for an owner without a DWN service', async () => {
      (Enbox.fromSession as sinon.SinonStub).restore();
      const identity = await testHarness.agent.identity.create({
        metadata  : { name: 'Local owner' },
        didMethod : 'jwk',
      });
      const session = new AgentSession({
        agent    : testHarness.agent,
        did      : identity.did.uri,
        identity : { didUri: identity.did.uri, name: identity.metadata.name },
        signal   : new AbortController().signal,
      });
      const localAuth = createFakeAuth();
      localAuth.connectVault.callsFake(async (): Promise<AgentSession> => {
        localAuth.session = session;
        return session;
      });
      const localStore = createStore({ application: APPLICATION, auth: asAuth(localAuth) });

      const connected = await localStore.connectVault();

      if (connected.phase !== 'connected') {
        throw connected.error ?? new Error('Expected a connected owner session.');
      }
      expect((await connected.enbox.using(ApplicationModule).verifyInstalled()).status).toBe('up-to-date');
      await localStore.dispose();

      const hostedAuth = createFakeAuth();
      hostedAuth.connectVault.callsFake(async (): Promise<AgentSession> => {
        hostedAuth.session = session;
        return session;
      });
      const hostedStore = createStore({
        application            : APPLICATION,
        auth                   : asAuth(hostedAuth),
        requireHostedReadiness : true,
      });

      const failed = await hostedStore.connectVault();

      expect(failed.phase).toBe('error');
      expect(failed.error).toBeInstanceOf(ModuleReadinessError);
      expect(failed.error).toMatchObject({ operation: 'publish' });
      expect(failed.session).toBeUndefined();
    });

    it('should keep a restored session private until application readiness completes', async () => {
      const ensureReady = stubModuleReadiness();
      let resolveReadiness!: () => void;
      ensureReady.returns(new Promise<void>((resolve) => { resolveReadiness = resolve; }));
      const fake = createFakeAuth();
      const session = createSession();
      fake.restoreSession.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      const store = createStore({ application: APPLICATION, auth: asAuth(fake) });
      const phases: ConnectionSnapshot['phase'][] = [];
      store.subscribe((snapshot) => { phases.push(snapshot.phase); });

      const initializing = store.initialize();
      await waitFor(() => { expect(ensureReady.calledOnce).toBe(true); });

      expect(store.getSnapshot().phase).toBe('initializing');
      expect(store.getSnapshot().session).toBeUndefined();
      expect(store.getSnapshot().enbox).toBeUndefined();
      expect(phases).not.toContain('connected');

      resolveReadiness();
      const snapshot = await initializing;

      expect(snapshot.phase).toBe('connected');
      expect(snapshot.session).toBe(session);
      expect(snapshot.enbox).toBeInstanceOf(Enbox);
    });

    it('should close an unpublished readiness facade immediately on dispose', async () => {
      const enboxes: Enbox[] = [];
      const ensureReady = stubModuleReadiness(enboxes);
      let resolveReadiness!: () => void;
      ensureReady.returns(new Promise<void>((resolve) => { resolveReadiness = resolve; }));
      const fake = createFakeAuth();
      fake.connect.rejects(new ConnectDeniedError('Denied'));
      const session = createSession();
      const store = createStore({ application: APPLICATION, auth: asAuth(fake) });

      // Rest on the exact terminal snapshot dispose() will apply, then start
      // an external candidate whose readiness never settles.
      await store.connect();
      await store.disconnect();
      fake.session = session;
      fake.emitter.emit('session-start', {});
      await waitFor(() => { expect(enboxes).toHaveLength(1); });
      await store.dispose();

      expect((enboxes[0] as any)._lifetimeSignal.aborted).toBe(true);
      expect(store.getSnapshot().session).toBeUndefined();
      expect(store.getSnapshot().enbox).toBeUndefined();

      resolveReadiness();
      await Promise.resolve();
    });

    it('should let the latest external session supersede a hung readiness candidate', async () => {
      const enboxes: Enbox[] = [];
      const ensureReady = stubModuleReadiness(enboxes);
      let resolveFirstReadiness!: () => void;
      ensureReady.onFirstCall().returns(new Promise<void>((resolve) => { resolveFirstReadiness = resolve; }));
      const fake = createFakeAuth();
      const store = createStore({ application: APPLICATION, auth: asAuth(fake) });
      await store.initialize();
      const firstSession = createSession({ did: 'did:dht:first-external' });
      const latestSession = createSession({ did: 'did:dht:latest-external' });

      fake.session = firstSession;
      fake.emitter.emit('session-start', {});
      await waitFor(() => { expect(ensureReady.calledOnce).toBe(true); });
      fake.session = latestSession;
      fake.emitter.emit('session-start', {});

      await waitFor(() => { expect(store.getSnapshot().session).toBe(latestSession); });
      expect(ensureReady.callCount).toBe(2);
      expect((enboxes[1] as any)._lifetimeSignal.aborted).toBe(false);

      resolveFirstReadiness();
      await waitFor(() => { expect((enboxes[0] as any)._lifetimeSignal.aborted).toBe(true); });
      expect(store.getSnapshot().session).toBe(latestSession);
      expect(store.getSnapshot().enbox).toBe(enboxes[1]);
      expect(ensureReady.callCount).toBe(2);
    });

    it('should ready a replacement session instead of failing on the superseded candidate', async () => {
      const enboxes: Enbox[] = [];
      const ensureReady = stubModuleReadiness(enboxes);
      let rejectReadiness!: (error: Error) => void;
      ensureReady.onFirstCall().returns(new Promise<void>((_resolve, reject) => { rejectReadiness = reject; }));
      const fake = createFakeAuth();
      const firstSession = createSession({ name: 'First identity' });
      const replacementSession = createSession({ did: 'did:dht:replacement', name: 'Replacement identity' });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = firstSession;
        return firstSession;
      });
      const store = createStore({ application: APPLICATION, auth: asAuth(fake) });

      const connecting = store.connect();
      await waitFor(() => { expect(ensureReady.calledOnce).toBe(true); });
      fake.session = replacementSession;
      rejectReadiness(new Error('superseded readiness failed'));
      const snapshot = await connecting;

      expect(snapshot.phase).toBe('connected');
      expect(snapshot.session).toBe(replacementSession);
      expect(ensureReady.callCount).toBe(2);
      expect((enboxes[0] as any)._lifetimeSignal.aborted).toBe(true);
      expect(snapshot.enbox).toBe(enboxes[1]);
      expect(fake.disconnect.called).toBe(false);
    });

    it('should fail closed, stop the old monitor, and retain a retryable session when readiness fails', async () => {
      const enboxes: Enbox[] = [];
      const ensureReady = stubModuleReadiness(enboxes);
      const readinessError = new ModuleReadinessError({
        cause     : new Error('hosted DWN unavailable'),
        operation : 'install',
        module    : ApplicationDefinition.module,
        targetDid : OWNER_DID,
      });
      ensureReady.onSecondCall().rejects(readinessError);
      const fake = createFakeAuth();
      const session = createSession({ delegateDid: DELEGATE_DID });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      const store = createStore({ application: APPLICATION, auth: asAuth(fake) });
      await store.connect();

      const replacementSession = createSession({ delegateDid: DELEGATE_DID, name: 'Replacement identity' });
      fake.refresh.callsFake(async (): Promise<AgentSession> => {
        fake.session = replacementSession;
        return replacementSession;
      });

      const snapshot = await store.refresh();

      expect(snapshot.phase).toBe('error');
      expect(snapshot.error).toBe(readinessError);
      expect(snapshot.session).toBeUndefined();
      expect(snapshot.enbox).toBeUndefined();
      expect(fake.session).toBe(replacementSession);
      expect(fake.disconnect.called).toBe(false);
      expect(fake.stopMonitorSpy.calledOnce).toBe(true);
      expect(fake.startConnectionMonitor.calledOnce).toBe(true);
      expect(enboxes).toHaveLength(2);
      expect(enboxes.every((enbox) => (enbox as any)._lifetimeSignal.aborted)).toBe(true);

      fake.refresh.rejects(new ConnectDeniedError('Refresh denied'));
      const denied = await store.refresh();
      expect(denied.phase).toBe('disconnected');
      expect(denied.session).toBeUndefined();
      expect(denied.enbox).toBeUndefined();
    });

    it('should hide an aborted previous session while an external replacement is readied', async () => {
      const ensureReady = stubModuleReadiness();
      let resolveReadiness!: () => void;
      ensureReady.onSecondCall().returns(new Promise<void>((resolve) => { resolveReadiness = resolve; }));
      const fake = createFakeAuth();
      const previousLifetime = new AbortController();
      const previousSession = createSession({ delegateDid: DELEGATE_DID, signal: previousLifetime.signal });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = previousSession;
        return previousSession;
      });
      const store = createStore({ application: APPLICATION, auth: asAuth(fake) });
      await store.connect();

      const replacementSession = createSession({ delegateDid: DELEGATE_DID, name: 'Replacement identity' });
      previousLifetime.abort();
      fake.session = replacementSession;
      fake.emitter.emit('session-start', {});
      await waitFor(() => { expect(ensureReady.callCount).toBe(2); });

      expect(store.getSnapshot().phase).toBe('connecting');
      expect(store.getSnapshot().session).toBeUndefined();
      expect(store.getSnapshot().enbox).toBeUndefined();

      resolveReadiness();
      await waitFor(() => { expect(store.getSnapshot().session).toBe(replacementSession); });
      expect(store.getSnapshot().phase).toBe('connected');
    });

    it('should not publish a candidate whose lifetime ends during readiness', async () => {
      const ensureReady = stubModuleReadiness();
      let resolveReadiness!: () => void;
      ensureReady.returns(new Promise<void>((resolve) => { resolveReadiness = resolve; }));
      const fake = createFakeAuth();
      const lifetime = new AbortController();
      const session = createSession({ delegateDid: DELEGATE_DID, signal: lifetime.signal });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      const store = createStore({ application: APPLICATION, auth: asAuth(fake) });

      const connecting = store.connect();
      await waitFor(() => { expect(ensureReady.calledOnce).toBe(true); });
      lifetime.abort();
      resolveReadiness();
      const snapshot = await connecting;

      expect(snapshot.phase).toBe('disconnected');
      expect(snapshot.session).toBeUndefined();
      expect(snapshot.enbox).toBeUndefined();
      expect(fake.startConnectionMonitor.called).toBe(false);
    });

    it('should surface wallet reapproval without exposing the rejected delegate session', async () => {
      const ensureReady = stubModuleReadiness();
      ensureReady.rejects(new ModuleReadinessError({
        cause     : new WalletReapprovalRequiredError(ApplicationDefinition.module, 'is stale.'),
        operation : 'install',
        module    : ApplicationDefinition.module,
        targetDid : OWNER_DID,
      }));
      const fake = createFakeAuth();
      const session = createSession({ delegateDid: DELEGATE_DID });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      fake.disconnect.callsFake(async (): Promise<void> => {
        fake.session = undefined;
      });
      const store = createStore({ application: APPLICATION, auth: asAuth(fake) });

      const snapshot = await store.connect();

      expect(snapshot.phase).toBe('disconnected');
      expect(snapshot.walletReapprovalRequired).toBe(true);
      expect(snapshot.session).toBeUndefined();
      expect(snapshot.enbox).toBeUndefined();
      expect(fake.disconnect.firstCall.args[0]).toEqual({ clearStorage: false });
    });
  });

  describe('connect() / connectVault()', () => {
    it('should pass through the connecting phase and land connected with a seeded delegated status', async () => {
      const fake = createFakeAuth();
      const session = createSession({ delegateDid: DELEGATE_DID });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      const store = createStore({ auth: asAuth(fake) });
      const phases: ConnectionSnapshot['phase'][] = [];
      store.subscribe((snapshot) => { phases.push(snapshot.phase); });

      const snapshot = await store.connect();

      expect(phases[0]).toBe('connecting');
      expect(phases.at(-1)).toBe('connected');
      expect(snapshot.phase).toBe('connected');
      expect(snapshot.session).toBe(session);
      expect(snapshot.enbox).toBeInstanceOf(Enbox);
      expect(snapshot.connection?.state).toBe('active');
      expect(snapshot.walletReapprovalRequired).toBeUndefined();
      expect(fake.connect.firstCall.args[0]).toEqual({ modules: APPLICATION_REQUESTS });
      expect(fake.startConnectionMonitor.calledOnce).toBe(true);
    });

    it('should forward monitor options and reuse them for the status seed', async () => {
      const fake = createFakeAuth();
      const session = createSession({ delegateDid: DELEGATE_DID });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      const store = createStore({
        auth    : asAuth(fake),
        monitor : { checkRevoked: false, expiringSoonThresholdSeconds: 120, intervalMs: 1234 },
      });

      await store.connect();

      expect(fake.startConnectionMonitor.firstCall.args[0]).toEqual({
        checkRevoked                 : false,
        expiringSoonThresholdSeconds : 120,
        intervalMs                   : 1234,
      });
      expect(fake.getConnectionStatus.firstCall.args[0]).toEqual({
        checkRevoked                 : false,
        expiringSoonThresholdSeconds : 120,
      });
    });

    it('should not start a monitor when monitoring is disabled but still seed the status', async () => {
      const fake = createFakeAuth();
      const session = createSession({ delegateDid: DELEGATE_DID });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      const store = createStore({ auth: asAuth(fake), monitor: false });

      const snapshot = await store.connect();

      expect(fake.startConnectionMonitor.called).toBe(false);
      expect(snapshot.connection?.state).toBe('active');
    });

    it('should keep the connection field unset for non-delegated vault sessions', async () => {
      const fake = createFakeAuth();
      const session = createSession();
      fake.connectVault.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      const store = createStore({ auth: asAuth(fake) });

      const snapshot = await store.connectVault({ createIdentity: true });

      expect(snapshot.phase).toBe('connected');
      expect(snapshot.connection).toBeUndefined();
      expect(fake.getConnectionStatus.called).toBe(false);
      expect(fake.connectVault.firstCall.args[0]).toEqual({ createIdentity: true });
    });

    it('should resolve a denied connect as disconnected with a typed ConnectDeniedError', async () => {
      const fake = createFakeAuth();
      fake.connect.rejects(new ConnectDeniedError());
      const store = createStore({ auth: asAuth(fake) });

      const snapshot = await store.connect();

      expect(snapshot.phase).toBe('disconnected');
      expect(snapshot.session).toBeUndefined();
      expect(snapshot.enbox).toBeUndefined();
      expect(isConnectDeniedError(snapshot.error)).toBe(true);
      expect(snapshot.error?.message).toBe('[@enbox/auth] Connect was denied or cancelled by the user.');
    });

    it('should resolve a failed connect as the error phase', async () => {
      const fake = createFakeAuth();
      fake.connect.rejects(new Error('relay unreachable'));
      const store = createStore({ auth: asAuth(fake) });

      const snapshot = await store.connect();

      expect(snapshot.phase).toBe('error');
      expect(snapshot.session).toBeUndefined();
      expect(snapshot.error?.message).toBe('relay unreachable');
      expect(isConnectDeniedError(snapshot.error)).toBe(false);
    });

    it('should clear the previous error when a new attempt starts', async () => {
      const fake = createFakeAuth();
      fake.connect.onFirstCall().rejects(new ConnectDeniedError());
      let resolveSecond!: (session: AgentSession) => void;
      fake.connect.onSecondCall().returns(new Promise((resolve) => { resolveSecond = resolve; }));
      const store = createStore({ auth: asAuth(fake) });

      await store.connect();
      expect(store.getSnapshot().error).toBeDefined();

      const second = store.connect();
      expect(store.getSnapshot().phase).toBe('connecting');
      expect(store.getSnapshot().error).toBeUndefined();

      const session = createSession();
      fake.session = session;
      resolveSecond(session);
      await second;
      expect(store.getSnapshot().phase).toBe('connected');
    });

    it('should return the in-flight promise for a second connect call while connecting', async () => {
      const fake = createFakeAuth();
      let resolveConnect!: (session: AgentSession) => void;
      fake.connect.returns(new Promise((resolve) => { resolveConnect = resolve; }));
      const store = createStore({ auth: asAuth(fake) });

      const first = store.connect();
      const second = store.connect();

      expect(first).toBe(second);
      const session = createSession();
      fake.session = session;
      resolveConnect(session);
      const snapshot = await first;
      expect(snapshot.phase).toBe('connected');
      expect(fake.connect.calledOnce).toBe(true);
    });
  });

  describe('refresh()', () => {
    async function connectDelegatedStore(fake: FakeAuthManager): Promise<ReturnType<typeof createStore>> {
      const session = createSession({ delegateDid: DELEGATE_DID });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      const store = createStore({ auth: asAuth(fake) });
      await store.connect();
      return store;
    }

    it('should stay connected and surface the typed error when a refresh is denied', async () => {
      const fake = createFakeAuth();
      const store = await connectDelegatedStore(fake);
      fake.refresh.rejects(new ConnectDeniedError('[@enbox/auth] Refresh was denied or cancelled by the user.'));

      const snapshot = await store.refresh();

      expect(snapshot.phase).toBe('connected');
      expect(snapshot.session).toBe(fake.session);
      expect(isConnectDeniedError(snapshot.error)).toBe(true);
      expect(snapshot.error?.message).toBe('[@enbox/auth] Refresh was denied or cancelled by the user.');
    });

    it('should clear the reapproval flag and reseed the status after a successful refresh', async () => {
      const fake = createFakeAuth();
      const store = await connectDelegatedStore(fake);
      const enboxBeforeRefresh = store.getSnapshot().enbox;
      fake.emitter.emit('connection-expired', { status: { ...ACTIVE_STATUS, state: 'expired', secondsUntilExpiry: -10 } });
      expect(store.getSnapshot().walletReapprovalRequired).toBe(true);

      const refreshedSession = createSession({ delegateDid: DELEGATE_DID, name: 'Refreshed identity' });
      fake.refresh.callsFake(async (): Promise<AgentSession> => {
        fake.session = refreshedSession;
        fake.emitter.emit('session-start', {});
        return refreshedSession;
      });

      const snapshot = await store.refresh();

      expect(snapshot.phase).toBe('connected');
      expect(snapshot.session).toBe(refreshedSession);
      expect(snapshot.enbox).not.toBe(enboxBeforeRefresh);
      expect((enboxBeforeRefresh as any)._lifetimeSignal.aborted).toBe(true);
      expect(snapshot.session?.identity?.name).toBe('Refreshed identity');
      expect(snapshot.walletReapprovalRequired).toBeUndefined();
      expect(snapshot.connection?.state).toBe('active');
      expect(fake.refresh.firstCall.args[0]).toEqual({ modules: APPLICATION_REQUESTS });
    });
  });

  describe('auth event wiring', () => {
    it('should flip to disconnected and stop the monitor when the session ends externally', async () => {
      const fake = createFakeAuth();
      const session = createSession({ delegateDid: DELEGATE_DID });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      const store = createStore({ auth: asAuth(fake) });
      await store.connect();
      expect(store.getSnapshot().phase).toBe('connected');

      fake.session = undefined;
      fake.emitter.emit('session-end', { did: OWNER_DID });

      const snapshot = store.getSnapshot();
      expect(snapshot.phase).toBe('disconnected');
      expect(snapshot.session).toBeUndefined();
      expect(snapshot.enbox).toBeUndefined();
      expect(snapshot.connection).toBeUndefined();
      expect(fake.stopMonitorSpy.calledOnce).toBe(true);
    });

    it('should follow a replacement session that starts while connection status is loading', async () => {
      const fake = createFakeAuth();
      const firstSession = createSession({ delegateDid: DELEGATE_DID, name: 'First identity' });
      const replacementSession = createSession({ did: 'did:dht:replacement', name: 'Replacement identity' });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = firstSession;
        return firstSession;
      });
      let markStatusStarted!: () => void;
      let resolveStatus!: (status: ConnectionStatus) => void;
      const statusStarted = new Promise<void>((resolve) => { markStatusStarted = resolve; });
      fake.getConnectionStatus.callsFake((): Promise<ConnectionStatus> => {
        markStatusStarted();
        return new Promise((resolve) => { resolveStatus = resolve; });
      });
      const store = createStore({ auth: asAuth(fake) });

      const connecting = store.connect();
      await statusStarted;
      fake.session = replacementSession;
      fake.emitter.emit('session-start', {});
      resolveStatus(ACTIVE_STATUS);
      const snapshot = await connecting;

      expect(snapshot.phase).toBe('connected');
      expect(snapshot.session).toBe(replacementSession);
      expect(snapshot.session?.identity?.name).toBe('Replacement identity');
      expect(snapshot.connection).toBeUndefined();
      expect(fake.stopMonitorSpy.calledOnce).toBe(true);
    });

    it('should follow a session end that lands while connection status is loading', async () => {
      const fake = createFakeAuth();
      const session = createSession({ delegateDid: DELEGATE_DID });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      let markStatusStarted!: () => void;
      let resolveStatus!: (status: ConnectionStatus) => void;
      const statusStarted = new Promise<void>((resolve) => { markStatusStarted = resolve; });
      fake.getConnectionStatus.callsFake((): Promise<ConnectionStatus> => {
        markStatusStarted();
        return new Promise((resolve) => { resolveStatus = resolve; });
      });
      const store = createStore({ auth: asAuth(fake) });

      const connecting = store.connect();
      await statusStarted;
      fake.session = undefined;
      fake.emitter.emit('session-end', { did: session.did });
      resolveStatus(ACTIVE_STATUS);
      const snapshot = await connecting;

      expect(snapshot.phase).toBe('disconnected');
      expect(snapshot.session).toBeUndefined();
      expect(snapshot.enbox).toBeUndefined();
      expect(snapshot.connection).toBeUndefined();
      expect(fake.stopMonitorSpy.calledOnce).toBe(true);
    });

    it('should follow a session started directly on the AuthManager', async () => {
      const fake = createFakeAuth();
      const store = createStore({ auth: asAuth(fake) });
      await store.initialize();
      expect(store.getSnapshot().phase).toBe('disconnected');

      const session = createSession({ name: 'Switched identity' });
      fake.session = session;
      fake.emitter.emit('session-start', {});
      await waitFor(() => { expect(store.getSnapshot().phase).toBe('connected'); });

      const snapshot = store.getSnapshot();
      expect(snapshot.phase).toBe('connected');
      expect(snapshot.session).toBe(session);
      expect(snapshot.session?.identity?.name).toBe('Switched identity');
    });

    it('should reflect an expiring connection status without requiring reapproval', async () => {
      const fake = createFakeAuth();
      const session = createSession({ delegateDid: DELEGATE_DID });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      const store = createStore({ auth: asAuth(fake) });
      await store.connect();

      const expiring: ConnectionStatus = { ...ACTIVE_STATUS, state: 'expiring-soon', secondsUntilExpiry: 300 };
      fake.emitter.emit('connection-expiring', { status: expiring });

      const snapshot = store.getSnapshot();
      expect(snapshot.phase).toBe('connected');
      expect(snapshot.connection).toBe(expiring);
      expect(snapshot.walletReapprovalRequired).toBeUndefined();
    });

    it('should require wallet reapproval when the connection expires or is revoked', async () => {
      const fake = createFakeAuth();
      const session = createSession({ delegateDid: DELEGATE_DID });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      const store = createStore({ auth: asAuth(fake) });
      await store.connect();

      fake.emitter.emit('connection-expired', { status: { ...ACTIVE_STATUS, state: 'revoked' } });

      const snapshot = store.getSnapshot();
      expect(snapshot.connection?.state).toBe('revoked');
      expect(snapshot.walletReapprovalRequired).toBe(true);
    });

    it('should track vault lock state from vault events', async () => {
      const fake = createFakeAuth();
      const store = createStore({ auth: asAuth(fake) });
      await store.initialize();

      fake.emitter.emit('vault-locked', {});
      expect(store.getSnapshot().vaultLocked).toBe(true);

      fake.emitter.emit('vault-unlocked', {});
      expect(store.getSnapshot().vaultLocked).toBe(false);
    });
  });

  describe('disconnect()', () => {
    it('should publish disconnecting synchronously, then clear the session fields', async () => {
      const fake = createFakeAuth();
      const session = createSession({ delegateDid: DELEGATE_DID });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      let finishDisconnect!: () => void;
      fake.disconnect.callsFake((): Promise<void> => new Promise((resolve) => {
        finishDisconnect = (): void => {
          fake.session = undefined;
          resolve();
        };
      }));
      const phases: string[] = [];
      const store = createStore({ auth: asAuth(fake) });
      const connected = await store.connect();
      if (connected.phase !== 'connected') {
        throw connected.error ?? new Error('Expected a connected delegate session.');
      }
      const enbox = connected.enbox;
      store.subscribe((next): void => { phases.push(next.phase); });

      const disconnect = store.disconnect({ clearStorage: true });
      const duplicate = store.disconnect({ clearStorage: true });
      const pending = store.getSnapshot();

      expect(duplicate).toBe(disconnect);
      expect(pending.phase).toBe('disconnecting');
      expect(pending.session).toBeUndefined();
      expect(pending.enbox).toBeUndefined();
      expect((enbox as any)._lifetimeSignal.aborted).toBe(true);
      expect(phases).toEqual(['disconnecting']);

      finishDisconnect();
      const snapshot = await disconnect;

      expect(fake.disconnect.firstCall.args[0]).toEqual({ clearStorage: true });
      expect(fake.disconnect.calledOnce).toBe(true);
      expect(snapshot.phase).toBe('disconnected');
      expect(fake.stopMonitorSpy.calledOnce).toBe(true);
      expect(phases).toEqual(['disconnecting', 'disconnected']);
    });

    it('should publish disconnecting when the session lifetime is aborted externally', async () => {
      const fake = createFakeAuth();
      const lifetime = new AbortController();
      const session = createSession({ signal: lifetime.signal });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      const store = createStore({ auth: asAuth(fake) });
      await store.connect();

      lifetime.abort();

      expect(store.getSnapshot().phase).toBe('disconnecting');
      expect(store.getSnapshot().session).toBeUndefined();
      expect(store.getSnapshot().enbox).toBeUndefined();

      fake.session = undefined;
      fake.emitter.emit('session-end', { did: session.did });

      expect(store.getSnapshot().phase).toBe('disconnected');
    });

    it('should keep the connecting phase when refresh aborts the replaced session', async () => {
      const fake = createFakeAuth();
      const lifetime = new AbortController();
      const session = createSession({ signal: lifetime.signal });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      let finishRefresh!: () => void;
      fake.refresh.callsFake((): Promise<AgentSession> => new Promise((resolve) => {
        finishRefresh = (): void => {
          const replacement = createSession({ name: 'Replacement' });
          fake.session = replacement;
          resolve(replacement);
        };
      }));
      const store = createStore({ auth: asAuth(fake) });
      await store.connect();

      const refresh = store.refresh();
      await waitFor(() => { expect(fake.refresh.calledOnce).toBe(true); });
      lifetime.abort();

      expect(store.getSnapshot().phase).toBe('connecting');

      finishRefresh();
      expect((await refresh).phase).toBe('connected');
    });

    it('should supersede an in-flight connect so its late failure is discarded', async () => {
      const fake = createFakeAuth();
      let rejectConnect!: (error: Error) => void;
      let connectStarted!: () => void;
      const started = new Promise<void>((resolve) => { connectStarted = resolve; });
      fake.connect.callsFake((): Promise<AgentSession> => {
        connectStarted();
        return new Promise((_resolve, reject) => { rejectConnect = reject; });
      });
      fake.disconnect.resolves();
      const store = createStore({ auth: asAuth(fake) });

      const connectPromise = store.connect();
      expect(store.getSnapshot().phase).toBe('connecting');
      // Wait until the auth flow is genuinely in flight before superseding it.
      await started;

      const disconnectPromise = store.disconnect();
      const disconnected = await disconnectPromise;
      expect(disconnected.phase).toBe('disconnected');

      // The invalidated connect settles afterwards; its outcome must not
      // overwrite the disconnect (stale generation).
      rejectConnect(new Error('[@enbox/auth] Connection attempt was invalidated by a session lifecycle change.'));
      const connectResult = await connectPromise;
      expect(connectResult.phase).toBe('disconnected');
      expect(store.getSnapshot().phase).toBe('disconnected');
      expect(store.getSnapshot().error).toBeUndefined();
    });

    it('should not publish a session when disconnect supersedes application readiness', async () => {
      const ensureReady = stubModuleReadiness();
      let resolveReadiness!: () => void;
      ensureReady.returns(new Promise<void>((resolve) => { resolveReadiness = resolve; }));
      const fake = createFakeAuth();
      const session = createSession();
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      fake.disconnect.callsFake(async (): Promise<void> => {
        fake.session = undefined;
      });
      const store = createStore({ application: APPLICATION, auth: asAuth(fake) });

      const connectPromise = store.connect();
      await waitFor(() => { expect(ensureReady.calledOnce).toBe(true); });
      const disconnectPromise = store.disconnect();
      const disconnected = await disconnectPromise;
      resolveReadiness();
      const connectResult = await connectPromise;

      expect(disconnected.phase).toBe('disconnected');
      expect(connectResult.phase).toBe('disconnected');
      expect(store.getSnapshot().session).toBeUndefined();
      expect(fake.startConnectionMonitor.called).toBe(false);
    });
  });

  describe('dispose()', () => {
    it('should stop the connection monitor and detach event subscriptions', async () => {
      const fake = createFakeAuth();
      const session = createSession({ delegateDid: DELEGATE_DID });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      const store = createStore({ auth: asAuth(fake) });
      await store.connect();
      const before = store.getSnapshot();
      if (before.phase !== 'connected') {
        throw before.error ?? new Error('Expected a connected delegate session.');
      }
      const enbox = before.enbox;
      let notifications = 0;
      store.subscribe(() => { notifications++; });

      await store.dispose();

      expect(fake.stopMonitorSpy.calledOnce).toBe(true);
      expect(notifications).toBe(0);
      const disposed = store.getSnapshot();
      expect(disposed.sync).toBeUndefined();
      expect(disposed.session).toBeUndefined();
      expect(disposed.enbox).toBeUndefined();
      expect((enbox as any)._lifetimeSignal.aborted).toBe(true);
      // Detached: later auth events no longer mutate the snapshot.
      fake.emitter.emit('vault-locked', {});
      expect(store.getSnapshot()).toBe(disposed);
      expect(store.getSnapshot()).not.toBe(before);
    });

    it('should not shut down a caller-provided AuthManager', async () => {
      const fake = createFakeAuth();
      const store = createStore({ auth: asAuth(fake) });
      await store.initialize();

      await store.dispose();

      expect(fake.shutdown.called).toBe(false);
    });

    it('should shut down a store-created AuthManager', async () => {
      const fake = createFakeAuth();
      sinon.stub(AuthManager, 'create').resolves(asAuth(fake));
      const store = createStore({ password: 'pw' });
      await store.initialize();

      await store.dispose();

      expect(fake.shutdown.calledOnce).toBe(true);
    });

    it('should reject the removed caller-supplied agent option at runtime', () => {
      expect(() => Reflect.apply(createApiConnectionStore, undefined, [{ agent: testHarness.agent }]))
        .toThrow(TypeError);
    });

    it('should make later actions throw and be idempotent', async () => {
      const fake = createFakeAuth();
      const store = createStore({ auth: asAuth(fake) });
      await store.initialize();

      await store.dispose();
      await store.dispose();

      expect(() => { void store.initialize(); }).toThrow('disposed');
      expect(() => { void store.connect(); }).toThrow('disposed');
      expect(() => { void store.disconnect(); }).toThrow('disposed');
    });
  });

  describe('AuthManager creation', () => {
    it('should lazily create the AuthManager with the forwarded options, stripping store-specific keys', async () => {
      const fake = createFakeAuth();
      const create = sinon.stub(AuthManager, 'create').resolves(asAuth(fake));
      const store = createStore({
        application            : APPLICATION,
        password               : 'pw',
        requireHostedReadiness : true,
        sync                   : 'off',
        monitor                : false,
        restore                : { password: 'restore-pw' },
      });

      expect(create.called).toBe(false);
      await store.initialize();

      expect(create.calledOnce).toBe(true);
      expect(create.firstCall.args[0]).toEqual({
        password            : 'pw',
        sync                : 'off',
        identitySyncModules : { roots: [ApplicationDefinition.module] },
      });
      expect(fake.restoreSession.firstCall.args[0]).toEqual({ password: 'restore-pw' });
    });

    it.each(['connectVault', 'initialize'] as const)('should default owned %s sync to every manifest module', async (action) => {
      const fake = createFakeAuth();
      const session = createSession();
      const nativeAction = action === 'initialize' ? fake.restoreSession : fake.connectVault;
      nativeAction.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      const create = sinon.stub(AuthManager, 'create').resolves(asAuth(fake));
      const store = createStore({ application: MIXED_APPLICATION, sync: 'off' });

      const snapshot = await store[action]();

      expect(snapshot.phase).toBe('connected');
      expect(create.firstCall.args[0]).toEqual({
        sync                : 'off',
        identitySyncModules : { roots: [ApplicationDefinition.module, WriteOnlyDefinition.module] },
      });
      expect(nativeAction.calledOnce).toBe(true);
    });

    it('should retain explicit owner scope defaults for restoration', async () => {
      const create = sinon.stub(AuthManager, 'create');
      for (const scope of ['all', ['https://example.com/additional']] satisfies NonNullable<ConnectionStoreOptions['identitySyncModules']>[]) {
        const fake = createFakeAuth();
        create.resolves(asAuth(fake));
        const store = createStore({ identitySyncModules: scope });

        await store.initialize();

        expect(create.lastCall.args[0].identitySyncModules).toBe(scope);
        expect(fake.restoreSession.calledOnce).toBe(true);
        await store.dispose();
      }
    });

    it('should forward a per-call vault scope without changing the owned default', async () => {
      const fake = createFakeAuth();
      const create = sinon.stub(AuthManager, 'create').resolves(asAuth(fake));
      const store = createStore();
      const options = { createIdentity: true, identitySyncModules: 'all' as const, sync: 'off' as const };

      await store.connectVault(options);

      expect(create.firstCall.args[0].identitySyncModules).toEqual({ roots: [ApplicationDefinition.module] });
      expect(fake.connectVault.firstCall.args[0]).toBe(options);
    });

    it('should keep borrowed manager restoration and vault options unchanged', async () => {
      const fake = createFakeAuth();
      const create = sinon.stub(AuthManager, 'create');
      const store = createStore({ application: MIXED_APPLICATION, auth: asAuth(fake) });

      await store.initialize();
      await store.connectVault();

      expect(create.called).toBe(false);
      expect(fake.restoreSession.firstCall.args[0]).toBeUndefined();
      expect(fake.connectVault.firstCall.args[0]).toBeUndefined();
    });

    it('should shut down an orphaned store-owned manager when disposed mid-creation', async () => {
      const fake = createFakeAuth();
      let resolveCreate!: (auth: AuthManager) => void;
      sinon.stub(AuthManager, 'create').returns(new Promise((resolve) => { resolveCreate = resolve; }));
      const store = createStore({ password: 'pw' });

      const initializePromise = store.initialize();
      await store.dispose();
      resolveCreate(asAuth(fake));

      // The stale action resolves to the terminal cleared snapshot; the
      // freshly created manager is shut down instead of leaking storage handles.
      const snapshot = await initializePromise;
      expect(snapshot).toBe(store.getSnapshot());
      expect(snapshot.phase).toBe('disconnected');
      expect(fake.shutdown.calledOnce).toBe(true);
    });
  });

  describe('disconnect vs. in-flight bootstrap', () => {
    it('should settle initialize through a disconnect started by its terminal publication', async () => {
      const store = createStore({ auth: asAuth(createFakeAuth()) });
      let disconnecting: Promise<ConnectionSnapshot> | undefined;
      store.subscribe((snapshot): void => {
        if (snapshot.phase === 'disconnected' && disconnecting === undefined) {
          disconnecting = store.disconnect();
        }
      });

      const initializing = store.initialize();
      await waitFor(() => { expect(disconnecting).toBeDefined(); });
      const disconnected = await disconnecting!;

      expect(await initializing).toBe(disconnected);
      expect(disconnected.phase).toBe('disconnected');
    });

    it('should settle a failed connect through a disconnect started by its error publication', async () => {
      const fake = createFakeAuth();
      fake.connect.rejects(new Error('connect failed'));
      const store = createStore({ auth: asAuth(fake) });
      let disconnecting: Promise<ConnectionSnapshot> | undefined;
      store.subscribe((snapshot): void => {
        if (snapshot.phase === 'error' && disconnecting === undefined) {
          disconnecting = store.disconnect();
        }
      });

      const connecting = store.connect();
      await waitFor(() => { expect(disconnecting).toBeDefined(); });
      const disconnected = await disconnecting!;

      expect(await connecting).toBe(disconnected);
      expect(disconnected.phase).toBe('disconnected');
    });

    it('should let a reentrant disconnect own a connect before manager creation settles', async () => {
      const fake = createFakeAuth();
      let resolveCreate!: (auth: AuthManager) => void;
      const create = sinon.stub(AuthManager, 'create').returns(new Promise((resolve) => { resolveCreate = resolve; }));
      const store = createStore({ password: 'pw' });
      let disconnecting: Promise<ConnectionSnapshot> | undefined;
      store.subscribe((snapshot): void => {
        if (snapshot.phase === 'connecting' && disconnecting === undefined) {
          disconnecting = store.disconnect({ clearStorage: true });
        }
      });

      const connecting = store.connect();

      expect(create.calledOnce).toBe(true);
      expect(disconnecting).toBeDefined();
      resolveCreate(asAuth(fake));
      const disconnected = await disconnecting!;

      expect(await connecting).toBe(disconnected);
      expect(disconnected.phase).toBe('disconnected');
      expect(fake.connect.called).toBe(false);
      expect(fake.disconnect.calledOnceWithExactly({ clearStorage: true })).toBe(true);
    });

    it('should let a reentrant disconnect own an initialize retry before manager creation settles', async () => {
      const fake = createFakeAuth();
      const session = createSession({ name: 'Must not restore' });
      fake.restoreSession.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      let resolveCreate!: (auth: AuthManager) => void;
      const create = sinon.stub(AuthManager, 'create');
      create.onFirstCall().rejects(new Error('create failed'));
      create.onSecondCall().returns(new Promise((resolve) => { resolveCreate = resolve; }));
      const store = createStore({ password: 'pw' });
      expect((await store.initialize()).phase).toBe('error');

      let disconnecting: Promise<ConnectionSnapshot> | undefined;
      store.subscribe((snapshot): void => {
        if (snapshot.phase === 'initializing' && disconnecting === undefined) {
          disconnecting = store.disconnect();
        }
      });

      const initializing = store.initialize();

      expect(disconnecting).toBeDefined();
      resolveCreate(asAuth(fake));
      const disconnected = await disconnecting!;

      expect(await initializing).toBe(disconnected);
      expect(disconnected.phase).toBe('disconnected');
      expect(fake.restoreSession.called).toBe(false);
      expect(fake.disconnect.calledOnce).toBe(true);
    });

    it('should keep an explicit disconnect authoritative over an initialize awaiting manager creation', async () => {
      // Review finding (high): initialize() gated on AuthManager.create(),
      // disconnect() during the gate. Previously the disconnect resolved
      // without a manager to clear, and the stale initialization then adopted
      // the manager, ran restoreSession(), and its session-start flipped the
      // store back to 'connected' — while persisted session state survived.
      const fake = createFakeAuth();
      const session = createSession({ name: 'Resurrected identity' });
      // Primed to restore a session — if the stale path ever runs restore,
      // the store visibly (and wrongly) reconnects.
      fake.restoreSession.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      let resolveCreate!: (auth: AuthManager) => void;
      const create = sinon.stub(AuthManager, 'create').returns(new Promise((resolve) => { resolveCreate = resolve; }));
      const store = createStore({ password: 'pw' });

      const initializePromise = store.initialize();
      const disconnectPromise = store.disconnect({ clearStorage: true });
      resolveCreate(asAuth(fake));

      const disconnected = await disconnectPromise;
      const initialized = await initializePromise;
      // Let any stray continuations settle before the final assertions.
      await Promise.resolve();

      expect(disconnected.phase).toBe('disconnected');
      expect(initialized.phase).toBe('disconnected');
      expect(store.getSnapshot().phase).toBe('disconnected');
      expect(store.getSnapshot().session).toBeUndefined();
      // The superseded initialize never ran restore — no resurrection.
      expect(fake.restoreSession.called).toBe(false);
      // The disconnect tore down THROUGH the materialized manager, so
      // AuthManager.disconnect() cleared persisted session state per its
      // options (marker clearing is the auth suite's tested contract).
      expect(fake.disconnect.calledOnce).toBe(true);
      expect(fake.disconnect.firstCall.args[0]).toEqual({ clearStorage: true });
      // The materialized manager was adopted, not leaked or discarded.
      expect(create.calledOnce).toBe(true);
      expect(fake.shutdown.called).toBe(false);
    });

    it('should let a fresh initialize reuse the adopted manager after the racing disconnect', async () => {
      const fake = createFakeAuth();
      let resolveCreate!: (auth: AuthManager) => void;
      const create = sinon.stub(AuthManager, 'create').returns(new Promise((resolve) => { resolveCreate = resolve; }));
      const store = createStore({ password: 'pw' });

      const initializePromise = store.initialize();
      const disconnectPromise = store.disconnect();
      resolveCreate(asAuth(fake));
      await disconnectPromise;
      await initializePromise;

      const snapshot = await store.initialize();

      expect(snapshot.phase).toBe('disconnected');
      expect(fake.restoreSession.calledOnce).toBe(true);
      expect(create.calledOnce).toBe(true);
    });

    it('should not resurrect a session when disconnect races an in-flight restoreSession', async () => {
      const fake = createFakeAuth();
      const session = createSession();
      let restoreStarted!: () => void;
      const started = new Promise<void>((resolve) => { restoreStarted = resolve; });
      let resolveRestore!: (value: AgentSession) => void;
      fake.restoreSession.callsFake((): Promise<AgentSession> => {
        restoreStarted();
        return new Promise((resolve) => { resolveRestore = resolve; });
      });
      fake.disconnect.callsFake(async (): Promise<void> => {
        fake.session = undefined;
      });
      const store = createStore({ auth: asAuth(fake) });

      const initializePromise = store.initialize();
      await started;
      const disconnectPromise = store.disconnect();
      const disconnected = await disconnectPromise;
      // The auth layer would reject the invalidated restore; resolving it
      // with a session is the harsher case — the store must discard it.
      resolveRestore(session);
      const initialized = await initializePromise;
      await Promise.resolve();

      expect(disconnected.phase).toBe('disconnected');
      expect(initialized.phase).toBe('disconnected');
      expect(store.getSnapshot().phase).toBe('disconnected');
      expect(store.getSnapshot().session).toBeUndefined();
      expect(fake.disconnect.calledOnce).toBe(true);
    });

    it('should retry manager creation after a failed bootstrap', async () => {
      const fake = createFakeAuth();
      const create = sinon.stub(AuthManager, 'create');
      create.onFirstCall().rejects(new Error('create exploded'));
      create.onSecondCall().resolves(asAuth(fake));
      const store = createStore({ password: 'pw' });

      const failed = await store.initialize();
      expect(failed.phase).toBe('error');
      expect(failed.error?.message).toBe('create exploded');

      const retried = await store.initialize();
      expect(retried.phase).toBe('disconnected');
      expect(create.callCount).toBe(2);
    });
  });

  describe('edge and failure branches', () => {
    it('should not re-run restore when initialize() follows an eager connect', async () => {
      const fake = createFakeAuth();
      const session = createSession();
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      const store = createStore({ auth: asAuth(fake) });

      await store.connect();
      const snapshot = await store.initialize();

      expect(snapshot.phase).toBe('connected');
      expect(fake.restoreSession.called).toBe(false);
    });

    it('should keep notifying later listeners when an earlier listener throws', async () => {
      const fake = createFakeAuth();
      const store = createStore({ auth: asAuth(fake) });
      await store.initialize();
      const consoleError = console.error;
      console.error = (): void => {};
      try {
        let notified = 0;
        store.subscribe(() => { throw new Error('listener exploded'); });
        store.subscribe(() => { notified++; });

        fake.emitter.emit('vault-locked', {});

        expect(notified).toBe(1);
        expect(store.getSnapshot().vaultLocked).toBe(true);
      } finally {
        console.error = consoleError;
      }
    });

    it('should stay connected without a status when the connection seed fails', async () => {
      const fake = createFakeAuth();
      const session = createSession({ delegateDid: DELEGATE_DID });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      fake.getConnectionStatus.rejects(new Error('status backend down'));
      const store = createStore({ auth: asAuth(fake) });

      const snapshot = await store.connect();

      expect(snapshot.phase).toBe('connected');
      expect(snapshot.connection).toBeUndefined();
      expect(snapshot.error).toBeUndefined();
    });

    it('should flag wallet reapproval when the seeded status is already terminal', async () => {
      const fake = createFakeAuth();
      const session = createSession({ delegateDid: DELEGATE_DID });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      fake.getConnectionStatus.resolves({ ...ACTIVE_STATUS, state: 'revoked' });
      const store = createStore({ auth: asAuth(fake) });

      const snapshot = await store.connect();

      expect(snapshot.connection?.state).toBe('revoked');
      expect(snapshot.walletReapprovalRequired).toBe(true);
    });

    it('should clear a required reapproval when an active status is observed', async () => {
      const fake = createFakeAuth();
      const session = createSession({ delegateDid: DELEGATE_DID });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      const store = createStore({ auth: asAuth(fake) });
      await store.connect();
      fake.emitter.emit('connection-expired', { status: { ...ACTIVE_STATUS, state: 'expired' } });
      expect(store.getSnapshot().walletReapprovalRequired).toBe(true);

      fake.emitter.emit('connection-expiring', { status: { ...ACTIVE_STATUS } });

      expect(store.getSnapshot().walletReapprovalRequired).toBeUndefined();
      expect(store.getSnapshot().connection?.state).toBe('active');
    });

    it('should map a failed disconnect without a surviving session to the error phase', async () => {
      const fake = createFakeAuth();
      const lifetime = new AbortController();
      const session = createSession({ signal: lifetime.signal });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      fake.disconnect.callsFake(async (): Promise<void> => {
        lifetime.abort();
        throw new Error('revocation delivery failed');
      });
      const store = createStore({ auth: asAuth(fake) });
      await store.connect();

      const snapshot = await store.disconnect();

      expect(snapshot.phase).toBe('error');
      expect(snapshot.session).toBeUndefined();
      expect(snapshot.enbox).toBeUndefined();
      expect(snapshot.error?.message).toBe('revocation delivery failed');
    });

    it('should stay connected when a failed action leaves the auth session intact', async () => {
      const fake = createFakeAuth();
      const session = createSession({ delegateDid: DELEGATE_DID });
      fake.connect.callsFake(async (): Promise<AgentSession> => {
        fake.session = session;
        return session;
      });
      fake.refresh.rejects(new Error('handler transport failed'));
      const store = createStore({ auth: asAuth(fake) });
      await store.connect();

      const snapshot = await store.refresh();

      expect(snapshot.phase).toBe('connected');
      expect(snapshot.session).toBe(session);
      expect(snapshot.error?.message).toBe('handler transport failed');
    });

    it('should normalize non-Error rejections into Error instances', async () => {
      const fake = createFakeAuth();
      fake.connect.callsFake((): Promise<AgentSession> => Promise.reject('string rejection'));
      const store = createStore({ auth: asAuth(fake) });

      const snapshot = await store.connect();

      expect(snapshot.phase).toBe('error');
      expect(snapshot.error).toBeInstanceOf(Error);
      expect(snapshot.error?.message).toBe('string rejection');
    });

    it('should resolve dispose() even when the owned manager fails to shut down', async () => {
      const fake = createFakeAuth();
      fake.shutdown.rejects(new Error('shutdown failed'));
      sinon.stub(AuthManager, 'create').resolves(asAuth(fake));
      const store = createStore({ password: 'pw' });
      await store.initialize();
      const consoleWarn = console.warn;
      console.warn = (): void => {};
      try {
        await store.dispose();
      } finally {
        console.warn = consoleWarn;
      }

      expect(fake.shutdown.calledOnce).toBe(true);
    });

    it('should keep the connected snapshot when the monitor cannot start on an externally started session', async () => {
      const fake = createFakeAuth();
      const store = createStore({ auth: asAuth(fake) });
      await store.initialize();
      fake.startConnectionMonitor.throws(new RangeError('bad interval'));
      const consoleError = console.error;
      console.error = (): void => {};
      try {
        const session = createSession({ delegateDid: DELEGATE_DID });
        fake.session = session;
        fake.emitter.emit('session-start', {});
        await waitFor(() => { expect(store.getSnapshot().phase).toBe('connected'); });

        expect(store.getSnapshot().phase).toBe('connected');
        expect(store.getSnapshot().session).toBe(session);
      } finally {
        console.error = consoleError;
      }
    });
  });
});
