import type {
  DependencyRef,
  GenericMessage,
  MessagesQueryReply,
  ModulesConfigureMessage,
  ModulesQueryReply,
  ProgressToken,
  RecordsFilter,
  RecordsQueryReply,
  RecordsReadReply,
  RecordsWriteMessage,
  ReplicationApplyResult,
} from '@enbox/dwn-sdk-js';

import type { EnboxPlatformAgent } from './types/agent.js';
import type { PermissionsApi } from './types/permissions.js';
import type { SyncMessageEntry } from './sync-messages.js';
import type { SyncRemoteRequestRunner } from './sync-request-runner.js';
import type { SyncScope } from './types/sync.js';

import { classifySyncMessageScope } from './sync-scope-acceptance.js';
import { DwnInterface } from './types/dwn.js';
import { orderMessagesForAdmission } from './sync-admission-order.js';
import { resolveDelegatePermissionGrantId } from './delegate-permission-grant.js';
import { runSyncRemoteRequest } from './sync-request-runner.js';

import {
  capRecordsWriteDataStream,
  dedupeSyncMessageEntries,
  fetchRemoteMessages,
  getMessageCid,
  MAX_ADMISSION_PASSES,
  queryRemoteMessageFeed,
  SyncDataSizeLimitExceededError,
  SyncWorkInterruptedError,
} from './sync-messages.js';
import {
  dependencyKey,
  hasTerminalDependency,
  isTenantModuleConfig,
  matchesEncryptionControlDependency,
  missingDependencyDetail,
  newestModuleConfig,
  recordsWriteRequiresData,
} from './sync-fetch-helpers.js';
import { DwnInterfaceName, DwnMethodName, Encoder, Message, RecordsWrite } from '@enbox/dwn-sdk-js';

/** One message whose DWN outcome was Applied, with its CID. */
export type SyncAppliedEntry = {
  messageCid: string;
  message: GenericMessage;
};

export type AdmitOutcome =
  | {
      kind: 'admitted';
      /** CIDs whose DWN outcome was Applied, Duplicate, or Superseded. */
      handledCids: string[];
      /**
       * The subset of `handledCids` the DWN reported as genuinely `Applied`
       * (new local state) — `Duplicate`/`Superseded` outcomes are excluded —
       * with each entry's message, so callers can describe every newly applied
       * change (the closure root AND any fetched dependencies it admitted)
       * without re-reading the store.
       */
      appliedEntries: SyncAppliedEntry[];
      /** Final DWN disposition for the closure root. */
      rootResult: ReplicationApplyResult;
    }
  | { kind: 'deferred'; rootCid: string; detail?: string }
  | { kind: 'failed'; rootCid: string; reason: 'invalid' | 'terminal'; detail?: string };

export type AdmitClosureDeps = {
  did: string;
  dwnUrl: string;
  delegateDid?: string;
  permissionGrantIds?: string[];
  scope?: SyncScope;
  agent: EnboxPlatformAgent;
  onBeforeApply?: (messageCid: string) => void;
  permissionsApi?: PermissionsApi;
  prefetched?: SyncMessageEntry[];
  /** Role-authorized one-shot hydration used instead of owner/grant dependency fetches. */
  fetchReplicationSupport?: (root: SyncMessageEntry) => Promise<{
    dependencies: SyncMessageEntry[];
    root: SyncMessageEntry;
  }>;
  /** Defer missing remote support instead of issuing point reads during page intake. */
  remoteHydration?: 'allow' | 'defer';
  runRemoteRequest?: SyncRemoteRequestRunner;
  shouldContinue?: () => boolean;
};

type AdmissionPassResult =
  | { kind: 'continue'; handledCids: string[]; appliedEntries: SyncAppliedEntry[]; retry: SyncMessageEntry[] }
  | { kind: 'done'; outcome: AdmitOutcome };

type AdmissionEntryResult =
  | { kind: 'handled'; cid: string; isApplied: boolean }
  | { kind: 'retry'; entries: SyncMessageEntry[] }
  | { kind: 'done'; outcome: AdmitOutcome };

type ScopeCheckResult = 'in-scope' | 'out-of-scope' | 'unknown';

