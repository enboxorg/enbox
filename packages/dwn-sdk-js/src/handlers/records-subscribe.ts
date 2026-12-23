import type { GuardedSubscriptionHandler } from './guarded-subscription.js';
import type { RecordsCollectionVisibility } from './records-collection.js';
import type { ResolvedModuleRole } from '../core/module-authorization-action.js';
import type { ResolvedPublicAudiencePage } from '../core/public-audience.js';
import type {
  EventSubscription,
  ProgressGapInfo,
  ProgressToken,
  SubscriptionEvent,
  SubscriptionListener,
} from '../types/subscriptions.js';
import type { Filter, PaginationCursor } from '../types/query-types.js';
import type { HandlerDependencies, MethodHandler } from '../types/method-handler.js';
import type { RecordsQueryReplyEntry, RecordsSubscribeMessage, RecordsSubscribeReply } from '../types/records-types.js';

import { attachInitialWrites } from '../utils/initial-write-attachment.js';
import { createGuardedSubscriptionHandler } from './guarded-subscription.js';
import { EncryptionControl } from '../core/encryption-control.js';
import { executeUnlessAborted } from '../utils/abort.js';
import { GrantAuthorization } from '../core/grant-authorization.js';
import { isRecordLimitOccupant } from '../utils/record-limit-occupancy.js';
import { Message } from '../core/message.js';
import { messageReplyFromError } from '../core/message-reply.js';
import { PermissionGrant } from '../modules/permission-grant.js';
import { PublicAudienceSubscriptionController } from './public-audience-subscription.js';
import { Records } from '../utils/records.js';
import { RecordsSubscribe } from '../interfaces/records-subscribe.js';
import { Time } from '../utils/time.js';
import { verifyModuleRoleRecord } from '../core/module-authorization-action.js';
import {
  authorizeRecordsCollection,
  buildRecordsEventFilters,
  queryPublicAudienceRecordsPage,
  queryVisibleRecordsPage,
  resolvePublicAudienceCollectionPage,
} from './records-collection.js';
import {
  buildPublicAudienceChildFilter,
  buildPublicAudienceParentWatchFilter,
  isPublicAudiencePageEligible,
  opaquePublicAudienceNotFoundReply,
} from '../core/public-audience.js';
import { DwnError, DwnErrorCode } from '../core/dwn-error.js';

type RecordsSubscribeEmbeddedGrantAuthorization = {
  expectedGrantee: string;
  expectedGrantor: string;
  permissionGrant: PermissionGrant;
};

type RecordsSubscribeStoredGrantAuthorization = {
  expectedGrantee: string;
  expectedGrantor: string;
  permissionGrantId: string;
};

type RecordsSubscribeDeliveryAuthorization = {
  authorDelegate?: RecordsSubscribeEmbeddedGrantAuthorization;
  resolvedRole?: ResolvedModuleRole;
  targetGrant?: RecordsSubscribeStoredGrantAuthorization;
};

export class RecordsSubscribeHandler implements MethodHandler {

  constructor(private readonly deps: HandlerDependencies) { }

