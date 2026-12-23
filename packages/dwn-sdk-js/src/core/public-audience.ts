import type { Filter } from '../types/query-types.js';
import type { ModuleDefinition } from '../types/modules-types.js';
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
import { Records } from '../utils/records.js';
import { DwnError, DwnErrorCode } from './dwn-error.js';
import { DwnInterfaceName, DwnMethodName } from '../enums/dwn-interface-method.js';
import { Encryption, PUBLIC_AUDIENCE_DERIVATION_SCHEME } from '../utils/encryption.js';
import { validateModuleUrlNormalized, validateSchemaUrlNormalized } from '../utils/url.js';

export type PublicAudienceRequestMessage =
  | RecordsReadMessage
  | RecordsQueryMessage
  | RecordsCountMessage
  | RecordsSubscribeMessage;

export type ValidatedPublicAudienceRequest = {
  module: string;
  modulePath: string;
  parentId: string;
  recordId?: string;
  contextId?: string;
};

export type ResolvedPublicAudiencePage = {
  /** Thumbprint of the page's `encryption.publicAudience` key. */
  audienceKeyId: string;
  /** Requested direct child path listed in `$publicAudience`. */
  memberPath: string;
  /** Declaring module URI. */
  module: string;
  /** Latest live, directly published root `RecordsWriteMessage`. */
  page: RecordsWriteMessage;
  /** Full `contextId` of the root page record. */
  pageContextId: string;
  /** `recordId` of the root page record (equals `filter.parentId`). */
  pageId: string;
  /** Declaring `$publicAudience` root module path. */
  rootPath: string;
};

/**
 * Returns the canonical opaque `404 Not Found` reply used whenever a
 * `publicAudience: true` request is unauthorized or targets an unavailable
 * page or member, avoiding any existence or policy oracle.
 */
export function opaquePublicAudienceNotFoundReply(): { status: { code: 404; detail: 'Not Found' } } {
  return { status: { code: 404, detail: 'Not Found' } };
}

/**
 * Strictly validates the static wire contract of an anonymous `publicAudience: true`
 * `RecordsRead`, `RecordsQuery`, `RecordsCount`, or `RecordsSubscribe` message.
 *
 * @throws {DwnError} with `RecordsPublicAudienceRequestMustBeAnonymous`,
 *         `RecordsPublicAudienceFilterInvalid`, `UrlModuleNotNormalized`, or
 *         `UrlSchemaNotNormalized` (mapped to HTTP 400 by handlers).
 */
export function validatePublicAudienceRequest(message: PublicAudienceRequestMessage): ValidatedPublicAudienceRequest {
  if (message.authorization !== undefined) {
    throw new DwnError(
      DwnErrorCode.RecordsPublicAudienceRequestMustBeAnonymous,
      'publicAudience requests must be anonymous and must not include authorization.',
    );
  }

  if (message.descriptor.permissionGrantId !== undefined) {
    throw new DwnError(
      DwnErrorCode.RecordsPublicAudienceRequestMustBeAnonymous,
      'publicAudience requests must not include permissionGrantId.',
    );
  }

  if ('includeReplicationSupport' in message.descriptor && message.descriptor.includeReplicationSupport !== undefined) {
    throw new DwnError(
      DwnErrorCode.RecordsPublicAudienceRequestMustBeAnonymous,
      'publicAudience requests must not include includeReplicationSupport.',
    );
  }

  const { filter } = message.descriptor;
  if (typeof filter.module !== 'string' || filter.module.length === 0) {
    throw new DwnError(
      DwnErrorCode.RecordsPublicAudienceFilterInvalid,
      'publicAudience requests require an exact filter.module.',
    );
  }
  validateModuleUrlNormalized(filter.module);

  if (filter.schema !== undefined) {
    validateSchemaUrlNormalized(filter.schema);
  }

  if (typeof filter.modulePath !== 'string' || filter.modulePath.length === 0) {
    throw new DwnError(
      DwnErrorCode.RecordsPublicAudienceFilterInvalid,
      'publicAudience requests require an exact filter.modulePath.',
    );
  }

  if (typeof filter.parentId !== 'string' || filter.parentId.length === 0) {
    throw new DwnError(
      DwnErrorCode.RecordsPublicAudienceFilterInvalid,
      'publicAudience requests require a single string filter.parentId.',
    );
  }

  if (message.descriptor.method === DwnMethodName.Read && (typeof filter.recordId !== 'string' || filter.recordId.length === 0)) {
    throw new DwnError(
      DwnErrorCode.RecordsPublicAudienceFilterInvalid,
      'publicAudience RecordsRead requests require an exact filter.recordId.',
    );
  }

  if (filter.published !== undefined) {
    throw new DwnError(
      DwnErrorCode.RecordsPublicAudienceFilterInvalid,
      'publicAudience requests must not specify filter.published.',
    );
  }

  if (filter.datePublished !== undefined) {
    throw new DwnError(
      DwnErrorCode.RecordsPublicAudienceFilterInvalid,
      'publicAudience requests must not specify filter.datePublished.',
    );
  }

  if (
    'dateSort' in message.descriptor &&
    (message.descriptor.dateSort === DateSort.PublishedAscending || message.descriptor.dateSort === DateSort.PublishedDescending)
  ) {
    throw new DwnError(
      DwnErrorCode.RecordsPublicAudienceFilterInvalid,
      'publicAudience requests must not sort by datePublished.',
    );
  }

  if (filter.contextId !== undefined) {
    validateStaticContextId(filter.contextId, filter.parentId, filter.recordId);
  }

  return {
    contextId  : filter.contextId,
    module     : filter.module,
    modulePath : filter.modulePath,
    parentId   : filter.parentId,
    recordId   : filter.recordId,
  };
}

