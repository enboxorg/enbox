import { describe, expect, spyOn, test } from 'bun:test';

import { PermissionsModule } from '@enbox/dwn-sdk-js';
import { DwnPermissionGrant, HdIdentityVaultRecoveryPhraseMismatchError } from '@enbox/agent';

import { AuthEventEmitter } from '../src/events.js';
import { MemoryStorage } from '../src/storage/storage.js';
import { PasswordProvider } from '../src/password-provider.js';
import { readPersistedSession } from '../src/connect/session-state.js';
import { RecoveryPhraseMismatchError } from '../src/errors.js';
import { setStoredSession } from './helpers/session.js';
import { createMockAgent, createMockIdentity } from './helpers/mock-agent.js';
import { deriveActiveSyncScope, deriveSyncScopeFromGrants, ensureVaultReady, finalizeDelegateSession, importDelegateAndSetupSync, processConnectedGrants, registerSyncScopeForIdentity, resolvePassword } from '../src/connect/lifecycle.js';
import { INSECURE_DEFAULT_PASSWORD, STORAGE_KEYS } from '../src/types.js';

// ── Helpers ──────────────────────────────────────────────────────

/** Build a mock unscoped (unrestricted) grant — no module in scope. */
function buildUnscopedGrantMessage(
  grantId: string,
  scopeInterface = 'Messages',
  scopeMethod = 'Read',
  dateExpires = '2040-06-25T16:09:16.693356Z',
): any {
  const grantData = JSON.stringify({
    dateExpires,
    scope     : { interface: scopeInterface, method: scopeMethod },
    delegated : true,
  });
  const grantBytes = new TextEncoder().encode(grantData);
  const encoded = btoa(grantData).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return {
    recordId    : grantId,
    contextId   : grantId,
    encodedData : encoded,
    descriptor  : {
      interface   : 'Records',
      method      : 'Write',
      module      : 'https://identity.foundation/dwn/permissions',
      modulePath  : 'grant',
      recipient   : 'did:jwk:delegate1',
      dateCreated : '2025-01-01T00:00:00.000000Z',
      dataFormat  : 'application/json',
      dataCid     : 'bafytest',
      dataSize    : grantBytes.byteLength,
    },
    authorization: {
      signature: {
        signatures: [{ protected: btoa(JSON.stringify({ kid: 'did:dht:owner1#sig' })) }],
      },
    },
  };
}

/** Build a mock DwnDataEncodedRecordsWriteMessage (grant) that DwnPermissionGrant.parse accepts. */
function buildGrantMessage(module: string, grantId: string): any {
  const grantData = JSON.stringify({
    dateExpires : '2040-06-25T16:09:16.693356Z',
    scope       : { interface: 'Messages', method: 'Read', module },
    delegated   : true,
  });
  const grantBytes = new TextEncoder().encode(grantData);
  const encoded = btoa(grantData).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return {
    recordId    : grantId,
    contextId   : grantId,
    encodedData : encoded,
    descriptor  : {
      interface   : 'Records',
      method      : 'Write',
      module      : 'https://identity.foundation/dwn/permissions',
      modulePath  : 'grant',
      recipient   : 'did:jwk:delegate1',
      dateCreated : '2025-01-01T00:00:00.000000Z',
      dataFormat  : 'application/json',
      dataCid     : 'bafytest',
      dataSize    : grantBytes.byteLength,
    },
    authorization: {
      signature: {
        signatures: [{ protected: btoa(JSON.stringify({ kid: 'did:dht:owner1#sig' })) }],
      },
    },
  };
}

function buildGrantEntry(module: string, grantId: string): any {
  const message = buildGrantMessage(module, grantId);
  return {
    grant: DwnPermissionGrant.parse(message),
    message,
  };
}

function buildUnscopedGrantEntry(
  grantId: string,
  scopeInterface = 'Messages',
  scopeMethod = 'Read',
  dateExpires = '2040-06-25T16:09:16.693356Z',
): any {
  const message = buildUnscopedGrantMessage(grantId, scopeInterface, scopeMethod, dateExpires);
  return {
    grant: DwnPermissionGrant.parse(message),
    message,
  };
}

