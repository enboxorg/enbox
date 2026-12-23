import type { Filter } from '../types/query-types.js';
import type { GenericMessageReply } from '../types/message-types.js';
import type { PublicAudienceKeyEncryption } from '../utils/encryption.js';
import type { ValidationStateReader } from '../types/validation-state-reader.js';
import type {
  RecordsCountMessage,
  RecordsFilter,
  RecordsQueryMessage,
  RecordsReadMessage,
  RecordsSubscribeMessage,
  RecordsWriteMessage,
} from '../types/records-types.js';

import { DateSort } from '../types/records-types.js';
import { DwnConstant } from './dwn-constant.js';
import { getPublicAudienceRootForChild } from '../utils/modules.js';
import { Message } from './message.js';
import { messageReplyFromError } from './message-reply.js';
import { PUBLIC_AUDIENCE_DERIVATION_SCHEME } from '../utils/encryption.js';
import { Records } from '../utils/records.js';
import { DwnError, DwnErrorCode } from './dwn-error.js';
import { DwnInterfaceName, DwnMethodName } from '../enums/dwn-interface-method.js';

export type PublicAudienceRequestMessage =
  | RecordsReadMessage
  | RecordsQueryMessage
  | RecordsCountMessage
  | RecordsSubscribeMessage;

export type PublicAudienceMemberScope = {
  audienceKeyId: string;
  memberPath: string;
  module: string;
  pageContextId: string;
  pageId: string;
  rootPath: string;
};

export type ResolvedPublicAudiencePage = PublicAudienceMemberScope & { page: RecordsWriteMessage };

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** Validates the static wire contract of an anonymous `publicAudience: true` Records request. */
export function validatePublicAudienceRequest(message: PublicAudienceRequestMessage): void {
  const { descriptor } = message;
  if (
    message.authorization !== undefined ||
    descriptor.permissionGrantId !== undefined ||
    ('includeReplicationSupport' in descriptor && descriptor.includeReplicationSupport !== undefined)
  ) {
    throw new DwnError(
      DwnErrorCode.RecordsPublicAudienceRequestMustBeAnonymous,
      'publicAudience requests must be anonymous and must not include authorization, permissionGrantId, or includeReplicationSupport.',
    );
  }

  const { filter } = descriptor;
  const sortsByPublished = 'dateSort' in descriptor
    && (descriptor.dateSort === DateSort.PublishedAscending || descriptor.dateSort === DateSort.PublishedDescending);
  if (
    !isNonEmptyString(filter.module) ||
    !isNonEmptyString(filter.modulePath) ||
    !isNonEmptyString(filter.parentId) ||
    (descriptor.method === DwnMethodName.Read && !isNonEmptyString(filter.recordId)) ||
    filter.published !== undefined ||
    filter.datePublished !== undefined ||
    sortsByPublished
  ) {
    throw new DwnError(
      DwnErrorCode.RecordsPublicAudienceFilterInvalid,
      'publicAudience requests require exact module, modulePath, single string parentId (and recordId on Read) without publication filters or sorts.',
    );
  }

  if (filter.contextId !== undefined) {
    const segments = filter.contextId.split('/');
    const endsWithParent = segments.at(-1) === filter.parentId;
    const endsWithChild = isNonEmptyString(filter.recordId)
      && segments.length >= 2 && segments.at(-2) === filter.parentId && segments.at(-1) === filter.recordId;
    if (segments.length > DwnConstant.maxRecordNestingDepth || segments.some((s): boolean => s.length === 0) || (!endsWithParent && !endsWithChild)) {
      throw new DwnError(
        DwnErrorCode.RecordsPublicAudienceFilterInvalid,
        `publicAudience filter.contextId '${filter.contextId}' must target parentId '${filter.parentId}'.`,
      );
    }
  }
}

