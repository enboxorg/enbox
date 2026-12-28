/**
 * Out-of-band remote delegate grant discovery and local import.
 *
 * Pulls newly granted permissions issued to an active delegate DID from the
 * connected owner's remote DWNs (for example via cross-device grant inheritance
 * or sibling fan-out), stores them locally in both partitions, persists any
 * associated session revocation grants, and expands the delegate's registered
 * sync scope.
 *
 * @module
 * @internal
 */

import type { RevocationEntry } from './session-state.js';
import type { DwnDataEncodedRecordsWriteMessage, EnboxUserAgent, PermissionGrantEntry } from '@enbox/agent';
import type { StorageAdapter, SyncRemoteGrantsResult } from '../types.js';

import { PermissionsModule } from '@enbox/dwn-sdk-js';

import { getSessionRevocationTargetGrantId } from './validate-grants.js';
import { mergePersistedSessionRevocations } from './session-state.js';
import { deriveActiveSyncScope, processConnectedGrants } from './lifecycle.js';

export type SyncRemoteDelegateGrantsParams = {
  userAgent: EnboxUserAgent;
  storage: StorageAdapter;
  connectedDid: string;
  delegateDid: string;
  /**
   * Execute state mutations under the manager's lifecycle commit lock and
   * active-session fence. Returns `undefined` when the session was torn down
   * or replaced before commit.
   */
  runCommit: <T>(operation: () => Promise<T>) => Promise<T | undefined>;
};

export function createEmptySyncRemoteGrantsResult(): SyncRemoteGrantsResult {
  return {
    importedCount    : 0,
    addedModules     : [],
    addedRevocations : 0,
    syncScopeUpdated : false,
  };
}

/**
 * Synchronize newly issued remote grants for `(connectedDid -> delegateDid)`
 * into the local delegate and connected partitions.
 *
 * Remote DWN queries run outside `runCommit` so slow network I/O never stalls
 * session teardown (`lock()`, `disconnect()`, `shutdown()`). Local DWN writes,
 * persisted revocation merges, permission cache invalidation, and sync-scope
 * updates execute atomically inside `runCommit`.
 *
 * @internal
 */
export async function syncRemoteDelegateGrants(
  params: SyncRemoteDelegateGrantsParams,
): Promise<SyncRemoteGrantsResult> {
  const { userAgent, storage, connectedDid, delegateDid, runCommit } = params;

  // Defer revocation checks until after diffing against local grants so steady-state
  // polls issue zero revocation queries; revocations of already-local grants are
  // tracked via sync rather than remote grant polling.
  const remoteEntries = await userAgent.permissions.fetchGrants({
    author       : delegateDid,
    target       : connectedDid,
    grantor      : connectedDid,
    grantee      : delegateDid,
    remote       : true,
    activeOnly   : true,
    checkRevoked : false,
  });
  if (remoteEntries.length === 0) {
    return createEmptySyncRemoteGrantsResult();
  }

  const localEntries = await userAgent.permissions.fetchGrants({
    author  : delegateDid,
    target  : delegateDid,
    grantor : connectedDid,
    grantee : delegateDid,
    remote  : false,
  });
  const localGrantIds = new Set(localEntries.map(({ grant }): string => grant.id));

  const nowMs = Date.now();
  const seenRemoteIds = new Set<string>();
  const candidateEntries: PermissionGrantEntry[] = [];

  for (const entry of remoteEntries) {
    const { grant, message } = entry;
    if (localGrantIds.has(grant.id) || seenRemoteIds.has(grant.id)) {
      continue;
    }
    seenRemoteIds.add(grant.id);

    if (grant.grantor !== connectedDid || grant.grantee !== delegateDid) {
      continue;
    }

    const expiresAtMs = Date.parse(grant.dateExpires);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
      continue;
    }

    if (typeof message.encodedData !== 'string' || message.encodedData.length === 0) {
      continue;
    }

    candidateEntries.push(entry);
  }

  if (candidateEntries.length === 0) {
    return createEmptySyncRemoteGrantsResult();
  }

  const grantIdsToCheck = new Set<string>();
  for (const { grant } of candidateEntries) {
    grantIdsToCheck.add(grant.id);
    const targetGrantId = getSessionRevocationTargetGrantId(grant.scope);
    if (targetGrantId !== undefined) {
      grantIdsToCheck.add(targetGrantId);
    }
  }

  const revokedGrantIds = await userAgent.permissions.fetchRevokedGrantIds({
    author         : delegateDid,
    target         : connectedDid,
    grantRecordIds : [...grantIdsToCheck],
    remote         : true,
  });

  const survivingPrimaryGrantIds = new Set<string>();
  for (const { grant } of candidateEntries) {
    if (
      getSessionRevocationTargetGrantId(grant.scope) === undefined &&
      !revokedGrantIds.has(grant.id)
    ) {
      survivingPrimaryGrantIds.add(grant.id);
    }
  }

  const activeCandidateEntries = candidateEntries.filter(({ grant }): boolean => {
    if (revokedGrantIds.has(grant.id)) {
      return false;
    }

    const targetGrantId = getSessionRevocationTargetGrantId(grant.scope);
    if (targetGrantId === undefined) {
      return true;
    }

    if (revokedGrantIds.has(targetGrantId)) {
      return false;
    }

    return localGrantIds.has(targetGrantId) || survivingPrimaryGrantIds.has(targetGrantId);
  });

  if (activeCandidateEntries.length === 0) {
    return createEmptySyncRemoteGrantsResult();
  }

  const committed = await runCommit(async (): Promise<SyncRemoteGrantsResult> => {
    const importedEntries = await importRemoteGrantEntries({
      userAgent,
      connectedDid,
      delegateDid,
      entries: activeCandidateEntries,
    });
    if (importedEntries.length === 0) {
      return createEmptySyncRemoteGrantsResult();
    }

    await userAgent.permissions.clear();

    const knownGrantIds = new Set<string>([
      ...localGrantIds,
      ...importedEntries.map(({ grant }): string => grant.id),
    ]);
    const revocations = extractSessionRevocations(importedEntries, knownGrantIds);
    const addedRevocations = await mergePersistedSessionRevocations({
      storage,
      connectedDid,
      delegateDid,
      revocations,
    });

    const activeScope = await deriveActiveSyncScope(userAgent, delegateDid);
    let syncScopeUpdated = false;
    if (activeScope === 'all' || activeScope.length > 0) {
      syncScopeUpdated = await userAgent.sync.ensureIdentityOptions({
        did     : connectedDid,
        options : {
          delegateDid,
          modules: activeScope as 'all' | [string, ...string[]],
        },
      });
    }

    return {
      importedCount : importedEntries.length,
      addedModules  : collectAddedModules(importedEntries),
      addedRevocations,
      syncScopeUpdated,
    };
  });

  return committed ?? createEmptySyncRemoteGrantsResult();
}

