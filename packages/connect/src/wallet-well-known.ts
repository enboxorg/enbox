/**
 * Wallet discovery via the `/.well-known/enbox-connect` document.
 *
 * Fetches `{origin}/.well-known/enbox-connect` and validates that its
 * `connectServerUrl` is a well-formed `http:` or `https:` URL.
 *
 * @module
 */

import type { FetchFn } from './relay-transport.js';

import { isHttpUrl, isPlainObject } from '@enbox/common';

import { defaultFetch } from './relay-transport.js';

/** Path of the wallet's connect discovery document, relative to its origin. */
export const WALLET_WELL_KNOWN_PATH = '/.well-known/enbox-connect';

/** Default timeout applied to the well-known discovery fetch. */
const DEFAULT_WELL_KNOWN_FETCH_TIMEOUT_MS = 6_000;

/** The wallet's `/.well-known/enbox-connect` discovery document. */
export interface WalletWellKnownDocument {
  /** Base URL of the relay that brokers this wallet's remote connects. */
  connectServerUrl: string;
}

/** Options for {@link fetchWalletWellKnown}. */
export interface FetchWalletWellKnownOptions {
  /** Custom `fetch` implementation. Defaults to `globalThis.fetch`. */
  fetchFn?: FetchFn;

  /** Request timeout in milliseconds. Defaults to `6_000`. */
  timeoutMs?: number;

  /**
   * Optional callback invoked with the well-known URL when the document was
   * reachable and named a `connectServerUrl` string that failed HTTP(S) URL
   * validation.
   */
  onInvalidConnectServerUrl?: (url: string) => void;
}

/**
 * Fetch a wallet's `/.well-known/enbox-connect` discovery document.
 *
 * Resolves the parsed document when the origin is an `http:` or `https:` URL,
 * the document is reachable, and its `connectServerUrl` parses as an `http:`
 * or `https:` URL. Resolves `undefined` for invalid origins, unreachable
 * origins, non-2xx responses, CORS failures, non-HTTP(S) relay URLs, and
 * malformed documents.
 */
export async function fetchWalletWellKnown(
  origin: string,
  options: FetchWalletWellKnownOptions = {},
): Promise<WalletWellKnownDocument | undefined> {
  if (!isHttpUrl(origin)) {
    return undefined;
  }

  const wellKnownUrl = new URL(WALLET_WELL_KNOWN_PATH, origin).toString();
  const doFetch = options.fetchFn ?? defaultFetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_WELL_KNOWN_FETCH_TIMEOUT_MS;

  let payload: unknown;
  try {
    const response = await doFetch(wellKnownUrl, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) {
      await response.body?.cancel().catch((): void => {});
      return undefined;
    }
    payload = await response.json();
  } catch {
    return undefined;
  }

  if (!isPlainObject(payload) || typeof payload.connectServerUrl !== 'string') {
    return undefined;
  }

  const connectServerUrl = payload.connectServerUrl.trim();
  if (!isHttpUrl(connectServerUrl)) {
    options.onInvalidConnectServerUrl?.(wellKnownUrl);
    return undefined;
  }

  return { connectServerUrl };
}
