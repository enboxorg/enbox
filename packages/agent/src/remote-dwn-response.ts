import type { DidResolver } from '@enbox/dids';
import type {
  GenericMessage,
  GenericMessageReply,
  ModulesQueryMessage,
  ModulesQueryReply,
  RecordsDeleteMessage,
  RecordsFilter,
  RecordsQueryMessage,
  RecordsQueryReply,
  RecordsQueryReplyEntry,
  RecordsReadMessage,
  RecordsReadReply,
  RecordsSubscribeMessage,
  RecordsSubscribeReply,
  RecordsWriteMessage,
} from '@enbox/dwn-sdk-js';

import {
  authenticate,
  Cid,
  DateSort,
  DwnInterfaceName,
  DwnMethodName,
  Encoder,
  FilterUtility,
  Message,
  ModulesConfigure,
  PermissionConditionPublication,
  PermissionGrant,
  PermissionScopeMatcher,
  PermissionsModule,
  Records,
  RecordsDelete,
  RecordsWrite,
} from '@enbox/dwn-sdk-js';

/**
 * Verifies signed artifacts carried by a remote DWN response.
 *
 * This establishes artifact authorship, signed-field integrity, request-filter
 * membership, disclosed publication authority (`targetDid` or embedded
 * `authorDelegatedGrant`), encrypted child ancestor binding, and record-data
 * integrity. It cannot prove freshness (non-withdrawal or non-revocation of
 * grants) or completeness of a serving remote; those guarantees require a
 * tenant-authenticated feed head or admission receipt.
 */
export async function verifyRemoteDwnResponse({
  didResolver,
  message,
  reply,
  targetDid,
}: {
  didResolver: DidResolver;
  message: GenericMessage;
  reply: GenericMessageReply;
  targetDid: string;
}): Promise<void> {
  const { interface: messageInterface, method } = message.descriptor;

  if (messageInterface === DwnInterfaceName.Modules && method === DwnMethodName.Query) {
    await verifyModulesQueryReply({
      didResolver,
      message : message as ModulesQueryMessage,
      reply   : reply as ModulesQueryReply,
      targetDid,
    });
  } else if (messageInterface === DwnInterfaceName.Records && method === DwnMethodName.Query) {
    await verifyRecordsCollectionReply({
      didResolver,
      message : message as RecordsQueryMessage,
      reply   : reply as RecordsQueryReply,
      targetDid,
    });
  } else if (messageInterface === DwnInterfaceName.Records && method === DwnMethodName.Subscribe) {
    await verifyRecordsSubscribeReply({
      didResolver,
      message : message as RecordsSubscribeMessage,
      reply   : reply as RecordsSubscribeReply,
      targetDid,
    });
  } else if (messageInterface === DwnInterfaceName.Records && method === DwnMethodName.Read) {
    await verifyRecordsReadReply({
      didResolver,
      message : message as RecordsReadMessage,
      reply   : reply as RecordsReadReply,
      targetDid,
    });
  }
}

async function verifyModulesQueryReply({
  didResolver,
  message,
  reply,
  targetDid,
}: {
  didResolver: DidResolver;
  message: ModulesQueryMessage;
  reply: ModulesQueryReply;
  targetDid: string;
}): Promise<void> {
  const entries = reply.entries ?? [];
  if (reply.status.code !== 200 && entries.length > 0) {
    throw verificationError(`ModulesQuery response used status ${reply.status.code} with entries`);
  }

  const requestedModule = message.descriptor.filter?.module;
  if (requestedModule !== undefined && entries.length > 1) {
    throw verificationError(`remote returned multiple configurations for module '${requestedModule}'`);
  }

  for (const entry of entries) {
    const module = await ModulesConfigure.parse(entry);
    await authenticate(entry.authorization, didResolver);

    if (module.signer !== targetDid) {
      throw verificationError(
        `module '${entry.descriptor.definition.module}' was signed by '${module.signer ?? 'an unknown DID'}' instead of '${targetDid}'`
      );
    }
    if (requestedModule !== undefined && entry.descriptor.definition.module !== requestedModule) {
      throw verificationError(
        `remote returned module '${entry.descriptor.definition.module}' while '${requestedModule}' was requested`
      );
    }
    if (message.authorization === undefined && entry.descriptor.definition.published !== true) {
      throw verificationError(`anonymous query returned unpublished module '${entry.descriptor.definition.module}'`);
    }
  }
}

