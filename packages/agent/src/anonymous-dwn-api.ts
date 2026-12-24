import type { DidResolver } from '@enbox/dids';
import type { DwnRpcRequest, DwnSubscriptionHandler, EnboxRpc, ResubscribeFactory } from '@enbox/dwn-clients';

import type {
  DateSort,
  GenericMessage,
  ModuleDefinition,
  ModulesQueryFilter,
  ModulesQueryReply,
  Pagination,
  ProgressToken,
  RecordsCountMessage,
  RecordsCountReply,
  RecordsFilter,
  RecordsQueryReply,
  RecordsReadMessage,
  RecordsReadReply,
  RecordsSubscribeMessage,
  RecordsSubscribeReply,
  RecordsWriteMessage,
  SubscriptionListener,
} from '@enbox/dwn-sdk-js';

import type { VerifiedPublicAudienceContext } from './dwn-encryption.js';

import { ModulesQuery, RecordsCount, RecordsQuery, RecordsRead, RecordsSubscribe } from '@enbox/dwn-sdk-js';

import {
  assertPublicAudienceRequestMatchesContext,
  createVerifiedPublicAudienceSubscriptionHandler,
  verifyPublishedPublicAudienceRootReadReply,
  verifyRemoteDwnResponse,
} from './remote-dwn-response.js';
import { getDwnServiceEndpointUrls, resolveDwnSubscriptionUrl } from './utils.js';

/**
 * Parameters for constructing an {@link AnonymousDwnApi}.
 */
export type AnonymousDwnApiParams = {
  /** Resolver used for target DWN discovery and returned-message authentication. */
  didResolver: DidResolver;
  /** An RPC client for sending messages to remote DWNs. */
  rpcClient: EnboxRpc;
};

type AnonymousPublicAudienceOptions = {
  /** Verified `$publicAudience` root context; when provided, sends a scoped `publicAudience: true` request. */
  publicAudienceContext?: VerifiedPublicAudienceContext;
};

type AnonymousSendOptions = {
  publicAudienceContext?: VerifiedPublicAudienceContext;
  publishedPublicAudienceRootModule?: ModuleDefinition;
  resubscribeFactory?: ResubscribeFactory;
  subscriptionHandler?: DwnSubscriptionHandler;
};

function publicAudienceFlag(ctx?: VerifiedPublicAudienceContext): true | undefined {
  return ctx === undefined ? undefined : true;
}

/**
 * Parameters for an anonymous records query.
 * Mirrors the DWN SDK's `RecordsQueryOptions` without `signer` or delegation fields.
 */
export type AnonymousRecordsQueryParams = AnonymousPublicAudienceOptions & {
  filter: RecordsFilter;
  dateSort?: DateSort;
  pagination?: Pagination;
  messageTimestamp?: string;
};

/**
 * Parameters for an anonymous records read.
 */
export type AnonymousRecordsReadParams = AnonymousPublicAudienceOptions & {
  filter: RecordsFilter;
  messageTimestamp?: string;
};

/**
 * Parameters for reading and authenticating a published `$publicAudience` root record in a single pass.
 */
export type AnonymousReadPublishedPublicAudienceRootParams = {
  moduleDefinition: ModuleDefinition;
  recordId: string;
  messageTimestamp?: string;
};

/**
 * Result of reading and authenticating a published `$publicAudience` root record.
 */
export type AnonymousReadPublishedPublicAudienceRootReply = {
  /** Verified `$publicAudience` context when `status.code === 200`. */
  context?: VerifiedPublicAudienceContext;
  /** Verified response data stream when `status.code === 200`. */
  data?: ReadableStream;
  /** Verified initial write message when the published root has been updated. */
  initialWrite?: RecordsWriteMessage;
  /** Verified published root `RecordsWriteMessage` when `status.code === 200`. */
  recordsWrite?: RecordsWriteMessage;
  /** Status returned by the remote DWN (e.g. 200, 401, 404, 410). */
  status: RecordsReadReply['status'];
};

/**
 * Parameters for an anonymous records subscribe.
 */
export type AnonymousRecordsSubscribeParams = AnonymousPublicAudienceOptions & {
  filter: RecordsFilter;
  dateSort?: DateSort;
  pagination?: Pagination;
  cursor?: ProgressToken;
  messageTimestamp?: string;
  /**
   * Optional hook invoked before building a fresh unsigned `RecordsSubscribe` message on
   * WebSocket reconnect. Throwing aborts the resubscription attempt.
   */
  beforeResubscribe?: (cursor?: ProgressToken) => Promise<void> | void;
};

/**
 * Parameters for an anonymous records count.
 */
export type AnonymousRecordsCountParams = AnonymousPublicAudienceOptions & {
  filter: RecordsFilter;
  messageTimestamp?: string;
};

/**
 * Parameters for an anonymous modules query.
 */
export type AnonymousModulesQueryParams = {
  filter?: ModulesQueryFilter;
  messageTimestamp?: string;
};

