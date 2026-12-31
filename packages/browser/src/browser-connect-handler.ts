/**
 * Browser connect handler for `@enbox/auth`.
 *
 * Implements the {@link ConnectHandler} interface using the browser connect
 * modal (cross-device SAS relay, same-device mobile redirect, and in-browser
 * popup + postMessage).
 *
 * @module
 */

import type { PortableDid } from '@enbox/dids';
import type { ConnectHandler, ConnectResult } from '@enbox/auth';
import type { ConnectPermissionRequest, ConnectRequestType } from '@enbox/connect';

import { assertValidRedirectUri } from '@enbox/connect';

import {
  completeRedirectConnectFromWindowWithMeta,
  getPendingRedirectConnectType,
} from './redirect-connect.js';
import { recordConnectChoice, runConnectModal } from './ui/connect-modal.js';

import type { ConnectMethod, ConnectModalTheme } from './ui/connect-modal.js';

/** A wallet entry shown in the wallet selector modal. */
export interface WalletOption {
  /** Display name (e.g. "Enbox"). */
  name: string;

  /** Base URL of the wallet app (e.g. "https://wallet.enbox.id"). */
  url: string;

  /** Optional icon URL. If omitted, the wallet's favicon is used. */
  icon?: string;

  /** Short description shown below the wallet name in the selector. */
  description?: string;
}

/** Development wallet backed by the free dev DWN (no invite needed). */
export const DEV_WALLET: WalletOption = {
  name        : 'Enbox Dev',
  url         : 'https://dev-wallet.enbox.id',
  description : 'Development wallet backed by the free dev DWN (no invite needed)',
};

/** Default production wallets shown in the selector when no overrides are provided. */
export const DEFAULT_WALLETS: WalletOption[] = [
  {
    name        : 'Enbox',
    url         : 'https://wallet.enbox.id',
    description : 'Manage your digital identity and data',
  },
];

const LOCAL_DEV_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Returns `true` when `location` is an explicit-port HTTP(S) loopback origin
 * (e.g. `http://localhost:5173`, `http://127.0.0.1:3000`, `http://[::1]:5173`).
 *
 * Non-HTTP(S) webview origins such as `capacitor://localhost` and portless
 * `http://localhost` return `false` so native apps stay production-only.
 */
export function isLocalDevOrigin(
  location?: { readonly protocol: string; readonly hostname: string; readonly port: string },
): boolean {
  const target = location ?? (typeof window !== 'undefined' ? window.location : undefined);
  if (target === undefined) {
    return false;
  }

  return (target.protocol === 'http:' || target.protocol === 'https:')
    && LOCAL_DEV_HOSTNAMES.has(target.hostname)
    && target.port !== '';
}

/** Options for creating a BrowserConnectHandler. */
export interface BrowserConnectHandlerOptions {
  /**
   * Known wallets shown in the wallet selector modal.
   * When both `wallets` and `walletUrl` are omitted, defaults to
   * `[DEV_WALLET, ...DEFAULT_WALLETS]` on explicit-port loopback origins
   * ({@link isLocalDevOrigin}) and {@link DEFAULT_WALLETS} everywhere else.
   */
  wallets?: WalletOption[];

  /**
   * Explicit wallet URL. If provided, the wallet selector is skipped
   * and this URL is used directly.
   */
  walletUrl?: string;

  /**
   * Timeout in milliseconds for the connect handshake (popup, relay, or
   * redirect token exchange).
   * @default 300_000 (5 minutes)
   */
  timeout?: number;

  /**
   * Display name of the requesting application.
   * Shown in the wallet's permission consent screen.
   */
  appName?: string;

  /**
   * Icon URL of the requesting application, resolved against the page origin
   * when access is requested. Documents with an opaque origin use their URL
   * as the base. Shown in the wallet's consent screen.
   * Defaults to `/favicon.ico` if omitted.
   */
  appIcon?: string;

  /**
   * Stable application identifier hint available to the wallet during approval.
   * Defaults to the browser's canonical origin.
   */
  applicationId?: string;

  /**
   * Preferred connect method on open: `'phone'` (QR / deep link via the
   * relay), `'browser'` (wallet popup on this device), or `'redirect'`
   * (same-tab mobile redirect when `redirectUri` is configured). Overrides the
   * remembered choice.
   * @default 'phone' (desktop) or 'redirect' / 'browser' (mobile)
   */
  preferredMethod?: ConnectMethod;

  /**
   * Remember the successful method + wallet in localStorage. Refreshes reuse
   * the route saved for their delegate DID; new connections use the latest
   * successful route as a convenience.
   * @default true
   */
  rememberChoice?: boolean;

  /**
   * Relay base URL override for the phone path. When omitted, each wallet's
   * `connectServerUrl` is discovered from its `/.well-known/enbox-connect`
   * document.
   */
  connectServerUrl?: string;

