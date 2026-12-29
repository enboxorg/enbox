import type { EnboxAgent } from './types/agent.js';
import type { CreateGrantParams, CreateRequestParams, CreateRevocationParams, FetchPermissionRequestParams, FetchPermissionsParams, FetchRevokedGrantIdsParams, GetPermissionParams, IsGrantRevokedParams, PermissionGrantEntry, PermissionRequestEntry, PermissionRevocationEntry, PermissionsApi } from './types/permissions.js';
import type { DwnDataEncodedRecordsWriteMessage, DwnMessageParams, DwnPaginationCursor, DwnRecordsPermissionScope, DwnResponse, ProcessDwnRequest } from './types/dwn.js';
import type { PermissionGrant, PermissionGrantData, PermissionRequestData, PermissionRevocationData, RecordsQueryReplyEntry } from '@enbox/dwn-sdk-js';

import { isRecordsType } from './dwn-type-guards.js';
import { Convert, TtlCache } from '@enbox/common';
import { DwnInterface, DwnPermissionGrant, DwnPermissionRequest } from './types/dwn.js';
import { DwnInterfaceName, DwnMethodName, PermissionScopeMatcher, PermissionsModule, Time } from '@enbox/dwn-sdk-js';

/** Matches the `records-filter.json` schema cap (`parentId.maxItems = 100`). */
const REVOCATION_QUERY_BATCH_SIZE = 100;
const PERMISSION_CATALOG_CACHE_MAX = 100;
const PERMISSION_CATALOG_CACHE_TTL = 60 * 1000;

type GrantMatchRank = {
  exactMessageType: boolean;
  specificity: number;
  dateExpires: string;
  dateGranted: string;
};

/** Indicates that no active permission grant matches a delegated request. */
export class PermissionGrantNotFoundError extends Error {
  public constructor({ messageType, module, modulePath, contextId }: Pick<
    GetPermissionParams,
    'messageType' | 'module' | 'modulePath' | 'contextId'
  >) {
    const scope = [module, modulePath, contextId].filter(Boolean).join('/') || undefined;
    super(`AgentPermissionsApi: No matching permission grant found for ${messageType}: ${scope}`);
    this.name = 'PermissionGrantNotFoundError';
  }
}

export class AgentPermissionsApi implements PermissionsApi {

  /** Active grant catalogs keyed by grantor and grantee, with scope matching performed per request. */
  private readonly _permissionCatalogCache = new TtlCache<string, PermissionGrantEntry[]>({
    max : PERMISSION_CATALOG_CACHE_MAX,
    ttl : PERMISSION_CATALOG_CACHE_TTL,
  });
  private readonly _permissionCatalogFetches = new Map<string, Promise<PermissionGrantEntry[]>>();
  private readonly _revokedGrantIds = new Set<string>();
  private _permissionCacheGeneration = 0;

  private _agent?: EnboxAgent;

  get agent(): EnboxAgent {
    if (!this._agent) {
      throw new Error('AgentPermissionsApi: Agent is not set');
    }
    return this._agent;
  }

  set agent(agent:EnboxAgent) {
    this._agent = agent;
  }

  constructor({ agent }: { agent?: EnboxAgent } = {}) {
    this._agent = agent;
  }

  async getPermissionForRequest({
    connectedDid,
    delegateDid,
    delegate,
    messageType,
    module,
    modulePath,
    contextId,
    forceRefresh = false
  }: GetPermissionParams): Promise<PermissionGrantEntry> {
    const catalogKey = JSON.stringify([connectedDid, delegateDid]);
    const cachedCatalog = forceRefresh ? undefined : this._permissionCatalogCache.get(catalogKey);
    if (cachedCatalog !== undefined) {
      const cachedGrant = await this.matchGrantForRequest({
        connectedDid,
        delegateDid,
        delegate,
        messageType,
        module,
        modulePath,
        contextId,
      }, cachedCatalog);
      if (cachedGrant !== undefined) {
        return cachedGrant;
      }
    }

    // A catalog miss is refreshed even when a cached catalog exists so newly
    // stored or newly delegated grants are discoverable before its TTL expires.
    const permissionGrants = await this.fetchPermissionCatalog({
      catalogKey,
      connectedDid,
      delegateDid,
      forceRefresh,
    });

    const grant = await this.matchGrantForRequest({
      connectedDid,
      delegateDid,
      delegate,
      messageType,
      module,
      modulePath,
      contextId,
    }, permissionGrants);

    if (grant === undefined) {
      throw new PermissionGrantNotFoundError({ messageType, module, modulePath, contextId });
    }

    return grant;
  }