/**
 * A lightweight DWN API that creates **unsigned** (anonymous) DWN messages and
 * sends them to remote DWNs via RPC.
 *
 * This class does not require a vault, agent DID, signing keys, or any identity
 * infrastructure. It leverages the DWN SDK's native support for optional
 * `signer` on read-path operations (RecordsQuery, RecordsRead, RecordsSubscribe,
 * RecordsCount, ModulesQuery).
 *
 * Anonymous queries return only published records. Anonymous reads succeed for
 * published records and for module records with `{ who: 'anyone', can: ['read'] }`.
 *
 * @example
 * ```ts
 * const resolver = new UniversalResolver({ didResolvers: [DidDht, DidJwk] });
 * const rpcClient = new EnboxRpcClient();
 * const anonymousDwn = new AnonymousDwnApi({ didResolver: resolver, rpcClient });
 *
 * const reply = await anonymousDwn.recordsQuery('did:dht:alice...', {
 *   filter: { module: 'https://blog.example/posts', modulePath: 'post' },
 * });
 * ```
 */
export class AnonymousDwnApi {
  private readonly _didResolver: DidResolver;
  private readonly _rpcClient: EnboxRpc;

  constructor({ didResolver, rpcClient }: AnonymousDwnApiParams) {
    this._didResolver = didResolver;
    this._rpcClient = rpcClient;
  }

  /** Resolver used by this instance for DID endpoint discovery and message authentication. */
  public get didResolver(): DidResolver {
    return this._didResolver;
  }

  /**
   * Send an anonymous (unsigned) `RecordsQuery` to a remote DWN.
   *
   * Only published records are returned unless scoped with a verified `publicAudienceContext`.
   */
  public async recordsQuery(target: string, params: AnonymousRecordsQueryParams): Promise<RecordsQueryReply> {
    const recordsQuery = await RecordsQuery.create({
      filter           : params.filter,
      dateSort         : params.dateSort,
      pagination       : params.pagination,
      messageTimestamp : params.messageTimestamp,
      publicAudience   : publicAudienceFlag(params.publicAudienceContext),
    });

    return await this.sendRequest<RecordsQueryReply>(target, recordsQuery.message, {
      publicAudienceContext: params.publicAudienceContext,
    });
  }

  /**
   * Send an anonymous (unsigned) `RecordsRead` to a remote DWN.
   *
   * Succeeds for published records, `{ who: 'anyone', can: ['read'] }` records,
   * and scoped `publicAudience: true` member reads verified against `publicAudienceContext`.
   */
  public async recordsRead(target: string, params: AnonymousRecordsReadParams): Promise<RecordsReadReply> {
    const recordsRead = await RecordsRead.create({
      filter           : params.filter,
      messageTimestamp : params.messageTimestamp,
      publicAudience   : publicAudienceFlag(params.publicAudienceContext),
    });

    return await this.sendRequest<RecordsReadReply>(target, recordsRead.message, {
      publicAudienceContext: params.publicAudienceContext,
    });
  }

  /**
   * Read and authenticate a published `$publicAudience` root record in a single pass.
   *
   * Reuses the parsed and authenticated `RecordsWrite` (and optional `initialWrite`) from remote
   * response verification so callers do not parse or authenticate the root twice. On non-200
   * replies (such as `401`, `404`, or `410`), returns `{ status }` without throwing.
   */
  public async readPublishedPublicAudienceRoot(
    target: string,
    params: AnonymousReadPublishedPublicAudienceRootParams,
  ): Promise<AnonymousReadPublishedPublicAudienceRootReply> {
    const recordsRead = await RecordsRead.create({
      filter           : { recordId: params.recordId },
      messageTimestamp : params.messageTimestamp,
    });

    return await this.sendRequest<AnonymousReadPublishedPublicAudienceRootReply>(target, recordsRead.message, {
      publishedPublicAudienceRootModule: params.moduleDefinition,
    });
  }

  /**
   * Send an anonymous (unsigned) `RecordsSubscribe` to a remote DWN.
   *
   * Only published record events are received unless scoped with a verified `publicAudienceContext`.
   */
  public async recordsSubscribe(
    target: string,
    params: AnonymousRecordsSubscribeParams,
    handler: DwnSubscriptionHandler | SubscriptionListener,
  ): Promise<RecordsSubscribeReply> {
    const publicAudience = publicAudienceFlag(params.publicAudienceContext);
    const recordsSubscribe = await RecordsSubscribe.create({
      filter           : params.filter,
      dateSort         : params.dateSort,
      pagination       : params.pagination,
      cursor           : params.cursor,
      messageTimestamp : params.messageTimestamp,
      publicAudience,
    });

    const resubscribeFactory: ResubscribeFactory | undefined =
      params.publicAudienceContext === undefined && params.beforeResubscribe === undefined
        ? undefined
        : async (cursor?: ProgressToken): Promise<GenericMessage> => {
          await params.beforeResubscribe?.(cursor);
          return (await RecordsSubscribe.create({
            cursor,
            ...(cursor === undefined ? { dateSort: params.dateSort, pagination: params.pagination } : {}),
            filter: params.filter,
            publicAudience,
          })).message;
        };

    return await this.sendRequest<RecordsSubscribeReply>(target, recordsSubscribe.message, {
      publicAudienceContext : params.publicAudienceContext,
      resubscribeFactory,
      subscriptionHandler   : handler as DwnSubscriptionHandler,
    });
  }

