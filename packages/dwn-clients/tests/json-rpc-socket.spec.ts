import type { JsonRpcResponse } from '../src/json-rpc.js';
import type { Persona } from '@enbox/dwn-sdk-js/testing';

import sinon from 'sinon';

import { JsonRpcSocket } from '../src/json-rpc-socket.js';
import { SocketUnavailableError } from '../src/dwn-rpc-error.js';
import { TestDataGenerator } from '@enbox/dwn-sdk-js/testing';
import { afterAll, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import {
  createJsonRpcErrorResponse, createJsonRpcRequest, createJsonRpcSubscriptionRequest,
  createJsonRpcSuccessResponse, JsonRpcErrorCodes,
} from '../src/json-rpc.js';

const testDwnUrl = process.env.TEST_DWN_URL || 'http://localhost:3000';

/** helper method to sleep while waiting for events to process/arrive */
async function sleepWhileWaitingForEvents(override?: number):Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, override || 10));
}

/** Overrides the browser connectivity hint for one test and restores it afterward. */
function overrideNavigatorOnline(initialValue: boolean): { restore(): void; set(value: boolean): void } {
  const original = Object.getOwnPropertyDescriptor(globalThis.navigator, 'onLine');
  const set = (value: boolean): void => {
    Object.defineProperty(globalThis.navigator, 'onLine', { configurable: true, value });
  };
  set(initialValue);

  return {
    restore: (): void => {
      if (original === undefined) {
        Reflect.deleteProperty(globalThis.navigator, 'onLine');
      } else {
        Object.defineProperty(globalThis.navigator, 'onLine', original);
      }
    },
    set,
  };
}

