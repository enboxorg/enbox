import type { AbstractLevel } from 'abstract-level';

import type { LevelKey, LevelStringSublevel } from './level-store-helpers.js';
import type { SyncQuotaBlockState, SyncQuotaStore } from './sync-quota-store.js';

import {
  clearTenantPipeEntries,
  deleteExistingLevelKey,
  getLevelJson,
  putLevelJson,
  readLevelJsonEntries,
  tenantPipeKeyRange,
} from './level-store-helpers.js';

type DeleteBatchEntry = { type: 'del'; key: string };

/** Level-backed persistence for durable per-link quota blocks. */
export class SyncQuotaStoreLevel implements SyncQuotaStore {
  private readonly _db: AbstractLevel<LevelKey>;

  constructor(db: AbstractLevel<LevelKey>) {
    this._db = db;
  }

  private get blocks(): LevelStringSublevel {
    return this._db.sublevel('quotaBlocks');
  }

  public async clear(): Promise<void> {
    await this.blocks.clear();
  }

  public async delete(tenantDid: string, linkKey: string, messageCid: string): Promise<boolean> {
    return deleteExistingLevelKey(
      this.blocks,
      SyncQuotaStoreLevel.buildKey(tenantDid, linkKey, messageCid),
    );
  }

  public async deleteMany(states: SyncQuotaBlockState[]): Promise<void> {
    const batch = states.map((state): DeleteBatchEntry => ({
      type : 'del',
      key  : SyncQuotaStoreLevel.buildKey(state.tenantDid, state.linkKey, state.messageCid),
    }));
    if (batch.length > 0) {
      await this.blocks.batch(batch);
    }
  }

  public async deleteForTenant(tenantDid: string): Promise<void> {
    await clearTenantPipeEntries(this.blocks, tenantDid);
  }

  public async get(
    tenantDid: string,
    linkKey: string,
    messageCid: string,
  ): Promise<SyncQuotaBlockState | undefined> {
    return getLevelJson<SyncQuotaBlockState>(
      this.blocks,
      SyncQuotaStoreLevel.buildKey(tenantDid, linkKey, messageCid),
    );
  }

  public async getAll(): Promise<SyncQuotaBlockState[]> {
    return readLevelJsonEntries<SyncQuotaBlockState>(this.blocks.iterator());
  }

  public async getForTenant(tenantDid: string): Promise<SyncQuotaBlockState[]> {
    return readLevelJsonEntries<SyncQuotaBlockState>(
      this.blocks.iterator(tenantPipeKeyRange(tenantDid)),
    );
  }

  public async put(state: SyncQuotaBlockState): Promise<void> {
    const key = SyncQuotaStoreLevel.buildKey(state.tenantDid, state.linkKey, state.messageCid);
    await putLevelJson(this.blocks, key, state);
  }

  private static buildKey(tenantDid: string, linkKey: string, messageCid: string): string {
    return `${tenantDid}|${messageCid}|${encodeURIComponent(linkKey)}`;
  }
}
