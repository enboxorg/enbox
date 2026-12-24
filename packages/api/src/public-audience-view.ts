/// <reference types="@enbox/dwn-sdk-js" />

import type { DwnSubscriptionMessage } from '@enbox/dwn-clients';
import type { AnonymousDwnApi, DwnPaginationCursor, DwnResponseStatus, VerifiedPublicAudienceContext } from '@enbox/agent';
import type {
  DateSort, ModuleDefinition, ModuleRuleSet, Pagination, ProgressToken,
  RecordsDeleteMessage, RecordsFilter, RecordsQueryReplyEntry, RecordsWriteMessage,
} from '@enbox/dwn-sdk-js';

import type { TypedModule } from './module-types.js';
import type { InitialSubscriptionHost, TrackedPublicAudienceSubscription } from './public-audience-initial-subscription.js';
import type { ReaderRecordsCountResponse, ReaderRecordsQueryResponse, ReaderRecordsReadResponse } from './dwn-reader-api.js';

import { DwnErrorCode, Records } from '@enbox/dwn-sdk-js';

import { isNewerRecordsWrite } from './utils.js';
import { createPublicAudienceRecord, ReadOnlyRecord } from './read-only-record.js';
import { isPublicAudienceAccessDeniedStatus, PublicAudienceInitialSubscription } from './public-audience-initial-subscription.js';

type ExtractPublicAudienceChildren<R> = string extends keyof R ? string : {
  [K in Extract<keyof R, string>]: K extends '$publicAudience'
    ? R[K] extends readonly (infer Name extends string)[] ? Name : never
    : K extends `$${string}` ? never
      : R[K] extends ModuleRuleSet ? ExtractPublicAudienceChildren<R[K]> : never;
}[Extract<keyof R, string>];

type PublicAudienceModuleInput = ModuleDefinition | TypedModule;
type ModuleDefinitionOf<M extends PublicAudienceModuleInput> =
  M extends { readonly definition: infer D extends ModuleDefinition } ? D : M;

export type PublicAudienceChildName<M extends PublicAudienceModuleInput> =
  [ExtractPublicAudienceChildren<ModuleDefinitionOf<M>['structure']>] extends [never]
    ? string : ExtractPublicAudienceChildren<ModuleDefinitionOf<M>['structure']>;

export type OpenPublicAudienceRequest<M extends PublicAudienceModuleInput = PublicAudienceModuleInput> = {
  from: string;
  module: M;
  recordId: string;
};

export type PublicAudienceScopedFilter = Omit<
  RecordsFilter, 'contextId' | 'datePublished' | 'module' | 'modulePath' | 'parentId' | 'published'
>;
export type PublicAudienceDateSort = Exclude<DateSort, DateSort.PublishedAscending | DateSort.PublishedDescending>;
export type PublicAudienceQueryOptions = { filter?: PublicAudienceScopedFilter; dateSort?: PublicAudienceDateSort; pagination?: Pagination };
export type PublicAudienceCountOptions = { filter?: PublicAudienceScopedFilter };
export type PublicAudienceSubscribeOptions = PublicAudienceQueryOptions & { cursor?: ProgressToken };
export type PublicAudienceInitialSubscribeOptions = PublicAudienceQueryOptions & { initial: true };

export type PublicAudienceSubscriptionEvent =
  | { type: 'write'; record: ReadOnlyRecord; cursor?: ProgressToken }
  | { type: 'delete'; recordId: string; initialWrite?: RecordsWriteMessage; cursor: ProgressToken }
  | { type: 'eose'; cursor: ProgressToken }
  | { type: 'disconnected' }
  | { type: 'reconnecting'; attempt: number }
  | { type: 'reconnected' }
  | { type: 'error'; cursor?: ProgressToken; error: { code: string; detail: string } };

export type PublicAudienceSubscriptionHandler = (event: PublicAudienceSubscriptionEvent) => void | Promise<void>;
export type PublicAudienceSubscription = { close: () => Promise<void> };
export type PublicAudienceSubscribeResponse = DwnResponseStatus & {
  records: ReadOnlyRecord[];
  cursor?: DwnPaginationCursor;
  subscription?: PublicAudienceSubscription;
};

/** Raised when a published `$publicAudience` view is closed, withdrawn, or fails root authentication. */
export class PublicAudienceAccessLostError extends Error {
  public readonly code?: string;
  public constructor(message: string, code?: string) {
    super(message);
    this.name = 'PublicAudienceAccessLostError';
    this.code = code;
  }
}

