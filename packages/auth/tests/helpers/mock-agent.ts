/**
 * Shared mock factory for EnboxUserAgent used across tests.
 * @module
 */

import type { EnboxUserAgent } from '@enbox/agent';

import { PermissionsModule } from '@enbox/dwn-sdk-js';
import { DwnPermissionGrant, InMemorySecretStore } from '@enbox/agent';

/** Minimal BearerIdentity-like object for testing. */
export interface MockIdentity {
  did: { uri: string };
  metadata: {
    name: string;
    tenant: string;
    connectedDid?: string;
  };
}

/** Create a mock identity with defaults. */
export function createMockIdentity(overrides: Partial<MockIdentity> = {}): MockIdentity {
  return {
    did      : overrides.did ?? { uri: 'did:dht:testuser123' },
    metadata : {
      name         : 'Default',
      tenant       : 'did:dht:testagent',
      connectedDid : undefined,
      ...overrides.metadata,
    },
  };
}

/**
 * A deterministic AES-256-GCM key for mock vault encrypt/decrypt.
 * This simulates the real vault CEK without requiring password derivation.
 */
const MOCK_CEK = new Uint8Array(32); // all-zeros key — test-only

async function mockEncryptData({ plaintext }: { plaintext: Uint8Array }): Promise<string> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const key = await globalThis.crypto.subtle.importKey('raw', MOCK_CEK, 'AES-GCM', false, ['encrypt']);
  const ct = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext.buffer as ArrayBuffer));
  // Encode as a 5-segment "JWE-like" string so decryptStoredKeys detects it.
  const b64url = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64url');
  return `eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..${b64url(iv)}.${b64url(ct.slice(0, -16))}.${b64url(ct.slice(-16))}`;
}

async function mockDecryptData({ jwe }: { jwe: string }): Promise<Uint8Array> {
  const parts = jwe.split('.');
  const iv = Buffer.from(parts[2], 'base64url');
  const ctBody = Buffer.from(parts[3], 'base64url');
  const tag = Buffer.from(parts[4], 'base64url');
  const ct = new Uint8Array([...ctBody, ...tag]);
  const key = await globalThis.crypto.subtle.importKey('raw', MOCK_CEK, 'AES-GCM', false, ['decrypt']);
  const pt = await globalThis.crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
  return new Uint8Array(pt);
}

export interface MockAgentOverrides {
  firstLaunch?: () => Promise<boolean>;
  initialize?: (params: any) => Promise<string>;
  start?: (params: any) => Promise<void>;
  identityList?: () => Promise<MockIdentity[]>;
  identityCreate?: (params: any) => Promise<MockIdentity>;
  identityGet?: (params: any) => Promise<MockIdentity | undefined>;
  identityImport?: (params: any) => Promise<MockIdentity>;
  identityDelete?: (params: any) => Promise<void>;
  identityExport?: (params: any) => Promise<any>;
  identityGetDwnEndpoints?: (params: any) => Promise<string[]>;
  identityGetDwnEndpointStatus?: (params: any) => Promise<any>;
  identitySetDwnEndpoints?: (params: any) => Promise<void>;
  identityConnectedIdentity?: () => Promise<MockIdentity | undefined>;
  didExport?: (params: any) => Promise<any>;
  didDelete?: (params: any) => Promise<void>;
  dwnSetCachedLocalDwnEndpoint?: (endpoint: string) => Promise<boolean>;
  dwnProcessRawMessage?: (tenant: string, message: any, options?: any) => Promise<any>;
  dwnIsRemoteMode?: boolean;
  dwnClearDelegateDecryptionKeys?: (delegateDid?: string) => void;
  syncResolveOwnerModuleScope?: (params: any, lifecycleOptions?: any) => Promise<[string, ...string[]]>;
  syncSetIdentityOptions?: (params: any, lifecycleOptions?: any) => Promise<void>;
  syncEnsureIdentityOptions?: (params: any, lifecycleOptions?: any) => Promise<boolean>;
  syncRemoveIdentity?: (did: string, lifecycleOptions?: any) => Promise<void>;
  syncStartSync?: (params: any) => Promise<void>;
  syncStopSync?: (timeout: number) => Promise<void>;
  syncSync?: (direction: string) => Promise<void>;
  syncDrainTo?: (endpoint: string, options?: any) => Promise<any>;
  syncClose?: () => Promise<void>;
  syncHasActiveSubscriptions?: boolean;
  processDwnRequest?: (params: any) => Promise<any>;
  permissionsClear?: () => Promise<void>;
  permissionsFetchGrants?: (params: any) => Promise<any[]>;
  permissionsFetchRevokedGrantIds?: (params: any) => Promise<Set<string>>;
  permissionsIsGrantRevoked?: (params: any) => Promise<boolean>;
  rpcGetServerInfo?: (url: string) => Promise<any>;
  rpcSendDwnRequest?: (params: any) => Promise<any>;
  vaultIsInitialized?: () => Promise<boolean>;
  vaultIsLocked?: () => boolean;
  vaultUnlock?: (params: any) => Promise<void>;
  vaultLock?: () => Promise<void>;
  shutdown?: (options?: { syncStopTimeoutMs?: number }) => Promise<void>;
  vaultChangePassword?: (params: any) => Promise<void>;
  vaultResetPasswordWithRecoveryPhrase?: (params: any) => Promise<void>;
  vaultBackup?: () => Promise<any>;
  vaultRestore?: (params: any) => Promise<void>;
  vaultGetDid?: () => Promise<any>;
  vaultEncryptData?: (params: { plaintext: Uint8Array }) => Promise<string>;
  vaultDecryptData?: (params: { jwe: string }) => Promise<Uint8Array>;
}

