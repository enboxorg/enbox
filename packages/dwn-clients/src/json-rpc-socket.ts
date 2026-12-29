import type { JsonRpcId, JsonRpcRequest, JsonRpcResponse } from './json-rpc.js';

import { computeBackoffDelay } from './backoff.js';
import { isExplicitlyOffline } from '@enbox/common';
import { SocketUnavailableError } from './dwn-rpc-error.js';
import { createJsonRpcSubscriptionRequest, JsonRpcErrorCodes, parseJson } from './json-rpc.js';
import { createTimeoutError, getAbortReason, MAX_TIMEOUT_MS, validateTimeoutMs } from './request-timeout.js';

const textDecoder = new TextDecoder();

/**
 * Converts WebSocket message data to a string.
 * Bun's native WebSocket delivers `event.data` as an `ArrayBuffer`,
 * whereas Node.js `ws` delivers it as a `string`.
 */
function toText(data: unknown): string {
  if (typeof data === 'string') {
    return data;
  }
  if (data instanceof ArrayBuffer || data instanceof Uint8Array) {
    return textDecoder.decode(data);
  }
  return String(data);
}

function parseJsonRpcResponse(data: unknown): JsonRpcResponse | undefined {
  const parsed: unknown = parseJson(toText(data));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const response = parsed as JsonRpcResponse;
  const { id } = response;
  if (typeof id !== 'string' && typeof id !== 'number' && id !== null) {
    return undefined;
  }
  return response;
}

// These were arbitrarily chosen, but can be modified via connect options
const CONNECT_TIMEOUT = 3_000;
const RESPONSE_TIMEOUT = 30_000;

/** Default reconnection settings. */
const DEFAULT_BASE_RECONNECT_DELAY = 1_000;
const DEFAULT_MAX_RECONNECT_DELAY = 30_000;
const DEFAULT_MAX_RECONNECT_ATTEMPTS = Infinity;

/** Default heartbeat settings. */
const DEFAULT_HEARTBEAT_INTERVAL = 30_000;
const DEFAULT_HEARTBEAT_TIMEOUT = 10_000;

/** Default deadline for an on-demand health probe pong. */
const DEFAULT_HEALTH_PROBE_TIMEOUT = 5_000;

export type JsonRpcRequestOptions = {
  /** Optional abort signal that cancels waiting for the response. */
  signal?: AbortSignal;
  /** Optional response timeout in milliseconds, overriding the socket default. */
  timeoutMs?: number;
};

export interface JsonRpcSocketOptions {
  /** socket connection timeout in milliseconds */
  connectTimeout?: number;
  /** Response timeout in milliseconds; subscription opens refresh it on incoming replay frames. */
  responseTimeout?: number;
  /** optional connection close handler */
  onclose?: () => void;
  /** optional socket error handler */
  onerror?: (error?: any) => void;

  /**
   * Whether to automatically reconnect on unexpected close.
   * Defaults to `true`. Set to `false` to disable auto-reconnect.
   */
  autoReconnect?: boolean;

  /** Base delay in ms for exponential backoff reconnection. Default 1000. */
  baseReconnectDelay?: number;

  /** Maximum delay in ms for exponential backoff reconnection. Default 30000. */
  maxReconnectDelay?: number;

  /** Maximum number of reconnection attempts. Default `Infinity`. */
  maxReconnectAttempts?: number;

  /** Called when a reconnection attempt is about to start. */
  onreconnecting?: (attempt: number) => void;

  /** Called when the socket has successfully reconnected. */
  onreconnected?: () => void;

  /**
   * Interval in ms between heartbeat pings. Set to `0` to disable.
   * Default 30000 (30s).
   */
  heartbeatInterval?: number;

  /**
   * How long in ms to wait for a pong before considering the connection dead.
   * Default 10000 (10s).
   */
  heartbeatTimeout?: number;

  /**
   * How long in ms an on-demand {@link JsonRpcSocket.checkHealth} probe waits
   * for a pong before force-closing the connection. Default 5000 (5s).
   */
  healthProbeTimeout?: number;
}

/**
 * JSON RPC Socket Client for WebSocket request/response and long-running subscriptions.
 *
 * Supports automatic reconnection with exponential backoff when the connection
 * drops unexpectedly. Subscription message handlers survive reconnection — they
 * are re-registered on the new underlying socket automatically.
 */
