import type { GenericMessageReply } from '../types/message-types.js';
import type { HandlerDependencies } from '../types/method-handler.js';
import type { RecordsCount } from '../interfaces/records-count.js';
import type { RecordsQuery } from '../interfaces/records-query.js';
import type { RecordsSubscribe } from '../interfaces/records-subscribe.js';
import type { ResolvedModuleRole } from '../core/module-authorization-action.js';
import type { ResolvedPublicAudiencePage } from '../core/public-audience.js';
import type { Filter, PaginationCursor } from '../types/query-types.js';
import type { RecordsFilter, RecordsQueryReplyEntry } from '../types/records-types.js';

import { authenticate } from '../core/auth.js';
import { DateSort } from '../types/records-types.js';
import { EncryptionControl } from '../core/encryption-control.js';
import { Message } from '../core/message.js';
import { messageReplyFromError } from '../core/message-reply.js';
import { ModuleAuthorization } from '../core/module-authorization.js';
import { Records } from '../utils/records.js';
import { RecordsGrantAuthorization } from '../core/records-grant-authorization.js';
import {
  buildPublicAudienceChildFilter,
  matchesPublicAudienceMember,
  opaquePublicAudienceNotFoundReply,
  resolvePublicAudiencePage,
} from '../core/public-audience.js';
import {
  countRecordsWithRecordLimitOccupancy,
  queryRecordsWithRecordLimitOccupancy,
  resolveRecordLimitOccupancy,
} from '../utils/record-limit-occupancy.js';
import { DwnError, DwnErrorCode } from '../core/dwn-error.js';
import { DwnInterfaceName, DwnMethodName } from '../enums/dwn-interface-method.js';

type RecordsCollectionRequest = RecordsCount | RecordsQuery | RecordsSubscribe;

export type RecordsCollectionVisibility = 'nonOwner' | 'owner' | 'published';

export type RecordsCollectionAuthorization = {
  permissionGrantId?: string;
  resolvedRole?: ResolvedModuleRole;
  visibility: RecordsCollectionVisibility;
};

/**
 * Authenticates a Records collection request and returns its visible population plus any
 * dynamic authority that a long-lived subscription must continue to verify.
 */
export async function authorizeRecordsCollection(
  tenant: string,
  request: RecordsCollectionRequest,
  deps: HandlerDependencies,
): Promise<RecordsCollectionAuthorization> {
  const recordsFilter = request.message.descriptor.filter;
  if (Records.filterIncludesPublishedRecords(recordsFilter) && request.author === undefined) {
    return { visibility: 'published' };
  }

  await authenticate(request.message.authorization!, deps.didResolver);

  if (Message.isSignedByAuthorDelegate(request.message) && !EncryptionControl.filterTargetsOnlyControlRecords(recordsFilter)) {
    await request.authorizeDelegate(deps.validationStateReader);
  } else if (EncryptionControl.filterTargetsOnlyControlRecords(recordsFilter)) {
    await EncryptionControl.authorizeControlReadRequest({
      tenant,
      incomingMessage       : request.message,
      requester             : Message.getRequester(request.message),
      validationStateReader : deps.validationStateReader,
    });
  }

  const permissionGrantId = Message.getPermissionGrantId(request.signaturePayload!);
  let resolvedRole: ResolvedModuleRole | undefined;
  if (permissionGrantId !== undefined) {
    const permissionGrant = await deps.validationStateReader.fetchGrant(tenant, permissionGrantId);
    await RecordsGrantAuthorization.authorizeQueryOrSubscribe({
      incomingMessage       : request.message,
      expectedGrantor       : tenant,
      expectedGrantee       : request.author!,
      permissionGrant,
      validationStateReader : deps.validationStateReader,
    });
  } else if (invokesModuleRole(request)) {
    // A module filter alone does not require module authorization because unauthorized
    // records are removed by the visibility filters. An invoked module role does.
    resolvedRole = await ModuleAuthorization.authorizeQueryOrSubscribe(tenant, request, deps.validationStateReader);
  }

  return {
    permissionGrantId,
    resolvedRole,
    visibility: request.author === tenant ? 'owner' : 'nonOwner',
  };
}

/** Builds latest-write filters shared by Records Query, Count, and Subscribe snapshots. */
export function buildRecordsSnapshotFilters(
  request: RecordsCollectionRequest,
  visibility: RecordsCollectionVisibility,
): Filter[] {
  const descriptor = request.message.descriptor;
  const dateSort = 'dateSort' in descriptor ? descriptor.dateSort : undefined;
  return buildRecordsVisibilityFilters({
    request,
    visibility,
    filter  : descriptor.filter,
    purpose : 'snapshot',
    dateSort,
  });
}

/** Builds Write-and-Delete filters for Records Subscribe event delivery. */
export function buildRecordsEventFilters(
  request: RecordsSubscribe,
  visibility: RecordsCollectionVisibility,
): Filter[] {
  return buildRecordsVisibilityFilters({
    request,
    visibility,
    filter  : request.message.descriptor.filter,
    purpose : 'event',
  });
}

/**
 * Queries one visible Records page after applying record-limit occupancy, current-audience
 * projection, and encryption-control authorization in their required order.
 */