  /**
   * Send an anonymous (unsigned) `RecordsCount` to a remote DWN.
   *
   * Only published records are counted unless scoped with a verified `publicAudienceContext`.
   */
  public async recordsCount(target: string, params: AnonymousRecordsCountParams): Promise<RecordsCountReply> {
    const recordsCount = await RecordsCount.create({
      filter           : params.filter,
      messageTimestamp : params.messageTimestamp,
      publicAudience   : publicAudienceFlag(params.publicAudienceContext),
    });

    return await this.sendRequest<RecordsCountReply>(target, recordsCount.message as RecordsCountMessage, {
      publicAudienceContext: params.publicAudienceContext,
    });
  }

  /**
   * Send an anonymous (unsigned) `ModulesQuery` to a remote DWN.
   *
   * Only published module definitions are returned.
   *
   * @param target - The DID whose DWN to query modules from.
   * @param params - Optional query parameters (module filter).
   * @returns The raw `ModulesQueryReply` from the remote DWN.
   */
  public async modulesQuery(target: string, params?: AnonymousModulesQueryParams): Promise<ModulesQueryReply> {
    const modulesQuery = await ModulesQuery.create({
      filter           : params?.filter,
      messageTimestamp : params?.messageTimestamp,
      // No signer — creates an unsigned message.
    });

    return await this.sendRequest<ModulesQueryReply>(target, modulesQuery.message);
  }

  /**
   * Resolve the target DID's DWN service endpoints and send an unsigned
   * message to the first one that responds.
   *
   * Follows the same retry-over-endpoints pattern as `AgentDwnApi.sendDwnRpcRequest()`.
   */
  private async sendRequest<TReply>(
    target: string,
    message: GenericMessage,
    options?: AnonymousSendOptions,
  ): Promise<TReply> {
    const publicAudienceContext = options?.publicAudienceContext;
    if (publicAudienceContext !== undefined) {
      assertPublicAudienceRequestMatchesContext(target, message, publicAudienceContext);
    }

    const dwnEndpointUrls = await getDwnServiceEndpointUrls(target, this._didResolver);
    const errorMessages: { url: string; message: string }[] = [];

    for (const endpointUrl of dwnEndpointUrls) {
      try {
        return await this.sendRequestToEndpoint<TReply>(endpointUrl, target, message, options);
      } catch (error: unknown) {
        errorMessages.push({
          url     : endpointUrl,
          message : (error instanceof Error) ? error.message : 'Unknown error',
        });
      }
    }

    throw new Error(`AnonymousDwnApi: Failed to send request to '${target}': ${JSON.stringify(errorMessages)}`);
  }

  private async sendRequestToEndpoint<TReply>(
    endpointUrl: string,
    target: string,
    message: GenericMessage,
    options?: AnonymousSendOptions,
  ): Promise<TReply> {
    const publicAudienceContext = options?.publicAudienceContext;
    const subscriptionHandler = options?.subscriptionHandler;
    const dwnUrl = subscriptionHandler === undefined
      ? endpointUrl
      : await resolveDwnSubscriptionUrl(endpointUrl, this._rpcClient);

    let effectiveHandler = subscriptionHandler;
    if (subscriptionHandler !== undefined && publicAudienceContext !== undefined) {
      effectiveHandler = createVerifiedPublicAudienceSubscriptionHandler({
        didResolver : this._didResolver,
        handler     : subscriptionHandler,
        message     : message as RecordsSubscribeMessage,
        publicAudienceContext,
        targetDid   : target,
      });
    }

    const subscription = effectiveHandler === undefined
      ? undefined
      : {
        handler: effectiveHandler,
        ...(options?.resubscribeFactory === undefined ? {} : { resubscribeFactory: options.resubscribeFactory }),
      };

    const reply = await this._rpcClient.sendDwnRequest({
      dwnUrl,
      targetDid: target,
      message,
      subscription,
    } as DwnRpcRequest);

    if (options?.publishedPublicAudienceRootModule !== undefined) {
      const readReply = reply as RecordsReadReply;
      const context = await verifyPublishedPublicAudienceRootReadReply({
        didResolver      : this._didResolver,
        message          : message as RecordsReadMessage,
        moduleDefinition : options.publishedPublicAudienceRootModule,
        reply            : readReply,
        targetDid        : target,
      });
      if (context === undefined) {
        return { status: readReply.status } as TReply;
      }
      return {
        context,
        data         : readReply.entry!.data,
        initialWrite : readReply.entry!.initialWrite,
        recordsWrite : context.recordsWrite,
        status       : readReply.status,
      } as TReply;
    }

    await verifyRemoteDwnResponse({
      didResolver : this._didResolver,
      message,
      publicAudienceContext,
      reply,
      targetDid   : target,
    });

    return reply as TReply;
  }
}
