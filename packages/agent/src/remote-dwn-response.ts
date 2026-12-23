import type { DidResolver } from '@enbox/dids';
import type { DwnSubscriptionHandler, DwnSubscriptionMessage } from '@enbox/dwn-clients';
import type {
  GenericMessage,
  GenericMessageReply,
  ModulesQueryMessage,
  ModulesQueryReply,
  PublicAudienceKeyEncryption,
  RecordsCountMessage,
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
  PUBLIC_AUDIENCE_DERIVATION_SCHEME,
  Records,
  RecordsDelete,
  RecordsWrite,
} from '@enbox/dwn-sdk-js';

type ScopedPublicAudienceRecordsMessage =
  | RecordsReadMessage
  | RecordsQueryMessage
  | RecordsCountMessage
  | RecordsSubscribeMessage;

/**
 * Validates that an outbound anonymous `publicAudience: true` Records message targets
 * the exact tenant, module, direct child path, and parent page proven in `publicAudienceContext`.
 *
 * @returns The exact verified member `modulePath`.
 */
export function assertPublicAudienceRequestMatchesContext(
  targetDid: string,
  message: GenericMessage,
  publicAudienceContext: VerifiedPublicAudienceContext,
): string {
  const { interface: messageInterface, method } = message.descriptor;
  const isScopedMethod = messageInterface === DwnInterfaceName.Records && (
    method === DwnMethodName.Read ||
    method === DwnMethodName.Query ||
    method === DwnMethodName.Count ||
    method === DwnMethodName.Subscribe
  );
  if (!isScopedMethod || (message.descriptor as { publicAudience?: true }).publicAudience !== true) {
    throw verificationError('publicAudienceContext can only be used with publicAudience: true Records requests');
  }
  if (message.authorization !== undefined) {
    throw verificationError('publicAudience requests must be anonymous');
  }
  if (targetDid !== publicAudienceContext.tenantDid) {
    throw verificationError(
      `publicAudience target '${targetDid}' does not match verified tenant '${publicAudienceContext.tenantDid}'`
    );
  }

  const scopedMessage = message as ScopedPublicAudienceRecordsMessage;
  const { filter } = scopedMessage.descriptor;
  if (filter.module !== publicAudienceContext.module) {
    throw verificationError(
      `publicAudience filter.module '${filter.module ?? ''}' does not match verified module '${publicAudienceContext.module}'`
    );
  }
  if (filter.parentId !== publicAudienceContext.rootRecordId) {
    throw verificationError(
      `publicAudience filter.parentId '${filter.parentId ?? ''}' does not match verified page '${publicAudienceContext.rootRecordId}'`
    );
  }

  const memberPath = filter.modulePath;
  if (typeof memberPath !== 'string' || !isDirectChildModulePath(publicAudienceContext.rootPath, memberPath)) {
    throw verificationError(
      `publicAudience filter.modulePath '${memberPath ?? ''}' is not a direct child of '${publicAudienceContext.rootPath}'`
    );
  }
  if (
    publicAudienceContext.allowedMemberPaths !== undefined &&
    !publicAudienceContext.allowedMemberPaths.includes(memberPath)
  ) {
    throw verificationError(
      `publicAudience filter.modulePath '${memberPath}' is not listed in the module's $publicAudience declaration`
    );
  }

  if (filter.contextId !== undefined) {
    const matchesRootContext = filter.contextId === publicAudienceContext.rootContextId;
    const matchesChildContext = typeof filter.recordId === 'string' &&
      filter.contextId === `${publicAudienceContext.rootContextId}/${filter.recordId}`;
    if (!matchesRootContext && !matchesChildContext) {
      throw verificationError(
        `publicAudience filter.contextId '${filter.contextId}' does not match verified context '${publicAudienceContext.rootContextId}'`
      );
    }
  }

  return memberPath;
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
  const { interface: messageInterface, method } = message.descriptor;
  let expectedPublicAudienceModulePath: string | undefined;
  if (publicAudienceContext !== undefined) {
    expectedPublicAudienceModulePath = assertPublicAudienceRequestMatchesContext(
      targetDid,
      message,
      publicAudienceContext,
    );
  }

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
      expectedPublicAudienceModulePath,
      message : message as RecordsQueryMessage,
      publicAudienceContext,
      reply   : reply as RecordsQueryReply,
    });
  } else if (messageInterface === DwnInterfaceName.Records && method === DwnMethodName.Subscribe) {
    await verifyRecordsSubscribeReply({
      didResolver,
      expectedPublicAudienceModulePath,
      message : message as RecordsSubscribeMessage,
      publicAudienceContext,
      reply   : reply as RecordsSubscribeReply,
    });
  } else if (messageInterface === DwnInterfaceName.Records && method === DwnMethodName.Read) {
    await verifyRecordsReadReply({
      didResolver,
      expectedPublicAudienceModulePath,
      message : message as RecordsReadMessage,
      publicAudienceContext,
      reply   : reply as RecordsReadReply,
    });
  } else if (messageInterface === DwnInterfaceName.Records && method === DwnMethodName.Count) {
    verifyRecordsCountReply({
      message : message as RecordsCountMessage,
      publicAudienceContext,
      reply   : reply as RecordsCountReply,
    });
  }

}