/**
 * Applies a sync root and any dependencies it discovers through the DWN's
 * structured replication result.
 *
 * A **closure** is one root message plus the transitive set of dependency
 * messages — module configs, initial writes, parents, grants, role
 * records, encryption-control records, record data — that must be applied
 * for the root to become applicable.
 *
 * The DWN decides whether a message is applied, duplicate, superseded,
 * incomplete, invalid, or deferred. On top of that, this module fetches
 * missing dependencies and retries in dependency order, AND enforces its own
 * admission policy: sync-scope gating on the root, data availability before
 * apply, the data-size limit, and a bounded pass budget. It owns and releases
 * every data stream received or opened while admitting the closure.
 */
export async function admitClosure(rootCid: string, deps: AdmitClosureDeps): Promise<AdmitOutcome> {
  const context = new AdmitClosureContext(deps);
  return context.admit(rootCid);
}

class AdmitClosureContext {
  private readonly dataStreamsToRelease = new Set<ReadableStream<Uint8Array>>();
  private readonly entriesByCid = new Map<string, SyncMessageEntry>();
  private readonly fetchedDependencyEntries = new Map<string, SyncMessageEntry[]>();
  private readonly prefetchedEntries: SyncMessageEntry[];
  private replicationSupportAttempted = false;
  private rootResult: ReplicationApplyResult | undefined;

  public constructor(private readonly deps: AdmitClosureDeps) {
    this.prefetchedEntries = deps.prefetched ?? [];
  }

  public async admit(rootCid: string): Promise<AdmitOutcome> {
    try {
      return await this.admitRoot(rootCid);
    } finally {
      // Dependency fetches can acquire bodies before their next admission pass.
      await Promise.allSettled([...this.dataStreamsToRelease].map((stream) => stream.cancel()));
    }
  }

  private async admitRoot(rootCid: string): Promise<AdmitOutcome> {
    await this.rememberEntries(this.prefetchedEntries);
    let pending = await this.initialPending(rootCid);
    const handledCids: string[] = [];
    const appliedEntries: SyncAppliedEntry[] = [];
    if (pending.length === 0) {
      return { kind: 'deferred', rootCid, detail: 'root message not available' };
    }

    for (let pass = 0; pass < MAX_ADMISSION_PASSES && pending.length > 0; pass++) {
      this.assertShouldContinue();
      const passResult = await this.admitPass(rootCid, pending);
      if (passResult.kind === 'done') {
        return passResult.outcome;
      }

      handledCids.push(...passResult.handledCids);
      appliedEntries.push(...passResult.appliedEntries);
      pending = await dedupeSyncMessageEntries(passResult.retry);
    }

    if (pending.length > 0) {
      return { kind: 'deferred', rootCid, detail: 'dependency admission pass budget exhausted' };
    }
    if (this.rootResult === undefined) {
      throw new Error(`AdmitClosure: root '${rootCid}' completed without a DWN disposition.`);
    }
    return { kind: 'admitted', handledCids, appliedEntries, rootResult: this.rootResult };
  }

  private async admitPass(rootCid: string, pending: SyncMessageEntry[]): Promise<AdmissionPassResult> {
    const retry: SyncMessageEntry[] = [];
    const handledCids: string[] = [];
    const appliedEntries: SyncAppliedEntry[] = [];

    for (const entry of orderMessagesForAdmission(pending)) {
      this.assertShouldContinue();
      const result = await this.admitEntry(rootCid, entry);
      switch (result.kind) {
        case 'handled':
          handledCids.push(result.cid);
          if (result.isApplied) {
            appliedEntries.push({ messageCid: result.cid, message: entry.message });
          }
          break;
        case 'retry':
          retry.push(...result.entries);
          break;
        case 'done':
          return { kind: 'done', outcome: result.outcome };
      }
    }

    return { kind: 'continue', handledCids, appliedEntries, retry };
  }

