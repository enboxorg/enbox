import type { DidResolver } from '@enbox/dids';
import type { DwnRpcRequest, DwnSubscriptionHandler, EnboxRpc, ResubscribeFactory } from '@enbox/dwn-clients';

import type {
  DateSort,
  GenericMessage,
  ModulesQueryFilter,
  ModulesQueryReply,
  Pagination,
  ProgressToken,
  RecordsCountMessage,
  RecordsCountReply,
  RecordsFilter,
  RecordsQueryReply,
  RecordsReadReply,
  RecordsSubscribeMessage,
  RecordsSubscribeReply,
  SubscriptionListener,
} from '@enbox/dwn-sdk-js';

import type { VerifiedPublicAudienceContext } from './dwn-encryption.js';

import { ModulesQuery, RecordsCount, RecordsQuery, RecordsRead, RecordsSubscribe } from '@enbox/dwn-sdk-js';

import {
  assertPublicAudienceRequestMatchesContext,
  createVerifiedPublicAudienceSubscriptionHandler,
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

/**
 * Parameters for an anonymous records query.
 * Mirrors the DWN SDK's `RecordsQueryOptions` without `signer` or delegation fields.
 */
export type AnonymousRecordsQueryParams = {
  filter: RecordsFilter;
  dateSort?: DateSort;
  pagination?: Pagination;
  messageTimestamp?: string;
  publicAudience?: true;
  publicAudienceContext?: VerifiedPublicAudienceContext;
};

/**
 * Parameters for an anonymous records read.
 */
export type AnonymousRecordsReadParams = {
  filter: RecordsFilter;
  messageTimestamp?: string;
  publicAudience?: true;
  publicAudienceContext?: VerifiedPublicAudienceContext;
};

/**
 * Parameters for an anonymous records subscribe.
 */
export type AnonymousRecordsSubscribeParams = {
  filter: RecordsFilter;
  dateSort?: DateSort;
  pagination?: Pagination;
  cursor?: ProgressToken;
  messageTimestamp?: string;
  publicAudience?: true;
  publicAudienceContext?: VerifiedPublicAudienceContext;
  resubscribeFactory?: ResubscribeFactory;
};

/**
 * Parameters for an anonymous records count.
 */
export type AnonymousRecordsCountParams = {
  filter: RecordsFilter;
  messageTimestamp?: string;
  publicAudience?: true;
  publicAudienceContext?: VerifiedPublicAudienceContext;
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
   * Only published records are returned by the remote DWN unless scoped with
   * `publicAudience: true` and a verified `publicAudienceContext`.
   *
   * @param target - The DID whose DWN will be queried.
   * @param params - Query parameters (filter, sort, pagination).
   * @returns The raw `RecordsQueryReply` from the remote DWN.
   */
  public async recordsQuery(target: string, params: AnonymousRecordsQueryParams): Promise<RecordsQueryReply> {
    const recordsQuery = await RecordsQuery.create({
      filter           : params.filter,
      dateSort         : params.dateSort,
      pagination       : params.pagination,
      messageTimestamp : params.messageTimestamp,
      publicAudience   : params.publicAudience,
      // No signer — creates an unsigned message.
    });

    return await this.sendRequest<RecordsQueryReply>(target, recordsQuery.message, undefined, undefined, {
      publicAudienceContext: params.publicAudienceContext,
    });
  }

  /**
   * Send an anonymous (unsigned) `RecordsRead` to a remote DWN.
   *
   * Succeeds for published records, module records with `{ who: 'anyone', can: ['read'] }` rules,
   * and scoped `publicAudience: true` member reads verified against `publicAudienceContext`.
   *
   * @param target - The DID whose DWN will be read from.
   * @param params - Read parameters (filter).
   * @returns The raw `RecordsReadReply` from the remote DWN.
   */
  public async recordsRead(target: string, params: AnonymousRecordsReadParams): Promise<RecordsReadReply> {
    const recordsRead = await RecordsRead.create({
      filter           : params.filter,
      messageTimestamp : params.messageTimestamp,
      publicAudience   : params.publicAudience,
      // No signer — creates an unsigned message.
    });

    return await this.sendRequest<RecordsReadReply>(target, recordsRead.message, undefined, undefined, {
      publicAudienceContext: params.publicAudienceContext,
    });
  }

  /**
   * Send an anonymous (unsigned) `RecordsSubscribe` to a remote DWN.
   *
   * Only published record events are received unless scoped with `publicAudience: true`
   * and a verified `publicAudienceContext`.
   *
   * @param target - The DID whose DWN to subscribe to.
   * @param params - Subscribe parameters (filter).
   * @param handler - Callback for incoming subscription messages (events, EOSE, errors, lifecycle).
   * @returns The raw `RecordsSubscribeReply` from the remote DWN.
   */
  public async recordsSubscribe(
    target: string,
    params: AnonymousRecordsSubscribeParams,
    handler: DwnSubscriptionHandler | SubscriptionListener,
  ): Promise<RecordsSubscribeReply> {
    const recordsSubscribe = await RecordsSubscribe.create({
      filter           : params.filter,
      dateSort         : params.dateSort,
      pagination       : params.pagination,
      cursor           : params.cursor,
      messageTimestamp : params.messageTimestamp,
      publicAudience   : params.publicAudience,
      // No signer — creates an unsigned message.
    });

    const resubscribeFactory: ResubscribeFactory | undefined = params.resubscribeFactory ?? (
      params.publicAudience === true
        ? async (cursor?: ProgressToken): Promise<GenericMessage> => {
          const resubscribe = await RecordsSubscribe.create({
            cursor,
            dateSort       : params.dateSort,
            filter         : params.filter,
            pagination     : params.pagination,
            publicAudience : true,
          });
          return resubscribe.message;
        }
        : undefined
    );

    return await this.sendRequest<RecordsSubscribeReply>(
      target,
      recordsSubscribe.message,
      undefined,
      handler as DwnSubscriptionHandler,
      {
        publicAudienceContext: params.publicAudienceContext,
        resubscribeFactory,
      },
    );
  }

  /**
   * Send an anonymous (unsigned) `RecordsCount` to a remote DWN.
   *
   * Only published records are counted unless scoped with `publicAudience: true`
   * and a verified `publicAudienceContext`.
   *
   * @param target - The DID whose DWN to count records in.
   * @param params - Count parameters (filter).
   * @returns The raw `RecordsCountReply` from the remote DWN.
   */
  public async recordsCount(target: string, params: AnonymousRecordsCountParams): Promise<RecordsCountReply> {
    const recordsCount = await RecordsCount.create({
      filter           : params.filter,
      messageTimestamp : params.messageTimestamp,
      publicAudience   : params.publicAudience,
      // No signer — creates an unsigned message.
    });

    return await this.sendRequest<RecordsCountReply>(target, recordsCount.message as RecordsCountMessage, undefined, undefined, {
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
    data?: Blob,
    subscriptionHandler?: DwnSubscriptionHandler,
    options?: {
      publicAudienceContext?: VerifiedPublicAudienceContext;
      resubscribeFactory?: ResubscribeFactory;
    },
  ): Promise<TReply> {
    const publicAudienceContext = options?.publicAudienceContext;
    if (
      (message.descriptor as { publicAudience?: true }).publicAudience === true &&
      publicAudienceContext === undefined
    ) {
      throw new Error(
        'AnonymousDwnApi: publicAudience requests require a verified publicAudienceContext.'
      );
    }
    if (publicAudienceContext !== undefined) {
      assertPublicAudienceRequestMatchesContext(target, message, publicAudienceContext);
    }

    const dwnEndpointUrls = await getDwnServiceEndpointUrls(target, this._didResolver);
    const errorMessages: { url: string; message: string }[] = [];

    for (const endpointUrl of dwnEndpointUrls) {
      try {
        const dwnUrl = subscriptionHandler === undefined
          ? endpointUrl
          : await resolveDwnSubscriptionUrl(endpointUrl, this._rpcClient);

        const effectiveHandler = subscriptionHandler === undefined
          ? undefined
          : (publicAudienceContext !== undefined
            ? createVerifiedPublicAudienceSubscriptionHandler({
              didResolver : this._didResolver,
              handler     : subscriptionHandler,
              message     : message as RecordsSubscribeMessage,
              publicAudienceContext,
              targetDid   : target,
            })
            : subscriptionHandler);

        const reply = await this._rpcClient.sendDwnRequest({
          dwnUrl,
          targetDid    : target,
          message,
          data,
          subscription : effectiveHandler === undefined ? undefined : {
            handler: effectiveHandler,
            ...(options?.resubscribeFactory === undefined ? {} : { resubscribeFactory: options.resubscribeFactory }),
          },
        } as DwnRpcRequest);

        await verifyRemoteDwnResponse({
          didResolver : this._didResolver,
          message,
          publicAudienceContext,
          reply,
          targetDid   : target,
        });

        return reply as TReply;
      } catch (error: unknown) {
        errorMessages.push({
          url     : endpointUrl,
          message : (error instanceof Error) ? error.message : 'Unknown error',
        });
      }
    }

    throw new Error(`AnonymousDwnApi: Failed to send request to '${target}': ${JSON.stringify(errorMessages)}`);
  }
}
