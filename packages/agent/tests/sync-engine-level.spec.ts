import type { BearerIdentity } from '../src/bearer-identity.js';
import type { ModuleDefinition } from '@enbox/dwn-sdk-js';
import type { ReplicationLinkState } from '../src/types/sync.js';
import type { SyncDurableFeedReconcileResult } from '../src/sync-durable-feed-reconciler.js';
import type { SyncIdentityOptions } from '../src/index.js';
import type { SyncTarget } from '../src/sync-target-resolver.js';

import sinon from 'sinon';

import { AbstractLevel } from 'abstract-level';
import { Convert } from '@enbox/common';
import { CryptoUtils } from '@enbox/crypto';
import { DidResolutionErrorCause } from '@enbox/dids';
import { SubscriptionHandlerTerminalError } from '@enbox/dwn-clients';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { DwnConstant, DwnInterfaceName, DwnMethodName, Jws, Message, Time } from '@enbox/dwn-sdk-js';

import { DwnInterface } from '../src/types/dwn.js';
import { PlatformAgentTestHarness } from '../src/test-harness.js';
import { SyncEngineLevel } from '../src/sync-engine-level.js';
import { SyncRuntime } from '../src/sync-runtime.js';
import { TestAgent } from './utils/test-agent.js';
import { testDwnUrl } from './utils/test-config.js';

import freeForAllModuleDefinition from './fixtures/module-definitions/free-for-all.json' with { type: 'json' };

const testDwnUrls: string[] = [testDwnUrl];