export class JsonRpcSocket {
  /**
   * Map of wire JSON-RPC id → parsed-response handler for in-flight one-shot
   * requests, heartbeat pings, and health probes. Entries are removed on
   * response, abort, timeout, or disconnect.
   */
  private readonly requestHandlers = new Map<JsonRpcId, (response: JsonRpcResponse) => void>();

  /**
   * Map of subscription JSON-RPC id → parsed-response handler for active
   * subscriptions. Subscription handlers survive reconnection until closed.
   */
  private readonly subscriptionHandlers = new Map<JsonRpcId, (response: JsonRpcResponse) => void>();

  /**
   * Physical WebSocket instances that have already executed
   * {@link handleSocketDisconnect}, guaranteeing per-socket teardown and
   * `onclose` fire at most once even if a native `close` event arrives late.
   */
  private readonly disconnectedSockets = new WeakSet<WebSocket>();

  /** The URL to connect/reconnect to. */
  private readonly url: string;

  /** Stored options for reconnection. */
  private readonly options: JsonRpcSocketOptions;

  /** Whether `close()` was called intentionally by the user. */
  private closedByUser = false;

  /** Whether a reconnection attempt is currently in progress. */
  private reconnecting = false;

  /** Whether the socket is currently connected. */
  private _isConnected = false;

  /** Heartbeat interval timer. */
  private _heartbeatInterval: ReturnType<typeof setInterval> | undefined;

  /** Heartbeat timeout timer — fires when a pong is not received in time. */
  private _heartbeatTimeout: ReturnType<typeof setTimeout> | undefined;

  /** Whether a heartbeat pong is pending. */
  private _awaitingPong = false;

  /** Request id of the outstanding heartbeat ping — the active generation. */
  private _heartbeatPingId: JsonRpcId | undefined;

  /** In-flight on-demand health probe, deduplicating concurrent checks. */
  private _healthProbe: Promise<boolean> | undefined;

  /** Resolver that wakes the pending reconnect delay or explicit-offline wait. */
  private _reconnectWake: (() => void) | undefined;

  private constructor(
    private socket: WebSocket,
    private readonly responseTimeout: number,
    url: string,
    options: JsonRpcSocketOptions,
  ) {
    this.url = url;
    this.options = options;
    this._isConnected = true;
  }

  /** Whether the socket is currently connected. */
  public get isConnected(): boolean {
    return this._isConnected;
  }

  /** Whether {@link close} was called — a user-closed socket never reconnects. */
  public get isClosedByUser(): boolean {
    return this.closedByUser;
  }

  public static async connect(url: string, options: JsonRpcSocketOptions = {}): Promise<JsonRpcSocket> {
    const { connectTimeout = CONNECT_TIMEOUT, responseTimeout = RESPONSE_TIMEOUT } = options;

    if (isExplicitlyOffline()) {
      throw new SocketUnavailableError('JsonRpcSocket: connection refused — browser is explicitly offline');
    }

    let socket: WebSocket;
    try {
      socket = await JsonRpcSocket.createWebSocket(url, connectTimeout);
    } catch (error) {
      // Notify the onerror handler if one was provided, even for connection-time errors.
      JsonRpcSocket.invokeCallback(options.onerror, error);
      throw error;
    }

    const jsonRpcSocket = new JsonRpcSocket(socket, responseTimeout, url, options);
    jsonRpcSocket.wireSocket(socket);
    jsonRpcSocket.startHeartbeat();

    return jsonRpcSocket;
  }

  /**
   * Closes the socket and stops reconnection attempts.
   */
  public close(): void {
    this.closedByUser = true;
    this._reconnectWake?.();
    const current = this.socket;
    try {
      this.handleSocketDisconnect(current);
    } finally {
      current.close();
    }
  }