  public async handle({
    tenant,
    message,
    subscriptionHandler,
    subscriptionSignal,
  }: {
    tenant: string,
    message: RecordsSubscribeMessage,
    subscriptionHandler: SubscriptionListener,
    subscriptionSignal?: AbortSignal,
  }): Promise<RecordsSubscribeReply> {
    if (this.deps.eventLog === undefined) {
      return messageReplyFromError(new DwnError(
        DwnErrorCode.RecordsSubscribeEventLogUnimplemented,
        'Subscriptions are not supported'
      ), 501);
    }

    let recordsSubscribe: RecordsSubscribe;
    try {
      recordsSubscribe = await RecordsSubscribe.parse(message);
    } catch (error) {
      return messageReplyFromError(error, 400);
    }

    if (message.descriptor.publicAudience === true) {
      return this.handlePublicAudienceSubscribe(tenant, message, recordsSubscribe, subscriptionHandler, subscriptionSignal);
    }

    const filterResolution = await this.resolveSubscriptionFilters(tenant, message, recordsSubscribe);
    if ('errorReply' in filterResolution) {
      return filterResolution.errorReply;
    }
    const { deliveryAuthorization, eventFilters, visibility } = filterResolution;

    const messageCid = await Message.getCid(message);
    const { cursor: eventLogCursor } = recordsSubscribe.message.descriptor;
    if (eventFilters.length === 0) {
      return this.handleEmptyVisibilitySubscription(tenant, messageCid, eventLogCursor, subscriptionHandler, subscriptionSignal);
    }

    const guardedSubscriptionHandler = RecordsSubscribeHandler.createDeliveryGuard({
      deliveryAuthorization,
      deps: this.deps,
      eventFilters,
      recordsSubscribe,
      subscriptionHandler,
      subscriptionSignal,
      tenant,
    });

    if (eventLogCursor !== undefined) {
      // ---- Cursor mode: catch-up from EventLog + EOSE + live ----
      // All catch-up, buffering, dedup, and EOSE delivery are handled by the
      // EventLog implementation. The handler just passes the cursor and filters.
      // The subscriptionHandler receives SubscriptionMessage (event + EOSE) directly.
      return this.handleCursorSubscription(tenant, messageCid, eventFilters, eventLogCursor, guardedSubscriptionHandler, subscriptionSignal);
    }

    // ---- No cursor: existing behavior (initial snapshot from MessageStore) ----
    return this.handleSnapshotSubscription(
      tenant, messageCid, recordsSubscribe, eventFilters, visibility, guardedSubscriptionHandler, subscriptionSignal
    );
  }

  /**
   * Resolves the event filters and visibility for the subscription, performing authentication and
   * authorization when the request is not an anonymous published-records-only subscribe.
   * Returns the resolved filters, or an `errorReply` if authentication/authorization failed.
   */
  private async resolveSubscriptionFilters(
    tenant: string,
    message: RecordsSubscribeMessage,
    recordsSubscribe: RecordsSubscribe,
  ): Promise<{
    deliveryAuthorization?: RecordsSubscribeDeliveryAuthorization;
    eventFilters: Filter[];
    visibility: RecordsCollectionVisibility;
  } | { errorReply: RecordsSubscribeReply }> {
    let deliveryAuthorization: RecordsSubscribeDeliveryAuthorization | undefined;
    let visibility: RecordsCollectionVisibility;
    try {
      const authorization = await authorizeRecordsCollection(tenant, recordsSubscribe, this.deps);
      visibility = authorization.visibility;
      deliveryAuthorization = this.createDeliveryAuthorization({
        permissionGrantId : authorization.permissionGrantId,
        resolvedRole      : authorization.resolvedRole,
        recordsSubscribe,
        tenant,
      });
    } catch (error) {
      return { errorReply: messageReplyFromError(error, 401) };
    }

    if (visibility === 'published') {
      // Remove the undefined property before computing the subscription CID because IPLD cannot encode it.
      delete message.authorization;
    }
    return {
      deliveryAuthorization,
      eventFilters: buildRecordsEventFilters(recordsSubscribe, visibility),
      visibility,
    };
  }

  /**
   * Retains the authority proven at open so delivery rechecks only dynamic state.
   * Module policy remains pinned to the signed subscription timestamp; current role membership does not.
   */
  private createDeliveryAuthorization(input: {
    permissionGrantId?: string;
    resolvedRole?: ResolvedModuleRole;
    recordsSubscribe: RecordsSubscribe;
    tenant: string;
  }): RecordsSubscribeDeliveryAuthorization | undefined {
    const { permissionGrantId, resolvedRole, recordsSubscribe, tenant } = input;
    let authorDelegate: RecordsSubscribeEmbeddedGrantAuthorization | undefined;

    if (Message.isSignedByAuthorDelegate(recordsSubscribe.message)) {
      authorDelegate = {
        expectedGrantor : recordsSubscribe.author!,
        expectedGrantee : recordsSubscribe.signer!,
        permissionGrant : PermissionGrant.parse(recordsSubscribe.message.authorization!.authorDelegatedGrant!),
      };
    }

    const targetGrant = permissionGrantId === undefined
      ? undefined
      : {
        expectedGrantor : tenant,
        expectedGrantee : recordsSubscribe.author!,
        permissionGrantId,
      };

    if (authorDelegate === undefined && targetGrant === undefined && resolvedRole === undefined) {
      return undefined;
    }

    return { authorDelegate, resolvedRole, targetGrant };
  }

