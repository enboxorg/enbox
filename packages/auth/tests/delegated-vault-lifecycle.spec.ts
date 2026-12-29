import type { AuthManagerOptions } from '../src/types.js';
import type { DidResolutionResult } from '@enbox/dids';
import type { ConnectPermissionRequest, ConnectResult } from '@enbox/connect';
import type { DwnDataEncodedRecordsWriteMessage, DwnModuleDefinition } from '@enbox/agent';

import sinon from 'sinon';
import { afterEach, describe, expect, test } from 'bun:test';

import { AgentCryptoApi, AgentDidApi, AgentIdentityApi, EnboxUserAgent, HdIdentityVault, LocalKeyManager, VaultBackedSecretStore } from '@enbox/agent';
import { Convert, MemoryStore } from '@enbox/common';
import { DidDht, DidJwk } from '@enbox/dids';

import { AuthManager } from '../src/auth-manager.js';
import { ConnectDeniedError } from '../src/errors.js';
import { createMockAgent } from './helpers/mock-agent.js';
import { MemoryStorage } from '../src/storage/storage.js';
import { PasswordProvider } from '../src/password-provider.js';
import { readPersistedSession } from '../src/connect/session-state.js';
import { WalletConnect } from '../src/wallet-connect-client.js';

const OWNER_DID = 'did:dht:owner456';
const MODULE_URI = 'https://example.com/delegated-vault-lifecycle';
const TEST_RECOVERY_PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

const TEST_MODULES: DwnModuleDefinition[] = [{
  module    : MODULE_URI,
  published : true,
  types     : {},
  structure : {},
}];

const TEST_PERMISSION_REQUESTS: ConnectPermissionRequest[] = [{
  moduleDefinition : TEST_MODULES[0],
  permissionScopes : [{ interface: 'Records', method: 'Write', module: MODULE_URI }],
}];

const WALLET_CONNECT_OPTIONS = {
  displayName         : 'Test App',
  connectServerUrl    : 'https://relay.example.com',
  permissionRequests  : TEST_PERMISSION_REQUESTS,
  onWalletUriReady    : (): void => {},
  onVerificationReady : (): void => {},
};

async function createConnectResult(includeGrants = true): Promise<ConnectResult> {
  const delegatePortableDid = await (await DidJwk.create()).export();
  const grantBytes = Convert.object({
    dateExpires : '2040-01-01T00:00:00.000000Z',
    delegated   : true,
    scope       : { interface: 'Records', method: 'Write', module: MODULE_URI },
  }).toUint8Array();

  const grant = {
    recordId    : 'grant-1',
    contextId   : 'grant-1',
    encodedData : Convert.uint8Array(grantBytes).toBase64Url(),
    descriptor  : {
      interface   : 'Records',
      method      : 'Write',
      module      : 'https://identity.foundation/dwn/permissions',
      modulePath  : 'grant',
      recipient   : delegatePortableDid.uri,
      dateCreated : '2026-01-01T00:00:00.000000Z',
      dataFormat  : 'application/json',
      dataCid     : 'bafytest',
      dataSize    : grantBytes.byteLength,
    },
    authorization: {
      signature: { signatures: [{ protected: Convert.object({ kid: `${OWNER_DID}#key-1` }).toBase64Url() }] },
    },
  } as unknown as DwnDataEncodedRecordsWriteMessage;

  return {
    connectedDid   : OWNER_DID,
    delegatePortableDid,
    delegateGrants : includeGrants ? [grant] : [],
  };
}

type RealVaultFixture = {
  agent: EnboxUserAgent;
  publishStub: sinon.SinonStub;
  storage: MemoryStorage;
  vault: HdIdentityVault;
};