/**
 * Wraps a subscription listener for an anonymous scoped `publicAudience: true`
 * `RecordsSubscribe` so every incoming event is verified in arrival order before
 * reaching the caller.
 *
 * Uses a serialized per-subscription promise queue and a `terminated` fence.
 * When any frame fails verification, the wrapper notifies the caller with a
 * synthetic `error` message and rejects with {@link SubscriptionHandlerTerminalError},
 * causing the WebSocket client to close the subscription without ACKing or
 * advancing its reconnect cursor.
 */
export function createVerifiedPublicAudienceSubscriptionHandler(params: {
  didResolver: DidResolver;
  handler: DwnSubscriptionHandler;
  message: RecordsSubscribeMessage;
  publicAudienceContext: VerifiedPublicAudienceContext;
  targetDid: string;
}): DwnSubscriptionHandler {
  const { didResolver, handler, message, publicAudienceContext, targetDid } = params;
  const expectedModulePath = assertPublicAudienceRequestMatchesContext(
    targetDid,
    message,
    publicAudienceContext,
  );

  let queue: Promise<void> = Promise.resolve();
  let terminated = false;

  return (subscriptionMessage: DwnSubscriptionMessage): Promise<void> => {
    const run = queue.then(async (): Promise<void> => {
      if (terminated) {
        if (subscriptionMessage.type === 'event' || subscriptionMessage.type === 'eose') {
          throw new SubscriptionHandlerTerminalError(
            'Remote DWN publicAudience subscription was terminated after a verification failure.',
          );
        }
        return;
      }

      if (subscriptionMessage.type === 'event') {
        try {
          await verifyPublicAudienceSubscriptionEvent({
            didResolver,
            eventMessage     : subscriptionMessage,
            expectedModulePath,
            publicAudienceContext,
            subscribeMessage : message,
          });
        } catch (error: unknown) {
          terminated = true;
          const detail = error instanceof Error ? error.message : String(error);
          try {
            await handler({
              type   : 'error',
              cursor : subscriptionMessage.cursor,
              error  : {
                code: 'PublicAudienceVerificationFailed',
                detail,
              },
            } as unknown as DwnSubscriptionMessage);
          } catch {
            // Consumer error handling must not suppress terminal WebSocket teardown.
          }
          throw new SubscriptionHandlerTerminalError(detail);
        }
      }

      try {
        await handler(subscriptionMessage);
      } catch (error: unknown) {
        if (error instanceof SubscriptionHandlerTerminalError) {
          terminated = true;
        }
        throw error;
      }
    });

    queue = run.catch((): void => {});
    return run;
  };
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
  expectedPublicAudienceModulePath,
  message,
  publicAudienceContext,
  reply,
}: {
  didResolver: DidResolver;
  expectedPublicAudienceModulePath?: string;
  message: RecordsQueryMessage | RecordsSubscribeMessage;
  publicAudienceContext?: VerifiedPublicAudienceContext;
  reply: RecordsQueryReply | RecordsSubscribeReply;
}): Promise<void> {
  const entries = reply.entries ?? [];
  if (reply.status.code !== 200 && entries.length > 0) {
    throw verificationError(`Records${message.descriptor.method} response used status ${reply.status.code} with entries`);
  }
  if (message.descriptor.publicAudience === true && publicAudienceContext === undefined) {
    if (reply.status.code === 200 || entries.length > 0) {
      throw verificationError(
        `Records${message.descriptor.method} publicAudience response cannot be verified without a VerifiedPublicAudienceContext`
      );
    }
    return;
  }

  for (const entry of entries) {
    await verifyRecordsWriteEntry({
      anonymous     : message.authorization === undefined,
      dateSort      : message.descriptor.dateSort,
      didResolver,
      entry,
      expectedPublicAudienceModulePath,
      filter        : message.descriptor.filter,
      publicAudienceContext,
      publishedOnly : publicAudienceContext === undefined && message.authorization === undefined,
    });
  }
}

