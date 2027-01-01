import type { SyncTarget } from '../src/sync-target-resolver.js';

import sinon from 'sinon';

import { afterEach, describe, expect, it } from 'bun:test';

import { buildLinkKey } from '../src/sync-link-key.js';
import { SyncEngineLevel } from '../src/sync-engine-level.js';
import { SyncLinkController } from '../src/sync-link-controller.js';

function makeTarget(did: string, dwnUrl = 'https://dwn.example'): SyncTarget {
  return {
    did,
    dwnUrl,
    scope              : { kind: 'full' },
    authorization      : { kind: 'owner' },
    authorizationEpoch : 'owner-epoch',
    projectionId       : 'projection-id',
  };
}

async function waitFor(condition: () => boolean, label: string, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for: ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function setNavigatorOnLine(value: boolean): () => void {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { onLine: value } });
  return (): void => {
    if (original === undefined) {
      Reflect.deleteProperty(globalThis, 'navigator');
    } else {
      Object.defineProperty(globalThis, 'navigator', original);
    }
  };
}

function restoreProperty(key: string, original: PropertyDescriptor | undefined): void {
  if (original === undefined) {
    Reflect.deleteProperty(globalThis, key);
  } else {
    Object.defineProperty(globalThis, key, original);
  }
}

function ensureGlobalEventTarget(): () => void {
  if (typeof globalThis.addEventListener === 'function' && typeof globalThis.dispatchEvent === 'function') {
    return (): void => {};
  }
  const target = new EventTarget();
  const originalAdd = Object.getOwnPropertyDescriptor(globalThis, 'addEventListener');
  const originalRemove = Object.getOwnPropertyDescriptor(globalThis, 'removeEventListener');
  const originalDispatch = Object.getOwnPropertyDescriptor(globalThis, 'dispatchEvent');
  Object.defineProperty(globalThis, 'addEventListener', {
    configurable : true,
    value        : target.addEventListener.bind(target),
  });
  Object.defineProperty(globalThis, 'removeEventListener', {
    configurable : true,
    value        : target.removeEventListener.bind(target),
  });
  Object.defineProperty(globalThis, 'dispatchEvent', {
    configurable : true,
    value        : target.dispatchEvent.bind(target),
  });
  return (): void => {
    restoreProperty('addEventListener', originalAdd);
    restoreProperty('removeEventListener', originalRemove);
    restoreProperty('dispatchEvent', originalDispatch);
  };
}