function createRealVaultFixture(vaultStore = new MemoryStore<string, string>()): RealVaultFixture {
  const vault = new HdIdentityVault({ store: vaultStore, keyDerivationWorkFactor: 1 });
  const did = new AgentDidApi({ didMethods: [DidDht, DidJwk] });
  const components = createMockAgent({
    dwnIsRemoteMode      : true,
    processDwnRequest    : async () => ({ message: { descriptor: {} }, reply: { status: { code: 202, detail: 'Accepted' } } }),
    dwnProcessRawMessage : async () => ({ status: { code: 202, detail: 'Accepted' } }),
  });

  const agent = new EnboxUserAgent({
    agentVault     : vault,
    cryptoApi      : new AgentCryptoApi(),
    didApi         : did,
    dwnApi         : components.dwn,
    identityApi    : new AgentIdentityApi(),
    keyManager     : new LocalKeyManager(),
    permissionsApi : components.permissions,
    rpcClient      : components.rpc,
    secretsApi     : new VaultBackedSecretStore({ vault, store: new MemoryStore() }),
    syncApi        : components.sync,
  });

  sinon.stub(did, 'refreshResolution').callsFake(async (didUri): Promise<DidResolutionResult> => ({
    didDocument: {
      id      : didUri,
      service : [{ id: `${didUri}#dwn`, type: 'DecentralizedWebNode', serviceEndpoint: ['https://dwn.example'] }],
    },
    didDocumentMetadata   : {},
    didResolutionMetadata : {},
  }));
  const publishStub = sinon.stub(did, 'publish').callsFake(async ({ did: publishing }) => ({
    didDocument         : structuredClone(publishing.document),
    didDocumentMetadata : { published: true },
  }));

  return { agent, publishStub, storage: new MemoryStorage(), vault };
}

async function withManager<T>(
  fixture: RealVaultFixture,
  options: Partial<AuthManagerOptions>,
  run: (manager: AuthManager) => Promise<T>,
): Promise<T> {
  const manager = await AuthManager.create({
    agent   : fixture.agent,
    storage : fixture.storage,
    sync    : 'off',
    ...options,
  });
  try {
    return await run(manager);
  } finally {
    await manager.shutdown();
  }
}

