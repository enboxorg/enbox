import type { DwnPaginationCursor } from '@enbox/agent';
import type { ProgressToken } from '@enbox/dwn-sdk-js';
import type { ReaderRecordsQueryResponse } from './dwn-reader-api.js';
import type { ReadOnlyRecord } from './read-only-record.js';
import type {
  PublicAudienceInitialSubscribeOptions,
  PublicAudienceQueryOptions,
  PublicAudienceSubscribeOptions,
  PublicAudienceSubscribeResponse,
  PublicAudienceSubscription,
  PublicAudienceSubscriptionEvent,
  PublicAudienceSubscriptionHandler,
} from './public-audience-view.js';

import { SubscriptionHandlerTerminalError } from '@enbox/dwn-clients';
import { DateSort, DwnErrorCode } from '@enbox/dwn-sdk-js';

type InitialSubscriptionDeps = {
  closeView: () => Promise<void>;
  createAccessLostError: (detail: string, code?: string) => Error;
  isViewClosed: () => boolean;
  query: (options: PublicAudienceQueryOptions) => Promise<ReaderRecordsQueryResponse>;
  refreshPage: () => Promise<ReadOnlyRecord>;
  registerHandle: (handle: PublicAudienceSubscription) => void;
  subscribeRaw: (
    handler: PublicAudienceSubscriptionHandler,
    options: PublicAudienceSubscribeOptions,
    onResubscribe: (cursor: ProgressToken | undefined) => void,
  ) => Promise<PublicAudienceSubscribeResponse>;
  unregisterHandle: (handle: PublicAudienceSubscription) => void;
};

type ErrorEvent = Extract<PublicAudienceSubscriptionEvent, { type: 'error' }>;
type HydrationState = { buffered: PublicAudienceSubscriptionEvent[]; error?: ErrorEvent };

function errorCodeOf(error: unknown): string | undefined {
  return (error as { code?: string })?.code;
}

function isAccessLostCode(code: string | undefined): boolean {
  return code === DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed;
}

function isProgressGapError(error: { code: string; detail: string }): boolean {
  return error.code === 'ProgressGap'
    || error.code === DwnErrorCode.EventLogProgressGap
    || (error.code === 'SubscriptionRecoveryFailed' && /\b410\b|ProgressGap|Progress token gap/i.test(error.detail));
}

function writeVersionKey(record: ReadOnlyRecord): string {
  return `${record.timestamp}|${record.dataCid}`;
}

/**
 * Coordinates `{ initial: true }` delivery, pagination draining, overlap buffering,
 * pre-cursor reconnect re-drain, and progress-gap recovery for {@link PublicAudienceView.subscribe}.
 */
export class PublicAudienceInitialSubscription {
  private readonly _deps: InitialSubscriptionDeps;
  private readonly _handler: PublicAudienceSubscriptionHandler;
  private readonly _queryOptions: PublicAudienceQueryOptions;
  private readonly _seenWrites = new Map<string, string>();
  private readonly _handle: PublicAudienceSubscription;

  private _activeSub?: PublicAudienceSubscription;
  private _generation = 0;
  private _closed = false;
  private _accessLostForwarded = false;
  private _hasProgressToken = false;
  private _lastResubscribeHadCursor?: boolean;
  private _hydration?: HydrationState;
  private _queue: Promise<void> = Promise.resolve();

  private constructor(
    deps: InitialSubscriptionDeps,
    options: PublicAudienceInitialSubscribeOptions,
    handler: PublicAudienceSubscriptionHandler,
  ) {
    this._deps = deps;
    this._handler = handler;
    this._queryOptions = {
      dateSort   : options.dateSort ?? DateSort.CreatedAscending,
      filter     : options.filter,
      pagination : options.pagination,
    };
    this._handle = { close: (): Promise<void> => this.close() };
  }

  public static async open(
    deps: InitialSubscriptionDeps,
    options: PublicAudienceInitialSubscribeOptions,
    handler: PublicAudienceSubscriptionHandler,
  ): Promise<PublicAudienceSubscription> {
    const controller = new PublicAudienceInitialSubscription(deps, options, handler);
    await controller.establishInitial();
    return controller._handle;
  }

  public async close(): Promise<void> {
    this._closed = true;
    this._generation += 1;
    // Keep `_hydration` defined (only draining `buffered`) so mid-hydration withdrawal
    // closing the view before `onRawEvent` still records `_hydration.error` instead of forwarding.
    if (this._hydration !== undefined) {
      this._hydration.buffered = [];
    }
    this._deps.unregisterHandle(this._handle);
    const sub = this._activeSub;
    this._activeSub = undefined;
    if (sub !== undefined) {
      await sub.close();
    }
  }