describe('resolvePassword', () => {
  test('emits security warning by default when no password is configured', async () => {
    const warnSpy = spyOn(console, 'warn').mockImplementation((): void => {});
    try {
      const password = await resolvePassword({}, undefined, true);
      expect(password).toBe(INSECURE_DEFAULT_PASSWORD);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('SECURITY WARNING');
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('does not emit security warning when warnOnDefault is false and no password is configured', async () => {
    const warnSpy = spyOn(console, 'warn').mockImplementation((): void => {});
    try {
      const password = await resolvePassword({}, undefined, true, { warnOnDefault: false });
      expect(password).toBe(INSECURE_DEFAULT_PASSWORD);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('still emits security warning when warnOnDefault is false and explicit empty string is passed', async () => {
    const warnSpy = spyOn(console, 'warn').mockImplementation((): void => {});
    try {
      const password = await resolvePassword({}, '', true, { warnOnDefault: false });
      expect(password).toBe('');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('SECURITY WARNING');
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('still emits security warning when warnOnDefault is false and defaultPassword is empty string', async () => {
    const warnSpy = spyOn(console, 'warn').mockImplementation((): void => {});
    try {
      const password = await resolvePassword({ defaultPassword: '' }, undefined, false, { warnOnDefault: false });
      expect(password).toBe('');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('SECURITY WARNING');
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('still emits security warning when warnOnDefault is false and INSECURE_DEFAULT_PASSWORD is explicitly supplied', async () => {
    const warnSpy = spyOn(console, 'warn').mockImplementation((): void => {});
    try {
      const password = await resolvePassword({}, INSECURE_DEFAULT_PASSWORD, true, { warnOnDefault: false });
      expect(password).toBe(INSECURE_DEFAULT_PASSWORD);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('SECURITY WARNING');
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('still emits security warning when warnOnDefault is false and defaultPassword is INSECURE_DEFAULT_PASSWORD', async () => {
    const warnSpy = spyOn(console, 'warn').mockImplementation((): void => {});
    try {
      const password = await resolvePassword(
        { defaultPassword: INSECURE_DEFAULT_PASSWORD },
        undefined,
        false,
        { warnOnDefault: false },
      );
      expect(password).toBe(INSECURE_DEFAULT_PASSWORD);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('SECURITY WARNING');
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('still emits security warning when warnOnDefault is false and a configured passwordProvider returns empty string', async () => {
    const warnSpy = spyOn(console, 'warn').mockImplementation((): void => {});
    try {
      const provider = PasswordProvider.fromCallback(async () => '');
      const password = await resolvePassword({ passwordProvider: provider }, undefined, false, { warnOnDefault: false });
      expect(password).toBe('');
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('SECURITY WARNING');
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('still emits security warning when warnOnDefault is false and a configured passwordProvider resolves to undefined', async () => {
    const warnSpy = spyOn(console, 'warn').mockImplementation((): void => {});
    try {
      const provider = PasswordProvider.fromCallback(async () => undefined as unknown as string);
      const password = await resolvePassword({ passwordProvider: provider }, undefined, false, { warnOnDefault: false });
      expect(password).toBe(INSECURE_DEFAULT_PASSWORD);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('SECURITY WARNING');
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('keeps explicit empty string without invoking passwordProvider and emits security warning when warnOnDefault is false', async () => {
    const warnSpy = spyOn(console, 'warn').mockImplementation((): void => {});
    let providerCalled = false;
    try {
      const provider = PasswordProvider.fromCallback(async () => {
        providerCalled = true;
        return undefined as unknown as string;
      });
      const password = await resolvePassword({ passwordProvider: provider }, '', false, { warnOnDefault: false });
      expect(password).toBe('');
      expect(providerCalled).toBe(false);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('SECURITY WARNING');
    } finally {
      warnSpy.mockRestore();
    }
  });

  test('still emits security warning when warnOnDefault is false and a configured passwordProvider throws', async () => {
    const warnSpy = spyOn(console, 'warn').mockImplementation((): void => {});
    const errorSpy = spyOn(console, 'error').mockImplementation((): void => {});
    try {
      const provider = PasswordProvider.fromCallback(async () => {
        throw new Error('provider failed');
      });
      const password = await resolvePassword({ passwordProvider: provider }, undefined, false, { warnOnDefault: false });
      expect(password).toBe(INSECURE_DEFAULT_PASSWORD);
      expect(errorSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0])).toContain('SECURITY WARNING');
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

describe('ensureVaultReady', () => {
  test('reports a recovered password commit before starting the agent', async () => {
    const operations: string[] = [];
    const agent = createMockAgent({
      start                                : async () => { operations.push('start'); },
      vaultResetPasswordWithRecoveryPhrase : async () => { operations.push('reset'); },
    });

    await ensureVaultReady({
      userAgent                : agent,
      emitter                  : new AuthEventEmitter(),
      password                 : 'replacement-password',
      isFirstLaunch            : false,
      recoveryPhrase           : 'word '.repeat(12).trim(),
      onVaultPasswordCommitted : () => { operations.push('committed'); },
    });

    expect(operations).toEqual(['reset', 'committed', 'start']);
  });

  test('does not report a recovered password commit when reset fails', async () => {
    let commitReported = false;
    const agent = createMockAgent({
      vaultResetPasswordWithRecoveryPhrase: async () => {
        throw new Error('vault store unavailable');
      },
    });

    await expect(ensureVaultReady({
      userAgent                : agent,
      emitter                  : new AuthEventEmitter(),
      password                 : 'replacement-password',
      isFirstLaunch            : false,
      recoveryPhrase           : 'word '.repeat(12).trim(),
      onVaultPasswordCommitted : () => { commitReported = true; },
    })).rejects.toThrow('vault store unavailable');

    expect(commitReported).toBe(false);
  });

  test('translates HD vault recovery phrase mismatch errors', async () => {
    const emitter = new AuthEventEmitter();
    let startCalled = false;
    const agent = createMockAgent({
      start: async () => {
        startCalled = true;
      },
      vaultResetPasswordWithRecoveryPhrase: async () => {
        throw new HdIdentityVaultRecoveryPhraseMismatchError();
      },
    });

    await expect(
      ensureVaultReady({
        userAgent      : agent,
        emitter,
        password       : 'pass',
        isFirstLaunch  : false,
        recoveryPhrase : 'wrong phrase',
      })
    ).rejects.toBeInstanceOf(RecoveryPhraseMismatchError);

    expect(startCalled).toBe(false);
  });
});

describe('deriveSyncScopeFromGrants', () => {
  /** Build a minimal mock grant object (no DWN parse overhead). */
  function mockGrant(scope: any, dateExpires = '2040-01-01T00:00:00.000000Z'): any {
    return { scope, dateExpires };
  }

  test('returns all for unscoped Messages.Read grant', () => {
    const grants = [mockGrant({ interface: 'Messages', method: 'Read' })];
    expect(deriveSyncScopeFromGrants(grants)).toBe('all');
  });

  test('returns module list for scoped Messages.Read grants', () => {
    const grants = [
      mockGrant({ interface: 'Messages', method: 'Read', module: 'https://modules.example/a' }),
      mockGrant({ interface: 'Messages', method: 'Read', module: 'https://modules.example/b' }),
    ];
    const result = deriveSyncScopeFromGrants(grants);
    expect(result).toEqual(['https://modules.example/a', 'https://modules.example/b']);
  });

  test('ignores narrow Messages.Read grants because module-root sync requires root coverage', () => {
    const grants = [
      mockGrant({ interface: 'Messages', method: 'Read', module: 'https://modules.example/a', modulePath: 'post' }),
      mockGrant({ interface: 'Messages', method: 'Read', module: 'https://modules.example/b', contextId: 'bafyroot/bafychild' }),
      mockGrant({ interface: 'Messages', method: 'Read', module: 'https://modules.example/c' }),
    ];
    expect(deriveSyncScopeFromGrants(grants)).toEqual(['https://modules.example/c']);
  });

  test('deduplicates module URIs', () => {
    const grants = [
      mockGrant({ interface: 'Messages', method: 'Read', module: 'https://modules.example/a' }),
      mockGrant({ interface: 'Messages', method: 'Read', module: 'https://modules.example/a' }),
    ];
    expect(deriveSyncScopeFromGrants(grants)).toEqual(['https://modules.example/a']);
  });

  test.each([
    ['non-Messages grants (Records.Write does not authorize sync)', [
      mockGrant({ interface: 'Records', method: 'Write', module: 'https://modules.example/chat' }),
      mockGrant({ interface: 'Modules', method: 'Query', module: 'https://modules.example/chat' }),
    ]],
    ['Messages grants with method !== Read', [
      mockGrant({ interface: 'Messages', method: 'Subscribe', module: 'https://modules.example/chat' }),
    ]],
    ['expired Messages.Read grants', [
      mockGrant({ interface: 'Messages', method: 'Read', module: 'https://modules.example/a' }, '2020-01-01T00:00:00.000000Z'),
    ]],
  ])('derives an empty scope from %s', (_name, grants) => {
    expect(deriveSyncScopeFromGrants(grants)).toEqual([]);
  });

  test('includes non-expired and excludes expired grants in the same set', () => {
    const grants = [
      mockGrant({ interface: 'Messages', method: 'Read', module: 'https://modules.example/expired' }, '2020-01-01T00:00:00.000000Z'),
      mockGrant({ interface: 'Messages', method: 'Read', module: 'https://modules.example/valid' }, '2040-01-01T00:00:00.000000Z'),
    ];
    expect(deriveSyncScopeFromGrants(grants)).toEqual(['https://modules.example/valid']);
  });

  test('returns empty array when no grants are provided', () => {
    expect(deriveSyncScopeFromGrants([])).toEqual([]);
  });

  test('excludes PermissionsModule.uri from collected modules', () => {
    const grants = [
      mockGrant({ interface: 'Messages', method: 'Read', module: 'https://identity.foundation/dwn/permissions' }),
    ];
    expect(deriveSyncScopeFromGrants(grants)).toEqual([]);
  });

  test('returns all when wildcard grant appears first among scoped grants', () => {
    const grants = [
      mockGrant({ interface: 'Messages', method: 'Read' }),
      mockGrant({ interface: 'Messages', method: 'Read', module: 'https://modules.example/chat' }),
      mockGrant({ interface: 'Messages', method: 'Read', module: 'https://modules.example/notes' }),
    ];
    expect(deriveSyncScopeFromGrants(grants)).toBe('all');
  });

  test('returns all when wildcard grant appears last among scoped grants', () => {
    const grants = [
      mockGrant({ interface: 'Messages', method: 'Read', module: 'https://modules.example/chat' }),
      mockGrant({ interface: 'Messages', method: 'Read', module: 'https://modules.example/notes' }),
      mockGrant({ interface: 'Messages', method: 'Read' }),
    ];
    expect(deriveSyncScopeFromGrants(grants)).toBe('all');
  });

  test('does not return all when the only wildcard grant is expired', () => {
    const grants = [
      mockGrant({ interface: 'Messages', method: 'Read' }, '2020-01-01T00:00:00.000000Z'),
    ];
    expect(deriveSyncScopeFromGrants(grants)).toEqual([]);
  });

  test('ignores unscoped Messages.Subscribe grants (not Messages.Read)', () => {
    const grants = [
      mockGrant({ interface: 'Messages', method: 'Subscribe' }),
    ];
    expect(deriveSyncScopeFromGrants(grants)).toEqual([]);
  });

  test('ignores scoped Messages.Subscribe grants (not Messages.Read)', () => {
    const grants = [
      mockGrant({ interface: 'Messages', method: 'Subscribe', module: 'https://modules.example/chat' }),
    ];
    expect(deriveSyncScopeFromGrants(grants)).toEqual([]);
  });

  test('ignores unscoped Messages.Sync-like method grants (only Read authorizes)', () => {
    const grants = [
      // `Sync` is not `Read` — must be ignored even unscoped.
      mockGrant({ interface: 'Messages', method: 'Sync' }),
    ];
    expect(deriveSyncScopeFromGrants(grants)).toEqual([]);
  });

  test('ignores scoped Messages.Sync-like method grants', () => {
    const grants = [
      mockGrant({ interface: 'Messages', method: 'Sync', module: 'https://modules.example/chat' }),
    ];
    expect(deriveSyncScopeFromGrants(grants)).toEqual([]);
  });

  test('ignores unscoped Modules.Query grants', () => {
    const grants = [
      mockGrant({ interface: 'Modules', method: 'Query' }),
    ];
    expect(deriveSyncScopeFromGrants(grants)).toEqual([]);
  });

  test('ignores unscoped Records.Read grants', () => {
    const grants = [
      mockGrant({ interface: 'Records', method: 'Read' }),
    ];
    expect(deriveSyncScopeFromGrants(grants)).toEqual([]);
  });
});

describe('deriveActiveSyncScope', () => {
  test('returns modules from active Messages.Read grants', async () => {
    const agent = createMockAgent({
      permissionsFetchGrants: async () => [
        buildGrantEntry('https://modules.example/a', 'g1'),
        buildGrantEntry('https://modules.example/b', 'g2'),
      ],
    });

    const result = await deriveActiveSyncScope(agent as any, 'did:delegate');
    expect(result).toEqual(['https://modules.example/a', 'https://modules.example/b']);
  });

  test('excludes revoked grants', async () => {
    let fetchParams: any;
    const agent = createMockAgent({
      permissionsFetchGrants: async (params: any) => {
        fetchParams = params;
        return [buildGrantEntry('https://modules.example/valid', 'g-valid')];
      },
    });

    const result = await deriveActiveSyncScope(agent as any, 'did:delegate');
    expect(result).toEqual(['https://modules.example/valid']);
    expect(fetchParams).toEqual({
      author       : 'did:delegate',
      target       : 'did:delegate',
      grantee      : 'did:delegate',
      checkRevoked : true,
      activeOnly   : true,
    });
  });

  test('does not issue an unscoped nested revocation query', async () => {
    const filters: any[] = [];
    const agent = createMockAgent({
      processDwnRequest: async (params: any) => {
        const filter = params?.messageParams?.filter;
        filters.push(filter);
        if (filter?.modulePath === PermissionsModule.revocationPath && filter.contextId === undefined) {
          return { reply: { status: { code: 400, detail: 'nested revocation queries require contextId' } } };
        }
        return { reply: { status: { code: 200, detail: 'OK' }, entries: [] } };
      },
      permissionsFetchGrants: async () => [buildGrantEntry('https://modules.example/a', 'g1')],
    });

    const result = await deriveActiveSyncScope(agent as any, 'did:delegate');
    expect(result).toEqual(['https://modules.example/a']);
    expect(filters.some(filter =>
      filter?.modulePath === PermissionsModule.revocationPath && filter.contextId === undefined
    )).toBe(false);
    expect(filters).toHaveLength(0);
  });

  test('throws when grant fetching fails', async () => {
    const agent = createMockAgent({
      permissionsFetchGrants: async () => { throw new Error('Internal Error'); },
    });

    await expect(deriveActiveSyncScope(agent as any, 'did:delegate')).rejects.toThrow('Internal Error');
  });

  test('throws when the grant query fails', async () => {
    const agent = createMockAgent({
      permissionsFetchGrants: async () => { throw new Error('Error'); },
    });

    await expect(deriveActiveSyncScope(agent as any, 'did:delegate')).rejects.toThrow('Error');
  });

  test('returns all for unscoped Messages.Read grant', async () => {
    const agent = createMockAgent({
      permissionsFetchGrants: async () => [buildUnscopedGrantEntry('g-unscoped')],
    });

    const result = await deriveActiveSyncScope(agent as any, 'did:delegate');
    expect(result).toBe('all');
  });

  test('excludes revoked wildcard grant', async () => {
    const agent = createMockAgent({
      permissionsFetchGrants: async () => [],
    });

    const result = await deriveActiveSyncScope(agent as any, 'did:delegate');
    expect(result).toEqual([]);
  });

  test('excludes expired wildcard grant', async () => {
    const agent = createMockAgent({
      permissionsFetchGrants: async () => [buildUnscopedGrantEntry('g-expired', 'Messages', 'Read', '2020-01-01T00:00:00.000000Z')],
    });

    const result = await deriveActiveSyncScope(agent as any, 'did:delegate');
    expect(result).toEqual([]);
  });

  test('wildcard wins when mixed with scoped grants', async () => {
    const agent = createMockAgent({
      permissionsFetchGrants: async () => [
        buildGrantEntry('https://modules.example/chat', 'g-scoped'),
        buildUnscopedGrantEntry('g-unscoped'),
      ],
    });

    const result = await deriveActiveSyncScope(agent as any, 'did:delegate');
    expect(result).toBe('all');
  });
});

describe('processConnectedGrants', () => {
  describe('grant rollback on delegate partition write failure', () => {
    test('rolls back succeeded grants when one delegate partition write fails', async () => {
      const deleteCalls: string[] = [];
      let callCount = 0;

      const agent = createMockAgent({
        processDwnRequest: async (params: any): Promise<any> => {
          if (params.messageType === 'RecordsWrite') {
            callCount++;
            // First grant succeeds, second fails.
            if (callCount === 2) {
              return { reply: { status: { code: 500, detail: 'Internal error' } } };
            }
            return { reply: { status: { code: 202, detail: 'Accepted' } } };
          }
          if (params.messageType === 'RecordsDelete') {
            deleteCalls.push(params.messageParams.recordId);
            return { reply: { status: { code: 202, detail: 'Accepted' } } };
          }
          return { reply: { status: { code: 202, detail: 'Accepted' } } };
        },
      });

      const grants = [
        buildGrantMessage('https://modules.a', 'grant-a'),
        buildGrantMessage('https://modules.b', 'grant-b'),
      ];

      await expect(
        processConnectedGrants({
          agent,
          connectedDid : 'did:dht:connected',
          delegateDid  : 'did:jwk:delegate',
          grants,
        })
      ).rejects.toThrow('Failed to store grant in delegate partition');

      // The first (succeeded) grant should have been rolled back.
      expect(deleteCalls).toContain('grant-a');
    });
  });
});

describe('importDelegateAndSetupSync', () => {
  describe('sync registration with zero granted modules', () => {
    test('removes sync when no modules are granted', async () => {
      const syncCalls: any[] = [];
      const unregisterCalls: string[] = [];

      const identity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate1' },
        metadata : { name: 'Default', tenant: 'did:dht:testagent', connectedDid: 'did:dht:connected1' },
      });

      const agent = createMockAgent({
        identityImport         : async () => identity,
        syncSetIdentityOptions : async (params) => { syncCalls.push(params); },
        syncRemoveIdentity     : async (did) => { unregisterCalls.push(did); },
        dwnProcessRawMessage   : async () => ({ status: { code: 202, detail: 'Accepted' } }),
      });

      // Empty grants → processConnectedGrants returns [] → unregister stale registration.
      const result = await importDelegateAndSetupSync({
        userAgent           : agent,
        delegatePortableDid : { uri: 'did:jwk:delegate1', document: {} as any, metadata: {} },
        connectedDid        : 'did:dht:connected1',
        delegateGrants      : [],
        flowName            : 'test',
      });

      expect(result).toBeDefined();
      expect(syncCalls).toHaveLength(0);
      expect(unregisterCalls).toHaveLength(1);
      expect(unregisterCalls[0]).toBe('did:dht:connected1');
    });

    test('rethrows I/O errors from removeIdentity', async () => {
      const identity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate1' },
        metadata : { name: 'Default', tenant: 'did:dht:testagent', connectedDid: 'did:dht:connected1' },
      });

      const agent = createMockAgent({
        identityImport       : async () => identity,
        syncRemoveIdentity   : async () => { throw new Error('LEVEL_IO_ERROR'); },
        dwnProcessRawMessage : async () => ({ status: { code: 202, detail: 'Accepted' } }),
      });

      await expect(
        importDelegateAndSetupSync({
          userAgent           : agent,
          delegatePortableDid : { uri: 'did:jwk:delegate1', document: {} as any, metadata: {} },
          connectedDid        : 'did:dht:connected1',
          delegateGrants      : [],
          flowName            : 'test',
        })
      ).rejects.toThrow('LEVEL_IO_ERROR');
    });

    test('registers with modules: all for unscoped grant', async () => {
      const syncCalls: any[] = [];

      const identity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate1' },
        metadata : { name: 'Default', tenant: 'did:dht:testagent', connectedDid: 'did:dht:connected1' },
      });

      const agent = createMockAgent({
        identityImport         : async () => identity,
        syncSetIdentityOptions : async (params) => { syncCalls.push(params); },
        dwnProcessRawMessage   : async () => ({ status: { code: 202, detail: 'Accepted' } }),
      });

      const grants = [buildUnscopedGrantMessage('grant-unrestricted')];

      const result = await importDelegateAndSetupSync({
        userAgent           : agent,
        delegatePortableDid : { uri: 'did:jwk:delegate1', document: {} as any, metadata: {} },
        connectedDid        : 'did:dht:connected1',
        delegateGrants      : grants,
        flowName            : 'test',
      });

      expect(result).toBeDefined();
      expect(syncCalls).toHaveLength(1);
      expect(syncCalls[0].options.modules).toBe('all');
    });

    test('does not treat unscoped non-Messages grant as all', async () => {
      const syncCalls: any[] = [];
      const unregisterCalls: string[] = [];

      const identity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate1' },
        metadata : { name: 'Default', tenant: 'did:dht:testagent', connectedDid: 'did:dht:connected1' },
      });

      const agent = createMockAgent({
        identityImport         : async () => identity,
        syncSetIdentityOptions : async (params) => { syncCalls.push(params); },
        syncRemoveIdentity     : async (did) => { unregisterCalls.push(did); },
        dwnProcessRawMessage   : async () => ({ status: { code: 202, detail: 'Accepted' } }),
      });

      // A Modules.Query grant has no module but is NOT a Messages grant.
      const grants = [buildUnscopedGrantMessage('grant-module-query', 'Modules', 'Query')];

      const result = await importDelegateAndSetupSync({
        userAgent           : agent,
        delegatePortableDid : { uri: 'did:jwk:delegate1', document: {} as any, metadata: {} },
        connectedDid        : 'did:dht:connected1',
        delegateGrants      : grants,
        flowName            : 'test',
      });

      expect(result).toBeDefined();
      // Should NOT register with 'all' — Modules.Query grant does not authorize sync.
      expect(syncCalls).toHaveLength(0);
      // Should trigger unregister since no sync-relevant modules were found.
      expect(unregisterCalls).toHaveLength(1);
    });

    test('registers sync when modules are granted', async () => {
      const syncCalls: any[] = [];

      const identity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate1' },
        metadata : { name: 'Default', tenant: 'did:dht:testagent', connectedDid: 'did:dht:connected1' },
      });

      const agent = createMockAgent({
        identityImport         : async () => identity,
        syncSetIdentityOptions : async (params) => { syncCalls.push(params); },
        dwnProcessRawMessage   : async () => ({ status: { code: 202, detail: 'Accepted' } }),
      });

      const grants = [buildGrantMessage('https://modules.example/chat', 'grant-chat')];

      const result = await importDelegateAndSetupSync({
        userAgent           : agent,
        delegatePortableDid : { uri: 'did:jwk:delegate1', document: {} as any, metadata: {} },
        connectedDid        : 'did:dht:connected1',
        delegateGrants      : grants,
        flowName            : 'test',
      });

      expect(result).toBeDefined();
      expect(syncCalls).toHaveLength(1);
      expect(syncCalls[0].options.modules).toContain('https://modules.example/chat');
    });

    test('rethrows errors from sync setIdentityOptions', async () => {
      const identity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate1' },
        metadata : { name: 'Default', tenant: 'did:dht:testagent', connectedDid: 'did:dht:connected1' },
      });

      const agent = createMockAgent({
        identityImport         : async () => identity,
        syncSetIdentityOptions : async () => { throw new Error('database unavailable'); },
        dwnProcessRawMessage   : async () => ({ status: { code: 202, detail: 'Accepted' } }),
      });

      const grants = [buildGrantMessage('https://modules.example/chat', 'grant-chat')];

      await expect(
        importDelegateAndSetupSync({
          userAgent           : agent,
          delegatePortableDid : { uri: 'did:jwk:delegate1', document: {} as any, metadata: {} },
          connectedDid        : 'did:dht:connected1',
          delegateGrants      : grants,
          flowName            : 'test',
        })
      ).rejects.toThrow('database unavailable');
    });

    test('registers with all when any grant is unscoped even with other scoped grants', async () => {
      const syncCalls: any[] = [];

      const identity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate1' },
        metadata : { name: 'Default', tenant: 'did:dht:testagent', connectedDid: 'did:dht:connected1' },
      });

      const agent = createMockAgent({
        identityImport         : async () => identity,
        syncSetIdentityOptions : async (params) => { syncCalls.push(params); },
        dwnProcessRawMessage   : async () => ({ status: { code: 202, detail: 'Accepted' } }),
      });

      const grants = [
        buildGrantMessage('https://modules.example/chat', 'grant-chat'),
        buildUnscopedGrantMessage('grant-unrestricted'),
        buildGrantMessage('https://modules.example/notes', 'grant-notes'),
      ];

      await importDelegateAndSetupSync({
        userAgent           : agent,
        delegatePortableDid : { uri: 'did:jwk:delegate1', document: {} as any, metadata: {} },
        connectedDid        : 'did:dht:connected1',
        delegateGrants      : grants,
        flowName            : 'test',
      });

      expect(syncCalls).toHaveLength(1);
      expect(syncCalls[0].options.modules).toBe('all');
    });

    test('rejects invalid Messages.Subscribe grants before changing sync registration', async () => {
      const syncCalls: any[] = [];
      const unregisterCalls: string[] = [];

      const identity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate1' },
        metadata : { name: 'Default', tenant: 'did:dht:testagent', connectedDid: 'did:dht:connected1' },
      });

      const agent = createMockAgent({
        identityImport         : async () => identity,
        syncSetIdentityOptions : async (params) => { syncCalls.push(params); },
        syncRemoveIdentity     : async (did) => { unregisterCalls.push(did); },
        dwnProcessRawMessage   : async () => ({ status: { code: 202, detail: 'Accepted' } }),
      });

      const grants = [buildUnscopedGrantMessage('grant-subscribe', 'Messages', 'Subscribe')];

      await expect(importDelegateAndSetupSync({
        userAgent           : agent,
        delegatePortableDid : { uri: 'did:jwk:delegate1', document: {} as any, metadata: {} },
        connectedDid        : 'did:dht:connected1',
        delegateGrants      : grants,
        flowName            : 'test',
      })).rejects.toThrow('SchemaValidatorFailure: /scope/method');

      expect(syncCalls).toHaveLength(0);
      expect(unregisterCalls).toHaveLength(0);
    });
  });
});

describe('registerSyncScopeForIdentity', () => {
  test('resolves an owner roots policy but leaves literal and delegated scopes exact', async () => {
    const syncCalls: any[] = [];
    const resolutions: any[] = [];
    const roots: [string, ...string[]] = ['https://example.com/consumer'];
    const closure: [string, ...string[]] = ['https://example.com/provider', roots[0]];
    const agent = createMockAgent({
      syncResolveOwnerModuleScope : async params => { resolutions.push(params); return closure; },
      syncSetIdentityOptions      : async params => { syncCalls.push(params); },
      permissionsFetchGrants      : async () => [buildGrantEntry('https://example.com/approved', 'grant-approved')],
    });
    await registerSyncScopeForIdentity({ userAgent: agent, connectedDid: 'did:example:owner', identitySyncModules: { roots } });
    expect(syncCalls.at(-1).options).toEqual({ modules: closure });
    expect(resolutions).toEqual([{ did: 'did:example:owner', roots }]);
    expect(roots).toEqual(['https://example.com/consumer']);

    await registerSyncScopeForIdentity({ userAgent: agent, connectedDid: 'did:example:owner', identitySyncModules: roots });
    expect(syncCalls.at(-1).options).toEqual({ modules: roots });
    await registerSyncScopeForIdentity({ userAgent: agent, connectedDid: 'did:example:owner', identitySyncModules: 'all' });
    expect(syncCalls.at(-1).options).toEqual({ modules: 'all' });
    await registerSyncScopeForIdentity({
      userAgent: agent, connectedDid: 'did:example:owner', delegateDid: 'did:example:delegate', identitySyncModules: { roots },
    });
    expect(syncCalls.at(-1).options).toEqual({ delegateDid: 'did:example:delegate', modules: ['https://example.com/approved'] });
    expect(resolutions).toHaveLength(1);
  });

  test('delegate with scoped grants: calls setIdentityOptions with the right modules', async () => {
    const syncCalls: any[] = [];
    const agent = createMockAgent({
      processDwnRequest: async (params: any) => {
        const filter = params?.messageParams?.filter;
        if (filter?.modulePath === 'grant') {
          return { reply: { status  : { code: 200, detail: 'OK' }, entries : [
            buildGrantMessage('https://modules.example/chat', 'g1'),
            buildGrantMessage('https://modules.example/notes', 'g2'),
          ] } };
        }
        return { reply: { status: { code: 200, detail: 'OK' }, entries: [] } };
      },
      syncSetIdentityOptions: async (params) => { syncCalls.push(params); },
    });

    await registerSyncScopeForIdentity({
      userAgent    : agent,
      connectedDid : 'did:dht:connected1',
      delegateDid  : 'did:jwk:delegate1',
    });

    expect(syncCalls).toHaveLength(1);
    expect(syncCalls[0].did).toBe('did:dht:connected1');
    expect(syncCalls[0].options.delegateDid).toBe('did:jwk:delegate1');
    expect(syncCalls[0].options.modules).toEqual(['https://modules.example/chat', 'https://modules.example/notes']);
  });

  test('delegate with unscoped Messages.Read grant: calls setIdentityOptions with modules: all', async () => {
    const syncCalls: any[] = [];
    const agent = createMockAgent({
      processDwnRequest: async (params: any) => {
        const filter = params?.messageParams?.filter;
        if (filter?.modulePath === 'grant') {
          return { reply: { status  : { code: 200, detail: 'OK' }, entries : [
            buildUnscopedGrantMessage('g-unscoped'),
          ] } };
        }
        return { reply: { status: { code: 200, detail: 'OK' }, entries: [] } };
      },
      syncSetIdentityOptions: async (params) => { syncCalls.push(params); },
    });

    await registerSyncScopeForIdentity({
      userAgent    : agent,
      connectedDid : 'did:dht:connected1',
      delegateDid  : 'did:jwk:delegate1',
    });

    expect(syncCalls).toHaveLength(1);
    expect(syncCalls[0].options.delegateDid).toBe('did:jwk:delegate1');
    expect(syncCalls[0].options.modules).toBe('all');
  });

  test('delegate with zero grants: calls removeIdentity', async () => {
    const unregisterCalls: string[] = [];
    const agent = createMockAgent({
      processDwnRequest: async (params: any) => {
        const filter = params?.messageParams?.filter;
        if (filter?.modulePath === 'grant') {
          return { reply: { status: { code: 200, detail: 'OK' }, entries: [] } };
        }
        return { reply: { status: { code: 200, detail: 'OK' }, entries: [] } };
      },
      syncRemoveIdentity: async (did: string) => { unregisterCalls.push(did); },
    });

    await registerSyncScopeForIdentity({
      userAgent    : agent,
      connectedDid : 'did:dht:connected1',
      delegateDid  : 'did:jwk:delegate1',
    });

    expect(unregisterCalls).toEqual(['did:dht:connected1']);
  });

  test('delegate with zero grants: rethrows removal errors', async () => {
    const agent = createMockAgent({
      processDwnRequest: async (params: any) => {
        const filter = params?.messageParams?.filter;
        if (filter?.modulePath === 'grant') {
          return { reply: { status: { code: 200, detail: 'OK' }, entries: [] } };
        }
        return { reply: { status: { code: 200, detail: 'OK' }, entries: [] } };
      },
      syncRemoveIdentity: async () => { throw new Error('LEVEL_IO_ERROR'); },
    });

    await expect(
      registerSyncScopeForIdentity({
        userAgent    : agent,
        connectedDid : 'did:dht:connected1',
        delegateDid  : 'did:jwk:delegate1',
      })
    ).rejects.toThrow('LEVEL_IO_ERROR');
  });

  test('delegate: rethrows errors from setIdentityOptions', async () => {
    const agent = createMockAgent({
      processDwnRequest: async (params: any) => {
        const filter = params?.messageParams?.filter;
        if (filter?.modulePath === 'grant') {
          return { reply: { status  : { code: 200, detail: 'OK' }, entries : [
            buildGrantMessage('https://modules.example/chat', 'g1'),
          ] } };
        }
        return { reply: { status: { code: 200, detail: 'OK' }, entries: [] } };
      },
      syncSetIdentityOptions: async () => { throw new Error('database unavailable'); },
    });

    await expect(
      registerSyncScopeForIdentity({
        userAgent    : agent,
        connectedDid : 'did:dht:connected1',
        delegateDid  : 'did:jwk:delegate1',
      })
    ).rejects.toThrow('database unavailable');
  });

  test('local with explicit modules: calls setIdentityOptions with that scope', async () => {
    const syncCalls: any[] = [];
    const agent = createMockAgent({
      syncSetIdentityOptions: async (params) => { syncCalls.push(params); },
    });

    await registerSyncScopeForIdentity({
      userAgent           : agent,
      connectedDid        : 'did:dht:connected1',
      identitySyncModules : ['https://modules.example/profile'],
    });

    expect(syncCalls).toHaveLength(1);
    expect(syncCalls[0].did).toBe('did:dht:connected1');
    expect(syncCalls[0].options.modules).toEqual(['https://modules.example/profile']);
    // Local session — delegateDid should not be present in the options payload.
    expect(syncCalls[0].options.delegateDid).toBeUndefined();
  });

  test('local without explicit modules: leaves sync registration to the application', async () => {
    const registerCalls: any[] = [];
    const unregisterCalls: string[] = [];
    const agent = createMockAgent({
      syncSetIdentityOptions : async (params) => { registerCalls.push(params); },
      syncRemoveIdentity     : async (did) => { unregisterCalls.push(did); },
    });

    await registerSyncScopeForIdentity({
      userAgent    : agent,
      connectedDid : 'did:dht:connected1',
    });

    expect(registerCalls).toHaveLength(0);
    expect(unregisterCalls).toHaveLength(0);
  });

  test('local: rethrows errors from setIdentityOptions', async () => {
    const agent = createMockAgent({
      syncSetIdentityOptions: async () => { throw new Error('database unavailable'); },
    });

    await expect(
      registerSyncScopeForIdentity({
        userAgent           : agent,
        connectedDid        : 'did:dht:connected1',
        identitySyncModules : ['https://modules.example/profile'],
      })
    ).rejects.toThrow('database unavailable');
  });

  test('uses ensureIdentityOptions instead of setIdentityOptions when skipIfUnchanged is true', async () => {
    const setCalls: any[] = [];
    const ensureCalls: any[] = [];
    const agent = createMockAgent({
      syncSetIdentityOptions    : async (params) => { setCalls.push(params); },
      syncEnsureIdentityOptions : async (params, options) => { ensureCalls.push({ params, options }); return false; },
    });

    const registered = await registerSyncScopeForIdentity({
      userAgent           : agent,
      connectedDid        : 'did:dht:connected1',
      identitySyncModules : ['https://modules.example/profile'],
      lifecycleOptions    : { timeout: 5_000 },
      skipIfUnchanged     : true,
    });

    expect(registered).toBe(true);
    expect(setCalls).toHaveLength(0);
    expect(ensureCalls).toHaveLength(1);
    expect(ensureCalls[0].params).toEqual({
      did     : 'did:dht:connected1',
      options : { modules: ['https://modules.example/profile'] },
    });
    expect(ensureCalls[0].options.timeout).toBeLessThanOrEqual(5_000);
  });
});

describe('finalizeDelegateSession', () => {
  test('returns the delegated session before initial sync catch-up finishes', async () => {
    const emitter = new AuthEventEmitter();
    const storage = new MemoryStorage();
    let finishCatchUp!: () => void;
    const catchUp = new Promise<void>((resolve) => { finishCatchUp = resolve; });
    const agent = createMockAgent({ syncStartSync: () => catchUp });
    const identity = createMockIdentity({
      did      : { uri: 'did:jwk:delegate2' },
      metadata : { name: 'Default', tenant: 'did:dht:testagent', connectedDid: 'did:dht:connected1' },
    });

    const session = await finalizeDelegateSession({
      userAgent    : agent,
      emitter,
      storage,
      identity     : identity as any,
      connectedDid : 'did:dht:connected1',
      delegateDid  : 'did:jwk:delegate2',
      sync         : 'live',
      signal       : new AbortController().signal,
    });

    expect(session.did).toBe('did:dht:connected1');
    finishCatchUp();
    await catchUp;
  });

  describe('stale state cleanup on reconnect', () => {
    test('replaces matching approval revocations with an empty approval', async () => {
      const emitter = new AuthEventEmitter();
      const storage = new MemoryStorage();
      const agent = createMockAgent();
      await setStoredSession(storage, 'did:dht:connected1', 'did:jwk:delegate2', [
        { grantId: 'old-grant', revocationGrantId: 'old-revocation' },
      ]);
      const identity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate2' },
        metadata : { name: 'Default', tenant: 'did:dht:testagent', connectedDid: 'did:dht:connected1' },
      });

      await finalizeDelegateSession({
        userAgent    : agent, emitter, storage, identity     : identity as any,
        connectedDid : 'did:dht:connected1', delegateDid  : 'did:jwk:delegate2', sync         : 'off',
        signal       : new AbortController().signal,
      });

      expect((await readPersistedSession(storage))?.revocations).toEqual([]);
      expect(await storage.get(STORAGE_KEYS.REVOCATION_RETRY_CONTEXT)).toBeNull();
    });

    test('persists session revocations when present on reconnect', async () => {
      const emitter = new AuthEventEmitter();
      const storage = new MemoryStorage();
      const agent = createMockAgent();
      const sessionRevocations = [
        { grantId: 'grant-1', revocationGrantId: 'revocation-1' },
      ];

      const identity = createMockIdentity({
        did      : { uri: 'did:jwk:delegate2' },
        metadata : { name: 'Default', tenant: 'did:dht:testagent', connectedDid: 'did:dht:connected1' },
      });

      await finalizeDelegateSession({
        userAgent    : agent,
        emitter,
        storage,
        identity     : identity as any,
        connectedDid : 'did:dht:connected1',
        delegateDid  : 'did:jwk:delegate2',
        sync         : '15s',
        signal       : new AbortController().signal,
        sessionRevocations,
      });

      expect((await readPersistedSession(storage))?.revocations).toEqual(sessionRevocations);
    });
  });

});
