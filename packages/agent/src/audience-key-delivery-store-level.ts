import type { AbstractLevel } from 'abstract-level';

import type { AudienceKeyDeliveryState } from './audience-key-delivery.js';
import type {
  AudienceKeyDeliveryChange,
  AudienceKeyDeliveryStore,
  ReconcileAudienceKeyDeliveryModuleParams,
  RecordAudienceKeyDeliveryParams,
} from './audience-key-delivery-store.js';

import { BroadcastChannelWakePublisher } from '@enbox/dwn-sdk-js';
import { Level } from 'level';
import { runSerializedByKey, runWithCrossContextLock } from '@enbox/common';

import {
  audienceKeyDeliveryProjectionKey,
  recordAudienceKeyDeliveryProjection,
} from './audience-key-delivery-store.js';

type LevelKey = string | Buffer | Uint8Array;

/** Level-backed audience-key delivery projection store. */
export class AudienceKeyDeliveryStoreLevel implements AudienceKeyDeliveryStore {
  private readonly _db: AbstractLevel<LevelKey>;
  private readonly _changes: BroadcastChannelWakePublisher;
  private readonly _lockNamespace: string;
  private readonly _pendingOperations = new Map<string, Promise<void>>();
  private readonly _states: AbstractLevel<LevelKey, string, string>;

  public constructor(location: string) {
    this._db = new Level<string, string>(location);
    this._changes = new BroadcastChannelWakePublisher(`enbox:audience-delivery:${location}`);
    this._lockNamespace = location;
    this._states = this._db.sublevel('audienceDeliveryProjections');
  }

  public async clear(): Promise<void> {
    await this.waitForPendingOperations();
    await this._states.clear();
  }

  public async close(): Promise<void> {
    await this.waitForPendingOperations();
    this._changes.clear();
    this._changes.close();
    await this._db.close();
  }

  public async get(sourceDid: string, roleRecordId: string): Promise<AudienceKeyDeliveryState | undefined> {
    return this.getEntry(audienceKeyDeliveryProjectionKey(sourceDid, roleRecordId));
  }

  public async reconcileModule(
    params: ReconcileAudienceKeyDeliveryModuleParams,
  ): Promise<AudienceKeyDeliveryState[]> {
    return this.runForScope(params.sourceDid, params.module, async (): Promise<AudienceKeyDeliveryState[]> => {
      // Keep the scan inside the scope lock so it cannot erase an outcome recorded after an older scan.
      const intents = await params.scan();
      const existing = await this.getForModule(params.sourceDid, params.module);
      const activeIds = new Set(intents.map(intent => intent.roleRecordId));
      const states = new Map(existing.map(state => [state.roleRecordId, state]));
      const operations: Array<{ type: 'put'; key: string; value: string } | { type: 'del'; key: string }> = [];

      for (const intent of intents) {
        if (!states.has(intent.roleRecordId)) {
          const state = { ...intent, state: 'pending' as const };
          states.set(intent.roleRecordId, state);
          operations.push({ type: 'put', key: audienceKeyDeliveryProjectionKey(params.sourceDid, intent.roleRecordId), value: JSON.stringify(state) });
        }
      }

      for (const state of existing) {
        if (!activeIds.has(state.roleRecordId)) {
          states.delete(state.roleRecordId);
          operations.push({
            type : 'del',
            key  : audienceKeyDeliveryProjectionKey(params.sourceDid, state.roleRecordId),
          });
        }
      }

      if (operations.length > 0) {
        await this._states.batch(operations);
      }
      return [...states.values()];
    });
  }

  public async record(params: RecordAudienceKeyDeliveryParams): Promise<void> {
    const key = audienceKeyDeliveryProjectionKey(params.intent.sourceDid, params.intent.roleRecordId);
    await this.runForScope(params.intent.sourceDid, params.intent.module, async (): Promise<void> => {
      const next = recordAudienceKeyDeliveryProjection(await this.getEntry(key), params);
      if (next !== undefined) {
        await this._states.put(key, JSON.stringify(next));
        this._changes.publish({ tenant: next.sourceDid, seq: next.module });
      }
    });
  }

  public subscribe(listener: (change: AudienceKeyDeliveryChange) => void): () => void {
    return this._changes.subscribe(({ tenant, seq }): void => {
      listener({ sourceDid: tenant, module: seq });
    });
  }

  private async getEntry(key: string): Promise<AudienceKeyDeliveryState | undefined> {
    try {
      const serialized = await this._states.get(key);
      if (serialized === undefined) {
        return undefined;
      }
      return AudienceKeyDeliveryStoreLevel.parseEntry(serialized);
    } catch (error: unknown) {
      if ((error as { code?: string }).code === 'LEVEL_NOT_FOUND') {
        return undefined;
      }
      throw error;
    }
  }

  private async getForModule(sourceDid: string, module: string): Promise<AudienceKeyDeliveryState[]> {
    const states: AudienceKeyDeliveryState[] = [];
    const prefix = `${JSON.stringify([sourceDid]).slice(0, -1)},`;
    for await (const [, value] of this._states.iterator({ gte: prefix, lt: `${prefix}\uffff` })) {
      const state = AudienceKeyDeliveryStoreLevel.parseEntry(value);
      if (state?.sourceDid === sourceDid && state.module === module) {
        states.push(state);
      }
    }
    return states;
  }

  private static parseEntry(value: string): AudienceKeyDeliveryState | undefined {
    try {
      return JSON.parse(value) as AudienceKeyDeliveryState;
    } catch {
      return undefined;
    }
  }

  private runForScope<T>(sourceDid: string, module: string, operation: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([sourceDid, module]);
    return runSerializedByKey(
      this._pendingOperations,
      key,
      (): Promise<T> => runWithCrossContextLock(
        `enbox:audience-delivery:${this._lockNamespace}:${key}`,
        operation,
      ),
    );
  }

  private async waitForPendingOperations(): Promise<void> {
    while (this._pendingOperations.size > 0) {
      await Promise.all(this._pendingOperations.values());
    }
  }
}