type FetchedPage = {
  context: VerifiedPublicAudienceContext;
  data?: ReadableStream;
  initialWrite?: RecordsWriteMessage;
  recordsWrite: RecordsWriteMessage;
};

/**
 * Authenticated, read-only view of a published `$publicAudience` page and its listed direct children.
 * Obtain via `Enbox.anonymous().dwn.records.openPublicAudience({ from, module, recordId })`.
 */
export class PublicAudienceView<ChildName extends string = string> {
  private readonly _anonymousDwn: AnonymousDwnApi;
  private readonly _definition: ModuleDefinition;
  private readonly _subscriptions = new Set<TrackedPublicAudienceSubscription>();
  private readonly _getActiveContext = (): VerifiedPublicAudienceContext => this.requireActiveContext();
  private _context?: VerifiedPublicAudienceContext;
  private _page: ReadOnlyRecord;
  private _reverifyPromise?: Promise<void>;

  private constructor(
    anonymousDwn: AnonymousDwnApi,
    definition: ModuleDefinition,
    context: VerifiedPublicAudienceContext,
    page: ReadOnlyRecord,
  ) {
    this._anonymousDwn = anonymousDwn;
    this._definition = definition;
    this._context = context;
    this._page = page;
  }

  private get isClosed(): boolean {
    return this._context === undefined;
  }

  /** Opens and authenticates a published `$publicAudience` root page against the known module definition. */
  public static async open<M extends PublicAudienceModuleInput>(
    anonymousDwn: AnonymousDwnApi,
    request: OpenPublicAudienceRequest<M>,
  ): Promise<PublicAudienceView<PublicAudienceChildName<M>>> {
    const definition: ModuleDefinition = 'definition' in request.module
      ? (request.module as TypedModule).definition
      : request.module as ModuleDefinition;
    const fetched = await PublicAudienceView.fetchAndVerifyPage(anonymousDwn, request.from, definition, request.recordId);
    const page = PublicAudienceView.createPageRecord(anonymousDwn, request.from, fetched);
    return new PublicAudienceView(anonymousDwn, definition, fetched.context, page);
  }

  /** Verified `ReadOnlyRecord` snapshot for the published root page. Call {@link refreshPage} to fetch newer updates. */
  public get page(): ReadOnlyRecord {
    return this._page;
  }

  /** Re-fetches and verifies the published root page, updating {@link page} when a newer write exists. */
  public async refreshPage(): Promise<ReadOnlyRecord> {
    try {
      await this.reverifyPublishedPage();
    } catch (error) {
      if (error instanceof PublicAudienceAccessLostError && error.code === DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed) {
        await this.closeWithAccessLost(error.message);
      }
      throw error;
    }
    return this._page;
  }

  /** Queries listed direct children under this published page. */
  public async query(childName: ChildName, options?: PublicAudienceQueryOptions): Promise<ReaderRecordsQueryResponse> {
    const { ctx, filter } = this.buildScopedFilter(childName, options?.filter);
    const reply = await this._anonymousDwn.recordsQuery(ctx.tenantDid, {
      dateSort: options?.dateSort, filter, pagination: options?.pagination, publicAudienceContext: ctx,
    });
    return { cursor: reply.cursor, records: this.mapMemberRecords(reply.entries), status: reply.status };
  }

  /** Reads a specific listed direct child under this published page. */
  public async read(childName: ChildName, recordId: string): Promise<ReaderRecordsReadResponse> {
    const { ctx, filter } = this.buildScopedFilter(childName, { recordId });
    const reply = await this._anonymousDwn.recordsRead(ctx.tenantDid, {
      filter, publicAudienceContext: ctx,
    });
    let record: ReadOnlyRecord | undefined;
    if (reply.status.code === 200 && reply.entry?.recordsWrite !== undefined) {
      try {
        record = this.createMemberRecord(
          reply.entry.recordsWrite, undefined, reply.entry.data, reply.entry.initialWrite,
        );
      } catch (error) {
        void reply.entry.data?.cancel().catch((): void => {});
        throw error;
      }
    }
    return { record, status: reply.status };
  }

  /** Counts listed direct children under this published page. */
  public async count(childName: ChildName, options?: PublicAudienceCountOptions): Promise<ReaderRecordsCountResponse> {
    const { ctx, filter } = this.buildScopedFilter(childName, options?.filter);
    const reply = await this._anonymousDwn.recordsCount(ctx.tenantDid, {
      filter, publicAudienceContext: ctx,
    });
    return { count: reply.count, status: reply.status };
  }

