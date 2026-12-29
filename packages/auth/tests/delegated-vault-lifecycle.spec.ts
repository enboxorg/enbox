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
import { WalletConnect } from '../src/wallet-connect-client.js';

const OWNER_DID = 'did:dht:owner456';
const MODULE_URI = 'https://example.com/delegated-vault-lifecycle';
const TEST_RECOVERY_PHRASE = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';

const TEST_MODULES: DwnModuleDefinition[] = [
  {
    module    : MODULE_URI,
    published : true,
    types     : {},
    structure : {},
  },
];

const TEST_PERMISSION_REQUESTS: ConnectPermissionRequest[] = [
  {
    moduleDefinition : TEST_MODULES[0],
    permissionScopes : [
      { interface: 'Records', method: 'Write', module: MODULE_URI },
    ],
  },
];

function createGrantMessage({
  grantId = 'grant-1',
  grantor = OWNER_DID,
  grantee,
}: {
  grantId?: string;
  grantor?: string;
  grantee: string;
}): DwnDataEncodedRecordsWriteMessage {
  const grantBytes = Convert.object({
    dateExpires : '2040-01-01T00:00:00.000000Z',
    delegated   : true,
    scope       : { interface: 'Records', method: 'Write', module: MODULE_URI },
  }).toUint8Array();

  return {
    recordId    : grantId,
    contextId   : grantId,
    encodedData : Convert.uint8Array(grantBytes).toBase64Url(),
    descriptor  : {
      interface   : 'Records',
      method      : 'Write',
      module      : 'https://identity.foundation/dwn/permissions',
      modulePath  : 'grant',
      recipient   : grantee,
      dateCreated : '2026-01-01T00:00:00.000000Z',
      dataFormat  : 'application/json',
      dataCid     : 'bafytest',
      dataSize    : grantBytes.byteLength,
    },
    authorization: {
      signature: {
        signatures: [{
          protected: Convert.object({ kid: `${grantor}#key-1` }).toBase64Url(),
        }],
      },
    },
  } as unknown as DwnDataEncodedRecordsWriteMessage;
}

async function createConnectResult(includeGrants = true): Promise<ConnectResult> {
  const delegateDid = await DidJwk.create();
  const delegatePortableDid = await delegateDid.export();
  return {
    connectedDid   : OWNER_DID,
    delegatePortableDid,
    delegateGrants : includeGrants
      ? [createGrantMessage({ grantee: delegatePortableDid.uri })]
      : [],
  };
}

type RealVaultFixture = {
  agent: EnboxUserAgent;
  storage: MemoryStorage;
  vault: HdIdentityVault;
  vaultStore: MemoryStore<string, string>;
};

function createRealVaultFixture(): RealVaultFixture {
  const vaultStore = new MemoryStore<string, string>();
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

  // Avoid live DHT network calls when owner vault flows publish or resolve DIDs.
  sinon.stub(did, 'refreshResolution').callsFake(async (didUri): Promise<DidResolutionResult> => ({
    didDocument: {
      id      : didUri,
      service : [{ id: `${didUri}#dwn`, type: 'DecentralizedWebNode', serviceEndpoint: ['https://dwn.example'] }],
    },
    didDocumentMetadata   : {},
    didResolutionMetadata : {},
  }));
  sinon.stub(did, 'publish').callsFake(async ({ did: publishing }) => ({
    didDocument         : structuredClone(publishing.document),
    didDocumentMetadata : { published: true },
  }));

  return { agent, storage: new MemoryStorage(), vault, vaultStore };
}