async function verifyRecordsCollectionReply({
  didResolver,
  message,
  reply,
  targetDid,
}: {
  didResolver: DidResolver;
  message: RecordsQueryMessage | RecordsSubscribeMessage;
  reply: RecordsQueryReply | RecordsSubscribeReply;
  targetDid: string;
}): Promise<void> {
  const entries = reply.entries ?? [];
  const rawAncestors = 'publishedAncestors' in reply ? reply.publishedAncestors : undefined;
  if (reply.status.code !== 200 && (entries.length > 0 || (rawAncestors !== undefined && rawAncestors.length > 0))) {
    throw verificationError(`Records${message.descriptor.method} response used status ${reply.status.code} with entries`);
  }

  const verifiedPublishedAncestors = await verifyPublishedAncestors(rawAncestors, didResolver, targetDid);
  const anonymous = message.authorization === undefined;

  for (const entry of entries) {
    await verifyRecordsWriteEntry({
      anonymous,
      dateSort                  : message.descriptor.dateSort,
      didResolver,
      entry,
      filter                    : message.descriptor.filter,
      requirePublishedPlaintext : anonymous,
      targetDid,
      verifiedPublishedAncestors,
    });
  }
}

async function verifyRecordsSubscribeReply({
  didResolver,
  message,
  reply,
  targetDid,
}: {
  didResolver: DidResolver;
  message: RecordsSubscribeMessage;
  reply: RecordsSubscribeReply;
  targetDid: string;
}): Promise<void> {
  try {
    await verifyRecordsCollectionReply({ didResolver, message, reply, targetDid });
  } catch (error) {
    if (reply.subscription !== undefined) {
      await Promise.allSettled([reply.subscription.close()]);
    }
    throw error;
  }
}

async function verifyRecordsReadReply({
  didResolver,
  message,
  reply,
  targetDid,
}: {
  didResolver: DidResolver;
  message: RecordsReadMessage;
  reply: RecordsReadReply;
  targetDid: string;
}): Promise<void> {
  const entry = reply.entry;
  if (entry === undefined) {
    if (reply.status.code === 200) {
      throw verificationError('successful RecordsRead response did not contain an entry');
    }
    if (reply.publishedAncestors !== undefined && reply.publishedAncestors.length > 0) {
      throw verificationError('RecordsRead response without an entry contained publishedAncestors');
    }
    return;
  }

  const verifiedPublishedAncestors = await verifyPublishedAncestors(reply.publishedAncestors, didResolver, targetDid);

  if (entry.recordsWrite !== undefined && entry.recordsDelete === undefined) {
    await verifyRecordsWriteReadEntry({
      didResolver,
      entry,
      message,
      recordsWriteMessage: entry.recordsWrite,
      reply,
      targetDid,
      verifiedPublishedAncestors,
    });
    return;
  }

  if (entry.recordsDelete !== undefined && entry.recordsWrite === undefined) {
    await verifyRecordsDeleteReadEntry({
      didResolver,
      entry,
      message,
      recordsDeleteMessage: entry.recordsDelete,
      reply,
      targetDid,
      verifiedPublishedAncestors,
    });
    return;
  }

  throw verificationError('RecordsRead entry must contain exactly one RecordsWrite or RecordsDelete');
}

