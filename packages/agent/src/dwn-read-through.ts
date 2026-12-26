import type { DataEncodedRecordsWriteMessage } from '@enbox/dwn-sdk-js';

import type { EnboxPlatformAgent } from './types/agent.js';
import type {
  DwnMessageReply,
  DwnResponse,
  ProcessDwnRequest,
  SendDwnRequest,
} from './types/dwn.js';

import { logger } from '@enbox/common';
import { DataStream, Encoder, ENCRYPTION_CONTROL_AUDIENCE_PATH } from '@enbox/dwn-sdk-js';

import { DwnInterface } from './types/dwn.js';
import { syncErrorMessage } from './sync-runtime-errors.js';

export type DwnReadThroughExecutor = {
  process<T extends DwnInterface>(request: ProcessDwnRequest<T>): Promise<DwnResponse<T>>;
  send<T extends DwnInterface>(request: SendDwnRequest<T>): Promise<DwnResponse<T>>;
};

/**
 * Outcome of the remote leg of a read-through:
 *
 * - `'ok'` — the remote replied authoritatively: a usable reply, or an
 *   authoritative empty (a 200 reply that simply has no matching entries).
 * - `'failed'` — the remote was unreachable or replied non-200, so an empty
 *   local projection cannot be treated as authoritative absence.
 * - `'skipped'` — the remote was never consulted: the local reply was already
 *   usable, or the tenant advertises no remote DWN endpoint to consult.
 */
export type RemoteReadOutcome = 'failed' | 'ok' | 'skipped';

/** Creates a read-through executor bound to an agent's local/remote DWN methods. */
export function createAgentReadThroughExecutor(agent: EnboxPlatformAgent): DwnReadThroughExecutor {
  return {
    process : agent.processDwnRequest.bind(agent),
    send    : agent.sendDwnRequest.bind(agent),
  };
}

/** Whether a `RecordsQuery` reply succeeded with at least one matching entry. */
export function hasRecordsQueryEntries(reply: DwnMessageReply[DwnInterface.RecordsQuery]): boolean {
  return reply.status.code === 200 && reply.entries !== undefined && reply.entries.length > 0;
}

/** Whether a `RecordsRead` reply succeeded with a readable payload stream. */
export function hasRecordsReadData(reply: DwnMessageReply[DwnInterface.RecordsRead]): boolean {
  return reply.status.code === 200 && reply.entry?.data !== undefined;
}

/**
 * Reads from the local DWN first, then falls through to the remote DWN when the
 * local reply is well-formed but missing the requested durable dependency.
 * Identical response selection to {@link processDwnRequestWithRemoteFallback},
 * plus the {@link RemoteReadOutcome} of the remote leg so callers can
 * distinguish authoritative absence from an unreachable remote.
 */
export async function processDwnRequestWithRemoteFallbackDetailed<T extends DwnInterface>(
  executor: DwnReadThroughExecutor,
  request: ProcessDwnRequest<T>,
  hasUsableReply: (reply: DwnMessageReply[T]) => boolean,
): Promise<{ response: DwnResponse<T>; remote: RemoteReadOutcome }> {
  const localResponse = await executor.process(request);
  if (hasUsableReply(localResponse.reply)) {
    return { remote: 'skipped', response: localResponse };
  }

  try {
    const remoteResponse = await executor.send(request as SendDwnRequest<T>);
    const authoritative = hasUsableReply(remoteResponse.reply) || remoteResponse.reply.status.code === 200;
    return { remote: authoritative ? 'ok' : 'failed', response: remoteResponse };
  } catch (error) {
    const detail = syncErrorMessage(error);
    logger.log(`AgentDwnApi: remote fallback for ${request.messageType} to '${request.target}' failed: ${detail}`);
    // A tenant with no DWN service endpoint has no remote to consult — expected local-only shape, not a transport failure.
    const noRemoteEndpoint = detail.includes('DID Service is missing or malformed');
    return { remote: noRemoteEndpoint ? 'skipped' : 'failed', response: localResponse };
  }
}

/**
 * Reads from the local DWN first, then falls through to the remote DWN when the
 * local reply is well-formed but missing the requested durable dependency.
 */
export async function processDwnRequestWithRemoteFallback<T extends DwnInterface>(
  executor: DwnReadThroughExecutor,
  request: ProcessDwnRequest<T>,
  hasUsableReply: (reply: DwnMessageReply[T]) => boolean,
): Promise<DwnResponse<T>> {
  return (await processDwnRequestWithRemoteFallbackDetailed(executor, request, hasUsableReply)).response;
}

/**
 * Queries `$encryption/audience` records for one `(module, rolePath, contextId)` tuple
 * (and optional `keyId`), falling through to the remote DWN when absent locally.
 */
export async function queryAudienceRecordsWithRemoteFallbackDetailed(
  executor: DwnReadThroughExecutor,
  params: {
    authorDid: string;
    sourceDid: string;
    module: string;
    rolePath: string;
    contextId: string;
    keyId?: string;
  },
): Promise<{ response: DwnResponse<DwnInterface.RecordsQuery>; remote: RemoteReadOutcome }> {
  return processDwnRequestWithRemoteFallbackDetailed(executor, {
    author        : params.authorDid,
    target        : params.sourceDid,
    messageType   : DwnInterface.RecordsQuery,
    messageParams : {
      filter: {
        module     : params.module,
        modulePath : ENCRYPTION_CONTROL_AUDIENCE_PATH,
        tags       : {
          module    : params.module,
          rolePath  : params.rolePath,
          contextId : params.contextId,
          ...(params.keyId === undefined ? {} : { keyId: params.keyId }),
        },
      },
    },
  }, hasRecordsQueryEntries);
}

/**
 * Reads a record's raw bytes from inline `encodedData` when present, otherwise
 * via `RecordsRead` with remote read-through fallback.
 */
export async function readRecordDataWithRemoteFallback(
  executor: DwnReadThroughExecutor,
  params: {
    authorDid: string;
    targetDid: string;
    recordId: string;
    encodedData?: string;
    granteeDid?: string;
    delegatedGrant?: DataEncodedRecordsWriteMessage;
  },
): Promise<Uint8Array | undefined> {
  if (params.encodedData !== undefined) {
    return Encoder.base64UrlToBytes(params.encodedData);
  }

  const { reply } = await processDwnRequestWithRemoteFallback(executor, {
    author        : params.authorDid,
    granteeDid    : params.granteeDid,
    target        : params.targetDid,
    messageType   : DwnInterface.RecordsRead,
    messageParams : {
      delegatedGrant : params.delegatedGrant,
      filter         : { recordId: params.recordId },
    },
  }, hasRecordsReadData);

  if (reply.status.code !== 200 || reply.entry?.data === undefined) {
    return undefined;
  }

  return DataStream.toBytes(reply.entry.data);
}
