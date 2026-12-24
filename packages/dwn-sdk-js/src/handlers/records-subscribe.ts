import type { Filter } from '../types/query-types.js';
import type { RecordsCollectionVisibility } from './records-collection.js';
import type { ResolvedModuleRole } from '../core/module-authorization-action.js';
import type { ResolvedPublicAudiencePage } from '../core/public-audience.js';
import type { ControlledGuardedSubscriptionHandler, GuardedSubscriptionSetupMode } from './guarded-subscription.js';
import type { EventSubscription, ProgressGapInfo, ProgressToken, SubscriptionEvent, SubscriptionListener } from '../types/subscriptions.js';
import type { HandlerDependencies, MethodHandler } from '../types/method-handler.js';
import type {
  RecordsDeleteMessage,
  RecordsSubscribeMessage,
  RecordsSubscribeReply,
  RecordsWriteMessage,
} from '../types/records-types.js';

import { attachInitialWrites } from '../utils/initial-write-attachment.js';
import { createGuardedSubscriptionHandler } from './guarded-subscription.js';
import { EncryptionControl } from '../core/encryption-control.js';
import { executeUnlessAborted } from '../utils/abort.js';
import { GrantAuthorization } from '../core/grant-authorization.js';
import { isRecordLimitOccupant } from '../utils/record-limit-occupancy.js';
import { Message } from '../core/message.js';
import { messageReplyFromError } from '../core/message-reply.js';
import { Messages } from '../utils/messages.js';
import { PermissionGrant } from '../modules/permission-grant.js';
import { Records } from '../utils/records.js';
import { RecordsSubscribe } from '../interfaces/records-subscribe.js';
import { Time } from '../utils/time.js';
import { verifyModuleRoleRecord } from '../core/module-authorization-action.js';
import {
  authorizeRecordsCollection,
  buildRecordsEventFilters,
  queryPublicAudienceRecordsPage,
  queryVisibleRecordsPage,
} from './records-collection.js';
import {
  buildPublicAudienceChildFilter,
  fetchEligiblePublicAudiencePage,
  matchesPublicAudienceMember,
  resolvePublicAudienceRequest,
} from '../core/public-audience.js';
import { DwnError, DwnErrorCode } from '../core/dwn-error.js';
import { DwnInterfaceName, DwnMethodName } from '../enums/dwn-interface-method.js';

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