async function verifyRecordsWriteReadEntry({
  didResolver,
  entry,
  message,
  recordsWriteMessage,
  reply,
  targetDid,
  verifiedPublishedAncestors,
}: {
  didResolver: DidResolver;
  entry: NonNullable<RecordsReadReply['entry']>;
  message: RecordsReadMessage;
  recordsWriteMessage: RecordsWriteMessage;
  reply: RecordsReadReply;
  targetDid: string;
  verifiedPublishedAncestors: RecordsWriteMessage[];
}): Promise<void> {
  const recordsWriteEntry: RecordsQueryReplyEntry = {
    ...recordsWriteMessage,
    ...(entry.initialWrite === undefined ? {} : { initialWrite: entry.initialWrite }),
  };
  const recordsWrite = await verifyRecordsWriteEntry({
    allowMissingInitialWrite  : reply.status.code === 410,
    anonymous                 : message.authorization === undefined,
    dateSort                  : message.descriptor.dateSort,
    didResolver,
    entry                     : recordsWriteEntry,
    filter                    : message.descriptor.filter,
    requirePublishedPlaintext : false,
    targetDid,
    verifiedPublishedAncestors,
  });

  if (reply.status.code === 410) {
    if (entry.data !== undefined) {
      throw verificationError(`unavailable RecordsRead response for '${recordsWrite.message.recordId}' contained record data`);
    }
    return;
  }
  if (reply.status.code !== 200) {
    throw verificationError(
      `RecordsRead response for '${recordsWrite.message.recordId}' used status ${reply.status.code} with a RecordsWrite entry`
    );
  }
  if (entry.data === undefined) {
    throw verificationError(`RecordsRead response for '${recordsWrite.message.recordId}' did not contain record data`);
  }

  entry.data = verifiedDataStream(entry.data, recordsWrite.message);
}

/** Preserve cancellation before consumption and while a source read is pending. */
function verifiedDataStream(
  source: ReadableStream<Uint8Array>,
  recordsWrite: RecordsWriteMessage,
): ReadableStream<Uint8Array> {
  let cancelled = false;
  let iterator: AsyncGenerator<Uint8Array> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  return new ReadableStream<Uint8Array>({
    async pull(controller): Promise<void> {
      reader ??= source.getReader();
      iterator ??= verifyDataStream(reader, recordsWrite, (): boolean => cancelled);
      const { done, value } = await iterator.next();
      if (cancelled) {
        return;
      }
      if (done) {
        controller.close();
      } else {
        controller.enqueue(value);
      }
    },
    async cancel(): Promise<void> {
      cancelled = true;
      if (reader === undefined) {
        await source.cancel();
      } else {
        try {
          await reader.cancel();
        } finally {
          await iterator?.return(undefined);
        }
      }
    },
  }, { highWaterMark: 0 });
}

async function verifyRecordsDeleteReadEntry({
  didResolver,
  entry,
  message,
  recordsDeleteMessage,
  reply,
  targetDid,
  verifiedPublishedAncestors,
}: {
  didResolver: DidResolver;
  entry: NonNullable<RecordsReadReply['entry']>;
  message: RecordsReadMessage;
  recordsDeleteMessage: RecordsDeleteMessage;
  reply: RecordsReadReply;
  targetDid: string;
  verifiedPublishedAncestors: RecordsWriteMessage[];
}): Promise<void> {
  if (entry.initialWrite === undefined) {
    throw verificationError('RecordsRead response containing a RecordsDelete did not include its initial RecordsWrite');
  }
  if (entry.data !== undefined) {
    throw verificationError('RecordsRead response containing a RecordsDelete also contained record data');
  }
  if (reply.status.code !== 404) {
    throw verificationError(`RecordsRead response used status ${reply.status.code} with a RecordsDelete entry`);
  }

  assertDeleteFilterVerifiable(message);

  const recordsDelete = await verifyRecordsDelete(recordsDeleteMessage, didResolver);
  const initialWrite = await verifyInitialWrite(entry.initialWrite, didResolver, targetDid);
  if (recordsDelete.message.descriptor.recordId !== initialWrite.message.recordId) {
    throw verificationError(
      `RecordsDelete for '${recordsDelete.message.descriptor.recordId}' was paired with initial write '${initialWrite.message.recordId}'`
    );
  }

  const indexes = recordsDelete.constructIndexes(initialWrite.message, initialWrite.message);
  if (!FilterUtility.matchFilter(indexes, Records.convertFilter(message.descriptor.filter))) {
    throw verificationError(`RecordsDelete '${recordsDelete.message.descriptor.recordId}' does not match the RecordsRead filter`);
  }

  if (message.authorization === undefined && initialWrite.message.encryption !== undefined) {
    assertAnonymousEncryptedPublicAccess({
      recordId                  : initialWrite.message.recordId,
      recordsWrite              : initialWrite.message,
      requiresDirectPublication : false,
      verifiedPublishedAncestors,
    });
  }
}

