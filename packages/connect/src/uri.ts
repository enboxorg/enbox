/**
 * Wallet connect URI building and parsing for QR / deep-link handoff.
 *
 * The request pointer and the single-use symmetric encryption key travel in
 * the URI **fragment**, never in the query string: the fragment stays on the
 * local channel (terminal → camera, or entirely within the opening browser)
 * and is never sent to the wallet's web server, so the key cannot surface in
 * server or CDN logs on the deep-link path.
 *
 * @module
 */

import { Convert } from '@enbox/common';

/** Byte length required of the single-use symmetric request key (XC20P). */
export const REQUEST_KEY_BYTE_LENGTH = 32;

/** Maximum length in characters permitted for a connect `redirectUri`. */
const MAX_REDIRECT_URI_LENGTH = 2_048;

/** Loopback hosts allowed to use `http:` for local development redirect/callback URIs. */
const LOCAL_REDIRECT_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** ASCII control characters forbidden in connect URLs. */
// eslint-disable-next-line no-control-regex
export const ASCII_CONTROL_PATTERN = /[\u0000-\u001F\u007F]/;

function fail(context: string, field: string, reason: string): never {
  throw new Error(`Connect: ${context} — \`${field}\` ${reason}.`);
}

/** Returns whether `origin` is a canonical `https:` origin or loopback `http:` origin. */
export function isSafeConnectOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return parsed.origin === origin
      && parsed.port !== '0'
      && (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && LOCAL_REDIRECT_HOSTS.has(parsed.hostname)));
  } catch {
    return false;
  }
}

/** Shared URL validator for connect `redirectUri` and `callbackUrl` values. */
function parseSafeConnectUrl(value: unknown, field: string, context: string): URL {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_REDIRECT_URI_LENGTH) {
    fail(context, field, 'must be a non-empty URL string (max 2048 chars)');
  }
  if (/\s/.test(value) || ASCII_CONTROL_PATTERN.test(value) || value.includes('\\')) {
    fail(context, field, 'must not contain whitespace, control characters, or backslashes');
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    fail(context, field, 'must be a valid URL');
  }
  const isLocalHttp = parsed.protocol === 'http:' && LOCAL_REDIRECT_HOSTS.has(parsed.hostname);
  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    fail(context, field, 'must use HTTPS (or http on localhost)');
  }
  if (parsed.port === '0') {
    fail(context, field, 'must not use port 0');
  }
  if (parsed.username !== '' || parsed.password !== '') {
    fail(context, field, 'must not contain credentials');
  }
  if (parsed.hash !== '' || value.includes('#')) {
    fail(context, field, 'must not contain a fragment');
  }
  return parsed;
}

/**
 * Validates a connect `redirectUri`: must be a canonical `https:` URL (or
 * `http:` on loopback for local development), with NO control chars, NO
 * whitespace, NO backslashes, NO credentials, NO query string (`url.search === ''`,
 * preventing open-redirector chains and RFC 9700 fragment reattachment), and
 * NO existing fragment (`url.hash === ''`).
 */
export function assertValidRedirectUri(value: unknown, context = 'invalid connect request'): asserts value is string {
  const parsed = parseSafeConnectUrl(value, 'reply.redirectUri', context);
  if (parsed.search !== '' || (value as string).includes('?')) {
    fail(context, 'reply.redirectUri', 'must not contain a query string');
  }
  if (parsed.href !== value && parsed.origin !== value) {
    fail(context, 'reply.redirectUri', 'must be in canonical URL form');
  }
}

/**
 * Validates a relay `callbackUrl` for `redirect` (and authenticated) connect
 * requests: must be a canonical `https:` (or loopback `http:`) URL with no
 * credentials, control characters, whitespace, backslashes, or fragment.
 */
export function assertValidCallbackUrl(value: unknown, context = 'invalid connect request'): asserts value is string {
  parseSafeConnectUrl(value, 'reply.callbackUrl', context);
}

/**
 * Builds the wallet URI handed to the user (QR code or deep link) for a
 * pushed connect request. Both parameters are carried fragment-only.
 *
 * @param params - The URI building parameters.
 * @param params.walletUri - The wallet app URI (typically ending in the
 *   connect route, e.g. `https://wallet.example/connect/app`).
 * @param params.requestUri - The relay `request_uri` returned by the pushed
 *   authorization request.
 * @param params.encryptionKey - The single-use 32-byte symmetric key
 *   protecting the pushed request.
 * @returns The wallet URI with `request_uri` and `encryption_key` fragment
 *          parameters.
 */
export function buildWalletConnectUri({ walletUri, requestUri, encryptionKey }: {
  walletUri: string;
  requestUri: string;
  encryptionKey: Uint8Array;
}): string {
  if (encryptionKey.length !== REQUEST_KEY_BYTE_LENGTH) {
    throw new Error(`Connect: wallet URI encryption key must be ${REQUEST_KEY_BYTE_LENGTH} bytes.`);
  }

  const uri = new URL(walletUri);
  const fragmentParams = new URLSearchParams();
  fragmentParams.set('request_uri', requestUri);
  fragmentParams.set('encryption_key', Convert.uint8Array(encryptionKey).toBase64Url());
  uri.hash = fragmentParams.toString();
  return uri.toString();
}

/**
 * Parses a wallet connect URI produced by {@link buildWalletConnectUri},
 * returning the relay request pointer and the decoded request encryption key.
 *
 * Only the URI **fragment** is consulted — connect parameters in the query
 * string are ignored by design. Returns `undefined` when the URI is not a
 * valid URL, does not carry both connect parameters, or carries an
 * `encryption_key` that is not a base64url-encoded 32-byte value.
 *
 * @param uri - The wallet URI to parse.
 * @returns The request pointer and encryption key, or `undefined` when the
 *          URI does not carry valid connect parameters.
 */
export function parseWalletConnectUri(uri: string): {
  requestUri: string;
  encryptionKey: Uint8Array;
} | undefined {
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return undefined;
  }

  // `URL.hash` is either the empty string or `#`-prefixed, so slicing is safe.
  const fragment = parsed.hash.slice(1);
  const params = new URLSearchParams(fragment);
  const requestUri = params.get('request_uri');
  const encryptionKeyBase64Url = params.get('encryption_key');
  if (!requestUri || !encryptionKeyBase64Url) {
    return undefined;
  }

  let encryptionKey: Uint8Array;
  try {
    encryptionKey = Convert.base64Url(encryptionKeyBase64Url).toUint8Array();
  } catch {
    return undefined;
  }
  if (encryptionKey.length !== REQUEST_KEY_BYTE_LENGTH) {
    return undefined;
  }

  return { requestUri, encryptionKey };
}
