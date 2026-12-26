import type { DidResolver } from '@enbox/dids';
import type { DwnSubscriptionHandler, DwnSubscriptionMessage } from '@enbox/dwn-clients';
import type {
  GenericMessage,
  GenericMessageReply,
  ModuleDefinition,
  ModulesQueryMessage,
  ModulesQueryReply,
  PublicAudienceMemberScope,
  RecordsCountReply,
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
  SubscriptionEvent,
} from '@enbox/dwn-sdk-js';

import type { VerifiedPublicAudienceContext } from './dwn-encryption.js';

import { SubscriptionHandlerTerminalError } from '@enbox/dwn-clients';
import { syncErrorMessage } from './sync-runtime-errors.js';
import {
  authenticate,
  Cid,
  DateSort,
  DwnInterfaceName,
  DwnMethodName,
  Encoder,
  FilterUtility,
  getRuleSetAtPath,
  matchesPublicAudienceMember,
  Message,
  ModulesConfigure,
  Records,
  RecordsDelete,
  RecordsWrite,
} from '@enbox/dwn-sdk-js';

import { verifyAuthenticatedPublishedPublicAudienceRoot } from './dwn-encryption.js';

type VerifiedRecordsWriteEntry = {
  initialWrite?: RecordsWrite;
  recordsWrite: RecordsWrite;
};

/** Verifies an unsigned `publicAudience: true` request targets the verified page and an allowed child path. */
export function assertPublicAudienceRequestMatchesContext(
  targetDid: string,
  message: GenericMessage,
  ctx: VerifiedPublicAudienceContext,
): PublicAudienceMemberScope {
  const { descriptor } = message;
  const isRecordsMethod = descriptor.interface === DwnInterfaceName.Records && (
    descriptor.method === DwnMethodName.Read || descriptor.method === DwnMethodName.Query ||
    descriptor.method === DwnMethodName.Count || descriptor.method === DwnMethodName.Subscribe
  );
  if (!isRecordsMethod) {
    throw verificationError('publicAudienceContext is only valid for Records Read, Query, Count, and Subscribe requests');
  }

  const scopedDescriptor = descriptor as (RecordsReadMessage | RecordsQueryMessage | RecordsSubscribeMessage)['descriptor'];
  if (scopedDescriptor.publicAudience !== true || message.authorization !== undefined) {
    throw verificationError('publicAudienceContext requires an unsigned request with publicAudience: true');
  }
  if (targetDid !== ctx.tenantDid) {
    throw verificationError(`request target '${targetDid}' does not match verified tenant '${ctx.tenantDid}'`);
  }

  const { filter } = scopedDescriptor;
  if (
    filter.module !== ctx.module ||
    filter.parentId !== ctx.rootRecordId ||
    typeof filter.modulePath !== 'string' ||
    !ctx.allowedMemberPaths.includes(filter.modulePath)
  ) {
    throw verificationError(
      `publicAudience request filter (${filter.module}, ${filter.modulePath}, ${String(filter.parentId)}) is outside verified page scope`
    );
  }
  if (
    filter.contextId !== undefined &&
    filter.contextId !== ctx.rootContextId &&
    (typeof filter.recordId !== 'string' || filter.contextId !== `${ctx.rootContextId}/${filter.recordId}`)
  ) {
    throw verificationError(`publicAudience request filter.contextId '${filter.contextId}' does not match verified context '${ctx.rootContextId}'`);
  }

  return {
    audienceKeyId : ctx.keyId,
    memberPath    : filter.modulePath,
    module        : ctx.module,
    pageContextId : ctx.rootContextId,
    pageId        : ctx.rootRecordId,
    rootPath      : ctx.rootPath,
  };
}

/**
 * Verifies signed artifacts carried by a remote DWN response.
 *
 * This establishes artifact authorship, signed-field integrity, request-filter
 * membership, and record-data integrity. It cannot prove that a remote retained
 * every matching message or that a participant-authored record was admitted by
 * the target tenant; those guarantees require a tenant-authenticated feed head
 * or admission receipt.
 */