  private async admitEntry(rootCid: string, entry: SyncMessageEntry): Promise<AdmissionEntryResult> {
    const cid = await this.rememberEntry(entry);
    // Only the ROOT is scope-gated. Dependencies are asserted in-scope by
    // construction: they were fetched because an in-scope root requires
    // them, so they inherit its admissibility. Re-checking them here would
    // reject legitimate cross-module prerequisites.
    const rootScope = cid === rootCid ? await this.checkRootScope(entry) : 'in-scope';
    if (rootScope !== 'in-scope') {
      return {
        kind    : 'done',
        outcome : {
          kind   : 'failed',
          rootCid,
          reason : 'terminal',
          detail : rootScope === 'unknown'
            ? 'root message scope is unknown'
            : 'root message is outside the sync scope',
        },
      };
    }

    const dataStream = await replayableDataStream(entry);
    if (dataStream !== undefined) {
      this.dataStreamsToRelease.add(dataStream);
    }
    if (entryRequiresDataBeforeApply(entry) && dataStream === undefined) {
      return this.admissionResultFromMissingData(rootCid, entry);
    }

    try {
      this.deps.onBeforeApply?.(cid);
      const result = await this.applyEntry(entry, dataStream);
      if (cid === rootCid) {
        this.rootResult = result;
      }
      return this.admissionResultFromApply(rootCid, entry, cid, result);
    } catch (error: any) {
      if (error instanceof SyncDataSizeLimitExceededError) {
        return {
          kind    : 'done',
          outcome : { kind: 'failed', rootCid, reason: 'invalid', detail: error.message },
        };
      }

      throw error;
    }
  }

  private async admissionResultFromMissingData(
    rootCid: string,
    entry: SyncMessageEntry,
  ): Promise<AdmissionEntryResult> {
    if (this.deps.remoteHydration === 'defer') {
      return {
        kind    : 'done',
        outcome : {
          kind   : 'deferred',
          rootCid,
          detail : 'latest records write data is not present in the received page',
        },
      };
    }
    const support = await this.fetchReplicationSupport(rootCid);
    if (support !== undefined) {
      return { kind: 'retry', entries: support };
    }
    if (entry.dataStreamFactory !== undefined) {
      return {
        kind    : 'done',
        outcome : { kind: 'deferred', rootCid, detail: 'latest records write data fetch returned no data' },
      };
    }
    return {
      kind    : 'done',
      outcome : this.deps.fetchReplicationSupport === undefined
        ? { kind: 'failed', rootCid, reason: 'terminal', detail: 'latest records write data is unavailable' }
        : { kind: 'deferred', rootCid, detail: 'role replication support did not provide current record data' },
    };
  }

  private async admissionResultFromApply(
    rootCid: string,
    entry: SyncMessageEntry,
    cid: string,
    result: ReplicationApplyResult,
  ): Promise<AdmissionEntryResult> {
    switch (result.kind) {
      case 'Applied':
        return { kind: 'handled', cid, isApplied: true };
      case 'Duplicate':
      case 'Superseded':
        return { kind: 'handled', cid, isApplied: false };
      case 'Deferred':
        return { kind: 'done', outcome: { kind: 'deferred', rootCid, detail: result.reason } };
      case 'Invalid':
        return { kind: 'done', outcome: { kind: 'failed', rootCid, reason: 'invalid', detail: result.reason } };
      case 'Incomplete':
        return this.admissionResultFromMissingDependencies(rootCid, entry, result.missing);
    }
  }

  private async admissionResultFromMissingDependencies(
    rootCid: string,
    entry: SyncMessageEntry,
    missing: DependencyRef[],
  ): Promise<AdmissionEntryResult> {
    if (hasTerminalDependency(missing)) {
      return {
        kind    : 'done',
        outcome : { kind: 'failed', rootCid, reason: 'terminal', detail: missingDependencyDetail(missing) },
      };
    }

    if (this.deps.remoteHydration === 'defer') {
      return {
        kind    : 'done',
        outcome : { kind: 'deferred', rootCid, detail: missingDependencyDetail(missing) },
      };
    }

    const support = await this.fetchReplicationSupport(rootCid);
    if (support !== undefined) {
      return { kind: 'retry', entries: support };
    }
    if (this.deps.fetchReplicationSupport !== undefined) {
      return {
        kind    : 'done',
        outcome : { kind: 'deferred', rootCid, detail: missingDependencyDetail(missing) },
      };
    }

    const dependencies = await this.fetchMissingDependencies(missing);
    if (dependencies.length === 0) {
      return { kind: 'done', outcome: { kind: 'deferred', rootCid, detail: missingDependencyDetail(missing) } };
    }

    return { kind: 'retry', entries: [...dependencies, entry] };
  }