async function verifyRecordsWriteEntry({
  didResolver,
  entry,
  filter,
  dateSort,
  anonymous = false,
  requirePublishedPlaintext = false,
  allowMissingInitialWrite = false,
  targetDid,
  verifiedPublishedAncestors,
}: {
  didResolver: DidResolver;
  entry: RecordsQueryReplyEntry;
  filter: RecordsFilter;
  dateSort?: RecordsQueryMessage['descriptor']['dateSort'];
  anonymous?: boolean;
  requirePublishedPlaintext?: boolean;
  allowMissingInitialWrite?: boolean;
  targetDid: string;
  verifiedPublishedAncestors: RecordsWriteMessage[];
}): Promise<RecordsWrite> {
  const recordsWrite = await verifyRecordsWrite(entry, didResolver);
  await verifyInitialWriteAttachment({ allowMissingInitialWrite, didResolver, entry, recordsWrite, targetDid });
  await verifyEncryptedWritePublicKeysAuthority(recordsWrite, targetDid);

  const indexes = await recordsWrite.constructIndexes(true);
  if (!FilterUtility.matchFilter(indexes, Records.convertFilter(filter, dateSort))) {
    throw verificationError(`RecordsWrite '${entry.recordId}' does not match the request filter`);
  }

  if (anonymous) {
    if (recordsWrite.message.encryption === undefined) {
      if (requirePublishedPlaintext && recordsWrite.message.descriptor.published !== true) {
        throw verificationError(`anonymous query returned unpublished RecordsWrite '${entry.recordId}'`);
      }
    } else {
      assertAnonymousEncryptedPublicAccess({
        recordId                  : entry.recordId,
        recordsWrite              : recordsWrite.message,
        requiresDirectPublication : filterRequiresDirectPublication(filter, dateSort),
        verifiedPublishedAncestors,
      });
    }
  }

  if (entry.encodedData !== undefined) {
    await verifyDataBytes(Encoder.base64UrlToBytes(entry.encodedData), recordsWrite.message);
  }

  return recordsWrite;
}

async function verifyInitialWriteAttachment({
  allowMissingInitialWrite,
  didResolver,
  entry,
  recordsWrite,
  targetDid,
}: {
  allowMissingInitialWrite: boolean;
  didResolver: DidResolver;
  entry: RecordsQueryReplyEntry;
  recordsWrite: RecordsWrite;
  targetDid: string;
}): Promise<void> {
  if (await recordsWrite.isInitialWrite()) {
    if (entry.initialWrite !== undefined) {
      throw verificationError(`initial RecordsWrite '${entry.recordId}' contained a redundant initialWrite attachment`);
    }
    return;
  }

  if (entry.initialWrite === undefined) {
    if (allowMissingInitialWrite) {
      return;
    }
    throw verificationError(`updated RecordsWrite '${entry.recordId}' did not include its initial write`);
  }

  const initialWrite = await verifyInitialWrite(entry.initialWrite, didResolver, targetDid);
  if (initialWrite.message.recordId !== recordsWrite.message.recordId ||
      initialWrite.message.contextId !== recordsWrite.message.contextId) {
    throw verificationError(`updated RecordsWrite '${entry.recordId}' does not match its attached initial write`);
  }
  RecordsWrite.verifyEqualityOfImmutableProperties(initialWrite.message, recordsWrite.message);
}

