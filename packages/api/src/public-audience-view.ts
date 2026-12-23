/// <reference types="@enbox/dwn-sdk-js" />

import type {
  AnonymousDwnApi,
  DwnPaginationCursor,
  DwnResponseStatus,
  VerifiedPublicAudienceContext,
} from '@enbox/agent';
import type { DwnSubscriptionHandler, DwnSubscriptionMessage, ResubscribeFactory } from '@enbox/dwn-clients';
import type {
  GenericMessage,
  MessageSubscription,
  ModuleDefinition,
  ModuleRuleSet,
  Pagination,
  ProgressToken,
  RecordsDeleteMessage,
  RecordsFilter,
  RecordsWriteMessage,
  SubscriptionError,
} from '@enbox/dwn-sdk-js';

import type { TypedModule } from './module-types.js';
import type {
  ReaderRecordsCountResponse,
  ReaderRecordsQueryResponse,
  ReaderRecordsReadResponse,
} from './dwn-reader-api.js';

import { verifyPublishedPublicAudienceRoot } from '@enbox/agent';
import {
  DateSort,
  DwnErrorCode,
  DwnInterfaceName,
  DwnMethodName,
  Records,
  RecordsSubscribe,
  walkModuleRuleSets,
} from '@enbox/dwn-sdk-js';

import { DwnResponseError } from './dwn-response-error.js';
import { isNewerRecordsWrite } from './utils.js';
import { ReadOnlyRecord } from './read-only-record.js';

// ---------------------------------------------------------------------------
// Module & child-name types
// ---------------------------------------------------------------------------

/**
 * Module input accepted by {@link DwnReaderApi.records | `dwn.records.openPublicAudience()`}:
 * either a `TypedModule` produced by `defineModule()` or a plain `ModuleDefinition`.
 *
 * @beta
 */
export type PublicAudienceModuleInput = ModuleDefinition | TypedModule<any, any, any>;

type ExtractPublicAudienceChildren<R> = string extends keyof R ? string : {
  [K in Extract<keyof R, string>]: K extends `$${string}`
    ? never
    : R[K] extends { readonly $publicAudience: readonly (infer Child extends string)[] }
      ? Child | ExtractPublicAudienceChildren<R[K]>
      : R[K] extends ModuleRuleSet
        ? ExtractPublicAudienceChildren<R[K]>
        : never;
}[Extract<keyof R, string>];

/**
 * Direct child names declared in `$publicAudience` within a module definition or `TypedModule`.
 * Falls back to `string` when the module definition is widened to `ModuleDefinition`.
 *
 * @beta
 */
export type PublicAudienceChildName<M extends PublicAudienceModuleInput = ModuleDefinition> =
  M extends TypedModule<infer D, any, any>
    ? ([ExtractPublicAudienceChildren<D['structure']>] extends [never] ? string : ExtractPublicAudienceChildren<D['structure']>)
    : M extends ModuleDefinition
      ? ([ExtractPublicAudienceChildren<M['structure']>] extends [never] ? string : ExtractPublicAudienceChildren<M['structure']>)
      : string;

// ---------------------------------------------------------------------------
// Request / Option / Event / Response types
// ---------------------------------------------------------------------------

/**
 * Request to open a verified, read-only public audience view bound to one published page.
 *
 * @beta
 */
export type OpenPublicAudienceRequest<M extends PublicAudienceModuleInput = PublicAudienceModuleInput> = {
  /** The DID of the remote DWN serving the published page. */
  from: string;
  /** The known module definition or `TypedModule` declaring `$publicAudience` on the root path. */
  module: M;
  /** The stable `recordId` of the published `$publicAudience` root page. */
  recordId: string;
};

/**
 * Filter fields that callers may pass to scoped `PublicAudienceView` operations.
 * Scope-defining (`module`, `modulePath`, `parentId`) and publication-selector
 * (`published`, `datePublished`) fields are controlled by the view.
 *
 * @beta
 */
export type PublicAudienceMemberFilter = Omit<
  RecordsFilter,
  'datePublished' | 'module' | 'modulePath' | 'parentId' | 'published'
>;