  /**
   * Handles subscriptions whose resolved visibility filter list is empty. Event logs interpret an
   * empty filter array as "match everything", whereas an empty Records visibility filter list means
   * no record can ever be visible to the requester, so avoid scanning stored rows or registering
   * a live wake listener while still validating any cursor and delivering EOSE.
   */
  private async handleEmptyVisibilitySubscription(
    tenant: string,
    messageCid: string,
    eventLogCursor: ProgressToken | undefined,
    subscriptionHandler: SubscriptionListener,
    subscriptionSignal?: AbortSignal,
  ): Promise<RecordsSubscribeReply> {
    const subscription: EventSubscription = {
      id    : messageCid,
      close : async (): Promise<void> => {},
    };

    if (eventLogCursor === undefined) {
      subscriptionSignal?.throwIfAborted();
      return {
        status  : { code: 200, detail: 'OK' },
        entries : [],
        subscription,
      };
    }

    try {
      subscriptionSignal?.throwIfAborted();
      // Mirrors how DurableEventLog starts a catch-up (`getCatchUpHighWater`): a zero-limit read
      // validates the cursor, and replay ends at the log's latest position. Keep the two in step.
      await executeUnlessAborted(this.deps.eventLog!.read(tenant, { cursor: eventLogCursor, limit: 0 }), subscriptionSignal);
      const bounds = await executeUnlessAborted(this.deps.eventLog!.getReplayBounds(tenant), subscriptionSignal);
      const eoseCursor = bounds?.latest ?? eventLogCursor;

      if (!subscriptionSignal?.aborted) {
        await executeUnlessAborted(
          Promise.resolve(subscriptionHandler({ type: 'eose', cursor: eoseCursor })),
          subscriptionSignal,
        );
      }

      return {
        status: { code: 200, detail: 'OK' },
        subscription,
      };
    } catch (error) {
      return RecordsSubscribeHandler.mapCursorSubscribeErrorToReply(error);
    }
  }

  /**
   * Handles cursor-mode subscription: catch-up from EventLog + EOSE + live. All catch-up,
   * buffering, dedup, and EOSE delivery are handled by the EventLog implementation. The handler
   * just passes the cursor and filters. The subscriptionHandler receives SubscriptionMessage
   * (event + EOSE) directly.
   */
  private async handleCursorSubscription(
    tenant: string,
    messageCid: string,
    eventFilters: Filter[],
    eventLogCursor: ProgressToken,
    guardedSubscriptionHandler: GuardedSubscriptionHandler,
    subscriptionSignal?: AbortSignal,
  ): Promise<RecordsSubscribeReply> {
    try {
      const subscription = await this.deps.eventLog!.subscribe(tenant, messageCid, guardedSubscriptionHandler.listener, {
        cursor  : eventLogCursor,
        filters : eventFilters,
        signal  : subscriptionSignal,
      });
      await guardedSubscriptionHandler.setSubscription(subscription);

      return {
        status: { code: 200, detail: 'OK' },
        subscription,
      };
    } catch (error) {
      return RecordsSubscribeHandler.mapCursorSubscribeErrorToReply(error);
    }
  }

  private static mapCursorSubscribeErrorToReply(error: unknown): RecordsSubscribeReply {
    if (error instanceof DwnError && error.code === DwnErrorCode.EventLogProgressGap) {
      const gapInfo = (error as any).gapInfo as ProgressGapInfo | undefined;
      return {
        status : { code: 410, detail: 'Progress token gap' },
        error  : gapInfo === undefined ? undefined : { code: 'ProgressGap' as const, ...gapInfo },
      };
    }
    return messageReplyFromError(error, 500);
  }