/**
 * Verifies every header in `publishedAncestors` against `didResolver` and `targetDid`
 * (or an embedded `authorDelegatedGrant` signed by `targetDid`).
 */
async function verifyPublishedAncestors(
  publishedAncestors: RecordsWriteMessage[] | undefined,
  didResolver: DidResolver,
  targetDid: string,
): Promise<RecordsWriteMessage[]> {
  if (publishedAncestors === undefined) {
    return [];
  }
  if (!Array.isArray(publishedAncestors)) {
    throw verificationError('publishedAncestors must be an array');
  }

  const verified: RecordsWriteMessage[] = [];
  const seenRecordIds = new Set<string>();
  for (const ancestor of publishedAncestors) {
    const parsedAncestor = await verifyRecordsWrite(ancestor, didResolver);
    if (seenRecordIds.has(parsedAncestor.message.recordId)) {
      throw verificationError(`publishedAncestors contained duplicate recordId '${parsedAncestor.message.recordId}'`);
    }
    seenRecordIds.add(parsedAncestor.message.recordId);

    await verifyPublicDisclosureAuthority(parsedAncestor, targetDid);
    verified.push(parsedAncestor.message);
  }

  return verified;
}

/**
 * Enforces public-disclosure authority on any encrypted `RecordsWrite` carrying `publicKeys`
 * (or marked `published: true`), across both signed and unsigned responses.
 */
async function verifyEncryptedWritePublicKeysAuthority(
  recordsWrite: RecordsWrite,
  targetDid: string,
): Promise<void> {
  const encryption = recordsWrite.message.encryption;
  if (encryption === undefined) {
    return;
  }

  if (encryption.publicKeys !== undefined) {
    await verifyPublicDisclosureAuthority(recordsWrite, targetDid);
    return;
  }

  if (recordsWrite.message.descriptor.published === true) {
    throw verificationError(
      `encrypted published RecordsWrite '${recordsWrite.message.recordId}' is missing encryption.publicKeys`
    );
  }
}

/**
 * Verifies that an encrypted `RecordsWrite` disclosing `publicKeys` is published, carries valid
 * `publicKeys` matching `contextKey.keyId`, and was authorized either directly by `targetDid` or
 * via a valid embedded `authorDelegatedGrant` signed directly by `targetDid`.
 */