/**
 * Sort orders permitted on scoped `PublicAudienceView` operations
 * (`PublishedAscending` and `PublishedDescending` are disallowed by the protocol).
 *
 * @beta
 */
export type PublicAudienceDateSort = Exclude<
  DateSort,
  DateSort.PublishedAscending | DateSort.PublishedDescending
>;

/**
 * Options for {@link PublicAudienceView.query}.
 *
 * @beta
 */
export type PublicAudienceQueryOptions = {
  filter?: PublicAudienceMemberFilter;
  dateSort?: PublicAudienceDateSort;
  pagination?: Pagination;
};

/**
 * Options for {@link PublicAudienceView.count}.
 *
 * @beta
 */
export type PublicAudienceCountOptions = {
  filter?: PublicAudienceMemberFilter;
};

/**
 * Options for {@link PublicAudienceView.subscribe}.
 *
 * @beta
 */
export type PublicAudienceSubscribeOptions = {
  filter?: PublicAudienceMemberFilter;
  dateSort?: PublicAudienceDateSort;
  pagination?: Pagination;
  cursor?: ProgressToken;
};

/**
 * Events delivered to a {@link PublicAudienceView.subscribe} handler.
 *
 * @beta
 */
export type PublicAudienceSubscriptionEvent =
  | {
    type: 'write';
    cursor: ProgressToken;
    record: ReadOnlyRecord;
  }
  | {
    type: 'delete';
    cursor: ProgressToken;
    recordId: string;
    initialRecord: ReadOnlyRecord;
    message: RecordsDeleteMessage;
  }
  | {
    type: 'eose';
    cursor: ProgressToken;
  }
  | {
    type: 'error';
    cursor?: ProgressToken;
    error: SubscriptionError['error'];
  }
  | {
    type: 'disconnected';
  }
  | {
    type: 'reconnecting';
    attempt: number;
  }
  | {
    type: 'reconnected';
  };

/**
 * Callback receiving verified events and lifecycle notifications for a
 * {@link PublicAudienceView.subscribe} stream.
 *
 * @beta
 */
export type PublicAudienceSubscriptionHandler = (
  event: PublicAudienceSubscriptionEvent,
) => void | Promise<void>;

/**
 * Response returned by {@link PublicAudienceView.subscribe}.
 *
 * @beta
 */
export type PublicAudienceSubscribeResponse = DwnResponseStatus & {
  /** Initial snapshot records matching the filter when subscribing without a cursor. */
  records: ReadOnlyRecord[];
  /** Pagination cursor for the initial snapshot, if additional pages remain. */
  cursor?: DwnPaginationCursor;
  /** Handle to close this subscription individually. */
  subscription?: MessageSubscription;
};

/** Internal marker distinguishing definitive access loss from transient transport failures. */
class PublicAudienceAccessLostError extends Error {
  public constructor(detail: string) {
    super(detail);
    this.name = 'PublicAudienceAccessLostError';
  }
}

// ---------------------------------------------------------------------------
// PublicAudienceView
// ---------------------------------------------------------------------------

/**
 * A verified, read-only view bound to a single published `$publicAudience` root page.
 *
 * Obtain an instance via {@link DwnReaderApi.records | `dwn.records.openPublicAudience()`}.
 * Every `query`, `read`, `count`, and `subscribe` operation is bound to the original
 * tenant, module, verified page root, and declared direct child names, and every returned
 * {@link ReadOnlyRecord} decrypts lazily using the verified page's disclosed audience key.
 *
 * Calling {@link PublicAudienceView.close} (or observing withdrawal on a live subscription)
 * zeroes and clears the active audience key and closes all active subscriptions.
 *
 * @beta
 */
export class PublicAudienceView<TChildName extends string = string> {
  private readonly _anonymousDwn: AnonymousDwnApi;
  private readonly _allowedChildren: ReadonlySet<string>;
  private readonly _from: string;
  private readonly _module: string;
  private readonly _rootPath: string;
  private readonly _recordId: string;
  private readonly _contextId: string;
  private readonly _keyId: string;
  private readonly _subscriptions = new Set<MessageSubscription>();

  private _context: VerifiedPublicAudienceContext | undefined;
  private _page: ReadOnlyRecord;
  private _closed = false;
  private _closePromise?: Promise<void>;
  private _reverifyPromise?: Promise<void>;

