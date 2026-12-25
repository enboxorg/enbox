import type { ModulesConfigureMessage } from '../types/modules-types.js';
import type { PaginationCursor } from '../types/query-types.js';
import type { RecordsReadReplyEntry } from '../types/records-types.js';
import type { GenericMessage, GenericMessageReply, MessageSubscription, Status } from '../types/message-types.js';
import type { MessagesQueryReplyEntry, MessagesReadReplyEntry } from '../types/messages-types.js';
import type { ProgressGapInfo, ProgressToken } from '../types/subscriptions.js';

import { DwnError, DwnErrorCode } from './dwn-error.js';

export type ProgressGapReply = GenericMessageReply & {
  error?: { code: 'ProgressGap' } & ProgressGapInfo;
};

/**
 * Extracts structured progress-gap metadata from a `DwnError` carrying `gapInfo`, if present.
 */
export function getProgressGapInfo(error: DwnError): ProgressGapInfo | undefined {
  return (error as DwnError & { gapInfo?: ProgressGapInfo }).gapInfo;
}

/**
 * Maps a caught error to a 410 Progress token gap reply when it is an `EventLogProgressGap`
 * error, or falls back to `messageReplyFromError(error, fallbackStatusCode)`.
 */
export function mapProgressGapErrorToReply(error: unknown, fallbackStatusCode = 500): ProgressGapReply {
  if (error instanceof DwnError && error.code === DwnErrorCode.EventLogProgressGap) {
    const gapInfo = getProgressGapInfo(error);
    return {
      status : { code: 410, detail: 'Progress token gap' },
      error  : gapInfo === undefined ? undefined : { code: 'ProgressGap' as const, ...gapInfo },
    };
  }

  return messageReplyFromError(error, fallbackStatusCode);
}

/**
 * Constructs a message reply from the given error.
 * When the error is a `DwnError`, the reply status carries the machine-readable `errorCode`
 * (and `info` when present) in addition to the human-readable `detail` prose.
 */
export function messageReplyFromError(e: unknown, code: number): GenericMessageReply {

  const detail = e instanceof Error ? e.message : 'Error';
  const status: Status = { code, detail };

  if (e instanceof DwnError) {
    status.errorCode = e.code;

    if (e.info !== undefined) {
      status.info = e.info;
    }
  }

  return { status };
}

/**
 * Catch-all message reply type. It is recommended to use GenericMessageReply or a message-specific reply type wherever possible.
 */
export type UnionMessageReply = GenericMessageReply & {
  /**
   * A container for the data returned from a `RecordsRead` or `MessagesRead`.
   * Mutually exclusive with (`entries` + `cursor`) and `subscription`.
   */
  entry?: MessagesReadReplyEntry & RecordsReadReplyEntry;

  /**
   * Resulting message entries or events returned from the invocation of the corresponding message.
   * e.g. the resulting messages from a RecordsQuery or MessagesQuery.
   * Mutually exclusive with `record`.
   */
  entries?: GenericMessage[] | ModulesConfigureMessage[] | MessagesQueryReplyEntry[] | string[];

  /**
   * A cursor for pagination if applicable (e.g. RecordsQuery).
   * Mutually exclusive with `record`.
   */
  cursor?: PaginationCursor | ProgressToken;

  /**
   * A subscription object if a subscription was requested.
   */
  subscription?: MessageSubscription;
};
