import type { AbstractLevel } from 'abstract-level';

import type { SyncIdentityOptions } from './types/sync.js';
import type { LevelKey, LevelStringSublevel } from './level-store-helpers.js';

import { getLevelString, putLevelJson } from './level-store-helpers.js';

/** A decoded registration returned by a {@link SyncIdentityStore}. */
export type SyncIdentityStoreEntry = {
  status: 'valid';
  did: string;
  options: SyncIdentityOptions;
} | {
  status: 'corrupt';
  did: string;
  error: unknown;
};

/**
 * Backend-neutral persistence contract for sync identity registrations.
 *
 * Enumeration isolates corrupt records so engine policy can report or skip
 * one registration without hiding healthy registrations that follow it.
 * Backing-store lifecycle is owned by the enclosing sync storage backend.
 */
export interface SyncIdentityStore {
  /** Remove every registered identity. */
  clear(): Promise<void>;

  /** Remove one registered identity. */
  delete(did: string): Promise<void>;

  /** Enumerate every registration, including individually corrupt records. */
  entries(): AsyncIterable<SyncIdentityStoreEntry>;

  /** Get one registration, or `undefined` when it does not exist. */
  get(did: string): Promise<SyncIdentityOptions | undefined>;

  /** Create or replace one registration. */
  set(did: string, options: SyncIdentityOptions): Promise<void>;
}

/** Level-backed persistence for sync identity registrations. */
export class SyncIdentityStoreLevel implements SyncIdentityStore {
  private readonly _db: AbstractLevel<LevelKey>;

  constructor(db: AbstractLevel<LevelKey>) {
    this._db = db;
  }

  private get identities(): LevelStringSublevel {
    return this._db.sublevel('registeredIdentities');
  }

  public async clear(): Promise<void> {
    await this.identities.clear();
  }

  public async delete(did: string): Promise<void> {
    await this.identities.del(did);
  }

  public async *entries(): AsyncIterable<SyncIdentityStoreEntry> {
    for await (const [did, value] of this.identities.iterator()) {
      let options: SyncIdentityOptions;
      try {
        options = JSON.parse(value) as SyncIdentityOptions;
      } catch (error: unknown) {
        yield { status: 'corrupt', did, error };
        continue;
      }

      yield { status: 'valid', did, options };
    }
  }

  public async get(did: string): Promise<SyncIdentityOptions | undefined> {
    const value = await getLevelString(this.identities, did);
    return value ? JSON.parse(value) as SyncIdentityOptions : undefined;
  }

  public async set(did: string, options: SyncIdentityOptions): Promise<void> {
    await putLevelJson(this.identities, did, options);
  }
}
