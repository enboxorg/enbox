import type { GenericMessage } from '@enbox/dwn-sdk-js';
import type { JsonRpcId } from '@enbox/dwn-clients';
import type { HandlerResponse, JsonRpcHandler } from '../../lib/json-rpc-router.js';

import { DwnServerErrorCode } from '../../dwn-error.js';
import { isPlainObject } from '@enbox/common';
import { createJsonRpcErrorResponse, JsonRpcErrorCodes } from '@enbox/dwn-clients';
import { DwnError, DwnErrorCode, DwnInterfaceName, DwnMethodName } from '@enbox/dwn-sdk-js';

type InboundDwnMessageParams = {
  context: Parameters<JsonRpcHandler>[1];
  hasEncodedData?: boolean;
  message: GenericMessage;
  requestId: JsonRpcId;
  target: string;
  allowDatalessRecordsWriteOverNonHttp?: boolean;
  allowRecordsWriteOverNonHttp?: boolean;
};

type QuotaOptions = {
  storageBytesToAdd?: number;
  /** Same-CID data completion moves an existing row instead of adding a message. */
  skipMessageCount?: boolean;
};

export type ExtractedInboundDwnMessageParams =
  | {
    params: Record<string, unknown>;
    target: string;
    message: GenericMessage;
  }
  | {
    errorResponse: HandlerResponse;
  };

export function invalidParamsResponse(requestId: JsonRpcId, message: string): HandlerResponse {
  return {
    jsonRpcResponse : createJsonRpcErrorResponse(requestId, JsonRpcErrorCodes.InvalidParams, message),
    httpStatus      : 400,
  };
}

/**
 * Cancels an unread or rejected inbound data stream on a best-effort basis.
 */
export async function cancelStreamBestEffort(
  stream?: ReadableStream<Uint8Array>,
  reason?: unknown,
): Promise<void> {
  await stream?.cancel(reason).catch((): void => {
    // Best-effort cleanup of an unread or rejected stream.
  });
}

/**
 * Validates the shared `params` envelope for `dwn.processMessage` and
 * `dwn.applyReplicatedMessage` before any property dereference.
 */
export function extractInboundDwnMessageParams(
  rawParams: unknown,
  requestId: JsonRpcId,
): ExtractedInboundDwnMessageParams {
  if (!isPlainObject(rawParams)) {
    return { errorResponse: invalidParamsResponse(requestId, 'params must be a JSON object') };
  }

  const { target, message } = rawParams;
  if (typeof target !== 'string') {
    return { errorResponse: invalidParamsResponse(requestId, 'params.target must be a string') };
  }

  if (!isPlainObject(message) || !isPlainObject(message.descriptor)) {
    return { errorResponse: invalidParamsResponse(requestId, 'params.message.descriptor must be a JSON object') };
  }

  return {
    params  : rawParams,
    target,
    message : message as unknown as GenericMessage,
  };
}

/**
 * Enforces `config.maxRecordDataSize` pre-dispatch whenever inbound record
 * bytes are supplied, while allowing dataless `RecordsWrite` metadata updates
 * on existing records whose original payload exceeds a lowered limit.
 */
export function enforceMaxRecordDataSize(params: {
  context: Parameters<JsonRpcHandler>[1];
  hasInboundData: boolean;
  message: GenericMessage;
  requestId: JsonRpcId;
}): HandlerResponse | undefined {
  const maxRecordDataSize = params.context.config?.maxRecordDataSize;
  if (!params.hasInboundData || maxRecordDataSize === undefined) {
    return undefined;
  }

  const descriptor = params.message.descriptor as { dataSize?: unknown; interface?: unknown; method?: unknown };
  if (
    descriptor.interface === DwnInterfaceName.Records &&
    descriptor.method === DwnMethodName.Write &&
    typeof descriptor.dataSize === 'number' &&
    descriptor.dataSize > maxRecordDataSize
  ) {
    return invalidParamsResponse(
      params.requestId,
      `record data size ${descriptor.dataSize} exceeds max record data size ${maxRecordDataSize}`,
    );
  }

  return undefined;
}

function resolveDataStreamByteLimit(
  message: GenericMessage,
  maxRecordDataSize?: number,
): number | undefined {
  const descriptor = message.descriptor as { dataSize?: unknown; interface?: unknown; method?: unknown };
  const isRecordsWrite = descriptor.interface === DwnInterfaceName.Records && descriptor.method === DwnMethodName.Write;
  if (
    isRecordsWrite &&
    typeof descriptor.dataSize === 'number' &&
    Number.isSafeInteger(descriptor.dataSize) &&
    descriptor.dataSize >= 0
  ) {
    return maxRecordDataSize === undefined
      ? descriptor.dataSize
      : Math.min(descriptor.dataSize, maxRecordDataSize);
  }

  return maxRecordDataSize;
}

/**
 * Caps an inbound `dataStream` at the effective byte limit (`min(descriptor.dataSize, maxRecordDataSize)`
 * when `descriptor.dataSize` is a valid non-negative integer, or `maxRecordDataSize` otherwise).
 * Cancels the upstream reader immediately on overrun and errors with
 * `DwnErrorCode.RecordsWriteDataSizeMismatch` so DWN maps it cleanly to `400`.
 */
