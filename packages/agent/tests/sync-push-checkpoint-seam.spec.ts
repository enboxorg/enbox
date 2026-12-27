import type { ProgressToken, SubscriptionMessage } from '@enbox/dwn-sdk-js';

import type { ReplicationLinkState } from '../src/types/sync.js';
import type { SyncDurableFeedQuery } from '../src/sync-durable-feed-reconciler.js';
import type { SyncLinkController } from '../src/sync-link-controller.js';

import { DwnErrorCode } from '@enbox/dwn-sdk-js';
import { Level } from 'level';
import sinon from 'sinon';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';

import { buildLinkKey } from '../src/sync-link-key.js';
import { SyncEngineLevel } from '../src/sync-engine-level.js';
import { syncTargetFromLink } from '../src/sync-target-resolver.js';

const DID = 'did:example:seam-alice';
const REMOTE = 'https://seam.dwn.example.com';
const TEST_DB_LOCATION = '__TESTDATA__/sync-push-checkpoint-seam-spec';

function token(position: number): ProgressToken {
  return { epoch: 'epoch', messageCid: `cid-${position}`, position: String(position), streamId: 'stream' };
}

function event(position: number): Extract<SubscriptionMessage, { type: 'event' }> {
  return {
    cursor : token(position),
    event  : { message: {} as never },
    type   : 'event',
  };
}

type OwnerLinkIdentity = {
  authorization: { kind: 'owner' };
  authorizationEpoch: string;
  remoteEndpoint: string;
  scope: { kind: 'full' };
  tenantDid: string;
};

async function createLiveLink(
  engine: SyncEngineLevel,
  remoteEndpoint = REMOTE,
  pushCursor?: ProgressToken,
): Promise<{
  controller: SyncLinkController;
  identity: OwnerLinkIdentity;
  link: ReplicationLinkState;
  linkKey: string;
}> {
  const identity: OwnerLinkIdentity = {
    authorization      : { kind: 'owner' },
    authorizationEpoch : 'owner-epoch',
    remoteEndpoint,
    scope              : { kind: 'full' },
    tenantDid          : DID,
  };
  const link: ReplicationLinkState = await (engine as any).replicationLinkStore.getOrCreateLink(identity);
  if (pushCursor !== undefined) {
    link.push.contiguousAppliedToken = pushCursor;
    await (engine as any).replicationLinkStore.persistCheckpoint(link, 'push');
  }
  await (engine as any).replicationLinkStore.setStatus(link, 'live');
  const linkKey = buildLinkKey(DID, remoteEndpoint, link.projectionId, link.authorizationEpoch);
  const controller: SyncLinkController = (engine as any).activateLink(linkKey, link);
  controller.markReplicationReady();
  return { controller, identity, link, linkKey };
}