  /** Fetches and caches one grant catalog while coalescing concurrent refreshes for the same DID pair. */
  private async fetchPermissionCatalog({ catalogKey, connectedDid, delegateDid, forceRefresh }: {
    catalogKey: string;
    connectedDid: string;
    delegateDid: string;
    forceRefresh: boolean;
  }): Promise<PermissionGrantEntry[]> {
    let activeFetch = this._permissionCatalogFetches.get(catalogKey);
    if (!forceRefresh && activeFetch !== undefined) {
      return activeFetch;
    }

    // An explicit fresh lookup must not join an older local-store read. Let
    // the older read settle, then issue a new one;
    // otherwise the forced lookup could join a stale pre-mutation snapshot.
    while (forceRefresh && activeFetch !== undefined) {
      try {
        await activeFetch;
      } catch {
        // The forced lookup below owns its own result and failure.
      }
      activeFetch = this._permissionCatalogFetches.get(catalogKey);
    }

    const generation = this._permissionCacheGeneration;
    const fetch = this.fetchGrants({
      author       : delegateDid,
      target       : delegateDid,
      grantor      : connectedDid,
      grantee      : delegateDid,
      checkRevoked : true,
      activeOnly   : true,
    }).then((grants): PermissionGrantEntry[] => {
      if (this._permissionCacheGeneration === generation) {
        this._permissionCatalogCache.set(catalogKey, grants);
      }
      return grants;
    }).finally((): void => {
      if (this._permissionCatalogFetches.get(catalogKey) === fetch) {
        this._permissionCatalogFetches.delete(catalogKey);
      }
    });

    this._permissionCatalogFetches.set(catalogKey, fetch);
    return fetch;
  }

  /** Selects one active, non-revoked grant from a pair-level catalog. */
  private async matchGrantForRequest(
    { connectedDid, delegateDid, delegate, messageType, module, modulePath, contextId }: Omit<GetPermissionParams, 'forceRefresh'>,
    permissionGrants: PermissionGrantEntry[],
  ): Promise<PermissionGrantEntry | undefined> {
    const activeGrants = permissionGrants.filter(({ grant }): boolean =>
      !this._revokedGrantIds.has(AgentPermissionsApi.revocationCacheKey(delegateDid, grant.id))
    );
    return AgentPermissionsApi.matchGrantFromArray(
      connectedDid,
      delegateDid,
      { messageType, module, modulePath, contextId },
      activeGrants,
      delegate,
    );
  }

  async fetchGrants({
    author,
    target,
    grantee,
    grantor,
    module,
    remote = false,
    checkRevoked = false,
    activeOnly = false,
  }: FetchPermissionsParams): Promise<PermissionGrantEntry[]> {
    const cacheGeneration = this._permissionCacheGeneration;

    // filter by a module using tags if provided
    const tags = module ? { module } : undefined;

    const params: ProcessDwnRequest<DwnInterface.RecordsQuery> = {
      author        : author,
      target        : target,
      messageType   : DwnInterface.RecordsQuery,
      messageParams : {
        filter: {
          author     : grantor, // the author of the grant would be the grantor
          recipient  : grantee, // the recipient of the grant would be the grantee
          module     : PermissionsModule.uri,
          modulePath : PermissionsModule.grantPath,
          tags
        }
      }
    };

    const { reply } = await this.executeDwnRequest(params, remote);
    if (reply.status.code !== 200) {
      throw new Error(`PermissionsApi: Failed to fetch grants: ${reply.status.detail}`, { cause: reply.status });
    }

    const grantMessages = reply.entries! as DwnDataEncodedRecordsWriteMessage[];

    // Revocation filtering is opt-in and runs batched revocation queries. When
    // `activeOnly` is set, parse and drop expired grants first so revocation
    // queries only check active grants. Otherwise defer parsing until after
    // revocation filtering so revoked grants are never parsed.
    const now = activeOnly ? Time.getCurrentTimestamp() : undefined;
    const candidates: Array<{ message: DwnDataEncodedRecordsWriteMessage; grant?: DwnPermissionGrant }> = [];
    for (const message of grantMessages) {
      if (now !== undefined) {
        const grant = DwnPermissionGrant.parse(message);
        if (!AgentPermissionsApi.isGrantActive(grant, now)) {
          continue;
        }
        candidates.push({ message, grant });
      } else {
        candidates.push({ message });
      }
    }

    const revokedGrantIds = checkRevoked
      ? await this.queryRevokedGrantIds({
        author,
        target,
        grantRecordIds: candidates.map(({ message }): string => message.recordId),
        remote,
        cacheGeneration,
      })
      : undefined;

    const grants: PermissionGrantEntry[] = [];
    for (const { message, grant } of candidates) {
      if (revokedGrantIds?.has(message.recordId)) {
        continue;
      }
      grants.push({ grant: grant ?? DwnPermissionGrant.parse(message), message });
    }
    return grants;
  }