export function capDataStreamAtDescriptorSize(
  message: GenericMessage,
  dataStream: ReadableStream<Uint8Array> | undefined,
  maxRecordDataSize?: number,
): ReadableStream<Uint8Array> | undefined {
  if (dataStream === undefined) {
    return undefined;
  }

  const byteLimit = resolveDataStreamByteLimit(message, maxRecordDataSize);
  if (byteLimit === undefined) {
    return dataStream;
  }

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let bytesRead = 0;

  return new ReadableStream<Uint8Array>({
    async pull(controller): Promise<void> {
      reader ??= dataStream.getReader();
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        reader.releaseLock();
        return;
      }

      bytesRead += value.byteLength;
      if (bytesRead > byteLimit) {
        await reader.cancel().catch((): void => {
          // The stream exceeded its allowed byte limit; cancellation is best-effort.
        });
        reader.releaseLock();
        controller.error(new DwnError(
          DwnErrorCode.RecordsWriteDataSizeMismatch,
          `actual data size exceeds allowed limit ${byteLimit}`,
        ));
        return;
      }

      controller.enqueue(value);
    },
    async cancel(reason): Promise<void> {
      if (reader === undefined) {
        await cancelStreamBestEffort(dataStream, reason);
        return;
      }
      await reader.cancel(reason).catch((): void => {
        // The caller is closing early; cancellation is best-effort.
      });
      reader.releaseLock();
    },
  });
}

/**
 * Returns `true` when the given DWN message mutates tenant state (and may
 * publish wake events or require write-policy checks).
 */
export function isMutatingDwnMessage(message: unknown): boolean {
  const descriptor = (message as { descriptor?: { interface?: unknown; method?: unknown } } | undefined)?.descriptor;
  if (!descriptor) {
    return false;
  }
  return (descriptor.interface === DwnInterfaceName.Records && descriptor.method === DwnMethodName.Write)
    || (descriptor.interface === DwnInterfaceName.Records && descriptor.method === DwnMethodName.Delete)
    || (descriptor.interface === DwnInterfaceName.Modules && descriptor.method === DwnMethodName.Configure);
}

export function validateInboundDwnMessageTransport(params: InboundDwnMessageParams): HandlerResponse | undefined {
  const {
    allowDatalessRecordsWriteOverNonHttp,
    allowRecordsWriteOverNonHttp,
    context,
    hasEncodedData,
    message,
    requestId,
  } = params;

  // Normal RecordsWrite is HTTP-only because its data stream lives in the
  // request body. Replicated apply may opt in to non-HTTP when it carries the
  // record data in JSON-RPC params or has already validated an ancestry-only write.
  if (
    context.transport !== 'http' &&
    message.descriptor.interface === DwnInterfaceName.Records &&
    message.descriptor.method === DwnMethodName.Write
  ) {
    const dataSize = (message.descriptor as { dataSize?: unknown }).dataSize;
    const needsData = typeof dataSize === 'number' && dataSize > 0;
    if (
      allowRecordsWriteOverNonHttp === true &&
      (!needsData || hasEncodedData === true || allowDatalessRecordsWriteOverNonHttp === true)
    ) {
      return undefined;
    }

    const jsonRpcResponse = createJsonRpcErrorResponse(
      requestId,
      JsonRpcErrorCodes.InvalidParams,
      `RecordsWrite is not supported via ${context.transport}`
    );
    return { jsonRpcResponse };
  }
}

export async function enforceInboundDwnMessageLimits(params: InboundDwnMessageParams): Promise<HandlerResponse | undefined> {
  const { context, message, requestId, target } = params;

  const preDispatchError = enforceTenantRateLimit(params) ?? enforceMaxRecordDataSize({
    context,
    hasInboundData: context.dataStream !== undefined,
    message,
    requestId,
  });
  if (preDispatchError !== undefined) {
    return preDispatchError;
  }

  const writePolicyResult = await enforceWritePolicyGate(params);
  if (writePolicyResult !== undefined) {
    return writePolicyResult;
  }

  if (
    context.config &&
    context.adminStore &&
    message.descriptor.interface === DwnInterfaceName.Records &&
    message.descriptor.method === DwnMethodName.Write
  ) {
    return enforceQuota(target, message, context, requestId);
  }
}

/**
 * Invokes an optional {@link RequestContext.writePolicyGate} for mutating DWN
 * messages (`RecordsWrite`, `RecordsDelete`, `ModulesConfigure`) before the
 * message body stream is read or passed to `dwn.processMessage()`.
 */