  private async establishInitial(): Promise<void> {
    this._deps.registerHandle(this._handle);
    try {
      await this.openAndHydrateGeneration();
    } catch (error) {
      if (isAccessLostCode(errorCodeOf(error))) {
        await this._deps.closeView();
      } else {
        await this.close();
      }
      throw error;
    }
  }

  private async openAndHydrateGeneration(): Promise<void> {
    const gen = ++this._generation;
    this._hasProgressToken = false;
    this._lastResubscribeHadCursor = undefined;
    const hydration: HydrationState = { buffered: [] };
    this._hydration = hydration;

    const reply = await this._deps.subscribeRaw(
      (event): Promise<void> | void => this.onRawEvent(gen, event),
      this._queryOptions,
      (cursor): void => {
        if (gen === this._generation) {
          this._lastResubscribeHadCursor = cursor !== undefined;
        }
      },
    );

    try {
      this.assertHydrationActive(gen);
      this.assertOkStatus(reply.status, 'subscribe', reply.subscription !== undefined);
    } catch (error) {
      await reply.subscription?.close();
      throw error;
    }

    this._activeSub = reply.subscription;

    await this.deliverRecords(reply.records, gen);
    if (reply.cursor !== undefined) {
      await this.drainQueryPages(reply.cursor, gen);
    }
    await this.flushBufferedEvents(hydration, gen);

    this.assertHydrationActive(gen);
    this._hydration = undefined;
  }

  private assertOkStatus(status: { code: number; detail: string }, operation: string, hasRequiredResult = true): void {
    if (status.code === 200 && hasRequiredResult) {
      return;
    }
    if (status.code === 404) {
      throw this._deps.createAccessLostError(
        `PublicAudienceView: ${operation} unavailable (${status.code}: ${status.detail}).`,
        DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed,
      );
    }
    throw new Error(`PublicAudienceView: ${operation} failed (${status.code}: ${status.detail}).`);
  }

  private assertHydrationActive(gen: number): void {
    if (this._hydration?.error !== undefined) {
      const { code, detail } = this._hydration.error.error;
      throw this._deps.createAccessLostError(detail, code);
    }
    if (this._closed || gen !== this._generation || this._deps.isViewClosed()) {
      throw this._deps.createAccessLostError('PublicAudienceView: view has been closed or lost access.');
    }
  }

  private onRawEvent(gen: number, event: PublicAudienceSubscriptionEvent): Promise<void> | void {
    if (event.type === 'error' && isAccessLostCode(event.error.code)) {
      return this.handleAccessLostRawEvent(event);
    }

    if (this._closed || gen !== this._generation) {
      return;
    }

    if (this._hydration !== undefined) {
      if (event.type === 'error') {
        this._hydration.error ??= event;
      } else {
        this._hydration.buffered.push(event);
      }
      return;
    }

    return this.enqueue((): Promise<void> => this.processLiveEvent(gen, event));
  }

  private handleAccessLostRawEvent(event: ErrorEvent): Promise<void> | void {
    this._closed = true;
    this._generation += 1;
    if (this._hydration !== undefined) {
      this._hydration.error = event;
      return;
    }
    if (this._accessLostForwarded) {
      return;
    }
    this._accessLostForwarded = true;
    return this.enqueue(async (): Promise<void> => {
      await this._handler(event);
    });
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this._queue.then(task);
    this._queue = run.catch((): void => {});
    return run;
  }

  private async processLiveEvent(gen: number, event: PublicAudienceSubscriptionEvent, live = true): Promise<void> {
    if (this._closed || gen !== this._generation) {
      return;
    }

    if (event.type === 'error') {
      await this.handleLiveError(gen, event);
      return;
    }

    if (event.type === 'reconnected') {
      await this.handleReconnected(gen);
      return;
    }

    try {
      await this.dispatchEvent(event);
    } catch (error) {
      if (!live) {
        throw error;
      }
      await this.failLiveDelivery(gen, event, error);
    }
  }

  private async dispatchEvent(
    event: Exclude<PublicAudienceSubscriptionEvent, { type: 'error' | 'reconnected' }>,
  ): Promise<void> {
    switch (event.type) {
      case 'write':
        await this.deliverWrite(event);
        if (event.cursor !== undefined) {
          this._hasProgressToken = true;
        }
        return;
      case 'delete':
        await this._handler(event);
        this._seenWrites.delete(event.recordId);
        this._hasProgressToken = true;
        return;
      case 'eose':
        await this._handler(event);
        this._hasProgressToken = true;
        return;
      default:
        await this._handler(event);
    }
  }

