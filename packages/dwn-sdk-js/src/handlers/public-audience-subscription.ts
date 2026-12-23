import type { GenericMessage } from '../types/message-types.js';
import type { HandlerDependencies } from '../types/method-handler.js';
import type { RecordsSubscribe } from '../interfaces/records-subscribe.js';
import type { ResolvedPublicAudiencePage } from '../core/public-audience.js';
import type {
  EventSubscription,
  ProgressToken,
  SubscriptionEvent,
  SubscriptionListener,
  SubscriptionMessage,
} from '../types/subscriptions.js';
import type { RecordsDeleteMessage, RecordsWriteMessage } from '../types/records-types.js';

import { DwnErrorCode } from '../core/dwn-error.js';
import { executeUnlessAborted } from '../utils/abort.js';
import { isRecordLimitOccupant } from '../utils/record-limit-occupancy.js';
import { Messages } from '../utils/messages.js';
import { Records } from '../utils/records.js';
import { DwnInterfaceName, DwnMethodName } from '../enums/dwn-interface-method.js';
import { isPublicAudiencePageEligible, matchesPublicAudienceMember } from '../core/public-audience.js';

export type PublicAudienceSubscriptionControllerInput = {
  deps: HandlerDependencies;
  gateDelivery: boolean;
  recordsSubscribe: RecordsSubscribe;
  resolvedPage: ResolvedPublicAudiencePage;
  subscriptionHandler: SubscriptionListener;
  subscriptionSignal?: AbortSignal;
  tenant: string;
};

/**
 * Serializes delivery, gates snapshot setup without uncapped buffering, consumes parent
 * page watch events internally, rechecks live page eligibility on every replayed/live
 * message, and owns exactly one `subscription.close()` for scoped `publicAudience`
 * subscriptions.
 */
export class PublicAudienceSubscriptionController {
  private readonly deps: HandlerDependencies;
  private readonly gateDelivery: boolean;
  private readonly recordsSubscribe: RecordsSubscribe;
  private readonly resolvedPage: ResolvedPublicAudiencePage;
  private readonly subscriptionHandler: SubscriptionListener;
  private readonly subscriptionSignal?: AbortSignal;
  private readonly tenant: string;

  private subscription?: EventSubscription;
  private closeRequested = false;
  private closePromise?: Promise<void>;
  private deliveryQueue: Promise<void> = Promise.resolve();
  private setupComplete = false;
  private _deliveredToCaller = false;
  private _authorizationLostDuringSetup = false;
  private terminalErrorEmitted = false;
  private _hasListenerError = false;
  private _listenerError: unknown;
  private _lastCursor?: ProgressToken;

  private setupGateSettled: boolean;
  private setupGateAuthorized: boolean;
  private resolveSetupGate?: (authorized: boolean) => void;
  private readonly setupGate: Promise<boolean>;

  public readonly listener: SubscriptionListener;

  public constructor(input: PublicAudienceSubscriptionControllerInput) {
    this.deps = input.deps;
    this.gateDelivery = input.gateDelivery;
    this.recordsSubscribe = input.recordsSubscribe;
    this.resolvedPage = input.resolvedPage;
    this.subscriptionHandler = input.subscriptionHandler;
    this.subscriptionSignal = input.subscriptionSignal;
    this.tenant = input.tenant;

    this.setupGateSettled = !input.gateDelivery;
    this.setupGateAuthorized = !input.gateDelivery;
    this.setupGate = input.gateDelivery
      ? new Promise<boolean>((resolve): void => { this.resolveSetupGate = resolve; })
      : Promise.resolve(true);

    this.listener = (message): Promise<void> => {
      const next = this.deliveryQueue.then((): Promise<void> => this.deliver(message));
      this.deliveryQueue = next.catch((): Promise<void> => this.closeSubscription());
      return this.gateDelivery || this.setupComplete ? this.deliveryQueue : next;
    };
  }

  public get authorizationLostDuringSetup(): boolean {
    return this._authorizationLostDuringSetup;
  }

  public get deliveredToCaller(): boolean {
    return this._deliveredToCaller;
  }

  public get hasListenerError(): boolean {
    return this._hasListenerError;
  }

  public get isClosed(): boolean {
    return this.closeRequested;
  }

  public get lastCursor(): ProgressToken | undefined {
    return this._lastCursor;
  }

  public get listenerError(): unknown {
    return this._listenerError;
  }

  public abortSetup(): Promise<void> {
    this.settleSetupGate(false);
    return this.closeSubscription();
  }

  public openDelivery(): void {
    this.setupComplete = true;
    this.settleSetupGate(true);
  }

  public async setSubscription(eventSubscription: EventSubscription): Promise<void> {
    this.subscription = eventSubscription;
    if (this.closeRequested || this.subscriptionSignal?.aborted) {
      await this.closeSubscription();
    }
  }

  public async emitTerminalAuthorizationFailure(cursor: ProgressToken): Promise<void> {
    await this.emitTerminalError(
      cursor,
      DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed,
      'public audience subscription authorization failed during delivery',
    );
  }

  private settleSetupGate(authorized: boolean): void {
    if (!this.setupGateSettled) {
      this.setupGateSettled = true;
      this.setupGateAuthorized = authorized;
      this.resolveSetupGate?.(authorized);
    }
  }

  private closeSubscription(): Promise<void> {
    this.closeRequested = true;
    if (this.subscription === undefined) {
      return Promise.resolve();
    }
    const installedSubscription = this.subscription;
    this.closePromise ??= Promise.resolve()
      .then((): Promise<void> => installedSubscription.close())
      .catch((): void => {});
    return this.closePromise;
  }