  /**
   * Handles the no-cursor path: registers the event listener first (so no events are missed
   * between query and subscribe), then queries for the initial snapshot of matching records.
   */
  private async handleSnapshotSubscription(
    tenant: string,
    messageCid: string,
    recordsSubscribe: RecordsSubscribe,
    eventFilters: Filter[],
    visibility: RecordsCollectionVisibility,
    guardedSubscriptionHandler: GuardedSubscriptionHandler,
    subscriptionSignal?: AbortSignal,
  ): Promise<RecordsSubscribeReply> {
    // Step 1: Register event listener FIRST to ensure no events are missed between query and subscribe
    const subscription = await this.deps.eventLog!.subscribe(tenant, messageCid, guardedSubscriptionHandler.listener, {
      filters : eventFilters,
      signal  : subscriptionSignal,
    });
    await guardedSubscriptionHandler.setSubscription(subscription);

    // Step 2: Query for initial snapshot of matching records
    let entries: RecordsQueryReplyEntry[];
    let paginationCursor: PaginationCursor | undefined;
    try {
      const queryResult = await queryVisibleRecordsPage({
        deps    : this.deps,
        tenant,
        request : recordsSubscribe,
        visibility,
      });

      // attach the retained initial write to every entry that is not itself an initial write
      entries = await attachInitialWrites({
        messageStore  : this.deps.messageStore,
        tenant,
        recordsWrites : queryResult.messages,
        operationName : 'RecordsSubscribe',
      });
      paginationCursor = queryResult.cursor;
    } catch (error) {
      // if the query fails, close the subscription and return the error
      await subscription.close();
      return messageReplyFromError(error, 500);
    }

    // Step 3: Return subscription + initial entries + cursor
    return {
      status : { code: 200, detail: 'OK' },
      subscription,
      entries,
      cursor : paginationCursor,
    };
  }

  private static createDeliveryGuard(input: {
    deliveryAuthorization?: RecordsSubscribeDeliveryAuthorization;
    deps: HandlerDependencies;
    eventFilters: Filter[];
    recordsSubscribe: RecordsSubscribe;
    subscriptionHandler: SubscriptionListener;
    subscriptionSignal?: AbortSignal;
    tenant: string;
  }): GuardedSubscriptionHandler {
    const { deliveryAuthorization, deps, eventFilters, recordsSubscribe, subscriptionHandler, tenant } = input;
    const requester = Message.getRequester(recordsSubscribe.message);
    const authorizeDelivery = async (
      fail: (code: DwnErrorCode, detail: string) => void,
    ): Promise<boolean> => {
      if (deliveryAuthorization === undefined) {
        return true;
      }

      const authorizationTimestamp = Time.getCurrentTimestamp();
      try {
        if (deliveryAuthorization.authorDelegate !== undefined) {
          const grantAuthorization = deliveryAuthorization.authorDelegate;
          await GrantAuthorization.performBaseValidation({
            incomingMessage       : recordsSubscribe.message,
            expectedGrantor       : grantAuthorization.expectedGrantor,
            expectedGrantee       : grantAuthorization.expectedGrantee,
            permissionGrant       : grantAuthorization.permissionGrant,
            validationStateReader : deps.validationStateReader,
            authorizationTimestamp,
          });
        }

        if (deliveryAuthorization.targetGrant !== undefined) {
          const grantAuthorization = deliveryAuthorization.targetGrant;
          const permissionGrant = await deps.validationStateReader.fetchGrant(
            grantAuthorization.expectedGrantor,
            grantAuthorization.permissionGrantId,
          );
          await GrantAuthorization.performBaseValidation({
            incomingMessage       : recordsSubscribe.message,
            expectedGrantor       : grantAuthorization.expectedGrantor,
            expectedGrantee       : grantAuthorization.expectedGrantee,
            permissionGrant,
            validationStateReader : deps.validationStateReader,
            authorizationTimestamp,
          });
        }

        if (deliveryAuthorization.resolvedRole !== undefined) {
          await verifyModuleRoleRecord(
            tenant,
            recordsSubscribe.author!,
            deliveryAuthorization.resolvedRole,
            deps.validationStateReader,
          );
        }
      } catch (error) {
        // Open-time authorization uses the subscription's signed timestamp, while delivery uses
        // the current time. A future-dated grant can therefore become valid without authority changing,
        // so a not-yet-active delivery check is retryable while other authorization failures are terminal.
        const authorizationFailure = error instanceof DwnError
          && error.code !== DwnErrorCode.GrantAuthorizationGrantNotYetActive;
        fail(
          authorizationFailure
            ? DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed
            : DwnErrorCode.RecordsSubscribeDeliveryFailed,
          authorizationFailure
            ? 'subscription authorization failed during delivery'
            : 'subscription delivery authorization check failed',
        );
        return false;
      }

      return true;
    };

    const deliverProjectedEvent = async (
      subscriptionEvent: SubscriptionEvent,
      fail: (code: DwnErrorCode, detail: string) => void,
    ): Promise<SubscriptionEvent | undefined> => {
      if (!await authorizeDelivery(fail)) {
        return undefined;
      }

      const { message } = subscriptionEvent.event;
      if (Records.isRecordsWrite(message)) {
        const visibleMessages = await EncryptionControl.filterVisibleControlRecords({
          tenant,
          incomingMessage       : recordsSubscribe.message,
          requester,
          recordsWriteMessages  : [message],
          validationStateReader : deps.validationStateReader,
        });
        if (visibleMessages.length === 0) {
          return undefined;
        }

        const projectedMessages = await EncryptionControl.projectCurrentAudienceRecords({
          messageStore         : deps.messageStore,
          tenant,
          recordsWriteMessages : [message],
          bypassFilters        : eventFilters,
        });
        if (projectedMessages.length === 0) {
          return undefined;
        }

        let isOccupant: boolean;
        try {
          isOccupant = await isRecordLimitOccupant({
            messageStore          : deps.messageStore,
            validationStateReader : deps.validationStateReader,
            tenant,
            message,
            messageTimestamp      : recordsSubscribe.message.descriptor.messageTimestamp,
          });
        } catch {
          fail(
            DwnErrorCode.RecordsSubscribeProjectionFailed,
            'record-limit occupancy projection failed during delivery',
          );
          return undefined;
        }

        if (!isOccupant) {
          return undefined;
        }
      }

      return subscriptionEvent;
    };

    return createGuardedSubscriptionHandler({
      signal       : input.subscriptionSignal,
      listener     : subscriptionHandler,
      processEvent : deliverProjectedEvent,
    });
  }