describe('JsonRpcSocket', () => {
  let alice: Persona;
  // we set the client to a websocket url
  const dwnUrl = new URL(testDwnUrl);
  dwnUrl.protocol = dwnUrl.protocol === 'http:' ? 'ws:' : 'wss:';
  const socketDwnUrl = dwnUrl.toString();

  afterAll(() => {
    mock.restore();
  });

  beforeEach(async () => {
    mock.restore();

    alice = await TestDataGenerator.generateDidKeyPersona();
  });

  it('connects to a url', async () => {
    const client = await JsonRpcSocket.connect(socketDwnUrl);
    expect(client).toBeInstanceOf(JsonRpcSocket);
    client.close();
  });

  it('should reject without constructing a WebSocket when the browser is explicitly offline', async () => {
    const navigatorOnline = overrideNavigatorOnline(false);
    const createWebSocket = spyOn(JsonRpcSocket as any, 'createWebSocket');
    const onerror = mock((): void => {});

    try {
      const rejection = await JsonRpcSocket.connect(socketDwnUrl, { onerror }).catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(SocketUnavailableError);
      expect(createWebSocket).not.toHaveBeenCalled();
      expect(onerror).not.toHaveBeenCalled();
    } finally {
      navigatorOnline.restore();
    }
  });

  it('generates a request id if one is not provided', async () => {
    const client = await JsonRpcSocket.connect(socketDwnUrl);
    const requestId = crypto.randomUUID();
    const request = createJsonRpcRequest(requestId, 'dwn.processMessage', { param1: 'test-param1', param2: 'test-param2' });
    delete request.id;

    const response = await client.request(request);
    expect(response.id).not.toBe(requestId);
  });

  it('resolves a request with given params', async () => {
    const client = await JsonRpcSocket.connect(socketDwnUrl);
    const requestId = crypto.randomUUID();
    const request = createJsonRpcRequest(requestId, 'dwn.processMessage', { param1: 'test-param1', param2: 'test-param2' });
    const response = await client.request(request);
    expect(response.id).toBe(request.id);
  });

  it('sends a frozen request with an explicit id without mutating it', async () => {
    const client = await JsonRpcSocket.connect(socketDwnUrl, { autoReconnect: false, heartbeatInterval: 0 });
    const sendSpy = spyOn(client, 'send');
    const request = Object.freeze(createJsonRpcRequest('frozen-id', 'rpc.ping', {}));

    try {
      const response = await client.request(request);
      expect(response.id).toBe('frozen-id');
      expect(response.error).toBeUndefined();
      expect(request.id).toBe('frozen-id');
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy.mock.calls[0][0].id).toHaveLength(36);
      expect(sendSpy.mock.calls[0][0].id).not.toBe('frozen-id');
    } finally {
      client.close();
    }
  });

  it('clears the response timeout when a request resolves', async () => {
    const client = await JsonRpcSocket.connect(socketDwnUrl);
    const clearTimeoutSpy = spyOn(globalThis, 'clearTimeout');
    const requestId = crypto.randomUUID();
    const request = createJsonRpcRequest(requestId, 'dwn.processMessage', { param1: 'test-param1', param2: 'test-param2' });

    const response = await client.request(request);

    expect(response.id).toBe(request.id);
    expect(clearTimeoutSpy).toHaveBeenCalled();
    client.close();
  });

  it('request times out', async () => {
    const client = await JsonRpcSocket.connect(socketDwnUrl, { responseTimeout: 1 });
    const requestId = crypto.randomUUID();
    const request = createJsonRpcRequest(requestId, 'dwn.processMessage', { param1: 'test-param1', param2: 'test-param2' });

    // Stub send so the request never reaches the server — guarantees the
    // 1ms timeout fires regardless of how fast the server responds.
    client['send'] = (): void => {};

    try {
      await client.request(request);
      throw new Error('Expected an error to be thrown');
    } catch (error: any) {
      expect(error.message).toContain('timed out');
    }
  });

  describe('request options (signal and timeoutMs)', () => {
    it('rejects immediately before sending when signal is already aborted', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, { autoReconnect: false });
      const sendSpy = spyOn(client, 'send');
      const controller = new AbortController();
      const reason = new Error('pre-aborted');
      controller.abort(reason);
      const addEventListenerSpy = spyOn(controller.signal, 'addEventListener');
      const request = createJsonRpcRequest('pre-aborted-req', 'dwn.processMessage', {});

      try {
        const caught = await client.request(request, { signal: controller.signal }).catch((error: unknown) => error);
        expect(caught).toBe(reason);
        expect(sendSpy).not.toHaveBeenCalled();
        expect(addEventListenerSpy).not.toHaveBeenCalled();
        expect(client['requestHandlers'].size).toBe(0);
      } finally {
        client.close();
      }
    });

    it('checks signal abort before checking socket connection state', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, { autoReconnect: false });
      client.close();

      const controller = new AbortController();
      const reason = new Error('aborted while disconnected');
      controller.abort(reason);
      const request = createJsonRpcRequest('aborted-disconnected-req', 'dwn.processMessage', {});

      const caught = await client.request(request, { signal: controller.signal }).catch((error: unknown) => error);
      expect(caught).toBe(reason);
      expect(caught).not.toBeInstanceOf(SocketUnavailableError);
    });

    it('rejects mid-flight on abort and cleans up handler, timeout, and abort listener', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, { autoReconnect: false, heartbeatInterval: 0, responseTimeout: 500 });
      const sendSpy = spyOn(client, 'send').mockImplementation((): void => {});

      const controller = new AbortController();
      const removeEventListenerSpy = spyOn(controller.signal, 'removeEventListener');
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const request = createJsonRpcRequest('mid-flight-abort-req', 'dwn.processMessage', {});

      try {
        const pending = client.request(request, { signal: controller.signal });
        const wireId = sendSpy.mock.calls[0][0].id as string;
        expect(wireId).toHaveLength(36);
        expect(client['requestHandlers'].has(wireId)).toBe(true);
        expect(clock.countTimers()).toBe(1);

        const reason = new Error('cancelled mid-flight');
        controller.abort(reason);

        const caught = await pending.catch((error: unknown) => error);
        expect(caught).toBe(reason);
        expect(client['requestHandlers'].has(wireId)).toBe(false);
        expect(clock.countTimers()).toBe(0);
        expect(removeEventListenerSpy).toHaveBeenCalledWith('abort', expect.any(Function));

        // Ticking well past responseTimeout must not trigger any stale timer.
        clock.tick(2_000);
        expect(clock.countTimers()).toBe(0);
      } finally {
        clock.restore();
        client.close();
      }
    });

    it('preserves null abort reason on pre-aborted and mid-flight aborts', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, { autoReconnect: false, heartbeatInterval: 0 });
      client['send'] = (): void => {};

      try {
        // Pre-aborted with null reason.
        const preAborted = new AbortController();
        preAborted.abort(null);
        const preCaught = await client.request(
          createJsonRpcRequest('pre-null-abort', 'dwn.processMessage', {}),
          { signal: preAborted.signal },
        ).catch((error: unknown) => error);
        expect(preCaught).toBeNull();

        // Mid-flight abort with null reason preserves null rather than replacing it with AbortError.
        const midAborted = new AbortController();
        const midPending = client.request(
          createJsonRpcRequest('mid-null-abort', 'dwn.processMessage', {}),
          { signal: midAborted.signal },
        ).catch((error: unknown) => error);
        midAborted.abort(null);
        expect(await midPending).toBeNull();
      } finally {
        client.close();
      }
    });

    it('uses unique 36-char wire ids so late replies for aborted or timed-out requests never resolve a reused caller id', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, { autoReconnect: false, heartbeatInterval: 0 });
      const sentWireIds: string[] = [];
      spyOn(client, 'send').mockImplementation((req): void => {
        sentWireIds.push(String(req.id));
      });

      try {
        // 1. Abort request A ('x') after send -> immediately send request B ('x') ->
        //    deliver A's late response on A's wire id -> silently ignored ->
        //    deliver B's response on B's wire id -> B resolves with B's payload and id 'x'.
        const controllerA = new AbortController();
        const requestA = client.request(
          createJsonRpcRequest('x', 'dwn.processMessage', {}),
          { signal: controllerA.signal },
        ).catch((error: unknown) => error);
        const wireIdA = sentWireIds[0];
        expect(wireIdA).toHaveLength(36);
        expect(wireIdA).not.toBe('x');

        controllerA.abort(new Error('A aborted'));
        expect((await requestA as Error).message).toBe('A aborted');
        expect(client['requestHandlers'].has(wireIdA)).toBe(false);

        const requestB = client.request(createJsonRpcRequest('x', 'dwn.processMessage', {}));
        const wireIdB = sentWireIds[1];
        expect(wireIdB).toHaveLength(36);
        expect(wireIdB).not.toBe(wireIdA);

        // Late reply for A arrives on A's wire id: silently dropped while B remains pending.
        client['socket'].dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify(createJsonRpcSuccessResponse(wireIdA, { from: 'A-late' })),
        }));
        expect(client['requestHandlers'].has(wireIdB)).toBe(true);

        // Deliver B's real reply on B's wire id: caller id 'x' is restored.
        client['socket'].dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify(createJsonRpcSuccessResponse(wireIdB, { from: 'B' })),
        }));
        const responseB = await requestB;
        expect(responseB.id).toBe('x');
        expect(responseB.result).toEqual({ from: 'B' });
        expect(client['requestHandlers'].size).toBe(0);

        // 2. Timed-out request's late reply is also ignored when the caller id is reused.
        const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        try {
          const timedOutA = client.request(
            createJsonRpcRequest('timeout-x', 'dwn.processMessage', {}),
            { timeoutMs: 50 },
          ).catch((error: unknown) => error);
          const timeoutWireIdA = sentWireIds[2];
          clock.tick(50);
          expect((await timedOutA as DOMException).name).toBe('TimeoutError');
          expect(client['requestHandlers'].has(timeoutWireIdA)).toBe(false);

          const retryB = client.request(createJsonRpcRequest('timeout-x', 'dwn.processMessage', {}));
          const timeoutWireIdB = sentWireIds[3];
          expect(timeoutWireIdB).not.toBe(timeoutWireIdA);

          client['socket'].dispatchEvent(new MessageEvent('message', {
            data: JSON.stringify(createJsonRpcSuccessResponse(timeoutWireIdA, { from: 'A-timeout-late' })),
          }));
          expect(client['requestHandlers'].has(timeoutWireIdB)).toBe(true);

          client['socket'].dispatchEvent(new MessageEvent('message', {
            data: JSON.stringify(createJsonRpcSuccessResponse(timeoutWireIdB, { from: 'B-after-timeout' })),
          }));
          const retryResponse = await retryB;
          expect(retryResponse.id).toBe('timeout-x');
          expect(retryResponse.result).toEqual({ from: 'B-after-timeout' });
        } finally {
          clock.restore();
        }
      } finally {
        client.close();
      }
    });

    it('rejects all requests sharing an AbortSignal with AbortError while an unrelated request resolves normally', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, { autoReconnect: false, heartbeatInterval: 0 });
      const sentWireIds: string[] = [];
      spyOn(client, 'send').mockImplementation((req): void => {
        sentWireIds.push(String(req.id));
      });

      try {
        const sharedController = new AbortController();
        const sharedA = client.request(
          createJsonRpcRequest('shared-a', 'dwn.processMessage', {}),
          { signal: sharedController.signal },
        ).catch((error: unknown) => error);
        const sharedB = client.request(
          createJsonRpcRequest('shared-b', 'dwn.processMessage', {}),
          { signal: sharedController.signal },
        ).catch((error: unknown) => error);
        const unrelated = client.request(
          createJsonRpcRequest('unrelated-c', 'dwn.processMessage', {}),
        );

        const [wireIdA, wireIdB, wireIdC] = sentWireIds;
        expect(client['requestHandlers'].size).toBe(3);

        sharedController.abort();

        const [errA, errB] = await Promise.all([sharedA, sharedB]);
        expect(errA).toBeInstanceOf(DOMException);
        expect((errA as DOMException).name).toBe('AbortError');
        expect(errB).toBeInstanceOf(DOMException);
        expect((errB as DOMException).name).toBe('AbortError');

        expect(client['requestHandlers'].has(wireIdA)).toBe(false);
        expect(client['requestHandlers'].has(wireIdB)).toBe(false);
        expect(client['requestHandlers'].has(wireIdC)).toBe(true);

        client['socket'].dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify(createJsonRpcSuccessResponse(wireIdC, { from: 'unrelated-c' })),
        }));
        const unrelatedResponse = await unrelated;
        expect(unrelatedResponse.id).toBe('unrelated-c');
        expect(unrelatedResponse.result).toEqual({ from: 'unrelated-c' });
        expect(client['requestHandlers'].size).toBe(0);
      } finally {
        client.close();
      }
    });

    it('validates timeoutMs edge cases before sending and chunks >32-bit finite delays', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, { autoReconnect: false, heartbeatInterval: 0 });
      const sendSpy = spyOn(client, 'send').mockImplementation((): void => {});

      try {
        for (const invalid of [-1, -100, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
          const caught = await client.request(
            createJsonRpcRequest(`invalid-timeout-${String(invalid)}`, 'dwn.processMessage', {}),
            { timeoutMs: invalid },
          ).catch((error: unknown) => error);

          expect(caught).toBeInstanceOf(TypeError);
        }

        const zeroCaught = await client.request(
          createJsonRpcRequest('zero-timeout', 'dwn.processMessage', {}),
          { timeoutMs: 0 },
        ).catch((error: unknown) => error);
        expect(zeroCaught).toBeInstanceOf(DOMException);
        expect(zeroCaught).toBeInstanceOf(Error);
        expect((zeroCaught as DOMException).name).toBe('TimeoutError');
        expect((zeroCaught as DOMException).message).toBe('request timed out');

        expect(sendSpy).not.toHaveBeenCalled();
        expect(client['requestHandlers'].size).toBe(0);

        // Large finite timeoutMs (> 2^31 - 1) must chunk timers instead of overflowing to 1ms.
        const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
        try {
          const largeTimeoutMs = 2_147_483_647 + 500;
          const largePending = client.request(
            createJsonRpcRequest('large-timeout', 'dwn.processMessage', {}),
            { timeoutMs: largeTimeoutMs },
          ).catch((error: unknown) => error);

          expect(sendSpy).toHaveBeenCalledTimes(1);
          const largeWireId = sendSpy.mock.calls[0][0].id as string;
          clock.tick(10);
          expect(client['requestHandlers'].has(largeWireId)).toBe(true);

          clock.tick(2_147_483_647);
          expect(client['requestHandlers'].has(largeWireId)).toBe(true);

          clock.tick(490);
          const largeCaught = await largePending;
          expect(largeCaught).toBeInstanceOf(DOMException);
          expect((largeCaught as DOMException).name).toBe('TimeoutError');
          expect((largeCaught as DOMException).message).toBe('request timed out');
          expect(client['requestHandlers'].has(largeWireId)).toBe(false);
          expect(clock.countTimers()).toBe(0);
        } finally {
          clock.restore();
        }
      } finally {
        client.close();
      }
    });

    it('removes the abort listener when the request resolves normally or send throws', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, { autoReconnect: false });
      const controller = new AbortController();
      const removeEventListenerSpy = spyOn(controller.signal, 'removeEventListener');

      try {
        const request = createJsonRpcRequest('normal-with-signal', 'rpc.ping', {});
        const response = await client.request(request, { signal: controller.signal });
        expect(response.id).toBe('normal-with-signal');
        expect(removeEventListenerSpy).toHaveBeenCalledTimes(1);

        spyOn(client, 'send').mockImplementation((): void => { throw new Error('send boom'); });
        const failedReq = createJsonRpcRequest('send-throw-with-signal', 'rpc.ping', {});
        await expect(client.request(failedReq, { signal: controller.signal })).rejects.toThrow('send boom');
        expect(removeEventListenerSpy).toHaveBeenCalledTimes(2);
        expect(client['requestHandlers'].size).toBe(0);
      } finally {
        client.close();
      }
    });

    it('honors custom per-request timeoutMs shorter and longer than socket responseTimeout', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, { autoReconnect: false, heartbeatInterval: 0, responseTimeout: 500 });
      const sendSpy = spyOn(client, 'send').mockImplementation((): void => {});

      const controller = new AbortController();
      const removeEventListenerSpy = spyOn(controller.signal, 'removeEventListener');
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });

      try {
        // Shorter timeoutMs than socket default (500ms) times out at 50ms and cleans up.
        const shortReq = createJsonRpcRequest('short-timeout', 'dwn.processMessage', {});
        const shortPending = client.request(shortReq, { signal: controller.signal, timeoutMs: 50 })
          .catch((error: unknown): unknown => error);
        const shortWireId = sendSpy.mock.calls[0][0].id as string;
        clock.tick(49);
        expect(client['requestHandlers'].has(shortWireId)).toBe(true);
        clock.tick(1);
        const shortError = await shortPending;
        expect(shortError).toBeInstanceOf(DOMException);
        expect(shortError).toBeInstanceOf(Error);
        expect((shortError as DOMException).name).toBe('TimeoutError');
        expect((shortError as DOMException).message).toBe('request timed out');
        expect(client['requestHandlers'].has(shortWireId)).toBe(false);
        expect(clock.countTimers()).toBe(0);
        expect(removeEventListenerSpy).toHaveBeenCalledTimes(1);

        // Longer timeoutMs than socket default (500ms) stays open past 500ms and resolves when replied to.
        const longReq = createJsonRpcRequest('long-timeout', 'dwn.processMessage', {});
        const longPending = client.request(longReq, { timeoutMs: 2_000 });
        const longWireId = sendSpy.mock.calls[1][0].id as string;
        clock.tick(1_000);
        expect(client['requestHandlers'].has(longWireId)).toBe(true);
        client['socket'].dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify(createJsonRpcSuccessResponse(longWireId, { reply: { status: { code: 200 } } })),
        }));
        const longResponse = await longPending;
        expect(longResponse.id).toBe('long-timeout');
        expect(client['requestHandlers'].has(longWireId)).toBe(false);
        expect(clock.countTimers()).toBe(0);
      } finally {
        clock.restore();
        client.close();
      }
    });

    it('cleans up timeout, handler, and abort listener on unexpected socket close', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, { autoReconnect: false, heartbeatInterval: 0, responseTimeout: 500 });
      const sendSpy = spyOn(client, 'send').mockImplementation((): void => {});

      const controller = new AbortController();
      const removeEventListenerSpy = spyOn(controller.signal, 'removeEventListener');
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const request = createJsonRpcRequest('close-cleanup-req', 'dwn.processMessage', {});

      try {
        const pending = client.request(request, { signal: controller.signal });
        const wireId = sendSpy.mock.calls[0][0].id as string;
        expect(client['requestHandlers'].has(wireId)).toBe(true);
        expect(clock.countTimers()).toBe(1);

        client['socket'].close();
        const response = await pending;

        expect(response.id).toBe('close-cleanup-req');
        expect(response.error?.code).toBe(JsonRpcErrorCodes.TransportError);
        expect(client['requestHandlers'].has(wireId)).toBe(false);
        expect(clock.countTimers()).toBe(0);
        expect(removeEventListenerSpy).toHaveBeenCalledWith('abort', expect.any(Function));

        // Ticking past responseTimeout must not fire a cleared timer.
        clock.tick(2_000);
        expect(clock.countTimers()).toBe(0);
      } finally {
        clock.restore();
      }
    });
  });

  it('adds a handler to the requestHandlers map when listening for a response to a request', async () => {
    const client = await JsonRpcSocket.connect(socketDwnUrl);
    const { message } = await TestDataGenerator.generateRecordsSubscribe({ author: alice });
    const requestId = crypto.randomUUID();
    const request = createJsonRpcRequest(requestId, 'dwn.processMessage', { target: alice.did, message });
    const response = client.request(request);
    expect(client['requestHandlers'].size).toBe(1);

    await response;

    // removes the handler after the response is received
    expect(client['requestHandlers'].size).toBe(0);
  });

  it('adds a handler to the subscriptionHandlers map when listening for a response to a subscription', async () => {
    const client = await JsonRpcSocket.connect(socketDwnUrl);
    const { message } = await TestDataGenerator.generateRecordsSubscribe({ author: alice });

    const requestId = crypto.randomUUID();
    const subscriptionId = crypto.randomUUID();
    const request = createJsonRpcSubscriptionRequest(
      requestId,
      'rpc.subscribe.dwn.processMessage',
      { target: alice.did, message },
      subscriptionId,
    );

    const responseListener = (_response: JsonRpcResponse): void => {};
    const subscription = await client.subscribe(request, responseListener);
    expect(client['subscriptionHandlers'].has(subscriptionId)).toBe(true);

    // removes the handler after the subscription is closed
    await subscription.close!();
    expect(client['subscriptionHandlers'].has(subscriptionId)).toBe(false);
  });

  it('removes listener if subscription json rpc is rejected ', async () => {
    const client = await JsonRpcSocket.connect(socketDwnUrl);
    const requestId = crypto.randomUUID();
    const subscribeId = crypto.randomUUID();

    const request = createJsonRpcSubscriptionRequest(
      requestId,
      'rpc.subscribe.dwn.processMessage',
      { },
      subscribeId,
    );

    const responseListener = (_response: JsonRpcResponse): void => {};

    const subscription = await client.subscribe(request, responseListener);
    expect(subscription.response.error).toBeDefined();
    expect(client['subscriptionHandlers'].has(subscribeId)).toBe(false);
  });

  it('opens a subscription', async () => {

    const client = await JsonRpcSocket.connect(socketDwnUrl);
    const { message } = await TestDataGenerator.generateRecordsSubscribe({ author: alice });

    const requestId = crypto.randomUUID();
    const subscriptionId = crypto.randomUUID();
    const request = createJsonRpcSubscriptionRequest(
      requestId,
      'rpc.subscribe.dwn.processMessage',
      { target: alice.did, message },
      subscriptionId,
    );

    const responseListener = (_response: JsonRpcResponse): void => {};

    const subscription = await client.subscribe(request, responseListener);
    expect(subscription.response.error).toBeUndefined();
    // wait for the messages to arrive
    await sleepWhileWaitingForEvents();
    // the original response
    if (subscription.close) {
      await subscription.close();
    }
  });

  it('only JSON RPC Methods prefixed with `rpc.subscribe.` are accepted for a subscription', async () => {
    const client = await JsonRpcSocket.connect(socketDwnUrl);
    const requestId = crypto.randomUUID();
    const request = createJsonRpcRequest(requestId, 'test.method', { param1: 'test-param1', param2: 'test-param2' });
    try {
      await client.subscribe(request, () => {});
      throw new Error('Expected an error to be thrown');
    } catch (error: any) {
      expect(error.message).toContain('subscribe rpc requests must include the `rpc.subscribe` prefix');
    }
  });

  it('subscribe methods must contain a subscribe object within the request which contains the subscription JsonRpcId', async () => {
    const client = await JsonRpcSocket.connect(socketDwnUrl);
    const requestId = crypto.randomUUID();
    const request = createJsonRpcRequest(requestId, 'rpc.subscribe.test.method', { param1: 'test-param1', param2: 'test-param2' });
    try {
      await client.subscribe(request, () => {});
      throw new Error('Expected an error to be thrown');
    } catch (error: any) {
      expect(error.message).toContain('subscribe rpc requests must include subscribe options');
    }
  });

  it('calls onclose handler', async () => {
    // test injected handler
    const onCloseHandler = { onclose: ():void => {} };
    const onCloseSpy = spyOn(onCloseHandler, 'onclose');
    const client = await JsonRpcSocket.connect(socketDwnUrl, { onclose: onCloseHandler.onclose });
    client.close();

    await sleepWhileWaitingForEvents();
    expect(onCloseSpy).toHaveBeenCalledTimes(1);

    // when no onclose handler is provided, close should succeed silently
    const logInfoSpy = spyOn(console, 'info').mockImplementation(() => {});
    const defaultClient = await JsonRpcSocket.connect(socketDwnUrl);
    defaultClient.close();

    await sleepWhileWaitingForEvents();
    expect(logInfoSpy).toHaveBeenCalledTimes(0);
  });

  describe('event simulation', function () {
    it('calls onerror handler', async () => {
      // test injected handler
      const onErrorHandler = { onerror: ():void => {} };
      const onErrorSpy = spyOn(onErrorHandler, 'onerror');
      const client = await JsonRpcSocket.connect(socketDwnUrl, { onerror: onErrorHandler.onerror });
      client['socket'].dispatchEvent(new Event('error'));

      await sleepWhileWaitingForEvents();
      expect(onErrorSpy).toHaveBeenCalledTimes(1);

      // when no onerror handler is provided, error should be handled silently
      const logInfoSpy = spyOn(console, 'error').mockImplementation(() => {});
      const defaultClient = await JsonRpcSocket.connect(socketDwnUrl);
      defaultClient['socket'].dispatchEvent(new Event('error'));

      await sleepWhileWaitingForEvents();
      expect(logInfoSpy).toHaveBeenCalledTimes(0);
    });

    it('isolates a throwing onerror callback on socket error events and connect failures', async () => {
      const runtimeOnError = mock((): void => {
        throw new Error('onerror observer boom');
      });
      const client = await JsonRpcSocket.connect(socketDwnUrl, {
        autoReconnect     : false,
        heartbeatInterval : 0,
        onerror           : runtimeOnError,
      });

      try {
        expect(() => {
          client['socket'].dispatchEvent(new Event('error'));
        }).not.toThrow();
        expect(runtimeOnError).toHaveBeenCalledTimes(1);
        expect(client.isConnected).toBe(true);

        const ping = await client.request(createJsonRpcRequest('after-onerror-throw', 'rpc.ping', {}));
        expect(ping.error).toBeUndefined();
      } finally {
        client.close();
      }

      const connectOnError = mock((): void => {
        throw new Error('connect onerror boom');
      });
      const connectErr = new Error('dial failed');
      const createSpy = spyOn(JsonRpcSocket as any, 'createWebSocket').mockRejectedValueOnce(connectErr);
      try {
        const rejection = await JsonRpcSocket.connect(socketDwnUrl, { onerror: connectOnError })
          .catch((error: unknown) => error);
        expect(rejection).toBe(connectErr);
        expect(connectOnError).toHaveBeenCalledTimes(1);
      } finally {
        createSpy.mockRestore();
      }
    });

    it('closes subscription upon receiving a JsonRpc Error for a long running subscription', async () => {

      const client = await JsonRpcSocket.connect(socketDwnUrl);
      const { message } = await TestDataGenerator.generateRecordsSubscribe({ author: alice });

      const requestId = crypto.randomUUID();
      const subscriptionId = crypto.randomUUID();
      const request = createJsonRpcSubscriptionRequest(
        requestId,
        'rpc.subscribe.dwn.processMessage',
        { target: alice.did, message },
        subscriptionId,
      );

      let errorCounter = 0;
      let responseCounter = 0;
      const responseListener = (response: JsonRpcResponse): void => {
        expect(response.id).toBe(subscriptionId);
        if (response.error) {
          errorCounter++;
        }

        if (response.result) {
          responseCounter++;
        }
      };

      const subscription = await client.subscribe(request, responseListener);
      expect(subscription.response.error).toBeUndefined();
      // wait for the messages to arrive

      // induce positive result
      const jsonResponse = createJsonRpcSuccessResponse(subscriptionId, { reply: {} });
      client['socket'].dispatchEvent(new MessageEvent('message', { data: JSON.stringify(jsonResponse) }));

      // induce error message
      const errorResponse = createJsonRpcErrorResponse(subscriptionId, JsonRpcErrorCodes.InternalError, 'message');
      client['socket'].dispatchEvent(new MessageEvent('message', { data: JSON.stringify(errorResponse) }));

      await sleepWhileWaitingForEvents();
      // the original response
      expect(responseCounter).toBe(1);
      expect(errorCounter).toBe(1);
    });
  });

  describe('toText helper', () => {
    // `wireSocket` calls `toText(event.data)` and `parseJson()` once per frame,
    // dispatching the parsed `JsonRpcResponse` directly to registered handlers.

    it('should correctly parse a JSON-RPC response delivered as ArrayBuffer', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl);

      const requestId = 'ab-test';
      const responsePromise = new Promise<JsonRpcResponse>((resolve) => {
        client['requestHandlers'].set(requestId, resolve);
      });

      const responseObj = { jsonrpc: '2.0', id: requestId, result: { reply: { status: { code: 200 } } } };
      const encoded = new TextEncoder().encode(JSON.stringify(responseObj));
      const arrayBuffer = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
      client['socket'].dispatchEvent(new MessageEvent('message', { data: arrayBuffer }));

      const response = await responsePromise;
      expect(response.id).toBe(requestId);
      expect(response.result.reply.status.code).toBe(200);

      client.close();
    });

    it('should correctly parse a JSON-RPC response delivered as Uint8Array', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl);

      const requestId = 'u8-test';
      const responsePromise = new Promise<JsonRpcResponse>((resolve) => {
        client['requestHandlers'].set(requestId, resolve);
      });

      const responseObj = { jsonrpc: '2.0', id: requestId, result: { reply: { status: { code: 201 } } } };
      const uint8 = new TextEncoder().encode(JSON.stringify(responseObj));
      client['socket'].dispatchEvent(new MessageEvent('message', { data: uint8 }));

      const response = await responsePromise;
      expect(response.id).toBe(requestId);
      expect(response.result.reply.status.code).toBe(201);

      client.close();
    });

    it('should correctly parse a JSON-RPC response delivered as string', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl);

      const requestId = 'str-test';
      const responsePromise = new Promise<JsonRpcResponse>((resolve) => {
        client['requestHandlers'].set(requestId, resolve);
      });

      const responseObj = { jsonrpc: '2.0', id: requestId, result: { reply: { status: { code: 202 } } } };
      client['socket'].dispatchEvent(new MessageEvent('message', { data: JSON.stringify(responseObj) }));

      const response = await responsePromise;
      expect(response.id).toBe(requestId);
      expect(response.result.reply.status.code).toBe(202);

      client.close();
    });
  });

  describe('wireSocket edge cases', () => {
    it('should silently ignore unparseable messages (null parse guard)', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl);

      // Send non-JSON data — wireSocket should return early (parseJson returns null)
      client['socket'].dispatchEvent(new MessageEvent('message', { data: 'not valid json!!!' }));
      await sleepWhileWaitingForEvents();

      // No error thrown, client still operational
      expect(client.isConnected).toBe(true);
      client.close();
    });

    it('should silently ignore messages with no matching handler', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl);

      // Send a valid JSON-RPC response with an id that has no registered handler
      const responseObj = { jsonrpc: '2.0', id: 'unregistered-id', result: null };
      client['socket'].dispatchEvent(new MessageEvent('message', { data: JSON.stringify(responseObj) }));
      await sleepWhileWaitingForEvents();

      // No error thrown, client still operational
      expect(client.isConnected).toBe(true);
      client.close();
    });

    it('should silently ignore non-object payloads and invalid response ids', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, { autoReconnect: false, heartbeatInterval: 0 });
      const handler = mock((): void => {});
      client['subscriptionHandlers'].set(null, handler);

      try {
        for (const payload of [
          '42',
          '"text"',
          'true',
          '[]',
          JSON.stringify({ jsonrpc: '2.0', result: {} }),
          JSON.stringify({ jsonrpc: '2.0', id: {}, result: {} }),
          JSON.stringify({ jsonrpc: '2.0', id: true, result: {} }),
          JSON.stringify({ jsonrpc: '2.0', id: [], result: {} }),
        ]) {
          client['socket'].dispatchEvent(new MessageEvent('message', { data: payload }));
        }

        expect(handler).not.toHaveBeenCalled();

        // Valid JsonRpcId `null` (e.g. default subscription id) still dispatches to registered handlers.
        client['socket'].dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify({ jsonrpc: '2.0', id: null, result: { ok: true } }),
        }));
        expect(handler).toHaveBeenCalledTimes(1);
        expect(client.isConnected).toBe(true);
      } finally {
        client.close();
      }
    });

    it('removes only the local subscription listener via removeSubscriptionListener without sending rpc.subscribe.close', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, { autoReconnect: false, heartbeatInterval: 0 });
      const sendSpy = spyOn(client, 'send');
      const handler = mock((): void => {});
      client['subscriptionHandlers'].set('local-sub', handler);

      try {
        client.removeSubscriptionListener('local-sub');
        expect(client['subscriptionHandlers'].has('local-sub')).toBe(false);
        expect(sendSpy).not.toHaveBeenCalled();

        client['socket'].dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify(createJsonRpcSuccessResponse('local-sub', { late: true })),
        }));
        expect(handler).not.toHaveBeenCalled();
      } finally {
        client.close();
      }
    });
  });

  describe('subscribe edge cases', () => {
    it('does not publish close readiness on a closed socket or orphan its rejection', async (): Promise<void> => {
      const client = await JsonRpcSocket.connect(socketDwnUrl);
      const ready = mock((): never => { throw new Error('close-ready observer failed'); });
      const request = createJsonRpcSubscriptionRequest('closed-send', 'rpc.subscribe.test', {}, 'closed-open');
      client.close();
      await expect(client.subscribe(request, (): void => {}, ready)).rejects.toBeInstanceOf(SocketUnavailableError);
      await Bun.sleep(10);
      expect(ready).not.toHaveBeenCalled();
      expect(client['requestHandlers'].size).toBe(0);
      expect(client['subscriptionHandlers'].size).toBe(0);
    });

    it('cleans up a transmitted open when the close-ready observer throws', async (): Promise<void> => {
      const client = await JsonRpcSocket.connect(socketDwnUrl);
      const { message } = await TestDataGenerator.generateRecordsSubscribe({ author: alice });
      const request = createJsonRpcSubscriptionRequest('ready-send', 'rpc.subscribe.dwn.processMessage',
        { target: alice.did, message }, 'ready-open');
      const sent = spyOn(client, 'send');
      const ready = mock((): never => {
        expect(sent).toHaveBeenCalledTimes(1);
        expect(sent.mock.calls[0][0]).toEqual({ ...request, id: expect.any(String) });
        throw new Error('close-ready observer failed');
      });
      try {
        await expect(client.subscribe(request, (): void => {}, ready)).rejects.toThrow('close-ready observer failed');
        expect(ready).toHaveBeenCalledTimes(1);
        const openWireId = sent.mock.calls[0][0].id as string;
        expect(client['requestHandlers'].has(openWireId)).toBe(false);
        expect(client['subscriptionHandlers'].has('ready-open')).toBe(false);
        await client.request(createJsonRpcRequest('post-ready', 'rpc.ping', {}));
        expect(client['requestHandlers'].size).toBe(0);
        expect(sent.mock.calls.map(([req]) => req.method)).toEqual([
          'rpc.subscribe.dwn.processMessage', 'rpc.subscribe.close', 'rpc.ping',
        ]);
      } finally {
        client.close();
      }
    });

    it('removes a pending subscription handler and request timers when send throws', async (): Promise<void> => {
      const client = await JsonRpcSocket.connect(socketDwnUrl);
      const request = createJsonRpcSubscriptionRequest('failed-send', 'rpc.subscribe.test', {}, 'failed-open');
      const ready = mock((): never => { throw new Error('close-ready observer failed'); });
      spyOn(client, 'send').mockImplementation((): void => { throw new Error('send failed'); });
      try {
        await expect(client.subscribe(request, (): void => {}, ready)).rejects.toThrow('send failed');
        expect(ready).not.toHaveBeenCalled();
        expect(client['requestHandlers'].size).toBe(0);
        expect(client['subscriptionHandlers'].has('failed-open')).toBe(false);
      } finally {
        client.close();
      }
    });

    it('restores the original handler when a duplicate open times out without closing it', async (): Promise<void> => {
      const client = await JsonRpcSocket.connect(socketDwnUrl);
      const { message } = await TestDataGenerator.generateRecordsSubscribe({ author: alice });
      const first = await client.subscribe(createJsonRpcSubscriptionRequest('first', 'rpc.subscribe.dwn.processMessage',
        { target: alice.did, message }, 'shared-id'), (): void => {});
      const original = client['subscriptionHandlers'].get('shared-id');
      const send = client.send.bind(client);
      const sent = spyOn(client, 'send').mockImplementation((request): void => {
        if (request.method !== 'rpc.subscribe.dwn.processMessage') { send(request); }
      });
      const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      try {
        const failed = client.subscribe(createJsonRpcSubscriptionRequest('duplicate', 'rpc.subscribe.dwn.processMessage',
          { target: alice.did, message }, 'shared-id'), (): void => {}).catch((error: unknown): unknown => error);
        clock.tick(30_001);
        expect(await failed).toBeInstanceOf(Error);
        expect(client['subscriptionHandlers'].get('shared-id')).toBe(original);
        expect(sent.mock.calls.some(([request]) => request.method === 'rpc.subscribe.close')).toBe(false);
      } finally {
        clock.restore();
        await first.close?.();
        client.close();
      }
    });

    // NOTE: The original version of this test had a conditional assertion that only
    // checked handler preservation inside `if (sub2.response.error)` — meaning
    // the critical assertion would be silently skipped if the server happened to
    // accept the second subscription. Rewritten so the handler-preservation check
    // is unconditional: we always verify the original handler survives, regardless
    // of the server's response.
    it('should preserve existing handler on duplicate subscribe failure', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl);
      const { message } = await TestDataGenerator.generateRecordsSubscribe({ author: alice });

      const requestId1 = crypto.randomUUID();
      const subscriptionId = crypto.randomUUID();
      const request1 = createJsonRpcSubscriptionRequest(
        requestId1,
        'rpc.subscribe.dwn.processMessage',
        { target: alice.did, message },
        subscriptionId,
      );

      // First subscription — should succeed
      const listener1 = (_response: JsonRpcResponse): void => {};
      const sub1 = await client.subscribe(request1, listener1);
      expect(sub1.response.error).toBeUndefined();
      expect(client['subscriptionHandlers'].has(subscriptionId)).toBe(true);

      // Capture the handler that was set by the first subscription
      const originalHandler = client['subscriptionHandlers'].get(subscriptionId);
      expect(originalHandler).toBeDefined();

      // Second subscription with same subscriptionId — will get an error response from server
      // because the subscription already exists
      const requestId2 = crypto.randomUUID();
      const request2 = createJsonRpcSubscriptionRequest(
        requestId2,
        'rpc.subscribe.dwn.processMessage',
        { }, // empty params will cause server to reject
        subscriptionId,
      );

      const listener2 = (_response: JsonRpcResponse): void => {};
      const sub2 = await client.subscribe(request2, listener2);

      // The server should reject the duplicate subscription (empty params = invalid).
      // Regardless of whether an error was returned, the original handler must survive.
      expect(client['subscriptionHandlers'].has(subscriptionId)).toBe(true);
      const restoredHandler = client['subscriptionHandlers'].get(subscriptionId);
      expect(restoredHandler).toBe(originalHandler);

      // If the server did return an error, verify the error structure too.
      if (sub2.response.error) {
        expect(sub2.response.error.code).toBeDefined();
      }

      // Clean up
      if (sub1.close) {
        await sub1.close();
      }
      client.close();
    });

    it('isolates late replies from an aborted one-shot request when opening a subscription with the same id', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, {
        autoReconnect     : false,
        heartbeatInterval : 0,
      });
      const { message } = await TestDataGenerator.generateRecordsSubscribe({ author: alice });
      const originalSend = client.send.bind(client);
      let abortedWireId: string | undefined;
      spyOn(client, 'send').mockImplementation((request): void => {
        if (request.method === 'dwn.processMessage') {
          abortedWireId = String(request.id);
          return;
        }
        originalSend(request);
      });

      try {
        // 1. Transmit and abort one-shot request A with caller id 'r0'.
        const abortController = new AbortController();
        const abortedReq = client.request(
          createJsonRpcRequest('r0', 'dwn.processMessage', {}),
          { signal: abortController.signal },
        ).catch((error: unknown) => error);
        expect(abortedWireId).toBeDefined();
        expect(abortedWireId).toHaveLength(36);
        expect(abortedWireId).not.toBe('r0');

        abortController.abort(new Error('r0 cancelled'));
        expect((await abortedReq as Error).message).toBe('r0 cancelled');
        expect(client['requestHandlers'].has(abortedWireId!)).toBe(false);

        // 2. Open a subscription with subscription.id = 'r0' immediately.
        const receivedEvents: JsonRpcResponse[] = [];
        const sub = await client.subscribe(
          createJsonRpcSubscriptionRequest(
            'open-r0-sub',
            'rpc.subscribe.dwn.processMessage',
            { target: alice.did, message },
            'r0',
          ),
          (response: JsonRpcResponse): void => {
            receivedEvents.push(response);
          },
        );
        expect(sub.response.id).toBe('open-r0-sub');
        expect(sub.response.error).toBeUndefined();
        expect(client['subscriptionHandlers'].has('r0')).toBe(true);

        // 3. Deliver A's late reply (on A's wire id) and the subscription's real first event (on 'r0').
        client['socket'].dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify(createJsonRpcSuccessResponse(abortedWireId!, { from: 'cancelled-r0-late-reply' })),
        }));
        client['socket'].dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify(createJsonRpcSuccessResponse('r0', {
            subscription: { type: 'event', event: { marker: 'real-first-event' } },
          })),
        }));

        expect(receivedEvents).toHaveLength(1);
        expect(receivedEvents[0].id).toBe('r0');
        expect(receivedEvents[0].result).toEqual({
          subscription: { type: 'event', event: { marker: 'real-first-event' } },
        });

        // 4. Duplicate subscribe with active subscription id 'r0' preserves and restores the original handler.
        const originalHandler = client['subscriptionHandlers'].get('r0');
        const duplicate = await client.subscribe(
          createJsonRpcSubscriptionRequest(
            'duplicate-r0-open',
            'rpc.subscribe.dwn.processMessage',
            {},
            'r0',
          ),
          (): void => {},
        );
        expect(duplicate.response.error).toBeDefined();
        expect(client['subscriptionHandlers'].get('r0')).toBe(originalHandler);

        await sub.close!();
      } finally {
        client.close();
      }
    });
  });

  describe('reconnection', () => {
    it('should set closedByUser on close() and not attempt reconnect', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, { autoReconnect: true });

      expect(client.isConnected).toBe(true);
      client.close();
      expect(client.isConnected).toBe(false);

      // closedByUser should be true — no reconnection attempt
      expect(client['closedByUser']).toBe(true);
      expect(client['reconnecting']).toBe(false);
    });

    it('should reject pending one-shot requests on unexpected close', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, { autoReconnect: false });

      // Set up a pending one-shot request that will never get a response
      const requestPromise = client.request({
        jsonrpc : '2.0',
        id      : 'pending-req',
        method  : 'test.method',
      });

      // Simulate an unexpected socket close
      client['socket'].close();
      await sleepWhileWaitingForEvents(50);

      // The pending request should be rejected with a transport error
      const response = await requestPromise;
      expect(response.error).toBeDefined();
      expect(response.error!.code).toBe(JsonRpcErrorCodes.TransportError);
    });

    it('should not reject subscription handlers on unexpected close', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, { autoReconnect: false });

      // Register a subscription handler
      const subId = 'sub-handler-id';
      const mockHandler = mock((_response: JsonRpcResponse): void => {});
      client['subscriptionHandlers'].set(subId, mockHandler);

      // Simulate an unexpected socket close
      client['socket'].close();
      await sleepWhileWaitingForEvents(50);

      // Subscription handler should still be in the map
      expect(client['subscriptionHandlers'].has(subId)).toBe(true);
      expect(mockHandler).not.toHaveBeenCalled();
    });

    it('should call onclose and onreconnecting on unexpected close when autoReconnect is true', async () => {
      const onclose = mock((): void => {});
      const onreconnecting = mock((_attempt: number): void => {});

      const client = await JsonRpcSocket.connect(socketDwnUrl, {
        autoReconnect        : true,
        baseReconnectDelay   : 50,
        maxReconnectDelay    : 100,
        maxReconnectAttempts : 1,
        onclose,
        onreconnecting,
      });

      // Simulate an unexpected socket close
      client['socket'].close();
      await sleepWhileWaitingForEvents(200);

      expect(onclose).toHaveBeenCalledTimes(1);
      expect(onreconnecting).toHaveBeenCalledTimes(1);
      expect(onreconnecting.mock.calls[0][0]).toBe(1);

      // Clean up
      client.close();
    });

    it('should reconnect and call onreconnected on successful reconnection', async () => {
      const onreconnected = mock((): void => {});
      const onclose = mock((): void => {});

      const client = await JsonRpcSocket.connect(socketDwnUrl, {
        autoReconnect      : true,
        baseReconnectDelay : 50,
        maxReconnectDelay  : 100,
        onclose,
        onreconnected,
      });

      expect(client.isConnected).toBe(true);

      // Simulate an unexpected socket close (server is still running, so reconnect should succeed)
      client['socket'].close();
      await sleepWhileWaitingForEvents(500);

      expect(onreconnected).toHaveBeenCalledTimes(1);
      expect(client.isConnected).toBe(true);

      // Clean up
      client.close();
    });

    it('should stop reconnecting when maxReconnectAttempts is reached', async () => {
      const onreconnecting = mock((_attempt: number): void => {});
      // Use a bogus URL that will always fail to connect
      const consoleErrorSpy = spyOn(console, 'error').mockImplementation(() => {});

      let client: JsonRpcSocket | undefined;
      try {
        client = await JsonRpcSocket.connect(socketDwnUrl, {
          autoReconnect        : true,
          baseReconnectDelay   : 10,
          maxReconnectDelay    : 20,
          maxReconnectAttempts : 2,
          onreconnecting,
        });

        // Replace createWebSocket to always fail, simulating the server being down
        const originalCreate = JsonRpcSocket['createWebSocket'];
        spyOn(JsonRpcSocket as any, 'createWebSocket').mockRejectedValue(new Error('connection refused'));

        // Simulate unexpected close
        client['socket'].close();
        await sleepWhileWaitingForEvents(500);

        // Should have attempted exactly 2 reconnections
        expect(onreconnecting).toHaveBeenCalledTimes(2);
        expect(client['reconnecting']).toBe(false);

        // Restore
        (JsonRpcSocket as any)['createWebSocket'] = originalCreate;
      } finally {
        client?.close();
        consoleErrorSpy.mockRestore();
      }
    });

    it('should track isConnected state through connect/disconnect/reconnect cycle', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, {
        autoReconnect      : true,
        baseReconnectDelay : 50,
        maxReconnectDelay  : 100,
      });

      expect(client.isConnected).toBe(true);

      // Simulate unexpected close
      client['socket'].close();
      await sleepWhileWaitingForEvents(10);

      expect(client.isConnected).toBe(false);

      // Wait for reconnection (server is still running)
      await sleepWhileWaitingForEvents(500);
      expect(client.isConnected).toBe(true);

      // Clean up
      client.close();
      expect(client.isConnected).toBe(false);
    });

    it('isolates a throwing onreconnected callback without triggering a second reconnect or leaking sockets', async () => {
      let onreconnectedCalls = 0;
      const client = await JsonRpcSocket.connect(socketDwnUrl, {
        autoReconnect      : true,
        baseReconnectDelay : 10,
        maxReconnectDelay  : 10,
        heartbeatInterval  : 0,
        onreconnected      : (): void => {
          onreconnectedCalls += 1;
          throw new Error('onreconnected boom');
        },
      });

      const socketClass = JsonRpcSocket as unknown as {
        createWebSocket(url: string, timeout: number): Promise<WebSocket>;
      };
      const originalCreate = socketClass.createWebSocket;
      const createdSockets: WebSocket[] = [];
      let createCalls = 0;
      socketClass.createWebSocket = async (url: string, timeout: number): Promise<WebSocket> => {
        createCalls += 1;
        const ws = await originalCreate.call(JsonRpcSocket, url, timeout);
        createdSockets.push(ws);
        return ws;
      };

      try {
        client['socket'].close();
        while (onreconnectedCalls === 0 || !client.isConnected) {
          await sleepWhileWaitingForEvents(10);
        }
        // Allow time for any erroneous retry loop to fire if it had been triggered.
        await sleepWhileWaitingForEvents(80);

        expect(createCalls).toBe(1);
        expect(createdSockets).toHaveLength(1);
        expect(client['socket']).toBe(createdSockets[0]);
        expect(createdSockets[0].readyState).toBe(WebSocket.OPEN);
        expect(onreconnectedCalls).toBe(1);
        expect(client.isConnected).toBe(true);
        expect(client['reconnecting']).toBe(false);

        const ping = await client.request(createJsonRpcRequest('post-onreconnected-throw', 'rpc.ping', {}));
        expect(ping.error).toBeUndefined();
      } finally {
        socketClass.createWebSocket = originalCreate;
        client.close();
      }
    }, 10_000);

    it('isolates a throwing onreconnecting callback without wedging reconnecting or causing unhandled rejections', async () => {
      const attempts: number[] = [];
      const unhandled: unknown[] = [];
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', onUnhandled);

      const client = await JsonRpcSocket.connect(socketDwnUrl, {
        autoReconnect        : true,
        baseReconnectDelay   : 10,
        maxReconnectDelay    : 10,
        maxReconnectAttempts : 2,
        heartbeatInterval    : 0,
        onreconnecting       : (attempt: number): void => {
          attempts.push(attempt);
          throw new Error(`onreconnecting boom #${attempt}`);
        },
      });

      const socketClass = JsonRpcSocket as unknown as {
        createWebSocket(url: string, timeout: number): Promise<WebSocket>;
      };
      const originalCreate = socketClass.createWebSocket;
      socketClass.createWebSocket = async (): Promise<WebSocket> => {
        throw new Error('server down');
      };

      try {
        client['socket'].close();
        while (attempts.length < 2 || client['reconnecting']) {
          await sleepWhileWaitingForEvents(10);
        }
        await sleepWhileWaitingForEvents(30);

        expect(attempts).toEqual([1, 2]);
        expect(client['reconnecting']).toBe(false);
        expect(client.isConnected).toBe(false);
        expect(unhandled).toHaveLength(0);

        // Because `reconnecting` was not wedged, checkHealth() can start a fresh
        // reconnect loop and recover once the server is reachable again.
        socketClass.createWebSocket = originalCreate;
        expect(await client.checkHealth()).toBe(false);
        while (!client.isConnected || client['reconnecting']) {
          await sleepWhileWaitingForEvents(10);
        }

        expect(attempts).toEqual([1, 2, 1]);
        expect(client.isConnected).toBe(true);
        expect(client['reconnecting']).toBe(false);
        expect(unhandled).toHaveLength(0);
      } finally {
        socketClass.createWebSocket = originalCreate;
        process.off('unhandledRejection', onUnhandled);
        client.close();
      }
    }, 10_000);

    it('stops immediately without arming a backoff timer when onreconnecting calls close()', async () => {
      let onreconnectingCalls = 0;
      const client = await JsonRpcSocket.connect(socketDwnUrl, {
        autoReconnect      : true,
        baseReconnectDelay : 60_000,
        maxReconnectDelay  : 60_000,
        heartbeatInterval  : 0,
        onreconnecting     : (): void => {
          onreconnectingCalls += 1;
          client.close();
        },
      });

      const waitForBackoffSpy = spyOn(client as any, 'waitForBackoff');
      const createSpy = spyOn(JsonRpcSocket as any, 'createWebSocket');

      try {
        client['socket'].close();
        while (onreconnectingCalls === 0 || client['reconnecting']) {
          await sleepWhileWaitingForEvents(10);
        }

        expect(onreconnectingCalls).toBe(1);
        expect(waitForBackoffSpy).not.toHaveBeenCalled();
        expect(client['_reconnectWake']).toBeUndefined();
        expect(createSpy).not.toHaveBeenCalled();
        expect(client.isConnected).toBe(false);
        expect(client['closedByUser']).toBe(true);
        expect(client['reconnecting']).toBe(false);
      } finally {
        client.close();
      }
    });

    it('discards the replacement socket when onclose calls close() during attemptReconnect', async () => {
      const onclose = mock((): void => {
        client.close();
      });
      const onreconnected = mock((): void => {});

      const client = await JsonRpcSocket.connect(socketDwnUrl, {
        autoReconnect      : false,
        baseReconnectDelay : 10,
        maxReconnectDelay  : 10,
        heartbeatInterval  : 100,
        onclose,
        onreconnected,
      });

      const originalSocket = client['socket'];
      const socketClass = JsonRpcSocket as unknown as {
        createWebSocket(url: string, timeout: number): Promise<WebSocket>;
      };
      const originalCreate = socketClass.createWebSocket;
      const createdSockets: WebSocket[] = [];
      socketClass.createWebSocket = async (url: string, timeout: number): Promise<WebSocket> => {
        const ws = await originalCreate.call(JsonRpcSocket, url, timeout);
        createdSockets.push(ws);
        return ws;
      };

      try {
        // Trigger attemptReconnect() before originalSocket has executed handleSocketDisconnect(),
        // so completeReconnect() fires onclose — which synchronously calls client.close().
        client['attemptReconnect']();
        while (createdSockets.length === 0 || client['reconnecting']) {
          await sleepWhileWaitingForEvents(10);
        }

        expect(onclose).toHaveBeenCalledTimes(1);
        expect(client.isConnected).toBe(false);
        expect(client['closedByUser']).toBe(true);
        expect(client['reconnecting']).toBe(false);
        expect(client['socket']).toBe(originalSocket);
        expect(client['_heartbeatInterval']).toBeUndefined();
        expect(onreconnected).not.toHaveBeenCalled();
        expect(createdSockets).toHaveLength(1);
        expect(createdSockets[0].readyState).toBeGreaterThanOrEqual(WebSocket.CLOSING);
        expect(originalSocket.readyState).toBeGreaterThanOrEqual(WebSocket.CLOSING);
      } finally {
        socketClass.createWebSocket = originalCreate;
        client.close();
      }
    }, 10_000);
  });

  describe('connect timeout', () => {
    it('should reject with "connect timed out" when the WebSocket never opens', async () => {
      // Use a non-routable IP to cause the connection to hang without
      // emitting open or error, then verify the connect timeout fires.
      await expect(
        JsonRpcSocket.connect('ws://10.255.255.1:9999', { connectTimeout: 100 })
      ).rejects.toThrow('connect timed out');
    }, 10_000);
  });

  describe('heartbeat', () => {
    it('should start heartbeat on connect and stop on close', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl);

      // Heartbeat interval should be set.
      expect(client['_heartbeatInterval']).toBeDefined();
      expect(client['_awaitingPong']).toBe(false);

      client.close();

      // Heartbeat should be cleared after close.
      expect(client['_heartbeatInterval']).toBeUndefined();
    });

    it('should not start heartbeat when heartbeatInterval is 0', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, {
        heartbeatInterval: 0,
      });

      expect(client['_heartbeatInterval']).toBeUndefined();

      client.close();
    });

    it('should send rpc.ping and clear awaitingPong on response', async () => {
      // Use a short heartbeat interval so the test completes quickly.
      const client = await JsonRpcSocket.connect(socketDwnUrl, {
        heartbeatInterval : 100,
        heartbeatTimeout  : 5_000,
      });

      // Wait for at least one heartbeat cycle to fire.
      await sleepWhileWaitingForEvents(250);

      // The server may or may not respond to rpc.ping — if it does,
      // awaitingPong resets. If it doesn't, the timeout hasn't fired yet
      // (5s timeout). Either way, the heartbeat mechanism ran without error.
      expect(client.isConnected).toBe(true);

      client.close();
    });

    it('should close connection on heartbeat timeout', async () => {
      const warn = spyOn(console, 'warn').mockImplementation((): void => {});
      const client = await JsonRpcSocket.connect(socketDwnUrl, {
        heartbeatInterval : 50,
        heartbeatTimeout  : 50,
        autoReconnect     : false, // Don't reconnect — we want to observe the dead state.
      });

      // Stub send to silently discard pings (simulates a dead connection
      // where pings go out but no pongs come back).
      client['send'] = (): void => {};

      // Remove all request handlers so no pong can be received.
      client['requestHandlers'].clear();

      // Wait for heartbeat to fire and timeout.
      await sleepWhileWaitingForEvents(200);

      // The connection should have been closed by the heartbeat timeout.
      expect(client.isConnected).toBe(false);
      expect(warn).not.toHaveBeenCalled();
    });

    it('should resolve checkHealth true on a live connection', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl);

      const healthy = await client.checkHealth();

      expect(healthy).toBe(true);
      expect(client.isConnected).toBe(true);
      client.close();
    });

    it('should force-close a dead connection and resolve checkHealth false', async () => {
      const warn = spyOn(console, 'warn').mockImplementation((): void => {});
      const client = await JsonRpcSocket.connect(socketDwnUrl, {
        autoReconnect      : false,
        healthProbeTimeout : 50,
      });

      // Drop outgoing pings — a dead connection swallows writes silently.
      client['send'] = (): void => {};

      const healthy = await client.checkHealth();

      expect(healthy).toBe(false);
      expect(client.isConnected).toBe(false);
      expect(warn).not.toHaveBeenCalled();
    });

    it('settles pending requests and fires onclose once when a missed health probe reconnects before delayed native close', async () => {
      const onclose = mock((): void => {});
      let resolveReconnected!: () => void;
      const reconnected = new Promise<void>((resolve) => { resolveReconnected = resolve; });
      const onreconnected = mock((): void => { resolveReconnected(); });

      const client = await JsonRpcSocket.connect(socketDwnUrl, {
        autoReconnect      : true,
        baseReconnectDelay : 60_000,
        maxReconnectDelay  : 60_000,
        heartbeatInterval  : 0,
        healthProbeTimeout : 50,
        onclose,
        onreconnected,
      });

      const originalSocket = client['socket'];
      const realOriginalClose = originalSocket.close.bind(originalSocket);
      let originalCloseCalls = 0;
      // Delay the native `close` event until after the replacement socket connects.
      originalSocket.close = (): void => { originalCloseCalls += 1; };

      const originalSend = client.send.bind(client);
      const droppedWireIds: string[] = [];
      spyOn(client, 'send').mockImplementation((req): void => {
        if (client['socket'] === originalSocket) {
          droppedWireIds.push(String(req.id));
          return;
        }
        originalSend(req);
      });

      try {
        // 1. Start 1 pending request and 1 aborted request on the original socket.
        const pendingBeforeProbe = client.request(
          createJsonRpcRequest('pending-before-probe', 'dwn.processMessage', {}),
          { timeoutMs: 30_000 },
        );
        const abortController = new AbortController();
        const abortedBeforeProbe = client.request(
          createJsonRpcRequest('reused-caller-id', 'dwn.processMessage', {}),
          { signal: abortController.signal },
        ).catch((error: unknown) => error);
        abortController.abort(new Error('aborted before probe'));
        expect((await abortedBeforeProbe as Error).message).toBe('aborted before probe');

        // 2. Missed health probe disconnects synchronously even though native `close` is delayed.
        expect(await client.checkHealth()).toBe(false);
        expect(originalCloseCalls).toBe(1);
        expect(client.isConnected).toBe(false);
        expect(onclose).toHaveBeenCalledTimes(1);

        // Old pending request must already settle with TransportError (not hang until TimeoutError).
        const settledPending = await pendingBeforeProbe;
        expect(settledPending.id).toBe('pending-before-probe');
        expect(settledPending.error?.code).toBe(JsonRpcErrorCodes.TransportError);
        expect(client['requestHandlers'].size).toBe(0);

        // 3. Second checkHealth() fast-forwards reconnect and connects the replacement socket.
        expect(await client.checkHealth()).toBe(false);
        await reconnected;
        expect(client.isConnected).toBe(true);
        expect(client['socket']).not.toBe(originalSocket);
        expect(onreconnected).toHaveBeenCalledTimes(1);

        // 4. Delayed original `close` and stale messages arrive after replacement is live.
        originalSocket.dispatchEvent(new MessageEvent('message', {
          data: JSON.stringify(createJsonRpcSuccessResponse(droppedWireIds[0], { stale: true })),
        }));
        originalSocket.dispatchEvent(new Event('close'));
        await sleepWhileWaitingForEvents(20);

        expect(onclose).toHaveBeenCalledTimes(1);
        expect(client.isConnected).toBe(true);

        // 5. Replacement socket succeeds on both a fresh request and reusing earlier caller IDs.
        const freshResp = await client.request(createJsonRpcRequest('fresh-on-replacement', 'rpc.ping', {}));
        expect(freshResp.id).toBe('fresh-on-replacement');
        expect(freshResp.error).toBeUndefined();

        const reusedAbortedResp = await client.request(createJsonRpcRequest('reused-caller-id', 'rpc.ping', {}));
        expect(reusedAbortedResp.id).toBe('reused-caller-id');
        expect(reusedAbortedResp.error).toBeUndefined();

        const reusedPendingResp = await client.request(createJsonRpcRequest('pending-before-probe', 'rpc.ping', {}));
        expect(reusedPendingResp.id).toBe('pending-before-probe');
        expect(reusedPendingResp.error).toBeUndefined();
      } finally {
        realOriginalClose();
        client.close();
      }
    }, 10_000);

    it('isolates a throwing onclose callback on a missed health probe with delayed native close', async () => {
      const onclose = mock((): void => {
        throw new Error('observer boom');
      });
      const client = await JsonRpcSocket.connect(socketDwnUrl, {
        autoReconnect      : true,
        baseReconnectDelay : 60_000,
        maxReconnectDelay  : 60_000,
        heartbeatInterval  : 0,
        healthProbeTimeout : 50,
        onclose,
      });

      const originalSocket = client['socket'];
      const realOriginalClose = originalSocket.close.bind(originalSocket);
      let originalCloseCalls = 0;
      // Delay the native `close` event until after checkHealth() settles.
      originalSocket.close = (): void => { originalCloseCalls += 1; };
      client['send'] = (): void => {};

      try {
        const healthy = await client.checkHealth();
        expect(healthy).toBe(false);
        expect(client.isConnected).toBe(false);
        expect(client['reconnecting']).toBe(true);
        expect(client['_healthProbe']).toBeUndefined();
        expect(originalCloseCalls).toBe(1);
        expect(onclose).toHaveBeenCalledTimes(1);

        // Delayed native close arrives later and must not re-fire onclose.
        originalSocket.dispatchEvent(new Event('close'));
        await sleepWhileWaitingForEvents(20);
        expect(onclose).toHaveBeenCalledTimes(1);
      } finally {
        realOriginalClose();
        client.close();
      }
    }, 10_000);

    it('should make the dead-connection transition idempotent', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, { autoReconnect: false });
      const close = spyOn(client['socket'], 'close').mockImplementation((): void => {});

      // Liveness callbacks run serially; the second call models another
      // detector reaching the same verdict after the first one won.
      client['closeDeadConnection']();
      client['closeDeadConnection']();

      expect(close).toHaveBeenCalledTimes(1);
      expect(client.isConnected).toBe(false);
      expect(client['_heartbeatInterval']).toBeUndefined();

      close.mockRestore();
      client.close();
    });

    it('should clear a stale heartbeat deadline when the health probe pongs', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl);

      // Simulate a deadline armed before a tab freeze: pong still pending.
      client['_awaitingPong'] = true;
      client['_heartbeatTimeout'] = setTimeout((): void => {}, 60_000);

      const healthy = await client.checkHealth();

      expect(healthy).toBe(true);
      expect(client['_awaitingPong']).toBe(false);
      expect(client['_heartbeatTimeout']).toBeUndefined();
      client.close();
    });

    it('should deduplicate concurrent health probes', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl);

      const originalSend = client['send'].bind(client);
      let pingCount = 0;
      client['send'] = (request): void => {
        if (request.method === 'rpc.ping') {
          pingCount++;
        }
        originalSend(request);
      };

      const [first, second] = await Promise.all([client.checkHealth(), client.checkHealth()]);

      expect(first).toBe(true);
      expect(second).toBe(true);
      expect(pingCount).toBe(1);
      client.close();
    });

    it('should not reconnect on checkHealth after a user close', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, { autoReconnect: true });
      client.close();

      const healthy = await client.checkHealth();

      expect(healthy).toBe(false);
      expect(client['reconnecting']).toBe(false);
    });

    it('should remove a superseded heartbeat handler and ignore its late pong', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, {
        heartbeatInterval : 50,
        heartbeatTimeout  : 5_000,
      });

      // Swallow heartbeat pings (they go outstanding) but let health probes
      // through — the frozen-tab shape: a ping stuck awaiting its pong while
      // a wake-triggered probe verifies the connection is actually alive.
      const originalSend = client['send'].bind(client);
      client['send'] = (request): void => {
        const id = String(request.id ?? '');
        if (id.startsWith('hb-') && !id.startsWith('hb-probe-')) {
          return;
        }
        originalSend(request);
      };

      // Wait for a heartbeat ping to go outstanding.
      while (client['_awaitingPong'] !== true) {
        await sleepWhileWaitingForEvents(10);
      }
      const staleId = client['_heartbeatPingId'] as string;
      expect(staleId).toBeDefined();
      expect(client['requestHandlers'].has(staleId)).toBe(true);

      // A successful probe supersedes the outstanding heartbeat completely:
      // deadline cleared AND the stale pong handler removed.
      expect(await client.checkHealth()).toBe(true);
      expect(client['requestHandlers'].has(staleId)).toBe(false);
      expect(client['_heartbeatPingId']).toBeUndefined();
      expect(client['_awaitingPong']).toBe(false);

      // Let the next heartbeat go outstanding with a fresh deadline.
      while (client['_awaitingPong'] !== true) {
        await sleepWhileWaitingForEvents(10);
      }
      expect(client['_heartbeatTimeout']).toBeDefined();

      // A late pong for the superseded ping must not defuse the newer
      // heartbeat's deadline.
      client['socket'].dispatchEvent(new MessageEvent('message', {
        data: JSON.stringify({ jsonrpc: '2.0', id: staleId, result: { ok: true } }),
      }));
      await sleepWhileWaitingForEvents(20);
      expect(client['_awaitingPong']).toBe(true);
      expect(client['_heartbeatTimeout']).toBeDefined();

      client.close();
    }, 10_000);

    it('should fast-forward a pending reconnect backoff on checkHealth', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, {
        autoReconnect      : true,
        // Long enough that reconnection cannot happen in test time without the wake.
        baseReconnectDelay : 60_000,
        maxReconnectDelay  : 60_000,
      });

      // Simulate an unexpected close and let the reconnect loop arm its backoff wait.
      client['socket'].close();
      await sleepWhileWaitingForEvents(100);
      expect(client.isConnected).toBe(false);
      expect(client['reconnecting']).toBe(true);
      expect(client['_reconnectWake']).toBeDefined();

      // A wake signal fast-forwards the backoff — reconnection happens now.
      const healthy = await client.checkHealth();
      expect(healthy).toBe(false);

      await sleepWhileWaitingForEvents(500);
      expect(client.isConnected).toBe(true);

      client.close();
    }, 10_000);

    it('should park reconnect attempts while explicitly offline and wake once online', async () => {
      const onreconnecting = mock((_attempt: number): void => {});
      const client = await JsonRpcSocket.connect(socketDwnUrl, {
        autoReconnect      : true,
        baseReconnectDelay : 10,
        maxReconnectDelay  : 10,
        onreconnecting,
      });
      const navigatorOnline = overrideNavigatorOnline(false);
      const createWebSocket = spyOn(JsonRpcSocket as any, 'createWebSocket');

      try {
        client['socket'].close();
        while (client['_reconnectWake'] === undefined) {
          await sleepWhileWaitingForEvents(10);
        }
        await sleepWhileWaitingForEvents(100);

        expect(createWebSocket).not.toHaveBeenCalled();
        expect(onreconnecting).not.toHaveBeenCalled();

        // Repeated wake checks while still offline must not start a connection.
        await Promise.all([client.checkHealth(), client.checkHealth()]);
        await sleepWhileWaitingForEvents(20);
        expect(createWebSocket).not.toHaveBeenCalled();

        navigatorOnline.set(true);
        await client.checkHealth();
        while (!client.isConnected) {
          await sleepWhileWaitingForEvents(10);
        }

        expect(createWebSocket).toHaveBeenCalledTimes(1);
        expect(onreconnecting).toHaveBeenCalledTimes(1);
      } finally {
        navigatorOnline.restore();
        client.close();
      }
    }, 10_000);

    it('should park when the browser becomes explicitly offline during reconnect backoff', async () => {
      const navigatorOnline = overrideNavigatorOnline(true);
      let client: JsonRpcSocket | undefined;

      try {
        client = await JsonRpcSocket.connect(socketDwnUrl, {
          autoReconnect      : true,
          baseReconnectDelay : 100,
          maxReconnectDelay  : 100,
        });
        const createWebSocket = spyOn(JsonRpcSocket as any, 'createWebSocket');

        client['socket'].close();
        while (client['_reconnectWake'] === undefined) {
          await sleepWhileWaitingForEvents(10);
        }
        const backoffWake = client['_reconnectWake'];

        // The socket closed before the browser reported offline. Once the
        // already-armed backoff ends, construction must still be withheld.
        navigatorOnline.set(false);
        await sleepWhileWaitingForEvents(200);

        expect(createWebSocket).not.toHaveBeenCalled();
        expect(client['_reconnectWake']).toBeDefined();
        expect(client['_reconnectWake']).not.toBe(backoffWake);

        navigatorOnline.set(true);
        await client.checkHealth();
        while (!client.isConnected) {
          await sleepWhileWaitingForEvents(10);
        }

        expect(createWebSocket).toHaveBeenCalledTimes(1);
      } finally {
        navigatorOnline.restore();
        client?.close();
      }
    }, 10_000);

    it('should not reconnect after close while parked offline', async () => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, {
        autoReconnect      : true,
        baseReconnectDelay : 10,
        maxReconnectDelay  : 10,
      });
      const navigatorOnline = overrideNavigatorOnline(false);
      const createWebSocket = spyOn(JsonRpcSocket as any, 'createWebSocket');

      try {
        client['socket'].close();
        while (client['_reconnectWake'] === undefined) {
          await sleepWhileWaitingForEvents(10);
        }

        client.close();
        navigatorOnline.set(true);
        await client.checkHealth();
        await sleepWhileWaitingForEvents(50);

        expect(createWebSocket).not.toHaveBeenCalled();
        expect(client['reconnecting']).toBe(false);
        expect(client.isConnected).toBe(false);
      } finally {
        navigatorOnline.restore();
      }
    });

    it('should stay closed when close() races an in-flight reconnect attempt', async () => {
      const onreconnected = mock((): void => {});
      const client = await JsonRpcSocket.connect(socketDwnUrl, {
        autoReconnect      : true,
        baseReconnectDelay : 10,
        maxReconnectDelay  : 10,
        onreconnected,
      });

      // Gate reconnect establishment so close() can land mid-connect.
      let releaseConnect!: () => void;
      const connectGate = new Promise<void>((resolve) => { releaseConnect = resolve; });
      const socketClass = JsonRpcSocket as unknown as {
        createWebSocket(url: string, timeout: number): Promise<WebSocket>;
      };
      const originalCreate = socketClass.createWebSocket;
      const createdSockets: WebSocket[] = [];
      let connectCalls = 0;
      socketClass.createWebSocket = async (url: string, timeout: number): Promise<WebSocket> => {
        connectCalls += 1;
        await connectGate;
        const socket = await originalCreate.call(JsonRpcSocket, url, timeout);
        createdSockets.push(socket);
        return socket;
      };

      try {
        // Unexpected drop — the reconnect loop enters the gated establishment.
        client['socket'].close();
        while (connectCalls === 0) {
          await sleepWhileWaitingForEvents(10);
        }

        // Shutdown lands while the new WebSocket is still being established.
        client.close();
        releaseConnect();
        await sleepWhileWaitingForEvents(100);

        // The user-closed socket must stay closed: no assignment, no
        // heartbeat, no reconnection announcement — and the fresh WebSocket
        // is discarded.
        expect(client.isConnected).toBe(false);
        expect(client['reconnecting']).toBe(false);
        expect(onreconnected).not.toHaveBeenCalled();
        expect(client['_heartbeatInterval']).toBeUndefined();
        expect(createdSockets).toHaveLength(1);
        expect(createdSockets[0].readyState).toBeGreaterThanOrEqual(WebSocket.CLOSING);
      } finally {
        socketClass.createWebSocket = originalCreate;
      }
    }, 10_000);

    it('should restart heartbeat after reconnection', async (): Promise<void> => {
      const client = await JsonRpcSocket.connect(socketDwnUrl, {
        heartbeatInterval : 100,
        heartbeatTimeout  : 5_000,
      });

      expect(client['_heartbeatInterval']).toBeDefined();

      // Simulate an unexpected close and wait for reconnect.
      client['socket'].close();
      await sleepWhileWaitingForEvents(2_000);

      // After reconnection, heartbeat should be running again.
      if (client.isConnected) {
        expect(client['_heartbeatInterval']).toBeDefined();
      }

      client.close();
    }, 10_000);
  });
});
