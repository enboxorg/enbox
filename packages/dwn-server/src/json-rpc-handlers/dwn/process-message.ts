import type { JsonRpcId } from '@enbox/dwn-clients';
import type { SocketSubscription } from '../../connection/socket-connection.js';
import type { GenericMessage, UnionMessageReply } from '@enbox/dwn-sdk-js';
import type {
  HandlerResponse,
  JsonRpcHandler,
} from '../../lib/json-rpc-router.js';

import log from 'loglevel';

import { DwnMethodName } from '@enbox/dwn-sdk-js';
import { invokeMessageProcessedHooks } from './message-processed-hooks.js';
import { requestDataBytesTotal } from '../../metrics.js';
import {
  cancelStreamBestEffort,
  capDataStreamAtDescriptorSize,
  enforceInboundDwnMessageLimits,
  extractInboundDwnMessageParams,
  invalidParamsResponse,
  validateInboundDwnMessageTransport,
} from './inbound-message.js';
import {
  createJsonRpcErrorResponse,
  createJsonRpcSuccessResponse,
  JsonRpcErrorCodes,
} from '@enbox/dwn-clients';

/**
 * Validates subscription-specific preconditions for a `RecordsSubscribe` /
 * `MessagesSubscribe` request: the request must carry a subscription context,
 * subscriptions are only supported over WebSockets, and the subscription id
 * must not already be in use on this connection. Returns an error response
 * to short-circuit the caller, or `undefined` when all checks pass.
 */
function checkSubscriptionRequestPreconditions(
  context: Parameters<JsonRpcHandler>[1],
  message: GenericMessage,
  requestId: JsonRpcId,
): HandlerResponse | undefined {
  // subscribe methods must come with a subscriptionRequest context
  if (message.descriptor.method === DwnMethodName.Subscribe && context.subscriptionRequest === undefined) {
    const jsonRpcResponse = createJsonRpcErrorResponse(
      requestId,
      JsonRpcErrorCodes.InvalidRequest,
      `subscribe methods must contain a subscriptionRequest context`
    );
    return { jsonRpcResponse, httpStatus: 400 };
  }

  // Subscribe methods are only supported on 'ws' (WebSockets)
  if (context.transport !== 'ws' && context.subscriptionRequest !== undefined) {
    return invalidParamsResponse(requestId, `subscriptions are not supported via ${context.transport}`);
  }

  // if this is a subscription request, we first check if the connection has a subscription with this Id
  // we do this ahead of time to prevent opening a subscription on the dwn only to close it after attempting to add it to the subscription manager
  // otherwise the subscription manager would throw an error that the Id is already in use and we would close the open subscription on the DWN.
  if (context.subscriptionRequest !== undefined && context.socketConnection?.hasSubscription(context.subscriptionRequest.id)) {
    return invalidParamsResponse(
      requestId,
      `the subscribe id: ${context.subscriptionRequest.id} is in use by a pending or active subscription`,
    );
  }

  return undefined;
}

/**
 * Invokes message-processed hooks and records per-request activity log
 * entries and Prometheus metrics for a successfully processed DWN message.
 */
function recordProcessedMessageMetrics(
  context: Parameters<JsonRpcHandler>[1],
  target: string,
  message: GenericMessage,
  reply: UnionMessageReply,
  transport: 'http' | 'ws',
): void {
  const statusCode = reply.status?.code ?? 0;
  invokeMessageProcessedHooks(context, target, message, reply.status);

  // Capture activity event and per-request metrics.
  const dwnInterface = message.descriptor.interface as string;
  const dwnMethod = message.descriptor.method as string;
  const dataSizeBytes = (message.descriptor as { dataSize?: number }).dataSize;

  if (dataSizeBytes !== undefined && dataSizeBytes > 0) {
    requestDataBytesTotal.inc({ interface: dwnInterface, method: dwnMethod }, dataSizeBytes);
  }

  if (context.activityLog) {
    context.activityLog.record({
      tenant    : target,
      interface : dwnInterface,
      method    : dwnMethod,
      statusCode,
      transport,
      dataSizeBytes,
    });
  }
}