  private async notifyErrorSafely(event: ErrorEvent): Promise<void> {
    try {
      await this._handler(event);
    } catch {
      // Never let a throwing error listener prevent cleanup or terminal error propagation.
    }
  }

  private async failLiveDelivery(
    gen: number,
    event: PublicAudienceSubscriptionEvent,
    error: unknown,
  ): Promise<never> {
    const detail = error instanceof Error ? error.message : String(error);
    if (this._closed || gen !== this._generation) {
      throw new SubscriptionHandlerTerminalError(detail);
    }
    await this.close();
    const cursor = 'cursor' in event ? event.cursor : undefined;
    await this.notifyErrorSafely({
      type  : 'error',
      ...(cursor === undefined ? {} : { cursor }),
      error : { code: errorCodeOf(error) ?? 'SubscriptionDeliveryFailed', detail },
    });
    throw new SubscriptionHandlerTerminalError(detail);
  }

  private async handleReconnected(gen: number): Promise<void> {
    const hadCursor = this._lastResubscribeHadCursor ?? this._hasProgressToken;
    this._lastResubscribeHadCursor = undefined;
    try {
      if (!hadCursor) {
        await this.drainQueryPages(undefined, gen);
      }
      if (!this._closed && gen === this._generation) {
        await this._handler({ type: 'reconnected' });
      }
    } catch (error) {
      await this.handleRecoveryFailure(error);
    }
  }

  private async handleLiveError(gen: number, event: ErrorEvent): Promise<void> {
    if (!isProgressGapError(event.error)) {
      await this.close();
      await this.notifyErrorSafely(event);
      return;
    }

    const oldSub = this._activeSub;
    this._activeSub = undefined;
    await oldSub?.close().catch((): void => {});

    try {
      await this._deps.refreshPage();
      if (this._closed || gen !== this._generation) {
        return;
      }
      await this.openAndHydrateGeneration();
      if (!this._closed) {
        await this._handler({ type: 'reconnected' });
      }
    } catch (error) {
      await this.handleRecoveryFailure(error);
    }
  }

  private async handleRecoveryFailure(error: unknown): Promise<void> {
    const code = errorCodeOf(error);
    const detail = error instanceof Error ? error.message : String(error);
    if (isAccessLostCode(code)) {
      if (this._accessLostForwarded) {
        return;
      }
      this._accessLostForwarded = true;
      await this._deps.closeView();
    } else if (this._closed) {
      return;
    } else {
      await this.close();
    }
    await this.notifyErrorSafely({
      type  : 'error',
      error : { code: code ?? 'SubscriptionRecoveryFailed', detail },
    });
  }

  private async drainQueryPages(initialCursor: DwnPaginationCursor | undefined, gen: number): Promise<void> {
    let cursor = initialCursor;
    do {
      this.assertHydrationActive(gen);
      const pagination = cursor === undefined
        ? this._queryOptions.pagination
        : { ...this._queryOptions.pagination, cursor };
      let reply: ReaderRecordsQueryResponse;
      try {
        reply = await this._deps.query({ ...this._queryOptions, pagination });
      } catch (error) {
        this.assertHydrationActive(gen);
        throw error;
      }
      this.assertOkStatus(reply.status, 'query');
      await this.deliverRecords(reply.records, gen);
      cursor = reply.cursor;
    } while (cursor !== undefined);
  }

  private async deliverRecords(records: ReadOnlyRecord[], gen: number): Promise<void> {
    for (const record of records) {
      this.assertHydrationActive(gen);
      await this.deliverWrite({ type: 'write', record });
    }
  }

  private async flushBufferedEvents(hydration: HydrationState, gen: number): Promise<void> {
    while (hydration.buffered.length > 0) {
      const batch = hydration.buffered;
      hydration.buffered = [];
      for (const event of batch) {
        this.assertHydrationActive(gen);
        await this.processLiveEvent(gen, event, false);
      }
    }
  }

  private async deliverWrite(event: Extract<PublicAudienceSubscriptionEvent, { type: 'write' }>): Promise<void> {
    const version = writeVersionKey(event.record);
    if (this._seenWrites.get(event.record.id) === version) {
      return;
    }
    await this._handler(event);
    this._seenWrites.set(event.record.id, version);
  }
}