/**
 * Resolves and authorizes the single live, directly published `$publicAudience` root page
 * governing a scoped anonymous member request.
 *
 * Returns `undefined` (callers must map to an opaque `404`) when the module is uninstalled,
 * the requested path is not listed in `$publicAudience`, or the page is missing, deleted,
 * non-latest (e.g., dataless initial ancestry stub), unpublished/withdrawn, or lacks valid
 * disclosures.
 *
 * @throws {DwnError} with `RecordsPublicAudienceFilterInvalid` if `filter.contextId` is
 *         supplied and does not match the proven-public page context.
 */
export async function resolvePublicAudiencePage(input: {
  tenant: string;
  message: PublicAudienceRequestMessage;
  validationStateReader: ValidationStateReader;
}): Promise<ResolvedPublicAudiencePage | undefined> {
  const scope = validatePublicAudienceRequest(input.message);

  let moduleDefinition: ModuleDefinition;
  try {
    moduleDefinition = await input.validationStateReader.fetchModuleDefinition(input.tenant, scope.module);
  } catch (error) {
    if (error instanceof DwnError && error.code === DwnErrorCode.ModuleAuthorizationModuleNotFound) {
      return undefined;
    }
    throw error;
  }

  const rootInfo = getPublicAudienceRootForChild(moduleDefinition, scope.modulePath);
  if (rootInfo === undefined || rootInfo.rootRuleSet.$publishable !== true) {
    return undefined;
  }

  const page = await fetchEligiblePublicAudiencePage({
    module                : scope.module,
    pageId                : scope.parentId,
    rootPath              : rootInfo.rootPath,
    tenant                : input.tenant,
    validationStateReader : input.validationStateReader,
  });
  if (page === undefined) {
    return undefined;
  }

  if (scope.contextId !== undefined) {
    const matchesPageContext = scope.contextId === page.contextId;
    const matchesChildContext = scope.recordId !== undefined && scope.contextId === `${page.contextId}/${scope.recordId}`;
    if (!matchesPageContext && !matchesChildContext) {
      throw new DwnError(
        DwnErrorCode.RecordsPublicAudienceFilterInvalid,
        `publicAudience filter.contextId '${scope.contextId}' does not match page context '${page.contextId}'.`,
      );
    }
  }

  return {
    audienceKeyId : page.encryption!.publicAudience!.keyId,
    memberPath    : scope.modulePath,
    module        : scope.module,
    page,
    pageContextId : page.contextId,
    pageId        : page.recordId,
    rootPath      : rootInfo.rootPath,
  };
}

/**
 * Rechecks whether a previously resolved `$publicAudience` root page is still live and
 * directly published with valid disclosures. Used after selection, after subscription
 * registration, and on every replayed or live subscription event.
 */
export async function isPublicAudiencePageEligible(
  tenant: string,
  resolvedPage: ResolvedPublicAudiencePage,
  validationStateReader: ValidationStateReader,
): Promise<boolean> {
  const page = await fetchEligiblePublicAudiencePage({
    expectedAudienceKeyId : resolvedPage.audienceKeyId,
    expectedPageContextId : resolvedPage.pageContextId,
    module                : resolvedPage.module,
    pageId                : resolvedPage.pageId,
    rootPath              : resolvedPage.rootPath,
    tenant,
    validationStateReader,
  });
  return page !== undefined;
}

/**
 * Verifies that a child `RecordsWriteMessage` belongs to the exact resolved page scope
 * (`module`, `modulePath`, `parentId`, `contextId === page.contextId + '/' + recordId`)
 * and carries the single matching `publicAudience` keyEncryption tuple.
 */