export async function verifyRemoteDwnResponse({
  didResolver,
  message,
  publicAudienceContext,
  reply,
  targetDid,
}: {
  didResolver: DidResolver;
  message: GenericMessage;
  publicAudienceContext?: VerifiedPublicAudienceContext;
  reply: GenericMessageReply;
  targetDid: string;
}): Promise<void> {
  const publicAudienceScope = resolvePublicAudienceScope(targetDid, message, publicAudienceContext);
  const { interface: messageInterface, method } = message.descriptor;

  if (messageInterface === DwnInterfaceName.Modules && method === DwnMethodName.Query) {
    await verifyModulesQueryReply({ didResolver, message: message as ModulesQueryMessage, reply: reply as ModulesQueryReply, targetDid });
    return;
  }
  if (messageInterface !== DwnInterfaceName.Records) {
    return;
  }

  switch (method) {
    case DwnMethodName.Query:
      await verifyRecordsCollectionReply({
        didResolver, message: message as RecordsQueryMessage, publicAudienceScope, reply: reply as RecordsQueryReply,
      });
      return;
    case DwnMethodName.Subscribe:
      await verifyRecordsSubscribeReply({
        didResolver, message: message as RecordsSubscribeMessage, publicAudienceScope, reply: reply as RecordsSubscribeReply,
      });
      return;
    case DwnMethodName.Read:
      await verifyRecordsReadReply({
        didResolver, message: message as RecordsReadMessage, publicAudienceScope, reply: reply as RecordsReadReply,
      });
      return;
    case DwnMethodName.Count:
      if (publicAudienceScope !== undefined) {
        verifyRecordsCountReply(reply as RecordsCountReply);
      }
      return;
  }
}

function resolvePublicAudienceScope(
  targetDid: string,
  message: GenericMessage,
  publicAudienceContext?: VerifiedPublicAudienceContext,
): PublicAudienceMemberScope | undefined {
  const isPublicAudienceRequest = (message.descriptor as { publicAudience?: true }).publicAudience === true;
  if (isPublicAudienceRequest && publicAudienceContext === undefined) {
    throw verificationError('publicAudience response requires a verified publicAudienceContext');
  }
  if (publicAudienceContext === undefined) {
    return undefined;
  }
  return assertPublicAudienceRequestMatchesContext(targetDid, message, publicAudienceContext);
}

function verifyRecordsCountReply(countReply: RecordsCountReply): void {
  if (countReply.status.code !== 200 && countReply.count !== undefined) {
    throw verificationError(`RecordsCount response used status ${countReply.status.code} with a count`);
  }
  if (countReply.status.code === 200 && (typeof countReply.count !== 'number' || !Number.isInteger(countReply.count) || countReply.count < 0)) {
    throw verificationError('successful RecordsCount response did not contain a valid non-negative integer count');
  }
}

/**
 * Wraps a subscription listener to authenticate live `publicAudience: true` events in arrival order.
 * On failure it fences subsequent frames, notifies `handler`, and throws {@link SubscriptionHandlerTerminalError}.
 */
export function createVerifiedPublicAudienceSubscriptionHandler({
  didResolver,
  handler,
  message,
  publicAudienceContext,
  targetDid,
}: {
  didResolver: DidResolver;
  handler: DwnSubscriptionHandler;
  message: RecordsSubscribeMessage;
  publicAudienceContext: VerifiedPublicAudienceContext;
  targetDid: string;
}): DwnSubscriptionHandler {
  const scope = assertPublicAudienceRequestMatchesContext(targetDid, message, publicAudienceContext);
  let terminated = false;
  let queue: Promise<void> = Promise.resolve();

  const invokeConsumer = async (msg: DwnSubscriptionMessage): Promise<void> => {
    try {
      await handler(msg);
    } catch (error) {
      if (error instanceof SubscriptionHandlerTerminalError) {
        terminated = true;
      }
      throw error;
    }
  };

  return (subscriptionMessage: DwnSubscriptionMessage): Promise<void> => {
    const run = queue.then(async (): Promise<void> => {
      if (terminated) {
        return;
      }
      if (subscriptionMessage.type !== 'event') {
        await invokeConsumer(subscriptionMessage);
        return;
      }
      try {
        await verifyPublicAudienceSubscriptionEvent(didResolver, subscriptionMessage, message.descriptor.filter, scope);
      } catch (error) {
        terminated = true;
        const detail = syncErrorMessage(error);
        await Promise.resolve(handler({
          type   : 'error',
          cursor : subscriptionMessage.cursor,
          error  : { code: 'PublicAudienceVerificationFailed', detail },
        })).catch((): void => {});
        throw new SubscriptionHandlerTerminalError(detail);
      }
      await invokeConsumer(subscriptionMessage);
    });
    queue = run.catch((): void => {});
    return run;
  };
}