  /**
   * Fetches the grant record IDs that have a stored revocation.
   */
  async fetchRevokedGrantIds({
    author,
    target,
    grantRecordIds,
    remote = false,
  }: FetchRevokedGrantIdsParams): Promise<Set<string>> {
    return this.queryRevokedGrantIds({
      author,
      target,
      grantRecordIds,
      remote,
      cacheGeneration: this._permissionCacheGeneration,
    });
  }

  /**
   * Queries stored revocations in bounded batches while keeping cache writes
   * owned by the initiating cache generation.
   */
  private async queryRevokedGrantIds({ author, target, grantRecordIds, remote, cacheGeneration }: {
    author: string;
    target: string;
    grantRecordIds: readonly string[];
    remote: boolean;
    cacheGeneration: number;
  }): Promise<Set<string>> {
    const revokedGrantIds = new Set<string>();
    const uncheckedIdsSet = new Set<string>();
    for (const grantRecordId of grantRecordIds) {
      if (grantRecordId.length === 0) {
        continue;
      }
      if (this._revokedGrantIds.has(AgentPermissionsApi.revocationCacheKey(author, grantRecordId))) {
        revokedGrantIds.add(grantRecordId);
      } else {
        uncheckedIdsSet.add(grantRecordId);
      }
    }

    if (uncheckedIdsSet.size === 0) {
      return revokedGrantIds;
    }

    const uncheckedIds = [...uncheckedIdsSet];
    for (let offset = 0; offset < uncheckedIds.length; offset += REVOCATION_QUERY_BATCH_SIZE) {
      await this.queryRevokedGrantIdsBatch({
        author,
        target,
        batch: uncheckedIds.slice(offset, offset + REVOCATION_QUERY_BATCH_SIZE),
        remote,
        cacheGeneration,
        revokedGrantIds,
      });
    }

    return revokedGrantIds;
  }

  /** Queries and paginates stored revocations for one bounded batch of grant IDs. */
  private async queryRevokedGrantIdsBatch({
    author,
    target,
    batch,
    remote,
    cacheGeneration,
    revokedGrantIds,
  }: {
    author: string;
    target: string;
    batch: string[];
    remote: boolean;
    cacheGeneration: number;
    revokedGrantIds: Set<string>;
  }): Promise<void> {
    const batchSet = new Set(batch);
    const seenCursors = new Set<string>();
    const seenRecordIds = new Set<string>();
    let batchRevokedCount = 0;
    let cursor: DwnPaginationCursor | undefined;
    do {
      const params: ProcessDwnRequest<DwnInterface.RecordsQuery> = {
        author,
        target,
        messageType   : DwnInterface.RecordsQuery,
        messageParams : {
          filter: {
            parentId   : batch,
            module     : PermissionsModule.uri,
            modulePath : PermissionsModule.revocationPath,
          },
          ...(cursor === undefined ? {} : { pagination: { cursor } }),
        },
      };

      const { reply } = await this.executeDwnRequest(params, remote);
      if (reply.status.code !== 200) {
        throw new Error(`PermissionsApi: Failed to fetch grant revocations: ${reply.status.detail}`, {
          cause: reply.status,
        });
      }

      const { pageAdvanced, newlyRevokedCount } = this.collectRevokedBatchEntries({
        author,
        entries: reply.entries ?? [],
        batchSet,
        seenRecordIds,
        revokedGrantIds,
        cacheGeneration,
      });
      batchRevokedCount += newlyRevokedCount;

      if (batchRevokedCount === batchSet.size) {
        break;
      }

      const nextCursor = reply.cursor;
      if (nextCursor !== undefined) {
        const cursorKey = JSON.stringify([nextCursor.messageCid, nextCursor.value]);
        if (!pageAdvanced || seenCursors.has(cursorKey)) {
          throw new Error('PermissionsApi: Revocation query pagination did not advance');
        }
        seenCursors.add(cursorKey);
      }
      cursor = nextCursor;
    } while (cursor !== undefined);
  }