async function verifyPublicDisclosureAuthority(
  recordsWrite: RecordsWrite,
  targetDid: string,
): Promise<void> {
  const { message } = recordsWrite;
  if (message.descriptor.published !== true) {
    throw verificationError(`RecordsWrite '${message.recordId}' discloses publicKeys without descriptor.published === true`);
  }

  const contextKey = message.encryption?.contextKey;
  const publicKeys = message.encryption?.publicKeys;
  if (
    contextKey === undefined ||
    publicKeys === undefined ||
    publicKeys.length === 0 ||
    !publicKeys.every((disclosedKey): boolean => disclosedKey.keyId === contextKey.keyId)
  ) {
    throw verificationError(`RecordsWrite '${message.recordId}' does not have valid publicKeys matching contextKey`);
  }

  const rawGrant = message.authorization.authorDelegatedGrant;
  if (rawGrant === undefined) {
    if (recordsWrite.signer !== targetDid || recordsWrite.author !== targetDid) {
      throw verificationError(
        `published encrypted RecordsWrite '${message.recordId}' was signed by '${recordsWrite.signer ?? 'an unknown DID'}' ` +
        `instead of '${targetDid}'`
      );
    }
    return;
  }

  if (Message.isSignedByAuthorDelegate(rawGrant as RecordsWriteMessage)) {
    throw verificationError(
      `published encrypted RecordsWrite '${message.recordId}' carries a chained authorDelegatedGrant`
    );
  }
  if (
    rawGrant.descriptor.module !== PermissionsModule.uri ||
    rawGrant.descriptor.modulePath !== PermissionsModule.grantPath
  ) {
    throw verificationError(
      `published encrypted RecordsWrite '${message.recordId}' authorDelegatedGrant is not a permissions grant record`
    );
  }
  if (typeof rawGrant.encodedData !== 'string') {
    throw verificationError(
      `published encrypted RecordsWrite '${message.recordId}' authorDelegatedGrant is missing encodedData`
    );
  }
  await verifyDataBytes(Encoder.base64UrlToBytes(rawGrant.encodedData), rawGrant);

  const grant = PermissionGrant.parse(rawGrant);
  if (grant.delegated !== true) {
    throw verificationError(
      `published encrypted RecordsWrite '${message.recordId}' authorDelegatedGrant is not a delegated grant`
    );
  }
  if (grant.grantor !== targetDid || Message.getSigner(rawGrant) !== targetDid || recordsWrite.author !== targetDid) {
    throw verificationError(
      `published encrypted RecordsWrite '${message.recordId}' authorDelegatedGrant was signed by ` +
      `'${grant.grantor}' instead of '${targetDid}'`
    );
  }
  if (grant.grantee !== recordsWrite.signer) {
    throw verificationError(
      `published encrypted RecordsWrite '${message.recordId}' authorDelegatedGrant grantee '${grant.grantee}' ` +
      `does not match signer '${recordsWrite.signer ?? 'an unknown DID'}'`
    );
  }

  const messageTimestamp = message.descriptor.messageTimestamp;
  if (messageTimestamp < grant.dateGranted || messageTimestamp >= grant.dateExpires) {
    throw verificationError(
      `published encrypted RecordsWrite '${message.recordId}' messageTimestamp '${messageTimestamp}' ` +
      `is outside authorDelegatedGrant active window [${grant.dateGranted}, ${grant.dateExpires})`
    );
  }

  if (
    grant.scope.interface !== DwnInterfaceName.Records ||
    grant.scope.method !== DwnMethodName.Write
  ) {
    throw verificationError(
      `published encrypted RecordsWrite '${message.recordId}' authorDelegatedGrant scope must be Records/Write, ` +
      `got ${grant.scope.interface}/${grant.scope.method}`
    );
  }

  if (!PermissionScopeMatcher.matches(grant.scope, {
    module     : message.descriptor.module,
    modulePath : message.descriptor.modulePath,
    contextId  : message.contextId,
  })) {
    throw verificationError(
      `published encrypted RecordsWrite '${message.recordId}' authorDelegatedGrant scope does not cover ` +
      `(${message.descriptor.module}, ${message.descriptor.modulePath}, ${message.contextId})`
    );
  }

  if (grant.conditions?.publication === PermissionConditionPublication.Prohibited) {
    throw verificationError(
      `published encrypted RecordsWrite '${message.recordId}' authorDelegatedGrant prohibits publication`
    );
  }
}

function assertAnonymousEncryptedPublicAccess({
  recordId,
  recordsWrite,
  requiresDirectPublication,
  verifiedPublishedAncestors,
}: {
  recordId: string;
  recordsWrite: RecordsWriteMessage;
  requiresDirectPublication: boolean;
  verifiedPublishedAncestors: RecordsWriteMessage[];
}): void {
  const match = requiresDirectPublication
    ? Records.resolvePublicContextKey(recordsWrite)
    : Records.resolvePublicContextKey(recordsWrite, verifiedPublishedAncestors);

  if (match === undefined) {
    throw verificationError(
      `anonymous response returned encrypted record '${recordId}' without verified ` +
      (requiresDirectPublication ? 'direct publication' : 'direct or inherited publication')
    );
  }
}

function filterRequiresDirectPublication(
  filter: RecordsFilter,
  dateSort?: DateSort,
): boolean {
  return filter.published === true ||
    filter.datePublished !== undefined ||
    dateSort === DateSort.PublishedAscending ||
    dateSort === DateSort.PublishedDescending;
}