/** Resolves and authorizes the governing `$publicAudience` root page for an already-parsed request. */
export async function resolvePublicAudienceRequest(
  tenant: string,
  message: PublicAudienceRequestMessage,
  validationStateReader: ValidationStateReader,
): Promise<{ resolvedPage: ResolvedPublicAudiencePage } | { errorReply: GenericMessageReply }> {
  const notFound = (): { errorReply: GenericMessageReply } => ({ errorReply: { status: { code: 404, detail: 'Not Found' } } });
  const { filter } = message.descriptor;
  const module = filter.module!;
  const memberPath = filter.modulePath!;
  const pageId = filter.parentId as string;

  let rootInfo;
  try {
    rootInfo = getPublicAudienceRootForChild(await validationStateReader.fetchModuleDefinition(tenant, module), memberPath);
  } catch (error) {
    if (error instanceof DwnError && error.code === DwnErrorCode.ModuleAuthorizationModuleNotFound) {
      return notFound();
    }
    throw error;
  }
  if (rootInfo?.rootRuleSet.$publishable !== true) {
    return notFound();
  }

  const page = await fetchEligiblePublicAudiencePage(tenant, { module, pageId, rootPath: rootInfo.rootPath }, validationStateReader);
  if (page === undefined) {
    return notFound();
  }

  if (
    filter.contextId !== undefined &&
    filter.contextId !== page.contextId &&
    (filter.recordId === undefined || filter.contextId !== `${page.contextId}/${filter.recordId}`)
  ) {
    return {
      errorReply: messageReplyFromError(new DwnError(
        DwnErrorCode.RecordsPublicAudienceFilterInvalid,
        `publicAudience filter.contextId '${filter.contextId}' does not match page context '${page.contextId}'.`,
      ), 400),
    };
  }

  return {
    resolvedPage: {
      audienceKeyId : page.encryption!.publicAudience!.keyId,
      memberPath,
      module,
      page,
      pageContextId : page.contextId,
      pageId        : page.recordId,
      rootPath      : rootInfo.rootPath,
    },
  };
}

/** Loads latest base state for `target.pageId` and returns it iff live, directly published, and tenant-authored with valid `disclosedAudienceKey`. */
export async function fetchEligiblePublicAudiencePage(
  tenant: string,
  target: Pick<PublicAudienceMemberScope, 'module' | 'pageId' | 'rootPath'> & { audienceKeyId?: string; pageContextId?: string },
  validationStateReader: ValidationStateReader,
): Promise<RecordsWriteMessage | undefined> {
  const latestState = await validationStateReader.fetchLatestRecordState(tenant, target.pageId);
  if (latestState === undefined || !Records.isRecordsWrite(latestState)) {
    return undefined;
  }

  const contextMatches = (latestState.contextId === target.pageId || latestState.contextId.endsWith(`/${target.pageId}`))
    && (target.pageContextId === undefined || latestState.contextId === target.pageContextId);
  if (
    latestState.recordId !== target.pageId ||
    latestState.descriptor.module !== target.module ||
    latestState.descriptor.modulePath !== target.rootPath ||
    Message.getAuthor(latestState) !== tenant ||
    !contextMatches
  ) {
    return undefined;
  }

  try {
    if (Records.getDisclosedAudienceKeyBytes(latestState) === undefined) {
      return undefined;
    }
  } catch {
    return undefined;
  }

  return target.audienceKeyId === undefined || latestState.encryption!.publicAudience!.keyId === target.audienceKeyId
    ? latestState
    : undefined;
}

/** Verifies a child `RecordsWriteMessage` matches exact page scope and carries the single matching `publicAudience` wrap tuple. */
export function matchesPublicAudienceMember(recordsWrite: RecordsWriteMessage, scope: PublicAudienceMemberScope): boolean {
  if (
    recordsWrite.descriptor.module !== scope.module ||
    recordsWrite.descriptor.modulePath !== scope.memberPath ||
    recordsWrite.descriptor.parentId !== scope.pageId ||
    recordsWrite.contextId !== `${scope.pageContextId}/${recordsWrite.recordId}`
  ) {
    return false;
  }

  const entries = recordsWrite.encryption?.keyEncryption.filter(
    (entry): entry is PublicAudienceKeyEncryption => entry.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME,
  );
  if (entries?.length !== 1) {
    return false;
  }

  const [entry] = entries;
  return entry.module === scope.module
    && entry.rootPath === scope.rootPath
    && entry.rootContextId === scope.pageContextId
    && entry.keyId === scope.audienceKeyId;
}

/** Builds the exact store or event-log filter for listed direct children without injecting `published: true`. */
export function buildPublicAudienceChildFilter(
  filter: RecordsFilter,
  resolvedPage: ResolvedPublicAudiencePage,
  purpose: 'snapshot' | 'event',
  dateSort?: DateSort,
): Filter {
  return {
    ...Records.convertFilter(filter, purpose === 'snapshot' ? dateSort : undefined),
    interface  : DwnInterfaceName.Records,
    method     : purpose === 'snapshot' ? DwnMethodName.Write : [DwnMethodName.Write, DwnMethodName.Delete],
    module     : resolvedPage.module,
    modulePath : resolvedPage.memberPath,
    parentId   : resolvedPage.pageId,
    contextId  : { subtree: filter.contextId ?? resolvedPage.pageContextId },
    ...(purpose === 'snapshot' ? { isLatestBaseState: true } : {}),
  };
}
