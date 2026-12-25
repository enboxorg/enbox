import type { ValidationStateReader } from '../../src/types/validation-state-reader.js';

import { StoreValidationStateReader } from '../../src/core/validation-state-reader.js';

/**
 * One recorded validation-time state read: the reader method invoked.
 */
export type RecordedValidationRead = {
  method: keyof ValidationStateReader;
};

/**
 * Handle returned by {@link recordStoreValidationStateReads} for inspecting and clearing
 * recorded `StoreValidationStateReader` calls and restoring the original prototype methods.
 */
export type StoreValidationStateReadRecorder = {
  readonly reads: RecordedValidationRead[];
  clearRecordedReads(): void;
  restore(): void;
};

/**
 * Exhaustive compile-time map of every method on `ValidationStateReader`.
 * Adding or removing a method on `ValidationStateReader` without updating this map fails typechecking.
 */
const VALIDATION_STATE_READER_METHOD_MAP = {
  fetchInitialRecordsWrite       : true,
  fetchInitialWrite              : true,
  constructRecordChain           : true,
  fetchParentRecord              : true,
  isRecordPruned                 : true,
  hasMatchingRoleRecord          : true,
  queryLatestRoleRecords         : true,
  queryAudienceRecords           : true,
  fetchGrant                     : true,
  fetchOldestGrantRevocation     : true,
  fetchLatestRecordState         : true,
  fetchNewestRecordsWrite        : true,
  fetchModuleDefinition          : true,
  fetchLatestSquashRecordAtScope : true,
  hasStoredData                  : true,
} as const satisfies Record<keyof ValidationStateReader, true>;

/**
 * Instruments `StoreValidationStateReader.prototype` directly (without Sinon, so `sinon.restore()`
 * leaves the recorder intact) to record every validation-time state read. Call `restore()` in
 * `afterAll()` to restore the original prototype methods.
 */
export function recordStoreValidationStateReads(): StoreValidationStateReadRecorder {
  const recordedReads: RecordedValidationRead[] = [];
  const prototype = StoreValidationStateReader.prototype as unknown as Record<
    keyof ValidationStateReader,
    (...args: unknown[]) => unknown
  >;
  const originals = new Map<keyof ValidationStateReader, (...args: unknown[]) => unknown>();
  let restored = false;

  const restore = (): void => {
    if (restored) {
      return;
    }
    restored = true;
    for (const [method, original] of originals) {
      prototype[method] = original;
    }
    originals.clear();
  };

  try {
    for (const method of Object.keys(VALIDATION_STATE_READER_METHOD_MAP) as (keyof ValidationStateReader)[]) {
      const original = prototype[method];
      originals.set(method, original);
      prototype[method] = function (this: StoreValidationStateReader, ...args: unknown[]): unknown {
        recordedReads.push({ method });
        return original.apply(this, args);
      };
    }
  } catch (error) {
    restore();
    throw error;
  }

  return {
    get reads(): RecordedValidationRead[] {
      return [...recordedReads];
    },
    clearRecordedReads(): void {
      recordedReads.length = 0;
    },
    restore,
  };
}