async function verifyRecordsSubscribeReply({
  didResolver,
  expectedPublicAudienceModulePath,
  message,
  publicAudienceContext,
  reply,
}: {
  didResolver: DidResolver;
  expectedPublicAudienceModulePath?: string;
  message: RecordsSubscribeMessage;
  publicAudienceContext?: VerifiedPublicAudienceContext;
  reply: RecordsSubscribeReply;
}): Promise<void> {
  try {
    await verifyRecordsCollectionReply({
      didResolver,
      expectedPublicAudienceModulePath,
      message,
      publicAudienceContext,
      reply,
    });
  } catch (error) {
    if (reply.subscription !== undefined) {
      await Promise.allSettled([reply.subscription.close()]);
    }
    throw error;
  }
}

function verifyRecordsCountReply({
  message,
  publicAudienceContext,
  reply,
}: {
  message: RecordsCountMessage;
  publicAudienceContext?: VerifiedPublicAudienceContext;
  reply: RecordsCountReply;
}): void {
  if (message.descriptor.publicAudience !== true) {
    return;
  }
  if (reply.status.code !== 200 && reply.count !== undefined) {
    throw verificationError(`RecordsCount response used status ${reply.status.code} with a count`);
  }
  if (publicAudienceContext === undefined && (reply.status.code === 200 || reply.count !== undefined)) {
    throw verificationError('RecordsCount publicAudience response cannot be verified without a VerifiedPublicAudienceContext');
  }
  if (reply.status.code === 200 && (typeof reply.count !== 'number' || !Number.isInteger(reply.count) || reply.count < 0)) {
    throw verificationError('successful RecordsCount response did not contain a valid count');
  }
}

async function verifyRecordsReadReply({
  didResolver,
  expectedPublicAudienceModulePath,
  message,
  publicAudienceContext,
  reply,
}: {
  didResolver: DidResolver;
  expectedPublicAudienceModulePath?: string;
  message: RecordsReadMessage;
  publicAudienceContext?: VerifiedPublicAudienceContext;
  reply: RecordsReadReply;
}): Promise<void> {
  const entry = reply.entry;
  if (message.descriptor.publicAudience === true && publicAudienceContext === undefined) {
    if (reply.status.code === 200 || entry !== undefined) {
      throw verificationError('RecordsRead publicAudience response cannot be verified without a VerifiedPublicAudienceContext');
    }
    return;
  }
  if (entry === undefined) {
    if (reply.status.code === 200) {
      throw verificationError('successful RecordsRead response did not contain an entry');
    }
    return;
  }

  if (entry.recordsWrite !== undefined && entry.recordsDelete === undefined) {
    await verifyRecordsWriteReadEntry({
      didResolver,
      entry,
      expectedPublicAudienceModulePath,
      message,
      publicAudienceContext,
      recordsWriteMessage: entry.recordsWrite,
      reply,
    });
    return;
  }

  if (entry.recordsDelete !== undefined && entry.recordsWrite === undefined) {
    await verifyRecordsDeleteReadEntry({
      didResolver,
      entry,
      expectedPublicAudienceModulePath,
      message,
      publicAudienceContext,
      recordsDeleteMessage: entry.recordsDelete,
      reply,
    });
    return;
  }

  throw verificationError('RecordsRead entry must contain exactly one RecordsWrite or RecordsDelete');
}