  private isStopped(): boolean {
    return this.closeRequested || this.subscriptionSignal?.aborted === true;
  }

  private async invokeListener(msg: SubscriptionMessage): Promise<void> {
    try {
      await this.subscriptionHandler(msg);
    } catch (error) {
      if (!this._hasListenerError) {
        this._hasListenerError = true;
        this._listenerError = error;
      }
      await this.closeSubscription();
      if (!this.gateDelivery && !this.setupComplete) {
        throw error;
      }
    }
  }

  private async emitTerminalError(cursor: ProgressToken, code: DwnErrorCode, detail: string): Promise<void> {
    if (this.terminalErrorEmitted || this.subscriptionSignal?.aborted) {
      await this.closeSubscription();
      return;
    }
    this.terminalErrorEmitted = true;
    await this.closeSubscription();
    if (this.subscriptionSignal?.aborted) {
      return;
    }
    await this.invokeListener({ type: 'error', cursor, error: { code, detail } });
  }

  private async handleIneligiblePage(cursor: ProgressToken): Promise<void> {
    if (!this.setupComplete && !this._deliveredToCaller) {
      this._authorizationLostDuringSetup = true;
      await this.closeSubscription();
      return;
    }
    await this.emitTerminalAuthorizationFailure(cursor);
  }

  private async deliver(message: SubscriptionMessage): Promise<void> {
    if (this.gateDelivery && !this.setupGateSettled) {
      const authorized = await executeUnlessAborted(this.setupGate, this.subscriptionSignal).catch((): boolean => false);
      if (!authorized) {
        return;
      }
    }

    if (this.isStopped() || (this.gateDelivery && !this.setupGateAuthorized)) {
      return;
    }

    if (message.type === 'eose') {
      await this.deliverEose(message);
      return;
    }

    if (message.type !== 'event') {
      await this.invokeListener(message);
      return;
    }

    await this.deliverEvent(message);
  }

  private async deliverEose(message: Extract<SubscriptionMessage, { type: 'eose' }>): Promise<void> {
    const eligible = await isPublicAudiencePageEligible(this.tenant, this.resolvedPage, this.deps.validationStateReader);
    if (this.isStopped()) {
      return;
    }
    if (!eligible) {
      await this.handleIneligiblePage(message.cursor);
      return;
    }
    this._deliveredToCaller = true;
    this._lastCursor = message.cursor;
    await this.invokeListener(message);
  }

  private async deliverEvent(message: SubscriptionEvent): Promise<void> {
    const eligible = await isPublicAudiencePageEligible(this.tenant, this.resolvedPage, this.deps.validationStateReader);
    if (this.isStopped()) {
      return;
    }
    if (!eligible) {
      await this.handleIneligiblePage(message.cursor);
      return;
    }

    const eventMessage = message.event.message;
    // Consume parent watch events internally; never forward page writes/deletes to child subscribers.
    if (PublicAudienceSubscriptionController.getEventRecordId(eventMessage) === this.resolvedPage.pageId) {
      return;
    }

    if (Records.isRecordsWrite(eventMessage)) {
      await this.deliverChildWrite(message, eventMessage);
      return;
    }

    if (
      eventMessage.descriptor.interface === DwnInterfaceName.Records &&
      eventMessage.descriptor.method === DwnMethodName.Delete
    ) {
      await this.deliverChildDelete(message, eventMessage as RecordsDeleteMessage);
    }
  }

  private async deliverChildWrite(message: SubscriptionEvent, writeMessage: RecordsWriteMessage): Promise<void> {
    if (!matchesPublicAudienceMember(writeMessage, this.resolvedPage)) {
      return;
    }

    let isOccupant: boolean;
    try {
      isOccupant = await isRecordLimitOccupant({
        messageStore          : this.deps.messageStore,
        validationStateReader : this.deps.validationStateReader,
        tenant                : this.tenant,
        message               : writeMessage,
        messageTimestamp      : this.recordsSubscribe.message.descriptor.messageTimestamp,
      });
    } catch {
      await this.emitTerminalError(
        message.cursor,
        DwnErrorCode.RecordsSubscribeProjectionFailed,
        'record-limit occupancy projection failed during delivery',
      );
      return;
    }

    if (this.isStopped() || !isOccupant) {
      return;
    }

    this._deliveredToCaller = true;
    this._lastCursor = message.cursor;
    await this.invokeListener(message);
  }

  private async deliverChildDelete(message: SubscriptionEvent, deleteMessage: RecordsDeleteMessage): Promise<void> {
    const initialWrite = message.event.initialWrite
      ?? await this.deps.validationStateReader.fetchInitialWrite(this.tenant, deleteMessage.descriptor.recordId);
    if (this.isStopped()) {
      return;
    }
    if (initialWrite === undefined || !matchesPublicAudienceMember(initialWrite, this.resolvedPage)) {
      return;
    }

    const eventToDeliver: SubscriptionEvent = message.event.initialWrite !== undefined
      ? message
      : {
        ...message,
        event: {
          ...message.event,
          initialWrite: Messages.detachEncodedData(initialWrite).message as RecordsWriteMessage,
        },
      };
    this._deliveredToCaller = true;
    this._lastCursor = message.cursor;
    await this.invokeListener(eventToDeliver);
  }

  private static getEventRecordId(message: GenericMessage): string | undefined {
    return Records.isRecordsWrite(message)
      ? message.recordId
      : (message.descriptor as { recordId?: string }).recordId;
  }
}