  /**
   * Subscribes to live changes for a listed direct child, delivering initial retained records
   * and automatically recovering from pre-cursor reconnects and progress gaps.
   */
  public subscribe(
    childName: ChildName,
    options: PublicAudienceInitialSubscribeOptions,
    handler: PublicAudienceSubscriptionHandler,
  ): Promise<PublicAudienceSubscription>;

  /** Subscribes to live changes for a listed direct child under this published page. */
  public subscribe(
    childName: ChildName,
    handler: PublicAudienceSubscriptionHandler,
    options?: PublicAudienceSubscribeOptions,
  ): Promise<PublicAudienceSubscribeResponse>;

  public async subscribe(
    childName: ChildName,
    handlerOrOptions: PublicAudienceSubscriptionHandler | PublicAudienceInitialSubscribeOptions,
    optionsOrHandler?: PublicAudienceSubscribeOptions | PublicAudienceSubscriptionHandler,
  ): Promise<PublicAudienceSubscription | PublicAudienceSubscribeResponse> {
    if (typeof handlerOrOptions !== 'function') {
      const options = handlerOrOptions;
      const handler = optionsOrHandler as PublicAudienceSubscriptionHandler;
      this.buildScopedFilter(childName, options.filter);
      const host: InitialSubscriptionHost<ChildName> = {
        childName,
        closeWithAccessLost : (detail, cursor): Promise<void> => this.closeWithAccessLost(detail, cursor),
        isClosed            : (): boolean => this.isClosed,
        reverifyPage        : (): Promise<void> => this.reverifyPublishedPage(),
        subscribeRaw        : (rawHandler, rawOptions, onResubscribe): Promise<PublicAudienceSubscribeResponse> =>
          this.subscribeRaw(childName, rawHandler, rawOptions, onResubscribe),
        track: (handle): (() => void) => {
          this._subscriptions.add(handle);
          return (): void => { this._subscriptions.delete(handle); };
        },
        view: this,
      };
      return PublicAudienceInitialSubscription.open(host, options, handler);
    }
    return this.subscribeRaw(childName, handlerOrOptions, optionsOrHandler as PublicAudienceSubscribeOptions | undefined);
  }

  private async subscribeRaw(
    childName: ChildName,
    handler: PublicAudienceSubscriptionHandler,
    options?: PublicAudienceSubscribeOptions,
    onResubscribe?: (cursor: ProgressToken | undefined) => void,
  ): Promise<PublicAudienceSubscribeResponse> {
    const { ctx, filter } = this.buildScopedFilter(childName, options?.filter);
    const isManaged = onResubscribe !== undefined;
    let handle: TrackedPublicAudienceSubscription | undefined;
    const getHandle = (): PublicAudienceSubscription | undefined => handle;
    const notifyRawAccessLost = isManaged ? undefined : this.createRawAccessLostNotifier(handler, getHandle);

    const reply = await this._anonymousDwn.recordsSubscribe(
      ctx.tenantDid,
      {
        beforeResubscribe     : (cursor?: ProgressToken): Promise<void> => this.reverifyBeforeResubscribe(cursor, onResubscribe),
        cursor                : options?.cursor,
        dateSort              : options?.dateSort,
        filter,
        pagination            : options?.pagination,
        publicAudienceContext : ctx,
      },
      async (message: DwnSubscriptionMessage): Promise<void> => {
        if (message.type === 'error') {
          await this.handleRawSubscriptionError(message, handler, getHandle, notifyRawAccessLost);
          return;
        }
        if (this.isClosed) {
          return;
        }
        await handler(message.type === 'event' ? this.translateSubscriptionEvent(message) : message);
      },
    );

    if (reply.subscription !== undefined) {
      handle = this.wrapRemoteSubscription(reply.subscription, !isManaged, notifyRawAccessLost);
      if (this.isClosed) {
        await handle.close();
        return { cursor: reply.cursor, records: [], status: reply.status };
      }
    }

    return { cursor: reply.cursor, records: this.mapMemberRecords(reply.entries), status: reply.status, subscription: handle };
  }

  private async reverifyBeforeResubscribe(
    cursor: ProgressToken | undefined,
    onResubscribe?: (cursor: ProgressToken | undefined) => void,
  ): Promise<void> {
    try {
      await this.reverifyPublishedPage();
    } catch (error) {
      if (error instanceof PublicAudienceAccessLostError && error.code === DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed) {
        await this.closeWithAccessLost(error.message, cursor);
      }
      throw error;
    }
    onResubscribe?.(cursor);
  }

