import type { ConnectModalOptions } from '../src/ui/connect-modal.js';
import type { ConnectResult } from '@enbox/connect';
import type {
  BrowserConnectHandler as BrowserConnectHandlerFactory,
  DEFAULT_WALLETS as DefaultWalletsType,
  DEV_WALLET as DevWalletType,
} from '../src/browser-connect-handler.js';

import { afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';

const recordConnectChoice = mock((): void => {});
const runConnectModal = mock(async (_options: ConnectModalOptions): Promise<ConnectResult | undefined> => undefined);
mock.module('../src/ui/connect-modal.js', () => ({ recordConnectChoice, runConnectModal }));
let BrowserConnectHandler: typeof BrowserConnectHandlerFactory;
let DEFAULT_WALLETS: typeof DefaultWalletsType;
let DEV_WALLET: typeof DevWalletType;

describe('BrowserConnectHandler request-time location', () => {
  let originalWindow: PropertyDescriptor | undefined;

  beforeAll(async (): Promise<void> => {
    ({ BrowserConnectHandler, DEFAULT_WALLETS, DEV_WALLET } = await import('../src/browser-connect-handler.js'));
  });

  beforeEach((): void => {
    originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    runConnectModal.mockClear();
  });

  afterEach((): void => {
    if (originalWindow === undefined) {
      Reflect.deleteProperty(globalThis, 'window');
    } else {
      Object.defineProperty(globalThis, 'window', originalWindow);
    }
  });

  it('should create a handler before browser globals exist', (): void => {
    Reflect.deleteProperty(globalThis, 'window');

    expect(() => BrowserConnectHandler({ appIcon: '/icons/app.svg' })).not.toThrow();
    expect(runConnectModal).not.toHaveBeenCalled();
  });

  it('should resolve relative icons against an opaque document URL', async (): Promise<void> => {
    Object.defineProperty(globalThis, 'window', {
      configurable : true,
      value        : { location: { origin: 'null', href: 'file:///opt/native-app/index.html' } },
    });
    const handler = BrowserConnectHandler({ appIcon: 'icons/app.svg' });

    await handler.requestAccess({ permissionRequests: [] });

    expect(runConnectModal).toHaveBeenCalledTimes(1);
    expect(runConnectModal.mock.calls[0][0].appIcon).toBe('file:///opt/native-app/icons/app.svg');
    expect(runConnectModal.mock.calls[0][0].wallets).toEqual(DEFAULT_WALLETS);
  });

  it.each([
    'http://localhost:5173',
    'http://127.0.0.1:3000',
    'http://[::1]:5173',
    'https://app.example.com',
    'capacitor://localhost',
    'http://localhost',
  ])('should default to DEV_WALLET on %s', async (url): Promise<void> => {
    Object.defineProperty(globalThis, 'window', {
      configurable : true,
      value        : { location: new URL(url) },
    });

    await BrowserConnectHandler().requestAccess({ permissionRequests: [] });

    expect(runConnectModal).toHaveBeenCalledTimes(1);
    expect(runConnectModal.mock.calls[0][0].wallets).toEqual([DEV_WALLET]);
    expect(runConnectModal.mock.calls[0][0].wallets).toEqual(DEFAULT_WALLETS);
    expect(runConnectModal.mock.calls[0][0].walletUrl).toBeUndefined();
  });

  it('should preserve explicit walletUrl and wallets overrides on deployed origins', async (): Promise<void> => {
    Object.defineProperty(globalThis, 'window', {
      configurable : true,
      value        : { location: new URL('https://app.example.com') },
    });

    await BrowserConnectHandler({ walletUrl: 'https://wallet.example' }).requestAccess({ permissionRequests: [] });
    expect(runConnectModal.mock.calls[0][0].walletUrl).toBe('https://wallet.example');
    expect(runConnectModal.mock.calls[0][0].wallets).toEqual(DEFAULT_WALLETS);

    runConnectModal.mockClear();
    const customWallets = [{ name: 'Custom', url: 'https://custom.example' }];
    await BrowserConnectHandler({ wallets: customWallets }).requestAccess({ permissionRequests: [] });
    expect(runConnectModal.mock.calls[0][0].wallets).toEqual(customWallets);
  });
});
