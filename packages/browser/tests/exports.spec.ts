import { describe, expect, it } from 'bun:test';

import agentPackageJson from '../../agent/package.json' with { type: 'json' };
import apiPackageJson from '../../api/package.json' with { type: 'json' };
import authPackageJson from '../../auth/package.json' with { type: 'json' };
import browserPackageJson from '../package.json' with { type: 'json' };

type BrowserExportTarget = string | {
  default?: string;
  types?: string;
};

type BrowserExportPackageJson = {
  browser?: string;
  exports?: {
    '.'?: {
      browser?: BrowserExportTarget;
      import?: string;
      types?: string;
    };
  };
  scripts?: Record<string, string>;
};

function rootExport(packageJson: BrowserExportPackageJson): NonNullable<NonNullable<BrowserExportPackageJson['exports']>['.']> {
  const exportMap = packageJson.exports?.['.'];
  if (exportMap === undefined) {
    throw new Error('missing package root export');
  }
  return exportMap;
}

function rootBrowserTarget(packageJson: BrowserExportPackageJson): string | undefined {
  const browserTarget = rootExport(packageJson).browser;
  return typeof browserTarget === 'string' ? browserTarget : browserTarget?.default;
}

/**
 * Verify that @enbox/browser re-exports the expected symbols from
 * @enbox/api, @enbox/auth, and its own browser-specific modules.
 */
