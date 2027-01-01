import { describe, expect, it } from 'bun:test';

import { DidResolutionErrorCause } from '@enbox/dids';
import { DwnRpcError, JsonRpcErrorCodes, RateLimitError, SocketUnavailableError } from '@enbox/dwn-clients';

import { DwnResponseError } from '../src/dwn-response-error.js';
import { isRemoteNetworkUnavailableError } from '../src/remote-network-error.js';

describe('isRemoteNetworkUnavailableError', () => {
  it('classifies DID NetworkUnavailable resolution failures as network unavailable', () => {
    const error = new Error('Unable to resolve DID', {
      cause: {
        status          : 'resolution-failed',
        didUri          : 'did:dht:owner',
        message         : 'Gateway unreachable',
        resolutionError : 'internalError',
        cause           : { errorCause: DidResolutionErrorCause.NetworkUnavailable },
      },
    });

    expect(isRemoteNetworkUnavailableError(error)).toBe(true);
  });

  it('classifies direct browser/runtime fetch, timeout, socket, and OS network errors as unavailable', () => {
    const cases: unknown[] = [
      new TypeError('Failed to fetch'),
      new TypeError('NetworkError when attempting to fetch resource.'),
      new TypeError('Load failed'),
      new TypeError('fetch failed'),
      new Error('Unable to connect. Is the computer able to access the url?'),
      new DOMException('The operation was aborted due to timeout', 'TimeoutError'),
      new DOMException('signal timed out', 'TimeoutError'),
      new SocketUnavailableError('JsonRpcSocket: connection refused — browser is explicitly offline'),
      new DwnRpcError(JsonRpcErrorCodes.TransportError, 'WebSocket connection closed unexpectedly'),
      Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' }),
      new Error('fetch failed', { cause: Object.assign(new Error('lookup failed'), { code: 'ENOTFOUND' }) }),
    ];

    for (const error of cases) {
      expect(isRemoteNetworkUnavailableError(error)).toBe(true);
    }
  });

  it('classifies wrapped AgentDwnApi RPC failures when every endpoint failed due to network unavailability', () => {
    const wrapped = (messages: string[]): Error => new Error(
      `Failed to send DWN RPC request: ${JSON.stringify(messages.map((message, index) => ({
        url: `https://dwn-${index}.example`,
        message,
      })))}`,
    );

    expect(isRemoteNetworkUnavailableError(wrapped(['Failed to fetch']))).toBe(true);
    expect(isRemoteNetworkUnavailableError(wrapped([
      'NetworkError when attempting to fetch resource.',
      'Load failed',
    ]))).toBe(true);
    expect(isRemoteNetworkUnavailableError(wrapped([
      'fetch failed',
      'The operation timed out.',
      'signal timed out',
      `(${JsonRpcErrorCodes.TransportError}) - WebSocket connection closed unexpectedly`,
    ]))).toBe(true);
    expect(isRemoteNetworkUnavailableError(wrapped([
      'JsonRpcSocket: connection refused — browser is explicitly offline',
      'connect ECONNREFUSED 127.0.0.1:3000',
    ]))).toBe(true);

    const withAggregateCause = new Error('Failed to send DWN RPC request: [{"url":"https://dwn.example","message":"Failed to fetch"}]', {
      cause: new AggregateError([new TypeError('Failed to fetch')], 'All DWN RPC endpoints failed.'),
    });
    expect(isRemoteNetworkUnavailableError(withAggregateCause)).toBe(true);
  });

  it('rejects DWN response errors, non-transport RPC errors, verification failures, and malformed responses', () => {
    const cases: unknown[] = [
      new DwnResponseError('ModulesQuery', { code: 401, detail: 'Unauthorized' }),
      new DwnResponseError('ModulesQuery', { code: 403, detail: 'Forbidden' }),
      new DwnResponseError('ModulesQuery', { code: 503, detail: 'Service Unavailable' }),
      new DwnRpcError(JsonRpcErrorCodes.Unauthorized, 'Unauthorized'),
      new DwnRpcError(JsonRpcErrorCodes.Forbidden, 'Forbidden'),
      new DwnRpcError(JsonRpcErrorCodes.BadRequest, 'Bad Request'),
      new DwnRpcError(JsonRpcErrorCodes.InvalidRequest, 'Invalid Request'),
      new DwnRpcError(JsonRpcErrorCodes.InternalError, 'Internal Error'),
      new RateLimitError(30),
      new DOMException('The operation was aborted.', 'AbortError'),
      new Error('Failed to send DWN RPC request: [{"url":"https://dwn.example","message":"The operation was aborted."}]'),
      new Error('Remote DWN response verification failed: invalid signature.'),
      new Error('Remote DWN response verification failed: Failed to fetch'),
      new Error('(-50401) - Failed to fetch'),
      new Error('(-50403) - ECONNREFUSED'),
      new Error('(403) - ECONNREFUSED'),
      new Error('(401) - operation timed out'),
      new Error('(0) - Failed to fetch'),
      new Error('() - Failed to fetch'),
      new Error('HTTP (502) - ECONNREFUSED'),
      new Error('Failed to send DWN RPC request: [{"url":"https://dwn.example","message":"(403) - ECONNREFUSED"}]'),
      new Error('Failed to send DWN RPC request: [{"url":"https://dwn.example","message":"(0) - Failed to fetch"}]'),
      new Error('Failed to send DWN RPC request: [{"url":"https://dwn.example","message":"HTTP (502) - ECONNREFUSED"}]'),
      new Error('failed to parse json rpc response. dwn url: https://dwn.example, status: 502'),
      new Error('Failed to send DWN RPC request: []'),
      new Error('Failed to send DWN RPC request: not-json'),
      new Error('Failed to send DWN RPC request: [{"url":"https://dwn.example","message":"Remote DWN response verification failed: invalid signature."}]'),
      new Error('Failed to send DWN RPC request: [{"url":"https://dwn-1.example","message":"Failed to fetch"},{"url":"https://dwn-2.example","message":"Remote DWN response verification failed: tampered"}]'),
      new Error('Failed to send DWN RPC request: [{"url":"https://dwn.example","message":"(-50401) - Unauthorized"}]'),
      new Error('Failed to send DWN RPC request: [{"url":"https://dwn.example","message":"failed to parse json rpc response. dwn url: https://dwn.example, status: 500"}]'),
      new Error('Failed to send DWN RPC request: [{"url":"https://dwn.example","message":"Rate limit exceeded"}]'),
      new Error('DID \'did:dht:owner\' does not advertise a #dwn service.'),
      new TypeError('Cannot read properties of undefined (reading \'modules\')'),
      'Failed to fetch',
      null,
      undefined,
    ];

    for (const error of cases) {
      expect(isRemoteNetworkUnavailableError(error)).toBe(false);
    }

    const mixedCause = new Error('Failed to send DWN RPC request: [{"url":"https://dwn.example","message":"Failed to fetch"}]', {
      cause: new AggregateError([
        new TypeError('Failed to fetch'),
        new Error('Remote DWN response verification failed: tampered.'),
      ]),
    });
    expect(isRemoteNetworkUnavailableError(mixedCause)).toBe(false);
  });
});