  private constructor(params: {
    anonymousDwn: AnonymousDwnApi;
    allowedChildren: ReadonlySet<string>;
    context: VerifiedPublicAudienceContext;
    page: ReadOnlyRecord;
  }) {
    this._anonymousDwn = params.anonymousDwn;
    this._allowedChildren = params.allowedChildren;
    this._from = params.context.tenantDid;
    this._module = params.context.module;
    this._rootPath = params.context.rootPath;
    this._recordId = params.context.rootRecordId;
    this._contextId = params.context.rootContextId;
    this._keyId = params.context.keyId;
    this._context = params.context;
    this._page = params.page;
  }

  /**
   * Opens a published `$publicAudience` root page via an anonymous public point read,
   * verifies its tenant authorship, publication state, bundle, and disclosed audience key
   * against the known module definition, and returns a bound {@link PublicAudienceView}.
   */
  public static async open<M extends PublicAudienceModuleInput>(params: {
    anonymousDwn: AnonymousDwnApi;
    from: string;
    module: M;
    recordId: string;
  }): Promise<PublicAudienceView<PublicAudienceChildName<M>>> {
    const { anonymousDwn, from, module, recordId } = params;
    const moduleDefinition = extractModuleDefinition(module);
    const publicAudienceRoots = collectPublicAudienceRoots(moduleDefinition);
    if (publicAudienceRoots.size === 0) {
      throw new Error(
        `PublicAudienceView: module '${moduleDefinition.module}' does not declare any $publicAudience root path.`
      );
    }

    const reply = await anonymousDwn.recordsRead(from, {
      filter: { recordId },
    });
    if (reply.status.code !== 200 || reply.entry?.recordsWrite === undefined) {
      await reply.entry?.data?.cancel().catch((): void => {});
      throw new DwnResponseError(`PublicAudienceView.open('${recordId}')`, reply.status);
    }

    const { recordsWrite, initialWrite, data } = reply.entry;
    const rootPath = recordsWrite.descriptor.modulePath;
    const declaredChildren = publicAudienceRoots.get(rootPath);
    if (declaredChildren === undefined) {
      await data?.cancel().catch((): void => {});
      throw new Error(
        `PublicAudienceView: record '${recordId}' at path '${rootPath}' is not a declared ` +
        `$publicAudience root in module '${moduleDefinition.module}'.`
      );
    }

    const canonicalModule = Records.normalizeFilter({ module: moduleDefinition.module }).module!;
    const allowedMemberPaths = declaredChildren.map((child): string => `${rootPath}/${child}`);
    let context: VerifiedPublicAudienceContext;
    try {
      context = await verifyPublishedPublicAudienceRoot({
        allowedMemberPaths,
        didResolver      : anonymousDwn.didResolver,
        expectedModule   : canonicalModule,
        expectedRecordId : recordId,
        expectedRootPath : rootPath,
        initialWrite,
        recordsWrite,
        tenantDid        : from,
      });
    } catch (error) {
      await data?.cancel().catch((): void => {});
      throw error;
    }

    const page = new ReadOnlyRecord({
      anonymousDwn,
      data,
      initialWrite,
      rawMessage   : recordsWrite,
      remoteOrigin : from,
    });

    return new PublicAudienceView<PublicAudienceChildName<M>>({
      allowedChildren: new Set(declaredChildren),
      anonymousDwn,
      context,
      page,
    });
  }

  /** The verified root page record (decryptable via `disclosedCek`). */
  public get page(): ReadOnlyRecord {
    return this._page;
  }

  /** Whether this view has been closed (explicitly or due to publication withdrawal). */
  public get isClosed(): boolean {
    return this._closed;
  }

  /** Owner (tenant) DID serving this public audience view. */
  public get from(): string {
    return this._from;
  }

  /** Canonical declaring module URI. */
  public get module(): string {
    return this._module;
  }

  /** Declaring `$publicAudience` root module path. */
  public get rootPath(): string {
    return this._rootPath;
  }

  /** Stable `recordId` of the root page. */
  public get recordId(): string {
    return this._recordId;
  }