async function verifyPublicAudienceSubscriptionEvent(
  didResolver: DidResolver,
  subscriptionEvent: SubscriptionEvent,
  filter: RecordsFilter,
  scope: PublicAudienceMemberScope,
): Promise<void> {
  const { event, encodedData } = subscriptionEvent;
  if (Records.isRecordsWrite(event.message)) {
    const entry: RecordsQueryReplyEntry = {
      ...event.message,
      ...(event.initialWrite === undefined ? {} : { initialWrite: event.initialWrite }),
      ...(encodedData === undefined ? {} : { encodedData }),
    };
    await verifyRecordsWriteEntry({ anonymous: true, didResolver, entry, filter, publicAudienceScope: scope });
    return;
  }

  if (event.message.descriptor.interface === DwnInterfaceName.Records && event.message.descriptor.method === DwnMethodName.Delete) {
    if (event.initialWrite === undefined) {
      throw verificationError('RecordsDelete subscription event did not include its initialWrite');
    }
    await verifyRecordsDeletePair({
      didResolver,
      filter,
      initialWriteMessage  : event.initialWrite,
      publicAudienceScope  : scope,
      recordsDeleteMessage : event.message as RecordsDeleteMessage,
    });
    return;
  }

  throw verificationError(`unexpected subscription event '${event.message.descriptor.interface}${event.message.descriptor.method}'`);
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
  publicAudienceScope,
  reply,
}: {
  didResolver: DidResolver;
  message: RecordsQueryMessage | RecordsSubscribeMessage;
  publicAudienceScope?: PublicAudienceMemberScope;
  reply: RecordsQueryReply | RecordsSubscribeReply;
}): Promise<void> {
  const entries = reply.entries ?? [];
  if (reply.status.code !== 200 && entries.length > 0) {
    throw verificationError(`Records${message.descriptor.method} response used status ${reply.status.code} with entries`);
  }

  for (const entry of entries) {
    await verifyRecordsWriteEntry({
      anonymous     : message.authorization === undefined,
      didResolver,
      entry,
      filter        : message.descriptor.filter,
      dateSort      : message.descriptor.dateSort,
      publicAudienceScope,
      publishedOnly : message.authorization === undefined,
    });
  }
}

async function verifyRecordsSubscribeReply({
  didResolver,
  message,
  publicAudienceScope,
  reply,
}: {
  didResolver: DidResolver;
  message: RecordsSubscribeMessage;
  publicAudienceScope?: PublicAudienceMemberScope;
  reply: RecordsSubscribeReply;
}): Promise<void> {
  try {
    await verifyRecordsCollectionReply({ didResolver, message, publicAudienceScope, reply });
  } catch (error) {
    if (reply.subscription !== undefined) {
      await Promise.allSettled([reply.subscription.close()]);
    }
    throw error;
  }
}

/**
 * Verifies an anonymous `RecordsRead` reply and, on `200 OK`, authenticates the returned
 * record as a published `$publicAudience` root in a single pass — reusing the parsed and
 * authenticated `RecordsWrite` (and optional `initialWrite`). Cancels `reply.entry.data` on
 * any verification failure.
 */
export async function verifyPublishedPublicAudienceRootReadReply({
  didResolver,
  message,
  moduleDefinition,
  reply,
  targetDid,
}: {
  didResolver: DidResolver;
  message: RecordsReadMessage;
  moduleDefinition: ModuleDefinition;
  reply: RecordsReadReply;
  targetDid: string;
}): Promise<VerifiedPublicAudienceContext | undefined> {
  try {
    const verified = await verifyRecordsReadReply({ didResolver, message, reply });
    if (verified === undefined) {
      return undefined;
    }

    const rootPath = verified.recordsWrite.message.descriptor.modulePath;
    const ruleSet = getRuleSetAtPath(rootPath, moduleDefinition.structure);
    const members = ruleSet?.$publishable === true && Array.isArray(ruleSet.$publicAudience) && ruleSet.$publicAudience.length > 0
      ? ruleSet.$publicAudience
      : undefined;
    if (members === undefined) {
      throw verificationError(
        `module '${moduleDefinition.module}' path '${rootPath}' does not declare $publishable and $publicAudience`
      );
    }

    return verifyAuthenticatedPublishedPublicAudienceRoot({
      allowedMemberPaths : members.map((name): string => `${rootPath}/${name}`),
      expectedModule     : moduleDefinition.module,
      expectedRecordId   : message.descriptor.filter.recordId!,
      expectedRootPath   : rootPath,
      parsedInitialWrite : verified.initialWrite,
      parsedRecordsWrite : verified.recordsWrite,
      tenantDid          : targetDid,
    });
  } catch (error) {
    void reply.entry?.data?.cancel().catch((): void => {});
    throw error;
  }
}