describe('delegated vault lifecycle (real EnboxUserAgent and HdIdentityVault)', () => {
  afterEach((): void => {
    sinon.restore();
  });

  test('existing vault with wrong password fails BEFORE handler.requestAccess() and WalletConnect.initClient()', async () => {
    const fixture = createRealVaultFixture();
    await fixture.agent.initialize({ password: 'correct-password' });
    await fixture.vault.lock();

    let requestAccessCalls = 0;
    await withManager(fixture, {}, async (manager) => {
      await expect(
        manager.connect({
          modules        : TEST_MODULES,
          password       : 'wrong-password',
          connectHandler : {
            requestAccess: async () => { requestAccessCalls++; return createConnectResult(); },
          },
        }),
      ).rejects.toThrow();
    });
    expect(requestAccessCalls).toBe(0);
    expect(fixture.vault.isLocked()).toBe(true);

    const initClientStub = sinon.stub(WalletConnect, 'initClient').resolves(await createConnectResult());
    await withManager(fixture, { password: 'wrong-password' }, async (manager) => {
      await expect(manager.walletConnect(WALLET_CONNECT_OPTIONS)).rejects.toThrow();
    });
    expect(initClientStub.called).toBe(false);
    expect(fixture.vault.isLocked()).toBe(true);
  });

  test('new vault with blank password falls through to passwordProvider on connect() and walletConnect()', async () => {
    const warnStub = sinon.stub(console, 'warn');

    // Handler connect with explicit blank password.
    const handlerFixture = createRealVaultFixture();
    const handlerResult = await createConnectResult();
    await withManager(
      handlerFixture,
      { passwordProvider: PasswordProvider.fromCallback(async () => 'provider-secret') },
      async (manager) => {
        const session = await manager.connect({
          modules        : TEST_MODULES,
          password       : '',
          connectHandler : { requestAccess: async () => handlerResult },
        });
        expect(session.did).toBe(OWNER_DID);
        expect(session.delegateDid).toBe(handlerResult.delegatePortableDid.uri);
      },
    );
    await handlerFixture.vault.lock();
    await expect(handlerFixture.vault.unlock({ password: 'wrong-password' })).rejects.toThrow();
    await handlerFixture.vault.unlock({ password: 'provider-secret' });

    // WalletConnect with blank defaultPassword.
    const walletFixture = createRealVaultFixture();
    const walletResult = await createConnectResult();
    sinon.stub(WalletConnect, 'initClient').resolves(walletResult);
    await withManager(
      walletFixture,
      { password: '', passwordProvider: PasswordProvider.fromCallback(async () => 'relay-provider-secret') },
      async (manager) => {
        const session = await manager.walletConnect(WALLET_CONNECT_OPTIONS);
        expect(session.did).toBe(OWNER_DID);
        expect(session.delegateDid).toBe(walletResult.delegatePortableDid.uri);
      },
    );
    await walletFixture.vault.lock();
    await walletFixture.vault.unlock({ password: 'relay-provider-secret' });

    expect(warnStub.called).toBe(false);
  });

  test('new vault with cancelled approval or invalid grants never initializes, calls provider, or emits warning', async () => {
    const warnStub = sinon.stub(console, 'warn');
    const fixture = createRealVaultFixture();
    const invalidResult = await createConnectResult(false);
    let providerCalls = 0;
    let vaultUnlockedEmitted = false;
    const passwordProvider = PasswordProvider.fromCallback(async () => {
      providerCalls++;
      return 'unused-secret';
    });

    await withManager(fixture, { passwordProvider }, async (manager) => {
      manager.on('vault-unlocked', () => { vaultUnlockedEmitted = true; });

      for (const deniedResult of [undefined, null] as unknown[]) {
        await expect(
          manager.connect({
            modules        : TEST_MODULES,
            connectHandler : { requestAccess: async () => deniedResult as ConnectResult | undefined },
          }),
        ).rejects.toBeInstanceOf(ConnectDeniedError);
      }

      await expect(
        manager.connect({
          modules        : TEST_MODULES,
          connectHandler : { requestAccess: async () => invalidResult },
        }),
      ).rejects.toThrow('returned no grants');

      const initClientStub = sinon.stub(WalletConnect, 'initClient');
      initClientStub.onFirstCall().resolves(undefined);
      await expect(manager.walletConnect(WALLET_CONNECT_OPTIONS)).rejects.toBeInstanceOf(ConnectDeniedError);

      initClientStub.onSecondCall().resolves(invalidResult);
      await expect(manager.walletConnect(WALLET_CONNECT_OPTIONS)).rejects.toThrow('returned no grants');
    });

    expect(await fixture.agent.firstLaunch()).toBe(true);
    expect(await fixture.vault.isInitialized()).toBe(false);
    expect(providerCalls).toBe(0);
    expect(vaultUnlockedEmitted).toBe(false);
    expect(warnStub.called).toBe(false);
  });

  test('new vault with omitted password creates vault AFTER approval, connects, and restores without warning', async () => {
    const warnStub = sinon.stub(console, 'warn');
    const fixture = createRealVaultFixture();
    const connectResult = await createConnectResult();
    let firstLaunchDuringApproval: boolean | undefined;

    await withManager(fixture, {}, async (manager) => {
      const session = await manager.connect({
        modules        : TEST_MODULES,
        connectHandler : {
          requestAccess: async () => {
            firstLaunchDuringApproval = await fixture.agent.firstLaunch();
            return connectResult;
          },
        },
      });
      expect(firstLaunchDuringApproval).toBe(true);
      expect(await fixture.agent.firstLaunch()).toBe(false);
      expect(session.did).toBe(OWNER_DID);
      expect(session.delegateDid).toBe(connectResult.delegatePortableDid.uri);
      await manager.lock();
    });

    await withManager(fixture, {}, async (restoredManager) => {
      const restored = await restoredManager.restoreSession();
      expect(restored?.did).toBe(OWNER_DID);
      expect(restored?.delegateDid).toBe(connectResult.delegatePortableDid.uri);
    });

    // Omitted password on a fresh walletConnect() also emits no warning.
    const walletFixture = createRealVaultFixture();
    sinon.stub(WalletConnect, 'initClient').resolves(await createConnectResult());
    await withManager(walletFixture, {}, async (manager) => {
      const session = await manager.walletConnect(WALLET_CONNECT_OPTIONS);
      expect(session.did).toBe(OWNER_DID);
    });

    expect(warnStub.called).toBe(false);
  });

  test('new vault with blank password (without provider) or whitespace-only password fails BEFORE wallet approval', async () => {
    const fixture = createRealVaultFixture();
    let requestAccessCalls = 0;
    let providerCalls = 0;
    const unusedProvider = PasswordProvider.fromCallback(async () => {
      providerCalls++;
      return 'unused-secret';
    });
    const countingHandler = {
      requestAccess: async (): Promise<ConnectResult> => { requestAccessCalls++; return createConnectResult(); },
    };

    // Handler connect: empty without provider, and whitespace-only with or without provider.
    await withManager(fixture, {}, async (manager) => {
      await expect(manager.connect({
        modules        : TEST_MODULES,
        password       : '',
        connectHandler : countingHandler,
      })).rejects.toThrow('cannot be blank');

      await expect(manager.connect({
        modules        : TEST_MODULES,
        password       : '   ',
        connectHandler : countingHandler,
      })).rejects.toThrow('cannot be blank');
    });

    await withManager(fixture, { password: '' }, async (manager) => {
      await expect(manager.connect({
        modules        : TEST_MODULES,
        connectHandler : countingHandler,
      })).rejects.toThrow('cannot be blank');
    });

    await withManager(fixture, { password: '   ', passwordProvider: unusedProvider }, async (manager) => {
      await expect(manager.connect({
        modules        : TEST_MODULES,
        connectHandler : countingHandler,
      })).rejects.toThrow('cannot be blank');

      await expect(manager.connect({
        modules        : TEST_MODULES,
        password       : '\t ',
        connectHandler : countingHandler,
      })).rejects.toThrow('cannot be blank');
    });

    // WalletConnect relay: empty without provider, and whitespace-only with or without provider.
    const initClientStub = sinon.stub(WalletConnect, 'initClient').resolves(await createConnectResult());
    await withManager(fixture, { password: '' }, async (manager) => {
      await expect(manager.walletConnect(WALLET_CONNECT_OPTIONS)).rejects.toThrow('cannot be blank');
    });
    await withManager(fixture, { password: '   ' }, async (manager) => {
      await expect(manager.walletConnect(WALLET_CONNECT_OPTIONS)).rejects.toThrow('cannot be blank');
    });
    await withManager(fixture, { password: '   ', passwordProvider: unusedProvider }, async (manager) => {
      await expect(manager.walletConnect(WALLET_CONNECT_OPTIONS)).rejects.toThrow('cannot be blank');
    });

    expect(requestAccessCalls).toBe(0);
    expect(initClientStub.called).toBe(false);
    expect(providerCalls).toBe(0);
    expect(await fixture.agent.firstLaunch()).toBe(true);
    expect(await fixture.vault.isInitialized()).toBe(false);
  });

  test('post-approval vault setup failure preserves cause and instructs wallet revocation while leaving vault uninitialized', async () => {
    // Handler connect: simulated DID publication failure during first-launch vault initialize.
    const handlerFixture = createRealVaultFixture();
    handlerFixture.publishStub.callsFake(async ({ did: publishing }) => ({
      didDocument         : structuredClone(publishing.document),
      didDocumentMetadata : { published: false },
    }));
    const handlerResult = await createConnectResult();
    let requestAccessCalls = 0;

    let handlerError: unknown;
    await withManager(handlerFixture, { password: 'valid-password' }, async (manager) => {
      try {
        await manager.connect({
          modules        : TEST_MODULES,
          connectHandler : {
            requestAccess: async () => { requestAccessCalls++; return handlerResult; },
          },
        });
      } catch (error: unknown) {
        handlerError = error;
      }
    });

    expect(requestAccessCalls).toBe(1);
    expect(handlerError).toBeInstanceOf(Error);
    expect((handlerError as Error).message).toContain('Revoke the approved session in your wallet.');
    expect((handlerError as Error).cause).toBeInstanceOf(Error);
    expect(((handlerError as Error).cause as Error).message).toContain('Failed to publish vault DID');
    expect(await handlerFixture.agent.firstLaunch()).toBe(true);
    expect(await handlerFixture.vault.isInitialized()).toBe(false);
    expect(await readPersistedSession(handlerFixture.storage)).toBeNull();

    // WalletConnect relay: same post-approval DID publication failure handling.
    const walletFixture = createRealVaultFixture();
    walletFixture.publishStub.callsFake(async ({ did: publishing }) => ({
      didDocument         : structuredClone(publishing.document),
      didDocumentMetadata : { published: false },
    }));
    const initClientStub = sinon.stub(WalletConnect, 'initClient').resolves(await createConnectResult());

    let walletError: unknown;
    await withManager(walletFixture, { password: 'valid-password' }, async (manager) => {
      try {
        await manager.walletConnect(WALLET_CONNECT_OPTIONS);
      } catch (error: unknown) {
        walletError = error;
      }
    });

    expect(initClientStub.callCount).toBe(1);
    expect(walletError).toBeInstanceOf(Error);
    expect((walletError as Error).message).toContain('Revoke the approved session in your wallet.');
    expect((walletError as Error).cause).toBeInstanceOf(Error);
    expect(((walletError as Error).cause as Error).message).toContain('Failed to publish vault DID');
    expect(await walletFixture.agent.firstLaunch()).toBe(true);
    expect(await walletFixture.vault.isInitialized()).toBe(false);
    expect(await readPersistedSession(walletFixture.storage)).toBeNull();

    // Manager lifecycle invalidation after approval propagates untouched (not wrapped as a vault setup error).
    const invalidatedFixture = createRealVaultFixture();
    let providerEntered!: () => void;
    const waitingOnProvider = new Promise<void>((resolve) => { providerEntered = resolve; });
    let releaseProvider!: () => void;
    const providerGate = new Promise<void>((resolve) => { releaseProvider = resolve; });

    let invalidationError: unknown;
    await withManager(
      invalidatedFixture,
      {
        passwordProvider: PasswordProvider.fromCallback(async () => {
          providerEntered();
          await providerGate;
          return 'valid-password';
        }),
      },
      async (manager) => {
        const pendingConnect = manager.connect({
          modules        : TEST_MODULES,
          connectHandler : { requestAccess: async () => createConnectResult() },
        });
        await waitingOnProvider;
        const shutdownPromise = manager.shutdown();
        releaseProvider();
        await shutdownPromise;
        try {
          await pendingConnect;
        } catch (error: unknown) {
          invalidationError = error;
        }
      },
    );

    expect(invalidationError).toBeInstanceOf(Error);
    expect((invalidationError as Error).message).toBe(
      '[@enbox/auth] Connection attempt was invalidated by a session lifecycle change.'
    );
    expect((invalidationError as Error).cause).toBeUndefined();
    expect(await invalidatedFixture.vault.isInitialized()).toBe(false);
  });

  test('concurrent delegated connects racing on a shared vault store initialize once and both succeed', async () => {
    const sharedVaultStore = new MemoryStore<string, string>();
    const fixtureA = createRealVaultFixture(sharedVaultStore);
    const fixtureB = createRealVaultFixture(sharedVaultStore);
    const initSpyA = sinon.spy(fixtureA.vault, 'initialize');
    const initSpyB = sinon.spy(fixtureB.vault, 'initialize');
    const resultA = await createConnectResult();
    const resultB = await createConnectResult();

    let pausedProviders = 0;
    let notifyBothPaused!: () => void;
    const bothProvidersPaused = new Promise<void>((resolve) => { notifyBothPaused = resolve; });
    let releaseProviders!: () => void;
    const providerGate = new Promise<void>((resolve) => { releaseProviders = resolve; });

    const createSynchronizedProvider = (): PasswordProvider => PasswordProvider.fromCallback(async ({ reason }) => {
      // Both managers saw firstLaunch === true after grant validation and paused before locking.
      expect(reason).toBe('create');
      pausedProviders++;
      if (pausedProviders === 2) {
        notifyBothPaused();
      }
      await providerGate;
      return 'shared-race-secret';
    });

    const [sessionA, sessionB] = await withManager(
      fixtureA,
      { passwordProvider: createSynchronizedProvider() },
      async (managerA) => withManager(
        fixtureB,
        { passwordProvider: createSynchronizedProvider() },
        async (managerB) => {
          const connectA = managerA.connect({
            modules        : TEST_MODULES,
            connectHandler : { requestAccess: async () => resultA },
          });
          const connectB = managerB.connect({
            modules        : TEST_MODULES,
            connectHandler : { requestAccess: async () => resultB },
          });

          await bothProvidersPaused;
          releaseProviders();

          const sessions = await Promise.all([connectA, connectB]);
          expect(fixtureA.vault.isLocked()).toBe(false);
          expect(fixtureB.vault.isLocked()).toBe(false);
          return sessions;
        },
      ),
    );

    expect(initSpyA.callCount + initSpyB.callCount).toBe(1);
    expect(sessionA.did).toBe(OWNER_DID);
    expect(sessionA.delegateDid).toBe(resultA.delegatePortableDid.uri);
    expect(sessionB.did).toBe(OWNER_DID);
    expect(sessionB.delegateDid).toBe(resultB.delegatePortableDid.uri);
    expect(fixtureA.agent.agentDid.uri).toBe(fixtureB.agent.agentDid.uri);
  });

  test('new vault initialized concurrently during approval is unlocked cleanly on re-check', async () => {
    const fixture = createRealVaultFixture();
    const connectResult = await createConnectResult();

    await withManager(fixture, { password: 'shared-password' }, async (manager) => {
      const session = await manager.connect({
        modules        : TEST_MODULES,
        connectHandler : {
          requestAccess: async () => {
            // Simulate another tab initializing the vault while approval is pending.
            await fixture.agent.initialize({ password: 'shared-password' });
            await fixture.vault.lock();
            return connectResult;
          },
        },
      });
      expect(session.did).toBe(OWNER_DID);
      expect(session.delegateDid).toBe(connectResult.delegatePortableDid.uri);
      expect(fixture.vault.isLocked()).toBe(false);
    });
  });

  test('owner vault flows (connectVault, restoreSession, restoreFromPhrase) emit SECURITY WARNING when password is omitted', async () => {
    const warnStub = sinon.stub(console, 'warn');

    const ownerFixture = createRealVaultFixture();
    await withManager(ownerFixture, {}, async (manager) => {
      const session = await manager.connectVault({ sync: 'off' });
      expect(session.did).toBe(ownerFixture.agent.agentDid.uri);
      await manager.lock();
    });
    await withManager(ownerFixture, {}, async (restoredManager) => {
      const restored = await restoredManager.restoreSession();
      expect(restored?.did).toBe(ownerFixture.agent.agentDid.uri);
    });

    const recoveryFixture = createRealVaultFixture();
    await withManager(recoveryFixture, {}, async (manager) => {
      await manager.restoreFromPhrase({
        recoveryPhrase : TEST_RECOVERY_PHRASE,
        password       : undefined as unknown as string,
        sync           : 'off',
      });
    });

    expect(warnStub.callCount).toBe(3);
    for (let i = 0; i < 3; i++) {
      expect(String(warnStub.getCall(i).args[0])).toContain('SECURITY WARNING');
    }
  });
});