async function verifyRecordsWriteReadEntry({
  didResolver,
  entry,
  expectedPublicAudienceModulePath,
  message,
  publicAudienceContext,
  recordsWriteMessage,
  reply,
}: {
  didResolver: DidResolver;
  entry: NonNullable<RecordsReadReply['entry']>;
  expectedPublicAudienceModulePath?: string;
  message: RecordsReadMessage;
  publicAudienceContext?: VerifiedPublicAudienceContext;
  recordsWriteMessage: RecordsWriteMessage;
  reply: RecordsReadReply;
}): Promise<void> {
  const recordsWriteEntry: RecordsQueryReplyEntry = {
    ...recordsWriteMessage,
    ...(entry.initialWrite === undefined ? {} : { initialWrite: entry.initialWrite }),
  };
  const recordsWrite = await verifyRecordsWriteEntry({
    allowMissingInitialWrite : reply.status.code === 410,
    anonymous                : message.authorization === undefined,
    dateSort                 : message.descriptor.dateSort,
    didResolver,
    entry                    : recordsWriteEntry,
    expectedPublicAudienceModulePath,
    filter                   : message.descriptor.filter,
    publicAudienceContext,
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
  expectedPublicAudienceModulePath,
  message,
  publicAudienceContext,
  recordsDeleteMessage,
  reply,
}: {
  didResolver: DidResolver;
  entry: NonNullable<RecordsReadReply['entry']>;
  expectedPublicAudienceModulePath?: string;
  message: RecordsReadMessage;
  publicAudienceContext?: VerifiedPublicAudienceContext;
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

  const recordsDelete = await verifyRecordsDelete(recordsDeleteMessage, didResolver);
  const initialWrite = await verifyInitialWrite(entry.initialWrite, didResolver);
  if (recordsDelete.message.descriptor.recordId !== initialWrite.message.recordId) {
    throw verificationError(
      `RecordsDelete for '${recordsDelete.message.descriptor.recordId}' was paired with initial write '${initialWrite.message.recordId}'`
    );
  }

  if (publicAudienceContext !== undefined) {
    verifyPublicAudienceMemberWrite(initialWrite.message, publicAudienceContext, expectedPublicAudienceModulePath!);
  }

  assertDeleteFilterVerifiable(message);
  const indexes = recordsDelete.constructIndexes(initialWrite.message, initialWrite.message);
  if (!FilterUtility.matchFilter(indexes, Records.convertFilter(message.descriptor.filter))) {
    throw verificationError(`RecordsDelete '${recordsDelete.message.descriptor.recordId}' does not match the RecordsRead filter`);
  }
}

async function verifyRecordsWriteEntry({
  anonymous = false,
  didResolver,
  entry,
  expectedPublicAudienceModulePath,
  filter,
  dateSort,
  publicAudienceContext,
  publishedOnly = false,
  allowMissingInitialWrite = false,
}: {
  anonymous?: boolean;
  didResolver: DidResolver;
  entry: RecordsQueryReplyEntry;
  expectedPublicAudienceModulePath?: string;
  filter: RecordsFilter;
  dateSort?: RecordsQueryMessage['descriptor']['dateSort'];
  publicAudienceContext?: VerifiedPublicAudienceContext;
  publishedOnly?: boolean;
  allowMissingInitialWrite?: boolean;
}): Promise<RecordsWrite> {
  const recordsWrite = await verifyRecordsWrite(entry, didResolver);
  await verifyInitialWriteAttachment({ allowMissingInitialWrite, didResolver, entry, recordsWrite });

  const indexes = await recordsWrite.constructIndexes(true);
  if (!FilterUtility.matchFilter(indexes, Records.convertFilter(filter, dateSort))) {
    throw verificationError(`RecordsWrite '${entry.recordId}' does not match the request filter`);
  }

  if (publicAudienceContext !== undefined) {
    verifyPublicAudienceMemberWrite(
      recordsWrite.message,
      publicAudienceContext,
      expectedPublicAudienceModulePath!,
    );
  } else {
    if (publishedOnly && recordsWrite.message.descriptor.published !== true) {
      throw verificationError(`anonymous query returned unpublished RecordsWrite '${entry.recordId}'`);
    }
    if (anonymous && recordsWrite.message.encryption !== undefined && Records.getDisclosedCekBytes(recordsWrite.message) === undefined) {
      throw verificationError(`anonymous response returned encrypted RecordsWrite '${entry.recordId}' without a valid disclosedCek`);
    }
  }

  if (entry.encodedData !== undefined) {
    await verifyDataBytes(Encoder.base64UrlToBytes(entry.encodedData), recordsWrite.message);
  }

  return recordsWrite;
}

async function verifyPublicAudienceSubscriptionEvent({
  didResolver,
  eventMessage,
  expectedModulePath,
  publicAudienceContext,
  subscribeMessage,
}: {
  didResolver: DidResolver;
  eventMessage: SubscriptionEvent;
  expectedModulePath: string;
  publicAudienceContext: VerifiedPublicAudienceContext;
  subscribeMessage: RecordsSubscribeMessage;
}): Promise<void> {
  const rawMessage = eventMessage.event.message;
  if (Records.isRecordsWrite(rawMessage)) {
    const entry: RecordsQueryReplyEntry = {
      ...rawMessage,
      ...(eventMessage.event.initialWrite === undefined ? {} : { initialWrite: eventMessage.event.initialWrite }),
      ...(eventMessage.encodedData === undefined ? {} : { encodedData: eventMessage.encodedData }),
    };
    await verifyRecordsWriteEntry({
      anonymous                        : true,
      dateSort                         : subscribeMessage.descriptor.dateSort,
      didResolver,
      entry,
      expectedPublicAudienceModulePath : expectedModulePath,
      filter                           : subscribeMessage.descriptor.filter,
      publicAudienceContext,
    });
    return;
  }

  if (
    rawMessage.descriptor.interface === DwnInterfaceName.Records &&
    rawMessage.descriptor.method === DwnMethodName.Delete
  ) {
    if (eventMessage.event.initialWrite === undefined) {
      throw verificationError('publicAudience subscription RecordsDelete event did not include its initialWrite');
    }
    if (eventMessage.encodedData !== undefined) {
      throw verificationError('publicAudience subscription RecordsDelete event unexpectedly contained encodedData');
    }

    const recordsDelete = await verifyRecordsDelete(rawMessage as RecordsDeleteMessage, didResolver);
    const initialWrite = await verifyInitialWrite(eventMessage.event.initialWrite, didResolver);
    if (recordsDelete.message.descriptor.recordId !== initialWrite.message.recordId) {
      throw verificationError(
        `RecordsDelete '${recordsDelete.message.descriptor.recordId}' was paired with initial write '${initialWrite.message.recordId}'`
      );
    }

    verifyPublicAudienceMemberWrite(initialWrite.message, publicAudienceContext, expectedModulePath);

    const indexes = recordsDelete.constructIndexes(initialWrite.message, initialWrite.message);
    if (!FilterUtility.matchFilter(indexes, Records.convertFilter(subscribeMessage.descriptor.filter))) {
      throw verificationError(
        `RecordsDelete '${recordsDelete.message.descriptor.recordId}' does not match the subscription filter`
      );
    }
    return;
  }

  throw verificationError(
    `publicAudience subscription received unsupported message '${rawMessage.descriptor.interface}.${rawMessage.descriptor.method}'`
  );
}

function verifyPublicAudienceMemberWrite(
  recordsWrite: RecordsWriteMessage,
  publicAudienceContext: VerifiedPublicAudienceContext,
  expectedModulePath: string,
): void {
  const expectedContextId = `${publicAudienceContext.rootContextId}/${recordsWrite.recordId}`;
  if (
    recordsWrite.descriptor.module !== publicAudienceContext.module ||
    recordsWrite.descriptor.modulePath !== expectedModulePath ||
    recordsWrite.descriptor.parentId !== publicAudienceContext.rootRecordId ||
    recordsWrite.contextId !== expectedContextId
  ) {
    throw verificationError(
      `publicAudience member '${recordsWrite.recordId}' does not match verified page scope ` +
      `(${publicAudienceContext.module}, ${expectedModulePath}, ${publicAudienceContext.rootRecordId}, ${expectedContextId})`
    );
  }

  if (recordsWrite.descriptor.published === true) {
    throw verificationError(`publicAudience member '${recordsWrite.recordId}' must not carry published: true`);
  }

  const { encryption } = recordsWrite;
  if (encryption === undefined) {
    throw verificationError(`publicAudience member '${recordsWrite.recordId}' is missing encryption`);
  }

  const publicAudienceEntries = encryption.keyEncryption.filter(
    (entry): entry is PublicAudienceKeyEncryption => entry.derivationScheme === PUBLIC_AUDIENCE_DERIVATION_SCHEME,
  );
  if (publicAudienceEntries.length !== 1) {
    throw verificationError(
      `publicAudience member '${recordsWrite.recordId}' must contain exactly one publicAudience wrap ` +
      `(found ${publicAudienceEntries.length})`
    );
  }

  const [wrap] = publicAudienceEntries;
  if (
    wrap.module !== publicAudienceContext.module ||
    wrap.rootPath !== publicAudienceContext.rootPath ||
    wrap.rootContextId !== publicAudienceContext.rootContextId ||
    wrap.keyId !== publicAudienceContext.keyId
  ) {
    throw verificationError(
      `publicAudience member '${recordsWrite.recordId}' wrap tuple does not match verified page ` +
      `(${publicAudienceContext.module}, ${publicAudienceContext.rootPath}, ` +
      `${publicAudienceContext.rootContextId}, ${publicAudienceContext.keyId})`
    );
  }
}

function isDirectChildModulePath(rootPath: string, candidatePath: string): boolean {
  const prefix = `${rootPath}/`;
  if (!candidatePath.startsWith(prefix)) {
    return false;
  }
  const remainder = candidatePath.slice(prefix.length);
  return remainder.length > 0 && !remainder.includes('/');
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

  const initialWrite = await verifyInitialWrite(entry.initialWrite, didResolver);
  if (initialWrite.message.recordId !== recordsWrite.message.recordId ||
      initialWrite.message.contextId !== recordsWrite.message.contextId) {
    throw verificationError(`updated RecordsWrite '${entry.recordId}' does not match its attached initial write`);
  }
  RecordsWrite.verifyEqualityOfImmutableProperties(initialWrite.message, recordsWrite.message);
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