async function importRemoteGrantEntries(params: {
  userAgent: EnboxUserAgent;
  connectedDid: string;
  delegateDid: string;
  entries: PermissionGrantEntry[];
}): Promise<PermissionGrantEntry[]> {
  const { userAgent, connectedDid, delegateDid, entries } = params;
  if (entries.length === 0) {
    return [];
  }

  try {
    await processConnectedGrants({
      agent  : userAgent,
      connectedDid,
      delegateDid,
      grants : entries.map((entry): DwnDataEncodedRecordsWriteMessage => entry.message),
    });
    return entries;
  } catch {
    if (entries.length === 1) {
      return [];
    }
  }

  const results = await Promise.allSettled(entries.map(async (entry): Promise<PermissionGrantEntry> => {
    await processConnectedGrants({
      agent  : userAgent,
      connectedDid,
      delegateDid,
      grants : [entry.message],
    });
    return entry;
  }));
  return results
    .filter((result): result is PromiseFulfilledResult<PermissionGrantEntry> => result.status === 'fulfilled')
    .map((result): PermissionGrantEntry => result.value);
}

function extractSessionRevocations(
  entries: readonly PermissionGrantEntry[],
  knownGrantIds: ReadonlySet<string>,
): RevocationEntry[] {
  const revocations: RevocationEntry[] = [];
  const seenGrantIds = new Set<string>();
  const seenRevocationGrantIds = new Set<string>();

  for (const { grant } of entries) {
    const targetGrantId = getSessionRevocationTargetGrantId(grant.scope);
    if (targetGrantId === undefined || !knownGrantIds.has(targetGrantId)) {
      continue;
    }

    if (seenGrantIds.has(targetGrantId) || seenRevocationGrantIds.has(grant.id)) {
      continue;
    }
    seenGrantIds.add(targetGrantId);
    seenRevocationGrantIds.add(grant.id);
    revocations.push({
      grantId           : targetGrantId,
      revocationGrantId : grant.id,
    });
  }

  return revocations;
}

function collectAddedModules(entries: readonly PermissionGrantEntry[]): string[] {
  const modules = new Set<string>();
  for (const { grant } of entries) {
    const { scope } = grant;
    if ('module' in scope && typeof scope.module === 'string' && scope.module !== PermissionsModule.uri) {
      modules.add(scope.module);
    }
  }
  return [...modules].sort((a, b): number => a.localeCompare(b));
}
