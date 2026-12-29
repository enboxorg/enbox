import type { ReplicationApplyResult } from '@enbox/dwn-sdk-js';
import type { DwnReplicationApplyRequest, DwnRpc, DwnRpcAuthOptions, DwnRpcRequest, DwnRpcResponse } from './dwn-rpc-types.js';
import type { DwnServerInfoRpc, ServerInfo } from './server-info-types.js';

import { HttpDwnRpcClient } from './http-dwn-rpc-client.js';
import { JsonRpcErrorCodes } from './json-rpc.js';
import { normalizeHttpEndpoint } from '@enbox/common';
import { remainingTimeoutMs } from './request-timeout.js';
import { DwnInterfaceName, DwnMethodName } from '@enbox/dwn-sdk-js';
import { DwnRpcError, SocketUnavailableError } from './dwn-rpc-error.js';
import { toWireDwnMessage, WebSocketDwnRpcClient } from './web-socket-clients.js';

export interface EnboxRpc extends DwnRpc, DwnServerInfoRpc {
  /** Removes a previously registered endpoint bearer token. */
  clearDwnEndpointBearerToken?(dwnUrl: string): void;

  /**
   * Registers a bearer token for one DWN endpoint. Implementations that do
   * not support dynamic transport authentication may omit this method.
   */
  setDwnEndpointBearerToken?(dwnUrl: string, token: string): void;

  /**
   * Releases any persistent transport resources (e.g. pooled WebSocket
   * connections and their heartbeat timers). Called during application
   * shutdown so the process's event loop can drain.
   */
  close(): Promise<void>;
}

export type EnboxRpcClientOptions = {
  auth?: DwnRpcAuthOptions;
};

/**
 * Client used to communicate with DWN servers across HTTP and WebSocket transports.
 */
export class EnboxRpcClient implements EnboxRpc {
  private readonly authenticatedTransportClients: Map<string, EnboxRpc>;
  private readonly endpointBearerTokens = new Map<string, string>();
  private readonly transportClients: Map<string, EnboxRpc>;

  constructor(clients: EnboxRpc[] = [], options: EnboxRpcClientOptions = {}) {
    this.authenticatedTransportClients = new Map();
    this.transportClients = new Map();

    const auth: DwnRpcAuthOptions = {
      getBearerToken: (dwnUrl: string): string | undefined => {
        return this.endpointBearerTokens.get(normalizeAuthEndpoint(dwnUrl))
          ?? options.auth?.getBearerToken?.(dwnUrl);
      },
    };

    // Include HTTP and WebSocket clients by default; callers may override any
    // scheme by passing custom clients.
    const httpClient = new HttpDwnRpcClient(undefined, undefined, auth);
    const defaultClients: EnboxRpc[] = [
      httpClient,
      new WebSocketDwnRpcClient(httpClient, auth),
    ];

    for (const client of defaultClients) {
      for (const transportScheme of client.transportProtocols) {
        this.authenticatedTransportClients.set(transportScheme, client);
      }
    }

    for (const client of [...defaultClients, ...clients]) {
      for (const transportScheme of client.transportProtocols) {
        this.transportClients.set(transportScheme, client);
      }
    }
  }

  get transportProtocols(): string[] {
    return Array.from(this.transportClients.keys());
  }

  /** Removes a dynamically registered bearer token from one normalized endpoint. */
  public clearDwnEndpointBearerToken(dwnUrl: string): void {
    this.endpointBearerTokens.delete(normalizeAuthEndpoint(dwnUrl));
  }

  /** Registers or rotates a bearer token for one normalized DWN endpoint. */
  public setDwnEndpointBearerToken(dwnUrl: string, token: string): void {
    if (token.length === 0) {
      throw new Error('EnboxRpcClient: Endpoint bearer token must not be empty.');
    }

    this.endpointBearerTokens.set(normalizeAuthEndpoint(dwnUrl), token);
  }

  /** Closes every distinct transport client (the same client may serve multiple schemes). */
  async close(): Promise<void> {
    const closed = new Set<EnboxRpc>();
    const clients = [
      ...this.authenticatedTransportClients.values(),
      ...this.transportClients.values(),
    ];
    for (const client of clients) {
      if (closed.has(client)) {
        continue;
      }
      closed.add(client);
      await client.close();
    }
  }

