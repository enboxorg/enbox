import type { ModuleDefinition } from '../types/modules-types.js';
import type { RecordsCount } from '../interfaces/records-count.js';
import type { RecordsQuery } from '../interfaces/records-query.js';
import type { ValidationStateReader } from '../types/validation-state-reader.js';
import type { RecordsDeleteMessage, RecordsWriteMessage } from '../types/records-types.js';

import { CONTEXT_DERIVATION_SCHEME } from '../utils/encryption.js';
import { DateSort } from '../types/records-types.js';
import { Messages } from '../utils/messages.js';
import { Records } from '../utils/records.js';
import { DwnError, DwnErrorCode } from './dwn-error.js';
import { getPublishableAncestorPath, getRuleSetAtPath } from '../utils/modules.js';

export type InheritedPublicScope = {
  parentId?: string | string[];
};

type PublishedSubtreeCache = {
  definitions: Map<string, ModuleDefinition | undefined>;
  latestStates: Map<string, RecordsWriteMessage | RecordsDeleteMessage | undefined>;
};

function createPublishedSubtreeCache(): PublishedSubtreeCache {
  return { definitions: new Map(), latestStates: new Map() };
}

async function resolveInheritAncestorPath(
  tenant: string,
  moduleUri: string,
  modulePath: string,
  reader: ValidationStateReader,
  cache: PublishedSubtreeCache,
): Promise<string | undefined> {
  let definition = cache.definitions.get(moduleUri);
  if (!cache.definitions.has(moduleUri)) {
    try {
      definition = await reader.fetchModuleDefinition(tenant, moduleUri);
    } catch (error) {
      if (!(error instanceof DwnError && error.code === DwnErrorCode.ModuleAuthorizationModuleNotFound)) {
        throw error;
      }
      definition = undefined;
    }
    cache.definitions.set(moduleUri, definition);
  }
  if (definition === undefined || getRuleSetAtPath(modulePath, definition.structure)?.$publishable !== 'inherit') {
    return undefined;
  }
  return getPublishableAncestorPath(definition, modulePath);
}

async function fetchLivePublishedAncestor(
  tenant: string,
  ancestorRecordId: string,
  expectedModule: string,
  expectedPath: string,
  expectedContextId: string,
  reader: ValidationStateReader,
  cache: PublishedSubtreeCache,
): Promise<RecordsWriteMessage | undefined> {
  let latest = cache.latestStates.get(ancestorRecordId);
  if (!cache.latestStates.has(ancestorRecordId)) {
    latest = await reader.fetchLatestRecordState(tenant, ancestorRecordId);
    cache.latestStates.set(ancestorRecordId, latest);
  }
  if (
    latest === undefined ||
    !Records.isRecordsWrite(latest) ||
    latest.descriptor.published !== true ||
    latest.descriptor.module !== expectedModule ||
    latest.descriptor.modulePath !== expectedPath ||
    latest.contextId !== expectedContextId
  ) {
    return undefined;
  }
  const contextKeyId = latest.encryption?.contextKey?.keyId;
  const publicKeys = latest.encryption?.publicKeys;
  if (contextKeyId === undefined || publicKeys === undefined || !publicKeys.some((pk): boolean => pk.keyId === contextKeyId)) {
    return undefined;
  }
  return Messages.detachEncodedData(latest).message as RecordsWriteMessage;
}

/**
 * Resolves the live published `$publishable: true` ancestor governing an encrypted
 * `$publishable: 'inherit'` record (at most one ancestor in v1 single-root modules).
 */
export async function resolvePublishedAncestors(input: {
  tenant: string;
  record: RecordsWriteMessage;
  validationStateReader: ValidationStateReader;
  cache?: PublishedSubtreeCache;
}): Promise<RecordsWriteMessage[]> {
  const { tenant, record, validationStateReader } = input;
  if (record.encryption === undefined) {
    return [];
  }
  const cache = input.cache ?? createPublishedSubtreeCache();
  const { module: moduleUri, modulePath } = record.descriptor;
  const ancestorPath = await resolveInheritAncestorPath(tenant, moduleUri, modulePath, validationStateReader, cache);
  if (ancestorPath === undefined) {
    return [];
  }

  const contextSegments = record.contextId.split('/');
  const ancestorDepth = ancestorPath.split('/').length;
  if (contextSegments.length !== modulePath.split('/').length) {
    return [];
  }

  const ancestorContextId = contextSegments.slice(0, ancestorDepth).join('/');
  const ancestor = await fetchLivePublishedAncestor(
    tenant, contextSegments[ancestorDepth - 1], moduleUri, ancestorPath, ancestorContextId, validationStateReader, cache,
  );
  if (ancestor === undefined) {
    return [];
  }

  const ancestorKeyId = ancestor.encryption!.contextKey!.keyId;
  const hasMatchingWrap = record.encryption.keyEncryption.some((entry): boolean =>
    entry.derivationScheme === CONTEXT_DERIVATION_SCHEME &&
    entry.module === moduleUri &&
    entry.contextPath === ancestorPath &&
    entry.contextId === ancestorContextId &&
    entry.keyId === ancestorKeyId
  );
  return hasMatchingWrap ? [ancestor] : [];
}

