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
  PublicAudienceView,
} from './public-audience-view.js';

import { SubscriptionHandlerTerminalError } from '@enbox/dwn-clients';
import { DateSort, DwnErrorCode } from '@enbox/dwn-sdk-js';

/** Raised when a published `$publicAudience` view is closed, withdrawn, or fails root authentication. */
export class PublicAudienceAccessLostError extends Error {
  public readonly code?: string;
  public constructor(message: string, code?: string) {
    super(message);
    this.name = 'PublicAudienceAccessLostError';
    this.code = code;
  }
}

export type TrackedPublicAudienceSubscription = PublicAudienceSubscription & {
  notifyAccessLost?: (detail: string, cursor?: ProgressToken) => Promise<void> | void;
};

export type InitialSubscriptionHost<ChildName extends string> = {
  childName: ChildName;
  closeWithAccessLost: (detail: string, cursor?: ProgressToken) => Promise<void>;
  isClosed: () => boolean;
  reverifyPage: () => Promise<void>;
  subscribeRaw: (
    handler: PublicAudienceSubscriptionHandler,
    options: PublicAudienceSubscribeOptions,
    onResubscribe: (cursor: ProgressToken | undefined) => void,
  ) => Promise<PublicAudienceSubscribeResponse>;
  track: (handle: TrackedPublicAudienceSubscription) => () => void;
  view: PublicAudienceView<ChildName>;
};

type ErrorEvent = Extract<PublicAudienceSubscriptionEvent, { type: 'error' }>;
type HydrationGate = {
  error?: ErrorEvent;
  promise: Promise<void>;
  release: () => void;
};

/** HTTP/DWN status codes that indicate actual denial or a missing/withdrawn published page. */
export function isPublicAudienceAccessDeniedStatus(code: number): boolean {
  return code === 401 || code === 403 || code === 404 || code === 410;
}

function isAccessLostCode(code: string | undefined): boolean {
  return code === DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed;
}

function isProgressGapError(error: { code: string; detail: string }): boolean {
  return error.code === 'ProgressGap'
    || error.code === DwnErrorCode.EventLogProgressGap
    || (error.code === 'SubscriptionRecoveryFailed' && /\b410\b|ProgressGap|Progress token gap/i.test(error.detail));
}

function isCursorEvent(event: PublicAudienceSubscriptionEvent): boolean {
  return event.type === 'write' || event.type === 'delete' || event.type === 'eose';
}

/**
 * Coordinates `{ initial: true }` delivery, pagination draining, startup backpressure
 * barrier, pre-cursor reconnect re-drain, and progress-gap recovery for
 * {@link PublicAudienceView.subscribe}.
 */
export class PublicAudienceInitialSubscription<ChildName extends string = string> {
  private readonly _host: InitialSubscriptionHost<ChildName>;
  private readonly _handler: PublicAudienceSubscriptionHandler;
  private readonly _queryOptions: PublicAudienceQueryOptions;
  private readonly _seenWrites = new Map<string, string>();
  private readonly _handle: TrackedPublicAudienceSubscription;

  private _untrack?: () => void;
  private _activeSub?: PublicAudienceSubscription;
  private _generation = 0;
  private _inQueue = 0;
  private _closed = false;
  private _accessLostForwarded = false;
  private _lastResubscribeHadCursor?: boolean;
  private _hydration?: HydrationGate;
  private _queue: Promise<void> = Promise.resolve();

  private constructor(
    host: InitialSubscriptionHost<ChildName>,
    options: PublicAudienceInitialSubscribeOptions,
    handler: PublicAudienceSubscriptionHandler,
  ) {
    this._host = host;
    this._handler = handler;
    this._queryOptions = {
      dateSort   : options.dateSort ?? DateSort.CreatedAscending,
      filter     : options.filter,
      pagination : options.pagination,
    };
    this._handle = {
      close            : (): Promise<void> => this.close(),
      notifyAccessLost : (detail, cursor): Promise<void> | void => this.notifyAccessLost(detail, cursor),
    };
  }

  public static async open<ChildName extends string>(
    host: InitialSubscriptionHost<ChildName>,
    options: PublicAudienceInitialSubscribeOptions,
    handler: PublicAudienceSubscriptionHandler,
  ): Promise<PublicAudienceSubscription> {
    const controller = new PublicAudienceInitialSubscription(host, options, handler);
    await controller.establishInitial();
    return controller._handle;
  }

  public async close(): Promise<void> {
    this._closed = true;
    this._generation += 1;
    const gate = this._hydration;
    this._hydration = undefined;
    gate?.release();
    this._untrack?.();
    this._untrack = undefined;
    const sub = this._activeSub;
    this._activeSub = undefined;
    if (sub !== undefined) {
      await sub.close();
    }
  }