  private async initialPending(rootCid: string): Promise<SyncMessageEntry[]> {
    const existing = this.entriesByCid.get(rootCid);
    if (existing !== undefined) {
      return [existing];
    }

    if (this.deps.remoteHydration === 'defer') {
      return [];
    }

    // A role source can only name messages returned by its exact authenticated
    // feed. Its one-shot support read owns hydration; the owner-shaped
    // MessagesRead fallback below cannot sign for a foreign tenant.
    if (this.deps.fetchReplicationSupport !== undefined) {
      return [];
    }

    return this.fetchMessageCids([rootCid]);
  }

  /** Hydrates a role root at most once without duplicating admission ordering. */
  private async fetchReplicationSupport(rootCid: string): Promise<SyncMessageEntry[] | undefined> {
    const fetch = this.deps.fetchReplicationSupport;
    if (fetch === undefined || this.replicationSupportAttempted) {
      return undefined;
    }
    this.replicationSupportAttempted = true;

    const root = this.entriesByCid.get(rootCid);
    if (root === undefined) {
      return [];
    }
    const support = await fetch(root);
    const entries = [...support.dependencies, support.root];
    await this.rememberEntries(entries);
    if (await getMessageCid(support.root.message) !== rootCid) {
      throw new Error(`AdmitClosure: replication support replaced root '${rootCid}' with another message.`);
    }

    return entries;
  }

  private async checkRootScope(entry: SyncMessageEntry): Promise<ScopeCheckResult> {
    const { scope } = this.deps;
    if (scope === undefined || scope.kind === 'full') {
      return 'in-scope';
    }

    return classifySyncMessageScope({
      message      : entry.message,
      initialWrite : await this.getInitialWriteForDelete(entry.message),
      scope,
    });
  }

  private async getInitialWriteForDelete(message: GenericMessage): Promise<RecordsWriteMessage | undefined> {
    if (
      message.descriptor.interface !== DwnInterfaceName.Records ||
      message.descriptor.method !== DwnMethodName.Delete
    ) {
      return undefined;
    }

    const recordId = (message.descriptor as { recordId?: unknown }).recordId;
    if (typeof recordId !== 'string') {
      return undefined;
    }

    for (const entry of this.entriesByCid.values()) {
      if (isInitialWriteEnvelopeForRecord(entry.message, recordId)) {
        return entry.message;
      }
    }

    if (this.deps.agent.dwn.isRemoteMode) {
      return undefined;
    }

    const messageStore = this.deps.agent.dwn.node?.storage?.messageStore;
    if (messageStore === undefined) {
      return undefined;
    }

    return RecordsWrite.fetchInitialRecordsWriteMessage(
      messageStore,
      this.deps.did,
      recordId,
    );
  }

  private async applyEntry(
    entry: SyncMessageEntry,
    dataStream: ReadableStream<Uint8Array> | undefined,
  ): Promise<ReplicationApplyResult> {
    return this.deps.agent.dwn.applyReplicatedMessage(this.deps.did, entry.message, {
      dataStream,
    });
  }

  private async fetchMissingDependencies(refs: DependencyRef[]): Promise<SyncMessageEntry[]> {
    const fetched: SyncMessageEntry[] = [];
    for (const ref of refs) {
      const key = dependencyKey(ref);
      const cached = this.fetchedDependencyEntries.get(key);
      if (cached !== undefined) {
        fetched.push(...cached);
        continue;
      }
      const entries = await this.fetchDependency(ref);
      this.fetchedDependencyEntries.set(key, entries);
      fetched.push(...entries);
    }
    return fetched;
  }

  private async fetchDependency(ref: DependencyRef): Promise<SyncMessageEntry[]> {
    if (ref.messageCid !== undefined) {
      return this.fetchMessageCids([ref.messageCid]);
    }

    switch (ref.type) {
      case 'Module':
        return this.fetchModuleConfig(ref.module);
      case 'Parent':
      case 'Ancestor':
      case 'InitialWrite':
        return this.fetchInitialWriteDependency(ref);
      case 'Role':
        return this.fetchRecords({
          module     : ref.module,
          modulePath : ref.modulePath,
          recipient  : ref.recipient,
          ...(ref.contextPrefix === undefined ? {} : { contextId: ref.contextPrefix }),
        });
      case 'Grant':
        return this.fetchRecordsByRecordId(ref.permissionGrantId);
      case 'EncryptionControl':
        return this.fetchEncryptionControlRecord(ref);
      case 'RecordData':
        return this.fetchRecordData(ref);
      default:
        return [];
    }
  }

