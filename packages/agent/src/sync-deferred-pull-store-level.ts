import type { AbstractLevel } from 'abstract-level';

import type { LevelKey, LevelStringSublevel } from './level-store-helpers.js';

import {
  buildSyncMessageLevelKey,
  clearTenantPipeEntries,
  deleteLevelKey,
  getLevelJson,
  putLevelJson,
} from './level-store-helpers.js';

/** Durable retry state for a remote message whose admission is temporarily deferred. */
export type SyncDeferredPullState = {
  attempts: number;
  detail?: string;
  firstDeferredAt: string;
  lastDeferredAt: string;
};

/** Level-backed persistence for temporarily deferred pull admissions. */
export class SyncDeferredPullStoreLevel {
  private readonly _db: AbstractLevel<LevelKey>;

  constructor(db: AbstractLevel<LevelKey>) {
    this._db = db;
  }

  private get deferredPulls(): LevelStringSublevel {
    return this._db.sublevel('deferredPulls');
  }

  public async clear(): Promise<void> {
    await this.deferredPulls.clear();
  }

  public async delete(tenantDid: string, messageCid: string, remoteEndpoint: string): Promise<void> {
    await deleteLevelKey(
      this.deferredPulls,
      buildSyncMessageLevelKey(tenantDid, messageCid, remoteEndpoint),
    );
  }

  public async deleteForTenant(tenantDid: string): Promise<void> {
    await clearTenantPipeEntries(this.deferredPulls, tenantDid);
  }

  public async get(
    tenantDid: string,
    messageCid: string,
    remoteEndpoint: string,
  ): Promise<SyncDeferredPullState | undefined> {
    return getLevelJson<SyncDeferredPullState>(
      this.deferredPulls,
      buildSyncMessageLevelKey(tenantDid, messageCid, remoteEndpoint),
    );
  }

  public async put(
    tenantDid: string,
    messageCid: string,
    remoteEndpoint: string,
    state: SyncDeferredPullState,
  ): Promise<void> {
    const key = buildSyncMessageLevelKey(tenantDid, messageCid, remoteEndpoint);
    await putLevelJson(this.deferredPulls, key, state);
  }
}