type SubscriptionPlan =
  | { errorReply: RecordsSubscribeReply }
  | { emptyVisibility: true; messageCid: string }
  | {
    eventFilters: Filter[];
    guardedSubscriptionHandler: ControlledGuardedSubscriptionHandler;
    messageCid: string;
    publicAudiencePage?: ResolvedPublicAudiencePage;
    visibility: RecordsCollectionVisibility;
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

    const { cursor: eventLogCursor } = recordsSubscribe.message.descriptor;
    const plan = await this.resolveSubscriptionPlan({
      eventLogCursor,
      message,
      recordsSubscribe,
      subscriptionHandler,
      subscriptionSignal,
      tenant,
    });
    if ('errorReply' in plan) {
      return plan.errorReply;
    }
    if ('emptyVisibility' in plan) {
      return this.handleEmptyVisibilitySubscription(tenant, plan.messageCid, eventLogCursor, subscriptionHandler, subscriptionSignal);
    }

    const { eventFilters, guardedSubscriptionHandler, messageCid, publicAudiencePage, visibility } = plan;
    if (eventLogCursor !== undefined) {
      // ---- Cursor mode: catch-up from EventLog + EOSE + live ----
      // All catch-up, buffering, dedup, and EOSE delivery are handled by the
      // EventLog implementation. The handler just passes the cursor and filters.
      // The subscriptionHandler receives SubscriptionMessage (event + EOSE) directly.
      return this.handleCursorSubscription(
        tenant, messageCid, eventFilters, eventLogCursor, guardedSubscriptionHandler, subscriptionSignal, publicAudiencePage,
      );
    }

    // ---- No cursor: existing behavior (initial snapshot from MessageStore) ----
    return this.handleSnapshotSubscription(
      tenant, messageCid, recordsSubscribe, eventFilters, visibility, guardedSubscriptionHandler, subscriptionSignal, publicAudiencePage,
    );
  }

  /**
   * Resolves authorization, event filters, visibility, and delivery guard for either a scoped
   * `publicAudience: true` subscription or a standard Records subscription.
   */
  private async resolveSubscriptionPlan(input: {
    eventLogCursor?: ProgressToken;
    message: RecordsSubscribeMessage;
    recordsSubscribe: RecordsSubscribe;
    subscriptionHandler: SubscriptionListener;
    subscriptionSignal?: AbortSignal;
    tenant: string;
  }): Promise<SubscriptionPlan> {
    const { eventLogCursor, message, recordsSubscribe, subscriptionHandler, subscriptionSignal, tenant } = input;
    if (message.descriptor.publicAudience === true) {
      const resolution = await resolvePublicAudienceRequest(tenant, message, this.deps.validationStateReader);
      if ('errorReply' in resolution) {
        return resolution;
      }
      const { resolvedPage } = resolution;
      delete message.authorization;
      const messageCid = await Message.getCid(message);
      const eventFilters: Filter[] = [
        buildPublicAudienceChildFilter(message.descriptor.filter, resolvedPage, 'event'),
        { interface: DwnInterfaceName.Records, recordId: resolvedPage.pageId },
      ];
      const guardedSubscriptionHandler = RecordsSubscribeHandler.createPublicAudienceDeliveryGuard({
        deps      : this.deps,
        recordsSubscribe,
        resolvedPage,
        setupMode : eventLogCursor === undefined ? 'snapshot' : 'replay',
        subscriptionHandler,
        subscriptionSignal,
        tenant,
      });
      return { eventFilters, guardedSubscriptionHandler, messageCid, publicAudiencePage: resolvedPage, visibility: 'published' };
    }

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
    const eventFilters = buildRecordsEventFilters(recordsSubscribe, visibility);
    const messageCid = await Message.getCid(message);
    if (eventFilters.length === 0) {
      return { emptyVisibility: true, messageCid };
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
    return { eventFilters, guardedSubscriptionHandler, messageCid, visibility };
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
    guardedSubscriptionHandler: ControlledGuardedSubscriptionHandler,
    subscriptionSignal?: AbortSignal,
    publicAudiencePage?: ResolvedPublicAudiencePage,
  ): Promise<RecordsSubscribeReply> {
    try {
      const subscription = await this.deps.eventLog!.subscribe(tenant, messageCid, guardedSubscriptionHandler.listener, {
        cursor  : eventLogCursor,
        filters : eventFilters,
        signal  : subscriptionSignal,
      });
      await guardedSubscriptionHandler.setSubscription(subscription);

      if (publicAudiencePage !== undefined) {
        const failure = await this.finalizePublicAudienceCursorSetup(
          tenant, publicAudiencePage, eventLogCursor, guardedSubscriptionHandler, subscriptionSignal,
        );
        if (failure !== undefined) {
          return failure;
        }
      }

      return {
        status: { code: 200, detail: 'OK' },
        subscription,
      };
    } catch (error) {
      await guardedSubscriptionHandler.abortSetup();
      return RecordsSubscribeHandler.mapCursorSubscribeErrorToReply(error);
    }
  }

  private async finalizePublicAudienceCursorSetup(
    tenant: string,
    resolvedPage: ResolvedPublicAudiencePage,
    eventLogCursor: ProgressToken,
    guarded: ControlledGuardedSubscriptionHandler,
    subscriptionSignal?: AbortSignal,
  ): Promise<RecordsSubscribeReply | undefined> {
    const abortOrListenerError = (): RecordsSubscribeReply | undefined => {
      if (!subscriptionSignal?.aborted && !guarded.hasListenerError) {
        return undefined;
      }
      return RecordsSubscribeHandler.mapCursorSubscribeErrorToReply(
        subscriptionSignal?.aborted ? subscriptionSignal.reason : guarded.listenerError,
      );
    };

    const setupError = async (): Promise<RecordsSubscribeReply | undefined> => {
      const errorReply = abortOrListenerError();
      if (errorReply !== undefined) {
        await guarded.abortSetup();
        return errorReply;
      }
      if (guarded.isClosed) {
        await guarded.abortSetup();
        return { status: { code: 404, detail: 'Not Found' } };
      }
      return undefined;
    };

    const earlyFailure = await setupError();
    if (earlyFailure !== undefined) {
      return earlyFailure;
    }

    const stillEligible = await fetchEligiblePublicAudiencePage(tenant, resolvedPage, this.deps.validationStateReader) !== undefined;
    const postCheckFailure = await setupError();
    if (postCheckFailure !== undefined) {
      return postCheckFailure;
    }
    if (!stillEligible) {
      if (guarded.deliveredToCaller) {
        await guarded.emitTerminalError(
          guarded.lastCursor ?? eventLogCursor,
          DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed,
          'public audience subscription authorization failed during delivery',
        );
      } else {
        await guarded.abortSetup();
      }
      return abortOrListenerError() ?? { status: { code: 404, detail: 'Not Found' } };
    }

    guarded.openDelivery();
    return undefined;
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
    guardedSubscriptionHandler: ControlledGuardedSubscriptionHandler,
    subscriptionSignal?: AbortSignal,
    publicAudiencePage?: ResolvedPublicAudiencePage,
  ): Promise<RecordsSubscribeReply> {
    const checkSnapshotEligibility = async (): Promise<RecordsSubscribeReply | undefined> => {
      subscriptionSignal?.throwIfAborted();
      const eligible = await fetchEligiblePublicAudiencePage(tenant, publicAudiencePage!, this.deps.validationStateReader);
      subscriptionSignal?.throwIfAborted();
      if (eligible === undefined) {
        await guardedSubscriptionHandler.abortSetup();
        return { status: { code: 404, detail: 'Not Found' } };
      }
      return undefined;
    };

    // Step 1: Register event listener FIRST to ensure no events are missed between query and subscribe
    let subscription: EventSubscription;
    try {
      subscription = await this.deps.eventLog!.subscribe(tenant, messageCid, guardedSubscriptionHandler.listener, {
        filters : eventFilters,
        signal  : subscriptionSignal,
      });
    } catch (error) {
      await guardedSubscriptionHandler.abortSetup();
      throw error;
    }
    await guardedSubscriptionHandler.setSubscription(subscription);

    // Step 2: Recheck eligibility and query for initial snapshot of matching records
    try {
      if (publicAudiencePage !== undefined) {
        const postRegFailure = await checkSnapshotEligibility();
        if (postRegFailure !== undefined) {
          return postRegFailure;
        }
      }

      const queryResult = publicAudiencePage !== undefined
        ? await queryPublicAudienceRecordsPage(tenant, recordsSubscribe, publicAudiencePage, this.deps)
        : await queryVisibleRecordsPage({ deps: this.deps, tenant, request: recordsSubscribe, visibility });

      const entries = await attachInitialWrites({
        messageStore  : this.deps.messageStore,
        tenant,
        recordsWrites : queryResult.messages,
        operationName : 'RecordsSubscribe',
      });

      if (publicAudiencePage !== undefined) {
        const postSnapFailure = await checkSnapshotEligibility();
        if (postSnapFailure !== undefined) {
          return postSnapFailure;
        }
        guardedSubscriptionHandler.openDelivery();
      }

      // Step 3: Return subscription + initial entries + cursor
      return { status: { code: 200, detail: 'OK' }, subscription, entries, cursor: queryResult.cursor };
    } catch (error) {
      await guardedSubscriptionHandler.abortSetup();
      if (subscriptionSignal?.aborted) {
        throw subscriptionSignal.reason;
      }
      return messageReplyFromError(error, 500);
    }
  }

  private static async checkRecordLimitOccupant(
    deps: HandlerDependencies,
    tenant: string,
    message: RecordsWriteMessage,
    messageTimestamp: string,
    fail: (code: DwnErrorCode, detail: string) => void,
  ): Promise<boolean> {
    try {
      return await isRecordLimitOccupant({
        messageStore          : deps.messageStore,
        validationStateReader : deps.validationStateReader,
        tenant,
        message,
        messageTimestamp,
      });
    } catch {
      fail(DwnErrorCode.RecordsSubscribeProjectionFailed, 'record-limit occupancy projection failed during delivery');
      return false;
    }
  }

  private static createPublicAudienceDeliveryGuard(input: {
    deps: HandlerDependencies;
    recordsSubscribe: RecordsSubscribe;
    resolvedPage: ResolvedPublicAudiencePage;
    setupMode: Extract<GuardedSubscriptionSetupMode, 'snapshot' | 'replay'>;
    subscriptionHandler: SubscriptionListener;
    subscriptionSignal?: AbortSignal;
    tenant: string;
  }): ControlledGuardedSubscriptionHandler {
    const { deps, recordsSubscribe, resolvedPage, setupMode, subscriptionHandler, subscriptionSignal, tenant } = input;
    const ensureEligible = async (fail: (code: DwnErrorCode, detail: string) => void): Promise<boolean> => {
      if (await fetchEligiblePublicAudiencePage(tenant, resolvedPage, deps.validationStateReader) !== undefined) {
        return true;
      }
      fail(DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed, 'public audience subscription authorization failed during delivery');
      return false;
    };

    return createGuardedSubscriptionHandler({
      listener     : subscriptionHandler,
      onEose       : (_eose, fail): Promise<boolean> => ensureEligible(fail),
      setupMode,
      signal       : subscriptionSignal,
      processEvent : async (subscriptionEvent, fail): Promise<SubscriptionEvent | undefined> => {
        if (!await ensureEligible(fail)) {
          return undefined;
        }
        const eventMessage = subscriptionEvent.event.message;
        const recordId = Records.isRecordsWrite(eventMessage)
          ? eventMessage.recordId
          : (eventMessage.descriptor as { recordId?: string }).recordId;
        if (recordId === resolvedPage.pageId) {
          return undefined;
        }
        if (Records.isRecordsWrite(eventMessage)) {
          return matchesPublicAudienceMember(eventMessage, resolvedPage)
            && await RecordsSubscribeHandler.checkRecordLimitOccupant(
              deps, tenant, eventMessage, recordsSubscribe.message.descriptor.messageTimestamp, fail,
            )
            ? subscriptionEvent
            : undefined;
        }
        if (eventMessage.descriptor.interface === DwnInterfaceName.Records && eventMessage.descriptor.method === DwnMethodName.Delete) {
          const initialWrite = subscriptionEvent.event.initialWrite
            ?? await deps.validationStateReader.fetchInitialWrite(tenant, (eventMessage as RecordsDeleteMessage).descriptor.recordId);
          if (initialWrite === undefined || !matchesPublicAudienceMember(initialWrite, resolvedPage)) {
            return undefined;
          }
          return subscriptionEvent.event.initialWrite !== undefined ? subscriptionEvent : {
            ...subscriptionEvent,
            event: { ...subscriptionEvent.event, initialWrite: Messages.detachEncodedData(initialWrite).message as RecordsWriteMessage },
          };
        }
        return undefined;
      },
    });
  }

  private static createDeliveryGuard(input: {
    deliveryAuthorization?: RecordsSubscribeDeliveryAuthorization;
    deps: HandlerDependencies;
    eventFilters: Filter[];
    recordsSubscribe: RecordsSubscribe;
    subscriptionHandler: SubscriptionListener;
    subscriptionSignal?: AbortSignal;
    tenant: string;
  }): ControlledGuardedSubscriptionHandler {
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

        const isOccupant = await RecordsSubscribeHandler.checkRecordLimitOccupant(
          deps, tenant, message, recordsSubscribe.message.descriptor.messageTimestamp, fail,
        );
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

}
