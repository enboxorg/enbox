import type { ContextKeyEncryption, RecordsWriteMessage } from '@enbox/dwn-sdk-js';

import { CONTEXT_DERIVATION_SCHEME } from '@enbox/dwn-sdk-js';

/**
 * Snapshot of a record's effective public visibility:
 * `'direct'` (`published === true`), `'inherited'` (covered by a published ancestor),
 * `'private'` (neither), or `'unknown'` (proper-ancestor `context` wrap without evaluated ancestry).
 *
 * @beta
 */
export type EffectivePublicVisibility = 'direct' | 'inherited' | 'private' | 'unknown';

/** Shared immutable empty ancestor list returned when no covering published ancestors apply. */
export const EMPTY_PUBLISHED_ANCESTORS: readonly RecordsWriteMessage[] = Object.freeze([]);

/**
 * Filters a reply-level `publishedAncestors` list to the deduplicated published ancestors covering `record`.
 * Preserves `undefined` when ancestry was not evaluated.
 */
export function filterCoveringPublishedAncestors(
  record: Pick<RecordsWriteMessage, 'contextId' | 'encryption'> | undefined,
  publishedAncestors: readonly RecordsWriteMessage[] | undefined,
): readonly RecordsWriteMessage[] | undefined {
  if (publishedAncestors === undefined) {
    return undefined;
  }
  const recordContextId = record?.contextId;
  const keyEncryption = record?.encryption?.keyEncryption;
  if (publishedAncestors.length === 0 || !recordContextId || keyEncryption === undefined) {
    return EMPTY_PUBLISHED_ANCESTORS;
  }
  const contextEntries = keyEncryption.filter(
    (entry): entry is ContextKeyEncryption => entry.derivationScheme === CONTEXT_DERIVATION_SCHEME,
  );
  if (contextEntries.length === 0) {
    return EMPTY_PUBLISHED_ANCESTORS;
  }

  const seen = new Set<string>();
  const covering = publishedAncestors.filter((ancestor): boolean => {
    const { contextId, descriptor, encryption } = ancestor;
    const contextKeyId = encryption?.contextKey?.keyId;
    const publicKeys = encryption?.publicKeys;
    const covers = !seen.has(ancestor.recordId)
      && descriptor.published === true
      && Boolean(contextId)
      && recordContextId.startsWith(`${contextId}/`)
      && contextKeyId !== undefined
      && publicKeys !== undefined
      && publicKeys.length > 0
      && publicKeys.every((key): boolean => key.keyId === contextKeyId)
      && contextEntries.some((entry): boolean =>
        entry.module === descriptor.module
        && entry.contextPath === descriptor.modulePath
        && entry.contextId === contextId
        && entry.keyId === contextKeyId
      );
    if (covers) {
      seen.add(ancestor.recordId);
    }
    return covers;
  });

  return covering.length === 0 ? EMPTY_PUBLISHED_ANCESTORS : Object.freeze(covering);
}

/** Computes the effective public visibility snapshot for a `Record` or `ReadOnlyRecord`. */
export function computeEffectivePublicVisibility(params: {
  deleted?: boolean;
  published?: boolean;
  contextId?: string;
  encryption?: RecordsWriteMessage['encryption'];
  publishedAncestors?: readonly RecordsWriteMessage[];
}): EffectivePublicVisibility {
  if (params.deleted === true) { return 'private'; }
  if (params.published === true) { return 'direct'; }
  if (params.publishedAncestors !== undefined) {
    return params.publishedAncestors.length > 0 ? 'inherited' : 'private';
  }
  const { contextId, encryption } = params;
  const canInherit = Boolean(contextId) && encryption?.keyEncryption.some((entry): boolean =>
    entry.derivationScheme === CONTEXT_DERIVATION_SCHEME
    && entry.contextId.length > 0
    && contextId!.startsWith(`${entry.contextId}/`)
  ) === true;
  return canInherit ? 'unknown' : 'private';
}