  private async handleRawSubscriptionError(
    message: Extract<DwnSubscriptionMessage, { type: 'error' }>,
    handler: PublicAudienceSubscriptionHandler,
    getHandle: () => PublicAudienceSubscription | undefined,
    notifyRawAccessLost?: (detail: string, cursor?: ProgressToken) => Promise<void>,
  ): Promise<void> {
    if (message.error.code === DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed) {
      await this.closeWithAccessLost(message.error.detail, message.cursor);
      await notifyRawAccessLost?.(message.error.detail, message.cursor);
      return;
    }
    if (this.isClosed) {
      return;
    }
    if (message.error.code === 'PublicAudienceVerificationFailed' || message.error.code === 'SubscriptionRecoveryFailed') {
      await getHandle()?.close();
    }
    await handler({ type: 'error', cursor: message.cursor, error: message.error });
  }

  private createRawAccessLostNotifier(
    handler: PublicAudienceSubscriptionHandler,
    getHandle: () => PublicAudienceSubscription | undefined,
  ): (detail: string, cursor?: ProgressToken) => Promise<void> {
    let notified = false;
    return async (detail: string, cursor?: ProgressToken): Promise<void> => {
      if (notified) {
        return;
      }
      notified = true;
      await getHandle()?.close();
      try {
        await handler({
          type  : 'error',
          ...(cursor === undefined ? {} : { cursor }),
          error : { code: DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed, detail },
        });
      } catch {
        // Ignore consumer error-handler failures after closing the view.
      }
    };
  }

  private translateSubscriptionEvent(
    message: Extract<DwnSubscriptionMessage, { type: 'event' }>,
  ): PublicAudienceSubscriptionEvent {
    if (Records.isRecordsWrite(message.event.message)) {
      return {
        type   : 'write',
        cursor : message.cursor,
        record : this.createMemberRecord(message.event.message, message.encodedData, undefined, message.event.initialWrite),
      };
    }
    return {
      type         : 'delete',
      cursor       : message.cursor,
      initialWrite : message.event.initialWrite,
      recordId     : (message.event.message as RecordsDeleteMessage).descriptor.recordId,
    };
  }

  private wrapRemoteSubscription(
    remoteSub: { close: () => Promise<void> },
    trackInView: boolean,
    notifyAccessLost?: (detail: string, cursor?: ProgressToken) => Promise<void>,
  ): TrackedPublicAudienceSubscription {
    let handleClosed = false;
    const handle: TrackedPublicAudienceSubscription = {
      close: async (): Promise<void> => {
        if (handleClosed) {
          return;
        }
        handleClosed = true;
        if (trackInView) {
          this._subscriptions.delete(handle);
        }
        await remoteSub.close();
      },
      notifyAccessLost,
    };
    if (trackInView && !this.isClosed) {
      this._subscriptions.add(handle);
    }
    return handle;
  }

  /** Zeroes the active audience private key bytes and closes all tracked subscriptions. */
  public async close(): Promise<void> {
    this.clearContext();
    const subscriptions = [...this._subscriptions];
    this._subscriptions.clear();
    await Promise.allSettled(subscriptions.map((subscription): Promise<void> => subscription.close()));
  }

  private clearContext(): void {
    if (this._context !== undefined) {
      this._context.audiencePrivateKeyBytes.fill(0);
      this._context = undefined;
    }
  }

  private async closeWithAccessLost(detail: string, cursor?: ProgressToken): Promise<void> {
    if (this.isClosed) {
      return;
    }
    this.clearContext();
    const subscriptions = [...this._subscriptions];
    this._subscriptions.clear();
    await Promise.allSettled(subscriptions.map(async (subscription): Promise<void> => {
      if (subscription.notifyAccessLost !== undefined) {
        await subscription.notifyAccessLost(detail, cursor);
      } else {
        await subscription.close();
      }
    }));
  }

  private static async fetchAndVerifyPage(
    anonymousDwn: AnonymousDwnApi,
    from: string,
    definition: ModuleDefinition,
    recordId: string,
  ): Promise<FetchedPage> {
    const reply = await anonymousDwn.readPublishedPublicAudienceRoot(from, {
      moduleDefinition: definition,
      recordId,
    });
    if (reply.status.code === 200 && reply.context !== undefined && reply.recordsWrite !== undefined) {
      return {
        context      : reply.context,
        data         : reply.data,
        initialWrite : reply.initialWrite,
        recordsWrite : reply.recordsWrite,
      };
    }

    void reply.data?.cancel().catch((): void => {});
    const detail = `PublicAudienceView: failed to open published page '${recordId}' from '${from}' (${reply.status.code}: ${reply.status.detail}).`;
    if (reply.status.code === 200 || isPublicAudienceAccessDeniedStatus(reply.status.code)) {
      throw new PublicAudienceAccessLostError(detail, DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed);
    }
    throw new Error(detail);
  }