describe('SyncEngineLevel — durable push replay seam', () => {
  let db: Level<string, string>;

  beforeAll(async () => {
    db = new Level<string, string>(TEST_DB_LOCATION);
    await db.clear();
  });

  afterEach(async () => {
    sinon.restore();
    if (db.status === 'closed') {
      db = new Level<string, string>(TEST_DB_LOCATION);
    }
    await db.clear();
  });

  afterAll(async () => {
    if (db.status !== 'closed') {
      await db.close();
    }
  });

  it('uses local events only as wakes and resumes a settled push prefix after storage restart', async () => {
    const engine = new SyncEngineLevel({ db });
    const durableCursor = token(1);
    const { controller, identity, linkKey } = await createLiveLink(engine, REMOTE, durableCursor);

    const entries = [
      { seq: '2', messageCid: 'cid-2', isLatestBaseState: true },
      { seq: '3', messageCid: 'cid-3', isLatestBaseState: true },
      { seq: '4', messageCid: 'cid-4', isLatestBaseState: true },
    ];
    const replayQueries: SyncDurableFeedQuery[] = [];
    sinon.stub(engine as any, 'queryDurableFeed').callsFake(async (query: SyncDurableFeedQuery) => {
      replayQueries.push(query);
      return {
        cursor      : token(4),
        drained     : true,
        entries,
        fingerprint : 'local-feed-at-4',
        status      : { code: 200, detail: 'OK' },
      };
    });
    const pushLocalPage = sinon.stub(engine as any, 'pushLocalFeedPage').resolves({
      failedEntry : entries[2],
      failures    : [{ cid: 'cid-4', detail: 'remote storage unavailable', kind: 'Deferred', reason: 'storage' }],
      kind        : 'failed',
    });
    sinon.stub(engine as any, 'probeQuotaBlocksForTarget').resolves();

    // EOSE is control information, not a push wake.
    await (engine as any).handleLocalPushMessage(
      controller,
      (): boolean => false,
      { cursor: token(98), type: 'eose' },
    );
    expect(replayQueries).toHaveLength(0);

    // The event cursor is deliberately far ahead. It only wakes a durable
    // pass; the pass resumes from the persisted checkpoint instead.
    await (engine as any).handleLocalPushMessage(controller, (): boolean => false, event(99));

    expect(replayQueries.map(({ cursor }) => cursor)).toEqual([durableCursor]);
    expect(pushLocalPage.firstCall.args[1]).toEqual(entries);
    expect(controller.link.push.contiguousAppliedToken).toEqual(token(3));
    const persistedAfterFailure = await (engine as any).replicationLinkStore.getOrCreateLink(identity);
    expect(persistedAfterFailure.push.contiguousAppliedToken).toEqual(token(3));

    await engine.close();
    expect(db.status).toBe('closed');
    db = new Level<string, string>(TEST_DB_LOCATION);
    await db.open();

    const restartedEngine = new SyncEngineLevel({ db });
    const restoredAfterRestart = await (restartedEngine as any).replicationLinkStore.getOrCreateLink(identity);
    expect(restoredAfterRestart.push.contiguousAppliedToken).toEqual(token(3));
    const restartedController = (restartedEngine as any).activateLink(linkKey, restoredAfterRestart);
    restartedController.markReplicationReady();
    const restartedReplayQueries: SyncDurableFeedQuery[] = [];
    sinon.stub(restartedEngine as any, 'queryDurableFeed').callsFake(async (query: SyncDurableFeedQuery) => {
      restartedReplayQueries.push(query);
      return {
        cursor      : token(4),
        drained     : true,
        entries     : [entries[2]],
        fingerprint : 'local-feed-at-4',
        status      : { code: 200, detail: 'OK' },
      };
    });
    const restartedPushLocalPage = sinon.stub(restartedEngine as any, 'pushLocalFeedPage')
      .resolves({ kind: 'processed' });
    sinon.stub(restartedEngine as any, 'probeQuotaBlocksForTarget').resolves();

    // A remote-mode local DWN reconnect may have skipped writes while its
    // socket was down. The reconnect notification is also only a wake: it
    // replays from durable progress rather than trusting transport state.
    await (restartedEngine as any).handleLocalPushMessage(
      restartedController,
      (): boolean => false,
      { type: 'reconnected' },
    );

    expect(replayQueries.map(({ cursor }) => cursor)).toEqual([durableCursor]);
    expect(restartedReplayQueries.map(({ cursor }) => cursor)).toEqual([token(3)]);
    expect(restartedPushLocalPage.firstCall.args[1]).toEqual([entries[2]]);
    expect(restartedController.link.push.contiguousAppliedToken).toEqual(token(4));
    const persistedAfterSuccess = await (restartedEngine as any).replicationLinkStore.getOrCreateLink(identity);
    expect(persistedAfterSuccess.push.contiguousAppliedToken).toEqual(token(4));

    await restartedEngine.close();
  });

  it('repairs a failed local subscription recovery and pauses terminal authorization failures', async () => {
    const engine = new SyncEngineLevel({ db });
    const { controller, link, linkKey } = await createLiveLink(engine);
    const repair = sinon.stub(engine['_linkRecoveryCoordinator'], 'transitionToRepairing').resolves();
    const pause = sinon.stub(engine as any, 'transitionToPaused').resolves();
    sinon.stub(console, 'warn');

    await (engine as any).handleLocalPushMessage(controller, (): boolean => false, {
      cursor : token(2),
      error  : { code: 'SubscriptionRecoveryFailed', detail: 'socket recovery failed' },
      type   : 'error',
    });
    expect(repair.calledOnceWithExactly(controller)).toBe(true);
    expect(pause.notCalled).toBe(true);

    await (engine as any).handleLocalPushMessage(controller, (): boolean => false, {
      cursor : token(2),
      error  : { code: DwnErrorCode.MessagesSubscribeDeliveryAuthorizationFailed, detail: 'grant revoked' },
      type   : 'error',
    });
    expect(pause.calledOnceWithExactly(linkKey, link)).toBe(true);
    expect(repair.calledOnce).toBe(true);

    await controller.dispose();
  });

  it('still pushes recently-pulled entries during durable reconciliation and holds the checkpoint on failure', async () => {
    const engine = new SyncEngineLevel({ db });
    const durableCursor = token(1);
    const { identity, link } = await createLiveLink(engine, REMOTE, durableCursor);
    const target = syncTargetFromLink(link);

    const entry = { seq: '2', messageCid: 'cid-2', isLatestBaseState: true };
    (engine as any)._echoSuppressor.trackPulled(DID, entry.messageCid, REMOTE);

    sinon.stub(engine as any, 'queryDurableFeed').resolves({
      cursor      : token(2),
      drained     : true,
      entries     : [entry],
      fingerprint : 'local-feed-at-2',
      status      : { code: 200, detail: 'OK' },
    });
    sinon.stub(engine as any, 'probeQuotaBlocksForTarget').resolves();

    const failure = { cid: 'cid-2', detail: 'remote storage unavailable', kind: 'Deferred', reason: 'storage' };
    const pushFeedEntry = sinon.stub();
    pushFeedEntry.onFirstCall().resolves({
      acknowledged : [],
      failed       : [failure],
      succeeded    : [],
    });
    pushFeedEntry.onSecondCall().resolves({
      acknowledged : [{ cid: 'cid-2', resolution: 'duplicate' }],
      failed       : [],
      succeeded    : ['cid-2'],
    });
    sinon.stub(engine as any, 'createRemoteApplyPushContext').returns({ pushFeedEntry });

    // A durable push pass must verify the entry with the remote even when it
    // is in the in-memory echo cache, and must not advance the checkpoint when
    // remote push fails.
    const failedResult = await (engine as any)._durableFeedReconciler.push(target, link);

    expect(failedResult).toEqual({ pushFailures: [failure] });
    expect(pushFeedEntry.calledOnce).toBe(true);
    expect(pushFeedEntry.firstCall.args[0]).toEqual(entry);
    expect(link.push.contiguousAppliedToken).toEqual(durableCursor);
    expect((await (engine as any).replicationLinkStore.getOrCreateLink(identity)).push.contiguousAppliedToken).toEqual(durableCursor);

    // Once the remote confirms the entry, the durable push checkpoint advances.
    const settledResult = await (engine as any)._durableFeedReconciler.push(target, link);

    expect(settledResult).toEqual({ localFingerprint: 'local-feed-at-2', pushFailures: [] });
    expect(pushFeedEntry.calledTwice).toBe(true);
    expect(link.push.contiguousAppliedToken).toEqual(token(2));
    expect((await (engine as any).replicationLinkStore.getOrCreateLink(identity)).push.contiguousAppliedToken).toEqual(token(2));

    await engine.close();
  });

  it('suppresses live push wakes only for recently-pulled events on the source endpoint', async () => {
    const otherRemote = 'https://other.dwn.example.com';
    const engine = new SyncEngineLevel({ db });
    const durableCursor = token(1);
    const { controller: sourceController, identity: sourceIdentity } = await createLiveLink(engine, REMOTE, durableCursor);
    const { controller: siblingController } = await createLiveLink(engine, otherRemote, durableCursor);

    const sourceRequest = sinon.spy(sourceController.executor, 'request');
    const siblingRequest = sinon.spy(siblingController.executor, 'request');
    const resume = sinon.stub(engine['_linkRecoveryCoordinator'], 'resume').resolves();

    (engine as any)._echoSuppressor.trackPulled(DID, 'cid-2', REMOTE);
    (engine as any)._echoSuppressor.trackPulled(DID, 'cid-3', REMOTE);

    // Event carrying top-level messageCid for a recently-pulled CID on the same endpoint is suppressed.
    await (engine as any).handleLocalPushMessage(sourceController, (): boolean => false, {
      ...event(2),
      messageCid: 'cid-2',
    });
    // Event carrying messageCid only on cursor is also suppressed for the same endpoint.
    await (engine as any).handleLocalPushMessage(sourceController, (): boolean => false, event(3));

    expect(sourceRequest.notCalled).toBe(true);
    expect(resume.notCalled).toBe(true);
    expect(sourceController.link.push.contiguousAppliedToken).toEqual(durableCursor);
    expect((await (engine as any).replicationLinkStore.getOrCreateLink(sourceIdentity)).push.contiguousAppliedToken).toEqual(durableCursor);

    // A sibling endpoint link still wakes to push the same pulled CID.
    await (engine as any).handleLocalPushMessage(siblingController, (): boolean => false, {
      ...event(2),
      messageCid: 'cid-2',
    });
    expect(siblingRequest.calledOnceWithExactly('push')).toBe(true);
    expect(resume.calledOnceWithExactly(siblingController)).toBe(true);

    // A non-pulled CID on the source endpoint still wakes push.
    await (engine as any).handleLocalPushMessage(sourceController, (): boolean => false, event(4));
    expect(sourceRequest.calledOnceWithExactly('push')).toBe(true);
    expect(resume.calledTwice).toBe(true);
    expect(resume.secondCall.calledWithExactly(sourceController)).toBe(true);

    // An event without any messageCid and a reconnected notification are never suppressed.
    await (engine as any).handleLocalPushMessage(sourceController, (): boolean => false, {
      cursor : { epoch: 'epoch', position: '5', streamId: 'stream' },
      event  : { message: {} as never },
      type   : 'event',
    });
    await (engine as any).handleLocalPushMessage(sourceController, (): boolean => false, { type: 'reconnected' });
    expect(sourceRequest.callCount).toBe(3);
    expect(sourceRequest.alwaysCalledWithExactly('push')).toBe(true);

    await engine.close();
  });
});