  private async fetchMessageCids(messageCids: string[]): Promise<SyncMessageEntry[]> {
    const entries = await fetchRemoteMessages({
      did                : this.deps.did,
      dwnUrl             : this.deps.dwnUrl,
      delegateDid        : this.deps.delegateDid,
      permissionGrantIds : this.deps.permissionGrantIds,
      messageCids,
      agent              : this.deps.agent,
      runRemoteRequest   : this.deps.runRemoteRequest,
    });
    await this.rememberEntries(entries);
    return entries;
  }

  private async fetchInitialWriteDependency(
    ref: Extract<DependencyRef, { type: 'Parent' | 'Ancestor' | 'InitialWrite' }>,
  ): Promise<SyncMessageEntry[]> {
    const existing = this.findInitialWriteEntry(ref.recordId);
    if (existing !== undefined) {
      return [existing];
    }

    return this.fetchRecordsByRecordId(ref.recordId, ref.module);
  }

  private async fetchRecordsByRecordId(recordId: string, module?: string): Promise<SyncMessageEntry[]> {
    return this.fetchRecords({ recordId, ...(module === undefined ? {} : { module }) });
  }

  private async fetchRecords(filter: RecordsFilter): Promise<SyncMessageEntry[]> {
    const module = filter.module;
    const permissionGrantId = module === undefined
      ? undefined
      : await resolveDelegatePermissionGrantId(this.deps, DwnInterface.RecordsQuery, module);
    const granteeDid = permissionGrantId === undefined ? undefined : this.deps.delegateDid;
    const { message } = await this.deps.agent.dwn.processRequest({
      author        : this.deps.delegateDid ?? this.deps.did,
      granteeDid,
      messageParams : {
        filter,
        ...(permissionGrantId === undefined ? {} : { permissionGrantId }),
      },
      messageType : DwnInterface.RecordsQuery,
      store       : false,
      target      : this.deps.did,
    });
    if (message === undefined) {
      throw new Error('SyncAdmitClosure: RecordsQuery did not produce a signed message.');
    }

    const reply = await this.runRemote((signal): Promise<RecordsQueryReply> =>
      this.deps.agent.rpc.sendDwnRequest({
        dwnUrl    : this.deps.dwnUrl,
        message,
        targetDid : this.deps.did,
        ...(signal === undefined ? {} : { signal }),
      }) as Promise<RecordsQueryReply>
    );
    return this.entriesFromRecordsQueryReply(reply);
  }

  private async fetchEncryptionControlRecord(ref: Extract<DependencyRef, { type: 'EncryptionControl' }>): Promise<SyncMessageEntry[]> {
    const entries: SyncMessageEntry[] = [];
    let cursor: ProgressToken | undefined;
    for (;;) {
      const reply = await queryRemoteMessageFeed({
        did                : this.deps.did,
        dwnUrl             : this.deps.dwnUrl,
        delegateDid        : this.deps.delegateDid,
        permissionGrantIds : this.deps.permissionGrantIds,
        filters            : [{ module: ref.module, modulePathPrefix: ref.modulePath }],
        cursor,
        agent              : this.deps.agent,
        runRemoteRequest   : this.deps.runRemoteRequest,
      });
      if (reply.status.code !== 200 || reply.entries === undefined) {
        return [];
      }

      for (const entry of reply.entries) {
        if (!matchesEncryptionControlDependency(entry.message, ref)) {
          continue;
        }

        entries.push(this.entryFromMessageFeedEntry(entry));
      }

      if (entries.length > 0 || reply.drained === true || reply.cursor === undefined) {
        break;
      }
      cursor = reply.cursor;
    }

    const dedupedEntries = await dedupeSyncMessageEntries(entries);
    await this.rememberEntries(dedupedEntries);
    return dedupedEntries;
  }