  private static createPageRecord(anonymousDwn: AnonymousDwnApi, remoteOrigin: string, fetched: FetchedPage): ReadOnlyRecord {
    return new ReadOnlyRecord({
      anonymousDwn,
      data         : fetched.data,
      initialWrite : fetched.initialWrite,
      rawMessage   : fetched.recordsWrite,
      remoteOrigin,
    });
  }

  private requireActiveContext(): VerifiedPublicAudienceContext {
    if (this._context === undefined) {
      throw new PublicAudienceAccessLostError('PublicAudienceView: view has been closed or lost access.');
    }
    return this._context;
  }

  private mapMemberRecords(entries: RecordsQueryReplyEntry[] | undefined): ReadOnlyRecord[] {
    return (entries ?? []).map((entry): ReadOnlyRecord =>
      this.createMemberRecord(entry, entry.encodedData, undefined, entry.initialWrite));
  }

  private buildScopedFilter(
    childName: string,
    extra?: RecordsFilter,
  ): { ctx: VerifiedPublicAudienceContext; filter: RecordsFilter } {
    const ctx = this.requireActiveContext();
    const modulePath = `${ctx.rootPath}/${childName}`;
    if (!ctx.allowedMemberPaths.includes(modulePath)) {
      throw new Error(`PublicAudienceView: child '${childName}' is not listed in $publicAudience for '${ctx.rootPath}'.`);
    }
    return { ctx, filter: { ...extra, module: ctx.module, modulePath, parentId: ctx.rootRecordId } };
  }

  private createMemberRecord(
    rawMessage: RecordsWriteMessage,
    encodedData?: string,
    data?: ReadableStream,
    initialWrite?: RecordsWriteMessage,
  ): ReadOnlyRecord {
    const ctx = this.requireActiveContext();
    return createPublicAudienceRecord({
      anonymousDwn : this._anonymousDwn,
      data,
      encodedData,
      initialWrite,
      rawMessage,
      remoteOrigin : ctx.tenantDid,
    }, this._getActiveContext);
  }

  private assertStillActive(expected: VerifiedPublicAudienceContext, stream?: ReadableStream): void {
    if (this._context !== expected) {
      void stream?.cancel().catch((): void => {});
      throw new PublicAudienceAccessLostError('PublicAudienceView: view has been closed or lost access.');
    }
  }

  private async reverifyPublishedPage(): Promise<void> {
    if (this._reverifyPromise !== undefined) {
      return this._reverifyPromise;
    }

    const promise = this.executeReverifyPublishedPage();
    this._reverifyPromise = promise;
    try {
      await promise;
    } finally {
      if (this._reverifyPromise === promise) {
        this._reverifyPromise = undefined;
      }
    }
  }

  private async executeReverifyPublishedPage(): Promise<void> {
    const current = this.requireActiveContext();
    const fetched = await PublicAudienceView.fetchAndVerifyPage(
      this._anonymousDwn, current.tenantDid, this._definition, current.rootRecordId,
    );
    try {
      this.assertStillActive(current, fetched.data);
      const sameAudience =
        fetched.context.keyId === current.keyId &&
        fetched.context.rootContextId === current.rootContextId &&
        fetched.recordsWrite.encryption?.disclosedAudienceKey === current.recordsWrite.encryption?.disclosedAudienceKey;
      if (!sameAudience) {
        void fetched.data?.cancel().catch((): void => {});
        throw new PublicAudienceAccessLostError(
          `PublicAudienceView: published page '${current.rootRecordId}' no longer matches the active publicAudience context.`,
          DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed,
        );
      }

      const isNewer = await isNewerRecordsWrite(fetched.recordsWrite, current.recordsWrite);
      this.assertStillActive(current, fetched.data);

      if (isNewer) {
        this._context = { ...current, recordsWrite: fetched.recordsWrite };
        this._page = PublicAudienceView.createPageRecord(this._anonymousDwn, current.tenantDid, fetched);
      } else {
        void fetched.data?.cancel().catch((): void => {});
      }
    } finally {
      fetched.context.audiencePrivateKeyBytes.fill(0);
    }
  }
}
