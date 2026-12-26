/**
 * Browser-safe default storage adapter factory.
 * @module
 */

import type { StorageAdapter } from '../types.js';

import { BrowserStorage, MemoryStorage } from './storage.js';

/**
 * Detect the browser runtime environment and return an appropriate default storage adapter.
 *
 * - If `localStorage` is available → `BrowserStorage`
 * - Otherwise (for example, worker contexts without `localStorage`) → `MemoryStorage`
 */
export function createDefaultStorage(): StorageAdapter {
  if (globalThis.localStorage !== undefined) {
    return new BrowserStorage();
  }

  return new MemoryStorage();
}