  private async handlePublicAudienceSubscribe(
    tenant: string,
    message: RecordsSubscribeMessage,
    recordsSubscribe: RecordsSubscribe,
    subscriptionHandler: SubscriptionListener,
    subscriptionSignal?: AbortSignal,
  ): Promise<RecordsSubscribeReply> {
    const resolution = await resolvePublicAudienceCollectionPage(tenant, recordsSubscribe, this.deps);
    if ('errorReply' in resolution) {
      return resolution.errorReply;
    }
    const { resolvedPage } = resolution;

    // Remove the undefined `authorization` property before computing the subscription CID because IPLD cannot encode it.
    delete message.authorization;
    const messageCid = await Message.getCid(message);
    const { cursor: eventLogCursor } = recordsSubscribe.message.descriptor;
    const eventFilters: Filter[] = [
      buildPublicAudienceChildFilter({
        filter  : recordsSubscribe.message.descriptor.filter,
        purpose : 'event',
        resolvedPage,
      }),
      buildPublicAudienceParentWatchFilter(resolvedPage.pageId),
    ];

    if (eventLogCursor !== undefined) {
      return this.handlePublicAudienceCursorSubscription(
        tenant, messageCid, recordsSubscribe, resolvedPage, eventFilters, eventLogCursor, subscriptionHandler, subscriptionSignal,
      );
    }

    return this.handlePublicAudienceSnapshotSubscription(
      tenant, messageCid, recordsSubscribe, resolvedPage, eventFilters, subscriptionHandler, subscriptionSignal,
    );
  }

  private async handlePublicAudienceCursorSubscription(
    tenant: string,
    messageCid: string,
    recordsSubscribe: RecordsSubscribe,
    resolvedPage: ResolvedPublicAudiencePage,
    eventFilters: Filter[],
    eventLogCursor: ProgressToken,
    subscriptionHandler: SubscriptionListener,
    subscriptionSignal?: AbortSignal,
  ): Promise<RecordsSubscribeReply> {
    const controller = new PublicAudienceSubscriptionController({
      deps         : this.deps,
      gateDelivery : false,
      recordsSubscribe,
      resolvedPage,
      subscriptionHandler,
      subscriptionSignal,
      tenant,
    });

    let subscription: EventSubscription;
    try {
      subscription = await this.deps.eventLog!.subscribe(tenant, messageCid, controller.listener, {
        cursor  : eventLogCursor,
        filters : eventFilters,
        signal  : subscriptionSignal,
      });
    } catch (error) {
      await controller.abortSetup();
      return RecordsSubscribeHandler.mapCursorSubscribeErrorToReply(error);
    }

    await controller.setSubscription(subscription);
    const earlyFailure = await RecordsSubscribeHandler.finalizeCursorSetupFailure(controller, subscriptionSignal);
    if (earlyFailure !== undefined) {
      return earlyFailure;
    }

    // Recheck page eligibility AFTER eventLog.subscribe registration and replay before returning the handle.
    const stillEligible = await isPublicAudiencePageEligible(tenant, resolvedPage, this.deps.validationStateReader);
    const postCheckFailure = await RecordsSubscribeHandler.finalizeCursorSetupFailure(controller, subscriptionSignal);
    if (postCheckFailure !== undefined) {
      return postCheckFailure;
    }
    if (!stillEligible) {
      if (controller.deliveredToCaller) {
        await controller.emitTerminalAuthorizationFailure(controller.lastCursor ?? eventLogCursor);
      } else {
        await controller.abortSetup();
      }
      return opaquePublicAudienceNotFoundReply();
    }

    controller.openDelivery();
    return {
      status: { code: 200, detail: 'OK' },
      subscription,
    };
  }