  /**
   * Verifies the connection is actually alive right now.
   *
   * The periodic heartbeat rides on JS timers, which browsers throttle or
   * freeze in backgrounded tabs and across system sleep — a connection can be
   * dead for minutes before the next timer fires. Call this on wake signals
   * (tab became visible, browser back online) to force the verdict immediately:
   *
   * - Connected: sends an out-of-band `rpc.ping` with a short deadline. A pong
   *   resolves `true`; a miss force-closes the socket, which triggers the
   *   normal auto-reconnect (and resubscription) path, and resolves `false`.
   * - Reconnecting: fast-forwards the pending backoff wait so the next attempt
   *   starts now instead of after a (possibly throttled) delay.
   * - Disconnected with auto-reconnect enabled: starts a fresh reconnect loop.
   */
  public async checkHealth(): Promise<boolean> {
    if (this.closedByUser) {
      return false;
    }

    if (!this._isConnected) {
      if (this.reconnecting) {
        this._reconnectWake?.();
      } else if (this.options.autoReconnect ?? true) {
        this.attemptReconnect();
      }
      return false;
    }

    this._healthProbe ??= this.probeConnection().finally((): void => {
      this._healthProbe = undefined;
    });
    return this._healthProbe;
  }

  /**
   * Sends a JSON-RPC request through the socket and waits for a single response.
   *
   * Rejects with {@link SocketUnavailableError} when the socket is not
   * connected. The typed pre-transmission boundary lets an explicit WebSocket
   * caller retry without implying any transport fallback policy.
   */
  public request(request: JsonRpcRequest, options?: JsonRpcRequestOptions): Promise<JsonRpcResponse> {
    return this.requestWithProgress(request, undefined, options);
  }