  /** Full `contextId` of the root page. */
  public get contextId(): string {
    return this._contextId;
  }

  /**
   * Queries direct child records at a declared `$publicAudience` child name.
   */
  public async query(
    childName: TChildName,
    options?: PublicAudienceQueryOptions,
  ): Promise<ReaderRecordsQueryResponse> {
    const context = this.assertOpen();
    assertSupportedDateSort(options?.dateSort);
    const filter = this.buildScopedFilter(childName, options?.filter);

    const reply = await this._anonymousDwn.recordsQuery(this._from, {
      dateSort              : options?.dateSort,
      filter,
      pagination            : options?.pagination,
      publicAudience        : true,
      publicAudienceContext : context,
    });

    const { entries = [], status, cursor } = reply;
    const records = entries.map((entry): ReadOnlyRecord => this.createMemberRecord({
      encodedData  : entry.encodedData,
      initialWrite : entry.initialWrite,
      rawMessage   : entry,
    }));

    return { records, status, cursor };
  }

  /**
   * Reads one direct child record by `recordId` at a declared `$publicAudience` child name.
   */
  public async read(
    childName: TChildName,
    recordId: string,
  ): Promise<ReaderRecordsReadResponse> {
    const context = this.assertOpen();
    if (typeof recordId !== 'string' || recordId.length === 0) {
      throw new Error('PublicAudienceView: read() requires a non-empty recordId.');
    }
    const filter = this.buildScopedFilter(childName, undefined, recordId);

    const reply = await this._anonymousDwn.recordsRead(this._from, {
      filter,
      publicAudience        : true,
      publicAudienceContext : context,
    });

    const { entry, status } = reply;
    let record: ReadOnlyRecord | undefined;
    if (200 <= status.code && status.code <= 299 && entry?.recordsWrite !== undefined) {
      record = this.createMemberRecord({
        data         : entry.data,
        initialWrite : entry.initialWrite,
        rawMessage   : entry.recordsWrite,
      });
    }

    return { record, status };
  }

  /**
   * Counts direct child records at a declared `$publicAudience` child name.
   */
  public async count(
    childName: TChildName,
    options?: PublicAudienceCountOptions,
  ): Promise<ReaderRecordsCountResponse> {
    const context = this.assertOpen();
    const filter = this.buildScopedFilter(childName, options?.filter);

    const reply = await this._anonymousDwn.recordsCount(this._from, {
      filter,
      publicAudience        : true,
      publicAudienceContext : context,
    });

    return { count: reply.count, status: reply.status };
  }

