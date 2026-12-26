import type { AbstractLevel } from 'abstract-level';

import type { DeadLetterEntry } from './types/sync.js';
import type { LevelKey, LevelStringSublevel } from './level-store-helpers.js';

import {
  buildSyncMessageLevelKey,
  clearTenantPipeEntries,
  deleteExistingLevelKey,
  getLevelJson,
  putLevelJson,
  readLevelJsonEntries,
  tenantPipeKeyRange,
} from './level-store-helpers.js';

/** Level-backed persistence for terminal sync failures. */
export class SyncDeadLetterStoreLevel {
  private readonly _db: AbstractLevel<LevelKey>;

  constructor(db: AbstractLevel<LevelKey>) {
    this._db = db;
  }

  private get deadLetters(): LevelStringSublevel {
    return this._db.sublevel('deadLetters');
  }

  public async clear(): Promise<void> {
    await this.deadLetters.clear();
  }

  public async deleteExact(
    tenantDid: string,
    messageCid: string,
    remoteEndpoint: string,
  ): Promise<boolean> {
    return deleteExistingLevelKey(
      this.deadLetters,
      buildSyncMessageLevelKey(tenantDid, messageCid, remoteEndpoint),
    );
  }

  /** Delete one tenant's entries by key range without parsing potentially corrupt values. */
  public async deleteForTenant(tenantDid: string): Promise<void> {
    await clearTenantPipeEntries(this.deadLetters, tenantDid);
  }

  public async get(tenantDid: string, messageCid: string, remoteEndpoint: string): Promise<DeadLetterEntry | undefined> {
    return getLevelJson<DeadLetterEntry>(
      this.deadLetters,
      buildSyncMessageLevelKey(tenantDid, messageCid, remoteEndpoint),
    );
  }

  public async getAll(): Promise<DeadLetterEntry[]> {
    return readLevelJsonEntries<DeadLetterEntry>(this.deadLetters.iterator());
  }

  public async getForTenant(tenantDid: string): Promise<DeadLetterEntry[]> {
    const entries = await readLevelJsonEntries<DeadLetterEntry>(
      this.deadLetters.iterator(tenantPipeKeyRange(tenantDid)),
    );
    return entries.filter((entry): boolean => entry.tenantDid === tenantDid);
  }

  public async put(entry: DeadLetterEntry): Promise<void> {
    const key = buildSyncMessageLevelKey(entry.tenantDid, entry.messageCid, entry.remoteEndpoint);
    await putLevelJson(this.deadLetters, key, entry);
  }
}