export async function queryVisibleRecordsPage(input: {
  deps: HandlerDependencies;
  request: RecordsQuery | RecordsSubscribe;
  tenant: string;
  visibility: RecordsCollectionVisibility;
}): Promise<{ messages: RecordsQueryReplyEntry[]; cursor?: PaginationCursor }> {
  const { deps, request, tenant, visibility } = input;
  const { dateSort, filter, messageTimestamp, pagination } = request.message.descriptor;
  const filters = buildRecordsSnapshotFilters(request, visibility);
  if (filters.length === 0) {
    return { messages: [] };
  }

  const recordLimit = await resolveRecordLimitOccupancy({
    validationStateReader : deps.validationStateReader,
    tenant,
    recordsFilter         : filter,
    messageTimestamp,
  });
  const controlFilters = Records.buildControlRecordsFilters(filters);
  const currentAudienceRecordIdCache = new Map<string, string | undefined>();
  const requester = Message.getRequester(request.message);
  const messageSort = Records.convertDateSort(dateSort ?? DateSort.CreatedAscending);

  const queryProjectedPage = async (page = pagination): Promise<{
    messages: RecordsQueryReplyEntry[];
    cursor?: PaginationCursor;
  }> => {
    const result = await queryRecordsWithRecordLimitOccupancy({
      messageStore : deps.messageStore,
      tenant,
      filters,
      recordLimit,
      messageSort,
      pagination   : page,
    });
    return EncryptionControl.projectCurrentAudienceRecordPage({
      messageStore: deps.messageStore,
      tenant,
      filters,
      currentAudienceRecordIdCache,
      result,
    });
  };

  const filterVisibleControlRecords = (messages: RecordsQueryReplyEntry[]): Promise<RecordsQueryReplyEntry[]> =>
    EncryptionControl.filterVisibleControlRecords({
      tenant,
      incomingMessage       : request.message,
      requester,
      recordsWriteMessages  : messages,
      validationStateReader : deps.validationStateReader,
    });

  if (controlFilters.length === 0) {
    return queryProjectedPage();
  }

  if (pagination?.limit === undefined || pagination.limit <= 0) {
    const result = await queryProjectedPage();
    return {
      messages : await filterVisibleControlRecords(result.messages),
      cursor   : result.cursor,
    };
  }

  const visibleMessages: RecordsQueryReplyEntry[] = [];
  let cursor = pagination.cursor;
  let nextCursor: PaginationCursor | undefined;
  // Keeps visible-page pagination stable until #1100 moves control visibility into indexed store filters.
  do {
    const remainingLimit = pagination.limit - visibleMessages.length;
    const result = await queryProjectedPage({ ...pagination, cursor, limit: remainingLimit });
    visibleMessages.push(...await filterVisibleControlRecords(result.messages));
    nextCursor = result.cursor;
    cursor = result.cursor;
  } while (visibleMessages.length < pagination.limit && cursor !== undefined);

  return { messages: visibleMessages, cursor: nextCursor };
}

/**
 * Resolves the governing `$publicAudience` root page for an anonymous collection request,
 * mapping static/context filter mismatches to `400` and all unauthorized/unavailable page
 * states to an opaque `404`.
 */
export async function resolvePublicAudienceCollectionPage(
  tenant: string,
  request: RecordsCollectionRequest,
  deps: HandlerDependencies,
): Promise<{ resolvedPage: ResolvedPublicAudiencePage } | { errorReply: GenericMessageReply }> {
  try {
    const resolvedPage = await resolvePublicAudiencePage({
      message               : request.message,
      tenant,
      validationStateReader : deps.validationStateReader,
    });
    if (resolvedPage === undefined) {
      return { errorReply: opaquePublicAudienceNotFoundReply() };
    }
    return { resolvedPage };
  } catch (error) {
    if (error instanceof DwnError && error.code === DwnErrorCode.RecordsPublicAudienceFilterInvalid) {
      return { errorReply: messageReplyFromError(error, 400) };
    }
    throw error;
  }
}

/**
 * Queries one page of listed direct children under an authorized `$publicAudience` root page,
 * applying the exact child scope, `$recordLimit` occupancy, sorting, and pagination without
 * injecting direct `published: true` selection.
 */
export async function queryPublicAudienceRecordsPage(input: {
  deps: HandlerDependencies;
  request: RecordsQuery | RecordsSubscribe;
  resolvedPage: ResolvedPublicAudiencePage;
  tenant: string;
}): Promise<{ messages: RecordsQueryReplyEntry[]; cursor?: PaginationCursor }> {
  const { deps, request, resolvedPage, tenant } = input;
  const { dateSort, filter, messageTimestamp, pagination } = request.message.descriptor;
  const childFilter = buildPublicAudienceChildFilter({
    dateSort,
    filter,
    purpose: 'snapshot',
    resolvedPage,
  });
  const recordLimit = await resolveRecordLimitOccupancy({
    validationStateReader : deps.validationStateReader,
    tenant,
    recordsFilter         : { ...filter, contextId: filter.contextId ?? resolvedPage.pageContextId },
    messageTimestamp,
  });
  const messageSort = Records.convertDateSort(dateSort ?? DateSort.CreatedAscending);
  const result = await queryRecordsWithRecordLimitOccupancy({
    messageStore : deps.messageStore,
    tenant,
    filters      : [childFilter],
    recordLimit,
    messageSort,
    pagination,
  });
  return {
    messages : result.messages.filter((message): boolean => matchesPublicAudienceMember(message, resolvedPage)),
    cursor   : result.cursor,
  };
}