describe('@enbox/browser exports', () => {
  // Lazy-import to work in both node and browser vitest contexts.
  async function getBrowserExports(): Promise<Record<string, unknown>> {
    return import('../src/index.js') as unknown as Record<string, unknown>;
  }

  it('re-exports Enbox from @enbox/api', async () => {
    const mod = await getBrowserExports();
    expect(mod.Enbox).toBeDefined();
    expect(typeof mod.Enbox).toBe('function');
  });

  it('re-exports defineModule from @enbox/api', async () => {
    const mod = await getBrowserExports();
    expect(mod.defineModule).toBeDefined();
    expect(typeof mod.defineModule).toBe('function');
  });

  it('re-exports recordCodecs and ServiceConfigModule from @enbox/api', async () => {
    const [browser, api] = await Promise.all([
      getBrowserExports(),
      import('@enbox/api'),
    ]);
    expect(browser.recordCodecs).toBe(api.recordCodecs);
    expect(browser.ServiceConfigModule).toBe(api.ServiceConfigModule);
    expect(typeof (browser.recordCodecs as typeof api.recordCodecs).fileEnvelope).toBe('function');
  });

  it('re-exports the canonical Record class from @enbox/api', async () => {
    const [browser, api] = await Promise.all([
      getBrowserExports(),
      import('@enbox/api'),
    ]);
    expect(browser.Record).toBe(api.Record);
  });

  it('re-exports API error classes from @enbox/api', async () => {
    const [browser, api] = await Promise.all([
      getBrowserExports(),
      import('@enbox/api'),
    ]);
    expect(browser.ContextNotReadyError).toBe(api.ContextNotReadyError);
    expect(browser.ContextRetiredError).toBe(api.ContextRetiredError);
    expect(browser.DwnResponseError).toBe(api.DwnResponseError);
    expect(browser.RecordConflictError).toBe(api.RecordConflictError);
    expect(browser.RecordParentNotFoundError).toBe(api.RecordParentNotFoundError);
    expect(browser.RecordSquashBackstopError).toBe(api.RecordSquashBackstopError);
    expect(browser.RecordValidationError).toBe(api.RecordValidationError);
  });

  it('re-exports Time from @enbox/api', async () => {
    const [browser, api, dwnSdk] = await Promise.all([
      getBrowserExports(),
      import('@enbox/api'),
      import('@enbox/dwn-sdk-js'),
    ]);
    expect(browser.Time).toBe(dwnSdk.Time);
    expect(api.Time).toBe(dwnSdk.Time);
  });

  it('re-exports AuthManager from @enbox/auth', async () => {
    const mod = await getBrowserExports();
    expect(mod.AuthManager).toBeDefined();
    expect(typeof mod.AuthManager).toBe('function');
  });

  it('re-exports the canonical AgentSession class from @enbox/agent', async () => {
    const [mod, agent] = await Promise.all([getBrowserExports(), import('@enbox/agent')]);
    expect(mod.AgentSession).toBe(agent.AgentSession);
  });

  it('re-exports normalizeModuleRequests from @enbox/auth', async () => {
    const mod = await getBrowserExports();
    expect(mod.normalizeModuleRequests).toBeDefined();
    expect(typeof mod.normalizeModuleRequests).toBe('function');
  });

  it('exports BrowserConnectHandler', async () => {
    const mod = await getBrowserExports();
    expect(mod.BrowserConnectHandler).toBeDefined();
    expect(typeof mod.BrowserConnectHandler).toBe('function');
  });

  it('exports prepareBrowser', async () => {
    const mod = await getBrowserExports();
    expect(typeof mod.prepareBrowser).toBe('function');
  });

  it('exports public polyfill controls without leaking internal web-features helpers', async () => {
    const mod = await getBrowserExports();
    expect(typeof mod.activatePolyfills).toBe('function');
    expect(typeof mod.clearDrlCache).toBe('function');
    expect(typeof mod.deactivatePolyfills).toBe('function');

    for (const internalName of ['getDwnEndpoints', 'handleEvent', 'fetchResource', 'cacheResponse', 'parseDrlUrl'] as const) {
      expect(internalName in mod).toBe(false);
    }
  });

  it('re-exports wallet well-known discovery helpers from @enbox/connect', async () => {
    const [mod, connect] = await Promise.all([getBrowserExports(), import('@enbox/connect')]);
    expect(mod.WALLET_WELL_KNOWN_PATH).toBe(connect.WALLET_WELL_KNOWN_PATH);
    expect(mod.fetchWalletWellKnown).toBe(connect.fetchWalletWellKnown);
    expect(typeof mod.probeWalletWellKnown).toBe('function');
  });

  it('exports browser object URL resources', async () => {
    const mod = await getBrowserExports();
    expect(typeof mod.createBlobUrlPool).toBe('function');
    expect(typeof mod.createFileEnvelopeUrlStore).toBe('function');
  });

  it('exports the ordered default wallet catalog', async () => {
    const mod = await getBrowserExports();
    const wallets = mod.DEFAULT_WALLETS as Array<{ name: string; url: string; description?: string }>;
    expect(wallets).toEqual([
      {
        name        : 'Enbox',
        url         : 'https://enbox-wallet.pages.dev',
        description : 'Manage your digital identity and data',
      },
      {
        name        : 'Prism',
        url         : 'https://prism-wallet.pages.dev',
        description : 'A clear view into your digital identity',
      },
      {
        name        : 'Matcha',
        url         : 'https://matcha-wallet.pages.dev',
        description : 'A fresh approach to digital identity',
      },
      {
        name        : 'Sumi',
        url         : 'https://sumi-wallet.pages.dev',
        description : 'A refined home for your digital identity',
      },
      {
        name        : 'Taffy',
        url         : 'https://taffy-wallet.pages.dev',
        description : 'A playful take on your digital identity',
      },
      {
        name        : 'Astoria',
        url         : 'https://astoria-wallet.pages.dev',
        description : 'A grand home for your digital identity',
      },
      {
        name        : 'Quay',
        url         : 'https://quay-id.pages.dev',
        description : 'A safe harbor for your digital identity',
      },
      {
        name        : 'Quoin',
        url         : 'https://quoin-id.pages.dev',
        description : 'A cornerstone for your digital identity',
      },
    ]);
  });

  it('exports the popup connect flow and transports', async () => {
    const mod = await getBrowserExports();
    expect(typeof mod.connectViaPopup).toBe('function');
    expect(typeof mod.PopupClientTransport).toBe('function');
    expect(typeof mod.WalletPostMessageTransport).toBe('function');
    expect(typeof mod.PopupWindowClosedError).toBe('function');
  });

  it('re-exports the connect kernel provider surface for wallets', async () => {
    const mod = await getBrowserExports();
    expect(mod.CONNECT_DENIED_TOKEN).toBe('DENIED');
    for (const name of [
      'ConnectProvider',
      'createConnectVerificationHandshake',
      'postRelayHandshake',
      'buildRedirectReturnUri',
      'generateRedirectResponseSecret',
      'fetchConnectAppManifest',
      'isRedirectUriVerifiedInManifest',
      'assertValidRedirectUri',
    ] as const) {
      expect(typeof mod[name]).toBe('function');
    }
  });

  it('exports the same-device mobile redirect helpers', async () => {
    const mod = await getBrowserExports();
    for (const name of [
      'startRedirectConnect',
      'getPendingRedirectConnectType',
      'completeRedirectConnectFromWindow',
      'completeRedirectAuthenticationFromWindow',
    ] as const) {
      expect(typeof mod[name]).toBe('function');
    }
  });

  it('exports runConnectModal', async () => {
    const mod = await getBrowserExports();
    expect(mod.runConnectModal).toBeDefined();
    expect(typeof mod.runConnectModal).toBe('function');
  });

  it('exports WalletConnect from @enbox/auth', async () => {
    const mod = await getBrowserExports();
    expect(mod.WalletConnect).toBeDefined();
  });

  it('declares browser-conditioned root entrypoints for browser-facing packages', () => {
    for (const packageJson of [agentPackageJson, apiPackageJson, authPackageJson, browserPackageJson]) {
      expect(packageJson.browser).toBe('./dist/browser.mjs');
      expect(rootBrowserTarget(packageJson)).toBe('./dist/browser.mjs');
    }
    expect(rootExport(authPackageJson).browser).toEqual({
      types   : './dist/types/browser.d.ts',
      default : './dist/browser.mjs',
    });
  });

  it('builds @enbox/browser as a browser bundle', () => {
    expect(browserPackageJson.scripts?.['build:browser']).toContain('browser-bundle.js');
  });
});