describe('SyncEngineLevel', () => {
  let testHarness: PlatformAgentTestHarness;

  beforeAll(async () => {
    testHarness = await PlatformAgentTestHarness.setup({
      agentClass  : TestAgent,
      agentStores : 'dwn'
    });
  });

  afterAll(async () => {
    sinon.restore();
    await testHarness.closeStorage();
  });

  describe('get agent', () => {
    it(`returns the 'agent' instance property`, () => {
      // we are only mocking
      const mockAgent: any = {
        agentDid: 'did:method:abc123'
      };
      const syncEngine = new SyncEngineLevel({ agent: mockAgent, db: {} as any });
      const agent = syncEngine.agent;
      expect(agent).toBeDefined();
      expect(agent.agentDid).toBe('did:method:abc123');
    });

    it(`throws an error if the 'agent' instance property is undefined`, async () => {
      const syncEngine = new SyncEngineLevel({ db: {} as any });
      expect(() =>
        syncEngine.agent
      ).toThrow('Unable to determine agent execution context');
    });
  });

  describe('live subscription delivery', () => {
    it('retains a durable pull wake until the paired replication baseline is ready', async () => {
      const syncEngine = new SyncEngineLevel({ agent: {} as any, db: {} as any });
      const internal = syncEngine as any;
      const dwnUrl = 'https://dwn.example';
      const linkKey = 'link-key';
      const link = {
        authorization      : { kind: 'owner' },
        authorizationEpoch : 'owner-epoch',
        connectivity       : 'online',
        projectionId       : 'projection-id',
        pull               : {},
        push               : {},
        remoteEndpoint     : dwnUrl,
        scope              : { kind: 'full' },
        status             : 'initializing',
        tenantDid          : 'did:example:alice',
      };
      const context = {
        controller : undefined as any,
        did        : link.tenantDid,
        dwnUrl,
        eventScope : {},
        isStale    : (): boolean => false,
        link,
        linkKey,
      };
      const controller = internal.activateLink(linkKey, link);
      context.controller = controller;
      internal._replicationLinkStore = {
        setStatus: sinon.stub().callsFake(async (state: ReplicationLinkState, status: string): Promise<void> => {
          state.status = status as ReplicationLinkState['status'];
        }),
      };
      sinon.stub(internal._quotaManager, 'getNextProbeAtForTarget').resolves(undefined);
      const resume = sinon.stub(internal._linkRecoveryCoordinator, 'resume').resolves();
      let readyWhenLiveWasEmitted = false;
      const unsubscribe = syncEngine.on((event): void => {
        if (event.type === 'link:status-change' && event.to === 'live') {
          readyWhenLiveWasEmitted = controller.isReplicationReady;
        }
      });

      await internal.handleLivePullMessage(context, {
        cursor : { epoch: 'event-epoch', position: '99', streamId: 'event-stream' },
        event  : { message: { descriptor: { interface: 'Modules', method: 'Configure' } } },
        type   : 'event',
      });

      expect(controller.executor.hasPending('pull')).toBe(true);
      expect(resume.notCalled).toBe(true);
      expect(link.pull.contiguousAppliedToken).toBeUndefined();

      await internal.markLinkLive({ did: link.tenantDid, dwnUrl, scope: link.scope }, controller, controller.replicationGeneration);
      await Promise.resolve();

      expect(resume.calledOnceWithExactly(controller)).toBe(true);
      expect(readyWhenLiveWasEmitted).toBe(true);
      unsubscribe();
    });

    it('uses durable pull for events missing metadata and refuses uncovered ACKs', async () => {
      const syncEngine = new SyncEngineLevel({ agent: {} as any, db: {} as any });
      const internal = syncEngine as any;
      const link: ReplicationLinkState = {
        authorization      : { kind: 'owner' },
        authorizationEpoch : 'owner-epoch',
        connectivity       : 'online',
        projectionId       : 'projection-id',
        pull               : {},
        push               : {},
        remoteEndpoint     : 'https://dwn.example',
        scope              : { kind: 'full' },
        status             : 'live',
        tenantDid          : 'did:example:alice',
      };
      const controller = internal.activateLink('link-key', link);
      controller.markReplicationReady();
      controller.markPullCurrent(controller.replicationGeneration);
      const eventCursor = { epoch: 'event-epoch', position: '99', streamId: 'event-stream' };
      const admitRemoteFeedPage = sinon.stub(internal, 'admitRemoteFeedPage');
      const resume = sinon.stub(internal._linkRecoveryCoordinator, 'resume').callsFake(async (): Promise<void> => {
        controller.executor.consumePending('pull');
        link.pull.contiguousAppliedToken = eventCursor;
        internal.markPullCurrent(controller, controller.replicationGeneration);
      });
      const transitions: boolean[] = [];
      const unsubscribe = syncEngine.on((event): void => {
        if (event.type === 'pull:currentness-change') {
          transitions.push(event.to);
        }
      });

      await internal.handleLivePullMessage({
        controller,
        did        : link.tenantDid,
        dwnUrl     : link.remoteEndpoint,
        eventScope : {},
        isStale    : (): boolean => false,
        link,
        linkKey    : 'link-key',
      }, {
        cursor : eventCursor,
        event  : { message: { descriptor: { interface: 'Modules', method: 'Configure' } } },
        type   : 'event',
      });
      expect(controller.isPullCurrent).toBe(true);
      expect(controller.executor.hasPending('pull')).toBe(false);
      expect(link.pull.contiguousAppliedToken).toEqual(eventCursor);
      expect(admitRemoteFeedPage.notCalled).toBe(true);
      expect(transitions).toEqual([false, true]);
      expect(resume.calledOnceWithExactly(controller)).toBe(true);

      const repairing = sinon.stub(internal._linkRecoveryCoordinator, 'transitionToRepairing').resolves();
      const missedCursor = { ...eventCursor, position: '100' };
      const handledError = await internal.handleLivePullMessage({
        controller,
        did        : link.tenantDid,
        dwnUrl     : link.remoteEndpoint,
        eventScope : {},
        isStale    : (): boolean => false,
        link,
        linkKey    : 'link-key',
      }, {
        cursor : missedCursor,
        event  : { message: { descriptor: { interface: 'Modules', method: 'Configure' } } },
        type   : 'event',
      }).then(
        (): undefined => undefined,
        (error: unknown): unknown => error,
      );

      expect(handledError).toBeInstanceOf(SubscriptionHandlerTerminalError);
      expect((handledError as Error).message).toContain('durable pull did not settle socket event');
      expect(repairing.calledOnceWithExactly(controller)).toBe(true);
      expect(link.pull.contiguousAppliedToken).toEqual(eventCursor);

      unsubscribe();
      await controller.dispose();
    });

    it('restores pull currentness only after the last coalesced pull reaches its head', async () => {
      const syncEngine = new SyncEngineLevel({ agent: {} as any, db: {} as any });
      const internal = syncEngine as any;
      const link: ReplicationLinkState = {
        authorization      : { kind: 'owner' },
        authorizationEpoch : 'owner-epoch',
        connectivity       : 'online',
        projectionId       : 'projection-id',
        pull               : {},
        push               : {},
        remoteEndpoint     : 'https://dwn.example',
        scope              : { kind: 'full' },
        status             : 'live',
        tenantDid          : 'did:example:alice',
      };
      const linkKey = `${link.tenantDid}^${link.remoteEndpoint}^${link.projectionId}^${link.authorizationEpoch}`;
      const controller = internal.activateLink(linkKey, link);
      controller.markReplicationReady();
      controller.markPullCurrent(controller.replicationGeneration);
      const target = {
        authorization      : link.authorization,
        authorizationEpoch : link.authorizationEpoch,
        did                : link.tenantDid,
        dwnUrl             : link.remoteEndpoint,
        projectionId       : link.projectionId,
        scope              : link.scope,
      };
      let releaseFirst!: (result: SyncDurableFeedReconcileResult) => void;
      const reconcile = sinon.stub(internal._durableFeedReconciler, 'reconcile');
      reconcile.onFirstCall().returns(new Promise((resolve) => { releaseFirst = resolve; }));
      reconcile.onSecondCall().resolves({ pullDrained: true });
      const transitions: boolean[] = [];
      const unsubscribe = syncEngine.on((event): void => {
        if (event.type === 'pull:currentness-change') {
          transitions.push(event.to);
        }
      });

      const first = internal.reconcileOwnedTarget(controller, target, { direction: 'pull' });
      expect(controller.isPullCurrent).toBe(false);
      expect(transitions).toEqual([false]);
      controller.executor.request('pull');
      releaseFirst({ pullDrained: true });
      await first;
      expect(controller.isPullCurrent).toBe(false);
      expect(transitions).toEqual([false]);

      controller.executor.consumePending('pull');
      await internal.reconcileOwnedTarget(controller, target, { direction: 'pull' });
      expect(controller.isPullCurrent).toBe(true);
      expect(transitions).toEqual([false, true]);

      unsubscribe();
      await controller.dispose();
    });

    it('keeps repair reconciliation non-current until the live gap-closing pass drains', async () => {
      const syncEngine = new SyncEngineLevel({ agent: {} as any, db: {} as any });
      const internal = syncEngine as any;
      const link: ReplicationLinkState = {
        authorization      : { kind: 'owner' },
        authorizationEpoch : 'owner-epoch',
        connectivity       : 'offline',
        projectionId       : 'projection-id',
        pull               : {},
        push               : {},
        remoteEndpoint     : 'https://dwn.example',
        scope              : { kind: 'full' },
        status             : 'repairing',
        tenantDid          : 'did:example:alice',
      };
      const controller = internal.activateLink('link-key', link);
      controller.markReplicationReady();
      const target = {
        authorization      : link.authorization,
        authorizationEpoch : link.authorizationEpoch,
        did                : link.tenantDid,
        dwnUrl             : link.remoteEndpoint,
        projectionId       : link.projectionId,
        scope              : link.scope,
      };
      sinon.stub(internal._durableFeedReconciler, 'reconcile').resolves({ pullDrained: true });
      const transitions: boolean[] = [];
      const unsubscribe = syncEngine.on((event): void => {
        if (event.type === 'pull:currentness-change') {
          transitions.push(event.to);
        }
      });

      await internal.reconcileOwnedTarget(controller, target);
      expect(controller.isPullCurrent).toBe(false);
      expect(transitions).toEqual([]);

      link.status = 'live';
      link.connectivity = 'online';
      await internal.reconcileOwnedTarget(controller, target, { direction: 'pull' });
      expect(controller.isPullCurrent).toBe(true);
      expect(transitions).toEqual([true]);

      unsubscribe();
      await controller.dispose();
    });

    it('clears pulled and pushed echo state when live sync stops', async () => {
      const syncEngine = new SyncEngineLevel({ agent: {} as any, db: {} as any });
      const internal = syncEngine as any;
      const tenantDid = 'did:example:alice';
      const messageCid = 'bafy-message';
      const remoteEndpoint = 'https://dwn.example';
      internal._echoSuppressor.trackPulled(tenantDid, messageCid, remoteEndpoint);
      internal._echoSuppressor.trackPushed(tenantDid, messageCid, remoteEndpoint);

      await internal.stopLiveSync();

      expect(internal._echoSuppressor.hasRecentlyPulled(tenantDid, messageCid, remoteEndpoint)).toBe(false);
      expect(internal._echoSuppressor.hasRecentlyPushed(tenantDid, messageCid, remoteEndpoint)).toBe(false);
    });

    it('degrades pull currentness before stop waits for subscription closure', async () => {
      const syncEngine = new SyncEngineLevel({ agent: {} as any, db: {} as any });
      const internal = syncEngine as any;
      const link: ReplicationLinkState = {
        authorization      : { kind: 'owner' },
        authorizationEpoch : 'owner-epoch',
        connectivity       : 'online',
        projectionId       : 'projection-id',
        pull               : {},
        push               : {},
        remoteEndpoint     : 'https://dwn.example',
        scope              : { kind: 'full' },
        status             : 'live',
        tenantDid          : 'did:example:alice',
      };
      const controller = internal.activateLink('link-key', link);
      controller.markReplicationReady();
      controller.markPullCurrent(controller.replicationGeneration);
      const invalidatedGeneration = controller.replicationGeneration;
      let releaseClose!: () => void;
      controller.setLiveSubscription({
        close: (): Promise<void> => new Promise((resolve) => { releaseClose = resolve; }),
      });
      const transitions: boolean[] = [];
      const unsubscribe = syncEngine.on((event): void => {
        if (event.type === 'pull:currentness-change') {
          transitions.push(event.to);
        }
      });

      const stopping = internal.stopLiveSync();

      expect(controller.isActive).toBe(false);
      expect(controller.isPullCurrent).toBe(false);
      expect(transitions).toEqual([false]);
      expect(internal._linkControllers.size).toBe(0);
      internal.markPullCurrent(controller, invalidatedGeneration);
      expect(controller.isPullCurrent).toBe(false);
      expect(transitions).toEqual([false]);
      releaseClose();
      await stopping;
      unsubscribe();
    });

    it('degrades pull currentness when a same-key controller is hot-replaced', async () => {
      const syncEngine = new SyncEngineLevel({ agent: {} as any, db: {} as any });
      const internal = syncEngine as any;
      const linkKey = 'link-key';
      const link: ReplicationLinkState = {
        authorization      : { kind: 'owner' },
        authorizationEpoch : 'owner-epoch',
        connectivity       : 'online',
        projectionId       : 'projection-id',
        pull               : {},
        push               : {},
        remoteEndpoint     : 'https://dwn.example',
        scope              : { kind: 'full' },
        status             : 'live',
        tenantDid          : 'did:example:alice',
      };
      const previous = internal.activateLink(linkKey, link);
      previous.markReplicationReady();
      previous.markPullCurrent(previous.replicationGeneration);
      const transitions: boolean[] = [];
      const unsubscribe = syncEngine.on((event): void => {
        if (event.type === 'pull:currentness-change') {
          transitions.push(event.to);
        }
      });

      const replacement = internal.activateLink(linkKey, {
        ...link,
        pull : {},
        push : {},
      });

      expect(replacement).not.toBe(previous);
      expect(internal._linkControllers.get(linkKey)).toBe(replacement);
      expect(previous.isActive).toBe(false);
      expect(previous.isPullCurrent).toBe(false);
      expect(replacement.isPullCurrent).toBe(false);
      expect(transitions).toEqual([false]);

      unsubscribe();
      await Promise.all([previous.dispose(), replacement.dispose()]);
    });

  });

  describe('replication status projection', () => {
    it('overlays active runtime state without exposing uncommitted checkpoints', async () => {
      const syncEngine = new SyncEngineLevel({ agent: {} as any, db: {} as any });
      const internal = syncEngine as any;
      const durableLive: ReplicationLinkState = {
        authorization      : { kind: 'owner' },
        authorizationEpoch : 'owner-epoch',
        connectivity       : 'online',
        projectionId       : 'live-projection',
        pull               : { contiguousAppliedToken: { epoch: 'epoch', position: '7', streamId: 'stream' } },
        push               : {},
        remoteEndpoint     : 'https://live.example',
        scope              : { kind: 'full' },
        status             : 'live',
        tenantDid          : 'did:example:alice',
      };
      const durablePaused: ReplicationLinkState = {
        ...durableLive,
        connectivity   : 'offline',
        projectionId   : 'paused-projection',
        remoteEndpoint : 'https://paused.example',
        status         : 'paused',
      };
      internal._replicationLinkStore = {
        getAllLinks: sinon.stub().callsFake(async (): Promise<ReplicationLinkState[]> => [
          structuredClone(durableLive),
          structuredClone(durablePaused),
        ]),
      };

      const inactive = await internal.getLinksForStatusReporting();
      expect(inactive).toEqual([
        { ...durableLive, connectivity: 'unknown', isPullCurrent: false },
        { ...durablePaused, connectivity: 'unknown', isPullCurrent: false },
      ]);

      const activeLink = structuredClone(durableLive);
      activeLink.connectivity = 'offline';
      activeLink.pull.contiguousAppliedToken = { epoch: 'epoch', position: '99', streamId: 'stream' };
      const linkKey = [
        activeLink.tenantDid,
        activeLink.remoteEndpoint,
        activeLink.projectionId,
        activeLink.authorizationEpoch,
      ].join('^');
      const controller = internal.activateLink(linkKey, activeLink);

      const initializing = (await internal.getLinksForStatusReporting())[0];
      expect(initializing.status).toBe('initializing');
      expect(initializing.connectivity).toBe('offline');
      expect(initializing.isPullCurrent).toBe(false);
      expect(initializing.pull.contiguousAppliedToken?.position).toBe('7');

      activeLink.status = 'repairing';
      expect((await internal.getLinksForStatusReporting())[0].status).toBe('repairing');

      activeLink.status = 'live';
      controller.markReplicationReady();
      controller.markPullCurrent(controller.replicationGeneration);
      activeLink.connectivity = 'online';
      const live = (await internal.getLinksForStatusReporting())[0];
      expect(live.status).toBe('live');
      expect(live.connectivity).toBe('online');
      expect(live.isPullCurrent).toBe(true);
      expect(live.pull.contiguousAppliedToken?.position).toBe('7');

      controller.markPullPending();
      const catchingUp = (await internal.getLinksForStatusReporting())[0];
      expect(catchingUp.status).toBe('live');
      expect(catchingUp.connectivity).toBe('online');
      expect(catchingUp.isPullCurrent).toBe(false);

      await controller.dispose();
    });
  });

  describe('durable feed coordination', () => {
    const target = (remote: string, projectionId = 'projection-a'): any => ({
      authorization      : { kind: 'owner' as const },
      authorizationEpoch : 'owner-epoch',
      did                : 'did:example:alice',
      dwnUrl             : remote,
      projectionId,
      scope              : { kind: 'full' as const },
    });

    it('does not prune or cache targets invalidated while quota pruning is awaiting storage', async () => {
      const tenantDid = 'did:example:alice';
      const registeredIdentities = {
        async *iterator(): AsyncGenerator<[string, string]> {
          yield [tenantDid, JSON.stringify({ modules: 'all' })];
        },
      };
      const followedSyncSources = {
        async *iterator(): AsyncGenerator<[string, string]> {
          yield* [];
        },
      };
      const db = {
        sublevel(name: string): unknown {
          if (name === 'registeredIdentities') { return registeredIdentities; }
          if (name === 'followedSyncSources') { return followedSyncSources; }
          throw new Error(`unexpected sublevel ${name}`);
        },
      };
      const syncEngine = new SyncEngineLevel({ agent: {} as any, db: db as any });
      const internal = syncEngine as any;
      const currentTarget = target('https://a.example');
      sinon.stub(internal.targetResolver, 'getEndpointUrls').resolves([currentTarget.dwnUrl]);
      sinon.stub(internal.targetResolver, 'buildTargetsForEndpoint').resolves([currentTarget]);

      let resolveIteratorStarted!: () => void;
      let resumeIterator!: () => void;
      const iteratorStarted = new Promise<void>((resolve) => { resolveIteratorStarted = resolve; });
      const iteratorGate = new Promise<void>((resolve) => { resumeIterator = resolve; });
      const prune = sinon.stub().callsFake(async (_targets: unknown[], isCurrent: () => boolean): Promise<void> => {
        resolveIteratorStarted();
        await iteratorGate;
        if (isCurrent()) {
          throw new Error('stale target resolution was pruned');
        }
      });
      sinon.stub(internal._quotaManager, 'pruneStaleLinkBlocks').callsFake(prune);

      const resolution = internal.getSyncTargets();
      await iteratorStarted;
      internal._targetPlanner.invalidate();
      resumeIterator();
      await resolution;

      expect(prune.calledOnce).toBe(true);
      expect(internal._targetPlanner.lastResolutionComplete).toBe(false);
    });

    it('abandons a Retry-now request queued across an engine lifecycle change', async () => {
      const syncEngine = new SyncEngineLevel({ agent: {} as any, db: {} as any });
      const internal = syncEngine as any;
      const getSyncTargets = sinon.stub(internal, 'getSyncTargets').resolves([]);
      expect(internal._lifecycle.tryAcquireSync()).toBe(true);

      try {
        const retry = syncEngine.retryRemoteNow('did:example:alice', 'https://a.example');
        await Promise.resolve();
        expect(getSyncTargets.called).toBe(false);

        internal._runtime.dispose();
        internal._lifecycle.releaseSync();
        await retry;

        expect(getSyncTargets.called).toBe(false);
        expect(internal._lifecycle.isSyncInProgress).toBe(false);
      } finally {
        if (internal._lifecycle.isSyncInProgress) {
          internal._lifecycle.releaseSync();
        }
      }
    });
  });

  describe('stale durable feed responses', () => {
    const target = {
      authorization      : { kind: 'owner' as const },
      authorizationEpoch : 'owner-epoch',
      did                : 'did:example:alice',
      dwnUrl             : 'https://dwn.example',
      projectionId       : 'projection-id',
      scope              : { kind: 'full' as const },
    };

    it('does not transition a feed push after its link becomes stale in flight', async () => {
      const syncEngine = new SyncEngineLevel({ agent: {} as any, db: {} as any });
      const internal = syncEngine as any;
      let current = true;
      let releasePush!: () => void;
      let resolvePushStarted!: () => void;
      const pushGate = new Promise<void>((resolve) => { releasePush = resolve; });
      const pushStarted = new Promise<void>((resolve) => { resolvePushStarted = resolve; });

      sinon.stub(internal, 'hasDeadLetter').resolves(false);
      sinon.stub(internal._quotaManager, 'getState').resolves(undefined);
      sinon.stub(internal, 'getQuotaBlockedInitialCidsForFeedEntry').resolves([]);
      const pushFeedEntry = sinon.stub().callsFake(async () => {
        resolvePushStarted();
        await pushGate;
        return {
          acknowledged : [],
          succeeded    : [],
          failed       : [{ cid: 'cid-1', kind: 'Deferred', quotaBlocked: true, reason: 'storage' }],
        };
      });
      sinon.stub(internal, 'createRemoteApplyPushContext').returns({ pushFeedEntry });
      const transition = sinon.stub(internal._quotaManager, 'applyPushResult');

      const result = internal.pushLocalFeedPage(
        target,
        [{ seq: '1', messageCid: 'cid-1', isLatestBaseState: true }],
        (): boolean => current,
      );
      await pushStarted;
      current = false;
      releasePush();

      expect(await result).toEqual({ kind: 'aborted' });
      expect(transition.called).toBe(false);
    });

    it('attributes an unexpected feed push exception to the exact entry', async () => {
      const syncEngine = new SyncEngineLevel({ agent: {} as any, db: {} as any });
      const internal = syncEngine as any;
      const entries = [
        { seq: '1', messageCid: 'cid-1', isLatestBaseState: true },
        { seq: '2', messageCid: 'cid-2', isLatestBaseState: true },
      ];
      const originalError = new Error('local quota store disconnected');
      const pushFeedEntry = sinon.stub()
        .onFirstCall().resolves({ acknowledged: [], succeeded: ['cid-1'], failed: [] })
        .onSecondCall().rejects(originalError);
      sinon.stub(internal, 'createRemoteApplyPushContext').returns({ pushFeedEntry });
      sinon.stub(internal, 'hasDeadLetter').resolves(false);
      sinon.stub(internal._quotaManager, 'getState').resolves(undefined);
      sinon.stub(internal, 'getQuotaBlockedInitialCidsForFeedEntry').resolves([]);
      sinon.stub(internal._quotaManager, 'applyPushResult').resolves({ retryableFailures: [] });

      const result = await internal.pushLocalFeedPage(target, entries);

      expect(result).toEqual({
        kind        : 'error',
        failedEntry : { messageCid: entries[1].messageCid, seq: entries[1].seq },
        error       : originalError,
      });
      expect(pushFeedEntry.callCount).toBe(2);
    });

    it('does not transition a permission-grant response after its link becomes stale in flight', async () => {
      const syncEngine = new SyncEngineLevel({ agent: {} as any, db: {} as any });
      const internal = syncEngine as any;
      let current = true;
      let releasePush!: () => void;
      let resolvePushStarted!: () => void;
      const pushGate = new Promise<void>((resolve) => { releasePush = resolve; });
      const pushStarted = new Promise<void>((resolve) => { resolvePushStarted = resolve; });
      const grantTarget = { ...target, permissionGrantIds: ['grant-cid'] };

      sinon.stub(internal, 'localPermissionGrantBootstrapEntries').resolves({
        entries  : [{ message: {}, messageCid: 'grant-cid' }],
        failures : [],
      });
      sinon.stub(internal._quotaManager, 'getState').resolves(undefined);
      sinon.stub(internal, 'pushMessageEntries').callsFake(async () => {
        resolvePushStarted();
        await pushGate;
        return {
          succeeded : [],
          failed    : [{ cid: 'grant-cid', kind: 'Deferred', quotaBlocked: true, reason: 'messages' }],
        };
      });
      const transition = sinon.stub(internal._quotaManager, 'applyPushResult');

      const result = internal.bootstrapRemotePermissionGrants(grantTarget, (): boolean => current, true);
      await pushStarted;
      current = false;
      releasePush();

      expect(await result).toEqual({ kind: 'aborted' });
      expect(transition.called).toBe(false);
    });
  });

  describe('delegated permission grant bootstrap', () => {
    it('uses delegate-local grant entries without probing the owner signer or suppressing their pull echo', async () => {
      const ownerDid = 'did:example:owner';
      const delegateDid = 'did:example:delegate';
      const permissionGrantId = 'grant-record-id';
      const dwnUrl = 'https://dwn.example';

      const grantEntry = {
        authorization : {},
        descriptor    : { interface: 'Records', method: 'Write' },
        encodedData   : Convert.uint8Array(Convert.string('grant-data').toUint8Array()).toBase64Url(),
        recordId      : permissionGrantId,
      };

      const processRequest = sinon.stub().callsFake(async (request: any) => {
        if (request.author === ownerDid) {
          throw new Error(`AgentDwnApi: Unable to get signer for author '${ownerDid}': Key not found`);
        }

        expect(request.author).toBe(delegateDid);
        expect(request.target).toBe(delegateDid);
        expect(request.messageType).toBe(DwnInterface.RecordsQuery);
        expect(request.messageParams).toEqual({ filter: { recordId: permissionGrantId } });

        return {
          reply: {
            status  : { code: 200 },
            entries : [grantEntry],
          },
        };
      });

      const syncEngine = new SyncEngineLevel({
        agent : { dwn: { processRequest } } as any,
        db    : {} as any,
      });
      sinon.stub(syncEngine['_quotaManager'], 'getState').resolves(undefined);
      const transition = sinon.stub(syncEngine['_quotaManager'], 'applyPushResult').resolves({
        quotaBlocked      : false,
        retryableFailures : [],
        terminalFailures  : [],
      });
      const pushEntries = sinon.stub(syncEngine as any, 'pushMessageEntries').resolves({
        failed    : [],
        succeeded : ['grant-cid'],
      });

      const result = await (syncEngine as any).bootstrapRemotePermissionGrants({
        authorization: {
          kind               : 'delegate',
          delegateDid,
          permissionGrantIds : [permissionGrantId],
        },
        authorizationEpoch : 'epoch',
        delegateDid,
        did                : ownerDid,
        dwnUrl,
        permissionGrantIds : [permissionGrantId],
        scope              : { kind: 'moduleSet', modules: ['https://module.example'] },
      });

      expect(result).toEqual({
        failures     : [],
        kind         : 'processed',
        quotaBlocked : false,
      });
      expect(processRequest.calledOnce).toBe(true);
      expect(pushEntries.calledOnce).toBe(true);
      expect(pushEntries.firstCall.args[0].did).toBe(ownerDid);
      expect(pushEntries.firstCall.args[0].dwnUrl).toBe(dwnUrl);
      expect(pushEntries.firstCall.args[0].delegateDid).toBe(delegateDid);
      expect(pushEntries.firstCall.args[0].permissionGrantIds).toEqual([permissionGrantId]);
      expect(pushEntries.firstCall.args[0].entries).toHaveLength(1);
      expect(pushEntries.firstCall.args[0].entries[0].bufferedData).toBeInstanceOf(Uint8Array);
      expect(pushEntries.firstCall.args[0].suppressRemoteEcho).toBe(false);
      expect(transition.calledOnce).toBe(true);
      expect(transition.firstCall.args[2]).toEqual({ source: 'permission-grant' });
    });
  });

  describe('with Enbox Platform Agent', () => {
    let alice: BearerIdentity;
    let randomSchema: string;
    let syncEngine: SyncEngineLevel;

    beforeAll(async () => {
      await testHarness.clearStorage();
      await testHarness.createAgentDid();

      const syncStore = testHarness.syncStore;
      syncEngine = new SyncEngineLevel({ db: syncStore, agent: testHarness.agent });
      testHarness.agent.sync = syncEngine;

      alice = await testHarness.createIdentity({ name: 'Alice', testDwnUrls });
    });

    beforeEach(async () => {
      randomSchema = CryptoUtils.randomUuid();

      sinon.restore();

      // Reset the sync lock in case a previous test timed out while sync was in progress.
      // Without this, all subsequent tests would fail with "Sync operation is already in progress."
      if (syncEngine['_lifecycle'].isSyncInProgress) {
        syncEngine['_lifecycle'].releaseSync();
      }

      await syncEngine.clear();
      await testHarness.syncStore.clear();
      await testHarness.dwnDataStore.clear();
      await testHarness.dwnMessageStore.clear();
      await testHarness.dwnResumableTaskStore.clear();
      await testHarness.agent.permissions.clear();
      testHarness.dwnStores.clear();

      // Install free-for-all module after clearing stores.
      await testHarness.agent.dwn.processRequest({
        author        : alice.did.uri,
        target        : alice.did.uri,
        messageType   : DwnInterface.ModulesConfigure,
        messageParams : { definition: freeForAllModuleDefinition }
      });
      await testHarness.agent.dwn.sendRequest({
        author        : alice.did.uri,
        target        : alice.did.uri,
        messageType   : DwnInterface.ModulesConfigure,
        messageParams : { definition: freeForAllModuleDefinition }
      });
    });

    afterAll(async () => {
      sinon.restore();
      await testHarness.clearStorage();
      await testHarness.closeStorage();
    });

    it('syncs multiple messages in both directions', async () => {
      // scenario:  Alice installs a module only on her local DWN and writes some messages associated with it
      //            Alice installs a module only on her remote DWN and writes some messages associated with it
      //            Alice registers her DID to be synchronized, and kicks off a sync
      //            The sync should complete and the same records should exist on both remote and local DWNs


      // create 1 local module configure
      const moduleDefinition1: ModuleDefinition = {
        published : true,
        module    : 'https://module.xyz/example/1',
        types     : {
          foo: {
            schema      : 'https://schemas.xyz/foo',
            dataFormats : ['text/plain', 'application/json']
          }
        },
        structure: {
          foo: {}
        }
      };

      const modulesConfigure1 = await testHarness.agent.processDwnRequest({
        author        : alice.did.uri,
        target        : alice.did.uri,
        messageType   : DwnInterface.ModulesConfigure,
        messageParams : {
          definition: moduleDefinition1
        }
      });

      // create 1 remote module configure
      const moduleDefinition2: ModuleDefinition = {
        published : true,
        module    : 'https://module.xyz/example/2',
        types     : {
          bar: {
            schema      : 'https://schemas.xyz/bar',
            dataFormats : ['text/plain', 'application/json']
          }
        },
        structure: {
          bar: {}
        }
      };

      const modulesConfigure2 = await testHarness.agent.sendDwnRequest({
        author        : alice.did.uri,
        target        : alice.did.uri,
        messageType   : DwnInterface.ModulesConfigure,
        messageParams : {
          definition: moduleDefinition2
        }
      });


      // create 3 local records.
      const localRecords: string[] = [];
      for (let i = 0; i < 3; i++) {
        const writeResponse = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            module     : 'http://free-for-all.xyz',
            modulePath : 'post',
            dataFormat : 'text/plain',
            schema     : randomSchema
          },
          dataStream: new Blob([`Hello, ${i}`])
        });
        expect(writeResponse.reply.status.code).toBe(202);

        // write an update message for one of the records
        if (i === 0) {
          const updateResponse = await testHarness.agent.dwn.processRequest({
            author        : alice.did.uri,
            target        : alice.did.uri,
            messageType   : DwnInterface.RecordsWrite,
            messageParams : {
              recordId    : writeResponse.message!.recordId,
              module      : 'http://free-for-all.xyz',
              modulePath  : 'post',
              dataFormat  : 'text/plain',
              schema      : writeResponse.message!.descriptor.schema,
              dateCreated : writeResponse.message!.descriptor.dateCreated
            },
            dataStream: new Blob([`Hello, ${i} updated!`]),
          });
          expect(updateResponse.reply.status.code).toBe(202);
        }

        localRecords.push((writeResponse.message!).recordId);
      }

      // create 3 remote records
      const remoteRecords: string[] = [];
      for (let i = 0; i < 3; i++) {
        const writeResponse = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            module     : 'http://free-for-all.xyz',
            modulePath : 'post',
            dataFormat : 'text/plain',
            schema     : randomSchema
          },
          dataStream: new Blob([`Hello, ${i}`])
        });
        expect(writeResponse.reply.status.code).toBe(202);

        // write an update message for one of the records
        if (i === 0) {
          const updateResponse = await testHarness.agent.dwn.sendRequest({
            author        : alice.did.uri,
            target        : alice.did.uri,
            messageType   : DwnInterface.RecordsWrite,
            messageParams : {
              recordId    : writeResponse.message!.recordId,
              module      : 'http://free-for-all.xyz',
              modulePath  : 'post',
              dataFormat  : 'text/plain',
              schema      : writeResponse.message!.descriptor.schema,
              dateCreated : writeResponse.message!.descriptor.dateCreated
            },
            dataStream: new Blob([`Hello, ${i} updated!`]),
          });
          expect(updateResponse.reply.status.code).toBe(202);
        }
        remoteRecords.push((writeResponse.message!).recordId);
      }

      // check that module1 exists locally
      let localModulesQueryResponse = await testHarness.agent.dwn.processRequest({
        author        : alice.did.uri,
        target        : alice.did.uri,
        messageType   : DwnInterface.ModulesQuery,
        messageParams : {}
      });
      let localModulesQueryReply = localModulesQueryResponse.reply;
      expect(localModulesQueryReply.status.code).toBe(200);
      expect(localModulesQueryReply.entries).toHaveLength(2);
      expect(localModulesQueryReply.entries).toEqual(expect.arrayContaining([ modulesConfigure1.message ]));

      // query local and check for only local records
      let localRecordsQueryResponse = await testHarness.agent.dwn.processRequest({
        author        : alice.did.uri,
        target        : alice.did.uri,
        messageType   : DwnInterface.RecordsQuery,
        messageParams : {
          filter: {
            dataFormat : 'text/plain',
            schema     : randomSchema
          }
        }
      });
      let localRecordsQueryReply = localRecordsQueryResponse.reply;
      expect(localRecordsQueryReply.status.code).toBe(200);
      expect(localRecordsQueryReply.entries).toHaveLength(3);
      let localRecordsFromQuery = localRecordsQueryReply.entries?.map(entry => entry.recordId);
      expect(localRecordsFromQuery).toEqual(expect.arrayContaining(localRecords));

      // check that module2 exists remotely
      let remoteModulesQueryResponse = await testHarness.agent.dwn.sendRequest({
        author        : alice.did.uri,
        target        : alice.did.uri,
        messageType   : DwnInterface.ModulesQuery,
        messageParams : {}
      });
      let remoteModulesQueryReply = remoteModulesQueryResponse.reply;
      expect(remoteModulesQueryReply.status.code).toBe(200);
      expect(remoteModulesQueryReply.entries).toHaveLength(2);
      expect(remoteModulesQueryReply.entries).toEqual(expect.arrayContaining([ modulesConfigure2.message ]));

      // query remote and check for only remote records
      let remoteRecordsQueryResponse = await testHarness.agent.dwn.sendRequest({
        author        : alice.did.uri,
        target        : alice.did.uri,
        messageType   : DwnInterface.RecordsQuery,
        messageParams : {
          filter: {
            dataFormat : 'text/plain',
            schema     : randomSchema
          }
        }
      });
      let remoteRecordsQueryReply = remoteRecordsQueryResponse.reply;
      expect(remoteRecordsQueryReply.status.code).toBe(200);
      expect(remoteRecordsQueryReply.entries).toHaveLength(3);
      let remoteRecordsFromQuery = remoteRecordsQueryReply.entries?.map(entry => entry.recordId);
      expect(remoteRecordsFromQuery).toEqual(expect.arrayContaining(remoteRecords));

      // Register Alice's DID to be synchronized.
      await testHarness.agent.sync.setIdentityOptions({
        did     : alice.did.uri,
        options : { modules: 'all' },
      });

      // Execute Sync to pull all records from Alice's remote DWN to Alice's local DWN.
      await syncEngine.sync();

      // query local to see all modules
      localModulesQueryResponse = await testHarness.agent.dwn.processRequest({
        author        : alice.did.uri,
        target        : alice.did.uri,
        messageType   : DwnInterface.ModulesQuery,
        messageParams : {}
      });
      localModulesQueryReply = localModulesQueryResponse.reply;
      expect(localModulesQueryReply.status.code).toBe(200);
      expect(localModulesQueryReply.entries).toHaveLength(3);
      expect(localModulesQueryReply.entries).toEqual(expect.arrayContaining([ modulesConfigure1.message, modulesConfigure2.message ]));

      // query local node to see all records
      localRecordsQueryResponse = await testHarness.agent.dwn.processRequest({
        author        : alice.did.uri,
        target        : alice.did.uri,
        messageType   : DwnInterface.RecordsQuery,
        messageParams : {
          filter: {
            dataFormat : 'text/plain',
            schema     : randomSchema
          }
        }
      });
      localRecordsQueryReply = localRecordsQueryResponse.reply;
      expect(localRecordsQueryReply.status.code).toBe(200);
      expect(localRecordsQueryReply.entries).toHaveLength(6);
      localRecordsFromQuery = localRecordsQueryReply.entries?.map(entry => entry.recordId);
      expect(localRecordsFromQuery).toEqual(expect.arrayContaining([...localRecords, ...remoteRecords]));

      // query remote node to see all modules
      remoteModulesQueryResponse = await testHarness.agent.dwn.sendRequest({
        author        : alice.did.uri,
        target        : alice.did.uri,
        messageType   : DwnInterface.ModulesQuery,
        messageParams : {}
      });
      remoteModulesQueryReply = remoteModulesQueryResponse.reply;
      expect(remoteModulesQueryReply.status.code).toBe(200);
      expect(remoteModulesQueryReply.entries).toHaveLength(3);
      expect(remoteModulesQueryReply.entries).toEqual(expect.arrayContaining([ modulesConfigure1.message, modulesConfigure2.message ]));

      // query remote node to see all records
      remoteRecordsQueryResponse = await testHarness.agent.dwn.sendRequest({
        author        : alice.did.uri,
        target        : alice.did.uri,
        messageType   : DwnInterface.RecordsQuery,
        messageParams : {
          filter: {
            dataFormat : 'text/plain',
            schema     : randomSchema
          }
        }
      });
      remoteRecordsQueryReply = remoteRecordsQueryResponse.reply;
      expect(remoteRecordsQueryReply.status.code).toBe(200);
      expect(remoteRecordsQueryReply.entries).toHaveLength(6);
      remoteRecordsFromQuery = remoteRecordsQueryReply.entries?.map(entry => entry.recordId);
      expect(remoteRecordsFromQuery).toEqual(expect.arrayContaining([...localRecords, ...remoteRecords]));
    });

    describe('sync()', () => {
      it('coalesces a sync() issued while another is already running', async () => {
        // Register Alice's DID to be synchronized.
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        const clock = sinon.useFakeTimers({
          shouldClearNativeTimers : true,
          toFake                  : ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
        });
        // Stub getSyncTargets to simulate a slow sync
        const getSyncTargetsStub = sinon.stub(syncEngine as any, 'getSyncTargets');
        getSyncTargetsStub.returns(new Promise<any[]>((resolve) => {
          clock.setTimeout(() => {
            resolve([]);
          }, 90);
        }));

        const first = syncEngine.sync();

        await clock.tickAsync(50);

        // A sync issued mid-run queues a coalesced follow-up instead of
        // throwing; it resolves once the follow-up completes.
        getSyncTargetsStub.returns(Promise.resolve([]));
        const queued = syncEngine.sync();

        await clock.tickAsync(50);
        await expect(first).resolves.toBeUndefined();
        await expect(queued).resolves.toBeUndefined();

        // The lock is free again — a fresh sync runs immediately.
        await expect(syncEngine.sync()).resolves.toBeUndefined();

        clock.restore();
      });

      it('delegates the requested run while holding the sync lock', async () => {
        const run = sinon.stub(syncEngine['_runCoordinator'], 'run').callsFake(async (): Promise<void> => {
          expect(syncEngine['_lifecycle'].isSyncInProgress).toBe(true);
        });

        await syncEngine.sync('pull', { verifyConvergence: true });

        expect(run.calledOnceWithExactly('pull', { verifyConvergence: true })).toBe(true);
        expect(syncEngine['_lifecycle'].isSyncInProgress).toBe(false);
      });
    });

    describe('drainTo()', () => {
      it('throws an error if a drain is currently already running', async () => {
        const clock = sinon.useFakeTimers({
          shouldClearNativeTimers : true,
          toFake                  : ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
        });
        const drainStub = sinon.stub((syncEngine as any)._drainCoordinator, 'drain');
        drainStub.returns(new Promise<any>((resolve) => {
          clock.setTimeout(() => {
            resolve({
              endpoint        : 'https://dwn.example',
              completed       : false,
              cancelled       : false,
              topologyChanged : false,
              targets         : [],
            });
          }, 90);
        }));

        const firstDrain = syncEngine.drainTo('https://dwn.example');

        await clock.tickAsync(50);

        try {
          await syncEngine.drainTo('https://dwn.example');
          throw new Error('Expected an error to be thrown');
        } catch (error:any) {
          expect(error.message).toBe('SyncEngineLevel: Sync operation is already in progress.');
        }

        await clock.tickAsync(50);
        await firstDrain;

        drainStub.restore();
        clock.restore();
      });

      it('rejects invalid drain endpoints', async () => {
        await expect(syncEngine.drainTo('not a url')).rejects.toThrow('SyncEngineLevel: drain endpoint must be a valid URL.');
        await expect(syncEngine.drainTo('ftp://dwn.example')).rejects.toThrow('SyncEngineLevel: drain endpoint must use http or https.');
      });

      it('reports corrupt registered identities as drain failures', async () => {
        await (syncEngine as any)._db.sublevel('registeredIdentities').put('did:example:corrupt', '{');

        const result = await syncEngine.drainTo('https://dwn.example/path?token=secret#fragment');

        expect(result.endpoint).toBe('https://dwn.example/path');
        expect(result.completed).toBe(false);
        expect(result.targets).toHaveLength(1);
        expect(result.targets[0]).toMatchObject({
          completed      : false,
          converged      : false,
          remoteEndpoint : 'https://dwn.example/path',
          tenantDid      : 'did:example:corrupt',
        });
        expect(result.targets[0]!.error).toContain('corrupt sync options');
      });

      it('normalizes the endpoint and delegates the drain while holding the sync lock', async () => {
        const controller = new AbortController();
        const expected = {
          endpoint        : 'https://dwn.example/path',
          completed       : false,
          cancelled       : false,
          topologyChanged : false,
          targets         : [],
        };
        const drainStub = sinon.stub((syncEngine as any)._drainCoordinator, 'drain').callsFake(async (): Promise<any> => {
          expect((syncEngine as any)._lifecycle.isSyncInProgress).toBe(true);
          return expected;
        });

        const result = await syncEngine.drainTo(
          'https://dwn.example/path?token=secret#fragment',
          { signal: controller.signal },
        );

        expect(result).toBe(expected);
        expect(drainStub.calledOnceWithExactly(
          'https://dwn.example/path',
          { signal: controller.signal },
        )).toBe(true);
        expect((syncEngine as any)._lifecycle.isSyncInProgress).toBe(false);
      });

      it('returns a pre-aborted result without invoking the coordinator', async () => {
        const controller = new AbortController();
        controller.abort();
        const drainStub = sinon.stub((syncEngine as any)._drainCoordinator, 'drain');

        const result = await syncEngine.drainTo('https://dwn.example/path?token=secret', {
          signal: controller.signal,
        });

        expect(result).toEqual({
          endpoint        : 'https://dwn.example/path',
          completed       : false,
          cancelled       : true,
          topologyChanged : false,
          targets         : [],
          error           : 'drain aborted',
        });
        expect(drainStub.notCalled).toBe(true);
      });

      it('prepares only missing live links for a durable handoff', async () => {
        const target = {
          did                : alice.did.uri,
          dwnUrl             : 'https://dwn.example',
          scope              : { kind: 'full' },
          authorization      : { kind: 'owner' },
          authorizationEpoch : 'owner-epoch',
          projectionId       : 'projection-id',
        };
        const getLink = sinon.stub(syncEngine as any, 'getOrCreateReplicationLink').resolves({});
        sinon.stub(syncEngine as any, 'getReplicationLinkKey').returns('link-key');
        const initialize = sinon.stub(syncEngine as any, 'initializeLinkTargetWithRetry').resolves();

        syncEngine['_runtime'] = new SyncRuntime();
        await (syncEngine as any).prepareDrainLiveTarget(target);
        expect(getLink.notCalled).toBe(true);

        syncEngine['_runtime'] = new SyncRuntime(true);
        await (syncEngine as any).prepareDrainLiveTarget(target);
        expect(initialize.calledOnceWithExactly(target)).toBe(true);

        syncEngine['_linkControllers'].set('link-key', {} as any);
        await (syncEngine as any).prepareDrainLiveTarget(target);
        syncEngine['_linkControllers'].delete('link-key');
        expect(initialize.calledOnce).toBe(true);
      });
    });

    describe('pull()', () => {
      it('synchronizes records that have been updated', async () => {
        // Write a test record to Alice's remote DWN.
        const writeResponse1 = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            module     : 'http://free-for-all.xyz',
            modulePath : 'post',
            dataFormat : 'text/plain',
            schema     : randomSchema
          },
          dataStream: new Blob(['Hello, world!'])
        });

        // Get the record ID of the test record.
        const testRecordId = writeResponse1.message!.recordId;

        // const update the record
        const updateResponse = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            recordId    : testRecordId,
            module      : 'http://free-for-all.xyz',
            modulePath  : 'post',
            dataFormat  : 'text/plain',
            schema      : randomSchema,
            dateCreated : writeResponse1.message!.descriptor.dateCreated
          },
          dataStream: new Blob(['Hello, world updated!'])
        });
        expect(updateResponse.reply.status.code).toBe(202);
        expect(updateResponse.message!.recordId).toBe(testRecordId);

        const updateMessageCid = updateResponse.messageCid;

        // Confirm the record does NOT exist on Alice's local DWN.
        let queryResponse = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : {
            filter: {
              dataFormat : 'text/plain',
              schema     : randomSchema
            }
          }
        });
        let localDwnQueryReply = queryResponse.reply;
        expect(localDwnQueryReply.status.code).toBe(200); // Query was successfully executed.
        expect(localDwnQueryReply.entries).toHaveLength(0); // Record doesn't exist on local DWN.

        // Register Alice's DID to be synchronized.
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        // Execute Sync to pull all records from Alice's remote DWN to Alice's local DWN.
        await syncEngine.sync('pull');

        // Confirm the record now DOES exist on Alice's local DWN.
        queryResponse = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: testRecordId } }
        });
        localDwnQueryReply = queryResponse.reply;
        expect(localDwnQueryReply.status.code).toBe(200); // Query was successfully executed.
        expect(localDwnQueryReply.entries).toHaveLength(1); // Record does exist on local DWN.

        // remove `initialWrite` from the response to generate an accurate messageCid
        const { initialWrite, ...rawMessage } = localDwnQueryReply.entries![0];
        const queriedMessageCid = await Message.getCid(rawMessage);
        expect(queriedMessageCid).toBe(updateMessageCid);
      });

      it('takes no action if no identities are registered', async () => {
        const didResolveSpy = sinon.spy(testHarness.agent.did, 'resolve');
        const sendDwnRequestSpy = sinon.spy(testHarness.agent.rpc, 'sendDwnRequest');

        await syncEngine.sync('pull');

        // Verify DID resolution and DWN requests did not occur.
        expect(didResolveSpy.notCalled).toBe(true);
        expect(sendDwnRequestSpy.notCalled).toBe(true);

        didResolveSpy.restore();
        sendDwnRequestSpy.restore();
      });

      it('should reject delegated scoped registration when the permission grant is missing during pull setup', async () => {
        // create new identity to not conflict the previous tests's remote records
        const aliceSync = await testHarness.createIdentity({ name: 'Alice', testDwnUrls });

        const delegateDid = await testHarness.agent.identity.create({
          store     : true,
          didMethod : 'jwk',
          metadata  : { name: 'Alice Delegate', connectedDid: aliceSync.did.uri }
        });

        await expect(testHarness.agent.sync.setIdentityOptions({
          did     : aliceSync.did.uri,
          options : {
            delegateDid : delegateDid.did.uri,
            modules     : [ 'https://module.xyz/foo' ]
          }
        })).rejects.toThrow('lacks Messages.Read grants for closure modules: https://module.xyz/foo');
      });

      it('succeeds with only a MessagesQuery grant when messages are inlined in the diff response', async () => {
        // The batched diff module bundles small messages directly in the diff response,
        // so a MessagesRead grant is only needed for large payloads that can't be inlined.
        // This test verifies that sync works with ONLY a MessagesQuery grant.
        const aliceSync = await testHarness.createIdentity({ name: 'Alice', testDwnUrls });

        const moduleFoo: ModuleDefinition = {
          published : true,
          module    : 'https://module.xyz/foo',
          types     : {
            foo: {
              schema      : 'https://schemas.xyz/foo',
              dataFormats : ['text/plain', 'application/json']
            }
          },
          structure: {
            foo: {}
          }
        };

        // install a module on the remote node for aliceSync
        const modulesFoo = await testHarness.agent.sendDwnRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.ModulesConfigure,
          messageParams : {
            definition: moduleFoo
          }
        });
        expect(modulesFoo.reply.status.code).toBe(202);

        // create a record that will be synced
        const record1 = await testHarness.agent.sendDwnRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            module     : 'https://module.xyz/foo',
            modulePath : 'foo',
            schema     : 'https://schemas.xyz/foo',
            dataFormat : 'text/plain',
          },
          dataStream: new Blob(['Hello, world!'])
        });
        expect(record1.reply.status.code).toBe(202);

        const delegateDid = await testHarness.agent.identity.create({
          store     : true,
          didMethod : 'jwk',
          metadata  : { name: 'Alice Delegate', connectedDid: aliceSync.did.uri }
        });

        // write ONLY a MessagesQuery permission grant — no MessagesRead grant
        const messagesQueryGrant = await testHarness.agent.permissions.createGrant({
          store       : true,
          author      : aliceSync.did.uri,
          grantedTo   : delegateDid.did.uri,
          dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
          scope       : {
            interface : DwnInterfaceName.Messages,
            method    : DwnMethodName.Read,
            module    : 'https://module.xyz/foo'
          }
        });

        const { encodedData: messagesQueryGrantData, ...messagesQueryGrantMessage } = messagesQueryGrant.message;
        // send to the remote node
        const sendGrant = await testHarness.agent.sendDwnRequest({
          author      : aliceSync.did.uri,
          target      : aliceSync.did.uri,
          messageType : DwnInterface.RecordsWrite,
          rawMessage  : messagesQueryGrantMessage,
          dataStream  : new Blob([ Convert.base64Url(messagesQueryGrantData).toUint8Array() ]),
        });
        expect(sendGrant.reply.status.code).toBe(202);

        // store it as the delegate DID so that it can be fetched during sync
        const processGrant = await testHarness.agent.processDwnRequest({
          author      : delegateDid.did.uri,
          target      : delegateDid.did.uri,
          messageType : DwnInterface.RecordsWrite,
          rawMessage  : messagesQueryGrantMessage,
          dataStream  : new Blob([ Convert.base64Url(messagesQueryGrantData).toUint8Array() ]),
          signAsOwner : true
        });
        expect(processGrant.reply.status.code).toBe(202);

        await testHarness.agent.sync.setIdentityOptions({
          did     : aliceSync.did.uri,
          options : {
            delegateDid : delegateDid.did.uri,
            modules     : [ 'https://module.xyz/foo' ]
          }
        });

        // With the batched diff, sync should succeed without a MessagesRead grant.
        // Small messages are bundled in the diff response.
        await syncEngine.sync('pull');

        // Verify the record was synced to the local DWN.
        const queryResponse = await testHarness.agent.dwn.processRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { module: 'https://module.xyz/foo' } }
        });
        expect(queryResponse.reply.status.code).toBe(200);
        expect(queryResponse.reply.entries!.length).toBeGreaterThanOrEqual(1);
      });

      it('synchronizes records for 1 identity from remote DWN to local DWN', async () => {
        // Write a test record to Alice's remote DWN.
        const writeResponse = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            module     : 'http://free-for-all.xyz',
            modulePath : 'post',
            dataFormat : 'text/plain',
            schema     : randomSchema
          },
          dataStream: new Blob(['Hello, world!'])
        });

        // Get the record ID of the test record.
        const testRecordId = writeResponse.message!.recordId;

        // Confirm the record does NOT exist on Alice's local DWN.
        let queryResponse = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : {
            filter: {
              dataFormat : 'text/plain',
              schema     : randomSchema
            }
          }
        });
        let localDwnQueryReply = queryResponse.reply;
        expect(localDwnQueryReply.status.code).toBe(200); // Query was successfully executed.
        expect(localDwnQueryReply.entries).toHaveLength(0); // Record doesn't exist on local DWN.

        // Register Alice's DID to be synchronized.
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        // Execute Sync to pull all records from Alice's remote DWN to Alice's local DWN.
        await syncEngine.sync('pull');

        // Confirm the record now DOES exist on Alice's local DWN.
        queryResponse = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: testRecordId } }
        });
        localDwnQueryReply = queryResponse.reply;
        expect(localDwnQueryReply.status.code).toBe(200); // Query was successfully executed.
        expect(localDwnQueryReply.entries).toHaveLength(1); // Record does exist on local DWN.


        // Add another record for a subsequent sync.
        const writeResponse2 = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            module     : 'http://free-for-all.xyz',
            modulePath : 'post',
            dataFormat : 'text/plain'
          },
          dataStream: new Blob(['Hello, world 2!'])
        });
        // Get the record ID of the test record.
        const testRecord2Id = writeResponse2.message!.recordId;

        // Confirm the new record does NOT exist on Alice's local DWN.
        queryResponse = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: testRecord2Id } } // New RecordId
        });
        localDwnQueryReply = queryResponse.reply;
        expect(localDwnQueryReply.status.code).toBe(200); // Query was successfully executed.
        expect(localDwnQueryReply.entries).toHaveLength(0); // New Record doesn't exist on local DWN.

        await syncEngine.sync('pull');

        // Confirm the new record DOES exist on Alice's local DWN.
        queryResponse = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: testRecord2Id } } // New RecordId
        });
        localDwnQueryReply = queryResponse.reply;
        expect(localDwnQueryReply.status.code).toBe(200); // Query was successfully executed.
        expect(localDwnQueryReply.entries).toHaveLength(1); // New Record does exist on local DWN.
      });

      it('synchronizes records with data larger than the `encodedData` limit within the `RecordsQuery` response', async () => {
        // larger than the size of data returned in a RecordsQuery
        const LARGE_DATA_SIZE = 1_000 + DwnConstant.maxDataSizeAllowedToBeEncoded;

        // register alice
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        // create a remote record
        const writeResponse = await testHarness.agent.dwn.sendRequest({
          store         : false,
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            module     : 'http://free-for-all.xyz',
            modulePath : 'post',
            dataFormat : 'text/plain'
          },
          dataStream: new Blob(Array(LARGE_DATA_SIZE).fill('a')) //large data
        });

        // check that the record doesn't exist locally
        const { reply: localReply } = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: writeResponse.message!.recordId } }
        });

        expect(localReply.status.code).toBe(200);
        expect(localReply.entries).toHaveLength(0);

        // initiate sync
        await syncEngine.sync('pull');

        // query that the local record exists
        const { reply: localReply2 } = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: writeResponse.message!.recordId } }
        });

        expect(localReply2.status.code).toBe(200);
        expect(localReply2.entries).toHaveLength(1);
        const [ entry ] = localReply2.entries!;
        expect(entry.encodedData).toBeUndefined(); // encodedData is undefined

        // Execute a RecordsRead to verify the data was synced.
        // check for response encodedData if it doesn't exist issue a RecordsRead
        // get individual records without encodedData to check that data exists
        const readResponse = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsRead,
          messageParams : { filter: { recordId: writeResponse.message!.recordId } }
        });
        expect(readResponse.reply.status.code).toBe(200);
        expect(readResponse.reply.entry).toBeDefined();
        expect(readResponse.reply.entry!.data).toBeDefined();
        expect(readResponse.reply.entry!.recordsWrite!.descriptor.dataSize).toBe(LARGE_DATA_SIZE);
      });

      it('synchronizes records for multiple identities from remote DWN to local DWN', async () => {
        // Create a second Identity to author the DWN messages.
        const bob = await testHarness.createIdentity({ name: 'Bob', testDwnUrls });

        // Install free-for-all module on Bob's local and remote DWNs.
        await testHarness.agent.dwn.processRequest({
          author        : bob.did.uri,
          target        : bob.did.uri,
          messageType   : DwnInterface.ModulesConfigure,
          messageParams : { definition: freeForAllModuleDefinition }
        });
        await testHarness.agent.dwn.sendRequest({
          author        : bob.did.uri,
          target        : bob.did.uri,
          messageType   : DwnInterface.ModulesConfigure,
          messageParams : { definition: freeForAllModuleDefinition }
        });

        // Write a test record to Alice's remote DWN.
        let writeResponse = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            module     : 'http://free-for-all.xyz',
            modulePath : 'post',
            dataFormat : 'text/plain'
          },
          dataStream: new Blob(['Hello, Bob!'])
        });

        // Get the record ID of Alice's test record.
        const testRecordIdAlice = writeResponse.message!.recordId;

        // Write a test record to Bob's remote DWN.
        writeResponse = await testHarness.agent.dwn.sendRequest({
          author        : bob.did.uri,
          target        : bob.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            module     : 'http://free-for-all.xyz',
            modulePath : 'post',
            dataFormat : 'text/plain'
          },
          dataStream: new Blob(['Hello, Alice!'])
        });

        // Get the record ID of Bob's test record.
        const testRecordIdBob = writeResponse.message!.recordId;

        // Register Alice's DID to be synchronized.
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        // Register Bob's DID to be synchronized.
        await testHarness.agent.sync.setIdentityOptions({
          did     : bob.did.uri,
          options : { modules: 'all' },
        });

        // Execute Sync to pull all records from Alice's and Bob's remove DWNs to their local DWNs.
        await syncEngine.sync('pull');

        // Confirm the Alice test record exist on Alice's local DWN.
        let queryResponse = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: testRecordIdAlice } }
        });
        let localDwnQueryReply = queryResponse.reply;
        expect(localDwnQueryReply.status.code).toBe(200); // Query was successfully executed.
        expect(localDwnQueryReply.entries).toHaveLength(1); // Record does exist on local DWN.

        // Confirm the Bob test record exist on Bob's local DWN.
        queryResponse = await testHarness.agent.dwn.sendRequest({
          author        : bob.did.uri,
          target        : bob.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: testRecordIdBob } }
        });
        localDwnQueryReply = queryResponse.reply;
        expect(localDwnQueryReply.status.code).toBe(200); // Query was successfully executed.
        expect(localDwnQueryReply.entries).toHaveLength(1); // Record does exist on local DWN.
      });
    });

    describe('push()', () => {
      it('synchronizes records that have been updated', async () => {
        // Write a test record to Alice's local DWN.
        const writeResponse1 = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            module     : 'http://free-for-all.xyz',
            modulePath : 'post',
            dataFormat : 'text/plain',
            schema     : randomSchema
          },
          dataStream: new Blob(['Hello, world!'])
        });

        // Get the record ID of the test record.
        const testRecordId = writeResponse1.message!.recordId;

        // const update the record
        const updateResponse = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            recordId    : testRecordId,
            module      : 'http://free-for-all.xyz',
            modulePath  : 'post',
            dataFormat  : 'text/plain',
            schema      : randomSchema,
            dateCreated : writeResponse1.message!.descriptor.dateCreated
          },
          dataStream: new Blob(['Hello, world updated!'])
        });
        expect(updateResponse.reply.status.code).toBe(202);
        expect(updateResponse.message!.recordId).toBe(testRecordId);

        const updateMessageCid = updateResponse.messageCid;

        // Confirm the record does NOT exist on Alice's remote DWN.
        let queryResponse = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : {
            filter: {
              dataFormat : 'text/plain',
              schema     : randomSchema
            }
          }
        });
        let remoteDwnQueryReply = queryResponse.reply;
        expect(remoteDwnQueryReply.status.code).toBe(200); // Query was successfully executed.
        expect(remoteDwnQueryReply.entries).toHaveLength(0); // Record doesn't exist on local DWN.

        // Register Alice's DID to be synchronized.
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        // Execute Sync to pull all records from Alice's remote DWN to Alice's local DWN.
        await syncEngine.sync('push');

        // Confirm the record now DOES exist on Alice's local DWN.
        queryResponse = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: testRecordId } }
        });
        remoteDwnQueryReply = queryResponse.reply;
        expect(remoteDwnQueryReply.status.code).toBe(200); // Query was successfully executed.
        expect(remoteDwnQueryReply.entries).toHaveLength(1); // Record does exist on local DWN.

        // remove `initialWrite` from the response to generate an accurate messageCid
        const { initialWrite, ...rawMessage } = remoteDwnQueryReply.entries![0];
        const queriedMessageCid = await Message.getCid(rawMessage);
        expect(queriedMessageCid).toBe(updateMessageCid);
      });

      it('takes no action if no identities are registered', async () => {
        const didResolveSpy = sinon.spy(testHarness.agent.did, 'resolve');
        const processRequestSpy = sinon.spy(testHarness.agent.dwn, 'processRequest');

        await syncEngine.sync('push');

        // Verify DID resolution and DWN requests did not occur.
        expect(didResolveSpy.notCalled).toBe(true);
        expect(processRequestSpy.notCalled).toBe(true);

        didResolveSpy.restore();
        processRequestSpy.restore();
      });

      it('should reject delegated scoped registration when the permission grant is missing during push setup', async () => {
        // create new identity to not conflict the previous tests's remote records
        const aliceSync = await testHarness.createIdentity({ name: 'Alice', testDwnUrls });

        const delegateDid = await testHarness.agent.identity.create({
          store     : true,
          didMethod : 'jwk',
          metadata  : { name: 'Alice Delegate', connectedDid: aliceSync.did.uri }
        });

        await expect(testHarness.agent.sync.setIdentityOptions({
          did     : aliceSync.did.uri,
          options : {
            delegateDid : delegateDid.did.uri,
            modules     : [ 'https://module.xyz/foo' ]
          }
        })).rejects.toThrow('lacks Messages.Read grants for closure modules: https://module.xyz/foo');
      });

      it('pushes a missing delegate grant dependency before a scoped local record', async () => {
        const aliceSync = await testHarness.createIdentity({ name: 'Alice', testDwnUrls });

        const moduleFoo: ModuleDefinition = {
          published : true,
          module    : 'https://module.xyz/foo',
          types     : {
            foo: {
              schema      : 'https://schemas.xyz/foo',
              dataFormats : ['text/plain', 'application/json']
            }
          },
          structure: {
            foo: {}
          }
        };

        // install a module on the local node for aliceSync
        const modulesFoo = await testHarness.agent.processDwnRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.ModulesConfigure,
          messageParams : {
            definition: moduleFoo
          }
        });
        expect(modulesFoo.reply.status.code).toBe(202);

        // create a record locally
        const record1 = await testHarness.agent.processDwnRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            module     : 'https://module.xyz/foo',
            modulePath : 'foo',
            schema     : 'https://schemas.xyz/foo',
            dataFormat : 'text/plain',
          },
          dataStream: new Blob(['Hello, world!'])
        });
        expect(record1.reply.status.code).toBe(202);

        const delegateDid = await testHarness.agent.identity.create({
          store     : true,
          didMethod : 'jwk',
          metadata  : { name: 'Alice Delegate', connectedDid: aliceSync.did.uri }
        });

        // write a MessagesQuery permission grant — store locally only (NOT on remote)
        const messagesQueryGrant = await testHarness.agent.permissions.createGrant({
          store       : true,
          author      : aliceSync.did.uri,
          grantedTo   : delegateDid.did.uri,
          dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
          scope       : {
            interface : DwnInterfaceName.Messages,
            method    : DwnMethodName.Read,
            module    : 'https://module.xyz/foo'
          }
        });

        const { encodedData: messagesQueryGrantData, ...messagesQueryGrantMessage } = messagesQueryGrant.message;
        const processGrant = await testHarness.agent.processDwnRequest({
          author      : delegateDid.did.uri,
          target      : delegateDid.did.uri,
          messageType : DwnInterface.RecordsWrite,
          rawMessage  : messagesQueryGrantMessage,
          dataStream  : new Blob([ Convert.base64Url(messagesQueryGrantData).toUint8Array() ]),
          signAsOwner : true
        });
        expect(processGrant.reply.status.code).toBe(202);

        await testHarness.agent.sync.setIdentityOptions({
          did     : aliceSync.did.uri,
          options : {
            delegateDid : delegateDid.did.uri,
            modules     : [ 'https://module.xyz/foo' ]
          }
        });

        await syncEngine.sync('push');

        const grantQuery = await testHarness.agent.dwn.sendRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: messagesQueryGrant.message.recordId } },
        });
        expect(grantQuery.reply.status.code).toBe(200);
        expect(grantQuery.reply.entries).toHaveLength(1);

        const recordQuery = await testHarness.agent.dwn.sendRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: record1.message!.recordId } },
        });
        expect(recordQuery.reply.status.code).toBe(200);
        expect(recordQuery.reply.entries).toHaveLength(1);
      });

      it('synchronizes records for 1 identity from local DWN to remote DWN', async () => {
        // Write a record that we can use for this test.
        const writeResponse = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            module     : 'http://free-for-all.xyz',
            modulePath : 'post',
            dataFormat : 'text/plain'
          },
          dataStream: new Blob(['Hello, world!'])
        });

        // Get the record ID of the test record.
        const testRecordId = writeResponse.message!.recordId;

        // Confirm the record does NOT exist on Alice's remote DWN.
        let queryResponse = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: testRecordId } }
        });
        let remoteDwnQueryReply = queryResponse.reply;
        expect(remoteDwnQueryReply.status.code).toBe(200); // Query was successfully executed.
        expect(remoteDwnQueryReply.entries).toHaveLength(0); // Record doesn't exist on remote DWN.

        // Register Alice's DID to be synchronized.
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        // Execute Sync to push all records from Alice's local DWN to Alice's remote DWN.
        await syncEngine.sync('push');

        // Confirm the record now DOES exist on Alice's remote DWN.
        queryResponse = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: testRecordId } }
        });
        remoteDwnQueryReply = queryResponse.reply;
        expect(remoteDwnQueryReply.status.code).toBe(200); // Query was successfully executed.
        expect(remoteDwnQueryReply.entries).toHaveLength(1); // Record does exist on remote DWN.

        // Add another record for a subsequent sync.
        const writeResponse2 = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            module     : 'http://free-for-all.xyz',
            modulePath : 'post',
            dataFormat : 'text/plain'
          },
          dataStream: new Blob(['Hello, world 2!'])
        });
        // Get the record ID of the test record.
        const testRecord2Id = writeResponse2.message!.recordId;

        // Confirm the new record does NOT exist on Alice's remote DWN.
        queryResponse = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: testRecord2Id } } // New RecordId
        });
        remoteDwnQueryReply = queryResponse.reply;
        expect(remoteDwnQueryReply.status.code).toBe(200); // Query was successfully executed.
        expect(remoteDwnQueryReply.entries).toHaveLength(0); // New Record doesn't exist on local DWN.

        await syncEngine.sync('push');

        // Confirm the new record DOES exist on Alice's local DWN.
        queryResponse = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: testRecord2Id } } // New RecordId
        });
        remoteDwnQueryReply = queryResponse.reply;
        expect(remoteDwnQueryReply.status.code).toBe(200); // Query was successfully executed.
        expect(remoteDwnQueryReply.entries).toHaveLength(1); // New Record does exist on local DWN.
      });

      it('synchronizes records with data larger than the `encodedData` limit within the `RecordsQuery` response', async () => {
        // larger than the size of data returned in a RecordsQuery
        const LARGE_DATA_SIZE = DwnConstant.maxDataSizeAllowedToBeEncoded + 1_000;

        //register alice
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        // create a local record
        const record = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            module     : 'http://free-for-all.xyz',
            modulePath : 'post',
            dataFormat : 'text/plain'
          },
          dataStream: new Blob(Array(LARGE_DATA_SIZE).fill('a')) //large data
        });

        // check that record doesn't exist remotely
        const { reply: remoteReply } = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: record.message!.recordId } }
        });

        expect(remoteReply.status.code).toBe(200);
        expect(remoteReply.entries).toHaveLength(0);

        // initiate sync
        await syncEngine.sync('push');

        // query for remote REcords
        const { reply: remoteReply2 } = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: record.message!.recordId } }
        });

        expect(remoteReply2.status.code).toBe(200);
        expect(remoteReply2.entries).toHaveLength(1);
        const entry = remoteReply2.entries![0];
        expect(entry.encodedData).toBeUndefined();
        // check for response encodedData if it doesn't exist issue a RecordsRead
        const recordId = entry.recordId;
        // get individual records without encodedData to check that data exists
        const readRecord = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsRead,
          messageParams : { filter: { recordId } }
        });
        const reply = readRecord.reply;
        expect(reply.status.code).toBe(200);
        expect(reply.entry).toBeDefined();
        expect(reply.entry!.data).toBeDefined();
      });

      it('synchronizes records for multiple identities from local DWN to remote DWN', async () => {
        // Create a second Identity to author the DWN messages.
        const bob = await testHarness.createIdentity({ name: 'Bob', testDwnUrls });

        // Install free-for-all module on Bob's local DWN.
        await testHarness.agent.dwn.processRequest({
          author        : bob.did.uri,
          target        : bob.did.uri,
          messageType   : DwnInterface.ModulesConfigure,
          messageParams : { definition: freeForAllModuleDefinition }
        });

        // Write a test record to Alice's local DWN.
        let writeResponse = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            module     : 'http://free-for-all.xyz',
            modulePath : 'post',
            dataFormat : 'text/plain'
          },
          dataStream: new Blob(['Hello, Bob!'])
        });

        // Get the record ID of Alice's test record.
        const testRecordIdAlice = writeResponse.message!.recordId;

        // Write a test record to Bob's local DWN.
        writeResponse = await testHarness.agent.dwn.processRequest({
          author        : bob.did.uri,
          target        : bob.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            module     : 'http://free-for-all.xyz',
            modulePath : 'post',
            dataFormat : 'text/plain'
          },
          dataStream: new Blob(['Hello, Alice!'])
        });

        // Get the record ID of Bob's test record.
        const testRecordIdBob = writeResponse.message!.recordId;

        // Register Alice's DID to be synchronized.
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        // Register Bob's DID to be synchronized.
        await testHarness.agent.sync.setIdentityOptions({
          did     : bob.did.uri,
          options : { modules: 'all' },
        });

        // Execute Sync to push all records from Alice's and Bob's local DWNs to their remote DWNs.
        await syncEngine.sync('push');

        // Confirm the Alice test record exist on Alice's remote DWN.
        let queryResponse = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: testRecordIdAlice } }
        });
        let remoteDwnQueryReply = queryResponse.reply;
        expect(remoteDwnQueryReply.status.code).toBe(200); // Query was successfully executed.
        expect(remoteDwnQueryReply.entries).toHaveLength(1); // Record does exist on remote DWN.

        // Confirm the Bob test record exist on Bob's remote DWN.
        queryResponse = await testHarness.agent.dwn.sendRequest({
          author        : bob.did.uri,
          target        : bob.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: testRecordIdBob } }
        });
        remoteDwnQueryReply = queryResponse.reply;
        expect(remoteDwnQueryReply.status.code).toBe(200); // Query was successfully executed.
        expect(remoteDwnQueryReply.entries).toHaveLength(1); // Record does exist on remote DWN.
      });
    });

    describe('sync enhancements', () => {
      it('syncs RecordsDelete messages from remote to local', async () => {
        // Scenario: Alice writes a record to her remote DWN, syncs it locally,
        //           then deletes it on the remote, and syncs again.
        //           The delete should propagate to the local DWN.

        // Register Alice's DID for sync.
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        // Write a record to Alice's remote DWN.
        const writeResponse = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            module     : 'http://free-for-all.xyz',
            modulePath : 'post',
            dataFormat : 'text/plain',
            schema     : randomSchema
          },
          dataStream: new Blob(['Record to be deleted'])
        });
        expect(writeResponse.reply.status.code).toBe(202);
        const testRecordId = writeResponse.message!.recordId;

        // Pull the record to Alice's local DWN.
        await syncEngine.sync('pull');

        // Confirm the record exists on Alice's local DWN.
        let queryResponse = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: testRecordId } }
        });
        expect(queryResponse.reply.status.code).toBe(200);
        expect(queryResponse.reply.entries).toHaveLength(1);

        // Delete the record on Alice's remote DWN.
        const deleteResponse = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsDelete,
          messageParams : { recordId: testRecordId }
        });
        expect(deleteResponse.reply.status.code).toBe(202);

        // Pull again to sync the delete.
        await syncEngine.sync('pull');

        // Confirm the record no longer exists on Alice's local DWN.
        queryResponse = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: testRecordId } }
        });
        expect(queryResponse.reply.status.code).toBe(200);
        expect(queryResponse.reply.entries).toHaveLength(0);
      });

      it('syncs RecordsDelete messages from local to remote', async () => {
        // Scenario: Alice writes a record locally, pushes it to remote,
        //           then deletes locally, and pushes again.

        // Register Alice's DID for sync.
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        // Write a record to Alice's local DWN.
        const writeResponse = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            module     : 'http://free-for-all.xyz',
            modulePath : 'post',
            dataFormat : 'text/plain',
            schema     : randomSchema
          },
          dataStream: new Blob(['Record to be deleted'])
        });
        expect(writeResponse.reply.status.code).toBe(202);
        const testRecordId = writeResponse.message!.recordId;

        // Push to remote.
        await syncEngine.sync('push');

        // Confirm record exists on remote.
        let remoteQuery = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: testRecordId } }
        });
        expect(remoteQuery.reply.status.code).toBe(200);
        expect(remoteQuery.reply.entries).toHaveLength(1);

        // Delete the record locally.
        const deleteResponse = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsDelete,
          messageParams : { recordId: testRecordId }
        });
        expect(deleteResponse.reply.status.code).toBe(202);

        // Push again to sync the delete.
        await syncEngine.sync('push');

        // Confirm record no longer exists on remote.
        remoteQuery = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: testRecordId } }
        });
        expect(remoteQuery.reply.status.code).toBe(200);
        expect(remoteQuery.reply.entries).toHaveLength(0);
      });

      it('is idempotent — running sync twice after convergence is a no-op', async () => {
        // Scenario: Alice writes a record locally, syncs once to converge,
        //           then syncs again.  The second sync should short-circuit
        //           at the root comparison and make no additional MessagesRead requests.

        // Register Alice's DID for sync.
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        // Write a record locally.
        const writeResponse = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            module     : 'http://free-for-all.xyz',
            modulePath : 'post',
            dataFormat : 'text/plain',
            schema     : randomSchema
          },
          dataStream: new Blob(['Idempotent sync test'])
        });
        expect(writeResponse.reply.status.code).toBe(202);

        // First sync to push the record to remote and converge.
        await syncEngine.sync();

        // Confirm the record exists on both local and remote.
        const localQuery = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: writeResponse.message!.recordId } }
        });
        expect(localQuery.reply.entries).toHaveLength(1);

        const remoteQuery = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: writeResponse.message!.recordId } }
        });
        expect(remoteQuery.reply.entries).toHaveLength(1);

        // Spy on sendDwnRequest to count RPC calls during the second sync.
        const sendDwnRequestSpy = sinon.spy(testHarness.agent.rpc, 'sendDwnRequest');

        // Second sync — feeds are already converged, so it should only issue
        // lightweight fingerprint probes and avoid body replay.
        await syncEngine.sync();

        const rpcMessages = sendDwnRequestSpy.args.map(call => call[0]?.message as any);
        const messagesReadCalls = rpcMessages.filter(message =>
          message?.descriptor?.interface === DwnInterfaceName.Messages &&
          message?.descriptor?.method === DwnMethodName.Read
        );
        const messagesQueryCalls = rpcMessages.filter(message =>
          message?.descriptor?.interface === DwnInterfaceName.Messages &&
          message?.descriptor?.method === DwnMethodName.Query
        );
        const uncursoredBodyFeedQueries = messagesQueryCalls.filter(message =>
          message?.descriptor?.cidsOnly !== true &&
          message?.descriptor?.cursor === undefined
        );

        expect(messagesReadCalls).toHaveLength(0);
        expect(uncursoredBodyFeedQueries).toHaveLength(0);

        sendDwnRequestSpy.restore();
      });

      it('resolves conflicts when both sides update the same record', async () => {
        // Scenario: Alice creates a record and syncs it to both DWNs.
        //           Then she updates it locally AND remotely with different data.
        //           After sync, both sides should converge to the same state.
        //           DWN conflict resolution uses the latest messageTimestamp.

        // Register Alice's DID for sync.
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        // Write a record locally.
        const writeResponse = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            module     : 'http://free-for-all.xyz',
            modulePath : 'post',
            dataFormat : 'text/plain',
            schema     : randomSchema
          },
          dataStream: new Blob(['Original data'])
        });
        expect(writeResponse.reply.status.code).toBe(202);
        const testRecordId = writeResponse.message!.recordId;
        const dateCreated = writeResponse.message!.descriptor.dateCreated;

        // Sync to push the record to remote.
        await syncEngine.sync();

        // Confirm it exists on both sides.
        let localQuery = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: testRecordId } }
        });
        expect(localQuery.reply.entries).toHaveLength(1);

        let remoteQuery = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: testRecordId } }
        });
        expect(remoteQuery.reply.entries).toHaveLength(1);

        // Update on the remote with an earlier timestamp.
        const remoteUpdate = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            recordId    : testRecordId,
            module      : 'http://free-for-all.xyz',
            modulePath  : 'post',
            dataFormat  : 'text/plain',
            schema      : randomSchema,
            dateCreated : dateCreated,
          },
          dataStream: new Blob(['Remote update'])
        });
        expect(remoteUpdate.reply.status.code).toBe(202);

        // Update on the local with a later timestamp (by using Time offset).
        const localUpdate = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            recordId    : testRecordId,
            module      : 'http://free-for-all.xyz',
            modulePath  : 'post',
            dataFormat  : 'text/plain',
            schema      : randomSchema,
            dateCreated : dateCreated,
          },
          dataStream: new Blob(['Local update — later'])
        });
        expect(localUpdate.reply.status.code).toBe(202);
        const localUpdateCid = localUpdate.messageCid;

        // Sync both directions.
        await syncEngine.sync();

        // After sync, both sides should have the same record version.
        // The winner is whichever has the later messageTimestamp. Since the
        // local update happened after the remote update chronologically,
        // the local update should win on both sides.
        localQuery = await testHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: testRecordId } }
        });
        expect(localQuery.reply.entries).toHaveLength(1);

        remoteQuery = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : { filter: { recordId: testRecordId } }
        });
        expect(remoteQuery.reply.entries).toHaveLength(1);

        // Both should resolve to the same message CID.
        const { initialWrite: _localIW, ...localRawMessage } = localQuery.reply.entries![0];
        const { initialWrite: _remoteIW, ...remoteRawMessage } = remoteQuery.reply.entries![0];
        const localCid = await Message.getCid(localRawMessage);
        const remoteCid = await Message.getCid(remoteRawMessage);

        // Both sides should agree on the winning message.
        expect(localCid).toBe(remoteCid);

        // The local update should be the winner (later timestamp).
        expect(localCid).toBe(localUpdateCid);
      });
    });


    describe('startSync()', () => {
      it('runs the durable feed settle check at each interval', async () => {
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        // Live link initialization is not under test — resolve no targets.
        const getSyncTargetsStub = sinon.stub(SyncEngineLevel.prototype as any, 'getSyncTargets');
        getSyncTargetsStub.resolves([]);
        const settleStub = sinon.stub((testHarness.agent.sync as any)._runCoordinator, 'settle').resolves();

        const clock = sinon.useFakeTimers({
          shouldClearNativeTimers : true,
          toFake                  : ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
        });

        await testHarness.agent.sync.startSync({ interval: '1s' });

        await clock.tickAsync(2_800); // just under 3 intervals
        const settleCalls = settleStub.callCount;
        await testHarness.agent.sync.stopSync();
        settleStub.restore();
        getSyncTargetsStub.restore();
        clock.restore();

        // Startup establishes its baseline through link initialization; the
        // periodic coordinator runs once at each elapsed interval.
        expect(settleCalls).toBe(2);
      });

      it.each([
        {
          label                : 'a transient DID outage',
          cause                : { info: { errorCause: DidResolutionErrorCause.NetworkUnavailable } },
          expectedConnectivity : 'offline',
          shouldReport         : false,
        },
        {
          label                : 'an unexpected discovery failure',
          cause                : new Error('invalid local signature'),
          expectedConnectivity : 'online',
          shouldReport         : true,
        },
      ])('recovers startup after $label on the existing settle cadence', async ({ cause, expectedConnectivity, shouldReport }) => {
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        const initStub = sinon.stub(SyncEngineLevel.prototype as any, 'initializeLinkTarget');
        initStub.resolves({ status: 'active', durableLinkIdentityKey: 'key' });
        const settleStub = sinon.stub((testHarness.agent.sync as any)._runCoordinator, 'settle').resolves();

        // Failed startup planning must leave the normal recovery timer armed.
        const recoveredTarget = { did: alice.did.uri } as never;
        const getSyncTargetsStub = sinon.stub(SyncEngineLevel.prototype as any, 'getSyncTargets');
        const failure = new Error('endpoint discovery unavailable', { cause });
        getSyncTargetsStub.onFirstCall().rejects(failure);
        getSyncTargetsStub.resolves([recoveredTarget]);
        const report = sinon.stub(console, 'error');
        const syncEngine = testHarness.agent.sync as SyncEngineLevel;
        syncEngine['_connectivityManager'].recordSuccess();

        const clock = sinon.useFakeTimers({
          shouldClearNativeTimers : true,
          toFake                  : ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
        });

        await testHarness.agent.sync.startSync({ interval: '1s' });

        const settleCallsAfterStart = settleStub.callCount;
        const initCallsAfterStart = initStub.callCount;
        const connectivityAfterStart = syncEngine.connectivityState;
        await clock.tickAsync(1_000);
        const settleCallsAfterInterval = settleStub.callCount;
        await testHarness.agent.sync.stopSync();
        settleStub.restore();
        initStub.restore();
        getSyncTargetsStub.restore();
        report.restore();
        clock.restore();

        expect(connectivityAfterStart).toBe(expectedConnectivity);
        expect(report.args).toEqual(shouldReport ? [[
          'SyncEngineLevel: Live-sync startup planning failed; the settle check retries link initialization', failure,
        ]] : []);
        // Startup planning failed before a baseline could run, and the
        // periodic settle coordinator still fired afterwards.
        expect(settleCallsAfterStart).toBe(0);
        expect(settleCallsAfterInterval).toBe(1);

        // Startup planning failed before reaching link initialization; the
        // settle pass re-initialized the orphaned target.
        expect(initCallsAfterStart).toBe(0);
        expect(initStub.calledOnce).toBe(true);
        expect(initStub.firstCall.args[0]).toBe(recoveredTarget);
      });

      it('does not start a settle pass while startup initialization is still open', async () => {
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        const settleStub = sinon.stub((testHarness.agent.sync as any)._runCoordinator, 'settle').resolves();
        let releaseInit!: () => void;
        const initGate = new Promise<void>((resolve) => { releaseInit = resolve; });
        const initStub = sinon.stub(SyncEngineLevel.prototype as any, 'initializeLinkTarget');
        initStub.callsFake(async () => {
          await initGate;
          return { status: 'active', durableLinkIdentityKey: 'key' };
        });
        const getSyncTargetsStub = sinon.stub(SyncEngineLevel.prototype as any, 'getSyncTargets');
        getSyncTargetsStub.resolves([{} as never]);

        const clock = sinon.useFakeTimers({
          shouldClearNativeTimers : true,
          toFake                  : ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
        });

        // Subscription opening outlives several intervals (a 15s cadence is
        // shorter than the WebSocket response timeout): no settle pass may
        // start a second reconciliation wave while startup is in flight.
        const starting = testHarness.agent.sync.startSync({ interval: '1s' });
        await clock.tickAsync(2_400);
        const settleCallsDuringInitialization = settleStub.callCount;

        releaseInit();
        await starting;
        await clock.tickAsync(1_000);
        const settleCallsAfterInitialization = settleStub.callCount;
        await testHarness.agent.sync.stopSync();
        settleStub.restore();
        initStub.restore();
        getSyncTargetsStub.restore();
        clock.restore();

        // The settle check begins only after initialization finished.
        expect(settleCallsDuringInitialization).toBe(0);
        expect(settleCallsAfterInitialization).toBe(1);
      });

      it('skips settle checks while sync work is already in progress', async () => {
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        const clock = sinon.useFakeTimers({
          shouldClearNativeTimers : true,
          toFake                  : ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
        });

        let resolveSettle!: () => void;
        const settle = new Promise<void>((resolve) => {
          resolveSettle = resolve;
        });

        const getSyncTargetsStub = sinon.stub(SyncEngineLevel.prototype as any, 'getSyncTargets');
        getSyncTargetsStub.resolves([]);
        const settleStub = sinon.stub((testHarness.agent.sync as any)._runCoordinator, 'settle').returns(settle);

        const startPromise = testHarness.agent.sync.startSync({ interval: '1s' });

        await clock.tickAsync(0);
        await startPromise;

        await clock.tickAsync(1_000); // the first settle check starts and stays pending
        const callsAfterFirstInterval = settleStub.callCount;

        await clock.tickAsync(2_000); // further intervals fire while it holds the lock
        const callsWhileBusy = settleStub.callCount;

        resolveSettle();
        await clock.tickAsync(0);
        const callsAfterCompletion = settleStub.callCount;
        await testHarness.agent.sync.stopSync();
        settleStub.restore();
        getSyncTargetsStub.restore();
        clock.restore();

        expect(callsAfterFirstInterval).toBe(1);
        expect(callsWhileBusy).toBe(1);
        // Completing the settle check does not retroactively run skipped intervals.
        expect(callsAfterCompletion).toBe(1);
      });

      it('should replace the settle-check interval when startSync is called again', async () => {
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        const getSyncTargetsStub = sinon.stub(SyncEngineLevel.prototype as any, 'getSyncTargets');
        getSyncTargetsStub.resolves([]);
        const settleStub = sinon.stub((testHarness.agent.sync as any)._runCoordinator, 'settle').resolves();

        const clock = sinon.useFakeTimers({
          shouldClearNativeTimers : true,
          toFake                  : ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
        });

        await testHarness.agent.sync.startSync({ interval: '2s' });

        const callsAfterFirstStart = settleStub.callCount;

        await clock.tickAsync(4_001); // two settle intervals
        const callsAtFirstCadence = settleStub.callCount;

        await testHarness.agent.sync.startSync({ interval: '1s' });
        const callsAfterRestart = settleStub.callCount;

        await clock.tickAsync(2_001); // two intervals at the new cadence
        const callsAtReplacementCadence = settleStub.callCount;

        // only the 1s timer remains: one more tick, not a stale 2s one
        await clock.tickAsync(1_000);
        const callsAfterFinalInterval = settleStub.callCount;

        await testHarness.agent.sync.stopSync();
        settleStub.restore();
        getSyncTargetsStub.restore();
        clock.restore();

        expect(callsAfterFirstStart).toBe(0);
        expect(callsAtFirstCadence).toBe(2);
        expect(callsAfterRestart).toBe(2);
        expect(callsAtReplacementCadence).toBe(4);
        expect(callsAfterFinalInterval).toBe(5);
      });

      it('should log settle check errors, but continue at the next interval', async () => {
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        const clock = sinon.useFakeTimers({
          shouldClearNativeTimers : true,
          toFake                  : ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
        });
        const settleStub = sinon.stub((testHarness.agent.sync as any)._runCoordinator, 'settle');
        settleStub.resolves();
        const unexpected = new Error('local store failed', { cause: new Error('disk unavailable') });
        settleStub.onSecondCall().rejects(unexpected);

        const getSyncTargetsStub = sinon.stub(SyncEngineLevel.prototype as any, 'getSyncTargets');
        getSyncTargetsStub.resolves([]);

        // spy on console.error to check if the error message is logged
        const consoleErrorSpy = sinon.stub(console, 'error').resolves();

        await testHarness.agent.sync.startSync({ interval: '1s' });

        // three intervals
        await clock.tickAsync(3_201);
        const settleCalls = settleStub.callCount;
        const planCalls = getSyncTargetsStub.callCount;

        await testHarness.agent.sync.stopSync();
        settleStub.restore();
        getSyncTargetsStub.restore();
        consoleErrorSpy.restore();
        clock.restore();

        expect(settleCalls).toBe(3);
        expect(planCalls).toBe(4); // startup and orphan planning after every settle, including the failed one
        expect(consoleErrorSpy.calledOnceWithExactly('SyncEngineLevel: Error during durable feed settle check', unexpected)).toBe(true);
      });

      it('returns the owned link from re-initialization without reopening subscriptions', async () => {
        const link = {
          authorization      : { kind: 'owner' },
          authorizationEpoch : 'owner-epoch',
          connectivity       : 'online',
          projectionId       : 'projection-id',
          pull               : {},
          push               : {},
          remoteEndpoint     : 'https://dwn.example.com',
          scope              : { kind: 'full' },
          status             : 'live',
          tenantDid          : alice.did.uri,
        } as any;

        syncEngine['_runtime'] = new SyncRuntime(true);
        const controller = (syncEngine as any).activateLink('owned-link-key', link);
        expect(controller.isActive).toBe(true);

        sinon.stub(syncEngine as any, 'getOrCreateReplicationLink').resolves({ ...link });
        sinon.stub(syncEngine as any, 'getReplicationLinkKey').returns('owned-link-key');
        const openSubscriptions = sinon.stub(syncEngine as any, 'openLinkSubscriptions');

        const result = await (syncEngine as any).initializeLinkTarget({
          authorization      : { kind: 'owner' },
          authorizationEpoch : 'owner-epoch',
          did                : alice.did.uri,
          dwnUrl             : 'https://dwn.example.com',
          projectionId       : 'projection-id',
          scope              : { kind: 'full' },
        });

        // An ACTIVE controller means live/repair/pause ownership already
        // exists: the settle-pass re-init returns its current state instead
        // of clobbering the owned link.
        expect(result.status).toBe('active');
        expect(openSubscriptions.notCalled).toBe(true);
        expect((syncEngine as any).getLinkController('owned-link-key')).toBe(controller);

        (syncEngine as any).removeLinkController('owned-link-key', controller);
      });

      it('retries link initialization when the remote tenant is not registered yet, then succeeds', async () => {
        syncEngine['_runtime'] = new SyncRuntime(true);
        const target = {
          did    : alice.did.uri,
          dwnUrl : 'https://dwn.example.com',
          scope  : { kind: 'full' },
        } as any;

        // A newly created identity's remote DWN 401s MessagesSubscribe with
        // 'Not a registered tenant' until tenant registration lands. The first
        // attempt fails with that transient error; the backoff ladder
        // re-attempts and the second attempt succeeds.
        const initStub = sinon.stub(syncEngine as any, 'initializeLinkTarget');
        initStub.onFirstCall().rejects(
          new Error(`SyncEngineLevel: MessagesSubscribe failed for ${alice.did.uri} -> https://dwn.example.com: 401 Not a registered tenant.`),
        );
        initStub.onSecondCall().resolves({ status: 'active', durableLinkIdentityKey: 'key' });

        const clock = sinon.useFakeTimers({
          shouldClearNativeTimers : true,
          toFake                  : ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
        });
        const pending = (syncEngine as any).initializeLinkTargetWithRetry(target);
        await clock.tickAsync(2_000); // advance the first backoff step
        const result = await pending;
        clock.restore();

        expect(initStub.callCount).toBe(2);
        expect(result.status).toBe('active');
      });

      it('does not retry link initialization on a non-transient failure', async () => {
        syncEngine['_runtime'] = new SyncRuntime(true);
        const target = {
          did    : alice.did.uri,
          dwnUrl : 'https://dwn.example.com',
          scope  : { kind: 'full' },
        } as any;

        // Only the transient 401s (DID propagation / tenant registration) are
        // retried; every other failure rejects immediately for the caller to
        // absorb, so the ladder is not broadened into a blanket retry.
        const initStub = sinon.stub(syncEngine as any, 'initializeLinkTarget');
        initStub.rejects(new Error('SyncEngineLevel: MessagesSubscribe failed for x -> y: 500 boom'));

        await expect((syncEngine as any).initializeLinkTargetWithRetry(target)).rejects.toThrow('500 boom');
        expect(initStub.callCount).toBe(1);
      });

      it('clamps a sub-second settle-check interval to the one-second floor', async () => {
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        const getSyncTargetsStub = sinon.stub(SyncEngineLevel.prototype as any, 'getSyncTargets');
        getSyncTargetsStub.resolves([]);
        const settleStub = sinon.stub((testHarness.agent.sync as any)._runCoordinator, 'settle').resolves();

        const clock = sinon.useFakeTimers({
          shouldClearNativeTimers : true,
          toFake                  : ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
        });

        // '0s' parses to 0ms, which would tick every macrotask — the engine
        // clamps the settle-check cadence to the one-second floor instead.
        await testHarness.agent.sync.startSync({ interval: '0s' });

        await clock.tickAsync(999);
        const callsBeforeFloor = settleStub.callCount;

        await clock.tickAsync(1);
        const callsAtFloor = settleStub.callCount;
        await testHarness.agent.sync.stopSync();
        settleStub.restore();
        getSyncTargetsStub.restore();
        clock.restore();

        expect(callsBeforeFloor).toBe(0);
        expect(callsAtFloor).toBe(1);
      });
    });

    describe('stopSync()', () => {
      it('stops the sync interval', async () => {
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        const clock = sinon.useFakeTimers({
          shouldClearNativeTimers : true,
          toFake                  : ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
        });

        const getSyncTargetsStub = sinon.stub(SyncEngineLevel.prototype as any, 'getSyncTargets');
        getSyncTargetsStub.resolves([]);
        const settleStub = sinon.stub((testHarness.agent.sync as any)._runCoordinator, 'settle').resolves();

        await testHarness.agent.sync.startSync({ interval: '1s' });

        await clock.tickAsync(2_100); // two settle intervals
        const callsBeforeStop = settleStub.callCount;

        await testHarness.agent.sync.stopSync();

        await clock.tickAsync(2_000); // 2 intervals
        const callsAfterStop = settleStub.callCount;

        settleStub.restore();
        getSyncTargetsStub.restore();
        clock.restore();

        expect(callsBeforeStop).toBe(2);
        expect(callsAfterStop).toBe(2);
      });

      it('waits for the current sync to complete before stopping', async () => {
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        const clock = sinon.useFakeTimers({
          shouldClearNativeTimers : true,
          toFake                  : ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
        });

        const getSyncTargetsStub = sinon.stub(SyncEngineLevel.prototype as any, 'getSyncTargets');
        getSyncTargetsStub.resolves([]);
        let releaseSettle!: () => void;
        const settle = new Promise<void>((resolve) => { releaseSettle = resolve; });
        const settleStub = sinon.stub((testHarness.agent.sync as any)._runCoordinator, 'settle').returns(settle);

        await testHarness.agent.sync.startSync({ interval: '1s' });
        await clock.tickAsync(1_000);

        let stopped = false;
        const stopPromise = testHarness.agent.sync.stopSync().then((): void => { stopped = true; });
        await clock.tickAsync(1);
        const stoppedWhileSettlePending = stopped;

        releaseSettle();
        await clock.tickAsync(0);
        await stopPromise;
        const callsAtStop = settleStub.callCount;

        // wait for future intervals
        await clock.tickAsync(2_000);
        const callsAfterStop = settleStub.callCount;

        settleStub.restore();
        getSyncTargetsStub.restore();
        clock.restore();

        expect(stoppedWhileSettlePending).toBe(false);
        expect(callsAtStop).toBe(1);
        expect(callsAfterStop).toBe(1);
      });

      it('throws if ongoing sync does not complete within 2 seconds', async () => {
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        const clock = sinon.useFakeTimers({
          shouldClearNativeTimers : true,
          toFake                  : ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
        });

        const getSyncTargetsStub = sinon.stub(SyncEngineLevel.prototype as any, 'getSyncTargets');
        getSyncTargetsStub.resolves([]);
        let releaseSettle!: () => void;
        const settle = new Promise<void>((resolve) => { releaseSettle = resolve; });
        const settleStub = sinon.stub((testHarness.agent.sync as any)._runCoordinator, 'settle').returns(settle);

        await testHarness.agent.sync.startSync({ interval: '1s' });
        await clock.tickAsync(1_000);
        const stopPromise = testHarness.agent.sync.stopSync();
        let stopError: unknown;
        const observedStop = stopPromise.catch((error: unknown): void => { stopError = error; });
        await clock.tickAsync(2_000);
        await observedStop;

        releaseSettle();
        await clock.tickAsync(0);
        await testHarness.agent.sync.stopSync(3_000);

        settleStub.restore();
        getSyncTargetsStub.restore();
        clock.restore();

        expect((stopError as Error).message).toBe(
          'SyncEngineLevel: Existing sync operation did not complete within 2000 milliseconds.'
        );
      });

      it('only waits for the ongoing sync for the given timeout before failing', async () => {
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        const clock = sinon.useFakeTimers({
          shouldClearNativeTimers : true,
          toFake                  : ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
        });

        const getSyncTargetsStub = sinon.stub(SyncEngineLevel.prototype as any, 'getSyncTargets');
        getSyncTargetsStub.resolves([]);
        let releaseSettle!: () => void;
        const settle = new Promise<void>((resolve) => { releaseSettle = resolve; });
        const settleStub = sinon.stub((testHarness.agent.sync as any)._runCoordinator, 'settle').returns(settle);

        await testHarness.agent.sync.startSync({ interval: '1s' });
        await clock.tickAsync(1_000);
        const stopPromise = testHarness.agent.sync.stopSync(10);
        let stopError: unknown;
        const observedStop = stopPromise.catch((error: unknown): void => { stopError = error; });
        await clock.tickAsync(10);
        await observedStop;

        releaseSettle();
        await clock.tickAsync(0);
        await testHarness.agent.sync.stopSync(3_000);

        settleStub.restore();
        getSyncTargetsStub.restore();
        clock.restore();

        expect((stopError as Error).message).toBe(
          'SyncEngineLevel: Existing sync operation did not complete within 10 milliseconds.'
        );
      });

    });

    describe('Identity options', () => {
      it('emits a currentness wake after every durable registration change', async () => {
        const did = alice.did.uri;
        const registrations: Array<SyncIdentityOptions | undefined> = [];
        const unsubscribe = testHarness.agent.sync.on((event): void => {
          if (event.type === 'identity:registration-change') {
            expect(event.tenantDid).toBe(did);
            registrations.push(event.options);
          }
        });

        await testHarness.agent.sync.setIdentityOptions({
          did,
          options: { modules: ['https://module.xyz/foo'] },
        });
        await testHarness.agent.sync.setIdentityOptions({
          did,
          options: { modules: ['https://module.xyz/bar'] },
        });
        await testHarness.agent.sync.removeIdentity(did);
        unsubscribe();

        expect(registrations).toEqual([
          { modules: ['https://module.xyz/foo'] },
          { modules: ['https://module.xyz/bar'] },
          undefined,
        ]);
      });

      it('sets an identity in the sync engine', async () => {
        const did = alice.did.uri;
        const syncOption: SyncIdentityOptions = {
          modules: ['https://module.xyz/foo', 'https://module.xyz/bar', 'https://module.xyz/baz']
        };
        await testHarness.agent.sync.setIdentityOptions({ did, options: syncOption });

        const identityOptions = await testHarness.agent.sync.getIdentityOptions(did);
        expect(identityOptions).toEqual(syncOption);
      });

      it('removes an identity from the sync engine', async () => {
        const did = alice.did.uri;
        const syncOption: SyncIdentityOptions = {
          modules: ['https://module.xyz/foo', 'https://module.xyz/bar', 'https://module.xyz/baz']
        };
        await testHarness.agent.sync.setIdentityOptions({ did, options: syncOption });

        // sanity confirm that the identity is registered
        let identityOptions = await testHarness.agent.sync.getIdentityOptions(did);
        expect(identityOptions).toEqual(syncOption);

        await testHarness.agent.sync.removeIdentity(did);

        identityOptions = await testHarness.agent.sync.getIdentityOptions(did);
        expect(identityOptions).toBeUndefined();
      });

      it('tolerates removing an identity that is not registered', async () => {
        const did = alice.did.uri;

        await expect(testHarness.agent.sync.removeIdentity(did)).resolves.toBeUndefined();
      });

      it('gets the sync options for a specific identity', async () => {
        const did = alice.did.uri;
        const syncOption: SyncIdentityOptions = {
          modules: ['https://module.xyz/foo', 'https://module.xyz/bar', 'https://module.xyz/baz']
        };
        await testHarness.agent.sync.setIdentityOptions({ did, options: syncOption });

        const identityOptions = await testHarness.agent.sync.getIdentityOptions(did);
        expect(identityOptions).toEqual(syncOption);
      });

      it('throws if underlying DB throws an error when getting identity options', async () => {
        // stub the sublevel get method to throw an error
        const stubbedSublevel = {
          get: (_key:string): never => { throw { code: 'DB_ERROR' }; }
        };
        sinon.stub(syncEngine['_db'], 'sublevel').withArgs('registeredIdentities').returns(stubbedSublevel as any);

        try {
          await testHarness.agent.sync.getIdentityOptions('did:example:123');
          throw new Error('Expected an error to be thrown');
        } catch (error:any) {
          expect(error.message).toBe('SyncEngineLevel: Error reading level: DB_ERROR.');
        }
      });

      it('replaces the sync options for a specific identity', async () => {
        const did = alice.did.uri;
        const syncOption: SyncIdentityOptions = {
          modules: ['https://module.xyz/foo', 'https://module.xyz/bar', 'https://module.xyz/baz']
        };
        await testHarness.agent.sync.setIdentityOptions({ did, options: syncOption });

        // sanity confirm that the identity is registered
        let identityOptions = await testHarness.agent.sync.getIdentityOptions(did);
        expect(identityOptions).toEqual(syncOption);

        const updatedSyncOption: SyncIdentityOptions = {
          modules: ['https://module.xyz/foo', 'https://module.xyz/bar']
        };
        await testHarness.agent.sync.setIdentityOptions({ did, options: updatedSyncOption });

        identityOptions = await testHarness.agent.sync.getIdentityOptions(did);
        expect(identityOptions).toEqual(updatedSyncOption);
      });

      it('syncs only specified modules', async () => {
        // create new identity to not conflict the previous tests's remote records
        const aliceSync = await testHarness.createIdentity({ name: 'Alice', testDwnUrls });

        // create 3 local modules
        const moduleFoo: ModuleDefinition = {
          published : true,
          module    : 'https://module.xyz/foo',
          types     : {
            foo: {
              schema      : 'https://schemas.xyz/foo',
              dataFormats : ['text/plain', 'application/json']
            }
          },
          structure: {
            foo: {}
          }
        };

        const moduleBar: ModuleDefinition = {
          published : true,
          module    : 'https://module.xyz/bar',
          types     : {
            bar: {
              schema      : 'https://schemas.xyz/bar',
              dataFormats : ['text/plain', 'application/json']
            }
          },
          structure: {
            bar: {}
          }
        };

        const moduleBaz: ModuleDefinition = {
          published : true,
          module    : 'https://module.xyz/baz',
          types     : {
            baz: {
              schema      : 'https://schemas.xyz/baz',
              dataFormats : ['text/plain', 'application/json']
            }
          },
          structure: {
            baz: {}
          }
        };

        const modulesFoo = await testHarness.agent.processDwnRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.ModulesConfigure,
          messageParams : {
            definition: moduleFoo
          }
        });
        expect(modulesFoo.reply.status.code).toBe(202);

        const modulesBar = await testHarness.agent.processDwnRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.ModulesConfigure,
          messageParams : {
            definition: moduleBar
          }
        });
        expect(modulesBar.reply.status.code).toBe(202);

        const modulesBaz = await testHarness.agent.processDwnRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.ModulesConfigure,
          messageParams : {
            definition: moduleBaz
          }
        });
        expect(modulesBaz.reply.status.code).toBe(202);

        // write a record for each module
        const recordFoo = await testHarness.agent.processDwnRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            dataFormat : 'text/plain',
            module     : moduleFoo.module,
            modulePath : 'foo',
            schema     : moduleFoo.types.foo.schema
          },
          dataStream: new Blob(['Hello, foo!'])
        });
        expect(recordFoo.reply.status.code).toBe(202);

        const recordBar = await testHarness.agent.processDwnRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            dataFormat : 'text/plain',
            module     : moduleBar.module,
            modulePath : 'bar',
            schema     : moduleBar.types.bar.schema
          },
          dataStream: new Blob(['Hello, bar!'])
        });
        expect(recordBar.reply.status.code).toBe(202);

        const recordBaz = await testHarness.agent.processDwnRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            dataFormat : 'text/plain',
            module     : moduleBaz.module,
            modulePath : 'baz',
            schema     : moduleBaz.types.baz.schema
          },
          dataStream: new Blob(['Hello, baz!'])
        });
        expect(recordBaz.reply.status.code).toBe(202);

        // Register Alice's DID to be synchronized with only foo and bar modules
        await testHarness.agent.sync.setIdentityOptions({
          did     : aliceSync.did.uri,
          options : {
            modules: [ 'https://module.xyz/foo', 'https://module.xyz/bar' ]
          }
        });

        // Execute Sync to push sync, only foo module should be synced
        await syncEngine.sync('push');

        // query remote to see foo module
        const remoteModulesQueryResponse = await testHarness.agent.dwn.sendRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.ModulesQuery,
          messageParams : {}
        });
        const remoteModulesQueryReply = remoteModulesQueryResponse.reply;
        expect(remoteModulesQueryReply.status.code).toBe(200);
        expect(remoteModulesQueryReply.entries).toHaveLength(2);
        expect(remoteModulesQueryReply.entries).toEqual([ modulesFoo.message, modulesBar.message ]);

        // query remote to see foo record
        const remoteFooRecordsResponse = await testHarness.agent.dwn.sendRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : {
            filter: {
              module: moduleFoo.module,
            }
          }
        });
        const remoteFooRecordsReply = remoteFooRecordsResponse.reply;
        expect(remoteFooRecordsReply.status.code).toBe(200);
        expect(remoteFooRecordsReply.entries).toHaveLength(1);
        const remoteFooRecordIds = remoteFooRecordsReply.entries?.map(entry => entry.recordId);
        expect(remoteFooRecordIds).toEqual(expect.arrayContaining([ recordFoo.message!.recordId ]));

        // query remote to see bar record
        let remoteBarRecordsResponse = await testHarness.agent.dwn.sendRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : {
            filter: {
              module: moduleBar.module,
            }
          }
        });
        let remoteBarRecordsReply = remoteBarRecordsResponse.reply;
        expect(remoteBarRecordsReply.status.code).toBe(200);
        expect(remoteBarRecordsReply.entries).toHaveLength(1);
        let remoteBarRecordIds = remoteBarRecordsReply.entries?.map(entry => entry.recordId);
        expect(remoteBarRecordIds).toEqual(expect.arrayContaining([ recordBar.message!.recordId ]));

        // query remote to see baz record, none should be returned
        let remoteBazRecordsResponse = await testHarness.agent.dwn.sendRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : {
            filter: {
              module: moduleBaz.module,
            }
          }
        });
        let remoteBazRecordsReply = remoteBazRecordsResponse.reply;
        expect(remoteBazRecordsReply.status.code).toBe(200);
        expect(remoteBazRecordsReply.entries).toHaveLength(0);


        // now write a foo record remotely, and a bar record locally
        // initiate a sync to both push and pull the records respectively

        // write a record to the remote for the foo module
        const recordFoo2 = await testHarness.agent.sendDwnRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            dataFormat : 'text/plain',
            module     : moduleFoo.module,
            modulePath : 'foo',
            schema     : moduleFoo.types.foo.schema
          },
          dataStream: new Blob(['Hello, foo 2!'])
        });
        expect(recordFoo2.reply.status.code).toBe(202);

        // write a local record to the bar module
        const recordBar2 = await testHarness.agent.processDwnRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            dataFormat : 'text/plain',
            module     : moduleBar.module,
            modulePath : 'bar',
            schema     : moduleBar.types.bar.schema
          },
          dataStream: new Blob(['Hello, bar 2!'])
        });
        expect(recordBar2.reply.status.code).toBe(202);

        // confirm that the foo record is not yet in the local DWN
        let localFooRecordsResponse = await testHarness.agent.dwn.processRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : {
            filter: {
              module: moduleFoo.module,
            }
          }
        });
        let localFooRecordsReply = localFooRecordsResponse.reply;
        expect(localFooRecordsReply.status.code).toBe(200);
        expect(localFooRecordsReply.entries).toHaveLength(1);
        let localFooRecordIds = localFooRecordsReply.entries?.map(entry => entry.recordId);
        expect(localFooRecordIds).not.toContain(recordFoo2.message!.recordId);


        // confirm that the bar record is not yet in the remote DWN
        remoteBarRecordsResponse = await testHarness.agent.dwn.sendRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : {
            filter: {
              module: moduleBar.module,
            }
          }
        });
        remoteBarRecordsReply = remoteBarRecordsResponse.reply;
        expect(remoteBarRecordsReply.status.code).toBe(200);
        expect(remoteBarRecordsReply.entries).toHaveLength(1);
        remoteBarRecordIds = remoteBarRecordsReply.entries?.map(entry => entry.recordId);
        expect(remoteBarRecordIds).not.toContain(recordBar2.message!.recordId);

        // preform a pull and push sync
        await syncEngine.sync();

        // query local to see foo records with the new record
        localFooRecordsResponse = await testHarness.agent.dwn.processRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : {
            filter: {
              module: moduleFoo.module,
            }
          }
        });
        localFooRecordsReply = localFooRecordsResponse.reply;
        expect(localFooRecordsReply.status.code).toBe(200);
        expect(localFooRecordsReply.entries).toHaveLength(2);
        localFooRecordIds = localFooRecordsReply.entries?.map(entry => entry.recordId);
        expect(localFooRecordIds).toEqual(expect.arrayContaining([ recordFoo.message!.recordId, recordFoo2.message!.recordId ]));

        // query remote to see bar records with the new record
        remoteBarRecordsResponse = await testHarness.agent.dwn.sendRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : {
            filter: {
              module: moduleBar.module,
            }
          }
        });
        remoteBarRecordsReply = remoteBarRecordsResponse.reply;
        expect(remoteBarRecordsReply.status.code).toBe(200);
        expect(remoteBarRecordsReply.entries).toHaveLength(2);
        remoteBarRecordIds = remoteBarRecordsReply.entries?.map(entry => entry.recordId);
        expect(remoteBarRecordIds).toEqual(expect.arrayContaining([ recordBar.message!.recordId, recordBar2.message!.recordId ]));

        // confirm that still no baz records exist remotely
        remoteBazRecordsResponse = await testHarness.agent.dwn.sendRequest({
          author        : aliceSync.did.uri,
          target        : aliceSync.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : {
            filter: {
              module: moduleBaz.module,
            }
          }
        });
        remoteBazRecordsReply = remoteBazRecordsResponse.reply;
        expect(remoteBazRecordsReply.status.code).toBe(200);
        expect(remoteBazRecordsReply.entries).toHaveLength(0);
      });

      it('syncs only specified modules and delegates', async () => {
        const alice = await testHarness.createIdentity({ name: 'Alice', testDwnUrls });

        const aliceDeviceXHarness = await PlatformAgentTestHarness.setup({
          agentClass       : TestAgent,
          agentStores      : 'memory',
          testDataLocation : '__TESTDATA__/alice-device',
        });
        await aliceDeviceXHarness.clearStorage();
        await aliceDeviceXHarness.createAgentDid();

        // create a connected DID
        const aliceDeviceX = await aliceDeviceXHarness.agent.identity.create({
          store     : true,
          didMethod : 'jwk',
          metadata  : { name: 'Alice Device X', connectedDid: alice.did.uri }
        });

        // Alice create 2 modules on alice's remote DWN
        const moduleFoo: ModuleDefinition = {
          published : true,
          module    : 'https://module.xyz/foo',
          types     : {
            foo: {
              schema      : 'https://schemas.xyz/foo',
              dataFormats : ['text/plain', 'application/json']
            }
          },
          structure: {
            foo: {}
          }
        };

        const moduleBar: ModuleDefinition = {
          published : true,
          module    : 'https://module.xyz/bar',
          types     : {
            bar: {
              schema      : 'https://schemas.xyz/bar',
              dataFormats : ['text/plain', 'application/json']
            }
          },
          structure: {
            bar: {}
          }
        };

        // configure the modules
        const modulesFoo = await testHarness.agent.sendDwnRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.ModulesConfigure,
          messageParams : {
            definition: moduleFoo
          }
        });
        expect(modulesFoo.reply.status.code).toBe(202);

        const modulesBar = await testHarness.agent.sendDwnRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.ModulesConfigure,
          messageParams : {
            definition: moduleBar
          }
        });
        expect(modulesBar.reply.status.code).toBe(202);

        // create grants for foo module, granted to aliceDeviceX
        const messagesReadGrant = await testHarness.agent.permissions.createGrant({
          store       : true,
          author      : alice.did.uri,
          grantedTo   : aliceDeviceX.did.uri,
          dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
          scope       : { module: moduleFoo.module, interface: DwnInterfaceName.Messages, method: DwnMethodName.Read }
        });

        const messagesQueryGrant = await testHarness.agent.permissions.createGrant({
          store       : true,
          author      : alice.did.uri,
          grantedTo   : aliceDeviceX.did.uri,
          dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
          scope       : { module: moduleFoo.module, interface: DwnInterfaceName.Messages, method: DwnMethodName.Read }
        });

        const recordsQueryGrant = await testHarness.agent.permissions.createGrant({
          store       : true,
          author      : alice.did.uri,
          grantedTo   : aliceDeviceX.did.uri,
          dateExpires : Time.createOffsetTimestamp({ seconds: 60 }),
          delegated   : true,
          scope       : { module: moduleFoo.module, interface: DwnInterfaceName.Records, method: DwnMethodName.Read }
        });

        const { encodedData: readGrantData, ... messagesReadGrantMessage } = messagesReadGrant.message;
        const processMessagesReadGrantAsOwner = await aliceDeviceXHarness.agent.processDwnRequest({
          author      : aliceDeviceX.did.uri,
          target      : aliceDeviceX.did.uri,
          messageType : DwnInterface.RecordsWrite,
          rawMessage  : messagesReadGrantMessage,
          dataStream  : new Blob([ Convert.base64Url(readGrantData).toUint8Array() ]),
          signAsOwner : true
        });
        expect(processMessagesReadGrantAsOwner.reply.status.code).toBe(202);

        const processMessagesReadGrant = await aliceDeviceXHarness.agent.processDwnRequest({
          author      : aliceDeviceX.did.uri,
          target      : alice.did.uri,
          messageType : DwnInterface.RecordsWrite,
          rawMessage  : messagesReadGrantMessage,
          dataStream  : new Blob([ Convert.base64Url(readGrantData).toUint8Array() ])
        });
        expect(processMessagesReadGrant.reply.status.code).toBe(202);

        const { encodedData: syncGrantData, ... messagesQueryGrantMessage } = messagesQueryGrant.message;
        const processMessagesQueryGrantAsOwner = await aliceDeviceXHarness.agent.processDwnRequest({
          author      : aliceDeviceX.did.uri,
          target      : aliceDeviceX.did.uri,
          messageType : DwnInterface.RecordsWrite,
          rawMessage  : messagesQueryGrantMessage,
          dataStream  : new Blob([ Convert.base64Url(syncGrantData).toUint8Array() ]),
          signAsOwner : true
        });
        expect(processMessagesQueryGrantAsOwner.reply.status.code).toBe(202);

        const processMessagesQueryGrant = await aliceDeviceXHarness.agent.processDwnRequest({
          author      : aliceDeviceX.did.uri,
          target      : alice.did.uri,
          messageType : DwnInterface.RecordsWrite,
          rawMessage  : messagesQueryGrantMessage,
          dataStream  : new Blob([ Convert.base64Url(syncGrantData).toUint8Array() ]),
        });
        expect(processMessagesQueryGrant.reply.status.code).toBe(202);

        // send the grants to the remote DWN
        const remoteMessagesQueryGrant = await testHarness.agent.sendDwnRequest({
          author      : alice.did.uri,
          target      : alice.did.uri,
          messageType : DwnInterface.RecordsWrite,
          rawMessage  : messagesQueryGrantMessage,
          dataStream  : new Blob([ Convert.base64Url(syncGrantData).toUint8Array() ]),
        });
        expect(remoteMessagesQueryGrant.reply.status.code).toBe(202);

        const remoteMessagesReadGrant = await testHarness.agent.sendDwnRequest({
          author      : alice.did.uri,
          target      : alice.did.uri,
          messageType : DwnInterface.RecordsWrite,
          rawMessage  : messagesReadGrantMessage,
          dataStream  : new Blob([ Convert.base64Url(readGrantData).toUint8Array() ]),
        });
        expect(remoteMessagesReadGrant.reply.status.code).toBe(202);

        const { encodedData: recordsQueryGrantData, ... recordsQueryGrantMessage } = recordsQueryGrant.message;
        const processRecordsQueryGrant = await testHarness.agent.sendDwnRequest({
          author      : alice.did.uri,
          target      : alice.did.uri,
          messageType : DwnInterface.RecordsWrite,
          rawMessage  : recordsQueryGrantMessage,
          dataStream  : new Blob([ Convert.base64Url(recordsQueryGrantData).toUint8Array() ]),
        });
        expect(processRecordsQueryGrant.reply.status.code).toBe(202);


        // create a record for each module
        const recordFoo = await testHarness.agent.sendDwnRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            dataFormat : 'text/plain',
            module     : moduleFoo.module,
            modulePath : 'foo',
            schema     : moduleFoo.types.foo.schema
          },
          dataStream: new Blob(['Hello, foo!'])
        });
        expect(recordFoo.reply.status.code).toBe(202);

        const recordBar = await testHarness.agent.sendDwnRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsWrite,
          messageParams : {
            dataFormat : 'text/plain',
            module     : moduleBar.module,
            modulePath : 'bar',
            schema     : moduleBar.types.bar.schema
          },
          dataStream: new Blob(['Hello, bar!'])
        });
        expect(recordBar.reply.status.code).toBe(202);

        // Register Alice's DID to be synchronized with only foo module
        await aliceDeviceXHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : {
            modules     : [ moduleFoo.module ],
            delegateDid : aliceDeviceX.did.uri
          }
        });

        // Execute pull sync, only foo module should be synced.
        await aliceDeviceXHarness.agent.sync.sync('pull');

        // query aliceDeviceX to see foo records
        const localFooRecords = await aliceDeviceXHarness.agent.dwn.processRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          granteeDid    : aliceDeviceX.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : {
            delegatedGrant : recordsQueryGrant.message,
            filter         : {
              module: moduleFoo.module,
            }
          }
        });
        const didAuthor = Jws.getSignerDid(localFooRecords.message!.authorization?.signature.signatures[0]!);
        expect(didAuthor).toBe(aliceDeviceX.did.uri);
        expect(localFooRecords.reply.status.code).toBe(200);
        expect(localFooRecords.reply.entries).toHaveLength(1);
        expect(localFooRecords.reply.entries?.map(entry => entry.recordId)).toEqual([ recordFoo.message?.recordId ]);

        // sanity check that bar records do not exist on aliceDeviceX
        // since aliceDeviceX does not have a grant for the bar module, query the records using alice's signatures.
        // confirm that the query was successful on alice's remote DWN and returns the message
        const localBarRecordsQuery = await testHarness.agent.dwn.sendRequest({
          author        : alice.did.uri,
          target        : alice.did.uri,
          messageType   : DwnInterface.RecordsQuery,
          messageParams : {
            filter: {
              module: moduleBar.module,
            }
          }
        });
        expect(localBarRecordsQuery.reply.status.code).toBe(200);
        expect(localBarRecordsQuery.reply.entries).toHaveLength(1);

        // use the same message to query `aliceDeviceXHarness` DWN, should return zero results because they were not synced
        const localBarRecords = await aliceDeviceXHarness.agent.dwn.processRequest({
          author      : alice.did.uri,
          target      : alice.did.uri,
          messageType : DwnInterface.RecordsQuery,
          rawMessage  : localBarRecordsQuery.message,
        });
        expect(localBarRecords.reply.status.code).toBe(200);
        expect(localBarRecords.reply.entries).toHaveLength(0);
      });

      it('defaults to all modules and undefined delegate if no options are provided', async () => {
        // spy on AbstractLevel put
        const abstractLevelPut = sinon.spy(AbstractLevel.prototype, 'put');

        // register identity without any options
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        const registerIdentitiesPutCall = abstractLevelPut.args[0];
        const options = JSON.parse(registerIdentitiesPutCall[1] as string);
        // confirm that the options are stored as-is with modules: 'all'
        expect(options).toEqual({ modules: 'all' });
      });
    });

    describe('connectivity state transitions', () => {
      it('should transition to online after a successful sync with registered targets', async () => {
        // Reset connectivity state (shared syncEngine may have been set to 'online' by prior tests).
        syncEngine['_connectivityManager'].setState('unknown');
        expect(syncEngine.connectivityState).toBe('unknown');

        // Register Alice's DID to be synchronized.
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        await syncEngine.sync();

        expect(syncEngine.connectivityState).toBe('online');
      });

      it('should transition to offline after a sync failure', async () => {
        syncEngine['_connectivityManager'].setState('unknown');

        // Register Alice's DID.
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        // First sync to get to online state.
        await syncEngine.sync();
        expect(syncEngine.connectivityState).toBe('online');

        // Now stub feed pull to throw, simulating a failure.
        const pullRemoteFeedStub = sinon.stub(syncEngine['_durableFeedReconciler'], 'pull').rejects(new Error('simulated failure'));

        // Suppress console.error for the expected error.
        const consoleErrorStub = sinon.stub(console, 'error');

        await expect(syncEngine.sync()).rejects.toThrow('Sync operation failed');
        expect(syncEngine.connectivityState).toBe('offline');

        pullRemoteFeedStub.restore();
        consoleErrorStub.restore();
      });

      it('should transition back to online after recovery from failures', async () => {
        syncEngine['_connectivityManager'].setState('unknown');

        // Register Alice's DID.
        await testHarness.agent.sync.setIdentityOptions({
          did     : alice.did.uri,
          options : { modules: 'all' },
        });

        // Successful sync -> online.
        await syncEngine.sync();
        expect(syncEngine.connectivityState).toBe('online');

        // Failing sync -> offline.
        const pullRemoteFeedStub = sinon.stub(syncEngine['_durableFeedReconciler'], 'pull').rejects(new Error('simulated failure'));
        const consoleErrorStub = sinon.stub(console, 'error');
        await expect(syncEngine.sync()).rejects.toThrow('Sync operation failed');
        expect(syncEngine.connectivityState).toBe('offline');

        // Restore and sync successfully -> back to online.
        pullRemoteFeedStub.restore();
        consoleErrorStub.restore();
        await syncEngine.sync();
        expect(syncEngine.connectivityState).toBe('online');
      });

      it('should remain unknown when there are no sync targets', async () => {
        // Reset connectivity state by reconstructing.
        syncEngine['_connectivityManager'].setState('unknown');

        // No identities registered (stores already cleared in beforeEach).
        await syncEngine.sync();

        // Connectivity state should remain unknown when there are no targets.
        expect(syncEngine.connectivityState).toBe('unknown');
      });
    });

    describe('errored set behavior', () => {
      it('should skip subsequent targets for the same DWN URL after a failure', async () => {
        // Create two identities that share the same DWN URL.
        const alice2 = await testHarness.createIdentity({ name: 'Alice', testDwnUrls });
        const bob2 = await testHarness.createIdentity({ name: 'Bob', testDwnUrls });
        await syncEngine.setIdentityOptions({ did: alice2.did.uri, options: { modules: 'all' } });
        await syncEngine.setIdentityOptions({ did: bob2.did.uri, options: { modules: 'all' } });

        // Stub feed pull to fail for the first target.
        const consoleErrorStub = sinon.stub(console, 'error');
        const pullRemoteFeedStub = sinon.stub(syncEngine['_durableFeedReconciler'], 'pull');
        pullRemoteFeedStub.onFirstCall().rejects(new Error('DWN unreachable'));
        pullRemoteFeedStub.onSecondCall().resolves({});

        await expect(syncEngine.sync()).rejects.toThrow('Sync operation failed');

        // The error should have been logged.
        expect(consoleErrorStub.called).toBe(true);

        // Since both identities share the same DWN URL, the first failure should
        // add it to the errored set, and the second identity's sync for that URL
        // should be skipped (no additional error for it).
        // We can verify by checking the number of feed-pull calls:
        // only 1 call (the first target), not 2.
        expect(pullRemoteFeedStub.callCount).toBe(1);

        pullRemoteFeedStub.restore();
        consoleErrorStub.restore();
      });
    });

    describe('sync health', () => {
      it('should report paused current links as degraded', async () => {
        const did = alice.did.uri;
        await syncEngine.setIdentityOptions({
          did     : did,
          options : { modules: 'all' },
        });

        const [target] = await syncEngine['getSyncTargets']();
        expect(target).toBeDefined();
        const link = await syncEngine['getOrCreateReplicationLink'](target!);
        await syncEngine['replicationLinkStore'].setStatus(link, 'paused');

        const health = await syncEngine.getSyncHealth();

        expect(health.degradedLinkCount).toBe(1);
        expect(health.syncHealthy).toBe(false);
      });
    });

    describe('feed convergence wiring', () => {
      const feedDivergence = (
        localFingerprint = 'local-fingerprint',
        remoteFingerprint = 'remote-fingerprint',
      ): SyncDurableFeedReconcileResult => ({
        converged    : false,
        localFingerprint,
        pushFailures : [],
        remoteFingerprint,
      });

      const createConvergenceTarget = async (did: string): Promise<{
        link: ReplicationLinkState;
        linkKey: string;
        target: SyncTarget;
      }> => {
        const dwnUrl = testDwnUrls[0];
        const link = await syncEngine['replicationLinkStore'].getOrCreateLink({
          tenantDid          : did,
          remoteEndpoint     : dwnUrl,
          scope              : { kind: 'full' },
          authorization      : { kind: 'owner' },
          authorizationEpoch : 'owner-epoch',
        });
        const linkKey = `${did}^${dwnUrl}^${link.projectionId}^${link.authorizationEpoch}`;
        const target: SyncTarget = {
          authorization      : { kind: 'owner' },
          authorizationEpoch : 'owner-epoch',
          did,
          dwnUrl,
          projectionId       : link.projectionId,
          scope              : { kind: 'full' },
        };
        return { link, linkKey, target };
      };

      it('should schedule the next quota probe on the live link when verified divergence is quota-explained', async () => {
        const { link, linkKey, target } = await createConvergenceTarget(alice.did.uri);
        link.status = 'live';
        syncEngine['activateLink'](linkKey, link);

        sinon.stub(syncEngine['_quotaManager'], 'reconcileAndExplainFeedDivergence').resolves(true);
        sinon.stub(syncEngine['_quotaManager'], 'getNextProbeAtForTarget').resolves('2026-01-01T00:01:00.000Z');
        const probeStub = sinon.stub(syncEngine as any, 'scheduleQuotaProbeForActiveLink');

        const explained = await syncEngine['_feedConvergenceManager'].handleVerifiedDivergence(target, feedDivergence());

        expect(explained).toBe(true);
        expect(probeStub.calledOnceWithExactly(linkKey, link, '2026-01-01T00:01:00.000Z')).toBe(true);
      });

      it('should reset durable checkpoints and reconcile the live link until identical mismatches pause it', async () => {
        const { link, linkKey, target } = await createConvergenceTarget(alice.did.uri);
        link.status = 'live';
        link.pull.contiguousAppliedToken = { epoch: 'epoch-1', messageCid: 'bafy-checkpoint', position: '5', streamId: 'pull-stream' };
        await syncEngine['replicationLinkStore'].persistCheckpoint(link, 'pull');
        syncEngine['activateLink'](linkKey, link);

        sinon.stub(syncEngine['_quotaManager'], 'reconcileAndExplainFeedDivergence').resolves(false);
        const reconcileStub = sinon.stub(syncEngine as any, 'scheduleLinkReconcileByKey');
        const pauseStub = sinon.stub(syncEngine as any, 'transitionToPaused').resolves();
        await syncEngine['_deadLetterStore'].put({
          errorDetail    : 'admission failed',
          failedAt       : '2026-01-01T00:00:00.000Z',
          messageCid     : 'bafy-admit-failed',
          remoteEndpoint : target.dwnUrl,
          tenantDid      : target.did,
        });

        await syncEngine['_feedConvergenceManager'].handleVerifiedDivergence(target, feedDivergence());
        await syncEngine['_feedConvergenceManager'].handleVerifiedDivergence(target, feedDivergence());

        const persisted = await createConvergenceTarget(alice.did.uri);
        expect(link.pull.contiguousAppliedToken).toBeUndefined();
        expect(persisted.link.pull.contiguousAppliedToken).toBeUndefined();
        expect(reconcileStub.calledTwice).toBe(true);
        expect(reconcileStub.alwaysCalledWithExactly(linkKey, link, 'feed-fingerprint-mismatch', 0)).toBe(true);
        expect(pauseStub.notCalled).toBe(true);

        // A new admission dead letter for this remote changes the failure
        // signature, so the attempt count restarts instead of pausing.
        await syncEngine['_deadLetterStore'].put({
          errorDetail    : 'admission failed',
          failedAt       : '2026-01-01T00:02:00.000Z',
          messageCid     : 'bafy-admit-failed-2',
          remoteEndpoint : target.dwnUrl,
          tenantDid      : target.did,
        });
        await syncEngine['_feedConvergenceManager'].handleVerifiedDivergence(target, feedDivergence());
        await syncEngine['_feedConvergenceManager'].handleVerifiedDivergence(target, feedDivergence());
        expect(pauseStub.notCalled).toBe(true);

        await syncEngine['_feedConvergenceManager'].handleVerifiedDivergence(target, feedDivergence());
        expect(pauseStub.calledOnceWithExactly(linkKey, link)).toBe(true);
        expect(reconcileStub.callCount).toBe(4);
      });

      it('should scope cleared mismatch state to the removed identity through engine link keys', async () => {
        const aliceContext = await createConvergenceTarget(alice.did.uri);
        const bobContext = await createConvergenceTarget('did:example:bob');
        const manager = syncEngine['_feedConvergenceManager'];

        sinon.stub(syncEngine['_quotaManager'], 'reconcileAndExplainFeedDivergence').resolves(false);
        const pauseStub = sinon.stub(syncEngine as any, 'transitionToPaused').resolves();

        await manager.handleVerifiedDivergence(aliceContext.target, feedDivergence());
        await manager.handleVerifiedDivergence(aliceContext.target, feedDivergence());
        await manager.handleVerifiedDivergence(bobContext.target, feedDivergence());
        await manager.handleVerifiedDivergence(bobContext.target, feedDivergence());

        syncEngine['discardIdentityLinkState'](alice.did.uri);

        // Alice's attempt count restarted after identity removal; Bob's did not.
        await manager.handleVerifiedDivergence(aliceContext.target, feedDivergence());
        expect(pauseStub.notCalled).toBe(true);

        await manager.handleVerifiedDivergence(bobContext.target, feedDivergence());
        expect(pauseStub.calledOnce).toBe(true);
        expect(pauseStub.firstCall.args[0]).toBe(bobContext.linkKey);

        manager.clearLink(bobContext.linkKey);
        await manager.handleVerifiedDivergence(bobContext.target, feedDivergence());
        expect(pauseStub.calledOnce).toBe(true);
      });
    });

    // -----------------------------------------------------------------------
    // Issue #898: Multi-identity live sync correctness hardening
    // -----------------------------------------------------------------------

    describe('multi-identity live sync hardening (#898)', () => {
      const ownerAuthorization = {
        authorization      : { kind: 'owner' as const },
        authorizationEpoch : 'owner-epoch',
      };

      const linkKeyFor = (did: string, dwnUrl: string, link: { projectionId: string; authorizationEpoch: string }): string =>
        `${did}^${dwnUrl}^${link.projectionId}^${link.authorizationEpoch}`;

      // -----------------------------------------------------------------------
      // Item 1: authorization changes hot-swap links without mutating old epochs
      // -----------------------------------------------------------------------

      describe('authorization epoch isolation on option updates', () => {

        it('should hot-swap live links without rewriting existing durable link authorization', async () => {
          const did = alice.did.uri;

          await syncEngine.setIdentityOptions({
            did,
            options: { modules: 'all', delegateDid: 'did:example:old-delegate' },
          });

          syncEngine['_runtime'] = new SyncRuntime(true);

          const replicationLinkStore = syncEngine['replicationLinkStore'];
          const link = await replicationLinkStore.getOrCreateLink({
            tenantDid          : did,
            remoteEndpoint     : testDwnUrls[0],
            scope              : { kind: 'full' },
            authorizationEpoch : 'old-delegate-epoch',
            authorization      : {
              kind               : 'delegate',
              delegateDid        : 'did:example:old-delegate',
              permissionGrantIds : ['old-grant'],
            },
            delegateDid: 'did:example:old-delegate',
          });
          expect(link.delegateDid).toBe('did:example:old-delegate');

          syncEngine['activateLink'](linkKeyFor(did, testDwnUrls[0], link), link);

          const removeStub = sinon.stub(syncEngine as any, 'removeIdentityFromLiveSync').resolves();
          const addStub = sinon.stub(syncEngine as any, 'addIdentityToLiveSync').resolves(new Set());

          await syncEngine.setIdentityOptions({
            did,
            options: { modules: 'all', delegateDid: 'did:example:new-delegate' },
          });

          const reloadedLinks = await replicationLinkStore.getLinksForTenant(did);
          expect(reloadedLinks[0].delegateDid).toBe('did:example:old-delegate');
          expect(reloadedLinks[0].authorizationEpoch).toBe('old-delegate-epoch');

          expect(removeStub.calledOnce).toBe(true);
          expect(addStub.calledOnce).toBe(true);
        });
      });

      // -----------------------------------------------------------------------
      // Item 2: Same link key stale repair/reconcile isolation
      // -----------------------------------------------------------------------

      describe('same link key — stale repair and reconcile isolation', () => {

        it('should detect stale link via object identity after remove and re-add', async () => {
          const did = alice.did.uri;

          await syncEngine.setIdentityOptions({ did, options: { modules: 'all' } });
          syncEngine['_runtime'] = new SyncRuntime(true);

          const replicationLinkStore = syncEngine['replicationLinkStore'];
          const originalLink = await replicationLinkStore.getOrCreateLink({
            tenantDid      : did,
            remoteEndpoint : testDwnUrls[0],
            scope          : { kind: 'full' },
            ...ownerAuthorization,
          });
          const linkKey = linkKeyFor(did, testDwnUrls[0], originalLink);
          originalLink.status = 'repairing';
          const originalController = syncEngine['activateLink'](linkKey, originalLink);

          // Reload from the replication-link store — same data, different object identity.
          const replacementLink = await replicationLinkStore.getOrCreateLink({
            tenantDid      : did,
            remoteEndpoint : testDwnUrls[0],
            scope          : { kind: 'full' },
            ...ownerAuthorization,
          });
          expect(replacementLink).not.toBe(originalLink);

          const replacementController = syncEngine['activateLink'](linkKey, replacementLink);

          expect(originalController.isActive).toBe(false);
          expect(replacementController.isActive).toBe(true);
          expect(syncEngine['getActiveLink'](linkKey)).toBe(replacementLink);
        });

      });
    });
  });

  describe('connectivityState', () => {
    it('should default to unknown', () => {
      const engine = new SyncEngineLevel({ db: {} as any });
      expect(engine.connectivityState).toBe('unknown');
    });
  });

  describe('startSync parameters', () => {
    let parameterHarness: PlatformAgentTestHarness;

    beforeAll(async () => {
      parameterHarness = await PlatformAgentTestHarness.setup({
        agentClass: TestAgent, agentStores: 'memory', testDataLocation: '__TESTDATA__/sync-parameters-spec',
      });
      await parameterHarness.clearStorage();
      await parameterHarness.createAgentDid({ publish: false });
    });

    afterAll(async () => {
      sinon.restore();
      await parameterHarness.closeStorage();
    });

    it('should start the live runtime', async () => {
      const syncEngine = new SyncEngineLevel({ db: parameterHarness.syncStore, agent: parameterHarness.agent });
      const syncSpy = sinon.spy(syncEngine as any, 'startLiveSync');

      try {
        await syncEngine.startSync({ interval: '5m' });
      } catch {
        // May fail during live setup (no remote DWN subscriptions).
      }

      expect(syncSpy.calledOnce).toBe(true);
      await syncEngine.stopSync(5000);
      syncSpy.restore();
    });

    it('should default the settle-check interval when none is given', async () => {
      const syncEngine = new SyncEngineLevel({ db: parameterHarness.syncStore, agent: parameterHarness.agent });
      const syncSpy = sinon.spy(syncEngine as any, 'startLiveSync');

      try {
        await syncEngine.startSync();
      } catch {
        // May fail during live setup (no remote DWN subscriptions).
      }

      expect(syncSpy.calledOnceWithExactly(300_000)).toBe(true);
      await syncEngine.stopSync(5000);
      syncSpy.restore();
    });

    it('should reject an invalid interval before starting any runtime', async () => {
      const syncEngine = new SyncEngineLevel({ db: parameterHarness.syncStore, agent: parameterHarness.agent });
      const liveSpy = sinon.spy(syncEngine as any, 'startLiveSync');

      await expect(syncEngine.startSync({ interval: 'not-a-duration' })).rejects.toThrow(
        `Invalid duration: 'not-a-duration'`
      );

      expect(liveSpy.notCalled).toBe(true);
      expect(syncEngine.hasActiveSubscriptions).toBe(false);
      liveSpy.restore();
    });

    it('should leave a running runtime untouched when a reconfiguration passes an invalid interval', async () => {
      const syncEngine = new SyncEngineLevel({ db: parameterHarness.syncStore, agent: parameterHarness.agent });
      await syncEngine.clear();
      const getSyncTargetsStub = sinon.stub(SyncEngineLevel.prototype as any, 'getSyncTargets');
      getSyncTargetsStub.resolves([]);
      const settleStub = sinon.stub((syncEngine as any)._runCoordinator, 'settle').resolves();
      const clock = sinon.useFakeTimers({
        shouldClearNativeTimers : true,
        toFake                  : ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
      });

      await syncEngine.startSync({ interval: '1s' });

      const callsAfterStart = settleStub.callCount;

      let startError: unknown;
      try {
        await syncEngine.startSync({ interval: 'not-a-duration' });
      } catch (error: unknown) {
        startError = error;
      }

      // the running runtime's settle-check timer persists and keeps firing
      await clock.tickAsync(2_800); // just under 3 intervals
      const callsAfterIntervals = settleStub.callCount;

      await syncEngine.stopSync(5000);
      clock.restore();
      settleStub.restore();
      getSyncTargetsStub.restore();

      expect((startError as Error).message).toBe(`Invalid duration: 'not-a-duration'`);
      expect(callsAfterStart).toBe(0);
      expect(callsAfterIntervals).toBe(2);
    });
  });

});
