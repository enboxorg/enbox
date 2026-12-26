/**
 * Wallet discovery via the `/.well-known/enbox-connect` document.
 *
 * Shared by the connect modal (relay discovery + custom-URL validation)
 * and exported for dapps rolling their own wallet selection UI.
 *
 * @module
 */

import { fetchWalletWellKnown, WALLET_WELL_KNOWN_PATH } from '@enbox/connect';

export { fetchWalletWellKnown, WALLET_WELL_KNOWN_PATH };
export type { FetchWalletWellKnownOptions, WalletWellKnownDocument } from '@enbox/connect';

/**
 * Fetch a wallet's `/.well-known/enbox-connect` discovery document to confirm
 * the origin hosts an Enbox-compatible wallet.
 *
 * Resolves `true` only when the document is reachable and names a valid
 * `http:` or `https:` `connectServerUrl`. Unreachable origins, non-2xx
 * responses, CORS failures, non-HTTP(S) relay URLs, and malformed documents
 * resolve `false`.
 */
export async function probeWalletWellKnown(origin: string): Promise<boolean> {
  return (await fetchWalletWellKnown(origin)) !== undefined;
}