export async function enforceWritePolicyGate(
  params: InboundDwnMessageParams & { declaredDataSizeOverride?: number },
): Promise<HandlerResponse | undefined> {
  const { context, declaredDataSizeOverride, message, requestId, target } = params;
  if (context.writePolicyGate === undefined) {
    return undefined;
  }

  if (!isMutatingDwnMessage(message) || typeof target !== 'string' || target.length === 0) {
    return undefined;
  }

  const descriptor = message.descriptor as {
    interface?: unknown;
    method?: unknown;
    dataSize?: unknown;
  };
  const isRecordsWrite = descriptor.interface === DwnInterfaceName.Records && descriptor.method === DwnMethodName.Write;
  const declaredDataSize = resolveDeclaredDataSize(isRecordsWrite, descriptor.dataSize, declaredDataSizeOverride);

  const decision = await context.writePolicyGate({
    tenant    : target,
    message,
    declaredDataSize,
    transport : context.transport,
  });
  if (decision.allowed === false) {
    const httpStatus = decision.status ?? 403;
    const errorCode = resolveWritePolicyJsonRpcErrorCode(httpStatus, decision.retryable);
    const jsonRpcResponse = createJsonRpcErrorResponse(
      requestId,
      errorCode,
      decision.detail,
      { code: decision.code },
    );
    return {
      jsonRpcResponse,
      httpStatus,
    };
  }

  return undefined;
}

function resolveDeclaredDataSize(
  isRecordsWrite: boolean,
  rawDataSize: unknown,
  declaredDataSizeOverride?: number,
): number {
  if (declaredDataSizeOverride !== undefined) {
    return Math.max(0, declaredDataSizeOverride);
  }
  if (isRecordsWrite && typeof rawDataSize === 'number' && Number.isFinite(rawDataSize)) {
    return Math.max(0, rawDataSize);
  }
  return 0;
}

function resolveWritePolicyJsonRpcErrorCode(status: number, retryable?: boolean): JsonRpcErrorCodes {
  if (status === 429) {
    return JsonRpcErrorCodes.TooManyRequests;
  }
  const isRetryable = retryable ?? (status >= 500);
  if (isRetryable) {
    return JsonRpcErrorCodes.InternalError;
  }
  if (status === 401) {
    return JsonRpcErrorCodes.Unauthorized;
  }
  return JsonRpcErrorCodes.InvalidRequest;
}

export function enforceTenantRateLimit(params: InboundDwnMessageParams): HandlerResponse | undefined {
  const { context, requestId, target } = params;

  if (context.tenantRateLimiter === undefined) {
    return undefined;
  }

  const result = context.tenantRateLimiter.consume(target);
  if (result.allowed === true) {
    return undefined;
  }

  const retryAfterSec = Math.ceil(result.retryAfterMs / 1000);
  const jsonRpcResponse = createJsonRpcErrorResponse(
    requestId,
    JsonRpcErrorCodes.TooManyRequests,
    `${DwnServerErrorCode.RateLimitExceeded}: tenant rate limit exceeded, retry after ${retryAfterSec}s`,
    { retryAfterSec },
  );
  return { jsonRpcResponse };
}

/**
 * Checks whether the tenant has exceeded their message count or storage quota.
 * Returns a JSON-RPC error response if the quota is exceeded, or `undefined` to proceed.
 */
export async function enforceQuota(
  target: string,
  message: GenericMessage,
  context: Parameters<JsonRpcHandler>[1],
  requestId: JsonRpcId,
  options: QuotaOptions = {},
): Promise<HandlerResponse | undefined> {
  const { config, adminStore, registrationStore } = context;

  // Resolve effective quota: per-tenant override > global config > unlimited.
  let maxMessages = config!.quotaMaxMessages ?? 0;
  let maxStorageBytes = config!.quotaMaxStorageBytes ?? 0;

  if (registrationStore) {
    const tenantQuota = await registrationStore.getQuota(target);
    if (tenantQuota !== undefined) {
      maxMessages = tenantQuota.maxMessages ?? maxMessages;
      maxStorageBytes = tenantQuota.maxStorageBytes ?? maxStorageBytes;
    }
  }

  // 0 means unlimited — skip enforcement.
  if (maxMessages === 0 && maxStorageBytes === 0) {
    return undefined;
  }

  // Check message count quota.
  if (maxMessages > 0 && options.skipMessageCount !== true) {
    const currentMessages = await adminStore!.getTenantMessageCount(target);
    if (currentMessages >= maxMessages) {
      return {
        jsonRpcResponse: createJsonRpcErrorResponse(
          requestId,
          JsonRpcErrorCodes.InvalidRequest,
          `${DwnServerErrorCode.TenantMessageQuotaExceeded}: tenant has reached the message limit of ${maxMessages}`,
          { code: DwnServerErrorCode.TenantMessageQuotaExceeded },
        ),
      };
    }
  }

  // Check storage size quota.
  if (maxStorageBytes > 0) {
    const dataSize = options.storageBytesToAdd ?? (message.descriptor as { dataSize?: number }).dataSize ?? 0;
    const currentStorage = await adminStore!.getTenantStorageSize(target);
    if (currentStorage + dataSize > maxStorageBytes) {
      return {
        jsonRpcResponse: createJsonRpcErrorResponse(
          requestId,
          JsonRpcErrorCodes.InvalidRequest,
          `${DwnServerErrorCode.TenantStorageQuotaExceeded}: tenant would exceed storage limit of ${maxStorageBytes} bytes`,
          { code: DwnServerErrorCode.TenantStorageQuotaExceeded },
        ),
      };
    }
  }

  return undefined;
}