  /**
   * Path appended to the wallet origin to form the phone path's QR /
   * deep-link target.
   * @default '/connect/app'
   */
  relayWalletPath?: string;

  /**
   * Optional exact return URL (HTTPS or localhost, no query string or fragment)
   * enabling the same-device mobile redirect flow (`reply.mode = 'redirect'`).
   *
   * When set on a mobile browser (excluding iOS standalone PWAs), the connect
   * modal defaults to a one-tap same-tab redirect to the wallet and returns to
   * this URL with `#enbox_state=...&enbox_key=...`. On return, check
   * {@link getPendingRedirectConnectType} and invoke `auth.connect()` (or
   * `auth.restoreSession()` + `auth.refresh()` for `'refresh'`): this handler
   * automatically completes the pending redirect without reopening the modal
   * and records the chosen wallet.
   */
  redirectUri?: string;

  /**
   * Color scheme for the connect modal. By default it follows the
   * visitor's system light/dark appearance; apps can force an appearance
   * and/or override palette tokens (accent, surfaces, text) per scheme to
   * match their brand.
   */
  theme?: ConnectModalTheme;
}

/**
 * Create a browser-native connect handler over the connect modal.
 *
 * The modal owns the whole session on one surface: on desktop the phone path
 * (QR / deep link over the relay with pre-approval SAS symbol verification) is
 * the default; on mobile browsers (outside iOS standalone PWAs) the modal
 * defaults to same-tab redirect when `redirectUri` is configured, or the
 * in-browser popup path otherwise. The wallet catalog plus custom-URL entry
 * live in a disclosure. It resolves with the delegate credentials on success
 * and `undefined` when the user denies.
 *
 * @example
 * ```ts
 * import { AuthManager, BrowserConnectHandler, prepareBrowser } from '@enbox/browser';
 *
 * // /sw.js is the app's bundled service worker and calls activatePolyfills().
 * await prepareBrowser('/sw.js', { registrationOptions: { type: 'module' } });
 * const auth = await AuthManager.create({
 *   connectHandler: BrowserConnectHandler({
 *     appName: 'My Dapp',
 *   }),
 * });
 *
 * // In the Connect button's click handler:
 * const session = await auth.connect({ modules: [NotesModule] });
 * ```
 */
export function BrowserConnectHandler(
  options: BrowserConnectHandlerOptions = {},
): ConnectHandler {
  const {
    wallets,
    walletUrl,
    timeout,
    appName,
    appIcon,
    applicationId,
    preferredMethod,
    rememberChoice,
    connectServerUrl,
    relayWalletPath,
    redirectUri,
    theme,
  } = options;

  if (redirectUri !== undefined) {
    assertValidRedirectUri(redirectUri, 'invalid BrowserConnectHandler options');
  }

  return {
    async requestAccess(params: {
      permissionRequests: ConnectPermissionRequest[];
      delegatePortableDid?: PortableDid;
      requestType?: Exclude<ConnectRequestType, 'authenticate'>;
      expectedProviderDid?: string;
    }): Promise<ConnectResult | undefined> {
      // Automatically complete a matching same-tab redirect return without
      // reopening the connect modal, committing the result through AuthManager.
      const expectedType = params.requestType ?? 'connect';
      if (getPendingRedirectConnectType() === expectedType) {
        const completed = await completeRedirectConnectFromWindowWithMeta({
          localDelegatePortableDid : params.delegatePortableDid,
          expectedProviderDid      : params.expectedProviderDid,
          timeoutMs                : timeout,
        });
        if (completed !== undefined) {
          if (completed.result !== undefined && rememberChoice !== false && completed.walletUrl !== undefined) {
            recordConnectChoice(undefined, {
              delegateDid : completed.result.delegatePortableDid.uri,
              providerDid : completed.result.connectedDid,
              method      : 'redirect',
              walletUrl   : completed.walletUrl,
            });
          }
          return completed.result;
        }
      }

      const resolvedWallets = wallets ?? (
        walletUrl === undefined && isLocalDevOrigin()
          ? [DEV_WALLET, ...DEFAULT_WALLETS]
          : DEFAULT_WALLETS
      );
      const appIconBase = window.location.origin === 'null' ? window.location.href : window.location.origin;
      return runConnectModal({
        wallets             : resolvedWallets,
        walletUrl,
        preferredMethod,
        rememberChoice,
        appName,
        appIcon             : new URL(appIcon ?? '/favicon.ico', appIconBase).href,
        applicationId,
        connectServerUrl,
        relayWalletPath,
        redirectUri,
        timeout,
        theme,
        mode                : params.requestType,
        delegatePortableDid : params.delegatePortableDid,
        expectedProviderDid : params.expectedProviderDid,
        permissionRequests  : params.permissionRequests,
      });
    },
  };
}