export function matchesPublicAudienceMember(
  recordsWrite: RecordsWriteMessage,
  resolvedPage: ResolvedPublicAudiencePage,
): boolean {
  if (
    recordsWrite.descriptor.module !== resolvedPage.module ||
    recordsWrite.descriptor.modulePath !== resolvedPage.memberPath ||
    recordsWrite.descriptor.parentId !== resolvedPage.pageId ||
    recordsWrite.contextId !== `${resolvedPage.pageContextId}/${recordsWrite.recordId}`
  ) {
    return false;
  }

  const publicAudienceEntries = recordsWrite.encryption?.keyEncryption.filter(
    (entry): entry is PublicAudienceKeyEncryption => entry.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME,
  );
  if (publicAudienceEntries === undefined || publicAudienceEntries.length !== 1) {
    return false;
  }

  const [entry] = publicAudienceEntries;
  return entry.module === resolvedPage.module
    && entry.rootPath === resolvedPage.rootPath
    && entry.rootContextId === resolvedPage.pageContextId
    && entry.keyId === resolvedPage.audienceKeyId;
}

/**
 * Builds the exact store or event-log filter for listed direct children of a resolved
 * `$publicAudience` root page without injecting `published: true`.
 */
export function buildPublicAudienceChildFilter(input: {
  filter: RecordsFilter;
  resolvedPage: ResolvedPublicAudiencePage;
  purpose: 'snapshot' | 'event';
  dateSort?: DateSort;
}): Filter {
  const { dateSort, filter, purpose, resolvedPage } = input;
  const converted = Records.convertFilter(filter, purpose === 'snapshot' ? dateSort : undefined);
  const effectiveContextId = filter.contextId ?? resolvedPage.pageContextId;
  const result: Filter = {
    ...converted,
    interface  : DwnInterfaceName.Records,
    method     : purpose === 'snapshot' ? DwnMethodName.Write : [DwnMethodName.Write, DwnMethodName.Delete],
    module     : resolvedPage.module,
    modulePath : resolvedPage.memberPath,
    parentId   : resolvedPage.pageId,
    contextId  : { subtree: effectiveContextId },
  };
  if (purpose === 'snapshot') {
    result.isLatestBaseState = true;
  }
  return result;
}

/**
 * Builds the internal event-log watch filter that wakes a scoped subscription whenever
 * the governing `$publicAudience` root page is updated or deleted.
 */
export function buildPublicAudienceParentWatchFilter(pageId: string): Filter {
  return {
    interface : DwnInterfaceName.Records,
    recordId  : pageId,
  };
}

function validateStaticContextId(contextId: string, parentId: string, recordId: string | undefined): void {
  const segments = contextId.split('/');
  if (
    segments.length > DwnConstant.maxRecordNestingDepth ||
    segments.some((segment): boolean => segment.length === 0)
  ) {
    throw new DwnError(
      DwnErrorCode.RecordsPublicAudienceFilterInvalid,
      `publicAudience filter.contextId '${contextId}' is malformed or exceeds maximum nesting depth.`,
    );
  }

  const endsWithParent = segments.at(-1) === parentId;
  const endsWithParentAndChild = recordId !== undefined && recordId.length > 0
    && segments.length >= 2
    && segments.at(-2) === parentId
    && segments.at(-1) === recordId;

  if (!endsWithParent && !endsWithParentAndChild) {
    throw new DwnError(
      DwnErrorCode.RecordsPublicAudienceFilterInvalid,
      `publicAudience filter.contextId '${contextId}' must target parentId '${parentId}'.`,
    );
  }
}

async function fetchEligiblePublicAudiencePage(input: {
  tenant: string;
  module: string;
  rootPath: string;
  pageId: string;
  expectedPageContextId?: string;
  expectedAudienceKeyId?: string;
  validationStateReader: ValidationStateReader;
}): Promise<RecordsWriteMessage | undefined> {
  const latestState = await input.validationStateReader.fetchLatestRecordState(input.tenant, input.pageId);
  if (latestState === undefined || !Records.isRecordsWrite(latestState)) {
    return undefined;
  }

  const contextMatches = (latestState.contextId === input.pageId || latestState.contextId.endsWith(`/${input.pageId}`))
    && (input.expectedPageContextId === undefined || latestState.contextId === input.expectedPageContextId);
  const { encryption } = latestState;
  if (
    latestState.recordId !== input.pageId ||
    latestState.descriptor.published !== true ||
    latestState.descriptor.module !== input.module ||
    latestState.descriptor.modulePath !== input.rootPath ||
    Message.getAuthor(latestState) !== input.tenant ||
    !contextMatches ||
    encryption?.publicAudience === undefined ||
    encryption.disclosedCek === undefined ||
    encryption.disclosedAudienceKey === undefined ||
    (input.expectedAudienceKeyId !== undefined && encryption.publicAudience.keyId !== input.expectedAudienceKeyId)
  ) {
    return undefined;
  }

  try {
    await Encryption.validateEncryptionIntegrity(encryption);
  } catch {
    return undefined;
  }

  return latestState;
}
