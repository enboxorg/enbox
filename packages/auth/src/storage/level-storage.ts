/**
 * LevelDB-backed storage adapter for Node / CLI environments.
 * @module
 */

import { Level } from 'level';

import type { StorageAdapter } from '../types.js';

/**
 * LevelDB-backed storage adapter for Node / CLI environments.
 *
 * Uses the `level` package, which selects `classic-level` (LevelDB) in Node.
 * Level auto-opens on construction and queues operations until ready, so no
 * explicit `open()` call is required.
 */
export class LevelStorage implements StorageAdapter {
  private readonly _db: Level<string, string>;

  constructor(dataPath = 'DATA/AGENT/AUTH_STORE') {
    this._db = new Level<string, string>(dataPath);
  }

  async get(key: string): Promise<string | null> {
    try {
      return (await this._db.get(key)) ?? null;
    } catch (error) {
      const e = error as { code?: string };
      if (e.code === 'LEVEL_NOT_FOUND') {
        return null;
      }
      throw error;
    }
  }

  async set(key: string, value: string): Promise<void> {
    await this._db.put(key, value);
  }

  async remove(key: string): Promise<void> {
    try {
      await this._db.del(key);
    } catch (error) {
      const e = error as { code?: string };
      // Silently ignore deleting a key that doesn't exist.
      if (e.code !== 'LEVEL_NOT_FOUND') {
        throw error;
      }
    }
  }

  async clear(): Promise<void> {
    await this._db.clear();
  }

  /** Close the underlying LevelDB database. */
  async close(): Promise<void> {
    await this._db.close();
  }
}
