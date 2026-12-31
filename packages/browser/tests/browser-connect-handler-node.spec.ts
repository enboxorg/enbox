import type { ConnectModalOptions } from '../src/ui/connect-modal.js';
import type { ConnectResult } from '@enbox/connect';
import type {
  BrowserConnectHandler as BrowserConnectHandlerFactory,
  DEFAULT_WALLETS as DefaultWalletsType,
  DEV_WALLET as DevWalletType,
  isLocalDevOrigin as IsLocalDevOriginType,
} from '../src/browser-connect-handler.js';

import { afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test';

const recordConnectChoice = mock((): void => {});
const runConnectModal = mock(async (_options: ConnectModalOptions): Promise<ConnectResult | undefined> => undefined);
mock.module('../src/ui/connect-modal.js', () => ({ recordConnectChoice, runConnectModal }));
let BrowserConnectHandler: typeof BrowserConnectHandlerFactory;
let DEFAULT_WALLETS: typeof DefaultWalletsType;
let DEV_WALLET: typeof DevWalletType;
let isLocalDevOrigin: typeof IsLocalDevOriginType;

describe('BrowserConnectHandler request-time location', () => {
  let originalWindow: PropertyDescriptor | undefined;

  beforeAll(async (): Promise<void> => {
    ({ BrowserConnectHandler, DEFAULT_WALLETS, DEV_WALLET, isLocalDevOrigin } = await import('../src/browser-connect-handler.js'));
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

  it('should return false from isLocalDevOrigin when window is unavailable', (): void => {
    Reflect.deleteProperty(globalThis, 'window');

    expect(isLocalDevOrigin()).toBe(false);
  });

  it.each([
    { url: 'http://localhost:5173', includeDev: true },
    { url: 'http://127.0.0.1:3000', includeDev: true },
    { url: 'http://[::1]:5173', includeDev: true },
    { url: 'https://app.example.com', includeDev: false },
    { url: 'capacitor://localhost', includeDev: false },
    { url: 'http://localhost', includeDev: false },
  ])('should resolve default wallets for $url at request time', async ({ url, includeDev }): Promise<void> => {
    Object.defineProperty(globalThis, 'window', {
      configurable : true,
      value        : { location: new URL(url) },
    });

    await BrowserConnectHandler().requestAccess({ permissionRequests: [] });

    expect(runConnectModal).toHaveBeenCalledTimes(1);
    expect(runConnectModal.mock.calls[0][0].wallets).toEqual(
      includeDev ? [DEV_WALLET, ...DEFAULT_WALLETS] : DEFAULT_WALLETS,
    );
  });
});