export const handleDwnProcessMessage: JsonRpcHandler = async (
  dwnRequest,
  context,
) => {
  const { dwn, dataStream, subscriptionRequest, socketConnection, transport } = context;
  const requestId = dwnRequest.id ?? crypto.randomUUID();
  const extracted = extractInboundDwnMessageParams(dwnRequest.params, requestId);
  if ('errorResponse' in extracted) {
    await cancelStreamBestEffort(dataStream);
    return extracted.errorResponse;
  }

  const { target, message } = extracted;
  let subscription: SocketSubscription | undefined;
  let keepSubscription = false;
  let cappedDataStream: ReadableStream<Uint8Array> | undefined;

  try {
    const precheckResult = validateInboundDwnMessageTransport({ context, message, requestId, target })
      ?? checkSubscriptionRequestPreconditions(context, message, requestId);
    if (precheckResult !== undefined) {
      await cancelStreamBestEffort(dataStream);
      return precheckResult;
    }

    if (subscriptionRequest !== undefined) {
      subscription = socketConnection!.beginSubscription(subscriptionRequest.id);
    }

    const limitsResult = await enforceInboundDwnMessageLimits({ context, message, requestId, target });
    if (limitsResult !== undefined) {
      await cancelStreamBestEffort(dataStream);
      return limitsResult;
    }

    subscription?.signal.throwIfAborted();
    cappedDataStream = capDataStreamAtDescriptorSize(message, dataStream, context.config?.maxRecordDataSize);
    const reply = await dwn.processMessage(target, message, {
      dataStream          : cappedDataStream,
      inlineDataOnly      : transport === 'ws',
      subscriptionHandler : subscription?.subscriptionHandler,
      subscriptionSignal  : subscription?.signal,
    });


    const { entry } = reply;
    // RecordsRead or MessagesRead messages optionally return data as a stream to accommodate large amounts of data.
    // Remove it from the serialized reply; HTTP returns it as the response body, while WebSocket releases it below.
    let recordDataStream: ReadableStream<Uint8Array> | undefined;
    if (entry?.data !== undefined) {
      recordDataStream = entry.data;
      delete reply.entry!.data; // not serializable via JSON
    }

    if (subscription !== undefined && reply.subscription !== undefined) {
      await subscription.register(reply.subscription.close);
      subscription.signal.throwIfAborted();
      // Delete the close method from the reply as it is not JSON serializable and holds a reference.
      delete (reply.subscription as { close?: unknown }).close;
    }

    const jsonRpcResponse = createJsonRpcSuccessResponse(requestId, { reply });
    const responsePayload: HandlerResponse = { jsonRpcResponse };
    if (recordDataStream && transport === 'ws') {
      await recordDataStream.cancel().catch((): void => {
        // WebSocket responses carry JSON only; release the unused record body.
      });
    } else if (recordDataStream) {
      responsePayload.dataStream = recordDataStream;
    }

    recordProcessedMessageMetrics(context, target, message, reply, transport);
    keepSubscription = reply.subscription !== undefined;

    return responsePayload;
  } catch (error) {
    await cancelStreamBestEffort(cappedDataStream ?? dataStream);
    // Log the full error internally but return a generic message to the client
    // to avoid leaking implementation details (SQL errors, file paths, etc.).
    log.error('handleDwnProcessMessage error', error);

    const jsonRpcResponse = createJsonRpcErrorResponse(
      requestId,
      JsonRpcErrorCodes.InternalError,
      'an unexpected error occurred while processing the message',
    );

    return { jsonRpcResponse } as HandlerResponse;
  } finally {
    if (subscription !== undefined && !keepSubscription) {
      await subscription.release();
    }
  }
};
