import type { SyncIdentityOptions } from '../src/types/sync.js';

import sinon from 'sinon';

import { Level } from 'level';
import { RateLimitError } from '@enbox/dwn-clients';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'bun:test';

import { deferred } from './utils/deferred.js';
import { SyncEngineLevel } from '../src/sync-engine-level.js';
import { SyncRuntime } from '../src/sync-runtime.js';
import { SyncScopeClosureValidator } from '../src/sync-scope-closure-validator.js';

function activateTestLink(engine: SyncEngineLevel, linkKey: string, did: string, remoteEndpoint = 'https://dwn.example.com'): any {
  return (engine as any).activateLink(linkKey, {
    authorization      : { kind: 'owner' },
    authorizationEpoch : 'owner-epoch',
    connectivity       : 'online',
    projectionId       : 'projection-id',
    pull               : {},
    push               : {},
    remoteEndpoint,
    scope              : { kind: 'full' },
    status             : 'live',
    tenantDid          : did,
  });
}

describe('SyncEngineLevel — identity management', () => {
  let db: Level<string, string>;
  const messagesGrantEntry = (id: string, grantor: string, grantee: string, scope: Record<string, unknown>): any => ({
    grant: {
      id,
      grantor,
      grantee,
      dateGranted : '2026-01-01T00:00:00.000000Z',
      dateExpires : '2999-01-01T00:00:00.000000Z',
      scope,
    },
    message: {},
  });
  let syncEngine: SyncEngineLevel;

  beforeAll(async () => {
    db = new Level<string, string>('__TESTDATA__/sync-engine-identity-spec');
    syncEngine = new SyncEngineLevel({ db });
  });

  beforeEach(async () => {
    sinon.stub(SyncScopeClosureValidator.prototype, 'validateClosure').resolves();
  });

  afterEach(async () => {
    await db.clear();
    sinon.restore();
  });

  afterAll(async () => {
    await db.close();
  });

  describe('setIdentityOptions', () => {
    it('should create an identity with modules: all', async () => {
      await syncEngine.setIdentityOptions({ did: 'did:example:register1', options: { modules: 'all' } });
      const options = await syncEngine.getIdentityOptions('did:example:register1');
      expect(options).toBeDefined();
      expect(options!.modules).toBe('all');
    });

    it('should create an identity with specific modules and delegateDid', async () => {
      await syncEngine.setIdentityOptions({
        did     : 'did:example:register2',
        options : { modules: ['https://example.com/module1'], delegateDid: 'did:example:delegate' },
      });
      const options = await syncEngine.getIdentityOptions('did:example:register2');
      expect(options).toBeDefined();
      expect(options!.modules).toEqual(['https://example.com/module1']);
      expect(options!.delegateDid).toBe('did:example:delegate');
    });

    it('should replace options for an existing identity', async () => {
      const did = 'did:example:replace';
      await syncEngine.setIdentityOptions({ did, options: { modules: ['old'] } });
      await syncEngine.setIdentityOptions({ did, options: { modules: ['new'] } });

      expect(await syncEngine.getIdentityOptions(did)).toEqual({ modules: ['new'] });
    });

    it('should await an actor\'s foreign-context subscription before changing its delegate', async () => {
      const engine = new SyncEngineLevel({ db });
      const actorDid = 'did:example:role-actor';
      const options: SyncIdentityOptions = { delegateDid: 'did:example:first', modules: 'all' };
      await engine['_identityStore'].set(actorDid, options);
      const controller = activateTestLink(engine, 'foreign-context', 'did:example:foreign-source');
      controller.link.authorization = { kind: 'role', actorDid, moduleRole: 'root/member', roleRecordId: 'member-role' };
      controller.link.delegateDid = options.delegateDid;
      const release = deferred();
      const close = sinon.stub().returns(release.promise);
      controller.setLiveSubscription({ close });
      try {
        await expect(engine.setIdentityOptions({
          did     : actorDid,
          options : { delegateDid: 'did:example:second', modules: 'all' },
        }, { timeout: 20 })).rejects.toThrow('Live subscriptions did not close');

        expect(close.calledOnce).toBe(true);
        expect(await engine.getIdentityOptions(actorDid)).toEqual(options);
      } finally {
        release.resolve();
        await engine.stopSync();
      }
    });

    it('should emit the committed registration before later routing work fails', async () => {
      const did = 'did:example:committed-wake';
      const events: unknown[] = [];
      const unsubscribe = syncEngine.on((event): void => { events.push(event); });
      sinon.stub(syncEngine as any, 'refreshRoleLinksForActor').rejects(new Error('routing unavailable'));

      await expect(syncEngine.setIdentityOptions({ did, options: { modules: ['https://modules.example'] } }))
        .rejects.toThrow('routing unavailable');

      unsubscribe();
      expect(await syncEngine.getIdentityOptions(did)).toEqual({ modules: ['https://modules.example'] });
      expect(events).toContainEqual({
        type      : 'identity:registration-change',
        tenantDid : did,
        options   : { modules: ['https://modules.example'] },
      });
    });

    it('should announce committed registration changes to a sibling engine', async () => {
      const dataPath = '__TESTDATA__/sync-identity-registration-wakes';
      const first = new SyncEngineLevel({ dataPath, db });
      const second = new SyncEngineLevel({ dataPath, db });
      const invalidateTargets = sinon.spy((second as any)._targetPlanner, 'invalidate');
      const did = 'did:example:cross-context-registration';
      const events: Array<SyncIdentityOptions | undefined> = [];
      let resolveSet!: () => void;
      const receivedSet = new Promise<void>((resolve): void => { resolveSet = resolve; });
      let resolveEvents!: () => void;
      const receivedEvents = new Promise<void>((resolve): void => { resolveEvents = resolve; });
      second.on((event): void => {
        if (event.type === 'identity:registration-change' && event.tenantDid === did) {
          events.push(event.options);
          if (events.length === 1) {
            resolveSet();
          }
          if (events.length === 2) {
            resolveEvents();
          }
        }
      });

      try {
        await first.setIdentityOptions({ did, options: { modules: ['https://modules.example'] } });
        await receivedSet;
        await first.removeIdentity(did);
        await receivedEvents;

        expect(events).toEqual([{ modules: ['https://modules.example'] }, undefined]);
        expect(invalidateTargets.callCount).toBe(2);
      } finally {
        (first as any).closeWakePublishers();
        (second as any).closeWakePublishers();
      }
    });
  });

  describe('ensureIdentityOptions', () => {
    it('should create an absent registration and report the change', async () => {
      const did = 'did:example:ensure-new';

      await expect(syncEngine.ensureIdentityOptions({
        did,
        options: { modules: ['https://modules.example'] },
      })).resolves.toBe(true);
      expect(await syncEngine.getIdentityOptions(did)).toEqual({ modules: ['https://modules.example'] });
    });

    it('should skip storage, quota, and routing work for semantically equal options', async () => {
      const did = 'did:example:ensure-equal';
      await syncEngine.setIdentityOptions({
        did,
        options: { modules: ['https://b.example', 'https://a.example'] },
      });
      const storeSet = sinon.spy(syncEngine['_identityStore'], 'set');
      const clearQuota = sinon.spy(syncEngine['_quotaManager'], 'clearTenant');
      const refreshRouting = sinon.spy(syncEngine as any, 'refreshRoleLinksForActor');

      await expect(syncEngine.ensureIdentityOptions({
        did,
        options: {
          modules: ['https://a.example', 'https://b.example', 'https://a.example'],
        },
      })).resolves.toBe(false);

      expect(storeSet.called).toBe(false);
      expect(clearQuota.called).toBe(false);
      expect(refreshRouting.called).toBe(false);
    });

    it('should apply a changed delegate under the existing identity fence', async () => {
      const did = 'did:example:ensure-delegate';
      await syncEngine.setIdentityOptions({ did, options: { modules: ['https://modules.example'] } });

      await expect(syncEngine.ensureIdentityOptions({
        did,
        options: {
          delegateDid : 'did:example:delegate',
          modules     : ['https://modules.example'],
        },
      })).resolves.toBe(true);
      expect(await syncEngine.getIdentityOptions(did)).toEqual({
        delegateDid : 'did:example:delegate',
        modules     : ['https://modules.example'],
      });
    });

    it('should let a concurrently queued removal win without resurrecting the identity', async () => {
      const did = 'did:example:ensure-remove-race';
      await syncEngine.setIdentityOptions({ did, options: { modules: ['https://old.example'] } });
      let releaseValidation!: () => void;
      const validationGate = new Promise<void>((resolve): void => { releaseValidation = resolve; });
      let reachValidation!: () => void;
      const validationReached = new Promise<void>((resolve): void => { reachValidation = resolve; });
      (SyncScopeClosureValidator.prototype.validateClosure as sinon.SinonStub).callsFake(
        async (_did: string, options: SyncIdentityOptions): Promise<void> => {
          if (options.modules !== 'all' && options.modules.some(module => module === 'https://new.example')) {
            reachValidation();
            await validationGate;
          }
        },
      );

      const ensure = syncEngine.ensureIdentityOptions({
        did,
        options: { modules: ['https://new.example'] },
      });
      await validationReached;
      const remove = syncEngine.removeIdentity(did);
      releaseValidation();

      await expect(ensure).resolves.toBe(true);
      await remove;
      expect(await syncEngine.getIdentityOptions(did)).toBeUndefined();
    });
  });

  describe('refreshIdentityRouting', () => {
    it('should not resurrect an identity removed before a queued routing refresh', async () => {
      const did = 'did:example:refresh-remove';
      await syncEngine.setIdentityOptions({ did, options: { modules: ['https://modules.example'] } });

      let releaseRemoval!: () => void;
      const removalGate = new Promise<void>((resolve): void => { releaseRemoval = resolve; });
      let reachRemoval!: () => void;
      const removalReached = new Promise<void>((resolve): void => { reachRemoval = resolve; });
      sinon.stub(syncEngine as any, 'pauseRoleLinksForActor').callsFake(
        async (): Promise<void> => {
          reachRemoval();
          await removalGate;
        },
      );

      const remove = syncEngine.removeIdentity(did);
      await removalReached;
      const refresh = syncEngine.refreshIdentityRouting(did);
      releaseRemoval();

      await Promise.all([remove, refresh]);
      expect(await syncEngine.getIdentityOptions(did)).toBeUndefined();
    });

    it('should reapply a replacement committed before a queued routing refresh', async () => {
      const did = 'did:example:refresh-replacement';
      await syncEngine.setIdentityOptions({ did, options: { modules: ['https://old.example'] } });

      let releaseReplacement!: () => void;
      const replacementGate = new Promise<void>((resolve): void => { releaseReplacement = resolve; });
      let reachReplacement!: () => void;
      const replacementReached = new Promise<void>((resolve): void => { reachReplacement = resolve; });
      sinon.stub(syncEngine as any, 'refreshRoleLinksForActor').callsFake(
        async (): Promise<void> => {
          reachReplacement();
          await replacementGate;
        },
      );

      const replacement = syncEngine.setIdentityOptions({
        did,
        options: { modules: ['https://new.example'] },
      });
      await replacementReached;
      const refresh = syncEngine.refreshIdentityRouting(did);
      releaseReplacement();

      await Promise.all([replacement, refresh]);
      expect(await syncEngine.getIdentityOptions(did)).toEqual({ modules: ['https://new.example'] });
    });

    it('should be a no-op for an absent identity', async () => {
      const events: unknown[] = [];
      const unsubscribe = syncEngine.on((event): void => { events.push(event); });

      await syncEngine.refreshIdentityRouting('did:example:absent-refresh');

      unsubscribe();
      expect(events).toEqual([]);
    });
  });

  describe('removeIdentity', () => {
    it('should remove a registered identity', async () => {
      await syncEngine.setIdentityOptions({ did: 'did:example:unreg1', options: { modules: 'all' } });
      await syncEngine.removeIdentity('did:example:unreg1');
      const options = await syncEngine.getIdentityOptions('did:example:unreg1');
      expect(options).toBeUndefined();
    });

    it('should remove a registration that still uses the expected delegate', async () => {
      const did = 'did:example:remove-matching-delegate';
      const delegateDid = 'did:example:delegate';
      await syncEngine.setIdentityOptions({ did, options: { delegateDid, modules: 'all' } });

      await syncEngine.removeIdentity(did, { expectedDelegateDid: delegateDid });

      expect(await syncEngine.getIdentityOptions(did)).toBeUndefined();
    });

    it.each(['did:example:other-delegate', undefined])('should preserve a nonmatching registration using delegate %s', async (delegateDid) => {
      const did = 'did:example:remove-other-delegate';
      const options: SyncIdentityOptions = { delegateDid, modules: 'all' };
      await syncEngine.setIdentityOptions({ did, options });
      const removeOptions = sinon.spy(syncEngine['_identityStore'], 'delete');
      const clearQuota = sinon.spy(syncEngine['_quotaManager'], 'clearTenant');

      await syncEngine.removeIdentity(did, { expectedDelegateDid: 'did:example:deleted-delegate' });

      expect(await syncEngine.getIdentityOptions(did)).toEqual(options);
      expect(removeOptions.called).toBe(false);
      expect(clearQuota.called).toBe(false);
    });

    it('should recheck a delegate replaced by another engine before removal acquires its lock', async () => {
      const did = 'did:example:remove-replaced-delegate';
      const oldOptions: SyncIdentityOptions = { delegateDid: 'did:example:old-delegate', modules: ['https://old.example'] };
      const newOptions: SyncIdentityOptions = { delegateDid: 'did:example:new-delegate', modules: ['https://new.example'] };
      await syncEngine.setIdentityOptions({ did, options: oldOptions });
      const replacementEngine = new SyncEngineLevel({ db });
      const validationReached = deferred();
      const validationGate = deferred();
      (SyncScopeClosureValidator.prototype.validateClosure as sinon.SinonStub).callsFake(async (): Promise<void> => {
        validationReached.resolve();
        await validationGate.promise;
      });
      const removeOptions = sinon.spy(syncEngine['_identityStore'], 'delete');
      const clearQuota = sinon.spy(syncEngine['_quotaManager'], 'clearTenant');

      try {
        const replacement = replacementEngine.setIdentityOptions({ did, options: newOptions });
        await validationReached.promise;
        const removal = syncEngine.removeIdentity(did, { expectedDelegateDid: oldOptions.delegateDid });
        expect(await syncEngine.getIdentityOptions(did)).toEqual(oldOptions);
        validationGate.resolve();
        await Promise.all([replacement, removal]);

        expect(await syncEngine.getIdentityOptions(did)).toEqual(newOptions);
        expect(removeOptions.called).toBe(false);
        expect(clearQuota.called).toBe(false);
      } finally {
        validationGate.resolve();
        (replacementEngine as any).closeWakePublishers();
      }
    });

    it('should be idempotent for an absent identity', async () => {
      const events: unknown[] = [];
      const unsubscribe = syncEngine.on((event): void => { events.push(event); });

      await expect(syncEngine.removeIdentity('did:example:never-registered')).resolves.toBeUndefined();

      unsubscribe();
      expect(events).toEqual([]);
    });

    it('should fence old delegate init retries while keeping replacement retries and future captures viable', async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
      });
      const engine = new SyncEngineLevel({ db });
      const did = 'did:example:delegate-retry-removal';
      const first = { did, delegateDid: 'did:example:first', authorization: { kind: 'delegate' }, authorizationEpoch: 'first' };
      const second = { ...first, delegateDid: 'did:example:second', authorizationEpoch: 'second' };
      const initialize = sinon.stub(engine as any, 'initializeLinkTarget').resolves({ status: 'failed' });
      await engine['_identityStore'].set(did, { delegateDid: second.delegateDid, modules: 'all' });
      try {
        engine['scheduleLinkInitRetry'](first as any, `${did}^remote^projection^first`, 1000);
        engine['scheduleLinkInitRetry'](second as any, `${did}^remote^projection^second`, 1000);

        await engine.removeIdentity(did, { expectedDelegateDid: first.delegateDid });
        engine['_lifecycle'].resumeTaskIntake();
        engine['_lifecycle'].getIdentityTaskGroup(did, first.delegateDid).resume();
        await clock.tickAsync(1000);

        expect(initialize.calledOnceWithExactly(second)).toBe(true);
        expect(await engine.getIdentityOptions(did)).toEqual({ delegateDid: second.delegateDid, modules: 'all' });
      } finally {
        clock.restore();
      }
    });

    it('should fence an init retry rearmed by old delegate work that finishes during removal', async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
      });
      const engine = new SyncEngineLevel({ db });
      const did = 'did:example:delegate-retry-rearm';
      const target = { did, delegateDid: 'did:example:first', authorization: { kind: 'delegate' }, authorizationEpoch: 'first' };
      const linkKey = `${did}^remote^projection^first`;
      const entered = deferred();
      const release = deferred();
      const initialize = sinon.stub(engine as any, 'initializeLinkTarget').callsFake(async (): Promise<any> => {
        entered.resolve();
        await release.promise;
        engine['scheduleLinkInitRetry'](target as any, linkKey, 1000);
        return { status: 'failed' };
      });
      await engine['_identityStore'].set(did, { delegateDid: 'did:example:second', modules: 'all' });
      try {
        engine['scheduleLinkInitRetry'](target as any, linkKey, 0);
        await clock.tickAsync(0);
        await entered.promise;
        const group = engine['_lifecycle'].getIdentityTaskGroup(did, target.delegateDid);
        const removal = engine.removeIdentity(did, { expectedDelegateDid: target.delegateDid });
        await clock.tickAsync(0);
        const settled = group.settle(0);
        await clock.tickAsync(0);
        expect(await settled).toBe(false);
        release.resolve();
        await removal;
        engine['_lifecycle'].resumeTaskIntake();
        await clock.tickAsync(1000);
        expect(initialize.calledOnce).toBe(true);
      } finally {
        release.resolve();
        clock.restore();
      }
    });

    it('should retain and await old delegate role closes by actor without closing the replacement', async () => {
      const engine = new SyncEngineLevel({ db });
      const actorDid = 'did:example:role-actor';
      const firstDid = 'did:example:first';
      const secondDid = 'did:example:second';
      await engine['_identityStore'].set(actorDid, { delegateDid: secondDid, modules: 'all' });
      const release = deferred();
      const makeRoleLink = (sourceDid: string, delegateDid: string): any => ({
        authorization      : { kind: 'role', actorDid, moduleRole: 'root/member', roleRecordId: `role-${delegateDid}` },
        authorizationEpoch : 'role-epoch',
        connectivity       : 'online',
        delegateDid,
        projectionId       : 'projection-id',
        pull               : {},
        push               : {},
        remoteEndpoint     : 'https://dwn.example.com',
        scope              : { kind: 'context', module: 'https://example.com/context', contextId: 'root', modulePaths: ['root'] },
        status             : 'live',
        tenantDid          : sourceDid,
      });
      const first = engine['activateLink']('first-role-link', makeRoleLink('did:example:first-source', firstDid));
      const second = engine['activateLink']('second-role-link', makeRoleLink('did:example:second-source', secondDid));
      const closeFirst = sinon.stub().returns(release.promise);
      const closeSecond = sinon.stub().resolves();
      first.setLiveSubscription({ close: closeFirst });
      second.setLiveSubscription({ close: closeSecond });
      try {
        await expect(engine.removeIdentity(actorDid, { expectedDelegateDid: firstDid, timeout: 20 }))
          .rejects.toThrow('Live subscriptions did not close');
        expect(closeFirst.calledOnce).toBe(true);
        expect(closeSecond.called).toBe(false);
        expect(second.isActive).toBe(true);
        release.resolve();
        await engine.removeIdentity(actorDid, { expectedDelegateDid: firstDid });
        expect(first.isActive).toBe(false);
        expect(second.isActive).toBe(true);
        expect(second.hasLiveSubscription).toBe(true);
      } finally {
        release.resolve();
        await engine.stopSync();
      }
    });
  });

  describe('getIdentitySyncStatus', () => {
    it('should combine registration with one tenant-scoped status report', async () => {
      const did = 'did:example:status';
      await syncEngine.setIdentityOptions({ did, options: { modules: ['https://modules.example'] } });
      const report = {
        connectivity : 'online' as const,
        currentness  : 'syncing' as const,
        health       : {
          connectivity             : 'online' as const,
          degradedLinkCount        : 0,
          failedMessageCount       : 0,
          quotaBlockedMessageCount : 0,
          syncHealthy              : true,
        },
        lastActivityAt : undefined,
        links          : [],
        remotes        : [],
      };
      const getStatus = sinon.stub(syncEngine as any, 'getSyncStatus').withArgs(did).resolves(report);

      await expect(syncEngine.getIdentitySyncStatus(did)).resolves.toEqual({
        registration: { modules: ['https://modules.example'] },
        ...report,
      });
      expect(getStatus.calledOnce).toBe(true);
    });
  });

  describe('getReplicationLinks', () => {
    it('should not read quota blocks or dead letters for the link-only projection', async () => {
      sinon.stub(syncEngine as any, 'getCurrentLinkIdentityKeys').resolves(undefined);
      sinon.stub(syncEngine as any, 'getLinksForStatusReporting').resolves([]);
      const getQuotaBlocks = sinon.stub((syncEngine as any)._quotaManager, 'getAllBlockStates')
        .rejects(new Error('quota state must not be read'));
      const getDeadLetters = sinon.stub((syncEngine as any)._deadLetterStore, 'getAll')
        .rejects(new Error('dead letters must not be read'));

      await expect(syncEngine.getReplicationLinks()).resolves.toEqual([]);
      expect(getQuotaBlocks.called).toBe(false);
      expect(getDeadLetters.called).toBe(false);
    });
  });

  describe('getIdentityOptions', () => {
    it('should return undefined for a non-registered identity', async () => {
      const options = await syncEngine.getIdentityOptions('did:example:unknown');
      expect(options).toBeUndefined();
    });

    it('should not normalize non-empty module arrays', async () => {
      await syncEngine.setIdentityOptions({ did: 'did:example:specific', options: { modules: ['https://modules.example'] } });
      const options = await syncEngine.getIdentityOptions('did:example:specific');
      expect(options).toBeDefined();
      expect(options!.modules).toEqual(['https://modules.example']);
    });

    it('should throw on unexpected Level errors', async () => {
      // Stub the sublevel to throw a non-LEVEL_NOT_FOUND error.
      const stubGet = sinon.stub().rejects({ code: 'LEVEL_IO_ERROR' });
      const sublevelStub = sinon.stub(db, 'sublevel').returns({ get: stubGet } as any);

      await expect(
        syncEngine.getIdentityOptions('did:example:error')
      ).rejects.toThrow('Error reading level: LEVEL_IO_ERROR');

      sublevelStub.restore();
    });
  });

  describe('setIdentityOptions validation', () => {
    it('should accept valid replacement options for an existing identity', async () => {
      await syncEngine.setIdentityOptions({ did: 'did:example:upd1', options: { modules: ['old'] } });
      await syncEngine.setIdentityOptions({
        did     : 'did:example:upd1',
        options : { modules: ['new1', 'new2'] },
      });
      const options = await syncEngine.getIdentityOptions('did:example:upd1');
      expect(options!.modules).toEqual(['new1', 'new2']);
    });

    it('should reject an empty modules array', async () => {
      await syncEngine.setIdentityOptions({ did: 'did:example:upd-empty', options: { modules: ['old'] } });
      await expect(
        syncEngine.setIdentityOptions({
          did     : 'did:example:upd-empty',
          options : { modules: [] } as any,
        })
      ).rejects.toThrow('empty array is ambiguous');
    });

    it('should reject when options is missing entirely (JS caller)', async () => {
      await syncEngine.setIdentityOptions({ did: 'did:example:upd-no-opts', options: { modules: ['old'] } });
      await expect(
        (syncEngine as any).setIdentityOptions({ did: 'did:example:upd-no-opts' })
      ).rejects.toThrow('options.modules is required');
    });
  });

  describe('explicit module scope', () => {
    it('should persist modules: all and retrieve it as the string all', async () => {
      await syncEngine.setIdentityOptions({ did: 'did:example:scope-all', options: { modules: 'all' } });
      const options = await syncEngine.getIdentityOptions('did:example:scope-all');
      expect(options).toBeDefined();
      expect(options!.modules).toBe('all');
      expect(typeof options!.modules).toBe('string');
    });

    it('should persist a specific module list and retrieve it as an array', async () => {
      const moduleUris = ['https://modules.example.com/chat/1.0', 'https://modules.example.com/notes/1.0'];
      await syncEngine.setIdentityOptions({ did: 'did:example:scope-list', options: { modules: moduleUris } });
      const options = await syncEngine.getIdentityOptions('did:example:scope-list');
      expect(options).toBeDefined();
      expect(Array.isArray(options!.modules)).toBe(true);
      expect(options!.modules).toEqual(moduleUris);
    });

    it('should reject an empty modules array', async () => {
      await expect(
        syncEngine.setIdentityOptions({ did: 'did:example:scope-empty', options: { modules: [] } })
      ).rejects.toThrow('empty array is ambiguous');
    });

    it('should reject when options is missing entirely (JS caller)', async () => {
      await expect(
        (syncEngine as any).setIdentityOptions({ did: 'did:example:no-opts' })
      ).rejects.toThrow('options.modules is required');
    });

    it('should reject non-array non-all modules value', async () => {
      await expect(
        (syncEngine as any).setIdentityOptions({ did: 'did:example:bad', options: { modules: 'foo' } })
      ).rejects.toThrow('must be \'all\' or a non-empty string array');
    });

    it('should reject undefined modules', async () => {
      await expect(
        (syncEngine as any).setIdentityOptions({ did: 'did:example:undef', options: { modules: undefined } })
      ).rejects.toThrow('must be \'all\' or a non-empty string array');
    });

    it('should update from modules: all to a specific list', async () => {
      await syncEngine.setIdentityOptions({ did: 'did:example:scope-switch', options: { modules: 'all' } });
      await syncEngine.setIdentityOptions({
        did     : 'did:example:scope-switch',
        options : { modules: ['https://modules.example.com/notes/1.0'] },
      });
      const options = await syncEngine.getIdentityOptions('did:example:scope-switch');
      expect(options!.modules).toEqual(['https://modules.example.com/notes/1.0']);
    });

    it('should update from a specific list to modules: all', async () => {
      await syncEngine.setIdentityOptions({
        did     : 'did:example:scope-widen',
        options : { modules: ['https://modules.example.com/notes/1.0'] },
      });
      await syncEngine.setIdentityOptions({
        did     : 'did:example:scope-widen',
        options : { modules: 'all' },
      });
      const options = await syncEngine.getIdentityOptions('did:example:scope-widen');
      expect(options!.modules).toBe('all');
    });
  });

  describe('getSyncTargets — module scope handling', () => {
    it('should produce one unscoped target per URL when modules is all', async () => {
      const mockAgent = {
        agentDid : 'did:example:agent',
        dwn      : {
          getRemoteDwnEndpointUrls: sinon.stub().resolves(['https://dwn1.example.com', 'https://dwn2.example.com']),
        },
      } as any;
      const engine = new SyncEngineLevel({ db, agent: mockAgent });

      await engine.setIdentityOptions({ did: 'did:example:all-modules', options: { modules: 'all' } });
      const targets = await (engine as any).getSyncTargets();

      expect(targets).toHaveLength(2);
      expect(targets[0].module).toBeUndefined();
      expect(targets[1].module).toBeUndefined();
      expect(targets[0].dwnUrl).toBe('https://dwn1.example.com');
      expect(targets[1].dwnUrl).toBe('https://dwn2.example.com');
    });

    it('should produce one module-set target per URL when modules is a list', async () => {
      const mockAgent = {
        agentDid : 'did:example:agent',
        dwn      : {
          getRemoteDwnEndpointUrls: sinon.stub().resolves(['https://dwn.example.com']),
        },
      } as any;
      const engine = new SyncEngineLevel({ db, agent: mockAgent });

      await engine.setIdentityOptions({
        did     : 'did:example:scoped',
        options : { modules: ['https://module1.example.com', 'https://module2.example.com'] },
      });
      const targets = await (engine as any).getSyncTargets();

      expect(targets).toHaveLength(1);
      expect(targets[0].scope).toEqual({
        kind    : 'moduleSet',
        modules : ['https://module1.example.com', 'https://module2.example.com'],
      });
      expect(targets[0].authorization).toEqual({ kind: 'owner' });
    });

    it('should skip identity when stored JSON is corrupt', async () => {
      const mockAgent = {
        agentDid : 'did:example:agent',
        dwn      : {
          getRemoteDwnEndpointUrls: sinon.stub().resolves(['https://dwn.example.com']),
        },
      } as any;
      const engine = new SyncEngineLevel({ db, agent: mockAgent });

      // Write corrupt JSON directly to the sublevel.
      const identities = db.sublevel('registeredIdentities');
      await identities.put('did:example:corrupt', '}{not-json');

      const warnStub = sinon.stub(console, 'warn');
      const targets = await (engine as any).getSyncTargets();

      // Corrupt identity is skipped — no targets generated.
      expect(targets).toHaveLength(0);
      expect(warnStub.calledOnce).toBe(true);
      warnStub.restore();
    });

    it('should include delegateDid in targets from registration options', async () => {
      const mockAgent = {
        agentDid : 'did:example:agent',
        dwn      : {
          getRemoteDwnEndpointUrls: sinon.stub().resolves(['https://dwn.example.com']),
        },
      } as any;
      const engine = new SyncEngineLevel({ db, agent: mockAgent });
      (engine as any)._permissionsApi = {
        fetchGrants: sinon.stub().resolves([
          messagesGrantEntry('grant-1', 'did:example:delegated', 'did:example:delegate', { interface: 'Messages', method: 'Read' }),
        ]),
      };

      await engine.setIdentityOptions({
        did     : 'did:example:delegated',
        options : { modules: 'all', delegateDid: 'did:example:delegate' },
      });
      const targets = await (engine as any).getSyncTargets();

      expect(targets).toHaveLength(1);
      expect(targets[0].delegateDid).toBe('did:example:delegate');
      expect(targets[0].authorization).toEqual({
        kind               : 'delegate',
        delegateDid        : 'did:example:delegate',
        permissionGrantIds : ['grant-1'],
      });
    });

    it('should handle mixed all and scoped registrations', async () => {
      const mockAgent = {
        agentDid : 'did:example:agent',
        dwn      : {
          getRemoteDwnEndpointUrls: sinon.stub().resolves(['https://dwn.example.com']),
        },
      } as any;
      const engine = new SyncEngineLevel({ db, agent: mockAgent });

      await engine.setIdentityOptions({
        did     : 'did:example:alice',
        options : { modules: 'all' },
      });
      await engine.setIdentityOptions({
        did     : 'did:example:bob',
        options : { modules: ['https://modules.example.com/chat/1.0'] },
      });

      const targets = await (engine as any).getSyncTargets();

      // Alice produces 1 full target, Bob produces 1 module-set target.
      expect(targets).toHaveLength(2);
      const aliceTarget = targets.find((t: any) => t.did === 'did:example:alice');
      const bobTarget = targets.find((t: any) => t.did === 'did:example:bob');
      expect(aliceTarget!.scope).toEqual({ kind: 'full' });
      expect(bobTarget!.scope).toEqual({
        kind    : 'moduleSet',
        modules : ['https://modules.example.com/chat/1.0'],
      });
    });
  });

  describe('clear', () => {
    it('should clear the sync engine state', async () => {
      // Register an identity, then clear and verify it's gone.
      const mockAgent = { agentDid: 'did:example:agent' } as any;
      const engine = new SyncEngineLevel({ db, agent: mockAgent });

      await engine.setIdentityOptions({ did: 'did:example:clear1', options: { modules: 'all' } });
      expect(await engine.getIdentityOptions('did:example:clear1')).toBeDefined();

      await engine.clear();
      expect(await engine.getIdentityOptions('did:example:clear1')).toBeUndefined();
    });
  });

  describe('connectivityState', () => {
    it('should default to unknown', () => {
      const engine = new SyncEngineLevel({ db });
      expect(engine.connectivityState).toBe('unknown');
    });
  });

  describe('agent setter', () => {
    it('should set the agent and rebuild agent-bound target resolution', () => {
      const engine = new SyncEngineLevel({ db });
      const internal = engine as any;
      const initialResolver = internal.targetResolver;
      const initialTopologyGeneration = internal._targetPlanner.topologyGeneration;
      const mockAgent = { agentDid: 'did:example:agent' } as any;

      engine.agent = mockAgent;

      expect(engine.agent).toBe(mockAgent);
      expect(internal.targetResolver).not.toBe(initialResolver);
      expect(internal._targetPlanner.topologyGeneration).toBe(initialTopologyGeneration + 1);
    });
  });

  describe('sync lock', () => {
    it('should coalesce a sync() that arrives while the lock is held', async () => {
      const mockAgent = {
        agentDid : 'did:example:agent',
        did      : { dereference: sinon.stub() },
      } as any;
      const engine = new SyncEngineLevel({ db, agent: mockAgent });
      const lifecycle = (engine as any)._lifecycle;
      const run = sinon.stub().resolves();
      (engine as any)._runCoordinator = { run };

      expect(lifecycle.tryAcquireSync()).toBe(true);

      // Instead of throwing, the call queues a follow-up run behind the lock.
      const queued = engine.sync('pull');
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(run.notCalled).toBe(true);

      lifecycle.releaseSync();
      await queued;

      expect(run.calledOnce).toBe(true);
      expect(run.firstCall.args[0]).toBe('pull');
    });
  });

  describe('stopSync', () => {
    it('should stop when there is no sync in progress', async () => {
      const engine = new SyncEngineLevel({ db });
      // With no sync running, stopSync resolves cleanly without throwing.
      await expect(engine.stopSync()).resolves.toBeUndefined();
    });

    it('should throw when sync lock does not clear within timeout', async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
      });
      try {
        const engine = new SyncEngineLevel({ db });
        const lifecycle = (engine as any)._lifecycle;
        expect(lifecycle.tryAcquireSync()).toBe(true);

        // Start stopSync but don't await — it will wait until timeout.
        let caught: Error | undefined;
        const promise = engine.stopSync(200).catch((err: Error): void => { caught = err; });

        // Advance past the timeout so the polling loop exceeds the budget.
        await clock.tickAsync(300);
        await promise;

        expect(caught).toBeDefined();
        expect(caught!.message).toContain('did not complete within');

        lifecycle.releaseSync();
      } finally {
        clock.restore();
      }
    });

    it('should reject invalid timeout values without mutating runtime state', async () => {
      const engine = new SyncEngineLevel({ db });
      for (const invalidTimeout of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
        await expect(engine.stopSync(invalidTimeout)).rejects.toThrow(RangeError);
      }
    });
  });

  // ---------------------------------------------------------------------------
  // Multi-identity hot-add / hot-remove
  // ---------------------------------------------------------------------------

  describe('multi-identity hot-add / hot-remove', () => {

    // --- setIdentityOptions hot-add triggers ---

    it('should call addIdentityToLiveSync when registering during active live sync', async () => {
      const engine = new SyncEngineLevel({ db });
      (engine as any)._runtime = new SyncRuntime(true);

      const hotAddStub = sinon.stub(engine as any, 'addIdentityToLiveSync').resolves(new Set());

      await engine.setIdentityOptions({ did: 'did:example:hotadd1', options: { modules: ['https://modules.example'] } });

      expect(hotAddStub.calledOnce).toBe(true);
      expect(hotAddStub.firstCall.args[0]).toBe('did:example:hotadd1');
      expect(hotAddStub.firstCall.args[1]).toEqual({ modules: ['https://modules.example'] });
    });

    it('should pass options to addIdentityToLiveSync when modules is all', async () => {
      const engine = new SyncEngineLevel({ db });
      (engine as any)._runtime = new SyncRuntime(true);

      const hotAddStub = sinon.stub(engine as any, 'addIdentityToLiveSync').resolves(new Set());

      await engine.setIdentityOptions({ did: 'did:example:hotadd-default', options: { modules: 'all' } });

      expect(hotAddStub.calledOnce).toBe(true);
      expect(hotAddStub.firstCall.args[1]).toEqual({ modules: 'all' });
    });

    it('should not call addIdentityToLiveSync when live sync is not running', async () => {
      const engine = new SyncEngineLevel({ db });
      (engine as any)._runtime = new SyncRuntime();

      const hotAddStub = sinon.stub(engine as any, 'addIdentityToLiveSync').resolves(new Set());

      await engine.setIdentityOptions({ did: 'did:example:nohot-idle', options: { modules: 'all' } });

      expect(hotAddStub.called).toBe(false);
    });

    it('should call addIdentityToLiveSync when live mode has no active subscriptions (e.g. after last identity removed)', async () => {
      const engine = new SyncEngineLevel({ db });
      (engine as any)._runtime = new SyncRuntime(true);

      const hotAddStub = sinon.stub(engine as any, 'addIdentityToLiveSync').resolves(new Set());

      await engine.setIdentityOptions({ did: 'did:example:hot-after-removal', options: { modules: 'all' } });

      // Hot-add should fire because the runtime mode is 'live', even with zero
      // existing subscriptions. This handles the case where the last
      // identity was removed and a new one is added.
      expect(hotAddStub.calledOnce).toBe(true);
    });

    it('should still persist identity even if addIdentityToLiveSync throws', async () => {
      const engine = new SyncEngineLevel({ db });
      (engine as any)._runtime = new SyncRuntime(true);

      sinon.stub(engine as any, 'addIdentityToLiveSync').rejects(new Error('hot-add boom'));

      await expect(
        engine.setIdentityOptions({ did: 'did:example:hotadd-fail', options: { modules: 'all' } })
      ).rejects.toThrow('hot-add boom');

      // The identity should still be persisted because the put happens before hot-add.
      const options = await engine.getIdentityOptions('did:example:hotadd-fail');
      expect(options).toBeDefined();
      expect(options!.modules).toBe('all');
    });

    it('should resolve setIdentityOptions and keep the identity when hot-add discovery fails', async () => {
      const engine = new SyncEngineLevel({ db });
      (engine as any)._runtime = new SyncRuntime(true);

      // DID endpoint discovery is transiently unavailable during the
      // hot-add: planning is best-effort, so a registration that has
      // already persisted must resolve rather than reject — the settle
      // check re-initializes the missing links later.
      sinon.stub((engine as any).targetResolver, 'getEndpointUrls').rejects(new Error('endpoint discovery unavailable'));
      const consoleErrorStub = sinon.stub(console, 'error');

      await engine.setIdentityOptions({ did: 'did:example:hotadd-discovery-fail', options: { modules: 'all' } });

      const options = await engine.getIdentityOptions('did:example:hotadd-discovery-fail');
      expect(options).toBeDefined();
      expect(options!.modules).toBe('all');
      expect(consoleErrorStub.calledOnce).toBe(true);
    });

    it('should serialize removeIdentity behind an in-flight settle re-initialization', async () => {
      const engine = new SyncEngineLevel({ db });
      const did = 'did:example:settle-unregister-race';
      await engine.setIdentityOptions({ did, options: { modules: 'all' } });
      (engine as any)._runtime = new SyncRuntime(true);

      const target = {
        did,
        dwnUrl             : 'https://dwn.example.com',
        scope              : { kind: 'full' },
        authorization      : { kind: 'owner' },
        authorizationEpoch : 'owner-epoch',
        projectionId       : 'projection-id',
      };
      sinon.stub((engine as any)._runCoordinator, 'settle').resolves();
      sinon.stub(engine as any, 'getSyncTargets').resolves([target]);
      sinon.stub(engine as any, 'openLinkSubscriptions').resolves('readyForLive');
      sinon.stub(engine as any, 'establishLinkBaseline').resolves();
      sinon.stub(engine as any, 'markLinkLive').resolves();

      // Park the settle re-initialization inside link storage.
      let releaseLinkStorage!: () => void;
      const linkStorageGate = new Promise<void>((resolve) => { releaseLinkStorage = resolve; });
      let reachedLinkStorage!: () => void;
      const linkStorageReached = new Promise<void>((resolve) => { reachedLinkStorage = resolve; });
      sinon.stub(engine as any, 'getOrCreateReplicationLink').callsFake(async (): Promise<any> => {
        reachedLinkStorage();
        await linkStorageGate;
        return {
          tenantDid          : did,
          remoteEndpoint     : 'https://dwn.example.com',
          projectionId       : 'projection-id',
          authorizationEpoch : 'owner-epoch',
          scope              : { kind: 'full' },
          authorization      : { kind: 'owner' },
          status             : 'initializing',
          connectivity       : 'unknown',
          pull               : {},
          push               : {},
        };
      });

      const settlePass = (engine as any).runSettleCheck((engine as any)._runtime);
      await linkStorageReached;

      // The re-initialization holds the exclusive sync lock, so the
      // unregister cannot complete mid-initialization and be resurrected.
      let unregisterSettled = false;
      const unregisterPromise = engine.removeIdentity(did).then((): void => { unregisterSettled = true; });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(unregisterSettled).toBe(false);

      releaseLinkStorage();
      await settlePass;
      await unregisterPromise;

      // The unregister ran after the pass: no controller or subscription
      // survives, and the identity stays deleted.
      expect(unregisterSettled).toBe(true);
      expect((engine as any)._linkControllers.size).toBe(0);
      expect(await engine.getIdentityOptions(did)).toBeUndefined();
    });

    it('should rebuild only the new scope when setIdentityOptions races a settle re-initialization', async () => {
      const engine = new SyncEngineLevel({ db });
      const did = 'did:example:settle-update-race';
      await engine.setIdentityOptions({ did, options: { modules: ['https://old.example/module'] } });
      (engine as any)._runtime = new SyncRuntime(true);

      const oldTarget = {
        did,
        dwnUrl             : 'https://dwn.example.com',
        scope              : { kind: 'modules', modules: ['https://old.example/module'] },
        authorization      : { kind: 'owner' },
        authorizationEpoch : 'owner-epoch',
        projectionId       : 'projection-old',
      };
      const newTarget = {
        did,
        dwnUrl             : 'https://dwn.example.com',
        scope              : { kind: 'modules', modules: ['https://new.example/module'] },
        authorization      : { kind: 'owner' },
        authorizationEpoch : 'owner-epoch',
        projectionId       : 'projection-new',
      };
      sinon.stub((engine as any)._runCoordinator, 'settle').resolves();
      sinon.stub(engine as any, 'getSyncTargets').resolves([oldTarget]);
      sinon.stub(engine as any, 'openLinkSubscriptions').resolves('readyForLive');
      sinon.stub(engine as any, 'establishLinkBaseline').resolves();
      sinon.stub(engine as any, 'markLinkLive').resolves();
      sinon.stub((engine as any).targetResolver, 'getEndpointUrls').resolves(['https://dwn.example.com']);
      sinon.stub((engine as any).targetResolver, 'buildTargetsForEndpoint').resolves([newTarget]);

      // Gate only the settle pass's link-storage read; the rebuild's later
      // reads resolve immediately.
      let releaseLinkStorage!: () => void;
      const linkStorageGate = new Promise<void>((resolve) => { releaseLinkStorage = resolve; });
      let reachedLinkStorage!: () => void;
      const linkStorageReached = new Promise<void>((resolve) => { reachedLinkStorage = resolve; });
      let firstLinkRead = true;
      sinon.stub(engine as any, 'getOrCreateReplicationLink').callsFake(async (requested: any): Promise<any> => {
        if (firstLinkRead) {
          firstLinkRead = false;
          reachedLinkStorage();
          await linkStorageGate;
        }
        return {
          tenantDid          : requested.did,
          remoteEndpoint     : requested.dwnUrl,
          projectionId       : requested.projectionId,
          authorizationEpoch : requested.authorizationEpoch,
          scope              : requested.scope,
          authorization      : requested.authorization,
          status             : 'initializing',
          connectivity       : 'unknown',
          pull               : {},
          push               : {},
        };
      });

      const settlePass = (engine as any).runSettleCheck((engine as any)._runtime);
      await linkStorageReached;

      let updateSettled = false;
      const updatePromise = engine
        .setIdentityOptions({ did, options: { modules: ['https://new.example/module'] } })
        .then((): void => { updateSettled = true; });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(updateSettled).toBe(false);

      releaseLinkStorage();
      await settlePass;
      await updatePromise;

      // The update's stop-and-rebuild ran after the pass: only the new
      // scope's link remains.
      const controllerKeys = [...(engine as any)._linkControllers.keys()];
      expect(controllerKeys).toHaveLength(1);
      expect(controllerKeys[0]).toContain('projection-new');
    });

    // --- removeIdentity hot-remove triggers ---

    it('should call removeIdentityFromLiveSync when unregistering during active live sync', async () => {
      const engine = new SyncEngineLevel({ db });
      await engine.setIdentityOptions({ did: 'did:example:hotrem1', options: { modules: 'all' } });

      (engine as any)._runtime = new SyncRuntime(true);

      const hotRemoveStub = sinon.stub(engine as any, 'removeIdentityFromLiveSync').resolves();

      await engine.removeIdentity('did:example:hotrem1');

      expect(hotRemoveStub.calledOnce).toBe(true);
      expect(hotRemoveStub.firstCall.args[0]).toBe('did:example:hotrem1');
    });

    it('should remove an idle registration without starting live sync', async () => {
      const engine = new SyncEngineLevel({ db });
      await engine.setIdentityOptions({ did: 'did:example:nohotrem-idle', options: { modules: 'all' } });

      (engine as any)._runtime = new SyncRuntime();

      await engine.removeIdentity('did:example:nohotrem-idle');

      expect(await engine.getIdentityOptions('did:example:nohotrem-idle')).toBeUndefined();
      expect(engine['_runtime'].live).toBe(false);
      expect(engine['_linkControllers'].size).toBe(0);
    });

    it.each([undefined, 'did:example:delegate'])('should await a retained close before removing matching delegate %s', async (delegateDid) => {
      const engine = new SyncEngineLevel({ db });
      const did = 'did:example:retained-removal-close';
      const options: SyncIdentityOptions = { modules: 'all', delegateDid };
      await engine.setIdentityOptions({ did, options });
      const controller = activateTestLink(engine, 'retained-removal-close-link', did);
      controller.link.delegateDid = delegateDid;
      if (delegateDid !== undefined) {
        controller.link.authorization = { kind: 'delegate', delegateDid, permissionGrantIds: ['read-grant'] };
      }
      const entered = deferred();
      const release = deferred();
      const close = sinon.stub().callsFake(async (): Promise<void> => { entered.resolve(); await release.promise; });
      controller.setLiveSubscription({ close });
      try {
        const stop = engine.stopSync(10);
        await entered.promise;
        await expect(stop).rejects.toThrow('Live subscriptions did not close');
        expect(engine['_linkControllers'].size).toBe(0);

        await expect(engine.removeIdentity(did, { expectedDelegateDid: delegateDid, timeout: 10 }))
          .rejects.toThrow('Live subscriptions did not close');
        expect(await engine.getIdentityOptions(did)).toEqual(options);
        expect(close.callCount).toBe(1);

        release.resolve();
        await engine.removeIdentity(did, { expectedDelegateDid: delegateDid, timeout: 100 });
        expect(await engine.getIdentityOptions(did)).toBeUndefined();
        expect(engine['_pendingSubscriptionCloses'].size).toBe(0);
      } finally {
        release.resolve();
        await engine.stopSync();
        engine['closeWakePublishers']();
      }
    });

    it('should cancel same-key link scheduling before hot-replacing a controller', () => {
      const engine = new SyncEngineLevel({ db });
      engine['_runtime'] = new SyncRuntime(true);
      const linkKey = 'did:example:replacement^https://dwn.example.com^scope1';
      const reconcileTimerKey = `syncReconcile:${linkKey}`;
      const repairRetryTimerKey = `syncRepairRetry:${linkKey}`;
      const original = activateTestLink(engine, linkKey, 'did:example:replacement');
      const runtime = engine['_runtime'];

      runtime.armTimeout(reconcileTimerKey, () => {}, 60_000);
      runtime.armTimeout(repairRetryTimerKey, () => {}, 60_000);

      const replacement = activateTestLink(engine, linkKey, 'did:example:replacement');

      expect(original.isActive).toBe(false);
      expect(replacement.isActive).toBe(true);
      expect(runtime.hasTimer(reconcileTimerKey)).toBe(false);
      expect(runtime.hasTimer(repairRetryTimerKey)).toBe(false);

      const recoveryCoordinator = engine['_linkRecoveryCoordinator'];
      expect(recoveryCoordinator.scheduleReconcile(replacement, 60_000)).toBe(true);
      expect(runtime.hasTimer(reconcileTimerKey)).toBe(true);
      runtime.cancelTimer(reconcileTimerKey);

      replacement.link.status = 'repairing';
      replacement.incrementRepairAttempts();
      recoveryCoordinator['scheduleRepairRetry'](replacement);
      expect(runtime.hasTimer(repairRetryTimerKey)).toBe(true);

      replacement.deactivate();
      runtime.dispose();
    });

    it('should preserve unrelated live identities when removing an absent identity', async () => {
      const engine = new SyncEngineLevel({ db });
      const unrelatedDid = 'did:example:unrelated-live';
      await engine.setIdentityOptions({ did: unrelatedDid, options: { modules: 'all' } });
      const runtime = new SyncRuntime(true);
      engine['_runtime'] = runtime;
      const unrelated = activateTestLink(engine, 'unrelated-live-link', unrelatedDid);
      try {
        await engine.removeIdentity('did:example:never-registered-live');

        expect(await engine.getIdentityOptions('did:example:never-registered-live')).toBeUndefined();
        expect(await engine.getIdentityOptions(unrelatedDid)).toEqual({ modules: 'all' });
        expect(unrelated.isActive).toBe(true);
      } finally {
        unrelated.deactivate();
        runtime.dispose();
        engine['closeWakePublishers']();
      }
    });

    // --- pending init-retry cancellation on identity mutations ---
    // The 429 path drops the link controller before arming the Retry-After
    // timer, so an identity mutation can find no active links and skip the
    // live-link rebuild entirely. The pending retry captured the superseded
    // target (old scope, old authorization epoch); it must be cancelled
    // unconditionally, not only when links are rebuilt.

    it('setIdentityOptions should cancel a pending init retry even without an active link', async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
      });
      try {
        const engine = new SyncEngineLevel({ db });
        await engine.setIdentityOptions({ did: 'did:example:staleretry', options: { modules: 'all' } });

        const initialize = sinon.stub(engine as any, 'initializeLinkTarget').resolves({ status: 'active' });
        const linkKey = 'did:example:staleretry^https://dwn.example.com^projection-1^epoch-1';
        (engine as any).scheduleLinkInitRetry({ did: 'did:example:staleretry', authorization: { kind: 'owner' } }, linkKey, 60_000);
        expect((engine as any)._runtime.hasTimers((key: string) => key.startsWith('linkInitRetry:'))).toBe(true);

        await engine.setIdentityOptions({ did: 'did:example:staleretry', options: { modules: 'all' } });

        expect((engine as any)._runtime.hasTimers((key: string) => key.startsWith('linkInitRetry:'))).toBe(false);
        await clock.tickAsync(120_000);
        expect(initialize.called).toBe(false);
      } finally {
        clock.restore();
      }
    });

    it('setIdentityOptions should initialize replacement live targets after cancelling a pending retry', async () => {
      const engine = new SyncEngineLevel({ db });
      const did = 'did:example:replacementretry';
      await engine.setIdentityOptions({ did, options: { modules: 'all' } });
      (engine as any)._runtime = new SyncRuntime(true);

      const initializeReplacement = sinon.stub(engine as any, 'addIdentityToLiveSync').resolves(new Set());
      const linkKey = `${did}^https://dwn.example.com^projection-1^epoch-1`;
      (engine as any).scheduleLinkInitRetry({ did, authorization: { kind: 'owner' } }, linkKey, 60_000);

      const options = { modules: ['https://new.example'] };
      await engine.setIdentityOptions({ did, options });

      expect((engine as any)._runtime.hasTimers((key: string) => key === `linkInitRetry:${linkKey}`)).toBe(false);
      expect(initializeReplacement.calledOnceWith(did, options)).toBe(true);
      (engine as any)._runtime.dispose();
    });

    it('removeIdentity should cancel a pending init retry even without an active link', async () => {
      const clock = sinon.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
      });
      try {
        const engine = new SyncEngineLevel({ db });
        await engine.setIdentityOptions({ did: 'did:example:staleretry2', options: { modules: 'all' } });

        const initialize = sinon.stub(engine as any, 'initializeLinkTarget').resolves({ status: 'active' });
        const linkKey = 'did:example:staleretry2^https://dwn.example.com^projection-1^epoch-1';
        (engine as any).scheduleLinkInitRetry({ did: 'did:example:staleretry2', authorization: { kind: 'owner' } }, linkKey, 60_000);
        expect((engine as any)._runtime.hasTimers((key: string) => key.startsWith('linkInitRetry:'))).toBe(true);

        await engine.removeIdentity('did:example:staleretry2');

        expect((engine as any)._runtime.hasTimers((key: string) => key.startsWith('linkInitRetry:'))).toBe(false);
        await clock.tickAsync(120_000);
        expect(initialize.called).toBe(false);
      } finally {
        clock.restore();
      }
    });

    it('setIdentityOptions should drain an already-started init retry before starting replacement targets', async () => {
      const engine = new SyncEngineLevel({ db });
      const did = 'did:example:startedretry';
      await engine.setIdentityOptions({ did, options: { modules: 'all' } });
      (engine as any)._runtime = new SyncRuntime(true);

      let releaseRetry!: () => void;
      const retryGate = new Promise<void>((resolve) => { releaseRetry = resolve; });
      const events: string[] = [];
      const initialize = sinon.stub(engine as any, 'initializeLinkTarget').callsFake(async (): Promise<{ status: string }> => {
        await retryGate;
        events.push('stale-retry-finished');
        return { status: 'failed' };
      });
      const initializeReplacement = sinon.stub(engine as any, 'addIdentityToLiveSync').callsFake(async (): Promise<Set<string>> => {
        events.push('replacement-started');
        return new Set();
      });

      // Replicate a Retry-After timer that fired BEFORE the update started:
      // the timer key is already unarmed and the retry task is in flight in
      // the identity task group, exactly as scheduleLinkInitRetry enqueues it.
      const taskGroup = (engine as any)._lifecycle.getIdentityTaskGroup(did);
      void (engine as any)._lifecycle.runIdentityTask(taskGroup, async (): Promise<void> => {
        try {
          await initialize({ did });
        } catch {
          // Mirrors scheduleLinkInitRetry's callback.
        }
      });

      const options = { modules: ['https://replacement.example'] };
      const updatePromise = engine.setIdentityOptions({ did, options })
        .then((): void => { events.push('update-done'); });

      // The update must block on the in-flight retry, not complete around it
      // and let the stale target activate afterwards.
      const updateFinishedEarly = await Promise.race([
        updatePromise.then((): boolean => true),
        new Promise<boolean>((resolve) => setTimeout((): void => { resolve(false); }, 50)),
      ]);
      expect(updateFinishedEarly).toBe(false);

      releaseRetry();
      await updatePromise;
      expect(events).toEqual(['stale-retry-finished', 'replacement-started', 'update-done']);
      expect(initializeReplacement.calledOnceWith(did, options)).toBe(true);

      // The superseded group was paused for the drain and then discarded:
      // late work enqueued on it is dropped, while the identity's future
      // work runs on a fresh, accepting group.
      let lateRan = false;
      await (engine as any)._lifecycle.runIdentityTask(taskGroup, async (): Promise<void> => { lateRan = true; });
      expect(lateRan).toBe(false);

      const freshGroup = (engine as any)._lifecycle.getIdentityTaskGroup(did);
      expect(freshGroup).not.toBe(taskGroup);
      let freshRan = false;
      await (engine as any)._lifecycle.runIdentityTask(freshGroup, async (): Promise<void> => { freshRan = true; });
      expect(freshRan).toBe(true);
    });

    it('cancelLinkInitRetriesForDid should not cancel a retry for a DID that merely extends the mutated DID', async () => {
      const engine = new SyncEngineLevel({ db });
      (engine as any).scheduleLinkInitRetry(
        { did: 'did:example:alice', authorization: { kind: 'owner' } },
        'did:example:alice^https://dwn.example.com^projection-1^epoch-1',
        60_000,
      );
      // Underscores are valid DID characters: this is a DIFFERENT identity
      // whose DID happens to extend the one being mutated.
      (engine as any).scheduleLinkInitRetry(
        { did: 'did:example:alice_extra', authorization: { kind: 'owner' } },
        'did:example:alice_extra^https://dwn.example.com^projection-1^epoch-1',
        60_000,
      );

      (engine as any).cancelLinkInitRetriesForDid('did:example:alice');

      expect((engine as any)._runtime.hasTimers((key: string) => key.startsWith('linkInitRetry:did:example:alice^'))).toBe(false);
      expect((engine as any)._runtime.hasTimers((key: string) => key.startsWith('linkInitRetry:did:example:alice_extra^'))).toBe(true);

      (engine as any)._runtime.dispose();
    });

    // --- removeIdentityFromLiveSync subscription isolation ---

    it('removeIdentityFromLiveSync should close and remove subscriptions for the target DID only', async () => {
      const engine = new SyncEngineLevel({ db });

      const closeAlice = sinon.stub().resolves();
      const closeBob = sinon.stub().resolves();
      const aliceKey = 'did:example:alice^https://dwn.example.com';
      const bobKey = 'did:example:bob^https://dwn.example.com';
      const aliceController = activateTestLink(engine, aliceKey, 'did:example:alice');
      const bobController = activateTestLink(engine, bobKey, 'did:example:bob');
      aliceController.setLiveSubscription({ close: closeAlice });
      aliceController.setLocalSubscription({ close: closeAlice });
      bobController.setLiveSubscription({ close: closeBob });
      bobController.setLocalSubscription({ close: closeBob });

      await (engine as any).removeIdentityFromLiveSync('did:example:alice');

      expect(closeAlice.callCount).toBe(2);
      expect(closeBob.called).toBe(false);
      expect(bobController.hasLiveSubscription).toBe(true);
      expect(bobController.hasLocalSubscription).toBe(true);
      expect((engine as any)._linkControllers.has(aliceKey)).toBe(false);
      expect((engine as any)._linkControllers.has(bobKey)).toBe(true);
    });

    it('removeIdentityFromLiveSync should degrade currentness before a blocked close', async () => {
      const engine = new SyncEngineLevel({ db });
      const controller = activateTestLink(
        engine,
        'did:example:alice^https://dwn.example.com',
        'did:example:alice',
      );
      controller.markReplicationReady();
      controller.markPullCurrent(controller.replicationGeneration);
      let releaseClose!: () => void;
      controller.setLiveSubscription({
        close: (): Promise<void> => new Promise((resolve) => { releaseClose = resolve; }),
      });
      const transitions: boolean[] = [];
      const unsubscribe = engine.on((event): void => {
        if (event.type === 'pull:currentness-change') {
          transitions.push(event.to);
        }
      });

      const removing = (engine as any).removeIdentityFromLiveSync('did:example:alice');

      expect(controller.isActive).toBe(true);
      expect(controller.isPullCurrent).toBe(false);
      expect(transitions).toEqual([false]);
      releaseClose();
      await removing;
      expect(controller.isActive).toBe(false);
      unsubscribe();
    });

    it('removeIdentityFromLiveSync should discard only the target DID executor work', async () => {
      const engine = new SyncEngineLevel({ db });
      const aliceController = activateTestLink(engine, 'did:example:alice^https://dwn.example.com', 'did:example:alice');
      const bobController = activateTestLink(engine, 'did:example:bob^https://dwn.example.com', 'did:example:bob');
      aliceController.executor.request('push');
      bobController.executor.request('push');

      expect(aliceController.executor.hasPending('push')).toBe(true);
      expect(bobController.executor.hasPending('push')).toBe(true);

      await (engine as any).removeIdentityFromLiveSync('did:example:alice');

      expect(aliceController.isActive).toBe(false);
      expect(aliceController.executor.hasPending('push')).toBe(false);
      expect(bobController.isActive).toBe(true);
      expect(bobController.executor.hasPending('push')).toBe(true);

      bobController.markReplicationReady();
      const work: string[] = [];
      await bobController.executor.drain(async (kind): Promise<void> => { work.push(kind); });
      expect(work).toEqual(['push']);
      expect(bobController.executor.hasPending('push')).toBe(false);
    });

    it('removeIdentityFromLiveSync should clear repair attempts and retry timers for the target DID', async () => {
      const engine = new SyncEngineLevel({ db });
      engine['_runtime'] = new SyncRuntime(true);
      const aliceController = activateTestLink(engine, 'did:example:alice^https://dwn.example.com^scope1', 'did:example:alice');
      const bobController = activateTestLink(engine, 'did:example:bob^https://dwn.example.com^scope1', 'did:example:bob');
      aliceController.incrementRepairAttempts();
      aliceController.incrementRepairAttempts();
      bobController.incrementRepairAttempts();
      const aliceTimerKey = `syncRepairRetry:${aliceController.linkKey}`;
      const bobTimerKey = `syncRepairRetry:${bobController.linkKey}`;
      engine['_runtime'].armTimeout(aliceTimerKey, () => {}, 60_000);
      engine['_runtime'].armTimeout(bobTimerKey, () => {}, 60_000);

      await (engine as any).removeIdentityFromLiveSync('did:example:alice');

      expect(aliceController.isActive).toBe(false);
      expect(bobController.repairAttempts).toBe(1);
      expect(engine['_runtime'].hasTimer(aliceTimerKey)).toBe(false);
      expect(engine['_runtime'].hasTimer(bobTimerKey)).toBe(true);
      engine['_runtime'].dispose();
    });

    it('removeIdentityFromLiveSync should clear reconcile timers and in-flight ops for the target DID', async () => {
      const engine = new SyncEngineLevel({ db });
      engine['_runtime'] = new SyncRuntime(true);
      const aliceController = activateTestLink(engine, 'did:example:alice^https://dwn.example.com^scope1', 'did:example:alice');
      const bobController = activateTestLink(engine, 'did:example:bob^https://dwn.example.com^scope1', 'did:example:bob');
      const aliceTimerKey = `syncReconcile:${aliceController.linkKey}`;
      const bobTimerKey = `syncReconcile:${bobController.linkKey}`;
      engine['_runtime'].armTimeout(aliceTimerKey, () => {}, 60_000);
      engine['_runtime'].armTimeout(bobTimerKey, () => {}, 60_000);
      let releaseBlocker!: () => void;
      let blockerStarted!: () => void;
      const blockerStartedGate = new Promise<void>((resolve) => { blockerStarted = resolve; });
      aliceController.markReplicationReady();
      const blocker = aliceController.executor.enqueue(async (): Promise<void> => {
        blockerStarted();
        await new Promise<void>((resolve) => { releaseBlocker = resolve; });
      });
      const draining = aliceController.executor.drain(async (): Promise<void> => {});
      let queuedReconcileRan = false;
      const queuedReconcile = aliceController.executor.enqueue(async (): Promise<void> => {
        queuedReconcileRan = true;
      });

      await blockerStartedGate;
      await (engine as any).removeIdentityFromLiveSync('did:example:alice');
      releaseBlocker();
      await Promise.all([blocker, queuedReconcile, draining]);

      expect(engine['_runtime'].hasTimer(aliceTimerKey)).toBe(false);
      expect(queuedReconcileRan).toBe(false);
      expect(engine['_runtime'].hasTimer(bobTimerKey)).toBe(true);
      expect((engine as any)._linkControllers.has(aliceController.linkKey)).toBe(false);
      engine['_runtime'].dispose();
    });

    it('removeIdentityFromLiveSync should be a safe no-op for a DID with no subscriptions or state', async () => {
      const engine = new SyncEngineLevel({ db });
      const bobController = activateTestLink(engine, 'did:example:bob^https://dwn.example.com', 'did:example:bob');
      bobController.setLiveSubscription({ close: sinon.stub() });
      bobController.setLocalSubscription({ close: sinon.stub() });

      await (engine as any).removeIdentityFromLiveSync('did:example:alice');

      expect(bobController.hasLiveSubscription).toBe(true);
      expect(bobController.hasLocalSubscription).toBe(true);
    });

    it('removeIdentityFromLiveSync should continue even if subscription close throws', async () => {
      const engine = new SyncEngineLevel({ db });

      const closeThrows = sinon.stub().rejects(new Error('close boom'));
      const closeOk = sinon.stub().resolves();
      const first = activateTestLink(engine, 'did:example:alice^https://dwn1.example.com', 'did:example:alice', 'https://dwn1.example.com');
      const second = activateTestLink(engine, 'did:example:alice^https://dwn2.example.com', 'did:example:alice', 'https://dwn2.example.com');
      first.setLiveSubscription({ close: closeThrows });
      second.setLiveSubscription({ close: closeOk });

      await (engine as any).removeIdentityFromLiveSync('did:example:alice');

      expect(closeThrows.calledOnce).toBe(true);
      expect(closeOk.calledOnce).toBe(true);
      expect((engine as any)._linkControllers.size).toBe(0);
    });

    it('removeIdentityFromLiveSync should remove all links for an identity with multiple endpoints', async () => {
      const engine = new SyncEngineLevel({ db });

      const close1 = sinon.stub().resolves();
      const close2 = sinon.stub().resolves();
      const first = activateTestLink(engine, 'did:example:alice^https://dwn1.example.com', 'did:example:alice', 'https://dwn1.example.com');
      const second = activateTestLink(engine, 'did:example:alice^https://dwn2.example.com', 'did:example:alice', 'https://dwn2.example.com');
      first.setLiveSubscription({ close: close1 });
      first.setLocalSubscription({ close: close1 });
      second.setLiveSubscription({ close: close2 });
      second.setLocalSubscription({ close: close2 });

      await (engine as any).removeIdentityFromLiveSync('did:example:alice');

      expect(close1.callCount).toBe(2);
      expect(close2.callCount).toBe(2);
      expect((engine as any)._linkControllers.size).toBe(0);
    });

    // --- addIdentityToLiveSync ---

    it('addIdentityToLiveSync should be a no-op when identity has no DWN endpoints', async () => {
      const engine = new SyncEngineLevel({ db });
      const mockAgent = {
        dwn: { getRemoteDwnEndpointUrls: sinon.stub().resolves([]) },
      };
      (engine as any)._agent = mockAgent;

      const openPullStub = sinon.stub(engine as any, 'openLivePullSubscription').resolves();
      const openPushStub = sinon.stub(engine as any, 'openLocalPushSubscription').resolves();

      await (engine as any).addIdentityToLiveSync('did:example:no-endpoints', { modules: [] });

      expect(openPullStub.called).toBe(false);
      expect(openPushStub.called).toBe(false);
    });

    it('addIdentityToLiveSync should create one module-set target when modules are specified', async () => {
      const engine = new SyncEngineLevel({ db });
      const mockAgent = {
        dwn: { getRemoteDwnEndpointUrls: sinon.stub().resolves(['https://dwn.example.com']) },
      };
      (engine as any)._agent = mockAgent;

      const getOrCreateLinkStub = sinon.stub().callsFake(async (params: any) => ({
        tenantDid          : 'did:example:module',
        remoteEndpoint     : 'https://dwn.example.com',
        projectionId       : 'projection-1',
        authorizationEpoch : params.authorizationEpoch,
        authorization      : params.authorization,
        scope              : params.scope,
        status             : 'initializing',
        pull               : {},
        push               : {},
        connectivity       : 'unknown',
      }));
      sinon.stub(engine as any, 'replicationLinkStore').get(() => ({
        getOrCreateLink : getOrCreateLinkStub,
        setStatus       : sinon.stub().resolves(),
      }));
      sinon.stub(engine as any, 'openLivePullSubscription').resolves(true);
      sinon.stub(engine as any, 'openLocalPushSubscription').resolves(true);
      sinon.stub(engine as any, 'establishLinkBaseline').resolves();

      await (engine as any).addIdentityToLiveSync('did:example:module', {
        modules: ['https://module1.example', 'https://module2.example'],
      });

      expect(getOrCreateLinkStub.calledOnce).toBe(true);
      expect(getOrCreateLinkStub.firstCall.args[0].scope).toEqual({
        kind    : 'moduleSet',
        modules : ['https://module1.example', 'https://module2.example'],
      });
      expect(getOrCreateLinkStub.firstCall.args[0].authorization).toEqual({ kind: 'owner' });
    });

    it('addIdentityToLiveSync should create a full-tenant link when modules is all', async () => {
      const engine = new SyncEngineLevel({ db });
      const mockAgent = {
        dwn: { getRemoteDwnEndpointUrls: sinon.stub().resolves(['https://dwn.example.com']) },
      };
      (engine as any)._agent = mockAgent;

      const getOrCreateLinkStub = sinon.stub().callsFake(async (params: any) => ({
        tenantDid          : 'did:example:full',
        remoteEndpoint     : 'https://dwn.example.com',
        projectionId       : 'projection-full',
        authorizationEpoch : params.authorizationEpoch,
        authorization      : params.authorization,
        scope              : params.scope,
        status             : 'initializing',
        pull               : {},
        push               : {},
        connectivity       : 'unknown',
      }));
      sinon.stub(engine as any, 'replicationLinkStore').get(() => ({
        getOrCreateLink : getOrCreateLinkStub,
        setStatus       : sinon.stub().resolves(),
      }));
      sinon.stub(engine as any, 'openLivePullSubscription').resolves(true);
      sinon.stub(engine as any, 'openLocalPushSubscription').resolves(true);
      sinon.stub(engine as any, 'establishLinkBaseline').resolves();

      await (engine as any).addIdentityToLiveSync('did:example:full', { modules: 'all' });

      expect(getOrCreateLinkStub.calledOnce).toBe(true);
      expect(getOrCreateLinkStub.firstCall.args[0].scope).toEqual({ kind: 'full' });
    });

    it('addIdentityToLiveSync should close pull subscription if push subscription fails', async () => {
      const engine = new SyncEngineLevel({ db });
      const mockAgent = {
        dwn: { getRemoteDwnEndpointUrls: sinon.stub().resolves(['https://dwn.example.com']) },
      };
      (engine as any)._agent = mockAgent;

      sinon.stub(engine as any, 'replicationLinkStore').get(() => ({
        getOrCreateLink: sinon.stub().callsFake(async (params: any) => ({
          tenantDid          : 'did:example:pushfail',
          remoteEndpoint     : 'https://dwn.example.com',
          projectionId       : 'projection-1',
          authorizationEpoch : params.authorizationEpoch,
          authorization      : params.authorization,
          scope              : { kind: 'full' },
          status             : 'initializing',
          pull               : {},
          push               : {},
          connectivity       : 'unknown',
        })),
        setStatus: sinon.stub().resolves(),
      }));

      const pullCloseSpy = sinon.stub().resolves();
      sinon.stub(engine as any, 'openLivePullSubscription').callsFake(async (target: any) => {
        (engine as any).getLinkController(target.linkKey).setLiveSubscription({ close: pullCloseSpy });
        return true;
      });
      sinon.stub(engine as any, 'openLocalPushSubscription').rejects(new Error('push subscription boom'));

      await (engine as any).addIdentityToLiveSync('did:example:pushfail', { modules: 'all' });

      expect(pullCloseSpy.calledOnce).toBe(true);
      expect([...((engine as any)._linkControllers.keys())].some(
        (key: string) => key.startsWith('did:example:pushfail^https://dwn.example.com^projection-1^')
      )).toBe(false);
    });

    it('addIdentityToLiveSync should schedule a Retry-After reattempt instead of failing permanently on a rate-limit', async () => {
      const engine = new SyncEngineLevel({ db });
      const mockAgent = {
        dwn: { getRemoteDwnEndpointUrls: sinon.stub().resolves(['https://dwn.example.com']) },
      };
      (engine as any)._agent = mockAgent;

      sinon.stub(engine as any, 'replicationLinkStore').get(() => ({
        getOrCreateLink: sinon.stub().callsFake(async (params: any) => ({
          tenantDid          : 'did:example:ratelimited',
          remoteEndpoint     : 'https://dwn.example.com',
          projectionId       : 'projection-1',
          authorizationEpoch : params.authorizationEpoch,
          authorization      : params.authorization,
          scope              : { kind: 'full' },
          status             : 'initializing',
          pull               : {},
          push               : {},
          connectivity       : 'unknown',
        })),
        setStatus: sinon.stub().resolves(),
      }));

      // The remote DWN rate-limits the MessagesSubscribe with a long Retry-After
      // so the reattempt does not fire during the assertions.
      const openPullStub = sinon.stub(engine as any, 'openLivePullSubscription').rejects(new RateLimitError(60));
      sinon.stub(engine as any, 'openLocalPushSubscription').resolves();

      await (engine as any).addIdentityToLiveSync('did:example:ratelimited', { modules: 'all' });

      // The half-open link is dropped, not left live...
      expect(engine.hasActiveSubscriptions).toBe(false);
      expect((engine as any)._linkControllers.size).toBe(0);
      // ...and a Retry-After reattempt is scheduled (arming replaces any
      // pending timer for the key, so a 429 burst coalesces to one).
      expect((engine as any)._runtime.hasTimers((key: string) => key.startsWith('linkInitRetry:'))).toBe(true);
      expect(openPullStub.calledOnce).toBe(true);

      // Cancel the pending timer so it does not fire against a torn-down engine.
      (engine as any)._runtime.cancelTimers((key: string) => key.startsWith('linkInitRetry:'));
    });

    it('addIdentityToLiveSync should establish live sync when the reattempt succeeds after the Retry-After window', async () => {
      const engine = new SyncEngineLevel({ db });
      const mockAgent = {
        dwn: { getRemoteDwnEndpointUrls: sinon.stub().resolves(['https://dwn.example.com']) },
      };
      (engine as any)._agent = mockAgent;

      sinon.stub(engine as any, 'replicationLinkStore').get(() => ({
        getOrCreateLink: sinon.stub().callsFake(async (params: any) => ({
          tenantDid          : 'did:example:ratelimited-recover',
          remoteEndpoint     : 'https://dwn.example.com',
          projectionId       : 'projection-1',
          authorizationEpoch : params.authorizationEpoch,
          authorization      : params.authorization,
          scope              : { kind: 'full' },
          status             : 'initializing',
          pull               : {},
          push               : {},
          connectivity       : 'unknown',
        })),
        setStatus: sinon.stub().resolves(),
      }));

      // Rate-limited on the first attempt, succeeds on the scheduled reattempt.
      const openPullStub = sinon.stub(engine as any, 'openLivePullSubscription');
      openPullStub.onFirstCall().rejects(new RateLimitError(1));
      openPullStub.onSecondCall().resolves(true);
      sinon.stub(engine as any, 'openLocalPushSubscription').resolves(true);
      sinon.stub(engine as any, 'establishLinkBaseline').resolves();

      await (engine as any).addIdentityToLiveSync('did:example:ratelimited-recover', { modules: 'all' });
      expect((engine as any)._linkControllers.size).toBe(0);

      // Wait for the 1s Retry-After timer to fire and re-establish the link.
      await new Promise(resolve => setTimeout(resolve, 1400));

      expect(openPullStub.callCount).toBe(2);
      expect((engine as any)._linkControllers.size).toBe(1);
      expect((engine as any)._runtime.hasTimers((key: string) => key.startsWith('linkInitRetry:'))).toBe(false);
    });

    it('records a durable recovery error and degrades remote status when live subscription rejects with 401 inactive tenant', async () => {
      const tenantDid = 'did:example:unregistered-401';
      const remoteEndpoint = 'https://dev.dwn.example.com';
      const engine = new SyncEngineLevel({ db });
      await engine.setIdentityOptions({
        did     : tenantDid,
        options : { modules: 'all' },
      });

      const target = {
        did                : tenantDid,
        dwnUrl             : remoteEndpoint,
        scope              : { kind: 'full' as const },
        authorization      : { kind: 'owner' as const },
        authorizationEpoch : 'owner-epoch',
        projectionId       : 'projection-401',
      };
      const link = await (engine as any).replicationLinkStore.getOrCreateLink({
        tenantDid          : target.did,
        remoteEndpoint     : target.dwnUrl,
        scope              : target.scope,
        authorization      : target.authorization,
        authorizationEpoch : target.authorizationEpoch,
      });
      const controller = (engine as any).activateLink((engine as any).getReplicationLinkKey(target, link), link);
      const inactiveError = new Error(
        `SyncEngineLevel: MessagesSubscribe failed for ${tenantDid} -> ${remoteEndpoint}: 401 DID ${tenantDid} is not an active tenant.`,
      );

      await expect(
        (engine as any).handleInitializeLinkTargetError(target, link, controller, inactiveError),
      ).rejects.toThrow('is not an active tenant');

      sinon.stub(engine as any, 'getCurrentLinkIdentityKeys').resolves(undefined);
      const status = await engine.getIdentitySyncStatus(tenantDid);
      expect(status.health).toMatchObject({ degradedLinkCount: 1, syncHealthy: false });
      expect(status.remotes).toEqual([
        expect.objectContaining({
          tenantDid,
          remoteEndpoint,
          connectivity : 'unknown',
          state        : 'degraded',
          lastError    : inactiveError.message,
        }),
      ]);
    });

    it('records a durable recovery error when controller-less reconciliation rejects with 401 not registered', async () => {
      const tenantDid = 'did:example:unregistered-oneshot-401';
      const remoteEndpoint = 'https://dwn.example.com';
      const engine = new SyncEngineLevel({ db });
      await engine.setIdentityOptions({
        did     : tenantDid,
        options : { modules: 'all' },
      });

      const target = {
        did                : tenantDid,
        dwnUrl             : remoteEndpoint,
        scope              : { kind: 'full' as const },
        authorization      : { kind: 'owner' as const },
        authorizationEpoch : 'owner-epoch',
        projectionId       : 'projection-oneshot-401',
      };
      const link = await (engine as any).replicationLinkStore.getOrCreateLink({
        tenantDid          : target.did,
        remoteEndpoint     : target.dwnUrl,
        scope              : target.scope,
        authorization      : target.authorization,
        authorizationEpoch : target.authorizationEpoch,
      });
      const notRegisteredError = new Error(
        `SyncDurableFeedReconciler: pull failed for ${tenantDid} -> ${remoteEndpoint}: 401 Not a registered tenant.`,
      );
      sinon.stub(engine as any, 'reconcileDurableTarget').rejects(notRegisteredError);

      await expect((engine as any).reconcileUnownedTarget(target, link)).rejects.toThrow('Not a registered tenant');

      sinon.stub(engine as any, 'getCurrentLinkIdentityKeys').resolves(undefined);
      const status = await engine.getIdentitySyncStatus(tenantDid);
      expect(status.health).toMatchObject({ degradedLinkCount: 1, syncHealthy: false });
      expect(status.remotes).toEqual([
        expect.objectContaining({
          tenantDid,
          remoteEndpoint,
          connectivity : 'unknown',
          state        : 'degraded',
          lastError    : notRegisteredError.message,
        }),
      ]);
    });
  });

  // ---------------------------------------------------------------------------
  // hasActiveSubscriptions
  // ---------------------------------------------------------------------------

  describe('hasActiveSubscriptions', () => {
    it('should return false when no subscriptions are open', () => {
      const engine = new SyncEngineLevel({ db });
      expect(engine.hasActiveSubscriptions).toBe(false);
    });

    it('should return true when live pull subscriptions are open', () => {
      const engine = new SyncEngineLevel({ db });
      const controller = activateTestLink(engine, 'k', 'did:example:a');
      controller.setLiveSubscription({ close: sinon.stub() });
      expect(engine.hasActiveSubscriptions).toBe(true);
    });

    it('should return false when only the integrity timer is active', () => {
      const engine = new SyncEngineLevel({ db });
      (engine as any)._runtime.armInterval('syncInterval', () => {}, 60_000);
      expect(engine.hasActiveSubscriptions).toBe(false);
      (engine as any)._runtime.dispose();
    });

    it('should return true when local push subscriptions are open', () => {
      const engine = new SyncEngineLevel({ db });
      const controller = activateTestLink(engine, 'k', 'did:example:a');
      controller.setLocalSubscription({ close: sinon.stub() });
      expect(engine.hasActiveSubscriptions).toBe(true);
    });

    it('should return false after all subscriptions are removed', () => {
      const engine = new SyncEngineLevel({ db });
      expect(engine.hasActiveSubscriptions).toBe(false);
    });

    it('should return false when only active links exist but no subscriptions', () => {
      const engine = new SyncEngineLevel({ db });
      activateTestLink(engine, 'some-key', 'did:example:a');
      expect(engine.hasActiveSubscriptions).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // setIdentityOptions — live subscription refresh
  // ---------------------------------------------------------------------------

  describe('setIdentityOptions — live subscription refresh', () => {
    it('should hot-remove and hot-add when updating options during live sync', async () => {
      const engine = new SyncEngineLevel({ db });
      await engine.setIdentityOptions({ did: 'did:example:update1', options: { modules: 'all' } });

      (engine as any)._runtime = new SyncRuntime(true);
      activateTestLink(engine, 'did:example:update1^https://dwn.example.com', 'did:example:update1');

      const hotRemoveStub = sinon.stub(engine as any, 'removeIdentityFromLiveSync').resolves();
      const hotAddStub = sinon.stub(engine as any, 'addIdentityToLiveSync').resolves(new Set());

      const newOptions = { modules: ['https://new-module.example'], delegateDid: 'did:example:delegate' };
      await engine.setIdentityOptions({ did: 'did:example:update1', options: newOptions });

      expect(hotRemoveStub.calledOnce).toBe(true);
      expect(hotAddStub.calledOnce).toBe(true);
      expect(hotAddStub.firstCall.args[1]).toEqual(newOptions);
      // hot-remove should be called before hot-add
      expect(hotRemoveStub.calledBefore(hotAddStub)).toBe(true);
    });

    it('should not hot-remove/add when updating options while sync is not live', async () => {
      const engine = new SyncEngineLevel({ db });
      await engine.setIdentityOptions({ did: 'did:example:update-idle', options: { modules: 'all' } });

      (engine as any)._runtime = new SyncRuntime();

      const hotRemoveStub = sinon.stub(engine as any, 'removeIdentityFromLiveSync').resolves();
      const hotAddStub = sinon.stub(engine as any, 'addIdentityToLiveSync').resolves(new Set());

      await engine.setIdentityOptions({ did: 'did:example:update-idle', options: { modules: ['https://new.example'] } });

      expect(hotRemoveStub.called).toBe(false);
      expect(hotAddStub.called).toBe(false);
    });

    it('should not hot-remove/add when identity has no active links (not yet syncing)', async () => {
      const engine = new SyncEngineLevel({ db });
      await engine.setIdentityOptions({ did: 'did:example:update-nolinks', options: { modules: 'all' } });

      (engine as any)._runtime = new SyncRuntime(true);
      // No active links for this DID

      const hotRemoveStub = sinon.stub(engine as any, 'removeIdentityFromLiveSync').resolves();
      const hotAddStub = sinon.stub(engine as any, 'addIdentityToLiveSync').resolves(new Set());

      await engine.setIdentityOptions({ did: 'did:example:update-nolinks', options: { modules: ['https://new.example'] } });

      expect(hotRemoveStub.called).toBe(false);
      expect(hotAddStub.called).toBe(false);
    });

    it('should persist new options even if not in live mode', async () => {
      const engine = new SyncEngineLevel({ db });
      await engine.setIdentityOptions({ did: 'did:example:persist-opts', options: { modules: 'all' } });

      const newOptions = { modules: ['https://persisted.example'] };
      await engine.setIdentityOptions({ did: 'did:example:persist-opts', options: newOptions });

      const stored = await engine.getIdentityOptions('did:example:persist-opts');
      expect(stored).toEqual(newOptions);
    });
  });

  // ---------------------------------------------------------------------------
  // remove-last-then-add scenario
  // ---------------------------------------------------------------------------

  describe('remove last identity, then add new one', () => {
    it('should hot-add the new identity even when no subscriptions remain', async () => {
      const engine = new SyncEngineLevel({ db });
      (engine as any)._runtime = new SyncRuntime(true);

      const hotAddStub = sinon.stub(engine as any, 'addIdentityToLiveSync').resolves(new Set());

      await engine.setIdentityOptions({ did: 'did:example:after-last-removed', options: { modules: 'all' } });

      // Hot-add should fire because the runtime mode is 'live'.
      expect(hotAddStub.calledOnce).toBe(true);
    });

    it('hasActiveSubscriptions should return false after last identity removed', () => {
      const engine = new SyncEngineLevel({ db });
      // Timer left over from live mode, but no subscriptions.
      (engine as any)._runtime.armInterval('syncInterval', () => {}, 60_000);

      expect(engine.hasActiveSubscriptions).toBe(false);

      (engine as any)._runtime.dispose();
    });
  });

  // ---------------------------------------------------------------------------
  // stopSync disposes the runtime (mode undefined) — setIdentityOptions after stop must not hot-add
  // ---------------------------------------------------------------------------

  describe('setIdentityOptions after stopSync', () => {
    it('should not hot-add when sync was explicitly stopped', async () => {
      const engine = new SyncEngineLevel({ db });

      // Simulate a live sync session that was explicitly stopped.
      (engine as any)._runtime = new SyncRuntime(true);
      await engine.stopSync();

      const hotAddStub = sinon.stub(engine as any, 'addIdentityToLiveSync').resolves(new Set());

      await engine.setIdentityOptions({ did: 'did:example:after-stop', options: { modules: 'all' } });

      // The runtime mode dies with stopSync's disposal, so no hot-add.
      expect(hotAddStub.called).toBe(false);
    });

    it('should remove a registration after stopping without restarting sync', async () => {
      const engine = new SyncEngineLevel({ db });
      await engine.setIdentityOptions({ did: 'did:example:stop-then-unreg', options: { modules: 'all' } });

      (engine as any)._runtime = new SyncRuntime(true);
      await engine.stopSync();

      const stoppedRuntime = engine['_runtime'];

      await engine.removeIdentity('did:example:stop-then-unreg');

      expect(await engine.getIdentityOptions('did:example:stop-then-unreg')).toBeUndefined();
      expect(engine['_runtime']).toBe(stoppedRuntime);
      expect(engine.hasActiveSubscriptions).toBe(false);
    });
  });

  // ---------------------------------------------------------------------------
  // removeIdentityFromLiveSync clears in-flight repair state
  // ---------------------------------------------------------------------------

  describe('removeIdentityFromLiveSync — in-flight repair disposal', () => {
    it('should discard the target DID controller without disturbing another link executor', async () => {
      const engine = new SyncEngineLevel({ db });
      const aliceKey = 'did:example:alice^https://dwn.example.com^scope1';
      const bobKey = 'did:example:bob^https://dwn.example.com^scope1';
      const aliceController = activateTestLink(engine, aliceKey, 'did:example:alice');
      const bobController = activateTestLink(engine, bobKey, 'did:example:bob');
      let releaseAlice!: () => void;
      let aliceStarted!: () => void;
      const aliceStartedGate = new Promise<void>((resolve) => { aliceStarted = resolve; });
      aliceController.markReplicationReady();
      bobController.markReplicationReady();
      const aliceRepair = aliceController.executor.enqueue(async (): Promise<void> => {
        aliceStarted();
        await new Promise<void>((resolve) => { releaseAlice = resolve; });
      });
      let releaseBob!: () => void;
      let bobStarted!: () => void;
      const bobStartedGate = new Promise<void>((resolve) => { bobStarted = resolve; });
      const bobRepair = bobController.executor.enqueue(async (): Promise<void> => {
        bobStarted();
        await new Promise<void>((resolve) => { releaseBob = resolve; });
      });
      const aliceDrain = aliceController.executor.drain(async (): Promise<void> => {});
      const bobDrain = bobController.executor.drain(async (): Promise<void> => {});

      await Promise.all([aliceStartedGate, bobStartedGate]);
      await (engine as any).removeIdentityFromLiveSync('did:example:alice');

      expect((engine as any)._linkControllers.has(aliceKey)).toBe(false);
      const survivingBob = (engine as any)._linkControllers.get(bobKey);
      let joinedRan = false;
      const bobFollowUp = survivingBob.executor.enqueue(async (): Promise<void> => { joinedRan = true; });

      releaseAlice();
      releaseBob();
      await Promise.all([aliceRepair, bobRepair, aliceDrain, bobDrain, bobFollowUp]);
      expect(joinedRan).toBe(true);
    });

  });
});