  private async entriesFromRecordsQueryReply(reply: RecordsQueryReply): Promise<SyncMessageEntry[]> {
    if (reply.status.code !== 200 || reply.entries === undefined) {
      return [];
    }

    const entries = reply.entries.flatMap((entry): SyncMessageEntry[] => {
      const { encodedData, initialWrite, ...message } = entry;
      const syncEntries: SyncMessageEntry[] = [];
      if (initialWrite !== undefined) {
        syncEntries.push({ message: initialWrite });
      }

      const syncEntry: SyncMessageEntry = { message };
      if (encodedData !== undefined) {
        syncEntry.bufferedData = Encoder.base64UrlToBytes(encodedData);
      }
      syncEntries.push(syncEntry);
      return syncEntries;
    });
    const dedupedEntries = await dedupeSyncMessageEntries(entries);
    await this.rememberEntries(dedupedEntries);
    return dedupedEntries;
  }

  private entryFromMessageFeedEntry(entry: NonNullable<MessagesQueryReply['entries']>[number]): SyncMessageEntry {
    if (entry.message === undefined) {
      throw new Error(`AdmitClosure: remote feed entry ${entry.messageCid} did not include a message.`);
    }

    const messageWithEncodedData = { ...entry.message } as GenericMessage & { encodedData?: string };
    const encodedData = entry.encodedData;
    delete messageWithEncodedData.encodedData;

    const syncEntry: SyncMessageEntry = {
      message           : messageWithEncodedData,
      isLatestBaseState : entry.isLatestBaseState,
    };
    if (encodedData !== undefined) {
      syncEntry.bufferedData = Encoder.base64UrlToBytes(encodedData);
    } else if (recordsWriteRequiresData(messageWithEncodedData)) {
      syncEntry.dataStreamFactory = async (): Promise<ReadableStream<Uint8Array> | undefined> => {
        const fetched = await fetchRemoteMessages({
          did                : this.deps.did,
          dwnUrl             : this.deps.dwnUrl,
          delegateDid        : this.deps.delegateDid,
          permissionGrantIds : this.deps.permissionGrantIds,
          messageCids        : [entry.messageCid],
          agent              : this.deps.agent,
          runRemoteRequest   : this.deps.runRemoteRequest,
        });
        return fetched[0]?.dataStream;
      };
    }

    return syncEntry;
  }

  private async fetchRecordData(ref: Extract<DependencyRef, { type: 'RecordData' }>): Promise<SyncMessageEntry[]> {
    const permissionGrantId = ref.module === undefined
      ? undefined
      : await resolveDelegatePermissionGrantId(this.deps, DwnInterface.RecordsRead, ref.module);
    const granteeDid = permissionGrantId === undefined ? undefined : this.deps.delegateDid;
    const { message } = await this.deps.agent.dwn.processRequest({
      author        : this.deps.delegateDid ?? this.deps.did,
      granteeDid,
      messageParams : {
        filter: { recordId: ref.recordId },
        ...(permissionGrantId === undefined ? {} : { permissionGrantId }),
      },
      messageType : DwnInterface.RecordsRead,
      store       : false,
      target      : this.deps.did,
    });
    if (message === undefined) {
      throw new Error('SyncAdmitClosure: RecordsRead did not produce a signed message.');
    }

    const reply = await this.runRemote((signal): Promise<RecordsReadReply> =>
      this.deps.agent.rpc.sendDwnRequest({
        dwnUrl    : this.deps.dwnUrl,
        message,
        targetDid : this.deps.did,
        ...(signal === undefined ? {} : { signal }),
      }) as Promise<RecordsReadReply>
    );
    const responseData = reply.entry?.data;
    if (responseData !== undefined) {
      this.dataStreamsToRelease.add(responseData);
    }
    if (reply.status.code !== 200 || reply.entry?.recordsWrite === undefined || responseData === undefined) {
      return [];
    }

    const recordsWrite = reply.entry.recordsWrite;
    if (recordsWrite.descriptor.dataCid !== ref.dataCid) {
      return [];
    }

    const dataStream = capRecordsWriteDataStream(recordsWrite, responseData);
    this.dataStreamsToRelease.delete(responseData);
    const entry = { message: recordsWrite, dataStream };
    await this.rememberEntry(entry);
    return [entry];
  }