  /**
   * Opens a live scoped `publicAudience: true` subscription for direct child records
   * at a declared `$publicAudience` child name.
   *
   * - Delivers verified audience-bound `ReadOnlyRecord` write events, delete events,
   *   `eose`, transport lifecycle (`disconnected`, `reconnecting`, `reconnected`), and `error`.
   * - On withdrawal (`RecordsSubscribeDeliveryAuthorizationFailed`), zeroes and clears the
   *   view's active audience key and closes all active subscriptions before notifying `handler`.
   * - On transport reconnect, reopens and re-verifies the published root page (closing the
   *   view if withdrawn) and refreshes `view.page`.
   */
  public async subscribe(
    childName: TChildName,
    handler: PublicAudienceSubscriptionHandler,
    options?: PublicAudienceSubscribeOptions,
  ): Promise<PublicAudienceSubscribeResponse> {
    const context = this.assertOpen();
    assertSupportedDateSort(options?.dateSort);
    const filter = this.buildScopedFilter(childName, options?.filter);

    let subscriptionClosed = false;
    let reverifiedForReconnect = false;

    const resubscribeFactory: ResubscribeFactory = async (cursor?: ProgressToken): Promise<GenericMessage> => {
      if (this._closed || subscriptionClosed) {
        throw new Error(`PublicAudienceView: view for '${this._recordId}' is closed.`);
      }

      try {
        await this.reverifyPublishedPageOrClose();
      } catch (error: unknown) {
        if (error instanceof PublicAudienceAccessLostError) {
          subscriptionClosed = true;
          await Promise.resolve(handler({
            type  : 'error',
            error : {
              code   : DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed,
              detail : error.message,
            },
          })).catch((): void => {});
        }
        throw error;
      }

      reverifiedForReconnect = true;
      const resubscribe = await RecordsSubscribe.create({
        cursor,
        dateSort       : options?.dateSort,
        filter,
        pagination     : options?.pagination,
        publicAudience : true,
      });
      return resubscribe.message;
    };

    const wrappedHandler: DwnSubscriptionHandler = async (subMessage: DwnSubscriptionMessage): Promise<void> => {
      if (subMessage.type === 'error') {
        const isAuthLost = subMessage.error.code === DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed;
        if (isAuthLost) {
          subscriptionClosed = true;
          await this.close();
        }
        await handler({
          type   : 'error',
          cursor : subMessage.cursor,
          error  : subMessage.error,
        });
        return;
      }

      if (this._closed || subscriptionClosed) {
        return;
      }

      if (subMessage.type === 'disconnected') {
        reverifiedForReconnect = false;
        await handler({ type: 'disconnected' });
        return;
      }

      if (subMessage.type === 'reconnecting') {
        await handler({ type: 'reconnecting', attempt: subMessage.attempt });
        return;
      }

      if (subMessage.type === 'reconnected') {
        if (!reverifiedForReconnect) {
          try {
            await this.reverifyPublishedPageOrClose();
          } catch (error: unknown) {
            const detail = error instanceof Error ? error.message : String(error);
            if (error instanceof PublicAudienceAccessLostError) {
              subscriptionClosed = true;
            }
            await handler({
              type  : 'error',
              error : {
                code: error instanceof PublicAudienceAccessLostError
                  ? DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed
                  : 'SubscriptionRecoveryFailed',
                detail,
              },
            });
            return;
          }
        }
        reverifiedForReconnect = false;
        if (!this._closed && !subscriptionClosed) {
          await handler({ type: 'reconnected' });
        }
        return;
      }

      if (subMessage.type === 'eose') {
        await handler({ type: 'eose', cursor: subMessage.cursor });
        return;
      }

      // `subMessage.type === 'event'` — already cryptographically verified by
      // `createVerifiedPublicAudienceSubscriptionHandler` in `AnonymousDwnApi`.
      const eventMessage = subMessage.event.message;
      if (Records.isRecordsWrite(eventMessage)) {
        const record = this.createMemberRecord({
          encodedData  : subMessage.encodedData,
          initialWrite : subMessage.event.initialWrite,
          rawMessage   : eventMessage,
        });
        await handler({
          type   : 'write',
          cursor : subMessage.cursor,
          record,
        });
        return;
      }

      if (
        eventMessage.descriptor.interface === DwnInterfaceName.Records &&
        eventMessage.descriptor.method === DwnMethodName.Delete &&
        subMessage.event.initialWrite !== undefined
      ) {
        const deleteMessage = eventMessage as RecordsDeleteMessage;
        const initialRecord = this.createMemberRecord({
          rawMessage: subMessage.event.initialWrite,
        });
        await handler({
          type     : 'delete',
          cursor   : subMessage.cursor,
          initialRecord,
          message  : deleteMessage,
          recordId : deleteMessage.descriptor.recordId,
        });
      }
    };

    const reply = await this._anonymousDwn.recordsSubscribe(
      this._from,
      {
        cursor                : options?.cursor,
        dateSort              : options?.dateSort,
        filter,
        pagination            : options?.pagination,
        publicAudience        : true,
        publicAudienceContext : context,
        resubscribeFactory,
      },
      wrappedHandler,
    );

    if (this._closed) {
      if (reply.subscription !== undefined) {
        await Promise.allSettled([reply.subscription.close()]);
      }
      throw new Error(`PublicAudienceView: view for '${this._recordId}' is closed.`);
    }

    const { entries = [], status, cursor } = reply;
    let trackedSubscription: MessageSubscription | undefined;
    if (reply.subscription !== undefined) {
      const rawSubscription = reply.subscription;
      trackedSubscription = {
        id    : rawSubscription.id,
        close : async (): Promise<void> => {
          subscriptionClosed = true;
          this._subscriptions.delete(trackedSubscription!);
          await rawSubscription.close();
        },
      };
      this._subscriptions.add(trackedSubscription);
    }

    const records = entries.map((entry): ReadOnlyRecord => this.createMemberRecord({
      encodedData  : entry.encodedData,
      initialWrite : entry.initialWrite,
      rawMessage   : entry,
    }));

    return {
      cursor,
      records,
      status,
      subscription: trackedSubscription,
    };
  }