/**
 * Counts listed direct children under an authorized `$publicAudience` root page,
 * applying the exact child scope and `$recordLimit` occupancy without injecting `published: true`.
 */
export async function countPublicAudienceRecords(input: {
  deps: HandlerDependencies;
  request: RecordsCount;
  resolvedPage: ResolvedPublicAudiencePage;
  tenant: string;
}): Promise<number> {
  const { deps, request, resolvedPage, tenant } = input;
  const { filter, messageTimestamp } = request.message.descriptor;
  const childFilter = buildPublicAudienceChildFilter({
    filter,
    purpose: 'snapshot',
    resolvedPage,
  });
  const recordLimit = await resolveRecordLimitOccupancy({
    validationStateReader : deps.validationStateReader,
    tenant,
    recordsFilter         : { ...filter, contextId: filter.contextId ?? resolvedPage.pageContextId },
    messageTimestamp,
  });
  return countRecordsWithRecordLimitOccupancy({
    messageStore : deps.messageStore,
    tenant,
    filters      : [childFilter],
    recordLimit,
  });
}

/**
 * Builds the OR-ed filters selecting what the requester may see. An empty list means nothing is
 * visible, while message stores and event logs read an empty filter list as "match everything",
 * so callers must return no results instead of passing an empty list on.
 */
function buildRecordsVisibilityFilters(input: {
  dateSort?: DateSort;
  filter: RecordsFilter;
  purpose: 'event' | 'snapshot';
  request: RecordsCollectionRequest;
  visibility: RecordsCollectionVisibility;
}): Filter[] {
  const { dateSort, filter, purpose, request, visibility } = input;
  if (visibility === 'owner') {
    return [buildRecordsFilter({ dateSort, filter, purpose })];
  }

  if (visibility === 'published') {
    return [buildRecordsFilter({ dateSort, filter, purpose, published: true })];
  }

  const filters: Filter[] = [];
  if (Records.filterIncludesPublishedRecords(filter)) {
    filters.push(buildRecordsFilter({ dateSort, filter, purpose, published: true }));
  }

  if (!Records.filterIncludesUnpublishedRecords(filter)) {
    return filters;
  }

  if (EncryptionControl.isExactAudienceFilter(filter)) {
    filters.push(buildRecordsFilter({ dateSort, filter, purpose, published: false }));
  }

  if (shouldBuildUnpublishedAuthorFilter(filter, request.author!)) {
    filters.push(buildRecordsFilter({ author: request.author, dateSort, filter, purpose, published: false }));
  }

  if (invokesModuleRole(request) || Message.getPermissionGrantId(request.signaturePayload!) !== undefined) {
    filters.push(buildRecordsFilter({ dateSort, filter, purpose, published: false }));
  }

  if (shouldBuildUnpublishedRecipientFilter(filter, request.author!)) {
    filters.push(buildRecordsFilter({ dateSort, filter, purpose, published: false, recipient: request.author }));
  }

  return filters;
}

function buildRecordsFilter(input: {
  author?: string;
  dateSort?: DateSort;
  filter: RecordsFilter;
  purpose: 'event' | 'snapshot';
  published?: boolean;
  recipient?: string;
}): Filter {
  const { author, dateSort, filter, purpose, published, recipient } = input;
  const result: Filter = {
    ...Records.convertFilter(filter, purpose === 'snapshot' ? dateSort : undefined),
    interface : DwnInterfaceName.Records,
    method    : purpose === 'snapshot' ? DwnMethodName.Write : [DwnMethodName.Write, DwnMethodName.Delete],
  };

  if (purpose === 'snapshot') {
    result.isLatestBaseState = true;
  }
  if (author !== undefined) {
    result.author = author;
  }
  if (published !== undefined) {
    result.published = published;
  }
  if (recipient !== undefined) {
    result.recipient = recipient;
  }

  return result;
}

function invokesModuleRole(request: RecordsCollectionRequest): boolean {
  return request.signaturePayload?.moduleRole !== undefined;
}

function shouldBuildUnpublishedRecipientFilter(filter: RecordsFilter, recipient: string): boolean {
  const { recipient: recipientFilter } = filter;
  return Array.isArray(recipientFilter)
    ? recipientFilter.length === 0 || recipientFilter.includes(recipient)
    : recipientFilter === undefined || recipientFilter === recipient;
}

function shouldBuildUnpublishedAuthorFilter(filter: RecordsFilter, author: string): boolean {
  const { author: authorFilter } = filter;
  return Array.isArray(authorFilter)
    ? authorFilter.length === 0 || authorFilter.includes(author)
    : authorFilter === undefined || authorFilter === author;
}