  sendDwnRequest(request: DwnRpcRequest): Promise<DwnRpcResponse> {
    // will throw if url is invalid
    const url = new URL(request.dwnUrl);

    const socketRoute = this.resolveSocketRoute(request, url);
    if (socketRoute !== undefined) {
      return socketRoute;
    }

    return this.sendDwnRequestOverScheme(request, url);
  }

  /** Dispatches a request to the transport that owns its URL scheme. */
  private sendDwnRequestOverScheme(request: DwnRpcRequest, url: URL): Promise<DwnRpcResponse> {
    return this.requireTransportClient(url, request.dwnUrl).sendDwnRequest(request);
  }

  /** Routes subscriptions, bounded control requests, and RecordsRead through an existing connected socket. */
  private resolveSocketRoute(request: DwnRpcRequest, url: URL): Promise<DwnRpcResponse> | undefined {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return undefined;
    }

    if (request.subscription !== undefined) {
      const socketUrl = toWebSocketUrl(request.dwnUrl, url.protocol);
      const socketClient = this.getTransportClient(socketUrl, request.dwnUrl);
      return socketClient?.sendDwnRequest({ ...request, dwnUrl: socketUrl.toString() });
    }

    const resolved = this.resolveDefaultSocketClient(request.dwnUrl, url);
    if (resolved === undefined) {
      return undefined;
    }

    return this.sendViaConnectedSocket(resolved.socketClient, resolved.socketUrl, request, url);
  }

  /** Sends an eligible request over a connected socket, falling back to HTTP when required. */
  private async sendViaConnectedSocket(
    socketClient: WebSocketDwnRpcClient,
    socketUrl: string,
    request: DwnRpcRequest,
    httpUrl: URL,
  ): Promise<DwnRpcResponse> {
    const deadline = request.timeoutMs === undefined ? undefined : performance.now() + request.timeoutMs;
    const socketRequest: DwnRpcRequest = { ...request, dwnUrl: socketUrl };
    let outcome: { reply: DwnRpcResponse } | undefined;
    try {
      outcome = await socketClient.sendDwnRequestIfConnected(socketRequest);
    } catch (error: unknown) {
      if (error instanceof SocketUnavailableError) {
        return this.sendDwnRequestOverScheme(withRemainingTimeout(request, deadline), httpUrl);
      }
      throw error;
    }

    if (outcome === undefined) {
      return this.sendDwnRequestOverScheme(request, httpUrl);
    }
    if (needsHttpRecordsReadFallback(request.message, outcome.reply)) {
      return this.sendDwnRequestOverScheme(withRemainingTimeout(request, deadline), httpUrl);
    }
    return outcome.reply;
  }

  applyReplicatedMessage(request: DwnReplicationApplyRequest): Promise<ReplicationApplyResult> {
    const url = new URL(request.dwnUrl);

    const socketRoute = this.resolveReplicatedApplySocketRoute(request, url);
    if (socketRoute !== undefined) {
      return socketRoute;
    }

    return this.applyReplicatedMessageOverScheme(request, url);
  }

  /** Dispatches replicated apply to the transport that owns its URL scheme. */
  private applyReplicatedMessageOverScheme(
    request: DwnReplicationApplyRequest,
    url: URL,
  ): Promise<ReplicationApplyResult> {
    return this.requireTransportClient(url, request.dwnUrl).applyReplicatedMessage(request);
  }

  /** Prefers an existing connected socket for an eligible, replayable replicated apply. */
  private resolveReplicatedApplySocketRoute(
    request: DwnReplicationApplyRequest,
    url: URL,
  ): Promise<ReplicationApplyResult> | undefined {
    if (request.includeMaterializationConfirmation === true) {
      return undefined;
    }

    const resolved = this.resolveDefaultSocketClient(request.dwnUrl, url);
    if (resolved === undefined) {
      return undefined;
    }

    const deadline = request.timeoutMs === undefined ? undefined : performance.now() + request.timeoutMs;
    const fallbackToHttp = (attempted: boolean): Promise<ReplicationApplyResult> =>
      this.applyReplicatedMessageOverScheme(attempted ? withRemainingTimeout(request, deadline) : request, url);

    const socketRequest: DwnReplicationApplyRequest = { ...request, dwnUrl: resolved.socketUrl };
    return resolved.socketClient.applyReplicatedMessageIfConnected(socketRequest)
      .then(
        (result) => result ?? fallbackToHttp(false),
        (error: unknown) => {
          if (error instanceof SocketUnavailableError || isUnsupportedAncestrySocketApply(request, error)) {
            return fallbackToHttp(true);
          }
          throw error;
        },
      );
  }

  async getServerInfo(dwnUrl: string): Promise<ServerInfo> {
    // will throw if url is invalid
    const url = new URL(dwnUrl);

    return this.requireTransportClient(url, dwnUrl).getServerInfo(dwnUrl);
  }

  /** Resolves the transport client for `url`, throwing `NO_TRANSPORT_CLIENT` if absent. */
  private requireTransportClient(url: URL, dwnUrl: string): EnboxRpc {
    const transportClient = this.getTransportClient(url, dwnUrl);
    if (transportClient === undefined) {
      const error = new Error(`no ${url.protocol} transport client available`);
      error.name = 'NO_TRANSPORT_CLIENT';

      throw error;
    }

    return transportClient;
  }

  /**
   * Resolves the built-in `WebSocketDwnRpcClient` for an HTTP(S) request when
   * neither the HTTP nor WebSocket scheme is overridden by a custom client.
   */
  private resolveDefaultSocketClient(
    dwnUrl: string,
    url: URL,
  ): { socketClient: WebSocketDwnRpcClient; socketUrl: string } | undefined {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return undefined;
    }

    const socketUrl = toWebSocketUrl(dwnUrl, url.protocol);
    const socketClient = this.getTransportClient(socketUrl, dwnUrl);
    if (!(socketClient instanceof WebSocketDwnRpcClient)) {
      return undefined;
    }
    if (this.getTransportClient(url, dwnUrl) !== this.authenticatedTransportClients.get(url.protocol) ||
      socketClient !== this.authenticatedTransportClients.get(socketUrl.protocol)) {
      return undefined;
    }

    return { socketClient, socketUrl: socketUrl.toString() };
  }

  /** Selects the authenticated built-in transport only for registered endpoints. */
  private getTransportClient(url: URL, dwnUrl: string): EnboxRpc | undefined {
    if (this.endpointBearerTokens.has(normalizeAuthEndpoint(dwnUrl))) {
      return this.authenticatedTransportClients.get(url.protocol);
    }

    return this.transportClients.get(url.protocol);
  }
}