/** Resolves and deduplicates live published ancestors across a batch of records. */
export async function resolvePublishedAncestorsForRecords(input: {
  tenant: string;
  records: readonly RecordsWriteMessage[];
  validationStateReader: ValidationStateReader;
}): Promise<RecordsWriteMessage[]> {
  const cache = createPublishedSubtreeCache();
  const byRecordId = new Map<string, RecordsWriteMessage>();

  for (const record of input.records) {
    const ancestors = await resolvePublishedAncestors({
      tenant                : input.tenant,
      record,
      validationStateReader : input.validationStateReader,
      cache,
    });
    for (const ancestor of ancestors) {
      byRecordId.set(ancestor.recordId, ancestor);
    }
  }
  return [...byRecordId.values()];
}

function isContextIdCompatible(parentContextId: string, filterContextId: string): boolean {
  return parentContextId === filterContextId ||
    parentContextId.startsWith(`${filterContextId}/`) ||
    filterContextId.startsWith(`${parentContextId}/`);
}

async function resolveLivePublishedParentIds(input: {
  tenant: string;
  parentIds: readonly string[];
  moduleUri: string;
  modulePath: string;
  ancestorPath: string;
  filterContextId?: string;
  reader: ValidationStateReader;
  cache: PublishedSubtreeCache;
}): Promise<string[]> {
  const { tenant, parentIds, moduleUri, modulePath, ancestorPath, filterContextId, reader, cache } = input;
  const expectedParentPath = modulePath.split('/').slice(0, -1).join('/');
  const ancestorDepth = ancestorPath.split('/').length;
  const liveParentIds: string[] = [];

  for (const parentId of parentIds) {
    const parentInitial = await reader.fetchInitialWrite(tenant, parentId);
    if (
      parentInitial === undefined ||
      parentInitial.descriptor.module !== moduleUri ||
      parentInitial.descriptor.modulePath !== expectedParentPath ||
      (filterContextId !== undefined && !isContextIdCompatible(parentInitial.contextId, filterContextId)) ||
      await reader.isRecordPruned(tenant, parentId)
    ) {
      continue;
    }
    const parentSegments = parentInitial.contextId.split('/');
    const ancestorContextId = parentSegments.slice(0, ancestorDepth).join('/');
    const ancestor = await fetchLivePublishedAncestor(
      tenant, parentSegments[ancestorDepth - 1], moduleUri, ancestorPath, ancestorContextId, reader, cache,
    );
    if (ancestor !== undefined) {
      liveParentIds.push(parentId);
    }
  }
  return liveParentIds;
}

/**
 * Resolves the live inherited-public `published: false` widening scope for a `RecordsQuery` or
 * `RecordsCount` request targeting a `$publishable: 'inherit'` path, or `undefined` when no
 * widening applies.
 */
export async function resolveInheritedPublicScopeForCollection(input: {
  tenant: string;
  request: RecordsQuery | RecordsCount;
  visibility: 'nonOwner' | 'owner' | 'published';
  validationStateReader: ValidationStateReader;
}): Promise<InheritedPublicScope | undefined> {
  const { tenant, request, visibility, validationStateReader } = input;
  if (visibility === 'owner') {
    return undefined;
  }
  const descriptor = request.message.descriptor;
  const { filter } = descriptor;
  const dateSort = 'dateSort' in descriptor ? descriptor.dateSort : undefined;
  if (
    filter.published !== undefined ||
    filter.datePublished !== undefined ||
    dateSort === DateSort.PublishedAscending ||
    dateSort === DateSort.PublishedDescending ||
    filter.module === undefined ||
    filter.modulePath === undefined ||
    (filter.contextId === undefined && filter.parentId === undefined)
  ) {
    return undefined;
  }

  const cache = createPublishedSubtreeCache();
  const ancestorPath = await resolveInheritAncestorPath(tenant, filter.module, filter.modulePath, validationStateReader, cache);
  if (ancestorPath === undefined) {
    return undefined;
  }

  if (filter.parentId !== undefined) {
    const parentIds = Array.isArray(filter.parentId) ? filter.parentId : [filter.parentId];
    const liveParentIds = await resolveLivePublishedParentIds({
      tenant, parentIds, moduleUri       : filter.module, modulePath      : filter.modulePath,
      ancestorPath, filterContextId : filter.contextId, reader          : validationStateReader, cache,
    });
    if (liveParentIds.length === 0) {
      return undefined;
    }
    return { parentId: liveParentIds.length === 1 ? liveParentIds[0] : liveParentIds };
  }

  const contextSegments = filter.contextId!.split('/');
  const ancestorDepth = ancestorPath.split('/').length;
  if (contextSegments.length < ancestorDepth || contextSegments.length > filter.modulePath.split('/').length) {
    return undefined;
  }
  const ancestorContextId = contextSegments.slice(0, ancestorDepth).join('/');
  const ancestor = await fetchLivePublishedAncestor(
    tenant, contextSegments[ancestorDepth - 1], filter.module, ancestorPath, ancestorContextId, validationStateReader, cache,
  );
  return ancestor === undefined ? undefined : {};
}