  private async establishInitial(): Promise<void> {
    this._untrack = this._host.track(this._handle);
    try {
      await this.openAndHydrateGeneration();
    } catch (error) {
      await this.close();
      if (isAccessLostCode((error as { code?: string })?.code)) {
        await this._host.closeWithAccessLost(error instanceof Error ? error.message : String(error));
      }
      throw error;
    }
  }

  private async openAndHydrateGeneration(): Promise<void> {
    const gen = ++this._generation;
    this._lastResubscribeHadCursor = undefined;
    let release!: () => void;
    const promise = new Promise<void>((resolve): void => { release = resolve; });
    const gate: HydrationGate = { promise, release };
    this._hydration = gate;

    let succeeded = false;
    try {
      const reply = await this._host.subscribeRaw(
        (event): Promise<void> | void => this.onRawEvent(gen, event),
        this._queryOptions,
        (cursor): void => {
          if (gen === this._generation) {
            this._lastResubscribeHadCursor = cursor !== undefined;
          }
        },
      );

      try {
        this.assertHydrationActive(gen, gate);
        this.assertOkStatus(reply.status, 'subscribe', reply.subscription !== undefined);
      } catch (error) {
        await reply.subscription?.close();
        throw error;
      }

      this._activeSub = reply.subscription;

      await this.deliverSnapshotRecords(reply.records, gen, gate);
      if (reply.cursor !== undefined) {
        await this.drainQueryPages(reply.cursor, gen, gate);
      }
      this.assertHydrationActive(gen, gate);
      succeeded = true;
    } finally {
      if (!succeeded && gen === this._generation) {
        this._generation += 1;
      }
      if (this._hydration === gate) {
        this._hydration = undefined;
      }
      gate.release();
    }
  }

  private assertOkStatus(status: { code: number; detail: string }, operation: string, hasRequiredResult = true): void {
    if (status.code === 200 && hasRequiredResult) {
      return;
    }
    if (isPublicAudienceAccessDeniedStatus(status.code)) {
      throw new PublicAudienceAccessLostError(
        `PublicAudienceView: ${operation} unavailable (${status.code}: ${status.detail}).`,
        DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed,
      );
    }
    throw new Error(`PublicAudienceView: ${operation} failed (${status.code}: ${status.detail}).`);
  }

  private assertHydrationActive(gen: number, gate?: HydrationGate): void {
    const activeGate = gate ?? this._hydration;
    if (activeGate?.error !== undefined) {
      const { code, detail } = activeGate.error.error;
      if (isAccessLostCode(code)) {
        throw new PublicAudienceAccessLostError(detail, code);
      }
      throw Object.assign(new Error(detail), { code });
    }
    if (this._closed || gen !== this._generation || this._host.isClosed()) {
      throw new PublicAudienceAccessLostError('PublicAudienceView: view has been closed or lost access.');
    }
  }

  private notifyAccessLost(detail: string, cursor?: ProgressToken): Promise<void> | void {
    const errorEvent: ErrorEvent = {
      type  : 'error',
      ...(cursor === undefined ? {} : { cursor }),
      error : { code: DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed, detail },
    };
    if (this._hydration !== undefined) {
      this._hydration.error ??= errorEvent;
      this._hydration.release();
      return this.close();
    }
    if (this._accessLostForwarded) {
      return;
    }
    this._accessLostForwarded = true;
    return this.close().then((): Promise<void> | void => {
      const delivery = this.enqueue((): Promise<void> => this.notifyErrorSafely(errorEvent));
      return this._inQueue > 0 ? undefined : delivery;
    });
  }

  private onRawEvent(gen: number, event: PublicAudienceSubscriptionEvent): Promise<void> | void {
    if (this._closed || gen !== this._generation) {
      return;
    }
    const gate = this._hydration;
    if (event.type === 'error' && gate !== undefined) {
      gate.error ??= event;
      gate.release();
      return;
    }
    return this.enqueue((): Promise<void> => this.deliverAfterGate(gate, gen, event));
  }

  private async deliverAfterGate(
    gate: HydrationGate | undefined,
    gen: number,
    event: PublicAudienceSubscriptionEvent,
  ): Promise<void> {
    if (gate !== undefined) {
      await gate.promise;
      if (gate.error !== undefined || this._closed || gen !== this._generation) {
        if (isCursorEvent(event)) {
          throw new SubscriptionHandlerTerminalError('PublicAudienceInitialSubscription closed before delivery.');
        }
        return;
      }
    }
    await this.processLiveEvent(gen, event);
  }

  private enqueue(task: () => Promise<void>): Promise<void> {
    const run = this._queue.then(async (): Promise<void> => {
      this._inQueue += 1;
      try {
        await task();
      } finally {
        this._inQueue -= 1;
      }
    });
    this._queue = run.catch((): void => {});
    return run;
  }