function normalizeAuthEndpoint(dwnUrl: string): string {
  return normalizeHttpEndpoint(dwnUrl, { normalizeWebSocketScheme: true });
}

function toWebSocketUrl(dwnUrl: string, httpProtocol: 'http:' | 'https:'): URL {
  const socketUrl = new URL(dwnUrl);
  socketUrl.protocol = httpProtocol === 'http:' ? 'ws:' : 'wss:';
  return socketUrl;
}

function withRemainingTimeout<T extends { timeoutMs?: number }>(
  request: T,
  deadline: number | undefined,
): T {
  const remaining = remainingTimeoutMs(request.timeoutMs, deadline);
  return remaining === undefined ? request : { ...request, timeoutMs: remaining };
}

/** Whether a WebSocket `RecordsRead` reply omitted non-inline data and must fall back to HTTP. */
function needsHttpRecordsReadFallback(
  message: DwnRpcRequest['message'],
  reply: DwnRpcResponse,
): boolean {
  const wireMessage = toWireDwnMessage(message);
  const descriptor = wireMessage?.descriptor as {
    interface?: unknown;
    method?: unknown;
    includeReplicationSupport?: unknown;
  } | undefined;
  return descriptor?.interface === DwnInterfaceName.Records &&
    descriptor.method === DwnMethodName.Read &&
    descriptor.includeReplicationSupport !== true &&
    reply.status?.code === 200 &&
    reply.entry?.recordsWrite !== undefined &&
    !(reply.entry.data instanceof ReadableStream);
}

/** Whether an older server definitively rejected ancestry-only apply before DWN admission. */
function isUnsupportedAncestrySocketApply(request: DwnReplicationApplyRequest, error: unknown): boolean {
  return request.ancestryOnly === true &&
    error instanceof DwnRpcError &&
    error.code === JsonRpcErrorCodes.InvalidParams &&
    error.message.endsWith('RecordsWrite is not supported via ws');
}