/**
 * Create a fully-mocked EnboxUserAgent with sensible defaults.
 *
 * All methods are mocked with no-op defaults that can be overridden.
 */
export function createMockAgent(overrides: MockAgentOverrides = {}): EnboxUserAgent {
  const defaultIdentity = createMockIdentity();
  const processDwnRequest = overrides.processDwnRequest ?? (async (params: any): Promise<any> => {
    // RecordsQuery returns 200 with empty entries (used by deriveActiveSyncScope).
    // All other DWN messages return 202 Accepted.
    if (params?.messageType === 'RecordsQuery') {
      return { reply: { status: { code: 200, detail: 'OK' }, entries: [] } };
    }
    return { reply: { status: { code: 202, detail: 'Accepted' } } };
  });
  const permissionsFetchGrants = overrides.permissionsFetchGrants ?? (async (params: any): Promise<any[]> => {
    const tags = params.module !== undefined ? { module: params.module } : undefined;
    const { reply } = await processDwnRequest({
      author        : params.author,
      target        : params.target,
      messageType   : 'RecordsQuery',
      messageParams : {
        filter: {
          author     : params.grantor,
          recipient  : params.grantee,
          module     : PermissionsModule.uri,
          modulePath : PermissionsModule.grantPath,
          tags,
        },
      },
    });
    if (reply.status.code !== 200) {
      throw new Error(`mock fetchGrants failed: ${reply.status.detail}`);
    }

    return (reply.entries ?? []).map((entry: any) => ({
      grant   : DwnPermissionGrant.parse(entry),
      message : entry,
    }));
  });
  const identityGetDwnEndpointStatus = overrides.identityGetDwnEndpointStatus ?? (async (params: any): Promise<any> => ({
    status    : 'ready',
    didUri    : params.didUri,
    endpoints : ['https://dev.dwn.enbox.id'],
  }));

  return {
    agentDid : { uri: 'did:dht:testagent', metadata: {} },
    secrets  : new InMemorySecretStore(),

    firstLaunch : overrides.firstLaunch ?? (async (): Promise<boolean> => false),
    initialize  : overrides.initialize ?? (async (): Promise<string> => 'word1 word2 word3 word4 word5 word6 word7 word8 word9 word10 word11 word12'),
    start       : overrides.start ?? (async (): Promise<void> => {}),

    // Mirrors EnboxUserAgent.shutdown ordering (best-effort steps) so tests
    // can observe component calls through the manager's delegated teardown.
    shutdown: overrides.shutdown ?? (async function (this: any, options: { syncStopTimeoutMs?: number } = {}): Promise<void> {
      const { syncStopTimeoutMs = 2000 } = options;
      try { await this.sync.stopSync(syncStopTimeoutMs); } catch { /* best-effort */ }
      try { await this.sync.close(); } catch { /* best-effort */ }
      try { await this.vault.lock(); } catch { /* best-effort */ }
    }),

    identity: {
      list   : overrides.identityList ?? (async (): Promise<MockIdentity[]> => [defaultIdentity]),
      create : overrides.identityCreate ?? (async (): Promise<MockIdentity> => defaultIdentity),
      // Mirrors the real store: resolves only the identity whose own DID
      // matches `didUri` (from the same list the mock exposes).
      get    : overrides.identityGet ?? (async (params: any): Promise<MockIdentity | undefined> => {
        const identities = await (overrides.identityList ?? (async (): Promise<MockIdentity[]> => [defaultIdentity]))();
        return identities.find((identity) => identity.did.uri === params?.didUri);
      }),
      import          : overrides.identityImport ?? (async (): Promise<MockIdentity> => defaultIdentity),
      delete          : overrides.identityDelete ?? (async (): Promise<void> => {}),
      export          : overrides.identityExport ?? (async (): Promise<any> => ({})),
      getDwnEndpoints : overrides.identityGetDwnEndpoints ?? (async (params: any): Promise<string[]> => {
        const status = await identityGetDwnEndpointStatus(params);
        if (status.status !== 'ready') { throw new Error(status.message); }
        return status.endpoints;
      }),
      getDwnEndpointStatus : identityGetDwnEndpointStatus,
      setDwnEndpoints      : overrides.identitySetDwnEndpoints ?? (async (): Promise<void> => {}),
      connectedIdentity    : overrides.identityConnectedIdentity ?? (async (): Promise<MockIdentity | undefined> => undefined),
    },

    did: {
      export: overrides.didExport ?? (async (params: any): Promise<any> => ({
        uri      : params.didUri,
        document : { id: params.didUri },
        metadata : {},
      })),
      delete: overrides.didDelete ?? (async (): Promise<void> => {}),
    },

    sync: {
      resolveOwnerModuleScope: overrides.syncResolveOwnerModuleScope ?? (
        async ({ roots }: { roots: [string, ...string[]] }): Promise<[string, ...string[]]> => [...roots]
      ),
      pauseIdentity          : async (): Promise<boolean> => true,
      setIdentityOptions     : overrides.syncSetIdentityOptions ?? (async (): Promise<void> => {}),
      ensureIdentityOptions  : overrides.syncEnsureIdentityOptions ?? (async (): Promise<boolean> => true),
      removeIdentity         : overrides.syncRemoveIdentity ?? (async (): Promise<void> => {}),
      startSync              : overrides.syncStartSync ?? (async (): Promise<void> => {}),
      stopSync               : overrides.syncStopSync ?? (async (): Promise<void> => {}),
      sync                   : overrides.syncSync ?? (async (): Promise<void> => {}),
      drainTo                : overrides.syncDrainTo ?? (async (endpoint: string): Promise<any> => ({ completed: true, endpoint, targets: [] })),
      close                  : overrides.syncClose ?? (async (): Promise<void> => {}),
      hasActiveSubscriptions : overrides.syncHasActiveSubscriptions ?? false,
    },

    dwn: {
      setCachedLocalDwnEndpoint: overrides.dwnSetCachedLocalDwnEndpoint
        ?? (async (): Promise<boolean> => false),
      processRequest    : processDwnRequest,
      processRawMessage : overrides.dwnProcessRawMessage
        ?? (async (): Promise<any> => ({ status: { code: 202, detail: 'Accepted' } })),

      isRemoteMode                : overrides.dwnIsRemoteMode ?? false,
      clearDelegateDecryptionKeys : overrides.dwnClearDelegateDecryptionKeys ?? ((): void => {}),
    },

    processDwnRequest,

    permissions: {
      clear                : overrides.permissionsClear ?? (async (): Promise<void> => {}),
      fetchGrants          : permissionsFetchGrants,
      fetchRevokedGrantIds : overrides.permissionsFetchRevokedGrantIds ?? (async (): Promise<Set<string>> => new Set()),
      isGrantRevoked       : overrides.permissionsIsGrantRevoked ?? (async (): Promise<boolean> => false),
    },

    rpc: {
      applyReplicatedMessage : async (): Promise<any> => ({ status: { code: 202, detail: 'Applied' } }),
      close                  : async (): Promise<void> => {},
      getServerInfo          : overrides.rpcGetServerInfo ?? (async (): Promise<any> => ({
        registrationRequirements : [],
        maxFileSize              : 10_000_000,
        server                   : '@enbox/dwn-server',
        sdkVersion               : '0.0.1',
        url                      : 'https://dev.dwn.enbox.id',
        version                  : '0.0.1',
        webSocketSupport         : true,
      })),
      sendDwnRequest: overrides.rpcSendDwnRequest
        ?? (async (): Promise<any> => ({ status: { code: 202, detail: 'Accepted' } })),
      transportProtocols: ['http:', 'https:'],
    },

    vault: {
      isInitialized  : overrides.vaultIsInitialized ?? (async (): Promise<boolean> => true),
      isLocked       : overrides.vaultIsLocked ?? ((): boolean => false),
      unlock         : overrides.vaultUnlock ?? (async (): Promise<void> => {}),
      lock           : overrides.vaultLock ?? (async (): Promise<void> => {}),
      changePassword : overrides.vaultChangePassword ?? (async (): Promise<void> => {}),
      resetPasswordWithRecoveryPhrase:
        overrides.vaultResetPasswordWithRecoveryPhrase ?? (async (): Promise<void> => {}),
      backup            : overrides.vaultBackup ?? (async (): Promise<any> => ({ data: 'backup' })),
      restore           : overrides.vaultRestore ?? (async (): Promise<void> => {}),
      getDid            : overrides.vaultGetDid ?? (async (): Promise<any> => ({ uri: 'did:dht:testagent', metadata: {} })),
      getPendingSetup   : async (): Promise<undefined> => undefined,
      clearPendingSetup : async (): Promise<void> => {},
      encryptData       : overrides.vaultEncryptData ?? mockEncryptData,
      decryptData       : overrides.vaultDecryptData ?? mockDecryptData,
    },
  } as unknown as EnboxUserAgent;
}
