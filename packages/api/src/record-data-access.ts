import type { DwnInterface, PermissionsApi, ProcessDwnRequest } from '@enbox/agent';

import type { RecordDataAccess } from './record-types.js';

import { PermissionGrantNotFoundError } from '@enbox/agent';

export type DelegateGrantScope = {
  module?: string;
  modulePath?: string;
  contextId?: string;
};

export type MissingDelegateGrantPolicy = 'fallback' | 'reject';

export type ApplyDelegateGrantOptions = {
  connectedDid: string;
  delegateDid?: string;
  permissionsApi: PermissionsApi;
  scope: DelegateGrantScope;
  missingGrantPolicy?: MissingDelegateGrantPolicy;
};

/**
 * Resolves and attaches a delegated permission grant to a DWN request when
 * operating as a delegate. When `missingGrantPolicy` is `'fallback'`, a missing
 * grant falls back to authoring as `delegateDid` (e.g. for public records);
 * otherwise `'reject'` (the default) rethrows.
 */
export async function applyDelegateGrant<T extends DwnInterface>(
  request: ProcessDwnRequest<T>,
  options: ApplyDelegateGrantOptions,
): Promise<ProcessDwnRequest<T>> {
  const { connectedDid, delegateDid, missingGrantPolicy = 'reject', permissionsApi, scope } = options;
  if (!delegateDid) {
    return request;
  }

  try {
    const { message: delegatedGrant } = await permissionsApi.getPermissionForRequest({
      connectedDid,
      delegateDid,
      ...scope,
      delegate    : true,
      messageType : request.messageType,
    });

    return {
      ...request,
      messageParams: {
        ...request.messageParams,
        delegatedGrant,
      },
      granteeDid: delegateDid,
    };
  } catch (error: unknown) {
    if (!(error instanceof PermissionGrantNotFoundError) || missingGrantPolicy === 'reject') {
      throw error;
    }
    // A delegate without a matching owner grant can still request records
    // visible to the delegate itself, including public records.
    return { ...request, author: delegateDid };
  }
}

/** Captures the authorization and routing context used for stored record data access. */
export function captureRecordDataAccess<T extends DwnInterface>(
  request: ProcessDwnRequest<T>,
  remote: boolean,
): RecordDataAccess {
  const messageParams = request.messageParams as { delegatedGrant?: RecordDataAccess['delegatedGrant'] } | undefined;
  return {
    author : request.author,
    remote,
    target : request.target,
    ...(request.granteeDid === undefined ? {} : { granteeDid: request.granteeDid }),
    ...(messageParams?.delegatedGrant === undefined ? {} : { delegatedGrant: messageParams.delegatedGrant }),
  };
}