  /** Records matching revocation entries from one query page and reports pagination progress. */
  private collectRevokedBatchEntries({
    author,
    entries,
    batchSet,
    seenRecordIds,
    revokedGrantIds,
    cacheGeneration,
  }: {
    author: string;
    entries: readonly RecordsQueryReplyEntry[];
    batchSet: ReadonlySet<string>;
    seenRecordIds: Set<string>;
    revokedGrantIds: Set<string>;
    cacheGeneration: number;
  }): { pageAdvanced: boolean; newlyRevokedCount: number } {
    let pageAdvanced = false;
    let newlyRevokedCount = 0;

    for (const entry of entries) {
      const parentId = entry.descriptor?.parentId;
      if (typeof parentId !== 'string' || !batchSet.has(parentId)) {
        continue;
      }
      if (typeof entry.recordId === 'string' && !seenRecordIds.has(entry.recordId)) {
        seenRecordIds.add(entry.recordId);
        pageAdvanced = true;
      }
      if (!revokedGrantIds.has(parentId)) {
        revokedGrantIds.add(parentId);
        newlyRevokedCount++;
      }
      if (this._permissionCacheGeneration === cacheGeneration) {
        this._revokedGrantIds.add(AgentPermissionsApi.revocationCacheKey(author, parentId));
      }
    }

    return { pageAdvanced, newlyRevokedCount };
  }

  private executeDwnRequest<T extends DwnInterface>(
    params: ProcessDwnRequest<T>,
    remote: boolean,
  ): Promise<DwnResponse<T>> {
    return remote ? this.agent.sendDwnRequest(params) : this.agent.processDwnRequest(params);
  }

  async fetchRequests({
    author,
    target,
    module,
    remote = false
  }:FetchPermissionRequestParams):Promise<PermissionRequestEntry[]> {
    // filter by a module using tags if provided
    const tags = module ? { module } : undefined;

    const params: ProcessDwnRequest<DwnInterface.RecordsQuery> = {
      author        : author,
      target        : target,
      messageType   : DwnInterface.RecordsQuery,
      messageParams : {
        filter: {
          module     : PermissionsModule.uri,
          modulePath : PermissionsModule.requestPath,
          tags
        }
      }
    };

    const { reply } = await this.executeDwnRequest(params, remote);
    if (reply.status.code !== 200) {
      throw new Error(`PermissionsApi: Failed to fetch requests: ${reply.status.detail}`);
    }

    const requests: PermissionRequestEntry[] = [];
    for (const entry of reply.entries! as DwnDataEncodedRecordsWriteMessage[]) {
      const request = DwnPermissionRequest.parse(entry);
      requests.push({ request, message: entry });
    }

    return requests;
  }