async function verifyRecordsReadReply({
  didResolver,
  message,
  publicAudienceScope,
  reply,
}: {
  didResolver: DidResolver;
  message: RecordsReadMessage;
  publicAudienceScope?: PublicAudienceMemberScope;
  reply: RecordsReadReply;
}): Promise<VerifiedRecordsWriteEntry | undefined> {
  const entry = reply.entry;
  if (entry === undefined) {
    if (reply.status.code === 200) {
      throw verificationError('successful RecordsRead response did not contain an entry');
    }
    return undefined;
  }

  if (entry.recordsWrite !== undefined && entry.recordsDelete === undefined) {
    return await verifyRecordsWriteReadEntry({
      didResolver,
      entry,
      message,
      publicAudienceScope,
      recordsWriteMessage: entry.recordsWrite,
      reply,
    });
  }

  if (entry.recordsDelete !== undefined && entry.recordsWrite === undefined) {
    await verifyRecordsDeleteReadEntry({
      didResolver,
      entry,
      message,
      publicAudienceScope,
      recordsDeleteMessage: entry.recordsDelete,
      reply,
    });
    return undefined;
  }

  throw verificationError('RecordsRead entry must contain exactly one RecordsWrite or RecordsDelete');
}

async function verifyRecordsWriteReadEntry({
  didResolver,
  entry,
  message,
  publicAudienceScope,
  recordsWriteMessage,
  reply,
}: {
  didResolver: DidResolver;
  entry: NonNullable<RecordsReadReply['entry']>;
  message: RecordsReadMessage;
  publicAudienceScope?: PublicAudienceMemberScope;
  recordsWriteMessage: RecordsWriteMessage;
  reply: RecordsReadReply;
}): Promise<VerifiedRecordsWriteEntry | undefined> {
  const recordsWriteEntry: RecordsQueryReplyEntry = {
    ...recordsWriteMessage,
    ...(entry.initialWrite === undefined ? {} : { initialWrite: entry.initialWrite }),
  };
  const verified = await verifyRecordsWriteEntry({
    allowMissingInitialWrite : reply.status.code === 410,
    anonymous                : message.authorization === undefined,
    dateSort                 : message.descriptor.dateSort,
    didResolver,
    entry                    : recordsWriteEntry,
    filter                   : message.descriptor.filter,
    publicAudienceScope,
  });

  if (reply.status.code === 410) {
    if (entry.data !== undefined) {
      throw verificationError(`unavailable RecordsRead response for '${verified.recordsWrite.message.recordId}' contained record data`);
    }
    return undefined;
  }
  if (reply.status.code !== 200) {
    throw verificationError(
      `RecordsRead response for '${verified.recordsWrite.message.recordId}' used status ${reply.status.code} with a RecordsWrite entry`
    );
  }
  if (entry.data === undefined) {
    throw verificationError(`RecordsRead response for '${verified.recordsWrite.message.recordId}' did not contain record data`);
  }

  entry.data = verifiedDataStream(entry.data, verified.recordsWrite.message);
  return verified;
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
  publicAudienceScope,
  recordsDeleteMessage,
  reply,
}: {
  didResolver: DidResolver;
  entry: NonNullable<RecordsReadReply['entry']>;
  message: RecordsReadMessage;
  publicAudienceScope?: PublicAudienceMemberScope;
  recordsDeleteMessage: RecordsDeleteMessage;
  reply: RecordsReadReply;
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
  await verifyRecordsDeletePair({
    didResolver,
    filter              : message.descriptor.filter,
    initialWriteMessage : entry.initialWrite,
    publicAudienceScope,
    recordsDeleteMessage,
  });
}

async function verifyRecordsDeletePair({
  didResolver,
  filter,
  initialWriteMessage,
  publicAudienceScope,
  recordsDeleteMessage,
}: {
  didResolver: DidResolver;
  filter: RecordsFilter;
  initialWriteMessage: RecordsWriteMessage;
  publicAudienceScope?: PublicAudienceMemberScope;
  recordsDeleteMessage: RecordsDeleteMessage;
}): Promise<void> {
  const recordsDelete = await verifyRecordsDelete(recordsDeleteMessage, didResolver);
  const initialWrite = await verifyInitialWrite(initialWriteMessage, didResolver);
  if (recordsDelete.message.descriptor.recordId !== initialWrite.message.recordId) {
    throw verificationError(
      `RecordsDelete for '${recordsDelete.message.descriptor.recordId}' was paired with initial write '${initialWrite.message.recordId}'`
    );
  }
  if (publicAudienceScope !== undefined && !matchesPublicAudienceMember(initialWrite.message, publicAudienceScope)) {
    throw verificationError(
      `RecordsDelete '${recordsDelete.message.descriptor.recordId}' initialWrite does not match verified publicAudience scope`
    );
  }

  const indexes = recordsDelete.constructIndexes(initialWrite.message, initialWrite.message);
  if (!FilterUtility.matchFilter(indexes, Records.convertFilter(filter))) {
    throw verificationError(`RecordsDelete '${recordsDelete.message.descriptor.recordId}' does not match the request filter`);
  }
}

