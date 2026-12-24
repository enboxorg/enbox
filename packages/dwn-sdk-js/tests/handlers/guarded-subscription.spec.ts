import type { EventSubscription, SubscriptionEvent, SubscriptionMessage } from '../../src/types/subscriptions.js';

import { describe, expect, it } from 'bun:test';

import { createGuardedSubscriptionHandler } from '../../src/handlers/guarded-subscription.js';
import { DwnErrorCode } from '../../src/core/dwn-error.js';

const timestamp = '2026-08-03T00:00:00.000000Z';

function subscriptionEvent(position: string): SubscriptionEvent {
  return {
    type   : 'event',
    cursor : {
      streamId : 'stream',
      epoch    : 'epoch',
      position,
    },
    event: {
      message: {
        descriptor: {
          interface        : 'Records',
          method           : 'Write',
          messageTimestamp : timestamp,
        },
      },
    },
  };
}

describe('createGuardedSubscriptionHandler', () => {
  it('should close once and suppress queued events after an async listener rejects', async () => {
    let closeCount = 0;
    let listenerCount = 0;
    let processCount = 0;
    let releaseListener!: () => void;
    let signalListenerStarted!: () => void;
    const listenerBlocked = new Promise<void>((resolve) => { releaseListener = resolve; });
    const listenerStarted = new Promise<void>((resolve) => { signalListenerStarted = resolve; });
    const subscription: EventSubscription = {
      id    : 'subscription',
      close : async (): Promise<void> => { closeCount++; },
    };
    const guarded = createGuardedSubscriptionHandler({
      listener: async (): Promise<void> => {
        listenerCount++;
        signalListenerStarted();
        await listenerBlocked;
        throw new Error('listener failed');
      },
      processEvent: async (event): Promise<SubscriptionEvent> => {
        processCount++;
        return event;
      },
    });
    await guarded.setSubscription(subscription);

    const firstDelivery = guarded.listener(subscriptionEvent('1'));
    const secondDelivery = guarded.listener(subscriptionEvent('2'));
    await listenerStarted;
    expect(listenerCount).toBe(1);
    releaseListener();
    await Promise.all([firstDelivery, secondDelivery]);

    expect(listenerCount).toBe(1);
    expect(processCount).toBe(1);
    expect(closeCount).toBe(1);
  });

  it('should close a subscription installed after an async catch-up listener rejects', async () => {
    let closeCount = 0;
    const guarded = createGuardedSubscriptionHandler({
      listener: async (): Promise<void> => {
        throw new Error('listener failed');
      },
      processEvent: async (event): Promise<SubscriptionEvent> => event,
    });

    await guarded.listener(subscriptionEvent('1'));
    await guarded.setSubscription({
      id    : 'subscription',
      close : async (): Promise<void> => { closeCount++; },
    });

    expect(closeCount).toBe(1);
  });

  for (const terminalError of [false, true]) {
    it(`should discard a ${terminalError ? 'terminal' : 'successful'} projection completed after cancellation`, async (): Promise<void> => {
      const controller = new AbortController();
      const delivered: SubscriptionMessage[] = [];
      let release!: () => void;
      let entered!: () => void;
      const blocked = new Promise<void>((resolve): void => { release = resolve; });
      const started = new Promise<void>((resolve): void => { entered = resolve; });
      let closes = 0;
      const guarded = createGuardedSubscriptionHandler({
        signal       : controller.signal,
        listener     : (message): void => { delivered.push(message); },
        processEvent : async (event, fail): Promise<SubscriptionEvent> => {
          entered();
          await blocked;
          if (terminalError) {
            fail(DwnErrorCode.MessagesSubscribeDeliveryFailed, 'late projection failure');
          }
          return event;
        },
      });
      const pending = guarded.listener(subscriptionEvent('1'));
      try {
        await started;
        controller.abort();
        release();
        await pending;
        await guarded.listener({ type: 'eose', cursor: subscriptionEvent('1').cursor });
        await guarded.setSubscription({
          id    : 'late-handle',
          close : async (): Promise<void> => { closes++; },
        });
        expect(delivered).toEqual([]);
        expect(closes).toBe(1);
      } finally {
        release();
        await pending;
      }
    });
  }

  it('should deliver a terminal projection error without waiting for subscription close', async () => {
    let closeCount = 0;
    let processCount = 0;
    let releaseClose!: () => void;
    const closeBlocked = new Promise<void>((resolve) => { releaseClose = resolve; });
    const delivered: SubscriptionMessage[] = [];
    const guarded = createGuardedSubscriptionHandler({
      listener     : async (message): Promise<void> => { delivered.push(message); },
      processEvent : async (_event, fail): Promise<undefined> => {
        processCount++;
        fail(DwnErrorCode.MessagesSubscribeDeliveryFailed, 'terminal delivery failure');
        return undefined;
      },
    });
    await guarded.setSubscription({
      id    : 'subscription',
      close : async (): Promise<void> => {
        closeCount++;
        await closeBlocked;
      },
    });

    let firstSettled = false;
    let secondSettled = false;
    const firstDelivery = Promise.resolve(guarded.listener(subscriptionEvent('1')))
      .then((): void => { firstSettled = true; });
    const secondDelivery = Promise.resolve(guarded.listener(subscriptionEvent('2')))
      .then((): void => { secondSettled = true; });

    try {
      for (let turn = 0; turn < 10 && (!firstSettled || !secondSettled); turn++) {
        await Promise.resolve();
      }

      expect(delivered).toEqual([{
        type   : 'error',
        cursor : subscriptionEvent('1').cursor,
        error  : {
          code   : DwnErrorCode.MessagesSubscribeDeliveryFailed,
          detail : 'terminal delivery failure',
        },
      }]);
      expect(firstSettled).toBe(true);
      expect(secondSettled).toBe(true);
      expect(processCount).toBe(1);
      expect(closeCount).toBe(1);
    } finally {
      releaseClose();
      await Promise.all([firstDelivery, secondDelivery]);
    }
  });

  it('should wait for an in-flight async listener before emitting a terminal error', async () => {
    let closeCount = 0;
    let inFlight = 0;
    let maxConcurrent = 0;
    const timeline: string[] = [];
    let releaseListener!: () => void;
    let signalListenerStarted!: () => void;
    const listenerBlocked = new Promise<void>((resolve): void => { releaseListener = resolve; });
    const listenerStarted = new Promise<void>((resolve): void => { signalListenerStarted = resolve; });

    const guarded = createGuardedSubscriptionHandler({
      setupMode : 'replay',
      listener  : async (message): Promise<void> => {
        inFlight++;
        maxConcurrent = Math.max(maxConcurrent, inFlight);
        timeline.push(`start:${message.type}`);
        if (message.type === 'event') {
          signalListenerStarted();
          await listenerBlocked;
        }
        timeline.push(`end:${message.type}`);
        inFlight--;
      },
      processEvent: async (event): Promise<SubscriptionEvent> => event,
    });
    await guarded.setSubscription({
      id    : 'subscription',
      close : async (): Promise<void> => { closeCount++; },
    });

    const firstEvent = subscriptionEvent('1');
    const firstDelivery = guarded.listener(firstEvent);
    await listenerStarted;

    const terminalDelivery = guarded.emitTerminalError(
      firstEvent.cursor,
      DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed,
      'public audience withdrawn',
    );
    for (let turn = 0; turn < 5; turn++) {
      await Promise.resolve();
    }
    expect(timeline).toEqual(['start:event']);
    expect(closeCount).toBe(1);

    releaseListener();
    await Promise.all([firstDelivery, terminalDelivery]);

    expect(maxConcurrent).toBe(1);
    expect(timeline).toEqual(['start:event', 'end:event', 'start:error', 'end:error']);
    expect(closeCount).toBe(1);
  });

  it('should skip emitting a terminal error if an in-flight async listener rejects', async () => {
    const deliveredTypes: string[] = [];
    let releaseListener!: () => void;
    let signalListenerStarted!: () => void;
    const listenerBlocked = new Promise<void>((resolve): void => { releaseListener = resolve; });
    const listenerStarted = new Promise<void>((resolve): void => { signalListenerStarted = resolve; });

    const guarded = createGuardedSubscriptionHandler({
      setupMode : 'replay',
      listener  : async (message): Promise<void> => {
        deliveredTypes.push(message.type);
        if (message.type === 'event') {
          signalListenerStarted();
          await listenerBlocked;
          throw new Error('in-flight listener failed');
        }
      },
      processEvent: async (event): Promise<SubscriptionEvent> => event,
    });
    await guarded.setSubscription({
      id    : 'subscription',
      close : async (): Promise<void> => {},
    });

    const firstEvent = subscriptionEvent('1');
    const firstDelivery = guarded.listener(firstEvent);
    await listenerStarted;

    const terminalDelivery = guarded.emitTerminalError(
      firstEvent.cursor,
      DwnErrorCode.RecordsSubscribeDeliveryAuthorizationFailed,
      'public audience withdrawn',
    );
    releaseListener();

    await expect(firstDelivery).rejects.toThrow('in-flight listener failed');
    await terminalDelivery;

    expect(deliveredTypes).toEqual(['event']);
    expect(guarded.listenerFailure).toBeDefined();
    expect((guarded.listenerFailure!.error as Error).message).toBe('in-flight listener failed');
  });

  it('should gate delivery in snapshot setup mode until openDelivery or discard on abortSetup', async () => {
    const deliveredOpen: SubscriptionMessage[] = [];
    let processCount = 0;
    const openGuard = createGuardedSubscriptionHandler({
      setupMode    : 'snapshot',
      listener     : (message): void => { deliveredOpen.push(message); },
      processEvent : async (event): Promise<SubscriptionEvent> => {
        processCount++;
        return event;
      },
    });
    const pendingOpen = openGuard.listener(subscriptionEvent('1'));
    for (let turn = 0; turn < 5; turn++) {
      await Promise.resolve();
    }
    expect(processCount).toBe(0);
    expect(deliveredOpen).toEqual([]);
    openGuard.openDelivery();
    await pendingOpen;
    expect(processCount).toBe(1);
    expect(deliveredOpen).toHaveLength(1);

    const deliveredAbort: SubscriptionMessage[] = [];
    let abortProcessCount = 0;
    let abortCloseCount = 0;
    const abortGuard = createGuardedSubscriptionHandler({
      setupMode    : 'snapshot',
      listener     : (message): void => { deliveredAbort.push(message); },
      processEvent : async (event): Promise<SubscriptionEvent> => {
        abortProcessCount++;
        return event;
      },
    });
    await abortGuard.setSubscription({
      id    : 'aborted-snapshot',
      close : async (): Promise<void> => { abortCloseCount++; },
    });
    const pendingAbort = abortGuard.listener(subscriptionEvent('2'));
    await abortGuard.abortSetup();
    await pendingAbort;
    expect(abortProcessCount).toBe(0);
    expect(deliveredAbort).toEqual([]);
    expect(abortCloseCount).toBe(1);
  });
});