  async isGrantRevoked({
    author,
    target,
    grantRecordId,
    remote = false
  }: IsGrantRevokedParams): Promise<boolean> {
    const cacheGeneration = this._permissionCacheGeneration;
    const cacheKey = AgentPermissionsApi.revocationCacheKey(author, grantRecordId);
    if (this._revokedGrantIds.has(cacheKey)) {
      return true;
    }

    const params: ProcessDwnRequest<DwnInterface.RecordsRead> = {
      author,
      target,
      messageType   : DwnInterface.RecordsRead,
      messageParams : {
        filter: {
          parentId   : grantRecordId,
          module     : PermissionsModule.uri,
          modulePath : PermissionsModule.revocationPath,
        }
      }
    };

    const { reply: revocationReply } = await this.executeDwnRequest(params, remote);
    if (revocationReply.status.code === 404) {
      // no revocation found, the grant is not revoked
      return false;
    } else if (revocationReply.status.code === 200) {
      // a revocation was found, the grant is revoked
      try {
        void revocationReply.entry?.data?.cancel()?.catch((): void => {});
      } catch {
        // Best-effort cleanup; ignore synchronous throws from custom stream wrappers.
      }
      if (this._permissionCacheGeneration === cacheGeneration) {
        this._revokedGrantIds.add(cacheKey);
      }
      return true;
    }

    throw new Error(`PermissionsApi: Failed to check if grant is revoked: ${revocationReply.status.detail}`, {
      cause: revocationReply.status,
    });
  }

  async createGrant(params: CreateGrantParams): Promise<PermissionGrantEntry> {
    const { author, store = false, delegated = false, ...createGrantParams } = params;

    let tags = undefined;
    if (PermissionsModule.hasModuleScope(createGrantParams.scope)) {
      tags = { module: createGrantParams.scope.module };
    }

    const permissionGrantData: PermissionGrantData = {
      dateExpires : createGrantParams.dateExpires,
      requestId   : createGrantParams.requestId,
      description : createGrantParams.description,
      delegated,
      scope       : createGrantParams.scope,
    };

    if (createGrantParams.conditions !== undefined) {
      permissionGrantData.conditions = createGrantParams.conditions;
    }

    if (createGrantParams.connectSession) {
      permissionGrantData.connectSession = createGrantParams.connectSession;
    }

    const permissionsGrantBytes = Convert.object(permissionGrantData).toUint8Array();

    const messageParams: DwnMessageParams[DwnInterface.RecordsWrite] = {
      recipient  : createGrantParams.grantedTo,
      module     : PermissionsModule.uri,
      modulePath : PermissionsModule.grantPath,
      dataFormat : 'application/json',
      tags
    };

    const { reply, message } = await this.agent.processDwnRequest({
      store,
      author,
      target      : author,
      messageType : DwnInterface.RecordsWrite,
      messageParams,
      dataStream  : new Blob([ permissionsGrantBytes as BlobPart ])
    });

    if (reply.status.code !== 202) {
      throw new Error(`PermissionsApi: Failed to create grant: ${reply.status.detail}`);
    }

    const dataEncodedMessage: DwnDataEncodedRecordsWriteMessage = {
      ...message!,
      encodedData: Convert.uint8Array(permissionsGrantBytes).toBase64Url()
    };

    const grant = DwnPermissionGrant.parse(dataEncodedMessage);

    if (store) {
      this.invalidatePermissionLookups();
    }

    return { grant, message: dataEncodedMessage };
  }

  async createRequest(params: CreateRequestParams): Promise<PermissionRequestEntry> {
    const { author, store = false, delegated = false, ...createGrantParams } = params;

    let tags = undefined;
    if (PermissionsModule.hasModuleScope(createGrantParams.scope)) {
      tags = { module: createGrantParams.scope.module };
    }

    const permissionRequestData: PermissionRequestData = {
      description : createGrantParams.description,
      delegated,
      scope       : createGrantParams.scope
    };

    const permissionRequestBytes = Convert.object(permissionRequestData).toUint8Array();

    const messageParams: DwnMessageParams[DwnInterface.RecordsWrite] = {
      module     : PermissionsModule.uri,
      modulePath : PermissionsModule.requestPath,
      dataFormat : 'application/json',
      tags
    };

    const { reply, message } = await this.agent.processDwnRequest({
      store,
      author,
      target      : author,
      messageType : DwnInterface.RecordsWrite,
      messageParams,
      dataStream  : new Blob([ permissionRequestBytes as BlobPart ])
    });

    if (reply.status.code !== 202) {
      throw new Error(`PermissionsApi: Failed to create request: ${reply.status.detail}`);
    }

    const dataEncodedMessage: DwnDataEncodedRecordsWriteMessage = {
      ...message!,
      encodedData: Convert.uint8Array(permissionRequestBytes).toBase64Url()
    };

    const request = DwnPermissionRequest.parse(dataEncodedMessage);

    return { request, message: dataEncodedMessage };
  }