describe('delegated vault lifecycle (real EnboxUserAgent and HdIdentityVault)', () => {
  afterEach((): void => {
    sinon.restore();
  });

  test('existing vault with wrong password fails BEFORE handler.requestAccess() is called', async () => {
    const { agent, storage, vault } = createRealVaultFixture();
    await agent.initialize({ password: 'correct-password' });
    await vault.lock();

    let requestAccessCalls = 0;
    const manager = await AuthManager.create({ agent, storage, sync: 'off' });
    try {
      await expect(
        manager.connect({
          modules        : TEST_MODULES,
          password       : 'wrong-password',
          connectHandler : {
            requestAccess: async () => {
              requestAccessCalls++;
              return createConnectResult();
            },
          },
        }),
      ).rejects.toThrow();

      expect(requestAccessCalls).toBe(0);
      expect(vault.isLocked()).toBe(true);
    } finally {
      await manager.shutdown();
    }
  });

  test('existing vault with wrong password fails BEFORE WalletConnect.initClient() is called', async () => {
    const { agent, storage, vault } = createRealVaultFixture();
    await agent.initialize({ password: 'correct-password' });
    await vault.lock();

    const initClientStub = sinon.stub(WalletConnect, 'initClient').resolves(await createConnectResult());
    const manager = await AuthManager.create({
      agent,
      storage,
      password : 'wrong-password',
      sync     : 'off',
    });
    try {
      await expect(
        manager.walletConnect({
          displayName         : 'Test App',
          connectServerUrl    : 'https://relay.example.com',
          permissionRequests  : TEST_PERMISSION_REQUESTS,
          onWalletUriReady    : () => {},
          onVerificationReady : () => {},
        }),
      ).rejects.toThrow();

      expect(initClientStub.called).toBe(false);
      expect(vault.isLocked()).toBe(true);
    } finally {
      await manager.shutdown();
    }
  });

  test('new vault with blank password and configured passwordProvider falls through to provider and connects cleanly', async () => {
    const warnStub = sinon.stub(console, 'warn');
    const { agent, storage, vault } = createRealVaultFixture();
    const connectResult = await createConnectResult();
    const provider = PasswordProvider.fromCallback(async () => 'provider-secret');
    const manager = await AuthManager.create({
      agent,
      storage,
      passwordProvider : provider,
      sync             : 'off',
    });

    try {
      const session = await manager.connect({
        modules        : TEST_MODULES,
        password       : '',
        connectHandler : {
          requestAccess: async () => connectResult,
        },
      });

      expect(session.did).toBe(OWNER_DID);
      expect(session.delegateDid).toBe(connectResult.delegatePortableDid.uri);
      expect(await agent.firstLaunch()).toBe(false);
      expect(warnStub.called).toBe(false);

      // Verify the real vault was actually initialized with the provider's password.
      await vault.lock();
      await expect(vault.unlock({ password: 'wrong-password' })).rejects.toThrow();
      await vault.unlock({ password: 'provider-secret' });
      expect(vault.isLocked()).toBe(false);
    } finally {
      await manager.shutdown();
    }
  });

  test('new vault with blank defaultPassword and passwordProvider falls through cleanly on walletConnect()', async () => {
    const warnStub = sinon.stub(console, 'warn');
    const { agent, storage, vault } = createRealVaultFixture();
    const connectResult = await createConnectResult();
    sinon.stub(WalletConnect, 'initClient').resolves(connectResult);
    const manager = await AuthManager.create({
      agent,
      storage,
      password         : '',
      passwordProvider : PasswordProvider.fromCallback(async () => 'relay-provider-secret'),
      sync             : 'off',
    });

    try {
      const session = await manager.walletConnect({
        displayName         : 'Test App',
        connectServerUrl    : 'https://relay.example.com',
        permissionRequests  : TEST_PERMISSION_REQUESTS,
        onWalletUriReady    : () => {},
        onVerificationReady : () => {},
      });

      expect(session.did).toBe(OWNER_DID);
      expect(session.delegateDid).toBe(connectResult.delegatePortableDid.uri);
      expect(warnStub.called).toBe(false);

      await vault.lock();
      await vault.unlock({ password: 'relay-provider-secret' });
      expect(vault.isLocked()).toBe(false);
    } finally {
      await manager.shutdown();
    }
  });

  test('new vault with cancelled approval or invalid grants never initializes the vault and emits no warning', async () => {
    const warnStub = sinon.stub(console, 'warn');
    const { agent, storage, vault } = createRealVaultFixture();
    const invalidResult = await createConnectResult(false);
    const manager = await AuthManager.create({ agent, storage, sync: 'off' });

    try {
      // 1. Cancelled handler connect.
      await expect(
        manager.connect({
          modules        : TEST_MODULES,
          connectHandler : { requestAccess: async () => undefined },
        }),
      ).rejects.toBeInstanceOf(ConnectDeniedError);
      expect(await agent.firstLaunch()).toBe(true);
      expect(await vault.isInitialized()).toBe(false);

      // 2. Handler connect returning invalid (empty) grants.
      await expect(
        manager.connect({
          modules        : TEST_MODULES,
          connectHandler : { requestAccess: async () => invalidResult },
        }),
      ).rejects.toThrow('returned no grants');
      expect(await agent.firstLaunch()).toBe(true);
      expect(await vault.isInitialized()).toBe(false);

      // 3. Denied walletConnect.
      const initClientStub = sinon.stub(WalletConnect, 'initClient');
      initClientStub.onFirstCall().resolves(undefined);
      await expect(
        manager.walletConnect({
          displayName         : 'Test App',
          connectServerUrl    : 'https://relay.example.com',
          permissionRequests  : TEST_PERMISSION_REQUESTS,
          onWalletUriReady    : () => {},
          onVerificationReady : () => {},
        }),
      ).rejects.toBeInstanceOf(ConnectDeniedError);
      expect(await agent.firstLaunch()).toBe(true);
      expect(await vault.isInitialized()).toBe(false);

      // 4. walletConnect returning invalid (empty) grants.
      initClientStub.onSecondCall().resolves(invalidResult);
      await expect(
        manager.walletConnect({
          displayName         : 'Test App',
          connectServerUrl    : 'https://relay.example.com',
          permissionRequests  : TEST_PERMISSION_REQUESTS,
          onWalletUriReady    : () => {},
          onVerificationReady : () => {},
        }),
      ).rejects.toThrow('returned no grants');
      expect(await agent.firstLaunch()).toBe(true);
      expect(await vault.isInitialized()).toBe(false);

      expect(warnStub.called).toBe(false);
    } finally {
      await manager.shutdown();
    }
  });

  test('new vault with no password or provider creates vault AFTER approval, connects cleanly, and restores without warning', async () => {
    const warnStub = sinon.stub(console, 'warn');
    const { agent, storage, vault } = createRealVaultFixture();
    const connectResult = await createConnectResult();
    let firstLaunchDuringApproval: boolean | undefined;

    const manager = await AuthManager.create({ agent, storage, sync: 'off' });
    let restoredManager: AuthManager | undefined;
    try {
      const session = await manager.connect({
        modules        : TEST_MODULES,
        connectHandler : {
          requestAccess: async () => {
            firstLaunchDuringApproval = await agent.firstLaunch();
            return connectResult;
          },
        },
      });

      expect(firstLaunchDuringApproval).toBe(true);
      expect(await agent.firstLaunch()).toBe(false);
      expect(await vault.isInitialized()).toBe(true);
      expect(session.did).toBe(OWNER_DID);
      expect(session.delegateDid).toBe(connectResult.delegatePortableDid.uri);
      expect(warnStub.called).toBe(false);

      // Lock and restore the delegated session with omitted password: still no warning.
      await manager.lock();
      restoredManager = await AuthManager.create({ agent, storage, sync: 'off' });
      const restored = await restoredManager.restoreSession();

      expect(restored).toBeDefined();
      expect(restored!.did).toBe(OWNER_DID);
      expect(restored!.delegateDid).toBe(connectResult.delegatePortableDid.uri);
      expect(warnStub.called).toBe(false);
    } finally {
      await restoredManager?.shutdown();
      await manager.shutdown();
    }
  });

  test('new vault initialized concurrently during wallet approval is unlocked cleanly on re-check', async () => {
    const { agent, storage, vault } = createRealVaultFixture();
    const connectResult = await createConnectResult();
    const manager = await AuthManager.create({
      agent,
      storage,
      password : 'shared-password',
      sync     : 'off',
    });

    try {
      const session = await manager.connect({
        modules        : TEST_MODULES,
        connectHandler : {
          requestAccess: async () => {
            // Simulate another tab initializing the vault while approval is pending.
            await agent.initialize({ password: 'shared-password' });
            await vault.lock();
            return connectResult;
          },
        },
      });

      expect(session.did).toBe(OWNER_DID);
      expect(session.delegateDid).toBe(connectResult.delegatePortableDid.uri);
      expect(vault.isLocked()).toBe(false);
    } finally {
      await manager.shutdown();
    }
  });

  test('owner vault flows (connectVault, restoreFromPhrase, owner restoreSession) still emit SECURITY WARNING when password is omitted', async () => {
    const warnStub = sinon.stub(console, 'warn');

    // 1. connectVault() + owner restoreSession() with omitted password.
    const ownerFixture = createRealVaultFixture();
    const ownerManager = await AuthManager.create({
      agent   : ownerFixture.agent,
      storage : ownerFixture.storage,
      sync    : 'off',
    });
    let restoredOwnerManager: AuthManager | undefined;
    try {
      const session = await ownerManager.connectVault({ sync: 'off' });
      expect(session.did).toBe(ownerFixture.agent.agentDid.uri);
      expect(warnStub.callCount).toBe(1);
      expect(String(warnStub.getCall(0).args[0])).toContain('SECURITY WARNING');

      await ownerManager.lock();
      restoredOwnerManager = await AuthManager.create({
        agent   : ownerFixture.agent,
        storage : ownerFixture.storage,
        sync    : 'off',
      });
      const restored = await restoredOwnerManager.restoreSession();
      expect(restored?.did).toBe(ownerFixture.agent.agentDid.uri);
      expect(warnStub.callCount).toBe(2);
      expect(String(warnStub.getCall(1).args[0])).toContain('SECURITY WARNING');
    } finally {
      await restoredOwnerManager?.shutdown();
      await ownerManager.shutdown();
    }

    // 2. restoreFromPhrase() with omitted password.
    const recoveryFixture = createRealVaultFixture();
    const recoveryManager = await AuthManager.create({
      agent   : recoveryFixture.agent,
      storage : recoveryFixture.storage,
      sync    : 'off',
    });
    try {
      await recoveryManager.restoreFromPhrase({
        recoveryPhrase : TEST_RECOVERY_PHRASE,
        password       : undefined as unknown as string,
        sync           : 'off',
      });
      expect(warnStub.callCount).toBe(3);
      expect(String(warnStub.getCall(2).args[0])).toContain('SECURITY WARNING');
    } finally {
      await recoveryManager.shutdown();
    }
  });
});
