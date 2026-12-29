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

  test('existing vault with wrong password fails before handler.requestAccess() and WalletConnect.initClient()', async () => {
    const fixture = createRealVaultFixture();
    await fixture.agent.initialize({ password: 'correct-password' });
    await fixture.vault.lock();

    let requestAccessCalls = 0;
    await withManager(fixture, {}, async (manager) => {
      await expect(manager.connect({
        modules        : TEST_MODULES,
        password       : 'wrong-password',
        connectHandler : { requestAccess: async () => { requestAccessCalls++; return createConnectResult(); } },
      })).rejects.toThrow();
    });

    const initClientStub = sinon.stub(WalletConnect, 'initClient').resolves(await createConnectResult());
    await withManager(fixture, { password: 'wrong-password' }, async (manager) => {
      await expect(manager.walletConnect(WALLET_CONNECT_OPTIONS)).rejects.toThrow();
    });

    expect(requestAccessCalls).toBe(0);
    expect(initClientStub.called).toBe(false);
    expect(fixture.vault.isLocked()).toBe(true);
  });

  test('new vault with blank password (explicit, default, or from passwordProvider) fails before wallet approval', async () => {
    const fixture = createRealVaultFixture();
    let requestAccessCalls = 0;
    const handler = { requestAccess: async (): Promise<ConnectResult> => { requestAccessCalls++; return createConnectResult(); } };
    const initClientStub = sinon.stub(WalletConnect, 'initClient').resolves(await createConnectResult());
    let unusedProviderCalls = 0;
    const validProvider = PasswordProvider.fromCallback(async () => { unusedProviderCalls++; return 'unused-secret'; });
    const blankProviders = [
      PasswordProvider.fromCallback(async () => ''),
      PasswordProvider.fromCallback(async () => '   '),
    ];

    const managerCases: Array<{ managerOpts: Partial<AuthManagerOptions>; connectPassword?: string }> = [
      { managerOpts: {}, connectPassword: '' },
      { managerOpts: {}, connectPassword: '   ' },
      { managerOpts: { password: '' } },
      { managerOpts: { password: '   ', passwordProvider: validProvider } },
      { managerOpts: { passwordProvider: blankProviders[0] } },
      { managerOpts: { passwordProvider: blankProviders[1] } },
    ];

    for (const { managerOpts, connectPassword } of managerCases) {
      await withManager(fixture, managerOpts, async (manager) => {
        await expect(manager.connect({
          modules        : TEST_MODULES,
          password       : connectPassword,
          connectHandler : handler,
        })).rejects.toThrow('cannot be blank');

        if (connectPassword === undefined) {
          await expect(manager.walletConnect(WALLET_CONNECT_OPTIONS)).rejects.toThrow('cannot be blank');
        }
      });
    }

    expect(requestAccessCalls).toBe(0);
    expect(unusedProviderCalls).toBe(0);
    expect(initClientStub.called).toBe(false);
    expect(await fixture.agent.firstLaunch()).toBe(true);
    expect(await fixture.vault.isInitialized()).toBe(false);
  });

  test('new vault with blank password falls through to passwordProvider on connect() and walletConnect()', async () => {
    const warnStub = sinon.stub(console, 'warn');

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

  test('new vault with omitted password creates vault after approval, connects, and restores without warning', async () => {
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

    const walletFixture = createRealVaultFixture();
    sinon.stub(WalletConnect, 'initClient').resolves(await createConnectResult());
    await withManager(walletFixture, {}, async (manager) => {
      const session = await manager.walletConnect(WALLET_CONNECT_OPTIONS);
      expect(session.did).toBe(OWNER_DID);
    });

    expect(warnStub.called).toBe(false);
  });

  test('new vault with denied approval or invalid grants leaves vault uninitialized without warning', async () => {
    const warnStub = sinon.stub(console, 'warn');
    const fixture = createRealVaultFixture();
    const invalidResult = await createConnectResult(false);
    let vaultUnlockedEmitted = false;

    await withManager(fixture, {}, async (manager) => {
      manager.on('vault-unlocked', () => { vaultUnlockedEmitted = true; });

      for (const denied of [undefined, null] as unknown[]) {
        await expect(manager.connect({
          modules        : TEST_MODULES,
          connectHandler : { requestAccess: async () => denied as ConnectResult | undefined },
        })).rejects.toBeInstanceOf(ConnectDeniedError);
      }

      await expect(manager.connect({
        modules        : TEST_MODULES,
        connectHandler : { requestAccess: async () => invalidResult },
      })).rejects.toThrow('returned no grants');

      const initClientStub = sinon.stub(WalletConnect, 'initClient');
      initClientStub.onFirstCall().resolves(undefined);
      await expect(manager.walletConnect(WALLET_CONNECT_OPTIONS)).rejects.toBeInstanceOf(ConnectDeniedError);

      initClientStub.onSecondCall().resolves(invalidResult);
      await expect(manager.walletConnect(WALLET_CONNECT_OPTIONS)).rejects.toThrow('returned no grants');
    });

    expect(await fixture.agent.firstLaunch()).toBe(true);
    expect(await fixture.vault.isInitialized()).toBe(false);
    expect(vaultUnlockedEmitted).toBe(false);
    expect(warnStub.called).toBe(false);
  });

  test('first-launch vault setup failure after approval preserves cause, instructs revocation, and leaves no vault or session', async () => {
    const handlerFixture = createRealVaultFixture();
    const handlerFailure = new Error('DID publication failed');
    handlerFixture.publishStub.rejects(handlerFailure);

    await withManager(handlerFixture, {}, async (manager) => {
      const error = await manager.connect({
        modules        : TEST_MODULES,
        connectHandler : { requestAccess: async () => createConnectResult() },
      }).catch((cause: unknown) => cause);

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('Revoke the approved session in your wallet.');
      expect((error as Error).cause).toBe(handlerFailure);
    });

    expect(await handlerFixture.agent.firstLaunch()).toBe(true);
    expect(await handlerFixture.vault.isInitialized()).toBe(false);
    expect(await readPersistedSession(handlerFixture.storage)).toBeNull();

    const walletFixture = createRealVaultFixture();
    const walletFailure = new Error('relay DID publication failed');
    walletFixture.publishStub.rejects(walletFailure);
    sinon.stub(WalletConnect, 'initClient').resolves(await createConnectResult());

    await withManager(walletFixture, {}, async (manager) => {
      const error = await manager.walletConnect(WALLET_CONNECT_OPTIONS).catch((cause: unknown) => cause);

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('Revoke the approved session in your wallet.');
      expect((error as Error).cause).toBe(walletFailure);
    });

    expect(await walletFixture.agent.firstLaunch()).toBe(true);
    expect(await walletFixture.vault.isInitialized()).toBe(false);
    expect(await readPersistedSession(walletFixture.storage)).toBeNull();
  });

  test('manager invalidation during post-approval first-launch setup propagates unwrapped', async () => {
    const fixture = createRealVaultFixture();
    const result = await createConnectResult();
    let publishStarted!: () => void;
    const waitingForPublish = new Promise<void>((resolve) => { publishStarted = resolve; });
    let releasePublish!: () => void;
    const publishGate = new Promise<void>((resolve) => { releasePublish = resolve; });

    fixture.publishStub.callsFake(async ({ did: publishing }) => {
      publishStarted();
      await publishGate;
      return {
        didDocument         : structuredClone(publishing.document),
        didDocumentMetadata : { published: true },
      };
    });

    await withManager(fixture, {}, async (manager) => {
      const connectPromise = manager.connect({
        modules        : TEST_MODULES,
        connectHandler : { requestAccess: async () => result },
      });

      await waitingForPublish;
      const lockPromise = manager.lock();
      releasePublish();

      const error = await connectPromise.catch((cause: unknown) => cause);
      await lockPromise;

      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain('invalidated by a session lifecycle change');
      expect((error as Error).message).not.toContain('Revoke the approved session in your wallet.');
      expect((error as Error).cause).toBeUndefined();
    });

    expect(await readPersistedSession(fixture.storage)).toBeNull();
  });

  test('concurrent delegated connects racing on a shared vault store initialize once and both succeed', async () => {
    const sharedVaultStore = new MemoryStore<string, string>();
    const fixtureA = createRealVaultFixture(sharedVaultStore);
    const fixtureB = createRealVaultFixture(sharedVaultStore);
    const initSpyA = sinon.spy(fixtureA.vault, 'initialize');
    const initSpyB = sinon.spy(fixtureB.vault, 'initialize');
    const resultA = await createConnectResult();
    const resultB = await createConnectResult();

    let inApproval = 0;
    let notifyBothInApproval!: () => void;
    const bothInApproval = new Promise<void>((resolve) => { notifyBothInApproval = resolve; });
    let releaseApprovals!: () => void;
    const approvalGate = new Promise<void>((resolve) => { releaseApprovals = resolve; });

    const createSynchronizedHandler = (result: ConnectResult): { requestAccess: () => Promise<ConnectResult> } => ({
      requestAccess: async (): Promise<ConnectResult> => {
        inApproval++;
        if (inApproval === 2) {
          notifyBothInApproval();
        }
        await approvalGate;
        return result;
      },
    });

    const [sessionA, sessionB] = await withManager(
      fixtureA,
      { password: 'shared-race-secret' },
      async (managerA) => withManager(
        fixtureB,
        { password: 'shared-race-secret' },
        async (managerB) => {
          const connectA = managerA.connect({
            modules        : TEST_MODULES,
            connectHandler : createSynchronizedHandler(resultA),
          });
          const connectB = managerB.connect({
            modules        : TEST_MODULES,
            connectHandler : createSynchronizedHandler(resultB),
          });

          await bothInApproval;
          releaseApprovals();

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

  test('owner vault flows emit SECURITY WARNING when password is omitted', async () => {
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
