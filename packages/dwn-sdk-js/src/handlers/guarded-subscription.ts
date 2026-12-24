import type { DwnErrorCode } from '../core/dwn-error.js';
import type {
  EventSubscription,
  ProgressToken,
  SubscriptionEose,
  SubscriptionEvent,
  SubscriptionListener,
  SubscriptionMessage,
} from '../types/subscriptions.js';

import { executeUnlessAborted } from '../utils/abort.js';

export type GuardedSubscriptionSetupMode = 'standard' | 'snapshot' | 'replay';

export type GuardedSubscriptionHandler = {
  listener: SubscriptionListener;
  setSubscription(subscription: EventSubscription): Promise<void>;
};

export type ControlledGuardedSubscriptionHandler = GuardedSubscriptionHandler & {
  abortSetup(): Promise<void>;
  emitTerminalError(cursor: ProgressToken, code: DwnErrorCode, detail: string): Promise<void>;
  openDelivery(): void;
  readonly deliveredToCaller: boolean;
  readonly hasListenerError: boolean;
  readonly isClosed: boolean;
  readonly lastCursor: ProgressToken | undefined;
  readonly listenerError: unknown;
};

/** Serializes projection, fences terminal delivery, and owns exactly one subscription close. */
export function createGuardedSubscriptionHandler(input: {
  listener: SubscriptionListener;
  signal?: AbortSignal;
  setupMode?: GuardedSubscriptionSetupMode;
  onEose?: (eose: SubscriptionEose, fail: (code: DwnErrorCode, detail: string) => void) => Promise<boolean>;
  processEvent(event: SubscriptionEvent, fail: (code: DwnErrorCode, detail: string) => void): Promise<SubscriptionEvent | undefined>;
}): ControlledGuardedSubscriptionHandler {
  const setupMode = input.setupMode ?? 'standard';
  const rethrowSetupErrors = setupMode === 'replay';
  let subscription: EventSubscription | undefined;
  let closeRequested = false;
  let closePromise: Promise<void> | undefined;
  let deliveryQueue: Promise<void> = Promise.resolve();
  let setupComplete = setupMode === 'standard';
  let deliveredToCaller = false;
  let terminalErrorEmitted = false;
  let hasListenerError = false;
  let listenerError: unknown;
  let lastCursor: ProgressToken | undefined;
  let resolveGate: ((authorized: boolean) => void) | undefined;
  let gatePromise: Promise<boolean> | undefined = setupMode === 'snapshot'
    ? new Promise<boolean>((resolve): void => { resolveGate = resolve; })
    : undefined;

  const settleGate = (authorized: boolean): void => {
    resolveGate?.(authorized);
    resolveGate = undefined;
    gatePromise = undefined;
  };

  const closeSubscription = (): Promise<void> => {
    closeRequested = true;
    if (subscription === undefined) {
      return Promise.resolve();
    }
    const installed = subscription;
    closePromise ??= Promise.resolve().then((): Promise<void> => installed.close()).catch((): void => {});
    return closePromise;
  };

  const callListener = (message: SubscriptionMessage): void | Promise<void> => {
    if (!rethrowSetupErrors || setupComplete) {
      return input.listener(message);
    }
    return Promise.resolve().then((): void | Promise<void> => input.listener(message)).catch(async (error): Promise<never> => {
      if (!hasListenerError) {
        hasListenerError = true;
        listenerError = error;
      }
      await closeSubscription();
      throw error;
    });
  };

  const deliver = async (message: SubscriptionMessage): Promise<void> => {
    if (gatePromise !== undefined && !await executeUnlessAborted(gatePromise, input.signal).catch((): boolean => false)) {
      return;
    }
    if (closeRequested || input.signal?.aborted) {
      return;
    }
    if (message.type !== 'event' && !(message.type === 'eose' && input.onEose !== undefined)) {
      await callListener(message);
      return;
    }

    let terminalError: SubscriptionMessage | undefined;
    const fail = (code: DwnErrorCode, detail: string): void => {
      if (closeRequested || terminalErrorEmitted) {
        return;
      }
      void closeSubscription();
      if (!setupComplete && !deliveredToCaller) {
        return;
      }
      terminalErrorEmitted = true;
      terminalError = { type: 'error', cursor: message.cursor, error: { code, detail } };
    };

    let outgoing: SubscriptionMessage | undefined;
    if (message.type === 'event') {
      outgoing = await input.processEvent(message, fail);
    } else if (await input.onEose!(message, fail)) {
      outgoing = message;
    }
    // Cancellation may land while authorization or projection is reading storage.
    if (input.signal?.aborted) {
      return;
    }
    if (terminalError !== undefined) {
      await callListener(terminalError);
      return;
    }
    if (outgoing !== undefined && !closeRequested) {
      deliveredToCaller = true;
      lastCursor = message.cursor;
      await callListener(outgoing);
    }
  };

  return {
    get deliveredToCaller(): boolean { return deliveredToCaller; },
    get hasListenerError(): boolean { return hasListenerError; },
    get isClosed(): boolean { return closeRequested; },
    get lastCursor(): ProgressToken | undefined { return lastCursor; },
    get listenerError(): unknown { return listenerError; },
    listener: (message): Promise<void> => {
      const next = deliveryQueue.then((): Promise<void> => deliver(message));
      deliveryQueue = next.catch((error): Promise<void> => {
        if (!hasListenerError) {
          hasListenerError = true;
          listenerError = error;
        }
        return closeSubscription();
      });
      return rethrowSetupErrors && !setupComplete ? next : deliveryQueue;
    },
    setSubscription: async (eventSubscription): Promise<void> => {
      subscription = eventSubscription;
      if (closeRequested || input.signal?.aborted) {
        await closeSubscription();
      }
    },
    abortSetup: (): Promise<void> => {
      settleGate(false);
      return closeSubscription();
    },
    emitTerminalError: async (cursor, code, detail): Promise<void> => {
      settleGate(false);
      await closeSubscription();
      await deliveryQueue;
      if (!terminalErrorEmitted && !hasListenerError && !input.signal?.aborted) {
        terminalErrorEmitted = true;
        await callListener({ type: 'error', cursor, error: { code, detail } });
      }
    },
    openDelivery: (): void => {
      setupComplete = true;
      settleGate(true);
    },
  };
}