async function verifyRecordsWrite(message: RecordsWriteMessage, didResolver: DidResolver): Promise<RecordsWrite> {
  const recordsWrite = await RecordsWrite.parse(message);
  await authenticate(recordsWrite.message.authorization, didResolver, recordsWrite.message.attestation);
  return recordsWrite;
}

async function verifyInitialWrite(
  message: RecordsWriteMessage,
  didResolver: DidResolver,
  targetDid: string,
): Promise<RecordsWrite> {
  const initialWrite = await verifyRecordsWrite(message, didResolver);
  if (!await initialWrite.isInitialWrite()) {
    throw verificationError(`attached initial write for '${message.recordId}' is not an initial RecordsWrite`);
  }
  await verifyEncryptedWritePublicKeysAuthority(initialWrite, targetDid);
  return initialWrite;
}

async function verifyRecordsDelete(message: RecordsDeleteMessage, didResolver: DidResolver): Promise<RecordsDelete> {
  Message.validateJsonSchema(message);
  const recordsDelete = await RecordsDelete.parse(message);
  await authenticate(recordsDelete.message.authorization, didResolver);
  return recordsDelete;
}

async function verifyDataBytes(data: Uint8Array, recordsWrite: RecordsWriteMessage): Promise<void> {
  const dataCid = await Cid.computeDagPbCidFromBytes(data);
  RecordsWrite.validateDataIntegrity(
    recordsWrite.descriptor.dataCid,
    recordsWrite.descriptor.dataSize,
    dataCid,
    data.byteLength,
  );
}

/** Verifies streamed bytes as they are consumed, before allowing a successful end-of-stream. */
async function* verifyDataStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  recordsWrite: RecordsWriteMessage,
  isCancelled: () => boolean,
): AsyncGenerator<Uint8Array> {
  const hashingStream = new TransformStream<Uint8Array, Uint8Array>();
  const hashWriter = hashingStream.writable.getWriter();
  const dataCidPromise = Cid.computeDagPbCidFromStream(hashingStream.readable);
  let dataSize = 0;
  let completed = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (isCancelled()) {
        return;
      }
      if (done) {
        break;
      }

      dataSize += value.byteLength;
      if (dataSize > recordsWrite.descriptor.dataSize) {
        RecordsWrite.validateDataIntegrity(
          recordsWrite.descriptor.dataCid,
          recordsWrite.descriptor.dataSize,
          recordsWrite.descriptor.dataCid,
          dataSize,
        );
      }

      await hashWriter.write(value);
      yield value;
    }

    await hashWriter.close();
    const dataCid = await dataCidPromise;
    RecordsWrite.validateDataIntegrity(
      recordsWrite.descriptor.dataCid,
      recordsWrite.descriptor.dataSize,
      dataCid,
      dataSize,
    );
    completed = true;
  } finally {
    if (!completed) {
      await Promise.allSettled([reader.cancel(), hashWriter.abort()]);
      void dataCidPromise.catch((): void => {});
    }
    reader.releaseLock();
    hashWriter.releaseLock();
  }
}

/** Rejects tombstones that cannot be bound to the request without the deleted record's last write. */
function assertDeleteFilterVerifiable(message: RecordsReadMessage): void {
  if (message.descriptor.dateSort === DateSort.PublishedAscending ||
      message.descriptor.dateSort === DateSort.PublishedDescending) {
    throw verificationError('RecordsDelete cannot be authenticated against a published date sort without its last RecordsWrite');
  }

  const unverifiableProperties: (keyof RecordsFilter)[] = [
    'attester',
    'dataCid',
    'dataFormat',
    'dataSize',
    'datePublished',
    'published',
    'tags',
  ];
  const property = unverifiableProperties.find((name) => message.descriptor.filter[name] !== undefined);

  if (property !== undefined) {
    throw verificationError('RecordsDelete cannot be authenticated against a filter that depends on its last RecordsWrite');
  }
}

function verificationError(detail: string): Error {
  return new Error(`Remote DWN response verification failed: ${detail}.`);
}