async function verifyRecordsWriteEntry({
  anonymous = false,
  didResolver,
  entry,
  filter,
  dateSort,
  publicAudienceScope,
  publishedOnly = false,
  allowMissingInitialWrite = false,
}: {
  anonymous?: boolean;
  didResolver: DidResolver;
  entry: RecordsQueryReplyEntry;
  filter: RecordsFilter;
  dateSort?: RecordsQueryMessage['descriptor']['dateSort'];
  publicAudienceScope?: PublicAudienceMemberScope;
  publishedOnly?: boolean;
  allowMissingInitialWrite?: boolean;
}): Promise<VerifiedRecordsWriteEntry> {
  const recordsWrite = await verifyRecordsWrite(entry, didResolver);
  const initialWrite = await verifyInitialWriteAttachment({ allowMissingInitialWrite, didResolver, entry, recordsWrite });

  const indexes = await recordsWrite.constructIndexes(true);
  if (!FilterUtility.matchFilter(indexes, Records.convertFilter(filter, dateSort))) {
    throw verificationError(`RecordsWrite '${entry.recordId}' does not match the request filter`);
  }
  if (publicAudienceScope !== undefined) {
    if (!matchesPublicAudienceMember(recordsWrite.message, publicAudienceScope)) {
      throw verificationError(`RecordsWrite '${entry.recordId}' does not match verified publicAudience scope`);
    }
  } else {
    if (publishedOnly && recordsWrite.message.descriptor.published !== true) {
      throw verificationError(`anonymous query returned unpublished RecordsWrite '${entry.recordId}'`);
    }
    if (anonymous && recordsWrite.message.encryption !== undefined && !Records.hasDisclosedAudienceKey(recordsWrite.message)) {
      throw verificationError(`anonymous response returned encrypted RecordsWrite '${entry.recordId}' without a valid disclosedAudienceKey`);
    }
  }

  if (entry.encodedData !== undefined) {
    await verifyDataBytes(Encoder.base64UrlToBytes(entry.encodedData), recordsWrite.message);
  }

  return { initialWrite, recordsWrite };
}

async function verifyInitialWriteAttachment({
  allowMissingInitialWrite,
  didResolver,
  entry,
  recordsWrite,
}: {
  allowMissingInitialWrite: boolean;
  didResolver: DidResolver;
  entry: RecordsQueryReplyEntry;
  recordsWrite: RecordsWrite;
}): Promise<RecordsWrite | undefined> {
  if (await recordsWrite.isInitialWrite()) {
    if (entry.initialWrite !== undefined) {
      throw verificationError(`initial RecordsWrite '${entry.recordId}' contained a redundant initialWrite attachment`);
    }
    return undefined;
  }

  if (entry.initialWrite === undefined) {
    if (allowMissingInitialWrite) {
      return undefined;
    }
    throw verificationError(`updated RecordsWrite '${entry.recordId}' did not include its initial write`);
  }

  const initialWrite = await verifyInitialWrite(entry.initialWrite, didResolver);
  if (initialWrite.message.recordId !== recordsWrite.message.recordId ||
      initialWrite.message.contextId !== recordsWrite.message.contextId) {
    throw verificationError(`updated RecordsWrite '${entry.recordId}' does not match its attached initial write`);
  }
  RecordsWrite.verifyEqualityOfImmutableProperties(initialWrite.message, recordsWrite.message);
  return initialWrite;
}

async function verifyRecordsWrite(message: RecordsWriteMessage, didResolver: DidResolver): Promise<RecordsWrite> {
  const recordsWrite = await RecordsWrite.parse(message);
  await authenticate(recordsWrite.message.authorization, didResolver, recordsWrite.message.attestation);
  return recordsWrite;
}

async function verifyInitialWrite(message: RecordsWriteMessage, didResolver: DidResolver): Promise<RecordsWrite> {
  const initialWrite = await verifyRecordsWrite(message, didResolver);
  if (!await initialWrite.isInitialWrite()) {
    throw verificationError(`attached initial write for '${message.recordId}' is not an initial RecordsWrite`);
  }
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