describe('SyncEngineLevel browser online wake recovery', () => {
  const enginesToStop: SyncEngineLevel[] = [];
  const restores: Array<() => void> = [];

  afterEach(async () => {
    while (enginesToStop.length > 0) {
      await enginesToStop.pop()!.stopSync();
    }
    while (restores.length > 0) {
      restores.pop()!();
    }
    sinon.restore();
  });

  function createEngine(): SyncEngineLevel {
    restores.push(ensureGlobalEventTarget());
    const engine = new SyncEngineLevel({ agent: {} as any, db: {} as any });
    enginesToStop.push(engine);
    sinon.stub(engine as any, 'listFollowedSources').resolves([]);
    return engine;
  }

  it('re-initializes orphaned targets immediately on browser online without waiting for the settle interval', async () => {
    const engine = createEngine();
    const internal = engine as any;
    const target = makeTarget('did:example:boot-offline');

    sinon.stub(internal, 'getSyncTargets').resolves([target]);
    const initStub = sinon.stub(internal, 'initializeLinkTarget').resolves({ status: 'failed' });
    const refreshSpy = sinon.stub(internal, 'scheduleFollowedSourceRefresh');
    internal._followedSourceSnapshot.set('source-1', { modules: { 'https://example.com/mod': null } });

    // Simulate cold boot while offline with a 1-hour settle interval.
    const restoreOffline = setNavigatorOnLine(false);
    restores.push(restoreOffline);
    await engine.startSync({ interval: '1h' });
    expect(initStub.callCount).toBe(1);
    expect(internal._linkControllers.size).toBe(0);

    // Network returns: restore onLine=true and fire the browser 'online' event.
    restoreOffline();
    restores.pop();
    globalThis.dispatchEvent(new Event('online'));

    await waitFor(() => initStub.callCount === 2, 'online wake re-initializes orphaned target');
    expect(initStub.secondCall.calledWithExactly(target)).toBe(true);
    expect(refreshSpy.calledOnce).toBe(true);
  });

  it('skips active and rate-limited targets on online event so active links are not re-initialized', async () => {
    const engine = createEngine();
    const internal = engine as any;
    const activeTarget = makeTarget('did:example:active', 'https://active.example');
    const rateLimitedTarget = makeTarget('did:example:ratelimited', 'https://ratelimited.example');
    const orphanedTarget = makeTarget('did:example:orphaned', 'https://orphaned.example');

    sinon.stub(internal, 'getSyncTargets').resolves([activeTarget, rateLimitedTarget, orphanedTarget]);
    const initStub = sinon.stub(internal, 'initializeLinkTarget').resolves({ status: 'failed' });

    await engine.startSync({ interval: '1h' });
    initStub.resetHistory();

    // Mark activeTarget as owned by an active controller (simulating live/repairing/paused).
    const activeKey = buildLinkKey(
      activeTarget.did,
      activeTarget.dwnUrl,
      activeTarget.projectionId,
      activeTarget.authorizationEpoch,
    );
    internal._linkControllers.set(activeKey, new SyncLinkController(activeKey, {
      tenantDid          : activeTarget.did,
      remoteEndpoint     : activeTarget.dwnUrl,
      projectionId       : activeTarget.projectionId,
      authorizationEpoch : activeTarget.authorizationEpoch,
      scope              : activeTarget.scope,
      authorization      : activeTarget.authorization,
      status             : 'repairing',
      connectivity       : 'offline',
      pull               : {},
      push               : {},
    }));

    // Park rateLimitedTarget on the Retry-After ladder.
    const rateLimitedKey = buildLinkKey(
      rateLimitedTarget.did,
      rateLimitedTarget.dwnUrl,
      rateLimitedTarget.projectionId,
      rateLimitedTarget.authorizationEpoch,
    );
    internal.scheduleLinkInitRetry(rateLimitedTarget, rateLimitedKey, 60_000);

    globalThis.dispatchEvent(new Event('online'));
    await waitFor(() => initStub.callCount === 1, 'only orphaned target is re-initialized');

    expect(initStub.callCount).toBe(1);
    expect(initStub.firstCall.calledWithExactly(orphanedTarget)).toBe(true);
  });

  it('waits for an in-flight sync lock holder instead of dropping an online wake and coalesces bursts', async () => {
    const engine = createEngine();
    const internal = engine as any;
    const target = makeTarget('did:example:busy-lock');

    sinon.stub(internal, 'getSyncTargets').resolves([target]);
    const initStub = sinon.stub(internal, 'initializeLinkTarget').resolves({ status: 'failed' });

    await engine.startSync({ interval: '1h' });
    initStub.resetHistory();

    // Hold the exclusive sync lock when 'online' fires in a burst.
    expect(internal._lifecycle.tryAcquireSync()).toBe(true);
    globalThis.dispatchEvent(new Event('online'));
    globalThis.dispatchEvent(new Event('online'));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(initStub.callCount).toBe(0);

    internal._lifecycle.releaseSync();
    await waitFor(() => initStub.callCount === 1, 'queued online wake runs after lock release');
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(initStub.callCount).toBe(1);
  });

  it('ignores online events while navigator.onLine is still false and aborts wake if disposed mid-wait', async () => {
    const engine = createEngine();
    const internal = engine as any;
    const target = makeTarget('did:example:still-offline');

    sinon.stub(internal, 'getSyncTargets').resolves([target]);
    const initStub = sinon.stub(internal, 'initializeLinkTarget').resolves({ status: 'failed' });

    const restoreOffline = setNavigatorOnLine(false);
    restores.push(restoreOffline);

    await engine.startSync({ interval: '1h' });
    initStub.resetHistory();

    globalThis.dispatchEvent(new Event('online'));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(initStub.callCount).toBe(0);

    restoreOffline();
    restores.pop();

    // Hold the lock, trigger online wake, then stop sync before releasing the lock:
    // the wake must observe runtime.disposed and avoid re-initializing.
    expect(internal._lifecycle.tryAcquireSync()).toBe(true);
    globalThis.dispatchEvent(new Event('online'));
    await new Promise((resolve) => setTimeout(resolve, 15));
    const stopping = engine.stopSync();
    internal._lifecycle.releaseSync();
    await stopping;
    expect(initStub.callCount).toBe(0);
  });

  it('removes the online listener cleanly on stopSync() and does not duplicate across restarts', async () => {
    const engine = createEngine();
    const internal = engine as any;
    const target = makeTarget('did:example:lifecycle');

    sinon.stub(internal, 'getSyncTargets').resolves([target]);
    const initStub = sinon.stub(internal, 'initializeLinkTarget').resolves({ status: 'failed' });

    // Two sequential starts must dispose the first runtime's listener before installing the second.
    await engine.startSync({ interval: '1h' });
    await engine.startSync({ interval: '1h' });
    initStub.resetHistory();

    globalThis.dispatchEvent(new Event('online'));
    await waitFor(() => initStub.callCount === 1, 'single online wake after restart');
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(initStub.callCount).toBe(1);

    // Stopping sync removes the listener so later 'online' events do nothing.
    await engine.stopSync();
    initStub.resetHistory();

    globalThis.dispatchEvent(new Event('online'));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(initStub.callCount).toBe(0);
  });

  it('no-ops cleanly in non-browser runtimes without globalThis.addEventListener', async () => {
    const originalAdd = Object.getOwnPropertyDescriptor(globalThis, 'addEventListener');
    Object.defineProperty(globalThis, 'addEventListener', { configurable: true, value: undefined });
    restores.push(() => { restoreProperty('addEventListener', originalAdd); });

    const engine = new SyncEngineLevel({ agent: {} as any, db: {} as any });
    enginesToStop.push(engine);
    sinon.stub(engine as any, 'listFollowedSources').resolves([]);
    sinon.stub(engine as any, 'getSyncTargets').resolves([]);

    await engine.startSync({ interval: '1h' });
    await engine.stopSync();
  });

  it('latches an online event fired during pending discovery and drains it once startup settles', async () => {
    const engine = createEngine();
    const internal = engine as any;
    const target = makeTarget('did:example:discovery-race');

    let rejectDiscovery!: (err: Error) => void;
    const firstDiscovery = new Promise<SyncTarget[]>((_resolve, reject) => { rejectDiscovery = reject; });
    const targetsStub = sinon.stub(internal, 'getSyncTargets');
    targetsStub.onFirstCall().returns(firstDiscovery);
    targetsStub.onSecondCall().resolves([target]);
    const initStub = sinon.stub(internal, 'initializeLinkTarget').resolves({ status: 'failed' });

    const restoreOffline = setNavigatorOnLine(false);
    restores.push(restoreOffline);

    const starting = engine.startSync({ interval: '1h' });
    await waitFor(() => targetsStub.callCount === 1, 'initial discovery started');

    // Connectivity returns while discovery is still in flight; the wake must be
    // latched without starting a competing initialization before startup finishes.
    restoreOffline();
    restores.pop();
    globalThis.dispatchEvent(new Event('online'));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(targetsStub.callCount).toBe(1);
    expect(initStub.callCount).toBe(0);

    // First discovery fails; once startup settles, the latched wake drains immediately.
    rejectDiscovery(new Error('offline discovery failed'));
    await starting;

    await waitFor(() => initStub.callCount === 1, 'latched online wake runs after discovery failure');
    expect(targetsStub.callCount).toBe(2);
    expect(initStub.firstCall.calledWithExactly(target)).toBe(true);
  });

  it('latches an online event fired during a pending initial offline link attempt that then fails', async () => {
    const engine = createEngine();
    const internal = engine as any;
    const target = makeTarget('did:example:link-race');

    let finishFirstLink!: (result: { status: string }) => void;
    const firstLink = new Promise<{ status: string }>((resolve) => { finishFirstLink = resolve; });

    sinon.stub(internal, 'getSyncTargets').resolves([target]);
    const initStub = sinon.stub(internal, 'initializeLinkTarget');
    initStub.onFirstCall().returns(firstLink);
    initStub.onSecondCall().resolves({ status: 'failed' });

    const restoreOffline = setNavigatorOnLine(false);
    restores.push(restoreOffline);

    const starting = engine.startSync({ interval: '1h' });
    await waitFor(() => initStub.callCount === 1, 'initial offline link attempt started');

    // Browser reconnects while the initial offline link attempt is still pending.
    restoreOffline();
    restores.pop();
    globalThis.dispatchEvent(new Event('online'));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(initStub.callCount).toBe(1);

    // Initial link fails leaving zero active controllers; latched wake drains immediately.
    finishFirstLink({ status: 'failed' });
    await starting;

    await waitFor(() => initStub.callCount === 2, 'latched online wake retries orphaned target');
    expect(initStub.secondCall.calledWithExactly(target)).toBe(true);
  });

  it('does not drain a latched startup wake if connectivity drops offline again or runtime is disposed', async () => {
    const engine = createEngine();
    const internal = engine as any;
    const target = makeTarget('did:example:drop-latched');

    let finishFirstLink!: (result: { status: string }) => void;
    const firstLink = new Promise<{ status: string }>((resolve) => { finishFirstLink = resolve; });

    sinon.stub(internal, 'getSyncTargets').resolves([target]);
    const initStub = sinon.stub(internal, 'initializeLinkTarget');
    initStub.onFirstCall().returns(firstLink);
    initStub.onSecondCall().resolves({ status: 'failed' });

    const starting = engine.startSync({ interval: '1h' });
    await waitFor(() => initStub.callCount === 1, 'initial link started');

    // Fire online while starting, then go offline again before startup settles.
    globalThis.dispatchEvent(new Event('online'));
    const restoreOffline = setNavigatorOnLine(false);
    restores.push(restoreOffline);

    finishFirstLink({ status: 'failed' });
    await starting;
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(initStub.callCount).toBe(1);

    restoreOffline();
    restores.pop();

    // Now test runtime disposal while startup is in flight with a latched online wake.
    let finishSecondStart!: (result: { status: string }) => void;
    const secondStart = new Promise<{ status: string }>((resolve) => { finishSecondStart = resolve; });
    initStub.resetHistory();
    initStub.onFirstCall().returns(secondStart);
    initStub.onSecondCall().resolves({ status: 'failed' });

    const restarting = engine.startSync({ interval: '1h' });
    await waitFor(() => initStub.callCount === 1, 'restarted link started');
    globalThis.dispatchEvent(new Event('online'));
    internal._runtime.dispose();

    finishSecondStart({ status: 'failed' });
    await restarting;
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(initStub.callCount).toBe(1);
  });
});
