import type { ActivityLog } from '../admin/activity-log.js';
import type { AdminStore } from '../admin/admin-store.js';
import type { Dwn } from '@enbox/dwn-sdk-js';
import type { DwnServerConfig } from '../config.js';
import type { MessageProcessedHook } from '../message-processed-hook.js';
import type { RateLimiter } from '../rate-limiter.js';
import type { RegistrationStore } from '../registration/registration-store.js';
import type { SocketConnection } from '../connection/socket-connection.js';
import type { WritePolicyGate } from '../extension-hooks.js';
import type { JsonRpcId, JsonRpcRequest, JsonRpcResponse } from '@enbox/dwn-clients';

import { isPlainObject } from '@enbox/common';
import { createJsonRpcErrorResponse, JsonRpcErrorCodes } from '@enbox/dwn-clients';

export type RequestContext = {
  transport: 'http' | 'ws';
  dwn: Dwn;
  /** the socket connection associated with this request if over sockets */
  socketConnection?: SocketConnection;
  subscriptionRequest?: {
    /** The JsonRpcId of the subscription handler */
    id: JsonRpcId;
  }
  /** The `ReadableStream` associated with a `RecordsWrite` request only used in `http` requests */
  dataStream?: ReadableStream<Uint8Array>;
  /** The admin activity log for capturing DWN request events (optional). */
  activityLog?: ActivityLog;
  /** The admin store for quota usage queries (optional). */
  adminStore?: AdminStore;
  /** The registration store for per-tenant quota lookups (optional). */
  registrationStore?: RegistrationStore;
  /** Server configuration for global quota/rate-limit defaults (optional). */
  config?: DwnServerConfig;
  /** Per-tenant rate limiter (optional). */
  tenantRateLimiter?: RateLimiter;
  /** Whether local-node pairing authenticated this HTTP request. */
  isLocalNodeAuthenticated?: boolean;
  /** Hooks invoked after every `dwn.processMessage()` call (fire-and-forget). */
  messageProcessedHooks?: MessageProcessedHook[];
  /** Custom write-policy gate evaluated before mutating DWN writes. */
  writePolicyGate?: WritePolicyGate;
};

export type HandlerResponse = {
  jsonRpcResponse: JsonRpcResponse;
  dataStream?: ReadableStream<Uint8Array>;
  /** Optional HTTP status code override when `jsonRpcResponse.error` is returned over HTTP. */
  httpStatus?: number;
};

export type JsonRpcHandler = (
  JsonRpcRequest: JsonRpcRequest,
  context: RequestContext,
) => Promise<HandlerResponse>;

function isValidJsonRpcId(id: unknown): id is string | number {
  return typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
}

export class JsonRpcRouter {
  private methodHandlers: { [method: string]: JsonRpcHandler };

  constructor() {
    this.methodHandlers = {};
  }

  on(methodName: string, handler: JsonRpcHandler): void {
    this.methodHandlers[methodName] = handler;
  }

  async handle(
    rpcRequest: JsonRpcRequest,
    context: RequestContext,
  ): Promise<HandlerResponse> {
    if (!isPlainObject(rpcRequest)) {
      return {
        jsonRpcResponse: createJsonRpcErrorResponse(
          crypto.randomUUID(),
          JsonRpcErrorCodes.BadRequest,
          'JSON-RPC request must be a JSON object',
        ),
        httpStatus: 400,
      };
    }

    if (rpcRequest.id === null) {
      return {
        jsonRpcResponse: createJsonRpcErrorResponse(
          null,
          JsonRpcErrorCodes.InvalidRequest,
          'request id cannot be null',
        ),
        httpStatus: 400,
      };
    }

    if (rpcRequest.id !== undefined && !isValidJsonRpcId(rpcRequest.id)) {
      return {
        jsonRpcResponse: createJsonRpcErrorResponse(
          null,
          JsonRpcErrorCodes.InvalidRequest,
          'request id must be a string or number',
        ),
        httpStatus: 400,
      };
    }

    const requestId: JsonRpcId = rpcRequest.id ?? crypto.randomUUID();

    if (typeof rpcRequest.method !== 'string') {
      return {
        jsonRpcResponse: createJsonRpcErrorResponse(
          requestId,
          JsonRpcErrorCodes.InvalidRequest,
          'JSON-RPC request method must be a string',
        ),
        httpStatus: 400,
      };
    }

    if (
      context.transport === 'http' &&
      (rpcRequest.method.startsWith('rpc.subscribe.') || rpcRequest.method === 'rpc.ack')
    ) {
      return {
        jsonRpcResponse: createJsonRpcErrorResponse(
          requestId,
          JsonRpcErrorCodes.InvalidRequest,
          `${rpcRequest.method} is not supported over http`,
        ),
        httpStatus: 400,
      };
    }

    const handler = Object.hasOwn(this.methodHandlers, rpcRequest.method)
      ? this.methodHandlers[rpcRequest.method]
      : undefined;
    if (!handler) {
      return {
        jsonRpcResponse: createJsonRpcErrorResponse(
          requestId,
          JsonRpcErrorCodes.MethodNotFound,
          `Method not found: ${rpcRequest.method}`,
        ),
        httpStatus: 400,
      };
    }

    return await handler(rpcRequest, context);
  }
}
