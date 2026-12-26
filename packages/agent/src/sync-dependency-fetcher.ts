import type { DependencyRef, RecordsFilter } from '@enbox/dwn-sdk-js';

import type { EnboxPlatformAgent } from './types/agent.js';
import type { PermissionsApi } from './types/permissions.js';
import type { DwnInterface, DwnMessageParams, DwnResponse } from './types/dwn.js';

import { resolveDelegatePermissionGrantId } from './delegate-permission-grant.js';

type SyncDependencyRequestDeps = {
  did: string;
  delegateDid?: string;
  permissionGrantIds?: string[];
  agent: EnboxPlatformAgent;
  permissionsApi?: PermissionsApi;
};

type DependencyQueryInterface =
  | DwnInterface.ModulesQuery
  | DwnInterface.RecordsQuery
  | DwnInterface.RecordsRead;

/**
 * Resolves any delegate permission grant for a dependency lookup and constructs
 * or processes the corresponding DWN query/read request.
 */
export async function processSignedDependencyRequest<T extends DependencyQueryInterface>(
  deps: SyncDependencyRequestDeps,
  params: {
    filter: DwnMessageParams[T]['filter'];
    messageType: T;
    module?: string;
    store?: boolean;
  },
): Promise<DwnResponse<T>> {
  const permissionGrantId = params.module === undefined
    ? undefined
    : await resolveDelegatePermissionGrantId(deps, params.messageType, params.module);
  const granteeDid = permissionGrantId === undefined ? undefined : deps.delegateDid;

  return deps.agent.dwn.processRequest({
    author        : deps.delegateDid ?? deps.did,
    granteeDid,
    messageParams : {
      filter: params.filter,
      ...(permissionGrantId === undefined ? {} : { permissionGrantId }),
    } as DwnMessageParams[T],
    messageType : params.messageType,
    ...(params.store === undefined ? {} : { store: params.store }),
    target      : deps.did,
  });
}

/** Builds the `RecordsFilter` for a `Role` dependency reference. */
export function buildRoleDependencyFilter(
  ref: Extract<DependencyRef, { type: 'Role' }>,
): RecordsFilter {
  return {
    module     : ref.module,
    modulePath : ref.modulePath,
    recipient  : ref.recipient,
    ...(ref.contextPrefix === undefined ? {} : { contextId: ref.contextPrefix }),
  };
}