  private async processLiveEvent(gen: number, event: PublicAudienceSubscriptionEvent): Promise<void> {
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
      await this.failLiveDelivery(gen, event, error);
    }
  }

  private async failLiveDelivery(
    gen: number,
    event: PublicAudienceSubscriptionEvent,
    error: unknown,
  ): Promise<never> {
    const detail = error instanceof Error ? error.message : String(error);
    if (!this._closed && gen === this._generation) {
      const code = (error as { code?: string })?.code ?? 'SubscriptionDeliveryFailed';
      const cursor = 'cursor' in event ? event.cursor : undefined;
      await this.terminateWithError(code, detail, cursor);
    }
    throw new SubscriptionHandlerTerminalError(detail);
  }

  private async dispatchEvent(
    event: Exclude<PublicAudienceSubscriptionEvent, { type: 'error' | 'reconnected' }>,
  ): Promise<void> {
    if (event.type === 'write') {
      await this.deliverWrite(event);
    } else {
      await this._handler(event);
      if (event.type === 'delete') {
        this._seenWrites.delete(event.recordId);
      }
    }
  }

  private async handleReconnected(gen: number): Promise<void> {
    const hadCursor = this._lastResubscribeHadCursor === true;
    this._lastResubscribeHadCursor = undefined;
    try {
      if (!hadCursor) {
        await this.drainQueryPages(undefined, gen);
      }
      if (!this._closed && gen === this._generation) {
        await this._handler({ type: 'reconnected' });
      }
    } catch (error) {
      await this.terminateFromThrown(error, 'SubscriptionRecoveryFailed');
    }
  }

  private async handleLiveError(gen: number, event: ErrorEvent): Promise<void> {
    if (!isProgressGapError(event.error)) {
      await this.terminateWithError(event.error.code, event.error.detail, event.cursor);
      return;
    }
    const oldSub = this._activeSub;
    this._activeSub = undefined;
    await oldSub?.close().catch((): void => {});
    try {
      await this._host.reverifyPage();
      if (this._closed || gen !== this._generation) {
        return;
      }
      await this.openAndHydrateGeneration();
      if (!this._closed) {
        await this._handler({ type: 'reconnected' });
      }
    } catch (error) {
      await this.terminateFromThrown(error, 'SubscriptionRecoveryFailed');
    }
  }

  private terminateFromThrown(error: unknown, fallbackCode: string): Promise<void> {
    const code = (error as { code?: string })?.code ?? fallbackCode;
    const detail = error instanceof Error ? error.message : String(error);
    return this.terminateWithError(code, detail);
  }

  private async terminateWithError(code: string, detail: string, cursor?: ProgressToken): Promise<void> {
    if (isAccessLostCode(code)) {
      if (this._accessLostForwarded) {
        return;
      }
      this._accessLostForwarded = true;
      await this.close();
      await this._host.closeWithAccessLost(detail, cursor);
      await this.notifyErrorSafely({
        type  : 'error',
        ...(cursor === undefined ? {} : { cursor }),
        error : { code, detail },
      });
      return;
    }
    if (this._closed) {
      return;
    }
    await this.close();
    await this.notifyErrorSafely({
      type  : 'error',
      ...(cursor === undefined ? {} : { cursor }),
      error : { code, detail },
    });
  }

  private async notifyErrorSafely(event: ErrorEvent): Promise<void> {
    try {
      await this._handler(event);
    } catch {
      // Never let a throwing error listener prevent cleanup or terminal error propagation.
    }
  }

  private async drainQueryPages(
    initialCursor: DwnPaginationCursor | undefined,
    gen: number,
    gate?: HydrationGate,
  ): Promise<void> {
    let cursor = initialCursor;
    do {
      this.assertHydrationActive(gen, gate);
      const pagination = cursor === undefined
        ? this._queryOptions.pagination
        : { ...this._queryOptions.pagination, cursor };
      let reply: ReaderRecordsQueryResponse;
      try {
        reply = await this._host.view.query(this._host.childName, { ...this._queryOptions, pagination });
      } catch (error) {
        this.assertHydrationActive(gen, gate);
        throw error;
      }
      this.assertOkStatus(reply.status, 'query');
      await this.deliverSnapshotRecords(reply.records, gen, gate);
      cursor = reply.cursor;
    } while (cursor !== undefined);
  }

  private async deliverSnapshotRecords(records: ReadOnlyRecord[], gen: number, gate?: HydrationGate): Promise<void> {
    for (const record of records) {
      this.assertHydrationActive(gen, gate);
      await this.deliverWrite({ type: 'write', record });
    }
  }

  private async deliverWrite(event: Extract<PublicAudienceSubscriptionEvent, { type: 'write' }>): Promise<void> {
    const version = `${event.record.timestamp}|${event.record.dataCid}`;
    if (this._seenWrites.get(event.record.id) === version) {
      return;
    }
    await this._handler(event);
    this._seenWrites.set(event.record.id, version);
  }
}