  async createRevocation(params: CreateRevocationParams): Promise<PermissionRevocationEntry> {
    const { author, store = false, grant, description } = params;

    const revokeData: PermissionRevocationData = { description };

    const permissionRevocationBytes = Convert.object(revokeData).toUint8Array();

    let tags = undefined;
    if (PermissionsModule.hasModuleScope(grant.scope)) {
      tags = { module: grant.scope.module };
    }

    const messageParams: DwnMessageParams[DwnInterface.RecordsWrite] = {
      recipient       : grant.grantee,
      parentContextId : grant.id,
      module          : PermissionsModule.uri,
      modulePath      : PermissionsModule.revocationPath,
      dataFormat      : 'application/json',
      tags
    };

    if (params.permissionGrantId) {
      messageParams.permissionGrantId = params.permissionGrantId;
    }

    const { reply, message } = await this.agent.processDwnRequest({
      store,
      author,
      target      : author,
      messageType : DwnInterface.RecordsWrite,
      messageParams,
      granteeDid  : params.granteeDid,
      dataStream  : new Blob([ permissionRevocationBytes as BlobPart ])
    });

    if (reply.status.code !== 202) {
      throw new Error(`PermissionsApi: Failed to create revocation: ${reply.status.detail}`);
    }
    if (store) {
      this.invalidatePermissionLookups();
      this._revokedGrantIds.add(AgentPermissionsApi.revocationCacheKey(author, grant.id));
      if (grant.grantee !== undefined) {
        this._revokedGrantIds.add(AgentPermissionsApi.revocationCacheKey(grant.grantee, grant.id));
      }
      if (params.granteeDid !== undefined) {
        this._revokedGrantIds.add(AgentPermissionsApi.revocationCacheKey(params.granteeDid, grant.id));
      }
    }

    const dataEncodedMessage: DwnDataEncodedRecordsWriteMessage = {
      ...message!,
      encodedData: Convert.uint8Array(permissionRevocationBytes).toBase64Url()
    };

    return { message: dataEncodedMessage };
  }

  async clear():Promise<void> {
    this.invalidatePermissionLookups();
    this._revokedGrantIds.clear();
  }

  /** Invalidates grant lookup state while fencing cache writes from in-flight store reads. */
  private invalidatePermissionLookups(): void {
    this._permissionCacheGeneration++;
    this._permissionCatalogCache.clear();
    this._permissionCatalogFetches.clear();
  }

  /**
   * Keys cached revocations by `(author, grantRecordId)` so revocations learned by an author
   * in one partition (e.g. an owner's DWN) carry over to other partitions (e.g. a delegate's
   * local DWN) while preserving strict cross-author isolation.
   */
  private static revocationCacheKey(author: string, grantRecordId: string): string {
    return JSON.stringify([author, grantRecordId]);
  }

  /**
   * Matches the appropriate grant from an array of grants based on the provided parameters.
   *
   * @param delegated if true, only delegated grants are turned, if false all grants are returned including delegated ones.
   */
  static async matchGrantFromArray<T extends DwnInterface>(
    grantor: string,
    grantee: string,
    messageParams: {
      messageType: T,
      module?: string,
      modulePath?: string,
      contextId?: string,
    },
    grants: PermissionGrantEntry[],
    delegated: boolean = false
  ): Promise<PermissionGrantEntry | undefined> {
    let bestEntry: PermissionGrantEntry | undefined;
    let bestRank: GrantMatchRank | undefined;
    const now = Time.getCurrentTimestamp();

    for (const entry of grants) {
      const { grant, message } = entry;
      if (!this.isGrantActive(grant, now)) {
        continue;
      }
      if (delegated === true && grant.delegated !== true) {
        continue;
      }
      const { messageType, module, modulePath, contextId } = messageParams;

      if (this.matchScopeFromGrant(grantor, grantee, messageType, grant, module, modulePath, contextId)) {
        const rank = AgentPermissionsApi.getGrantMatchRank(messageType, grant);
        if (bestRank === undefined || AgentPermissionsApi.isGrantMatchRankBetter(rank, bestRank)) {
          bestEntry = { grant, message };
          bestRank = rank;
        }
      }
    }

    return bestEntry;
  }

