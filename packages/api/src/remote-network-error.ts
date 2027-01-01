import { isDidResolutionUnavailableError } from '@enbox/agent';
import { DwnRpcError, JsonRpcErrorCodes, SocketUnavailableError } from '@enbox/dwn-clients';

import { DwnResponseError } from './dwn-response-error.js';

const FAILED_RPC_PREFIX = 'Failed to send DWN RPC request: ';
const TRANSPORT_RPC_PREFIX = `(${JsonRpcErrorCodes.TransportError}) - `;

const NETWORK_ERROR_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EPIPE',
  'ERR_NETWORK',
  'ERR_INTERNET_DISCONNECTED',
  'ERR_NAME_NOT_RESOLVED',
  'ERR_CONNECTION_REFUSED',
  'ERR_CONNECTION_RESET',
  'ERR_CONNECTION_TIMED_OUT',
  'ConnectionRefused',
  'FailedToOpenSocket',
]);

const EXPLICIT_NON_NETWORK_PREFIXES = [
  'remote dwn response verification failed',
  'failed to parse json rpc response',
  'missing data stream in json rpc response',
  'rate limit exceeded',
];

const FETCH_NETWORK_EXACT_MESSAGES = new Set([
  'failed to fetch',
  'load failed',
  'fetch failed',
]);

const FETCH_NETWORK_PREFIXES = [
  'networkerror when attempting to fetch resource',
  'unable to connect',
  'jsonrpcsocket: connection refused',
  'jsonrpcsocket: request refused',
  'error connecting to ',
];

const FETCH_NETWORK_SUBSTRINGS = [
  'aborted due to timeout',
  'operation timed out',
  'network request failed',
  'socket unavailable',
];

/** Returns true when a serialized JSON-RPC error prefix names a non-transport error code. */
function isNonTransportJsonRpcPrefix(trimmed: string): boolean {
  if (!trimmed.startsWith('(-') || trimmed.startsWith(TRANSPORT_RPC_PREFIX)) {
    return false;
  }
  const closeIdx = trimmed.indexOf(') - ');
  if (closeIdx <= 2) {
    return false;
  }
  const codeDigits = trimmed.slice(2, closeIdx);
  for (let i = 0; i < codeDigits.length; i++) {
    const ch = codeDigits.codePointAt(i)!;
    if (ch < 48 || ch > 57) {
      return false;
    }
  }
  return true;
}

/** Strict positive allowlist for serialized network/transport unavailability messages. */
function isNetworkUnavailableMessage(message: string): boolean {
  const trimmed = message.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (trimmed.startsWith(TRANSPORT_RPC_PREFIX)) {
    return true;
  }
  if (isNonTransportJsonRpcPrefix(trimmed)) {
    return false;
  }

  const lower = trimmed.toLowerCase();
  if (EXPLICIT_NON_NETWORK_PREFIXES.some((prefix): boolean => lower.startsWith(prefix))) {
    return false;
  }
  if (
    FETCH_NETWORK_EXACT_MESSAGES.has(lower) ||
    FETCH_NETWORK_PREFIXES.some((prefix): boolean => lower.startsWith(prefix)) ||
    FETCH_NETWORK_SUBSTRINGS.some((part): boolean => lower.includes(part))
  ) {
    return true;
  }

  for (const code of NETWORK_ERROR_CODES) {
    if (trimmed.includes(code)) {
      return true;
    }
  }
  return false;
}

/** Walks bounded cause chains for known OS/runtime network error codes. */
function hasNetworkErrorCode(input: unknown): boolean {
  const pending: unknown[] = [input];
  const visited = new Set<object>();

  while (pending.length > 0) {
    const candidate = pending.pop();
    if (typeof candidate !== 'object' || candidate === null || visited.has(candidate)) {
      continue;
    }
    visited.add(candidate);
    const record = candidate as { code?: unknown; cause?: unknown };
    if (typeof record.code === 'string' && NETWORK_ERROR_CODES.has(record.code)) {
      return true;
    }
    if (record.cause !== undefined) {
      pending.push(record.cause);
    }
  }
  return false;
}

/** Classifies `AgentDwnApi.sendDwnRpcRequest`'s aggregated endpoint failure wrapper. */
function isWrappedRpcNetworkError(error: Error): boolean {
  if (!error.message.startsWith(FAILED_RPC_PREFIX)) {
    return false;
  }
  if (error.cause instanceof AggregateError && error.cause.errors.length > 0) {
    return error.cause.errors.every((cause): boolean => isRemoteNetworkUnavailableError(cause));
  }

  let entries: unknown;
  try {
    entries = JSON.parse(error.message.slice(FAILED_RPC_PREFIX.length));
  } catch {
    return false;
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    return false;
  }
  return entries.every((entry): boolean => (
    typeof entry === 'object' &&
    entry !== null &&
    typeof (entry as { message?: unknown }).message === 'string' &&
    isNetworkUnavailableMessage((entry as { message: string }).message)
  ));
}

/**
 * Returns `true` only when an error thrown by a remote DWN query represents
 * network or offline unavailability (unreachable DWN endpoint, DNS/socket/fetch
 * failure, timeout, or DID resolution `NetworkUnavailable`).
 *
 * Returns `false` for DWN reply status errors (`401`/`403`/etc.), JSON-RPC
 * server errors, remote response verification failures, malformed responses,
 * and unexpected programming errors so those are never masked by offline fallback.
 */
export function isRemoteNetworkUnavailableError(error: unknown): boolean {
  if (error instanceof DwnResponseError) {
    return false;
  }
  if (error instanceof DwnRpcError) {
    return error.code === JsonRpcErrorCodes.TransportError;
  }
  if (isDidResolutionUnavailableError(error)) {
    return true;
  }
  if (error instanceof SocketUnavailableError) {
    return true;
  }
  if (error instanceof DOMException && error.name === 'TimeoutError') {
    return true;
  }
  if (hasNetworkErrorCode(error)) {
    return true;
  }
  if (!(error instanceof Error)) {
    return false;
  }
  if (error.message.startsWith(FAILED_RPC_PREFIX)) {
    return isWrappedRpcNetworkError(error);
  }
  return isNetworkUnavailableMessage(error.message);
}