  private async fetchModuleConfig(module: string): Promise<SyncMessageEntry[]> {
    const config = await this.fetchModule(module);
    const entries = config === undefined ? [] : [{ message: config }];
    await this.rememberEntries(entries);
    return entries;
  }

  private async fetchModule(module: string): Promise<ModulesConfigureMessage | undefined> {
    const permissionGrantId = await resolveDelegatePermissionGrantId(this.deps, DwnInterface.ModulesQuery, module);
    const granteeDid = permissionGrantId === undefined ? undefined : this.deps.delegateDid;
    const { message } = await this.deps.agent.dwn.processRequest({
      author        : this.deps.delegateDid ?? this.deps.did,
      granteeDid,
      messageParams : {
        filter: { module },
        ...(permissionGrantId === undefined ? {} : { permissionGrantId }),
      },
      messageType : DwnInterface.ModulesQuery,
      store       : false,
      target      : this.deps.did,
    });
    if (message === undefined) {
      throw new Error('SyncAdmitClosure: ModulesQuery did not produce a signed message.');
    }

    const reply = await this.runRemote((signal): Promise<ModulesQueryReply> =>
      this.deps.agent.rpc.sendDwnRequest({
        dwnUrl    : this.deps.dwnUrl,
        message,
        targetDid : this.deps.did,
        ...(signal === undefined ? {} : { signal }),
      }) as Promise<ModulesQueryReply>
    );
    if (reply.status.code !== 200 || reply.entries === undefined) {
      return undefined;
    }

    const configs = reply.entries.filter(isTenantModuleConfig(this.deps.did, module));
    return newestModuleConfig(configs);
  }

  private async rememberEntries(entries: SyncMessageEntry[]): Promise<void> {
    for (const entry of entries) {
      await this.rememberEntry(entry);
    }
  }

  private async rememberEntry(entry: SyncMessageEntry): Promise<string> {
    if (entry.dataStream !== undefined) {
      this.dataStreamsToRelease.add(entry.dataStream);
    }
    const cid = entry.verifiedMessageCid ?? await Message.getCid(entry.message);
    this.entriesByCid.set(cid, entry);
    return cid;
  }

  private runRemote<T>(request: (signal?: AbortSignal) => Promise<T>): Promise<T> {
    return runSyncRemoteRequest(this.deps.runRemoteRequest, request);
  }

  private assertShouldContinue(): void {
    if (this.deps.shouldContinue?.() === false) {
      throw new SyncWorkInterruptedError();
    }
  }

  private findInitialWriteEntry(recordId: string): SyncMessageEntry | undefined {
    for (const entry of this.entriesByCid.values()) {
      if (isInitialWriteEnvelopeForRecord(entry.message, recordId)) {
        return entry;
      }
    }
  }
}

async function replayableDataStream(entry: SyncMessageEntry): Promise<ReadableStream<Uint8Array> | undefined> {
  const bufferedData = entry.bufferedData;
  if (bufferedData === undefined) {
    return entry.dataStreamFactory === undefined ? entry.dataStream : entry.dataStreamFactory();
  }

  return new ReadableStream<Uint8Array>({
    start(controller): void {
      controller.enqueue(bufferedData);
      controller.close();
    }
  });
}

function entryRequiresDataBeforeApply(entry: SyncMessageEntry): boolean {
  return entry.isLatestBaseState === true && recordsWriteRequiresData(entry.message);
}

/**
 * Whether `message` is the initial RecordsWrite for `recordId`, matching on
 * the ENVELOPE recordId only. Deliberately distinct from
 * `sync-messages.ts`'s exported `isInitialWriteForRecord`, which also
 * accepts a descriptor recordId.
 */
function isInitialWriteEnvelopeForRecord(message: GenericMessage, recordId: string): message is RecordsWriteMessage {
  if (
    message.descriptor.interface !== DwnInterfaceName.Records ||
    message.descriptor.method !== DwnMethodName.Write
  ) {
    return false;
  }

  const recordsWrite = message as RecordsWriteMessage;
  return recordsWrite.recordId === recordId &&
    recordsWrite.descriptor.dateCreated === recordsWrite.descriptor.messageTimestamp;
}
