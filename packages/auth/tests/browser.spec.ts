import { describe, expect, it } from 'bun:test';

import { PasswordProviderUnavailableError } from '../src/browser.js';
import type { PasswordProvider as BrowserPasswordProvider, PasswordContext } from '../src/browser.js';

type BrowserPasswordProviderNamespace = {
  chain(providers: BrowserPasswordProvider[]): BrowserPasswordProvider;
  fromCallback(callback: (context: PasswordContext) => Promise<string>): BrowserPasswordProvider;
  fromDevTty?: unknown;
  fromEnv?: unknown;
  fromTty?: unknown;
};

describe('@enbox/auth/browser', () => {
  async function getBrowserAuthExports(): Promise<Record<string, unknown>> {
    return import('../src/browser.js') as unknown as Record<string, unknown>;
  }

  it('should export the browser-safe auth surface', async () => {
    const mod = await getBrowserAuthExports();

    expect(mod.AuthManager).toBeDefined();
    expect(mod.AgentSession).toBeDefined();
    expect(mod.BrowserStorage).toBeDefined();
    expect(mod.LevelStorage).toBeUndefined();
    expect(mod.MemoryStorage).toBeDefined();
    expect(mod.PasswordProvider).toBeDefined();
    expect(mod.PasswordProviderUnavailableError).toBe(PasswordProviderUnavailableError);
    expect(mod.WalletConnect).toBeDefined();
    expect(mod.createDefaultStorage).toBeDefined();
    expect(mod.probeLocalDwn).toBeDefined();
    expect(mod.requestLocalDwnPairing).toBeDefined();
    expect(mod.discoverLocalDwnPairing).toBeUndefined();
    expect(mod.discoverLocalDwn).toBeUndefined();
    expect(mod.AuthEventEmitter).toBeUndefined();
    expect(mod.STORAGE_KEYS).toBeUndefined();
    expect(mod.retryOrphanedRevocations).toBeUndefined();
    expect(mod.normalizePermissionPolicy).toBeDefined();
    expect(mod.normalizeModuleRequests).toBeDefined();
    expect(mod.processConnectedGrants).toBeDefined();
  });

  it('should export only browser-safe password provider factories', async () => {
    const mod = await getBrowserAuthExports();
    const passwordProvider = mod.PasswordProvider as BrowserPasswordProviderNamespace;

    expect(typeof passwordProvider.fromCallback).toBe('function');
    expect(typeof passwordProvider.chain).toBe('function');
    expect(passwordProvider.fromEnv).toBeUndefined();
    expect(passwordProvider.fromTty).toBeUndefined();
    expect(passwordProvider.fromDevTty).toBeUndefined();
  });

  it('should support browser-safe password provider behavior', async () => {
    const mod = await getBrowserAuthExports();
    const passwordProvider = mod.PasswordProvider as BrowserPasswordProviderNamespace;
    const contexts: PasswordContext[] = [];
    const callbackProvider: BrowserPasswordProvider = passwordProvider.fromCallback(async (context) => {
      contexts.push(context);
      return 'browser-password';
    });

    await expect(callbackProvider.getPassword({ reason: 'create' })).resolves.toBe('browser-password');
    expect(contexts).toEqual([{ reason: 'create' }]);

    const chainedProvider = passwordProvider.chain([
      passwordProvider.fromCallback(async () => {
        throw new PasswordProviderUnavailableError('not available');
      }),
      passwordProvider.fromCallback(async () => 'fallback-password'),
    ]);

    await expect(chainedProvider.getPassword({ reason: 'unlock' })).resolves.toBe('fallback-password');
    expect(() => passwordProvider.chain([])).toThrow('at least one provider is required');
  });

  it('should return a browser-safe default storage adapter without LevelStorage', async () => {
    const mod = await getBrowserAuthExports();
    const createDefaultStorage = mod.createDefaultStorage as () => unknown;
    const MemoryStorage = mod.MemoryStorage as new () => unknown;

    const originalLocalStorage = globalThis.localStorage;
    try {
      Object.defineProperty(globalThis, 'localStorage', {
        value        : undefined,
        writable     : true,
        configurable : true,
      });

      expect(createDefaultStorage()).toBeInstanceOf(MemoryStorage);
    } finally {
      Object.defineProperty(globalThis, 'localStorage', {
        value        : originalLocalStorage,
        writable     : true,
        configurable : true,
      });
    }
  });
});