  /**
   * Zeroes and clears the active audience private key and closes all tracked subscriptions.
   * Subsequent operations on this view and its member handles fail cleanly.
   */
  public async close(): Promise<void> {
    if (this._closed) {
      await this._closePromise;
      return;
    }
    this._closed = true;

    if (this._context !== undefined) {
      this._context.audiencePrivateKeyBytes.fill(0);
      this._context = undefined;
    }

    const activeSubscriptions = [...this._subscriptions];
    this._subscriptions.clear();
    this._closePromise = Promise.allSettled(
      activeSubscriptions.map((subscription): Promise<void> => subscription.close()),
    ).then((): void => {});
    await this._closePromise;
  }

  private assertOpen(): VerifiedPublicAudienceContext {
    if (this._closed || this._context === undefined) {
      throw new Error(`PublicAudienceView: view for '${this._recordId}' is closed.`);
    }
    return this._context;
  }

  private buildScopedFilter(
    childName: string,
    extraFilter?: PublicAudienceMemberFilter,
    recordId?: string,
  ): RecordsFilter {
    if (!this._allowedChildren.has(childName)) {
      throw new Error(
        `PublicAudienceView: '${childName}' is not a declared $publicAudience child of ` +
        `'${this._rootPath}' in module '${this._module}'.`
      );
    }

    const memberPath = `${this._rootPath}/${childName}`;
    const rawExtra = extraFilter as RecordsFilter | undefined;
    if (rawExtra !== undefined) {
      if (rawExtra.module !== undefined && rawExtra.module !== this._module) {
        throw new Error(`PublicAudienceView: filter.module cannot override '${this._module}'.`);
      }
      if (rawExtra.modulePath !== undefined && rawExtra.modulePath !== memberPath) {
        throw new Error(`PublicAudienceView: filter.modulePath cannot override '${memberPath}'.`);
      }
      if (rawExtra.parentId !== undefined && rawExtra.parentId !== this._recordId) {
        throw new Error(`PublicAudienceView: filter.parentId cannot override '${this._recordId}'.`);
      }
      if (rawExtra.published !== undefined || rawExtra.datePublished !== undefined) {
        throw new Error('PublicAudienceView: filter.published and filter.datePublished are not allowed.');
      }
      if (rawExtra.contextId !== undefined) {
        const matchesRoot = rawExtra.contextId === this._contextId;
        const matchesChild = recordId !== undefined && rawExtra.contextId === `${this._contextId}/${recordId}`;
        if (!matchesRoot && !matchesChild) {
          throw new Error(
            `PublicAudienceView: filter.contextId '${rawExtra.contextId}' does not match page context '${this._contextId}'.`
          );
        }
      }
    }

    return {
      ...extraFilter,
      module     : this._module,
      modulePath : memberPath,
      parentId   : this._recordId,
      ...(recordId === undefined ? {} : { recordId }),
    };
  }

  private createMemberRecord(params: {
    rawMessage: RecordsWriteMessage;
    initialWrite?: RecordsWriteMessage;
    encodedData?: string;
    data?: ReadableStream;
  }): ReadOnlyRecord {
    return new ReadOnlyRecord({
      anonymousDwn           : this._anonymousDwn,
      data                   : params.data,
      encodedData            : params.encodedData,
      initialWrite           : params.initialWrite,
      publicAudienceAccessor : (): VerifiedPublicAudienceContext => this.assertOpen(),
      rawMessage             : params.rawMessage,
      remoteOrigin           : this._from,
    });
  }