  private static async finalizeCursorSetupFailure(
    controller: PublicAudienceSubscriptionController,
    subscriptionSignal: AbortSignal | undefined,
  ): Promise<RecordsSubscribeReply | undefined> {
    if (subscriptionSignal?.aborted) {
      await controller.abortSetup();
      return RecordsSubscribeHandler.mapCursorSubscribeErrorToReply(subscriptionSignal.reason);
    }
    if (controller.hasListenerError) {
      await controller.abortSetup();
      return RecordsSubscribeHandler.mapCursorSubscribeErrorToReply(controller.listenerError);
    }
    if (controller.authorizationLostDuringSetup || controller.isClosed) {
      await controller.abortSetup();
      return opaquePublicAudienceNotFoundReply();
    }
    return undefined;
  }

  private async handlePublicAudienceSnapshotSubscription(
    tenant: string,
    messageCid: string,
    recordsSubscribe: RecordsSubscribe,
    resolvedPage: ResolvedPublicAudiencePage,
    eventFilters: Filter[],
    subscriptionHandler: SubscriptionListener,
    subscriptionSignal?: AbortSignal,
  ): Promise<RecordsSubscribeReply> {
    const controller = new PublicAudienceSubscriptionController({
      deps         : this.deps,
      gateDelivery : true,
      recordsSubscribe,
      resolvedPage,
      subscriptionHandler,
      subscriptionSignal,
      tenant,
    });
    const throwIfAborted = async (): Promise<void> => {
      if (subscriptionSignal?.aborted) {
        await controller.abortSetup();
        throw subscriptionSignal.reason;
      }
    };

    let subscription: EventSubscription;
    try {
      subscription = await this.deps.eventLog!.subscribe(tenant, messageCid, controller.listener, {
        filters : eventFilters,
        signal  : subscriptionSignal,
      });
    } catch (error) {
      await controller.abortSetup();
      throw error;
    }

    await controller.setSubscription(subscription);
    await throwIfAborted();

    // Recheck page eligibility AFTER eventLog.subscribe registration before querying the snapshot.
    if (!await isPublicAudiencePageEligible(tenant, resolvedPage, this.deps.validationStateReader)) {
      await controller.abortSetup();
      return opaquePublicAudienceNotFoundReply();
    }
    await throwIfAborted();

    let entries: RecordsQueryReplyEntry[];
    let paginationCursor: PaginationCursor | undefined;
    try {
      const queryResult = await queryPublicAudienceRecordsPage({
        deps    : this.deps,
        request : recordsSubscribe,
        resolvedPage,
        tenant,
      });
      entries = await attachInitialWrites({
        messageStore  : this.deps.messageStore,
        tenant,
        recordsWrites : queryResult.messages,
        operationName : 'RecordsSubscribe',
      });
      paginationCursor = queryResult.cursor;
    } catch (error) {
      await controller.abortSetup();
      return messageReplyFromError(error, 500);
    }
    await throwIfAborted();

    // Recheck page eligibility AFTER snapshot selection before releasing the snapshot or live events.
    if (!await isPublicAudiencePageEligible(tenant, resolvedPage, this.deps.validationStateReader)) {
      await controller.abortSetup();
      return opaquePublicAudienceNotFoundReply();
    }
    await throwIfAborted();

    controller.openDelivery();
    return {
      status : { code: 200, detail: 'OK' },
      subscription,
      entries,
      cursor : paginationCursor,
    };
  }

}
