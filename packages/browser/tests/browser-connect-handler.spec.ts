import type { BrowserConnectHandlerOptions } from '../src/browser-connect-handler.js';
import type { PortableDid } from '@enbox/dids';
import type { ConnectPermissionRequest, ConnectResult } from '@enbox/connect';

import { vi } from 'vitest';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';

import { runConnectModal } from '../src/ui/connect-modal.js';
import {
  BrowserConnectHandler,
  DEFAULT_WALLETS,
  DEV_WALLET,
  isLocalDevOrigin,
} from '../src/browser-connect-handler.js';
import {
  completeRedirectConnectFromWindowWithMeta,
  getPendingRedirectConnectType,
} from '../src/redirect-connect.js';
import { DwnInterfaceName, DwnMethodName } from '@enbox/dwn-sdk-js';

vi.mock('../src/ui/connect-modal.js', { spy: true });
vi.mock('../src/redirect-connect.js', { spy: true });

describe('BrowserConnectHandler', () => {
  beforeEach((): void => {
    vi.mocked(runConnectModal).mockReset().mockResolvedValue(undefined);
    vi.mocked(getPendingRedirectConnectType).mockReset();
    vi.mocked(completeRedirectConnectFromWindowWithMeta).mockReset();
  });

  afterEach((): void => {
    vi.restoreAllMocks();
  });

  it.each([
    { name: 'default', appIcon: undefined, expected: '/favicon.ico' },
    { name: 'relative', appIcon: 'icons/app.svg', expected: '/icons/app.svg' },
    { name: 'absolute', appIcon: 'https://cdn.example/app.svg', expected: 'https://cdn.example/app.svg' },
  ])('resolves the $name icon against the page origin', async ({ appIcon, expected }): Promise<void> => {
    const handler = BrowserConnectHandler(appIcon === undefined ? {} : { appIcon });
    await handler.requestAccess({ permissionRequests: [] });

    const expectedIcon = expected.startsWith('/') ? `${window.location.origin}${expected}` : expected;
    expect(runConnectModal).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runConnectModal).mock.calls[0][0].appIcon).toBe(expectedIcon);
  });

  it('opens the modal synchronously with configured metadata and requested permissions', async (): Promise<void> => {
    const options: BrowserConnectHandlerOptions = {
      appName          : 'My Dapp',
      appIcon          : '/original.svg',
      applicationId    : 'my-dapp',
      wallets          : [{ name: 'Wallet', url: 'https://wallet.example' }],
      walletUrl        : 'https://wallet.example',
      preferredMethod  : 'browser',
      rememberChoice   : false,
      connectServerUrl : 'https://relay.example',
      relayWalletPath  : '/connect/app',
      timeout          : 60_000,
      theme            : { appearance: 'dark' },
    };
    const permissionRequests: ConnectPermissionRequest[] = [{
      moduleDefinition : { module: 'https://app.example/notes', published: false, types: {}, structure: {} },
      permissionScopes : [{ module: 'https://app.example/notes', interface: DwnInterfaceName.Records, method: DwnMethodName.Read }],
    }];
    const delegatePortableDid: PortableDid = {
      uri      : 'did:example:delegate',
      document : { id: 'did:example:delegate' },
      metadata : {},
    };
    const result: ConnectResult = {
      connectedDid       : 'did:example:owner',
      delegatePortableDid,
      delegateGrants     : [],
      sessionRevocations : [],
    };
    vi.mocked(runConnectModal).mockResolvedValue(result);
    const handler = BrowserConnectHandler(options);
    expect(runConnectModal).not.toHaveBeenCalled();

    const pending = handler.requestAccess({
      permissionRequests,
      delegatePortableDid,
      requestType         : 'refresh',
      expectedProviderDid : 'did:example:owner',
    });
    expect(runConnectModal).toHaveBeenCalledTimes(1);
    expect(runConnectModal).toHaveBeenCalledWith({
      ...options,
      appIcon             : `${window.location.origin}/original.svg`,
      permissionRequests,
      delegatePortableDid,
      mode                : 'refresh',
      expectedProviderDid : 'did:example:owner',
    });
    expect(await pending).toBe(result);
  });

  it('defers malformed icon rejection until the request and never opens the modal', async (): Promise<void> => {
    const options = { appIcon: 'http://[' };
    const handler = BrowserConnectHandler(options);

    await expect(handler.requestAccess({ permissionRequests: [] })).rejects.toBeInstanceOf(TypeError);
    expect(runConnectModal).not.toHaveBeenCalled();
  });

  it('validates redirectUri eagerly when creating BrowserConnectHandler', (): void => {
    expect(() => BrowserConnectHandler({ redirectUri: 'http://evil.example/callback' })).toThrow('reply.redirectUri');
    expect(() => BrowserConnectHandler({ redirectUri: 'https://app.example/callback?q=1' })).toThrow('reply.redirectUri');
  });

  it('automatically completes a pending redirect return without mounting the modal and remembers the chosen wallet', async (): Promise<void> => {
    const walletUrl = 'https://wallet-one.example.com';
    const expectedResult: ConnectResult = {
      connectedDid        : 'did:example:owner',
      delegatePortableDid : { uri: 'did:example:delegate', document: { id: 'did:example:delegate' }, metadata: {} },
      delegateGrants      : [],
      sessionRevocations  : [],
    };
    vi.mocked(getPendingRedirectConnectType).mockReturnValue('connect');
    vi.mocked(completeRedirectConnectFromWindowWithMeta).mockResolvedValue({ result: expectedResult, walletUrl });

    try {
      localStorage.removeItem('enbox:connect:lastChoice');
      localStorage.removeItem('enbox:connect:sessionChoices');

      const handler = BrowserConnectHandler({ redirectUri: 'https://app.example/callback', timeout: 45_000 });
      const result = await handler.requestAccess({ permissionRequests: [], expectedProviderDid: 'did:example:owner' });

      expect(runConnectModal).not.toHaveBeenCalled();
      expect(completeRedirectConnectFromWindowWithMeta).toHaveBeenCalledWith({
        localDelegatePortableDid : undefined,
        expectedProviderDid      : 'did:example:owner',
        timeoutMs                : 45_000,
      });
      expect(result).toBe(expectedResult);
      expect(JSON.parse(localStorage.getItem('enbox:connect:lastChoice') ?? 'null')).toEqual({
        method: 'redirect',
        walletUrl,
      });
    } finally {
      localStorage.removeItem('enbox:connect:lastChoice');
      localStorage.removeItem('enbox:connect:sessionChoices');
    }
  });

  it('handles denied redirect returns, mismatched flow types, and rememberChoice=false cleanly', async (): Promise<void> => {
    const walletUrl = 'https://wallet-one.example.com';
    const expectedResult: ConnectResult = {
      connectedDid        : 'did:example:owner',
      delegatePortableDid : { uri: 'did:example:delegate', document: { id: 'did:example:delegate' }, metadata: {} },
      delegateGrants      : [],
      sessionRevocations  : [],
    };

    try {
      localStorage.removeItem('enbox:connect:lastChoice');
      localStorage.removeItem('enbox:connect:sessionChoices');

      // 1. Denied redirect return returns undefined without reopening the modal or persisting choice.
      vi.mocked(getPendingRedirectConnectType).mockReturnValue('connect');
      vi.mocked(completeRedirectConnectFromWindowWithMeta).mockResolvedValue({ result: undefined, walletUrl });
      const handler = BrowserConnectHandler({ redirectUri: 'https://app.example/callback' });
      await expect(handler.requestAccess({ permissionRequests: [] })).resolves.toBeUndefined();
      expect(runConnectModal).not.toHaveBeenCalled();
      expect(localStorage.getItem('enbox:connect:lastChoice')).toBeNull();

      // 2. Mismatched pending flow type ('refresh' pending while calling 'connect') falls through to the modal.
      vi.mocked(completeRedirectConnectFromWindowWithMeta).mockClear();
      vi.mocked(getPendingRedirectConnectType).mockReturnValue('refresh');
      vi.mocked(runConnectModal).mockResolvedValueOnce(undefined);
      await expect(handler.requestAccess({ permissionRequests: [] })).resolves.toBeUndefined();
      expect(completeRedirectConnectFromWindowWithMeta).not.toHaveBeenCalled();
      expect(runConnectModal).toHaveBeenCalledOnce();

      // 3. rememberChoice: false skips persisting lastChoice / sessionChoices on redirect completion.
      vi.mocked(runConnectModal).mockClear();
      vi.mocked(getPendingRedirectConnectType).mockReturnValue('connect');
      vi.mocked(completeRedirectConnectFromWindowWithMeta).mockResolvedValue({ result: expectedResult, walletUrl });
      const nonRemembering = BrowserConnectHandler({ redirectUri: 'https://app.example/callback', rememberChoice: false });
      await expect(nonRemembering.requestAccess({ permissionRequests: [] })).resolves.toBe(expectedResult);
      expect(runConnectModal).not.toHaveBeenCalled();
      expect(localStorage.getItem('enbox:connect:lastChoice')).toBeNull();
      expect(localStorage.getItem('enbox:connect:sessionChoices')).toBeNull();
    } finally {
      localStorage.removeItem('enbox:connect:lastChoice');
      localStorage.removeItem('enbox:connect:sessionChoices');
    }
  });

  it.each([
    { label: 'http://localhost:5173', location: new URL('http://localhost:5173'), expected: true },
    { label: 'https://localhost:8443', location: new URL('https://localhost:8443'), expected: true },
    { label: 'http://127.0.0.1:3000', location: new URL('http://127.0.0.1:3000'), expected: true },
    { label: 'https://127.0.0.1:8443', location: new URL('https://127.0.0.1:8443'), expected: true },
    { label: 'http://[::1]:5173', location: new URL('http://[::1]:5173'), expected: true },
    { label: 'https://app.example.com', location: new URL('https://app.example.com'), expected: false },
    { label: 'capacitor://localhost', location: { protocol: 'capacitor:', hostname: 'localhost', port: '' }, expected: false },
    { label: 'capacitor://localhost:8080', location: { protocol: 'capacitor:', hostname: 'localhost', port: '8080' }, expected: false },
    { label: 'portless http://localhost', location: new URL('http://localhost'), expected: false },
    { label: 'portless https://localhost', location: new URL('https://localhost'), expected: false },
    { label: 'portless http://127.0.0.1', location: new URL('http://127.0.0.1'), expected: false },
    { label: 'portless http://[::1]', location: new URL('http://[::1]'), expected: false },
    { label: 'http://localhost.example.com:5173', location: new URL('http://localhost.example.com:5173'), expected: false },
    { label: 'file:///opt/app/index.html', location: new URL('file:///opt/app/index.html'), expected: false },
  ])('classifies $label local-dev origin as $expected', ({ location, expected }): void => {
    expect(isLocalDevOrigin(location)).toBe(expected);
  });

  it('prepends DEV_WALLET on explicit-port local dev origins only when both walletUrl and wallets are omitted', async (): Promise<void> => {
    expect(isLocalDevOrigin(window.location)).toBe(true);

    await BrowserConnectHandler().requestAccess({ permissionRequests: [] });
    expect(vi.mocked(runConnectModal).mock.calls[0][0].wallets).toEqual([DEV_WALLET, ...DEFAULT_WALLETS]);

    vi.mocked(runConnectModal).mockClear();
    await BrowserConnectHandler({ walletUrl: 'https://wallet.example' }).requestAccess({ permissionRequests: [] });
    expect(vi.mocked(runConnectModal).mock.calls[0][0].wallets).toEqual(DEFAULT_WALLETS);

    vi.mocked(runConnectModal).mockClear();
    const customWallets = [{ name: 'Custom', url: 'https://custom.example' }];
    await BrowserConnectHandler({ wallets: customWallets }).requestAccess({ permissionRequests: [] });
    expect(vi.mocked(runConnectModal).mock.calls[0][0].wallets).toEqual(customWallets);
  });
});
