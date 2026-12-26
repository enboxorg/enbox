import type { AbstractLevel } from 'abstract-level';

import type { LevelKey, LevelStringSublevel } from './level-store-helpers.js';

import { getLevelString } from './level-store-helpers.js';

/**
 * Backend-neutral persistence contract for the supplemental sync endpoint.
 *
 * Backing-store lifecycle is owned by the enclosing sync storage backend.
 */
export interface SyncEndpointStore {
  /** Remove the persisted supplemental endpoint. */
  clear(): Promise<void>;

  /** Get the supplemental endpoint, or `undefined` when it does not exist. */
  get(): Promise<string | undefined>;

  /** Create or replace the supplemental endpoint. */
  set(endpoint: string): Promise<void>;
}

const SUPPLEMENTAL_ENDPOINT_KEY = 'supplementalDwnEndpoint';

/** Level-backed persistence for the supplemental sync endpoint. */
export class SyncEndpointStoreLevel implements SyncEndpointStore {
  private readonly _db: AbstractLevel<LevelKey>;

  constructor(db: AbstractLevel<LevelKey>) {
    this._db = db;
  }

  private get metadata(): LevelStringSublevel {
    return this._db.sublevel('syncMetadata');
  }

  public async clear(): Promise<void> {
    await this.metadata.del(SUPPLEMENTAL_ENDPOINT_KEY);
  }

  public async get(): Promise<string | undefined> {
    return getLevelString(this.metadata, SUPPLEMENTAL_ENDPOINT_KEY);
  }

  public async set(endpoint: string): Promise<void> {
    await this.metadata.put(SUPPLEMENTAL_ENDPOINT_KEY, endpoint);
  }
}
