/**
 * Default storage adapter factory for Node / CLI and browser environments.
 * @module
 */

import type { StorageAdapter } from '../types.js';

import { BrowserStorage } from './storage.js';
import { LevelStorage } from './level-storage.js';

/**
 * Detect the runtime environment and return an appropriate default storage adapter.
 *
 * - If `localStorage` is available → `BrowserStorage`
 * - Otherwise → `LevelStorage` (persistent on disk via LevelDB)
 */
export function createDefaultStorage(): StorageAdapter {
  if (globalThis.localStorage !== undefined) {
    return new BrowserStorage();
  }

  return new LevelStorage();
}
