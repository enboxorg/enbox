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

function isProgressGapError(error: { code: string; detail: string }): boolean {
  return error.code === 'ProgressGap'
    || error.code === DwnErrorCode.EventLogProgressGap
    || (error.code === 'SubscriptionRecoveryFailed' && /\b410\b|ProgressGap|Progress token gap/i.test(error.detail));
}

function writeVersionKey(record: ReadOnlyRecord): string {
  return `${record.timestamp}|${record.dataCid}`;
}

function carriesProgressToken(event: PublicAudienceSubscriptionEvent): boolean {
  return (event.type === 'write' && event.cursor !== undefined)
    || event.type === 'delete'
    || event.type === 'eose';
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
  private _hydrating = false;
  private _buffered: PublicAudienceSubscriptionEvent[] = [];
  private _hydratingError?: ErrorEvent;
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
      if ((error as { code?: string })?.code === DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed) {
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
    this._hydrating = true;
    this._buffered = [];
    this._hydratingError = undefined;

    const reply = await this._deps.subscribeRaw(
      (event): Promise<void> | void => this.onRawEvent(gen, event),
      this._queryOptions,
      (cursor): void => {
        if (gen === this._generation) {
          this._lastResubscribeHadCursor = cursor !== undefined;
        }
      },
    );

    if (this._closed || this._deps.isViewClosed() || gen !== this._generation) {
      await reply.subscription?.close();
      this.assertHydrationActive(gen);
    }

    if (reply.status.code !== 200 || reply.subscription === undefined) {
      await reply.subscription?.close();
      if (reply.status.code === 404) {
        throw this._deps.createAccessLostError(
          `PublicAudienceView: subscription unavailable (${reply.status.code}: ${reply.status.detail}).`,
          DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed,
        );
      }
      throw new Error(`PublicAudienceView: subscribe failed (${reply.status.code}: ${reply.status.detail}).`);
    }

    this._activeSub = reply.subscription;

    await this.deliverRecords(reply.records, gen);
    if (reply.cursor !== undefined) {
      await this.drainQueryPages(reply.cursor, gen);
    }
    await this.flushBufferedEvents(gen);

    this.assertHydrationActive(gen);
    this._hydrating = false;
  }

  private assertHydrationActive(gen: number): void {
    if (this._hydratingError !== undefined) {
      const { code, detail } = this._hydratingError.error;
      throw this._deps.createAccessLostError(detail, code);
    }
    if (this._closed || gen !== this._generation || this._deps.isViewClosed()) {
      throw this._deps.createAccessLostError('PublicAudienceView: view has been closed or lost access.');
    }
  }

  private onRawEvent(gen: number, event: PublicAudienceSubscriptionEvent): Promise<void> | void {
    if (event.type === 'error' && event.error.code === DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed) {
      return this.handleAccessLostRawEvent(event);
    }

    if (this._closed || gen !== this._generation) {
      return;
    }

    if (this._hydrating) {
      if (event.type === 'error') {
        this._hydratingError ??= event;
      } else {
        this._buffered.push(event);
      }
      return;
    }

    return this.enqueue((): Promise<void> => this.processLiveEvent(gen, event));
  }

  private handleAccessLostRawEvent(event: ErrorEvent): Promise<void> | void {
    this._closed = true;
    this._generation += 1;
    if (this._hydrating) {
      this._hydratingError = event;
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

  private async processLiveEvent(gen: number, event: PublicAudienceSubscriptionEvent): Promise<void> {
    if (this._closed || gen !== this._generation) {
      return;
    }

    if (event.type === 'reconnected') {
      await this.handleReconnected(gen);
      return;
    }

    if (carriesProgressToken(event)) {
      this._hasProgressToken = true;
    }

    if (event.type === 'write') {
      await this.deliverWrite(event);
      return;
    }

    if (event.type === 'delete') {
      this._seenWrites.delete(event.recordId);
      await this._handler(event);
      return;
    }

    if (event.type === 'error') {
      await this.handleLiveError(gen, event);
      return;
    }

    await this._handler(event);
  }

  private async handleReconnected(gen: number): Promise<void> {
    const hadCursor = this._lastResubscribeHadCursor ?? this._hasProgressToken;
    this._lastResubscribeHadCursor = undefined;
    if (!hadCursor) {
      try {
        await this.drainQueryPages(undefined, gen);
      } catch (error) {
        await this.handleRecoveryFailure(error);
        return;
      }
    }
    if (!this._closed && gen === this._generation) {
      await this._handler({ type: 'reconnected' });
    }
  }

  private async handleLiveError(gen: number, event: ErrorEvent): Promise<void> {
    if (!isProgressGapError(event.error)) {
      await this.close();
      await this._handler(event);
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
    const code = (error as { code?: string })?.code;
    const detail = error instanceof Error ? error.message : String(error);
    if (code === DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed) {
      if (!this._accessLostForwarded) {
        this._accessLostForwarded = true;
        await this._deps.closeView();
        await Promise.resolve(this._handler({
          type  : 'error',
          error : { code, detail },
        })).catch((): void => {});
      }
      return;
    }
    if (!this._closed) {
      await this.close();
      await Promise.resolve(this._handler({
        type  : 'error',
        error : { code: code ?? 'SubscriptionRecoveryFailed', detail },
      })).catch((): void => {});
    }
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
        reply = await this._deps.query({
          dateSort : this._queryOptions.dateSort,
          filter   : this._queryOptions.filter,
          pagination,
        });
      } catch (error) {
        this.assertHydrationActive(gen);
        throw error;
      }
      if (reply.status.code === 404) {
        throw this._deps.createAccessLostError(
          `PublicAudienceView: page is no longer available (${reply.status.code}: ${reply.status.detail}).`,
          DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed,
        );
      }
      if (reply.status.code !== 200) {
        throw new Error(`PublicAudienceView: query failed (${reply.status.code}: ${reply.status.detail}).`);
      }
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

  private async flushBufferedEvents(gen: number): Promise<void> {
    while (this._buffered.length > 0) {
      const batch = this._buffered;
      this._buffered = [];
      for (const event of batch) {
        this.assertHydrationActive(gen);
        await this.processLiveEvent(gen, event);
      }
    }
  }

  private async deliverWrite(event: Extract<PublicAudienceSubscriptionEvent, { type: 'write' }>): Promise<void> {
    const version = writeVersionKey(event.record);
    if (this._seenWrites.get(event.record.id) === version) {
      return;
    }
    this._seenWrites.set(event.record.id, version);
    await this._handler(event);
  }
}
