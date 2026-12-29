import type { DwnModuleDefinition, EnboxUserAgent } from '@enbox/agent';

import { describe, expect, spyOn, test } from 'bun:test';

import { AuthManager } from '../src/auth-manager.js';
import { Convert } from '@enbox/common';
import { FifoMutex } from '../src/fifo-mutex.js';
import { MemoryStorage } from '../src/storage/storage.js';
import { PasswordProvider } from '../src/password-provider.js';
import { STORAGE_KEYS } from '../src/types.js';
import { WalletConnect } from '../src/wallet-connect-client.js';
import { ConnectDeniedError, isConnectDeniedError } from '../src/errors.js';
import { createMockAgent, createMockIdentity } from './helpers/mock-agent.js';
import { setStoredRetryContext, setStoredSession } from './helpers/session.js';

/**
 * A minimal non-empty modules array suitable for routing to the
 * handler flow. Use this instead of `[]` — empty arrays no longer count
 * as a handler signal (see {@link AuthManager._isVaultConnect}).
 */
const HANDLER_MODULES: DwnModuleDefinition[] = [
  {
    module    : 'https://example.com/handler-routing',
    published : true,
    types     : {},
    structure : {},
  },
];

/** Builds a parseable delegated permission-grant message for validation tests. */
function createGrantMessage({
  grantId = 'grant-1',
  grantor = 'did:dht:owner456',
  grantee,
  scope,
}: {
  grantId?: string;
  grantor?: string;
  grantee: string;
  scope: Record<string, unknown>;
}): any {
  const grantBytes = Convert.object({
    dateExpires : '2040-01-01T00:00:00.000000Z',
    delegated   : true,
    scope,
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
  };
}

/**
 * Construct an AuthManager instance with a pre-built mock agent.
 *
 * We use `Object.create()` + manual assignment to bypass the private
 * constructor and `EnboxUserAgent.create()` call, testing orchestration
 * logic in isolation.
 */
function createTestManager(
  agent: EnboxUserAgent,
  overrides: {
    storage?: MemoryStorage;
    password?: string;
    passwordProvider?: PasswordProvider;
    sync?: any;
    identitySyncModules?: 'all' | [string, ...string[]];
    dwnEndpoints?: string[];
    initialState?: string;
  } = {},
): AuthManager {
  const storage = overrides.storage ?? new MemoryStorage();

  // Use the static create path with a module mock — but that requires
  // mocking EnboxUserAgent.create. Instead, craft the instance manually.
  const manager = Object.create(AuthManager.prototype) as any;
  manager._userAgent = agent;
  manager._emitter = new (require('../src/events.js').AuthEventEmitter)();
  manager._storage = storage;
  manager._session = undefined;
  manager._sessionLifetime = undefined;
  manager._state = overrides.initialState ?? 'uninitialized';
  manager._isConnecting = false;
  manager._isShutDown = false;
  manager._isShuttingDown = false;
  manager._lifecycleController = new AbortController();
  manager._lifecycleCommitMutex = new FifoMutex();
  manager._shutdownPromise = undefined;
  manager._defaultPassword = overrides.password;
  manager._passwordProvider = overrides.passwordProvider;
  manager._defaultSync = overrides.sync;
  manager._defaultIdentitySyncModules = overrides.identitySyncModules;
  manager._defaultDwnEndpoints = overrides.dwnEndpoints;

  return manager as AuthManager;
}

describe('AuthManager', () => {
  describe('property getters', () => {
    test('state returns current auth state', () => {
      const agent = createMockAgent();
      const manager = createTestManager(agent, { initialState: 'locked' });
      expect(manager.state).toBe('locked');
    });

    test('isConnected returns true when state is connected', () => {
      const agent = createMockAgent();
      const manager = createTestManager(agent, { initialState: 'connected' });
      expect(manager.isConnected).toBe(true);
    });

    test('isConnected returns false when not connected', () => {
      const agent = createMockAgent();
      const manager = createTestManager(agent, { initialState: 'unlocked' });
      expect(manager.isConnected).toBe(false);
    });

    test('isLocked delegates to vault manager', () => {
      const agent = createMockAgent({ vaultIsLocked: () => true });
      const manager = createTestManager(agent);
      expect(manager.isLocked).toBe(true);
    });

    test('isConnecting returns false initially', () => {
      const agent = createMockAgent();
      const manager = createTestManager(agent);
      expect(manager.isConnecting).toBe(false);
    });

    test('session returns undefined when not connected', () => {
      const agent = createMockAgent();
      const manager = createTestManager(agent);
      expect(manager.session).toBeUndefined();
    });

    test('vault returns the underlying identity vault', () => {
      const agent = createMockAgent();
      const manager = createTestManager(agent);
      expect(manager.vault).toBe(agent.vault);
    });

    test('agent returns the user agent', () => {
      const agent = createMockAgent();
      const manager = createTestManager(agent);
      expect(manager.agent).toBe(agent);
    });

    test('localDwnEndpoint returns undefined when not set', () => {
      const agent = createMockAgent();
      const manager = createTestManager(agent);
      expect(manager.localDwnEndpoint).toBeUndefined();
    });
  });

  describe('connect()', () => {
    test('calls vaultConnect and sets state to connected', async () => {
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
      });
      const manager = createTestManager(agent);

      const session = await manager.connect({ password: 'test' });

      expect(session.did).toBe('did:dht:testuser123');
      expect(manager.state).toBe('connected');
      expect(manager.session).toBe(session);
      expect(manager.isConnected).toBe(true);
    });

    test('resets isConnecting after successful connect', async () => {
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
      });
      const manager = createTestManager(agent);

      await manager.connect({ password: 'test' });
      expect(manager.isConnecting).toBe(false);
    });

    test('resets isConnecting after failed connect', async () => {
      const agent = createMockAgent({
        firstLaunch : async () => false,
        start       : async () => { throw new Error('start failed'); },
      });
      const manager = createTestManager(agent);

      try {
        await manager.connect({ password: 'test' });
      } catch { /* expected */ }

      expect(manager.isConnecting).toBe(false);
    });

  });

  describe('connectVault()', () => {
    test('calls vaultConnect directly and sets state to connected', async () => {
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
      });
      const manager = createTestManager(agent);

      const session = await manager.connectVault({ password: 'test' });

      expect(session.did).toBe('did:dht:testuser123');
      expect(manager.state).toBe('connected');
      expect(manager.session).toBe(session);
    });

    test('installs the session before publishing the session-start wake', async () => {
      const agent = createMockAgent({
        firstLaunch    : async () => true,
        initialize     : async () => 'recovery phrase words',
        identityList   : async () => [],
        identityCreate : async () => createMockIdentity(),
      });
      const manager = createTestManager(agent);
      let sessionStarts = 0;
      let sessionAtEvent = manager.session;
      let stateAtEvent = manager.state;
      manager.on('session-start', (): void => {
        sessionStarts++;
        sessionAtEvent = manager.session;
        stateAtEvent = manager.state;
      });

      const session = await manager.connectVault({ password: 'test', createIdentity: true });

      expect(session.recoveryPhrase).toBe('recovery phrase words');
      expect(sessionStarts).toBe(1);
      expect(sessionAtEvent).toBe(session);
      expect(stateAtEvent).toBe('connected');
    });

    test('works without any options', async () => {
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
      });
      const manager = createTestManager(agent);

      const session = await manager.connectVault();

      expect(session.did).toBe('did:dht:testuser123');
      expect(manager.isConnected).toBe(true);
    });
  });

  describe('restoreFromPhrase()', () => {
    test.each(['connect', 'connectVault'] as const)('rejects recoveryPhrase passed to %s before session or vault work', async (method) => {
      const storage = new MemoryStorage();
      let storageReads = 0;
      let resetCalls = 0;
      storage.get = async (): Promise<null> => {
        storageReads++;
        return null;
      };
      const agent = createMockAgent({
        firstLaunch                          : async () => false,
        vaultResetPasswordWithRecoveryPhrase : async () => { resetCalls++; },
      });
      const manager = createTestManager(agent, { storage });

      await expect((manager[method] as any).call(manager, {
        recoveryPhrase : 'test phrase',
        password       : 'pass',
      })).rejects.toThrow('accepted only by restoreFromPhrase');

      expect(storageReads).toBe(0);
      expect(resetCalls).toBe(0);
    });

    test.each([
      { label: 'missing options', options: undefined, error: 'options must be an object' },
      { label: 'blank phrase', options: { recoveryPhrase: '  ', password: 'pass' }, error: 'recoveryPhrase must be a non-empty string' },
      { label: 'empty endpoints', options: { recoveryPhrase: 'phrase', password: 'pass', dwnEndpoints: [] }, error: 'dwnEndpoints must be a non-empty array' },
      { label: 'invalid endpoints', options: { recoveryPhrase: 'phrase', password: 'pass', dwnEndpoints: ['ftp://dwn.example'] }, error: 'dwnEndpoints must be a non-empty array' },
    ])('rejects $label before vault work', async ({ options, error }) => {
      let firstLaunchCalls = 0;
      let resetCalls = 0;
      const agent = createMockAgent({
        firstLaunch: async () => {
          firstLaunchCalls++;
          return false;
        },
        vaultResetPasswordWithRecoveryPhrase: async () => { resetCalls++; },
      });
      const manager = createTestManager(agent);

      await expect(manager.restoreFromPhrase(options as any)).rejects.toThrow(error);

      expect(firstLaunchCalls).toBe(0);
      expect(resetCalls).toBe(0);
    });

    test('restores a fresh vault without creating an identity by default', async () => {
      let createCallCount = 0;
      const agent = createMockAgent({
        firstLaunch    : async () => true,
        identityList   : async () => [],
        identityCreate : async () => {
          createCallCount += 1;
          return createMockIdentity();
        },
      });
      const manager = createTestManager(agent);

      const session = await manager.restoreFromPhrase({
        recoveryPhrase : 'test phrase',
        password       : 'pass',
        sync           : 'off',
      });

      expect(session.did).toBe('did:dht:testagent');
      expect(createCallCount).toBe(0);
      expect(manager.state).toBe('connected');
    });

    test('can opt into identity creation for combined onboarding flows', async () => {
      let createCallCount = 0;
      const agent = createMockAgent({
        firstLaunch    : async () => true,
        identityList   : async () => [],
        identityCreate : async () => {
          createCallCount += 1;
          return createMockIdentity();
        },
      });
      const manager = createTestManager(agent);

      const session = await manager.restoreFromPhrase({
        recoveryPhrase : 'test phrase',
        password       : 'pass',
        sync           : 'off',
        createIdentity : true,
      });

      expect(session.did).toBe('did:dht:testuser123');
      expect(createCallCount).toBe(1);
    });

    test('resets the password for an existing vault with the same phrase', async () => {
      const resetCalls: any[] = [];
      const agent = createMockAgent({
        firstLaunch                          : async () => false,
        identityList                         : async () => [createMockIdentity()],
        vaultResetPasswordWithRecoveryPhrase : async (params) => { resetCalls.push(params); },
      });
      const manager = createTestManager(agent);

      const session = await manager.restoreFromPhrase({
        recoveryPhrase : 'test phrase',
        password       : 'new-password',
        sync           : 'off',
      });

      expect(resetCalls).toEqual([{
        recoveryPhrase              : 'test phrase',
        password                    : 'new-password',
        deferDwnEndpointReplacement : true,
        deferDwnEndpointBootstrap   : false,
      }]);
      expect(session.did).toBe('did:dht:testuser123');
    });

    test('emits security warning when password is omitted or empty on restoreFromPhrase()', async () => {
      const warnSpy = spyOn(console, 'warn').mockImplementation((): void => {});
      try {
        const agent = createMockAgent({
          firstLaunch  : async () => true,
          identityList : async () => [],
        });

        const managerOmitted = createTestManager(agent);
        await managerOmitted.restoreFromPhrase({
          recoveryPhrase : 'test phrase',
          password       : undefined as unknown as string,
          sync           : 'off',
        });

        const managerEmpty = createTestManager(agent);
        await managerEmpty.restoreFromPhrase({
          recoveryPhrase : 'test phrase',
          password       : '',
          sync           : 'off',
        });

        expect(warnSpy).toHaveBeenCalledTimes(2);
        expect(String(warnSpy.mock.calls[0]?.[0])).toContain('SECURITY WARNING');
        expect(String(warnSpy.mock.calls[1]?.[0])).toContain('SECURITY WARNING');
      } finally {
        warnSpy.mockRestore();
      }
    });
  });

  describe('connect() with handler', () => {
    test('accepts a non-empty narrowed grant bundle from the provided handler', async () => {
      const delegateIdentity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate123' },
        metadata : { name: 'Delegate', tenant: 'did:dht:testagent', connectedDid: 'did:dht:owner456' },
      });

      const agent = createMockAgent({
        firstLaunch    : async () => false,
        identityList   : async () => [],
        identityImport : async () => delegateIdentity,
        syncSync       : async () => {},
      });

      const mockHandler = {
        requestAccess: async (): Promise<any> => ({
          delegatePortableDid : { uri: 'did:jwk:delegate123', document: {}, privateKeys: [] },
          delegateGrants      : [createGrantMessage({
            grantee : 'did:jwk:delegate123',
            scope   : { interface: 'Records', method: 'Write', module: 'https://example.com/handler-routing' },
          })],
          connectedDid: 'did:dht:owner456',
        }),
      };

      const manager = createTestManager(agent);
      (manager as any)._connectHandler = mockHandler;

      const session = await manager.connect({ modules: HANDLER_MODULES });

      expect(session.did).toBe('did:dht:owner456');
      expect(manager.isConnected).toBe(true);
    });

    test('rejects an empty grant bundle for non-empty permission requests', async () => {
      const agent = createMockAgent({ firstLaunch: async () => false, identityList: async () => [] });
      const handler = {
        requestAccess: async (): Promise<any> => ({
          delegatePortableDid : { uri: 'did:jwk:delegate123', document: {}, privateKeys: [] },
          connectedDid        : 'did:dht:owner456',
          delegateGrants      : [],
        }),
      };

      const manager = createTestManager(agent);
      await expect(manager.connect({ connectHandler: handler, modules: HANDLER_MODULES }))
        .rejects.toThrow('returned no grants');
    });

    test('rejects grants issued to a DID other than the delegate DID', async () => {
      const agent = createMockAgent({ firstLaunch: async () => false, identityList: async () => [] });
      const handler = {
        requestAccess: async (): Promise<any> => ({
          delegatePortableDid : { uri: 'did:jwk:delegate123', document: {}, privateKeys: [] },
          connectedDid        : 'did:dht:owner456',
          delegateGrants      : [createGrantMessage({
            grantee : 'did:jwk:someone-else',
            scope   : { interface: 'Records', method: 'Write', module: 'https://example.com/handler-routing' },
          })],
        }),
      };

      const manager = createTestManager(agent);
      await expect(manager.connect({ connectHandler: handler, modules: HANDLER_MODULES }))
        .rejects.toThrow('Revoke the approved session in your wallet');
    });

    test('rejects grants issued by a DID other than the connected DID', async () => {
      const agent = createMockAgent({ firstLaunch: async () => false, identityList: async () => [] });
      const handler = {
        requestAccess: async (): Promise<any> => ({
          delegatePortableDid : { uri: 'did:jwk:delegate123', document: {}, privateKeys: [] },
          connectedDid        : 'did:dht:owner456',
          delegateGrants      : [createGrantMessage({
            grantor : 'did:dht:someone-else',
            grantee : 'did:jwk:delegate123',
            scope   : { interface: 'Records', method: 'Write', module: 'https://example.com/handler-routing' },
          })],
        }),
      };

      const manager = createTestManager(agent);
      await expect(manager.connect({ connectHandler: handler, modules: HANDLER_MODULES }))
        .rejects.toThrow('connected DID');
    });

    test('rejects grants broader than the requested permission scopes', async () => {
      const agent = createMockAgent({ firstLaunch: async () => false, identityList: async () => [] });
      const handler = {
        requestAccess: async (): Promise<any> => ({
          delegatePortableDid : { uri: 'did:jwk:delegate123', document: {}, privateKeys: [] },
          connectedDid        : 'did:dht:owner456',
          delegateGrants      : [createGrantMessage({
            grantee : 'did:jwk:delegate123',
            scope   : { interface: 'Records', method: 'Write', module: 'https://example.com/other-module' },
          })],
        }),
      };

      const manager = createTestManager(agent);
      await expect(manager.connect({ connectHandler: handler, modules: HANDLER_MODULES }))
        .rejects.toThrow('outside the requested permission scope');
    });

    test('accepts session revocation grants declared in sessionRevocations', async () => {
      const delegateIdentity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate123' },
        metadata : { name: 'Delegate', tenant: 'did:dht:testagent', connectedDid: 'did:dht:owner456' },
      });
      const agent = createMockAgent({
        firstLaunch    : async () => false,
        identityList   : async () => [],
        identityImport : async () => delegateIdentity,
        syncSync       : async () => {},
      });
      const handler = {
        requestAccess: async (): Promise<any> => ({
          delegatePortableDid : { uri: 'did:jwk:delegate123', document: {}, privateKeys: [] },
          connectedDid        : 'did:dht:owner456',
          delegateGrants      : [
            createGrantMessage({
              grantId : 'session-grant',
              grantee : 'did:jwk:delegate123',
              scope   : { interface: 'Records', method: 'Write', module: 'https://example.com/handler-routing' },
            }),
            createGrantMessage({
              grantId : 'revocation-grant',
              grantee : 'did:jwk:delegate123',
              scope   : {
                interface : 'Records',
                method    : 'Write',
                module    : 'https://identity.foundation/dwn/permissions',
                contextId : 'session-grant',
              },
            }),
          ],
          sessionRevocations: [{ grantId: 'session-grant', revocationGrantId: 'revocation-grant' }],
        }),
      };

      const manager = createTestManager(agent);
      const session = await manager.connect({ connectHandler: handler, modules: HANDLER_MODULES });
      expect(session.did).toBe('did:dht:owner456');
    });

    test('rejects a bundle containing only session revocation grants', async () => {
      const agent = createMockAgent({ firstLaunch: async () => false, identityList: async () => [] });
      const handler = {
        requestAccess: async (): Promise<any> => ({
          delegatePortableDid : { uri: 'did:jwk:delegate123', document: {}, privateKeys: [] },
          connectedDid        : 'did:dht:owner456',
          delegateGrants      : [createGrantMessage({
            grantId : 'revocation-grant',
            grantee : 'did:jwk:delegate123',
            scope   : {
              interface : 'Records',
              method    : 'Write',
              module    : 'https://identity.foundation/dwn/permissions',
              contextId : 'session-grant',
            },
          })],
          sessionRevocations: [{ grantId: 'session-grant', revocationGrantId: 'revocation-grant' }],
        }),
      };

      const manager = createTestManager(agent);
      await expect(manager.connect({ connectHandler: handler, modules: HANDLER_MODULES }))
        .rejects.toThrow('returned no grants');
    });

    test('per-call connectHandler overrides default handler', async () => {
      const delegateIdentity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate789' },
        metadata : { name: 'Delegate', tenant: 'did:dht:testagent', connectedDid: 'did:dht:owner999' },
      });

      const agent = createMockAgent({
        firstLaunch    : async () => false,
        identityList   : async () => [],
        identityImport : async () => delegateIdentity,
        syncSync       : async () => {},
      });

      const perCallHandler = {
        requestAccess: async (): Promise<any> => ({
          delegatePortableDid : { uri: 'did:jwk:delegate789', document: {}, privateKeys: [] },
          delegateGrants      : [createGrantMessage({
            grantor : 'did:dht:owner999',
            grantee : 'did:jwk:delegate789',
            scope   : { interface: 'Records', method: 'Write', module: 'https://example.com/handler-routing' },
          })],
          connectedDid: 'did:dht:owner999',
        }),
      };

      const manager = createTestManager(agent);

      const session = await manager.connect({
        modules        : HANDLER_MODULES,
        connectHandler : perCallHandler,
      });

      expect(session.did).toBe('did:dht:owner999');
    });

    test('throws when no handler is provided', async () => {
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [],
      });

      const manager = createTestManager(agent);

      await expect(
        manager.connect({ modules: HANDLER_MODULES })
      ).rejects.toThrow('No connect handler provided');
    });

    test('handler-missing fails fast BEFORE initializing the vault on disk', async () => {
      // Regression for the #2 block-on bug: `_handlerConnect` used to call
      // `ensureVaultReady()` before checking for a handler, leaving the
      // vault on-disk locked with the insecure default password when the
      // handler-missing error fired. The check now runs first so misuse
      // can't mutate disk state.
      let initializeCalled = false;
      const agent = createMockAgent({
        firstLaunch  : async () => true,
        initialize   : async () => { initializeCalled = true; return 'phrase'; },
        identityList : async () => [],
      });

      const manager = createTestManager(agent);

      await expect(
        manager.connect({ modules: HANDLER_MODULES })
      ).rejects.toThrow('No connect handler provided');

      expect(initializeCalled).toBe(false);
    });

    test('throws when handler returns undefined (user denied)', async () => {
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [],
      });

      const mockHandler = {
        requestAccess: async (): Promise<undefined> => undefined,
      };

      const manager = createTestManager(agent);
      (manager as any)._connectHandler = mockHandler;

      await expect(
        manager.connect({ modules: HANDLER_MODULES })
      ).rejects.toThrow('denied or cancelled');
    });

    test('denial rejects with a typed ConnectDeniedError and preserves the message', async () => {
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [],
      });

      const mockHandler = {
        requestAccess: async (): Promise<undefined> => undefined,
      };

      const manager = createTestManager(agent);
      (manager as any)._connectHandler = mockHandler;

      let caught: unknown;
      try {
        await manager.connect({ modules: HANDLER_MODULES });
      } catch (error: unknown) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ConnectDeniedError);
      expect(isConnectDeniedError(caught)).toBe(true);
      expect((caught as Error).message).toBe('[@enbox/auth] Connect was denied or cancelled by the user.');
    });

    test('cancelled or denied requestAccess does not initialize a new vault or emit a security warning', async () => {
      for (const deniedResult of [undefined, null] as unknown[]) {
        const warnSpy = spyOn(console, 'warn').mockImplementation((): void => {});
        try {
          let initializeCalled = false;
          let startCalled = false;
          let providerCalled = false;
          let vaultUnlockedEmitted = false;

          const agent = createMockAgent({
            firstLaunch  : async () => true,
            initialize   : async () => { initializeCalled = true; return 'phrase'; },
            start        : async () => { startCalled = true; },
            identityList : async () => [],
          });

          const manager = createTestManager(agent, {
            passwordProvider: PasswordProvider.fromCallback(async () => {
              providerCalled = true;
              return 'secret';
            }),
          });
          manager.on('vault-unlocked', () => { vaultUnlockedEmitted = true; });
          (manager as any)._connectHandler = {
            requestAccess: async (): Promise<any> => deniedResult,
          };

          await expect(
            manager.connect({ modules: HANDLER_MODULES })
          ).rejects.toBeInstanceOf(ConnectDeniedError);

          expect(initializeCalled).toBe(false);
          expect(startCalled).toBe(false);
          expect(providerCalled).toBe(false);
          expect(vaultUnlockedEmitted).toBe(false);
          expect(warnSpy).not.toHaveBeenCalled();
        } finally {
          warnSpy.mockRestore();
        }
      }
    });

    test('defers new vault initialization until after requestAccess succeeds and grants validate', async () => {
      const order: string[] = [];
      const delegateIdentity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate123' },
        metadata : { name: 'Delegate', tenant: 'did:dht:testagent', connectedDid: 'did:dht:owner456' },
      });

      const agent = createMockAgent({
        firstLaunch    : async () => { order.push('firstLaunch'); return true; },
        initialize     : async () => { order.push('initialize'); return 'phrase'; },
        start          : async () => { order.push('start'); },
        identityList   : async () => [],
        identityImport : async () => { order.push('identityImport'); return delegateIdentity; },
        syncSync       : async () => {},
      });

      const mockHandler = {
        requestAccess: async (): Promise<any> => {
          order.push('requestAccess');
          return {
            delegatePortableDid : { uri: 'did:jwk:delegate123', document: {}, privateKeys: [] },
            delegateGrants      : [createGrantMessage({
              grantee : 'did:jwk:delegate123',
              scope   : { interface: 'Records', method: 'Write', module: 'https://example.com/handler-routing' },
            })],
            connectedDid: 'did:dht:owner456',
          };
        },
      };

      const warnSpy = spyOn(console, 'warn').mockImplementation((): void => {});
      try {
        const manager = createTestManager(agent);
        (manager as any)._connectHandler = mockHandler;

        const session = await manager.connect({ modules: HANDLER_MODULES });

        expect(session.did).toBe('did:dht:owner456');
        expect(order).toEqual(['firstLaunch', 'requestAccess', 'firstLaunch', 'initialize', 'start', 'identityImport']);
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });

    test('unlocks an existing vault before handler.requestAccess so wrong password fails before approval', async () => {
      let requestAccessCalled = false;
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        start        : async () => { throw new Error('Incorrect vault password'); },
        identityList : async () => [],
      });
      const mockHandler = {
        requestAccess: async (): Promise<any> => {
          requestAccessCalled = true;
          return undefined;
        },
      };

      const manager = createTestManager(agent);
      (manager as any)._connectHandler = mockHandler;

      await expect(
        manager.connect({ modules: HANDLER_MODULES, password: 'wrong-password' })
      ).rejects.toThrow('Incorrect vault password');

      expect(requestAccessCalled).toBe(false);
    });

    test('re-checks firstLaunch after requestAccess and unlocks if another context initialized the vault', async () => {
      const delegateIdentity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate123' },
        metadata : { name: 'Delegate', tenant: 'did:dht:testagent', connectedDid: 'did:dht:owner456' },
      });
      let firstLaunchChecks = 0;
      let initializeCalled = false;
      let startCalled = false;
      const agent = createMockAgent({
        firstLaunch: async () => {
          firstLaunchChecks++;
          return firstLaunchChecks === 1;
        },
        initialize     : async () => { initializeCalled = true; return 'phrase'; },
        start          : async () => { startCalled = true; },
        identityList   : async () => [],
        identityImport : async () => delegateIdentity,
        syncSync       : async () => {},
      });
      const mockHandler = {
        requestAccess: async (): Promise<any> => ({
          delegatePortableDid : { uri: 'did:jwk:delegate123', document: {}, privateKeys: [] },
          delegateGrants      : [createGrantMessage({
            grantee : 'did:jwk:delegate123',
            scope   : { interface: 'Records', method: 'Write', module: 'https://example.com/handler-routing' },
          })],
          connectedDid: 'did:dht:owner456',
        }),
      };

      const manager = createTestManager(agent);
      (manager as any)._connectHandler = mockHandler;

      const session = await manager.connect({ modules: HANDLER_MODULES });

      expect(session.did).toBe('did:dht:owner456');
      expect(firstLaunchChecks).toBe(2);
      expect(initializeCalled).toBe(false);
      expect(startCalled).toBe(true);
    });

    test('does not initialize the vault when handler returns invalid grants', async () => {
      let initializeCalled = false;
      let startCalled = false;
      const agent = createMockAgent({
        firstLaunch  : async () => true,
        initialize   : async () => { initializeCalled = true; return 'phrase'; },
        start        : async () => { startCalled = true; },
        identityList : async () => [],
      });
      const handler = {
        requestAccess: async (): Promise<any> => ({
          delegatePortableDid : { uri: 'did:jwk:delegate123', document: {}, privateKeys: [] },
          connectedDid        : 'did:dht:owner456',
          delegateGrants      : [],
        }),
      };

      const manager = createTestManager(agent);
      await expect(manager.connect({ connectHandler: handler, modules: HANDLER_MODULES }))
        .rejects.toThrow('returned no grants');

      expect(initializeCalled).toBe(false);
      expect(startCalled).toBe(false);
    });

    test('delegated handler connect falls through to passwordProvider when explicit password is empty', async () => {
      const startPasswords: string[] = [];
      const delegateIdentity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate123' },
        metadata : { name: 'Delegate', tenant: 'did:dht:testagent', connectedDid: 'did:dht:owner456' },
      });

      const agent = createMockAgent({
        firstLaunch    : async () => true,
        start          : async ({ password }) => { startPasswords.push(password); },
        identityList   : async () => [],
        identityImport : async () => delegateIdentity,
        syncSync       : async () => {},
      });

      const mockHandler = {
        requestAccess: async (): Promise<any> => ({
          delegatePortableDid : { uri: 'did:jwk:delegate123', document: {}, privateKeys: [] },
          delegateGrants      : [createGrantMessage({
            grantee : 'did:jwk:delegate123',
            scope   : { interface: 'Records', method: 'Write', module: 'https://example.com/handler-routing' },
          })],
          connectedDid: 'did:dht:owner456',
        }),
      };

      const warnSpy = spyOn(console, 'warn').mockImplementation((): void => {});
      try {
        const manager = createTestManager(agent, {
          passwordProvider: PasswordProvider.fromCallback(async () => 'provider-handler-pw'),
        });
        (manager as any)._connectHandler = mockHandler;

        await manager.connect({ modules: HANDLER_MODULES, password: '' });

        expect(startPasswords).toEqual(['provider-handler-pw']);
        expect(warnSpy).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
    });

    test('allows sync off for handler connect without throwing', async () => {
      const delegateIdentity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate123' },
        metadata : { name: 'Delegate', tenant: 'did:dht:testagent', connectedDid: 'did:dht:owner456' },
      });

      const agent = createMockAgent({
        firstLaunch    : async () => false,
        identityList   : async () => [],
        identityImport : async () => delegateIdentity,
        syncSync       : async () => {},
      });

      const mockHandler = {
        requestAccess: async (): Promise<any> => ({
          delegatePortableDid : { uri: 'did:jwk:delegate123', document: {}, privateKeys: [] },
          delegateGrants      : [createGrantMessage({
            grantee : 'did:jwk:delegate123',
            scope   : { interface: 'Records', method: 'Write', module: 'https://example.com/handler-routing' },
          })],
          connectedDid: 'did:dht:owner456',
        }),
      };

      const manager = createTestManager(agent);
      (manager as any)._connectHandler = mockHandler;
      (manager as any)._defaultSync = 'off';

      const session = await manager.connect({ modules: HANDLER_MODULES });
      expect(session.did).toBe('did:dht:owner456');
    });
  });

  describe('in-memory cache cleanup on reconnect', () => {
    test('clears previous delegate keys on successful reconnect', async () => {
      const clearCalls: (string | undefined)[] = [];
      const oldIdentity = createMockIdentity({
        did      : { uri: 'did:delegate:old' },
        metadata : { name: 'Old', tenant: 'did:dht:testagent', connectedDid: 'did:dht:connected' },
      });
      const newIdentity = createMockIdentity({
        did      : { uri: 'did:delegate:new' },
        metadata : { name: 'New', tenant: 'did:dht:testagent', connectedDid: 'did:dht:connected' },
      });
      let identities = [oldIdentity];
      const storage = new MemoryStorage();
      const agent = createMockAgent({
        firstLaunch                    : async () => false,
        identityList                   : async () => identities,
        dwnClearDelegateDecryptionKeys : (did?: string) => { clearCalls.push(did); },
      });
      const manager = createTestManager(agent, { storage });

      // First connect — no previous session, so no clear.
      await manager.connect({ password: 'test' });
      expect(clearCalls).toHaveLength(0);

      // Simulate a fresh wallet connect having replaced the delegate, then
      // reconnect — the previous delegate's in-memory keys must be cleared.
      identities = [oldIdentity, newIdentity];
      await setStoredSession(storage, 'did:dht:connected', 'did:delegate:new');
      await manager.connect({ password: 'test' });
      expect(clearCalls).toHaveLength(1);
      expect(clearCalls[0]).toBe('did:delegate:old');
    });

    test('does not clear delegate keys when connect fails', async () => {
      const clearCalls: (string | undefined)[] = [];
      const agent = createMockAgent({
        firstLaunch                    : async () => false,
        identityList                   : async () => [], // no identities → first launch
        start                          : async () => { throw new Error('vault unlock failed'); },
        dwnClearDelegateDecryptionKeys : (did?: string) => { clearCalls.push(did); },
      });
      const manager = createTestManager(agent);

      await expect(manager.connect({ password: 'test' })).rejects.toThrow();

      // Keys should NOT have been cleared since the connect failed —
      // a prior active session's keys must survive.
      expect(clearCalls).toHaveLength(0);
    });

    test('does not wipe newly imported keys on first delegated connect', async () => {
      const clearCalls: (string | undefined)[] = [];
      const agent = createMockAgent({
        firstLaunch                    : async () => false,
        identityList                   : async () => [createMockIdentity()],
        dwnClearDelegateDecryptionKeys : (did?: string) => { clearCalls.push(did); },
      });
      const manager = createTestManager(agent);

      // First connect with no prior session — clear should not be called,
      // preserving any keys the connect flow just imported.
      await manager.connect({ password: 'test' });
      expect(clearCalls).toHaveLength(0);
    });
  });

  describe('concurrency guard', () => {
    test('throws when connect is called concurrently', async () => {
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
        start        : async () => { await new Promise((r) => setTimeout(r, 50)); },
      });
      const manager = createTestManager(agent);

      // Start first connect
      const firstConnect = manager.connect({ password: 'test' });

      // Second connect should throw
      await expect(manager.connect({ password: 'test' })).rejects.toThrow(
        'A connection attempt is already in progress'
      );

      await firstConnect;
    });

    test('throws when restoreSession is called during connect', async () => {
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
        start        : async () => { await new Promise((r) => setTimeout(r, 50)); },
      });
      const manager = createTestManager(agent);

      const firstConnect = manager.connect({ password: 'test' });

      await expect(manager.restoreSession()).rejects.toThrow(
        'A connection attempt is already in progress'
      );

      await firstConnect;
    });
  });

  describe('restoreSession()', () => {
    test('returns undefined when no previous session', async () => {
      const agent = createMockAgent();
      const manager = createTestManager(agent);

      const session = await manager.restoreSession();
      expect(session).toBeUndefined();
    });

    test('restores session and sets state to connected', async () => {
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:testuser123');

      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
      });
      const manager = createTestManager(agent, { storage });
      let sessionAtEvent = manager.session;
      manager.on('session-start', (): void => { sessionAtEvent = manager.session; });

      const session = await manager.restoreSession();
      expect(session).toBeDefined();
      expect(manager.state).toBe('connected');
      expect(sessionAtEvent).toBe(session);
    });

  });

  describe('restoreSession() identity selection', () => {
    test('prefers the persisted active identity over other connected identities', async () => {
      const staleIdentity = createMockIdentity({
        did      : { uri: 'did:jwk:stale-delegate' },
        metadata : { name: 'Stale', tenant: 'did:dht:testagent', connectedDid: 'did:dht:owner456' },
      });
      const activeIdentity = createMockIdentity({
        did      : { uri: 'did:jwk:fresh-delegate' },
        metadata : { name: 'Fresh', tenant: 'did:dht:testagent', connectedDid: 'did:dht:owner456' },
      });
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:owner456', 'did:jwk:fresh-delegate');

      const agent = createMockAgent({
        firstLaunch               : async () => false,
        identityGet               : async (params: any) => (params?.didUri === 'did:jwk:fresh-delegate' ? activeIdentity : undefined),
        identityConnectedIdentity : async () => staleIdentity,
        identityList              : async () => [staleIdentity, activeIdentity],
      });

      const manager = createTestManager(agent, { storage });
      const session = await manager.restoreSession();

      expect(session?.delegateDid).toBe('did:jwk:fresh-delegate');
    });
  });

  describe('disconnect()', () => {
    test('stops sync before sending session revocations', async () => {
      const order: string[] = [];
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:owner456', 'did:jwk:delegate123');

      const delegateIdentity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate123' },
        metadata : { name: 'Delegate', tenant: 'did:dht:testagent', connectedDid: 'did:dht:owner456' },
      });
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityGet  : async () => delegateIdentity,
        identityList : async () => [delegateIdentity],
        syncStopSync : async () => { order.push('stopSync'); },
      });
      // Disconnect reads revocation grants through the agent's DWN API.
      (agent as any).dwn.processRequest = async (params: any): Promise<any> => {
        order.push(`dwn:${params.messageType}`);
        return { reply: { status: { code: 202, detail: 'Accepted' } } };
      };
      (agent as any).dwn.getRemoteDwnEndpointUrls = async (): Promise<string[]> => ['https://dwn.example.com'];

      const manager = createTestManager(agent, { storage });
      const session = await manager.connect({ password: 'test' });
      await setStoredSession(storage, 'did:dht:owner456', 'did:jwk:delegate123', [{ grantId: 'g1', revocationGrantId: 'r1' }]);
      expect(session.delegateDid).toBe('did:jwk:delegate123');
      expect(session.did).toBe('did:dht:owner456');
      expect(session.signal.aborted).toBe(false);
      order.length = 0; // observe only the disconnect sequence

      await manager.disconnect();

      expect(session.signal.aborted).toBe(true);
      const stopIndex = order.indexOf('stopSync');
      const firstReadIndex = order.indexOf('dwn:RecordsRead');
      expect(stopIndex).toBeGreaterThanOrEqual(0);
      expect(firstReadIndex).toBeGreaterThan(stopIndex);
    });

    test('clean disconnect removes the delegate identity locally', async () => {
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:owner456', 'did:jwk:delegate123');
      const delegateIdentity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate123' },
        metadata : { name: 'Delegate', tenant: 'did:dht:testagent', connectedDid: 'did:dht:owner456' },
      });
      const deletedDids: string[] = [];
      const deletedIdentities: string[] = [];
      const agent = createMockAgent({
        firstLaunch    : async () => false,
        identityList   : async () => [delegateIdentity],
        identityGet    : async () => delegateIdentity,
        didDelete      : async (params: any) => { deletedDids.push(params.didUri); },
        identityDelete : async (params: any) => { deletedIdentities.push(params.didUri); },
      });
      const manager = createTestManager(agent, { storage });
      await manager.connect({ password: 'test' });

      await manager.disconnect();

      expect(deletedDids).toContain('did:jwk:delegate123');
      expect(deletedIdentities).toContain('did:jwk:delegate123');
    });

    test('disconnect keeps the delegate identity while revocations are queued for retry', async () => {
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:owner456', 'did:jwk:delegate123', [{ grantId: 'g1', revocationGrantId: 'r1' }]);
      const delegateIdentity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate123' },
        metadata : { name: 'Delegate', tenant: 'did:dht:testagent', connectedDid: 'did:dht:owner456' },
      });
      const deletedIdentities: string[] = [];
      const agent = createMockAgent({
        firstLaunch    : async () => false,
        identityList   : async () => [delegateIdentity],
        identityGet    : async () => delegateIdentity,
        identityDelete : async (params: any) => { deletedIdentities.push(params.didUri); },
      });
      // The revocation read returns 202, so every revocation fails and
      // lands in the retry queue — the delegate must remain usable.
      (agent as any).dwn.processRequest = async (): Promise<any> => ({ reply: { status: { code: 202, detail: 'Accepted' } } });

      const manager = createTestManager(agent, { storage });
      await manager.connect({ password: 'test' });

      await manager.disconnect();

      expect(deletedIdentities).toHaveLength(0);
      expect(await storage.get(STORAGE_KEYS.REVOCATION_RETRY_CONTEXT)).not.toBeNull();
    });

    test('clean disconnect removes the session record', async () => {
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:testuser123');

      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
      });
      const manager = createTestManager(agent, { storage });
      await manager.connect({ password: 'test' });

      await manager.disconnect();

      expect(manager.state).toBe('unlocked');
      expect(manager.session).toBeUndefined();
      expect(await storage.get(STORAGE_KEYS.SESSION)).toBeNull();
    });

    test('clean disconnect clears the runtime delegate decryption key cache', async () => {
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:owner456', 'did:jwk:delegate123');

      let clearCalled = false;
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity({
          did      : { uri: 'did:jwk:delegate123' },
          metadata : { name: 'Delegate', tenant: 'did:dht:testagent', connectedDid: 'did:dht:owner456' },
        })],
        dwnClearDelegateDecryptionKeys: () => { clearCalled = true; },
      });
      const manager = createTestManager(agent, { storage });
      await manager.connect({ password: 'test' });

      await manager.disconnect();

      expect(clearCalled).toBe(true);
    });

    test('nuclear disconnect clears delegate decryption key cache', async () => {
      let clearCalled = false;
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity({
          did      : { uri: 'did:jwk:delegate123' },
          metadata : { name: 'Delegate', tenant: 'did:dht:testagent', connectedDid: 'did:dht:owner456' },
        })],
        dwnClearDelegateDecryptionKeys: () => { clearCalled = true; },
      });
      const manager = createTestManager(agent);
      await manager.connect({ password: 'test' });

      await manager.disconnect({ clearStorage: true });

      expect(clearCalled).toBe(true);
    });

    test('nuclear disconnect clears saved registration credentials', async () => {
      const { Convert } = await import('@enbox/common');
      const storage = new MemoryStorage();

      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
      });

      // Seed the current registration credentials.
      await agent.secrets.put(STORAGE_KEYS.REGISTRATION_TOKENS, Convert.string('{}').toUint8Array());

      const manager = createTestManager(agent, { storage });
      await manager.connect({ password: 'test' });

      await manager.disconnect({ clearStorage: true });

      expect(manager.state).toBe('unlocked');
      expect(manager.session).toBeUndefined();

      // Saved registration credentials must be erased.
      expect(await agent.secrets.get(STORAGE_KEYS.REGISTRATION_TOKENS)).toBeUndefined();
    });

    test('emits session-end event with DID', async () => {
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
      });
      const manager = createTestManager(agent);
      await manager.connect({ password: 'test' });

      const events: any[] = [];
      manager.on('session-end', (payload) => { events.push(payload); });

      await manager.disconnect();

      expect(events).toHaveLength(1);
      expect(events[0].did).toBe('did:dht:testuser123');
    });

    test('disconnect with no active session does not emit session-end', async () => {
      const agent = createMockAgent();
      const manager = createTestManager(agent);
      const events: any[] = [];
      manager.on('session-end', (payload) => { events.push(payload); });

      await manager.disconnect();

      expect(events).toHaveLength(0);
    });

    test('disconnect calls sync.stopSync when available', async () => {
      const stopCalls: any[] = [];
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
        syncStopSync : async (timeout) => { stopCalls.push(timeout); },
      });

      // Add the sync.stopSync in the format the disconnect code checks
      (agent as any).sync.stopSync = async (timeout: number): Promise<void> => { stopCalls.push(timeout); };

      const manager = createTestManager(agent);
      await manager.connect({ password: 'test' });

      await manager.disconnect({ timeout: 5000 });

      expect(stopCalls).toHaveLength(1);
      expect(stopCalls[0]).toBe(5000);
    });
  });

  describe('events', () => {
    test('on() subscribes to auth events', async () => {
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
      });
      const manager = createTestManager(agent);
      const states: any[] = [];

      manager.on('state-change', (payload) => { states.push(payload); });

      await manager.connect({ password: 'test' });

      expect(states.length).toBeGreaterThan(0);
      expect(states[states.length - 1].current).toBe('connected');
    });

    test('on() returns unsubscribe function', () => {
      const agent = createMockAgent();
      const manager = createTestManager(agent);

      const unsub = manager.on('state-change', () => {});
      expect(typeof unsub).toBe('function');
      unsub();
    });
  });

  describe('listIdentities()', () => {
    test('returns mapped identity info', async () => {
      const agent = createMockAgent({
        identityList: async () => [
          createMockIdentity({ did: { uri: 'did:1' }, metadata: { name: 'Alice', tenant: 't1' } }),
          createMockIdentity({ did: { uri: 'did:2' }, metadata: { name: 'Bob', tenant: 't2', connectedDid: 'did:ext' } }),
        ],
      });
      const manager = createTestManager(agent);

      const identities = await manager.listIdentities();
      expect(identities).toHaveLength(2);
      expect(identities[0]).toEqual({ didUri: 'did:1', name: 'Alice', connectedDid: undefined });
      expect(identities[1]).toEqual({ didUri: 'did:2', name: 'Bob', connectedDid: 'did:ext' });
    });
  });

  describe('switchIdentity()', () => {
    test('disconnects current session and switches to new identity', async () => {
      const identity = createMockIdentity({ did: { uri: 'did:new' }, metadata: { name: 'New', tenant: 'did:dht:testagent' } });
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
        identityGet  : async () => identity,
      });
      const manager = createTestManager(agent);
      const previousSession = await manager.connect({ password: 'test' });
      expect(previousSession.signal.aborted).toBe(false);

      const session = await manager.switchIdentity('did:new');
      expect(previousSession.signal.aborted).toBe(true);
      expect(session.signal.aborted).toBe(false);
      expect(session.did).toBe('did:new');
      expect(manager.state).toBe('connected');
    });

    test('throws when identity not found', async () => {
      const agent = createMockAgent({
        identityGet: async () => undefined,
      });
      const manager = createTestManager(agent);

      await expect(manager.switchIdentity('did:nonexistent')).rejects.toThrow(
        'Identity not found: did:nonexistent'
      );
    });

    test('handles wallet-connected identity', async () => {
      const identity = createMockIdentity({
        did      : { uri: 'did:delegate' },
        metadata : { name: 'Wallet', tenant: 'did:dht:testagent', connectedDid: 'did:external' },
      });
      const agent = createMockAgent({ identityGet: async () => identity });
      const manager = createTestManager(agent);

      const session = await manager.switchIdentity('did:delegate');
      expect(session.did).toBe('did:external');
      expect(session.delegateDid).toBe('did:delegate');
    });

    test('emits session-start event', async () => {
      const identity = createMockIdentity();
      const agent = createMockAgent({ identityGet: async () => identity });
      const manager = createTestManager(agent);
      const events: Record<string, never>[] = [];
      manager.on('session-start', (event): void => { events.push(event); });

      const session = await manager.switchIdentity('did:dht:testuser123');

      expect(events).toHaveLength(1);
      expect(events[0]).toEqual({});
      expect(manager.session).toBe(session);
    });

    for (const teardown of ['lock', 'disconnect', 'shutdown'] as const) {
      test(`does not install a switched session after ${teardown} invalidates the lookup`, async () => {
        let resolveIdentity!: (identity: ReturnType<typeof createMockIdentity>) => void;
        let markLookupStarted!: () => void;
        const lookupStarted = new Promise<void>((resolve) => { markLookupStarted = resolve; });
        const identityResult = new Promise<ReturnType<typeof createMockIdentity>>((resolve) => {
          resolveIdentity = resolve;
        });
        const identity = createMockIdentity();
        const agent = createMockAgent({
          identityGet: async () => {
            markLookupStarted();
            return identityResult;
          },
        });
        const manager = createTestManager(agent);
        let sessionStarts = 0;
        manager.on('session-start', () => { sessionStarts++; });

        const switchPromise = manager.switchIdentity(identity.did.uri);
        await lookupStarted;
        const teardownPromise = manager[teardown]();
        resolveIdentity(identity);

        await expect(switchPromise).rejects.toThrow('invalidated');
        await teardownPromise;
        expect(manager.session).toBeUndefined();
        expect(manager.state).toBe(teardown === 'disconnect' ? 'unlocked' : 'locked');
        expect(sessionStarts).toBe(0);
      });
    }

    test('starts sync with a bare-interval settle-check cadence', async () => {
      const syncCalls: any[] = [];
      const identity = createMockIdentity();
      const agent = createMockAgent({
        identityGet   : async () => identity,
        syncStartSync : async (params) => { syncCalls.push(params); },
      });
      const manager = createTestManager(agent, { sync: '10s' });

      await manager.switchIdentity('did:dht:testuser123');

      expect(syncCalls).toHaveLength(1);
      expect(syncCalls[0].interval).toBe('10s');
    });

    test('skips sync when off', async () => {
      const syncCalls: any[] = [];
      const identity = createMockIdentity();
      const agent = createMockAgent({
        identityGet   : async () => identity,
        syncStartSync : async (params) => { syncCalls.push(params); },
      });
      const manager = createTestManager(agent, { sync: 'off' });

      await manager.switchIdentity('did:dht:testuser123');

      expect(syncCalls).toHaveLength(0);
    });
  });

  describe('deleteIdentity()', () => {
    test('preserves keys, metadata and the active session when sync removal fails', async () => {
      const calls: string[] = [];
      const agent = createMockAgent({
        syncRemoveIdentity : async (): Promise<void> => { throw new Error('sync drain failed'); },
        didDelete          : async (): Promise<void> => { calls.push('keys'); },
        identityDelete     : async (): Promise<void> => { calls.push('metadata'); },
      });
      const manager = createTestManager(agent);
      const session = await manager.connectVault({ password: 'test' });
      manager.on('identity-removed', (): void => { calls.push('event'); });

      await expect(manager.deleteIdentity(session.did)).rejects.toThrow('sync drain failed');
      expect(calls).toEqual([]);
      expect(manager.session).toBe(session);
      expect(session.signal.aborted).toBe(false);
    });

    test('keeps the current session alive when an inactive identity is deleted', async () => {
      const active = createMockIdentity();
      const inactive = createMockIdentity({ did: { uri: 'did:dht:inactive' } });
      const manager = createTestManager(createMockAgent({ identityList: async () => [active, inactive] }));
      const session = await manager.connectVault({ password: 'test' });

      await manager.deleteIdentity(inactive.did.uri);

      expect(manager.session).toBe(session);
      expect(session.signal.aborted).toBe(false);
    });

    test('retains a delegate signing key while its revocations are pending', async () => {
      const storage = new MemoryStorage();
      const identity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate' },
        metadata : { tenant: 'did:dht:testagent', name: 'Delegate', connectedDid: 'did:dht:owner' },
      });
      const journal = JSON.stringify([{
        delegateDid  : identity.did.uri,
        connectedDid : identity.metadata.connectedDid,
        revocations  : [{ grantId: 'grant', revocationGrantId: 'revocation-grant' }],
      }]);
      await setStoredRetryContext(storage, journal);
      const calls: string[] = [];
      const manager = createTestManager(createMockAgent({
        identityGet    : async () => identity,
        didDelete      : async (): Promise<void> => { calls.push('keys'); },
        identityDelete : async (): Promise<void> => { calls.push('metadata'); },
      }), { storage });

      await expect(manager.deleteIdentity(identity.did.uri)).rejects.toThrow('pending grant revocations');
      expect(calls).toEqual([]);
      expect(await storage.get(STORAGE_KEYS.REVOCATION_RETRY_CONTEXT)).toBe(journal);
    });

    test('accepts a delegate already retired by its active disconnect', async () => {
      let deleted = false;
      let keyDeletes = 0;
      const identity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate' },
        metadata : { tenant: 'did:dht:testagent', name: 'Delegate', connectedDid: 'did:dht:owner' },
      });
      const agent = createMockAgent({
        identityList   : async () => deleted ? [] : [identity],
        didDelete      : async (): Promise<void> => { keyDeletes++; },
        identityDelete : async (): Promise<void> => { deleted = true; },
      });
      const manager = createTestManager(agent);
      await manager.switchIdentity(identity.did.uri);
      expect(manager.session?.delegateDid).toBe(identity.did.uri);

      await manager.deleteIdentity(identity.did.uri);
      expect(manager.session).toBeUndefined();
      expect(deleted).toBe(true);
      expect(keyDeletes).toBe(1);
    });

    test('retains active delegate metadata when key deletion fails during disconnect', async () => {
      let metadataDeleted = false;
      const identity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate' },
        metadata : { tenant: 'did:dht:testagent', name: 'Delegate', connectedDid: 'did:dht:owner' },
      });
      const manager = createTestManager(createMockAgent({
        identityList   : async () => metadataDeleted ? [] : [identity],
        didDelete      : async (): Promise<void> => { throw new Error('key store unavailable'); },
        identityDelete : async (): Promise<void> => { metadataDeleted = true; },
      }));
      await manager.switchIdentity(identity.did.uri);

      await expect(manager.deleteIdentity(identity.did.uri)).rejects.toThrow('key store unavailable');
      expect(metadataDeleted).toBe(false);
    });

    test('rejects deletion from a locked vault before accessing identities', async () => {
      let lookedUp = false;
      const manager = createTestManager(createMockAgent({
        vaultIsLocked : () => true,
        identityGet   : async () => { lookedUp = true; return createMockIdentity(); },
      }));

      await expect(manager.deleteIdentity('did:dht:testuser123')).rejects.toThrow('vault must be unlocked');
      expect(lookedUp).toBe(false);
    });

    for (const teardown of ['lock', 'disconnect', 'shutdown'] as const) {
      test(`keeps keys if ${teardown} invalidates identity lookup`, async () => {
        let finishLookup!: (identity: ReturnType<typeof createMockIdentity>) => void;
        let markLookupStarted!: () => void;
        const lookupStarted = new Promise<void>((resolve) => { markLookupStarted = resolve; });
        const lookupResult = new Promise<ReturnType<typeof createMockIdentity>>((resolve) => { finishLookup = resolve; });
        let keyDeletes = 0;
        const manager = createTestManager(createMockAgent({
          identityGet: async () => {
            markLookupStarted();
            return lookupResult;
          },
          didDelete: async (): Promise<void> => { keyDeletes++; },
        }));

        const deletion = manager.deleteIdentity('did:dht:testuser123');
        await lookupStarted;
        const teardownResult = manager[teardown]();
        finishLookup(createMockIdentity());
        await expect(deletion).rejects.toThrow('invalidated');
        await teardownResult;
        expect(keyDeletes).toBe(0);
      });
    }

    test('deletes DID and identity', async () => {
      const didDeleteCalls: any[] = [];
      const identityDeleteCalls: any[] = [];
      const identity = createMockIdentity();

      const agent = createMockAgent({
        identityGet    : async () => identity,
        didDelete      : async (params) => { didDeleteCalls.push(params); },
        identityDelete : async (params) => { identityDeleteCalls.push(params); },
      });
      const manager = createTestManager(agent);

      await manager.deleteIdentity('did:dht:testuser123');

      expect(didDeleteCalls).toHaveLength(1);
      expect(didDeleteCalls[0].deleteKey).toBe(true);
      expect(identityDeleteCalls).toHaveLength(1);
    });

    test('disconnects active identity before deleting', async () => {
      const identity = createMockIdentity();
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [identity],
        identityGet  : async () => identity,
      });
      const manager = createTestManager(agent);
      await manager.connect({ password: 'test' });

      await manager.deleteIdentity('did:dht:testuser123');

      expect(manager.session).toBeUndefined();
    });

    test('throws when identity not found', async () => {
      const agent = createMockAgent({ identityGet: async () => undefined });
      const manager = createTestManager(agent);

      await expect(manager.deleteIdentity('did:nonexistent')).rejects.toThrow(
        'Identity not found: did:nonexistent'
      );
    });

    test('emits identity-removed event', async () => {
      const identity = createMockIdentity();
      const agent = createMockAgent({ identityGet: async () => identity });
      const manager = createTestManager(agent);
      const events: any[] = [];
      manager.on('identity-removed', (payload) => { events.push(payload); });

      await manager.deleteIdentity('did:dht:testuser123');

      expect(events).toHaveLength(1);
      expect(events[0].didUri).toBe('did:dht:testuser123');
    });

    test('allows the removal event to select a remaining identity', async () => {
      const remainingIdentity = createMockIdentity({ did: { uri: 'did:dht:remaining' } });
      const identities = new Map([
        ['did:dht:testuser123', createMockIdentity()],
        [remainingIdentity.did.uri, remainingIdentity],
      ]);
      const manager = createTestManager(createMockAgent({
        identityGet    : async ({ didUri }) => identities.get(didUri),
        identityDelete : async ({ didUri }): Promise<void> => { identities.delete(didUri); },
      }));
      let switchResult: ReturnType<AuthManager['switchIdentity']> | undefined;
      manager.on('identity-removed', (): void => {
        switchResult = manager.switchIdentity(remainingIdentity.did.uri);
      });

      await manager.deleteIdentity('did:dht:testuser123');
      expect((await switchResult)?.did).toBe(remainingIdentity.did.uri);
    });

    test('throws when DID deletion fails to prevent orphaned keys', async () => {
      const identity = createMockIdentity();
      const agent = createMockAgent({
        identityGet : async () => identity,
        didDelete   : async () => { throw new Error('DID delete failed'); },
      });
      const manager = createTestManager(agent);

      // DID deletion failure must propagate — otherwise the identity
      // record is deleted while cryptographic keys remain as orphans.
      await expect(
        manager.deleteIdentity('did:dht:testuser123')
      ).rejects.toThrow('DID delete failed');
    });
  });

  describe('exportIdentity()', () => {
    test('delegates to agent.identity.export', async () => {
      const exportData = { portableDid: { uri: 'did:test' } } as any;
      const agent = createMockAgent({
        identityExport: async () => exportData,
      });
      const manager = createTestManager(agent);

      const result = await manager.exportIdentity('did:test');
      expect(result).toBe(exportData);
    });
  });

  describe('importFromPortable()', () => {
    test('calls importFromPortable flow and sets state', async () => {
      const agent = createMockAgent({
        identityImport: async () => createMockIdentity(),
      });
      const manager = createTestManager(agent);

      const session = await manager.importFromPortable({
        portableIdentity: {} as any,
      });

      expect(session.did).toBe('did:dht:testuser123');
      expect(manager.state).toBe('connected');
    });
  });

  describe('lock()', () => {
    test('aborts the session before waiting for sync to stop', async () => {
      let releaseStop!: () => void;
      const stopGate = new Promise<void>((resolve) => { releaseStop = resolve; });
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
        syncStopSync : async () => stopGate,
      });
      const manager = createTestManager(agent);
      const session = await manager.connect({ password: 'test' });

      const lockPromise = manager.lock();

      expect(session.signal.aborted).toBe(true);
      releaseStop();
      await lockPromise;
    });

    test('stops sync, clears session, locks vault, transitions to locked', async () => {
      const lockCalls: any[] = [];
      const stopCalls: any[] = [];
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
        vaultLock    : async () => { lockCalls.push('locked'); },
      });
      (agent as any).sync.stopSync = async (timeout: number): Promise<void> => { stopCalls.push(timeout); };

      const manager = createTestManager(agent);
      const session = await manager.connect({ password: 'test' });
      expect(manager.state).toBe('connected');
      expect(session.signal.aborted).toBe(false);

      await manager.lock();

      expect(session.signal.aborted).toBe(true);
      expect(manager.state).toBe('locked');
      expect(manager.session).toBeUndefined();
      expect(lockCalls).toHaveLength(1);
      expect(stopCalls).toHaveLength(1);
    });

    test('finishes local session teardown before surfacing a sync stop failure', async () => {
      const vaultLocks: string[] = [];
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
        syncStopSync : async () => { throw new Error('sync stop failed'); },
        vaultLock    : async () => { vaultLocks.push('locked'); },
      });
      const manager = createTestManager(agent);
      const session = await manager.connect({ password: 'test' });
      const sessionEnds: string[] = [];
      manager.on('session-end', ({ did }): void => { sessionEnds.push(did); });

      await expect(manager.lock()).rejects.toThrow('sync stop failed');

      expect(session.signal.aborted).toBe(true);
      expect(manager.session).toBeUndefined();
      expect(manager.state).toBe('locked');
      expect(vaultLocks).toEqual(['locked']);
      expect(sessionEnds).toEqual([session.did]);
    });

    test('emits session-end event when session was active', async () => {
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
      });
      const manager = createTestManager(agent);
      await manager.connect({ password: 'test' });

      const events: any[] = [];
      manager.on('session-end', (payload) => { events.push(payload); });

      await manager.lock();

      expect(events).toHaveLength(1);
      expect(events[0].did).toBe('did:dht:testuser123');
    });

    test('does not emit session-end when no active session', async () => {
      const agent = createMockAgent();
      const manager = createTestManager(agent, { initialState: 'unlocked' });
      const events: any[] = [];
      manager.on('session-end', (payload) => { events.push(payload); });

      await manager.lock();

      expect(events).toHaveLength(0);
      expect(manager.state).toBe('locked');
    });

    test('emits vault-locked event', async () => {
      const agent = createMockAgent();
      const manager = createTestManager(agent, { initialState: 'unlocked' });
      const events: any[] = [];
      manager.on('vault-locked', (payload) => { events.push(payload); });

      await manager.lock();

      expect(events).toHaveLength(1);
    });

    test('uses custom timeout for sync stop', async () => {
      const stopCalls: any[] = [];
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
      });
      (agent as any).sync.stopSync = async (timeout: number): Promise<void> => { stopCalls.push(timeout); };

      const manager = createTestManager(agent);
      await manager.connect({ password: 'test' });

      await manager.lock({ timeout: 5000 });

      expect(stopCalls).toHaveLength(1);
      expect(stopCalls[0]).toBe(5000);
    });

    test('preserves the stored session for subsequent restore', async () => {
      const storage = new MemoryStorage();
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
      });
      const manager = createTestManager(agent, { storage });
      await manager.connect({ password: 'test' });

      // Verify the complete record exists after connect.
      expect(JSON.parse((await storage.get(STORAGE_KEYS.SESSION))!)).toEqual({ connectedDid: 'did:dht:testuser123', revocations: [] });

      await manager.lock();

      // Lock retains the complete record for later restoration.
      expect(JSON.parse((await storage.get(STORAGE_KEYS.SESSION))!)).toEqual({ connectedDid: 'did:dht:testuser123', revocations: [] });
    });
  });

  describe('switchIdentity() — sync registration', () => {
    test('calls sync.setIdentityOptions with explicit local identity scope for the target identity', async () => {
      const registerCalls: any[] = [];
      const identity = createMockIdentity();
      const agent = createMockAgent({
        identityGet            : async () => identity,
        syncSetIdentityOptions : async (params) => { registerCalls.push(params); },
        syncStartSync          : async () => {},
      });
      const manager = createTestManager(agent, {
        sync                : '10s',
        identitySyncModules : ['https://modules.example/profile'],
      });

      await manager.switchIdentity('did:dht:testuser123');

      expect(registerCalls).toHaveLength(1);
      expect(registerCalls[0].did).toBe('did:dht:testuser123');
      expect(registerCalls[0].options.modules).toEqual(['https://modules.example/profile']);
    });

    test('leaves local identity sync registration to the application when no explicit scope is configured', async () => {
      const registerCalls: any[] = [];
      const unregisterCalls: string[] = [];
      const identity = createMockIdentity();
      const agent = createMockAgent({
        identityGet            : async () => identity,
        syncSetIdentityOptions : async (params) => { registerCalls.push(params); },
        syncRemoveIdentity     : async (did) => { unregisterCalls.push(did); },
        syncStartSync          : async () => {},
      });
      const manager = createTestManager(agent, { sync: '10s' });

      await manager.switchIdentity('did:dht:testuser123');

      expect(registerCalls).toHaveLength(0);
      expect(unregisterCalls).toHaveLength(0);
    });

    test('removes sync for delegate with zero grants', async () => {
      const registerCalls: any[] = [];
      const unregisterCalls: string[] = [];
      const identity = createMockIdentity({
        did      : { uri: 'did:delegate' },
        metadata : { name: 'Wallet', tenant: 'did:dht:testagent', connectedDid: 'did:external' },
      });
      const agent = createMockAgent({
        identityGet            : async () => identity,
        syncSetIdentityOptions : async (params) => { registerCalls.push(params); },
        syncRemoveIdentity     : async (did) => { unregisterCalls.push(did); },
        syncStartSync          : async () => {},
      });
      const manager = createTestManager(agent, {
        sync                : '10s',
        identitySyncModules : ['https://modules.example/profile'],
      });

      await manager.switchIdentity('did:delegate');

      // Zero grants remove stale scope.
      expect(registerCalls).toHaveLength(0);
      expect(unregisterCalls).toHaveLength(1);
      expect(unregisterCalls[0]).toBe('did:external');
    });

    test('registers with all for delegate with unscoped grant', async () => {
      const registerCalls: any[] = [];
      const identity = createMockIdentity({
        did      : { uri: 'did:delegate' },
        metadata : { name: 'Wallet', tenant: 'did:dht:testagent', connectedDid: 'did:external' },
      });
      const agent = createMockAgent({
        identityGet            : async () => identity,
        syncSetIdentityOptions : async (params) => { registerCalls.push(params); },
        syncStartSync          : async () => {},
        // Return an unscoped grant (no module in scope).
        processDwnRequest      : async (params: any) => {
          if (params?.messageType === 'RecordsQuery') {
            const unrestrictedGrantData = JSON.stringify({
              dateExpires : '2040-01-01T00:00:00.000000Z',
              scope       : { interface: 'Messages', method: 'Read' },
              delegated   : true,
            });
            const unrestrictedGrantBytes = new TextEncoder().encode(unrestrictedGrantData);
            return {
              reply: {
                status  : { code: 200, detail: 'OK' },
                entries : [{
                  recordId    : 'grant-unrestricted',
                  contextId   : 'grant-unrestricted',
                  encodedData : btoa(unrestrictedGrantData).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
                  descriptor  : {
                    interface   : 'Records',
                    method      : 'Write',
                    module      : 'https://identity.foundation/dwn/permissions',
                    modulePath  : 'grant',
                    recipient   : 'did:delegate',
                    dateCreated : '2025-01-01T00:00:00.000000Z',
                    dataFormat  : 'application/json',
                    dataCid     : 'bafytest',
                    dataSize    : unrestrictedGrantBytes.byteLength,
                  },
                  authorization: {
                    signature: {
                      signatures: [{ protected: btoa(JSON.stringify({ kid: 'did:dht:owner#sig' })) }],
                    },
                  },
                }],
              },
            };
          }
          return { reply: { status: { code: 202, detail: 'Accepted' } } };
        },
      });
      const manager = createTestManager(agent, {
        sync                : '10s',
        identitySyncModules : ['https://modules.example/profile'],
      });

      await manager.switchIdentity('did:delegate');

      expect(registerCalls).toHaveLength(1);
      expect(registerCalls[0].options.modules).toBe('all');
    });

    test('rethrows I/O errors from removeIdentity', async () => {
      const identity = createMockIdentity({
        did      : { uri: 'did:delegate' },
        metadata : { name: 'Wallet', tenant: 'did:dht:testagent', connectedDid: 'did:external' },
      });
      const agent = createMockAgent({
        identityGet        : async () => identity,
        syncRemoveIdentity : async () => { throw new Error('LEVEL_IO_ERROR'); },
        syncStartSync      : async () => {},
      });
      const manager = createTestManager(agent, { sync: '10s' });

      await expect(manager.switchIdentity('did:delegate')).rejects.toThrow('LEVEL_IO_ERROR');
    });

    test('repairs registration but does not start sync when sync is off', async () => {
      const registerCalls: any[] = [];
      const syncStartCalls: any[] = [];
      const identity = createMockIdentity();
      const agent = createMockAgent({
        identityGet            : async () => identity,
        syncSetIdentityOptions : async (params) => { registerCalls.push(params); },
        syncStartSync          : async (params) => { syncStartCalls.push(params); },
      });
      const manager = createTestManager(agent, {
        sync                : 'off',
        identitySyncModules : ['https://modules.example/profile'],
      });

      await manager.switchIdentity('did:dht:testuser123');

      // Registration still happens (to keep on-disk state correct).
      expect(registerCalls).toHaveLength(1);
      // But sync does not start.
      expect(syncStartCalls).toHaveLength(0);
    });

    test('removes a delegate with zero grants even when sync is off', async () => {
      const unregisterCalls: string[] = [];
      const registerCalls: any[] = [];
      const identity = createMockIdentity({
        did      : { uri: 'did:delegate' },
        metadata : { name: 'Wallet', tenant: 'did:dht:testagent', connectedDid: 'did:external' },
      });
      const agent = createMockAgent({
        identityGet            : async () => identity,
        syncSetIdentityOptions : async (params) => { registerCalls.push(params); },
        syncRemoveIdentity     : async (did) => { unregisterCalls.push(did); },
      });
      const manager = createTestManager(agent, { sync: 'off' });

      await manager.switchIdentity('did:delegate');

      // Zero grants remove stale scope even with sync off.
      expect(registerCalls).toHaveLength(0);
      expect(unregisterCalls).toHaveLength(1);
      expect(unregisterCalls[0]).toBe('did:external');
    });
  });

  describe('state machine', () => {
    test('state changes emit state-change events', async () => {
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
      });
      const manager = createTestManager(agent);
      const transitions: any[] = [];
      manager.on('state-change', (payload) => { transitions.push(payload); });

      await manager.connect({ password: 'test' });

      expect(transitions.some((t) => t.current === 'connected')).toBe(true);
    });

    test('same state does not emit event', async () => {
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
      });
      const manager = createTestManager(agent, { initialState: 'connected' });
      const transitions: any[] = [];
      manager.on('state-change', (payload) => { transitions.push(payload); });

      // Connect again — state is already 'connected', so the final
      // _setState('connected') should be a no-op.
      await manager.connect({ password: 'test' });

      // Should not have emitted a connected→connected transition
      const connectToConnect = transitions.filter(
        (t) => t.previous === 'connected' && t.current === 'connected'
      );
      expect(connectToConnect).toHaveLength(0);
    });
  });

  describe('connectHeadless()', () => {
    test('unlocks vault and returns session without sync', async () => {
      const startCalls: any[] = [];
      const syncCalls: any[] = [];
      const agent = createMockAgent({
        firstLaunch   : async () => false,
        start         : async (params) => { startCalls.push(params); },
        identityList  : async () => [createMockIdentity()],
        syncStartSync : async (params) => { syncCalls.push(params); },
      });
      const manager = createTestManager(agent);
      let sessionStarts = 0;
      manager.on('session-start', (): void => { sessionStarts++; });

      const session = await manager.connectHeadless({ password: 'my-password' });

      expect(session.did).toBe('did:dht:testuser123');
      expect(manager.state).toBe('connected');
      expect(manager.session).toBe(session);
      // Agent was started with the password
      expect(startCalls).toHaveLength(1);
      expect(startCalls[0].password).toBe('my-password');
      // Sync was NOT started
      expect(syncCalls).toHaveLength(0);
      // Headless setup does not publish session-start.
      expect(sessionStarts).toBe(0);
    });

    test('throws when no password is provided and no default', async () => {
      const agent = createMockAgent();
      const manager = createTestManager(agent);

      await expect(manager.connectHeadless()).rejects.toThrow(
        'connectHeadless() requires a password'
      );
    });

    test('uses default password when no override', async () => {
      const startCalls: any[] = [];
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        start        : async (params) => { startCalls.push(params); },
        identityList : async () => [createMockIdentity()],
      });
      const manager = createTestManager(agent, { password: 'default-pw' });

      await manager.connectHeadless();

      expect(startCalls).toHaveLength(1);
      expect(startCalls[0].password).toBe('default-pw');
    });

    test('initialises vault on first launch', async () => {
      const initCalls: any[] = [];
      const agent = createMockAgent({
        firstLaunch  : async () => true,
        initialize   : async (params) => { initCalls.push(params); return 'phrase'; },
        identityList : async () => [createMockIdentity()],
      });
      const manager = createTestManager(agent);

      await manager.connectHeadless({ password: 'new-pw' });

      expect(initCalls).toHaveLength(1);
      expect(initCalls[0].password).toBe('new-pw');
    });

    test('throws when no identities exist', async () => {
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [],
      });
      const manager = createTestManager(agent);

      await expect(manager.connectHeadless({ password: 'pw' })).rejects.toThrow(
        'No identities found in vault'
      );
    });

    test('prefers previously-active identity', async () => {
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:second');

      const identities = [
        createMockIdentity({ did: { uri: 'did:dht:first' }, metadata: { name: 'First', tenant: 't1' } }),
        createMockIdentity({ did: { uri: 'did:dht:second' }, metadata: { name: 'Second', tenant: 't2' } }),
      ];
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => identities,
      });
      const manager = createTestManager(agent, { storage });

      const session = await manager.connectHeadless({ password: 'pw' });

      expect(session.did).toBe('did:dht:second');
    });

    test('prefers the exact saved delegate when identities share an owner', async () => {
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:owner', 'did:jwk:current-delegate');
      const savedSession = await storage.get(STORAGE_KEYS.SESSION);
      const identities = ['did:jwk:old-delegate', 'did:jwk:current-delegate'].map(didUri => createMockIdentity({
        did      : { uri: didUri },
        metadata : { name: 'Delegate', tenant: 'tenant', connectedDid: 'did:dht:owner' },
      }));
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => identities,
      });
      const manager = createTestManager(agent, { storage });

      const session = await manager.connectHeadless({ password: 'pw' });

      expect(session.did).toBe('did:dht:owner');
      expect(session.delegateDid).toBe('did:jwk:current-delegate');
      expect(await storage.get(STORAGE_KEYS.SESSION)).toBe(savedSession);
    });

    test('falls back to first identity when saved identity not found', async () => {
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:gone');

      const identities = [
        createMockIdentity({ did: { uri: 'did:dht:first' }, metadata: { name: 'First', tenant: 't1' } }),
      ];
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => identities,
      });
      const manager = createTestManager(agent, { storage });

      const session = await manager.connectHeadless({ password: 'pw' });

      expect(session.did).toBe('did:dht:first');
    });

    test('handles wallet-connected identity (connectedDid)', async () => {
      const identity = createMockIdentity({
        did      : { uri: 'did:dht:delegate' },
        metadata : { name: 'Wallet', tenant: 't1', connectedDid: 'did:dht:external' },
      });
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [identity],
      });
      const manager = createTestManager(agent);

      const session = await manager.connectHeadless({ password: 'pw' });

      expect(session.did).toBe('did:dht:external');
      expect(session.delegateDid).toBe('did:dht:delegate');
    });

    test('does not persist the session record', async () => {
      const storage = new MemoryStorage();
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
      });
      const manager = createTestManager(agent, { storage });

      await manager.connectHeadless({ password: 'pw' });

      // Headless connection leaves persistence to its caller.
      expect(await storage.get(STORAGE_KEYS.SESSION)).toBeNull();
    });

    test('emits vault-unlocked event', async () => {
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
      });
      const manager = createTestManager(agent);
      const events: any[] = [];
      manager.on('vault-unlocked', (payload) => { events.push(payload); });

      await manager.connectHeadless({ password: 'pw' });

      expect(events).toHaveLength(1);
    });
  });

  describe('shutdown()', () => {
    test('stops sync, locks vault, closes storage and sync engine', async () => {
      const stopCalls: any[] = [];
      const lockCalls: any[] = [];
      const syncCloseCalls: any[] = [];
      const storageCloseCalls: any[] = [];

      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
        vaultLock    : async () => { lockCalls.push('locked'); },
      });
      (agent as any).sync.stopSync = async (timeout: number): Promise<void> => { stopCalls.push(timeout); };
      (agent as any).sync.close = async (): Promise<void> => { syncCloseCalls.push('closed'); };

      const storage = new MemoryStorage();
      (storage as any).close = async (): Promise<void> => { storageCloseCalls.push('closed'); };

      const manager = createTestManager(agent, { storage });
      const session = await manager.connect({ password: 'test' });
      expect(session.signal.aborted).toBe(false);

      await manager.shutdown();

      expect(session.signal.aborted).toBe(true);
      expect(stopCalls).toHaveLength(1);
      expect(stopCalls[0]).toBe(2000); // default timeout
      expect(lockCalls).toHaveLength(1);
      expect(syncCloseCalls).toHaveLength(1);
      expect(storageCloseCalls).toHaveLength(1);
      expect(manager.state).toBe('locked');
      expect(manager.session).toBeUndefined();
    });

    test('emits session-end when session was active', async () => {
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
      });
      const manager = createTestManager(agent);
      await manager.connect({ password: 'test' });

      const events: any[] = [];
      manager.on('session-end', (payload) => { events.push(payload); });

      await manager.shutdown();

      expect(events).toHaveLength(1);
      expect(events[0].did).toBe('did:dht:testuser123');
    });

    test('does not emit session-end when no active session', async () => {
      const agent = createMockAgent();
      const manager = createTestManager(agent, { initialState: 'unlocked' });
      const events: any[] = [];
      manager.on('session-end', (payload) => { events.push(payload); });

      await manager.shutdown();

      expect(events).toHaveLength(0);
    });

    test('is idempotent — second call is a no-op', async () => {
      const stopCalls: any[] = [];
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
      });
      (agent as any).sync.stopSync = async (timeout: number): Promise<void> => { stopCalls.push(timeout); };

      const manager = createTestManager(agent);
      await manager.connect({ password: 'test' });

      await manager.shutdown();
      await manager.shutdown(); // second call

      // stopSync called only once
      expect(stopCalls).toHaveLength(1);
    });

    test('uses custom timeout', async () => {
      const stopCalls: any[] = [];
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
      });
      (agent as any).sync.stopSync = async (timeout: number): Promise<void> => { stopCalls.push(timeout); };

      const manager = createTestManager(agent);
      await manager.connect({ password: 'test' });

      await manager.shutdown({ timeout: 5000 });

      expect(stopCalls[0]).toBe(5000);
    });

    test('handles sync.close throwing gracefully', async () => {
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
      });
      // Make close throw — shutdown should still succeed (best-effort).
      (agent as any).sync.close = async (): Promise<void> => { throw new Error('db already closed'); };

      const manager = createTestManager(agent);
      await manager.connect({ password: 'test' });

      // Should not throw
      await manager.shutdown();
      expect(manager.state).toBe('locked');
    });

    test('handles missing storage.close gracefully', async () => {
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
      });
      const manager = createTestManager(agent);
      await manager.connect({ password: 'test' });

      // MemoryStorage has no close() by default — should not throw
      await manager.shutdown();
      expect(manager.state).toBe('locked');
    });

    test('handles sync.stopSync failure gracefully', async () => {
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
      });
      (agent as any).sync.stopSync = async (): Promise<void> => { throw new Error('sync error'); };

      const manager = createTestManager(agent);
      await manager.connect({ password: 'test' });

      // Should not throw
      await manager.shutdown();
      expect(manager.state).toBe('locked');
    });

    test('handles vault lock failure gracefully', async () => {
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
        vaultLock    : async () => { throw new Error('vault error'); },
      });
      const manager = createTestManager(agent);
      await manager.connect({ password: 'test' });

      // Should not throw
      await manager.shutdown();
      expect(manager.state).toBe('locked');
    });

    test('works from uninitialized state', async () => {
      const agent = createMockAgent();
      const manager = createTestManager(agent);

      // Should not throw even with no session/vault
      await manager.shutdown();
      expect(manager.state).toBe('locked');
    });
  });

  describe('passwordProvider integration', () => {
    test('connect() uses provider when no explicit password', async () => {
      const startCalls: any[] = [];
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        start        : async (params) => { startCalls.push(params); },
        identityList : async () => [createMockIdentity()],
      });
      const provider = PasswordProvider.fromCallback(async () => 'provider-pw');
      const manager = createTestManager(agent, { passwordProvider: provider });

      await manager.connect();

      expect(startCalls).toHaveLength(1);
      expect(startCalls[0].password).toBe('provider-pw');
    });

    test('connect() prefers explicit password over provider', async () => {
      const startCalls: any[] = [];
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        start        : async (params) => { startCalls.push(params); },
        identityList : async () => [createMockIdentity()],
      });
      const provider = PasswordProvider.fromCallback(async () => 'provider-pw');
      const manager = createTestManager(agent, { passwordProvider: provider });

      await manager.connect({ password: 'explicit-pw' });

      expect(startCalls).toHaveLength(1);
      expect(startCalls[0].password).toBe('explicit-pw');
    });

    test('connect() prefers defaultPassword over provider', async () => {
      const startCalls: any[] = [];
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        start        : async (params) => { startCalls.push(params); },
        identityList : async () => [createMockIdentity()],
      });
      const provider = PasswordProvider.fromCallback(async () => 'provider-pw');
      const manager = createTestManager(agent, { password: 'default-pw', passwordProvider: provider });

      await manager.connect();

      expect(startCalls).toHaveLength(1);
      expect(startCalls[0].password).toBe('default-pw');
    });

    test('connect() passes create reason on first launch', async () => {
      const reasons: string[] = [];
      const agent = createMockAgent({
        firstLaunch  : async () => true,
        identityList : async () => [createMockIdentity()],
      });
      const provider = PasswordProvider.fromCallback(async (ctx) => {
        reasons.push(ctx.reason);
        return 'pw';
      });
      const manager = createTestManager(agent, { passwordProvider: provider });

      await manager.connect();

      expect(reasons).toEqual(['create']);
    });

    test('connect() passes unlock reason on subsequent launch', async () => {
      const reasons: string[] = [];
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        identityList : async () => [createMockIdentity()],
      });
      const provider = PasswordProvider.fromCallback(async (ctx) => {
        reasons.push(ctx.reason);
        return 'pw';
      });
      const manager = createTestManager(agent, { passwordProvider: provider });

      await manager.connect();

      expect(reasons).toEqual(['unlock']);
    });

    test('connectHeadless() uses provider when no explicit password', async () => {
      const startCalls: any[] = [];
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        start        : async (params) => { startCalls.push(params); },
        identityList : async () => [createMockIdentity()],
      });
      const provider = PasswordProvider.fromCallback(async () => 'headless-pw');
      const manager = createTestManager(agent, { passwordProvider: provider });

      await manager.connectHeadless();

      expect(startCalls).toHaveLength(1);
      expect(startCalls[0].password).toBe('headless-pw');
    });

    test('connectHeadless() throws when provider also fails', async () => {
      const agent = createMockAgent();
      const provider = PasswordProvider.fromCallback(async () => {
        throw new Error('provider failed');
      });
      const manager = createTestManager(agent, { passwordProvider: provider });

      await expect(manager.connectHeadless()).rejects.toThrow(
        'provider failed'
      );
    });

    test('restoreSession() uses provider when no explicit password', async () => {
      const startCalls: any[] = [];
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:testuser123');

      const agent = createMockAgent({
        firstLaunch  : async () => false,
        start        : async (params) => { startCalls.push(params); },
        identityList : async () => [createMockIdentity()],
      });
      const provider = PasswordProvider.fromCallback(async () => 'restore-pw');
      const manager = createTestManager(agent, { storage, passwordProvider: provider });

      await manager.restoreSession();

      expect(startCalls).toHaveLength(1);
      expect(startCalls[0].password).toBe('restore-pw');
    });

    test('restoreSession() prefers onPasswordRequired over provider', async () => {
      const startCalls: any[] = [];
      const storage = new MemoryStorage();
      await setStoredSession(storage, 'did:dht:testuser123');

      const agent = createMockAgent({
        firstLaunch  : async () => false,
        start        : async (params) => { startCalls.push(params); },
        identityList : async () => [createMockIdentity()],
      });
      const provider = PasswordProvider.fromCallback(async () => 'provider-pw');
      const manager = createTestManager(agent, { storage, passwordProvider: provider });

      await manager.restoreSession({
        onPasswordRequired: async () => 'callback-pw',
      });

      expect(startCalls).toHaveLength(1);
      expect(startCalls[0].password).toBe('callback-pw');
    });

    test('connect() falls back to insecure default when provider fails', async () => {
      const startCalls: any[] = [];
      const agent = createMockAgent({
        firstLaunch  : async () => false,
        start        : async (params) => { startCalls.push(params); },
        identityList : async () => [createMockIdentity()],
      });
      const provider = PasswordProvider.fromCallback(async () => {
        throw new Error('provider failed');
      });
      const manager = createTestManager(agent, { passwordProvider: provider });

      await manager.connect();

      // Falls back to insecure-static-phrase
      expect(startCalls).toHaveLength(1);
      expect(startCalls[0].password).toBe('insecure-static-phrase');
    });

    test('walletConnect() unlocks an existing vault via provider before relay approval', async () => {
      const order: string[] = [];
      const startCalls: any[] = [];
      const delegateIdentity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate123' },
        metadata : { name: 'Delegate', tenant: 'did:dht:testagent', connectedDid: 'did:dht:owner456' },
      });
      const agent = createMockAgent({
        firstLaunch    : async () => false,
        start          : async (params) => { order.push('start'); startCalls.push(params); },
        identityImport : async () => delegateIdentity,
      });
      const provider = PasswordProvider.fromCallback(async () => {
        order.push('provider');
        return 'wallet-pw';
      });
      const manager = createTestManager(agent, { passwordProvider: provider });
      const initClient = spyOn(WalletConnect, 'initClient').mockImplementation(async () => {
        order.push('initClient');
        return {
          delegatePortableDid : { uri: 'did:jwk:delegate123', document: { id: 'did:jwk:delegate123' }, metadata: {}, privateKeys: [] },
          delegateGrants      : [],
          connectedDid        : 'did:dht:owner456',
        };
      });

      try {
        const session = await manager.walletConnect({
          displayName         : 'Test',
          connectServerUrl    : 'https://relay.example.com',
          permissionRequests  : [],
          onWalletUriReady    : () => {},
          onVerificationReady : () => {},
        });
        expect(session.did).toBe('did:dht:owner456');
        expect(initClient).toHaveBeenCalledTimes(1);
      } finally {
        initClient.mockRestore();
      }

      expect(order).toEqual(['provider', 'start', 'initClient']);
      expect(startCalls).toHaveLength(1);
      expect(startCalls[0].password).toBe('wallet-pw');
    });

    test('walletConnect() does not invoke provider or initialize a new vault when relay fails', async () => {
      const startCalls: any[] = [];
      let initializeCalls = 0;
      let providerCalls = 0;
      const agent = createMockAgent({
        firstLaunch : async () => true,
        initialize  : async () => { initializeCalls++; return 'phrase'; },
        start       : async (params) => { startCalls.push(params); },
      });
      const provider = PasswordProvider.fromCallback(async () => {
        providerCalls++;
        return 'wallet-pw';
      });
      const manager = createTestManager(agent, { passwordProvider: provider });
      const initClient = spyOn(WalletConnect, 'initClient').mockRejectedValue(new Error('relay deliberately stopped'));

      try {
        await expect(manager.walletConnect({
          displayName         : 'Test',
          connectServerUrl    : 'https://relay.example.com',
          permissionRequests  : [],
          onWalletUriReady    : () => {},
          onVerificationReady : () => {},
        })).rejects.toThrow('relay deliberately stopped');
        expect(initClient).toHaveBeenCalledTimes(1);
      } finally {
        initClient.mockRestore();
      }

      expect(providerCalls).toBe(0);
      expect(initializeCalls).toBe(0);
      expect(startCalls).toHaveLength(0);
    });
  });
});