  private static getGrantMatchRank<T extends DwnInterface>(messageType: T, grant: PermissionGrant): GrantMatchRank {
    const scopeMessageType = grant.scope.interface + grant.scope.method;
    return {
      exactMessageType : scopeMessageType === messageType,
      specificity      : AgentPermissionsApi.getScopeSpecificity(grant),
      dateExpires      : grant.dateExpires,
      dateGranted      : grant.dateGranted,
    };
  }

  private static getScopeSpecificity(grant: PermissionGrant): number {
    const scope = grant.scope;
    if ('modulePath' in scope && typeof scope.modulePath === 'string') {
      return 2_000 + scope.modulePath.split('/').length;
    }
    if ('contextId' in scope && typeof scope.contextId === 'string') {
      return 1_000 + scope.contextId.split('/').length;
    }
    if ('module' in scope && typeof scope.module === 'string') {
      return 1;
    }
    return 0;
  }

  private static isGrantMatchRankBetter(candidate: GrantMatchRank, current: GrantMatchRank): boolean {
    if (candidate.exactMessageType !== current.exactMessageType) {
      return candidate.exactMessageType;
    }

    if (candidate.specificity !== current.specificity) {
      return candidate.specificity > current.specificity;
    }

    if (candidate.dateExpires !== current.dateExpires) {
      return candidate.dateExpires > current.dateExpires;
    }

    return candidate.dateGranted > current.dateGranted;
  }

  private static isGrantActive(grant: PermissionGrant, now: string): boolean {
    return grant.dateGranted <= now && now < grant.dateExpires;
  }

  private static matchScopeFromGrant<T extends DwnInterface>(
    grantor: string,
    grantee: string,
    messageType: T,
    grant: PermissionGrant,
    module?: string,
    modulePath?: string,
    contextId?: string
  ): boolean {
    // Check if the grant matches the provided parameters
    if (grant.grantee !== grantee || grant.grantor !== grantor) {
      return false;
    }

    const scope = grant.scope;
    const scopeMessageType = scope.interface + scope.method;

    // Messages.Read is the only valid Messages scope and covers Query, Read, and Subscribe operations.
    // Defensively require method === Read so malformed grants with method Query/Subscribe
    // are rejected rather than treated as valid scopes.
    const isMessagesScopeMatch = scope.interface === DwnInterfaceName.Messages
      ? scope.method === DwnMethodName.Read
        && (messageType === DwnInterface.MessagesQuery
          || messageType === DwnInterface.MessagesRead
          || messageType === DwnInterface.MessagesSubscribe)
      : false;

    // Records.Read is the canonical read-like Records scope and covers Query,
    // Read, Subscribe, and Count operations at the agent permission lookup layer.
    const isRecordsReadLikeMessage = messageType === DwnInterface.RecordsCount
      || messageType === DwnInterface.RecordsQuery
      || messageType === DwnInterface.RecordsRead
      || messageType === DwnInterface.RecordsSubscribe;
    let isRecordsScopeMatch = false;
    if (scope.interface === DwnInterfaceName.Records) {
      if (isRecordsReadLikeMessage) {
        isRecordsScopeMatch = scope.method === DwnMethodName.Read;
      } else {
        isRecordsScopeMatch = scopeMessageType === messageType;
      }
    }

    const isOtherScopeMatch = scope.interface !== DwnInterfaceName.Messages
      && scope.interface !== DwnInterfaceName.Records
      && scopeMessageType === messageType;

    if (isMessagesScopeMatch || isRecordsScopeMatch || isOtherScopeMatch) {
      if (isRecordsType(messageType)) {
        const recordScope = scope as DwnRecordsPermissionScope;
        return PermissionScopeMatcher.matches(recordScope, { module, modulePath, contextId });
      } else {
        const messagesScope = scope;
        return PermissionScopeMatcher.matches(messagesScope, { module, modulePath, contextId });
      }
    }

    return false;
  }
}
