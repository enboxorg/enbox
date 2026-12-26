import type { EnboxUserAgent } from '@enbox/agent';
import type { RevocationEntry } from '../../src/connect/session-state.js';
import type { StorageAdapter } from '../../src/types.js';

import { disconnectPersistedSessionWithinLifecycle } from '../../src/connect/restore.js';
import { runAuthSessionLifecycle } from '../../src/connect/lifecycle.js';
import { STORAGE_KEYS } from '../../src/types.js';

/** Persist one complete auth-session fixture. */
export async function setStoredSession(
  storage: StorageAdapter,
  connectedDid: string,
  delegateDid?: string,
  revocations: RevocationEntry[] = [],
): Promise<void> {
  await storage.set(STORAGE_KEYS.SESSION, JSON.stringify({ connectedDid, delegateDid, revocations }));
}

/** Persist a retry-journal fixture. */
export async function setStoredRetryContext(storage: StorageAdapter, json: string): Promise<void> {
  await storage.set(STORAGE_KEYS.REVOCATION_RETRY_CONTEXT, json);
}

/**
 * Test-only helper that drives durable revocation retry maintenance without
 * creating or restoring a session.
 */
export async function retryOrphanedRevocations(
  userAgent: EnboxUserAgent,
  storage: StorageAdapter,
): Promise<void> {
  await runAuthSessionLifecycle(async (): Promise<void> => {
    await disconnectPersistedSessionWithinLifecycle(userAgent, storage, undefined, undefined);
  });
}