  private async requestWithProgress(
    request: JsonRpcRequest,
    onSent?: (refresh: () => void) => void,
    options?: JsonRpcRequestOptions,
  ): Promise<JsonRpcResponse> {
    options?.signal?.throwIfAborted();
    validateTimeoutMs(options?.timeoutMs);

    const responseTimeout = options?.timeoutMs ?? this.responseTimeout;
    if (Number.isNaN(responseTimeout) || responseTimeout <= 0) {
      throw createTimeoutError();
    }

    if (!this._isConnected) {
      throw new SocketUnavailableError('JsonRpcSocket: request refused — socket is not connected');
    }

    const callerId = request.id ??= crypto.randomUUID();
    const wireId = this.allocateWireRequestId();

    return new Promise((resolve, reject) => {
      const signal = options?.signal;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      let deadline = performance.now() + responseTimeout;
      const refresh = (): void => { deadline = performance.now() + responseTimeout; };

      const cleanup = (): void => {
        clearTimeout(timeout);
        timeout = undefined;
        if (this.requestHandlers.get(wireId) === handleResponse) {
          this.requestHandlers.delete(wireId);
        }
        signal?.removeEventListener('abort', onAbort);
      };

      const onAbort = (): void => {
        cleanup();
        reject(getAbortReason(signal!));
      };

      const expire = (): void => {
        const remaining = deadline - performance.now();
        if (remaining > 0) {
          timeout = setTimeout(expire, Math.min(remaining, MAX_TIMEOUT_MS));
          return;
        }
        cleanup();
        reject(createTimeoutError());
      };

      const handleResponse = (response: JsonRpcResponse): void => {
        cleanup();
        resolve({ ...response, id: callerId });
      };

      this.requestHandlers.set(wireId, handleResponse);
      signal?.addEventListener('abort', onAbort, { once: true });
      timeout = setTimeout(expire, Math.min(responseTimeout, MAX_TIMEOUT_MS));
      try {
        this.send({ ...request, id: wireId });
        onSent?.(refresh);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  }

  /**
   * Allocates a fresh 36-char UUID wire id not currently in use by any request
   * or subscription handler, so late replies for aborted/timed-out requests
   * cannot collide with subsequent requests or subscriptions.
   */
  private allocateWireRequestId(): string {
    let wireId: string;
    do {
      wireId = crypto.randomUUID();
    } while (this.requestHandlers.has(wireId) || this.subscriptionHandlers.has(wireId));
    return wireId;
  }

  /**
   * Sends a JSON-RPC request through the socket and keeps a listener open to read associated responses as they arrive.
   * Returns a close method to clean up the listener. `onCloseReady` exposes it
   * after transmission so an existing logical handle can cancel pending replay.
   */
  public async subscribe(
    request: JsonRpcRequest,
    listener: (response: JsonRpcResponse) => void,
    onCloseReady?: (close: () => Promise<void>) => void,
  ): Promise<{
    response: JsonRpcResponse;
    close?: () => Promise<void>;
   }> {

    if (!request.method.startsWith('rpc.subscribe.')) {
      throw new Error('subscribe rpc requests must include the `rpc.subscribe` prefix');
    }

    if (!request.subscription) {
      throw new Error('subscribe rpc requests must include subscribe options');
    }

    const subscriptionId = request.subscription.id;

    // Preserve any existing handler for this subscriptionId so that a rejected
    // duplicate-subscribe attempt does not clobber an active subscription.
    const existingHandler = this.subscriptionHandlers.get(subscriptionId);
    let refreshTimeout: (() => void) | undefined;

    const restoreHandler = (): void => {
      if (this.subscriptionHandlers.get(subscriptionId) !== socketEventListener) {
        return;
      }
      if (existingHandler !== undefined) {
        this.subscriptionHandlers.set(subscriptionId, existingHandler);
      } else {
        this.subscriptionHandlers.delete(subscriptionId);
      }
    };

    const socketEventListener = (jsonRpcResponse: JsonRpcResponse): void => {
      if (jsonRpcResponse.id === subscriptionId) {
        // Replay may outlast an ordinary RPC deadline while continuing to make progress.
        refreshTimeout?.();
        if (jsonRpcResponse.error !== undefined) {
          // remove the event listener upon receipt of a JSON RPC Error.
          this.subscriptionHandlers.delete(subscriptionId);
          this.closeSubscription(subscriptionId).catch(() => {
            // swallow timeout errors; the subscription is already cleaned up locally.
          });
        }
        listener(jsonRpcResponse);
      }
    };

    this.subscriptionHandlers.set(subscriptionId, socketEventListener);

    const close = async (): Promise<void> => {
      this.subscriptionHandlers.delete(subscriptionId);
      await this.closeSubscription(subscriptionId);
    };
    let response: JsonRpcResponse;
    try {
      response = await this.requestWithProgress(request, (refresh): void => {
        refreshTimeout = refresh;
        onCloseReady?.(close);
      });
    } catch (error) {
      restoreHandler();
      if (existingHandler === undefined) {
        // Relinquish a pending open without delaying rejection on another RPC deadline.
        void close().catch((): void => {});
      }
      throw error;
    } finally {
      refreshTimeout = undefined;
    }
    if (response.error) {
      // Restore the previous handler if one existed, otherwise clean up.
      restoreHandler();
      return { response };
    }

    return {
      response,
      close
    };
  }

  /**
   * Removes only the local subscription response handler for `id` without
   * sending `rpc.subscribe.close` over the wire. Used when a higher layer
   * supersedes a dead physical binding on reconnect or connection adoption.
   */
  public removeSubscriptionListener(id: JsonRpcId): void {
    this.subscriptionHandlers.delete(id);
  }

  private closeSubscription(id: JsonRpcId): Promise<JsonRpcResponse> {
    const requestId = crypto.randomUUID();
    const request = createJsonRpcSubscriptionRequest(requestId, 'rpc.subscribe.close', {}, id);
    return this.request(request);
  }

  /**
   * Sends a JSON-RPC request through the socket. You must subscribe to a message listener separately to capture the response.
   */
  public send(request: JsonRpcRequest):void {
    this.socket.send(JSON.stringify(request));
  }

  // ---------------------------------------------------------------------------
  // Internal: socket wiring and reconnection
  // ---------------------------------------------------------------------------

  /**
   * Creates and connects a raw WebSocket, resolving when `open` fires.
   */
  private static createWebSocket(url: string, connectTimeout: number): Promise<WebSocket> {
    return new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(url);

      const onOpen = (): void => {
        cleanup();
        resolve(ws);
      };

      const onError = (error: any): void => {
        cleanup();
        reject(error);
      };

      const timer = setTimeout(() => {
        cleanup();
        ws.close();
        reject(new Error('connect timed out'));
      }, connectTimeout);

      const cleanup = (): void => {
        clearTimeout(timer);
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onError);
      };

      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onError);
    });
  }

  /** Invokes an optional lifecycle callback, isolating observer errors from transport state. */
  private static invokeCallback<TArgs extends unknown[]>(
    callback: ((...args: TArgs) => void) | undefined,
    ...args: TArgs
  ): void {
    try {
      callback?.(...args);
    } catch {
      /* isolate observer exceptions from transport lifecycle */
    }
  }

  /** Best-effort close for a WebSocket whose teardown errors must not escape. */
  private static closeSocketBestEffort(ws: WebSocket): void {
    try {
      ws.close();
    } catch {
      /* best effort */
    }
  }

  /**
   * Wires the `onmessage`, `onclose`, and `onerror` handlers for a given
   * WebSocket instance. Called both on initial connect and on reconnect.
   */
  private wireSocket(ws: WebSocket): void {
    ws.addEventListener('message', (event: { data: any }) => {
      if (ws !== this.socket || !this._isConnected) {
        return;
      }
      const jsonRpcResponse = parseJsonRpcResponse(event.data);
      if (jsonRpcResponse === undefined) {
        return;
      }
      const handler = this.requestHandlers.get(jsonRpcResponse.id)
        ?? this.subscriptionHandlers.get(jsonRpcResponse.id);
      if (typeof handler === 'function') {
        handler(jsonRpcResponse);
      }
    });

    ws.addEventListener('close', () => {
      this.handleSocketDisconnect(ws);
    }, { once: true });

    ws.addEventListener('error', (error: any) => {
      if (ws !== this.socket) {
        return;
      }
      JsonRpcSocket.invokeCallback(this.options.onerror, error);
    });
  }

  /**
   * Idempotently tears down a physical WebSocket once: flips connection state,
   * stops heartbeats, rejects pending one-shot requests, fires `onclose`, and
   * starts reconnection when enabled.
   */
  private handleSocketDisconnect(ws: WebSocket): void {
    if (ws !== this.socket || this.disconnectedSockets.has(ws)) {
      return;
    }

    this.disconnectedSockets.add(ws);
    this._isConnected = false;
    this.stopHeartbeat();

    // Reject all pending one-shot request handlers (non-subscription).
    // A pending request can never complete on a closed socket, so this
    // applies to user closes too — callers fail fast instead of hanging
    // until the response timeout.
    this.rejectPendingRequests();

    // Notify the user handler once for this disconnected physical socket.
    JsonRpcSocket.invokeCallback(this.options.onclose);

    if (this.closedByUser) {
      return;
    }

    // Attempt reconnection if enabled.
    const autoReconnect = this.options.autoReconnect ?? true;
    if (autoReconnect && !this.reconnecting) {
      this.attemptReconnect();
    }
  }

  /**
   * Rejects all pending one-shot request handlers by delivering a synthetic
   * transport error response directly (leaving subscription handlers intact).
   */
  private rejectPendingRequests(): void {
    const pending = [...this.requestHandlers.entries()];
    this.requestHandlers.clear();
    for (const [id, handler] of pending) {
      handler({
        jsonrpc : '2.0',
        id,
        error   : { code: JsonRpcErrorCodes.TransportError, message: 'WebSocket connection closed unexpectedly' },
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Internal: application-level heartbeat (ping/pong)
  // ---------------------------------------------------------------------------

  /**
   * Starts the heartbeat interval. Sends a JSON-RPC `rpc.ping` every
   * `heartbeatInterval` ms. If no `rpc.pong` response arrives within
   * `heartbeatTimeout` ms, the socket is considered dead and closed
   * (which triggers reconnection via {@link handleSocketDisconnect}).
   */
  private startHeartbeat(): void {
    this.stopHeartbeat();

    const interval = this.options.heartbeatInterval ?? DEFAULT_HEARTBEAT_INTERVAL;
    if (interval <= 0) { return; }

    const timeout = this.options.heartbeatTimeout ?? DEFAULT_HEARTBEAT_TIMEOUT;

    this._heartbeatInterval = setInterval(() => {
      if (!this._isConnected || this._awaitingPong) { return; }

      const activeSocket = this.socket;
      this._awaitingPong = true;

      // Send a lightweight JSON-RPC request as the ping. The id doubles as
      // the heartbeat generation: only the pong for the ACTIVE ping may
      // mutate heartbeat state, so a late pong from a superseded ping (one a
      // health probe cleared) cannot defuse a newer ping's deadline.
      const pingId = `hb-${crypto.randomUUID()}`;
      this._heartbeatPingId = pingId;
      const pingRequest: JsonRpcRequest = {
        jsonrpc : '2.0',
        id      : pingId,
        method  : 'rpc.ping',
      };

      // Register a one-shot handler for the pong response.
      this.requestHandlers.set(pingId, () => {
        this.requestHandlers.delete(pingId);
        if (this._heartbeatPingId !== pingId) {
          return;
        }
        this._heartbeatPingId = undefined;
        this._awaitingPong = false;
        if (this._heartbeatTimeout) {
          clearTimeout(this._heartbeatTimeout);
          this._heartbeatTimeout = undefined;
        }
      });

      try {
        this.send(pingRequest);
      } catch {
        // Socket may already be closing — the close handler will deal with it.
        this.requestHandlers.delete(pingId);
        this._heartbeatPingId = undefined;
        this._awaitingPong = false;
        return;
      }

      // If the pong doesn't arrive in time, force-close and reconnect.
      this._heartbeatTimeout = setTimeout(() => {
        this._heartbeatTimeout = undefined;
        this.requestHandlers.delete(pingId);
        this._heartbeatPingId = undefined;
        this._awaitingPong = false;

        this.closeDeadConnection(activeSocket);
      }, timeout);
    }, interval);
  }

  /** Stops the heartbeat timer and clears any pending timeout. */
  private stopHeartbeat(): void {
    if (this._heartbeatInterval) {
      clearInterval(this._heartbeatInterval);
      this._heartbeatInterval = undefined;
    }
    this.clearHeartbeatDeadline();
  }

  /**
   * Clears a pending heartbeat pong deadline without stopping the interval.
   *
   * Also called when an on-demand health probe proves liveness: a deadline
   * armed before a tab was frozen may otherwise fire on resume and kill a
   * connection the probe just verified. The superseded ping's pong handler
   * is removed with it — a late pong for a cleared ping must never mutate a
   * newer heartbeat's state, and superseded handlers must not accumulate
   * across wake cycles.
   */
  private clearHeartbeatDeadline(): void {
    if (this._heartbeatTimeout) {
      clearTimeout(this._heartbeatTimeout);
      this._heartbeatTimeout = undefined;
    }
    if (this._heartbeatPingId !== undefined) {
      this.requestHandlers.delete(this._heartbeatPingId);
      this._heartbeatPingId = undefined;
    }
    this._awaitingPong = false;
  }

  /**
   * Sends one out-of-band `rpc.ping` and resolves whether a pong arrived
   * within the probe deadline. A miss (or send failure) disconnects and
   * force-closes the socket so the auto-reconnect path takes over immediately.
   */
  private probeConnection(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const probedSocket = this.socket;
      const probeId = `hb-probe-${crypto.randomUUID()}`;
      const probeTimeout = this.options.healthProbeTimeout ?? DEFAULT_HEALTH_PROBE_TIMEOUT;

      const timeout = setTimeout((): void => {
        this.requestHandlers.delete(probeId);
        this.closeDeadConnection(probedSocket);
        resolve(false);
      }, probeTimeout);

      this.requestHandlers.set(probeId, (response: JsonRpcResponse): void => {
        clearTimeout(timeout);
        this.requestHandlers.delete(probeId);

        // A close while the probe was pending synthesizes a transport-error
        // response for every one-shot handler — that is not a pong.
        if (response.error !== undefined) {
          resolve(false);
          return;
        }

        this.clearHeartbeatDeadline();
        resolve(true);
      });

      try {
        this.send({ jsonrpc: '2.0', id: probeId, method: 'rpc.ping' });
      } catch {
        clearTimeout(timeout);
        this.requestHandlers.delete(probeId);
        this.closeDeadConnection(probedSocket);
        resolve(false);
      }
    });
  }

  // ---------------------------------------------------------------------------
  // Internal: reconnection
  // ---------------------------------------------------------------------------

  /** Idempotently disconnects and closes a socket after a completed liveness verdict. */
  private closeDeadConnection(deadSocket: WebSocket = this.socket): void {
    if (this.closedByUser || deadSocket !== this.socket || this.disconnectedSockets.has(deadSocket)) {
      return;
    }

    try {
      this.handleSocketDisconnect(deadSocket);
    } finally {
      JsonRpcSocket.closeSocketBestEffort(deadSocket);
    }
  }

  /**
   * Waits for the given backoff delay, resolving early when
   * {@link checkHealth} fast-forwards a wake signal into the loop.
   */
  private waitForBackoff(delayMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const timer = setTimeout((): void => {
        this._reconnectWake = undefined;
        resolve();
      }, delayMs);
      this._reconnectWake = (): void => {
        clearTimeout(timer);
        this._reconnectWake = undefined;
        resolve();
      };
    });
  }

  /** Waits without polling until a wake signal says to re-check browser connectivity. */
  private waitForReconnectWake(): Promise<void> {
    return new Promise<void>((resolve) => {
      this._reconnectWake = (): void => {
        this._reconnectWake = undefined;
        resolve();
      };
    });
  }

  /** Parks reconnection while explicitly offline and reports whether it waited. */
  private async waitWhileExplicitlyOffline(): Promise<boolean> {
    let waited = false;
    while (!this.closedByUser && isExplicitlyOffline()) {
      waited = true;
      await this.waitForReconnectWake();
    }
    return waited;
  }

  /**
   * Exponential backoff reconnection loop with jitter.
   */
  private attemptReconnect(): void {
    this.reconnecting = true;
    void this.runReconnectLoop();
  }

  private async runReconnectLoop(): Promise<void> {
    const baseDelay = this.options.baseReconnectDelay ?? DEFAULT_BASE_RECONNECT_DELAY;
    const maxDelay = this.options.maxReconnectDelay ?? DEFAULT_MAX_RECONNECT_DELAY;
    const maxAttempts = this.options.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS;
    const connectTimeout = this.options.connectTimeout ?? CONNECT_TIMEOUT;

    for (let attempt = 1; !this.closedByUser && attempt <= maxAttempts; attempt += 1) {
      const ready = await this.waitForReconnectAttempt(attempt, baseDelay, maxDelay);
      if (!ready) {
        break;
      }

      const newSocket = await this.connectReplacementSocket(connectTimeout);
      if (newSocket === undefined) {
        continue;
      }

      this.completeReconnect(newSocket);
      return;
    }

    this.reconnecting = false;
  }

  private async waitForReconnectAttempt(attempt: number, baseDelay: number, maxDelay: number): Promise<boolean> {
    const resumedFromOffline = await this.waitWhileExplicitlyOffline();
    if (this.closedByUser) {
      return false;
    }

    JsonRpcSocket.invokeCallback(this.options.onreconnecting, attempt);
    if (this.closedByUser) {
      return false;
    }

    if (!resumedFromOffline) {
      const jitteredDelay = computeBackoffDelay(attempt - 1, baseDelay, maxDelay);
      await this.waitForBackoff(jitteredDelay);
    }

    await this.waitWhileExplicitlyOffline();
    return !this.closedByUser;
  }

  private async connectReplacementSocket(connectTimeout: number): Promise<WebSocket | undefined> {
    try {
      return await JsonRpcSocket.createWebSocket(this.url, connectTimeout);
    } catch {
      return undefined;
    }
  }

  private completeReconnect(newSocket: WebSocket): void {
    const oldSocket = this.socket;
    const oldWasDisconnected = this.disconnectedSockets.has(oldSocket);
    if (!this.closedByUser) {
      this.handleSocketDisconnect(oldSocket);
    }

    // close() may have raced connection establishment or run inside onclose.
    // A user-closed socket must stay closed: discard the fresh WebSocket
    // without assigning it, wiring handlers, restarting the heartbeat, or
    // announcing a reconnection.
    if (this.closedByUser) {
      this.reconnecting = false;
      JsonRpcSocket.closeSocketBestEffort(newSocket);
      return;
    }

    if (!oldWasDisconnected) {
      JsonRpcSocket.closeSocketBestEffort(oldSocket);
    }

    this.socket = newSocket;
    this._isConnected = true;
    this.reconnecting = false;
    this.wireSocket(newSocket);
    this.startHeartbeat();
    JsonRpcSocket.invokeCallback(this.options.onreconnected);
  }
}