  /**
   * Re-reads and re-verifies the root page on transport reconnect. Coalesces concurrent
   * calls across multiple active subscriptions on the same view. Closes the view if the
   * page is no longer published or fails verification.
   */
  private reverifyPublishedPageOrClose(): Promise<void> {
    if (this._reverifyPromise !== undefined) {
      return this._reverifyPromise;
    }

    const run = this.executeReverifyPublishedPage().finally((): void => {
      if (this._reverifyPromise === run) {
        this._reverifyPromise = undefined;
      }
    });
    this._reverifyPromise = run;
    return run;
  }

  private async executeReverifyPublishedPage(): Promise<void> {
    const currentContext = this.assertOpen();
    const reply = await this._anonymousDwn.recordsRead(this._from, {
      filter: { recordId: this._recordId },
    });

    if (reply.status.code !== 200 || reply.entry?.recordsWrite === undefined) {
      await reply.entry?.data?.cancel().catch((): void => {});
      await this.close();
      throw new PublicAudienceAccessLostError(
        `PublicAudienceView: page '${this._recordId}' is no longer published (${reply.status.code}: ${reply.status.detail}).`
      );
    }

    const { recordsWrite, initialWrite, data } = reply.entry;
    let verified: VerifiedPublicAudienceContext;
    try {
      verified = await verifyPublishedPublicAudienceRoot({
        allowedMemberPaths : currentContext.allowedMemberPaths,
        didResolver        : this._anonymousDwn.didResolver,
        expectedModule     : this._module,
        expectedRecordId   : this._recordId,
        expectedRootPath   : this._rootPath,
        initialWrite,
        recordsWrite,
        tenantDid          : this._from,
      });
    } catch (error: unknown) {
      await data?.cancel().catch((): void => {});
      await this.close();
      const detail = error instanceof Error ? error.message : String(error);
      throw new PublicAudienceAccessLostError(
        `PublicAudienceView: page '${this._recordId}' failed re-verification: ${detail}`
      );
    }

    const keysMatch =
      verified.rootContextId === this._contextId &&
      verified.keyId === this._keyId &&
      this._context !== undefined &&
      uint8ArraysEqual(verified.audiencePrivateKeyBytes, this._context.audiencePrivateKeyBytes);
    verified.audiencePrivateKeyBytes.fill(0);

    if (!keysMatch) {
      await data?.cancel().catch((): void => {});
      await this.close();
      throw new PublicAudienceAccessLostError(
        `PublicAudienceView: page '${this._recordId}' changed context or audience key across reconnect.`
      );
    }

    if (this._closed || this._context === undefined) {
      await data?.cancel().catch((): void => {});
      throw new PublicAudienceAccessLostError(`PublicAudienceView: view for '${this._recordId}' is closed.`);
    }

    if (await isNewerRecordsWrite(recordsWrite, this._context.recordsWrite)) {
      this._context = {
        ...this._context,
        recordsWrite,
      };
      this._page = new ReadOnlyRecord({
        anonymousDwn : this._anonymousDwn,
        data,
        initialWrite,
        rawMessage   : recordsWrite,
        remoteOrigin : this._from,
      });
    } else {
      await data?.cancel().catch((): void => {});
    }
  }
}

function extractModuleDefinition(input: PublicAudienceModuleInput): ModuleDefinition {
  if ('definition' in input && input.definition !== undefined && typeof input.definition === 'object') {
    return input.definition as ModuleDefinition;
  }
  return input as ModuleDefinition;
}

function collectPublicAudienceRoots(definition: ModuleDefinition): Map<string, readonly string[]> {
  const roots = new Map<string, readonly string[]>();
  walkModuleRuleSets(definition.structure as ModuleRuleSet, (modulePath, ruleSet): void => {
    if (
      ruleSet.$publishable === true &&
      Array.isArray(ruleSet.$publicAudience) &&
      ruleSet.$publicAudience.length > 0
    ) {
      roots.set(modulePath, [...ruleSet.$publicAudience]);
    }
  });
  return roots;
}

function assertSupportedDateSort(dateSort: DateSort | undefined): void {
  if (dateSort === DateSort.PublishedAscending || dateSort === DateSort.PublishedDescending) {
    throw new Error(`PublicAudienceView: dateSort '${dateSort}' is not allowed for publicAudience requests.`);
  }
}

function uint8ArraysEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < left.byteLength; i++) {
    diff |= left[i] ^ right[i];
  }
  return diff === 0;
}
