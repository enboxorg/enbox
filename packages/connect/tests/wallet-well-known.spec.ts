import { describe, expect, it, spyOn } from 'bun:test';

import { fetchWalletWellKnown, WALLET_WELL_KNOWN_PATH } from '../src/wallet-well-known.js';

const ORIGIN = 'https://wallet.example.com';

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status  : 200,
    headers : { 'content-type': 'application/json' },
    ...init,
  });
}

const jsonFetch = (body: unknown) => async (): Promise<Response> => jsonResponse(body);

describe('wallet well-known discovery', () => {
  it('uses globalThis.fetch by default', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ connectServerUrl: 'https://relay.example.com/connect' }),
    );
    try {
      expect(await fetchWalletWellKnown(ORIGIN)).toEqual({ connectServerUrl: 'https://relay.example.com/connect' });
      expect(String(fetchSpy.mock.calls[0][0])).toBe(`${ORIGIN}${WALLET_WELL_KNOWN_PATH}`);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('resolves and canonicalizes valid https and http connectServerUrl values via fetchFn', async () => {
    const cases: ReadonlyArray<[origin: string, connectServerUrl: string, expected: string]> = [
      ['HTTPS://WALLET.EXAMPLE.COM:443/connect/app', 'HTTPS://RELAY.EXAMPLE.COM:443/connect', 'https://relay.example.com/connect'],
      [ORIGIN, '  http://localhost:3000/connect  ', 'http://localhost:3000/connect'],
      [ORIGIN, 'https://relay.example.com', 'https://relay.example.com/'],
    ];

    for (const [origin, connectServerUrl, expected] of cases) {
      let requestedUrl = '';
      const doc = await fetchWalletWellKnown(origin, {
        fetchFn: async (input): Promise<Response> => {
          requestedUrl = String(input);
          return jsonResponse({ connectServerUrl });
        },
      });
      expect(requestedUrl).toBe(`${ORIGIN}${WALLET_WELL_KNOWN_PATH}`);
      expect(doc).toEqual({ connectServerUrl: expected });
    }
  });

  it('rejects non-http(s), malformed, and control-character connectServerUrl values and invokes onInvalidConnectServerUrl', async () => {
    const invalidUrls = [
      'ftp://relay.example.com/connect',
      'javascript:alert(1)',
      'http://',
      'relay.example.com/connect',
      '   ',
      'https://relay.example.com/co\nnnect',
      'https://relay.example.com/co\rnnect',
      'https://relay.example.com/co\tnnect',
      'https://relay.example.com/connect\x1b[31m',
    ];

    for (const badUrl of invalidUrls) {
      const seenInvalid: string[] = [];
      const doc = await fetchWalletWellKnown(ORIGIN, {
        fetchFn                   : jsonFetch({ connectServerUrl: badUrl }),
        onInvalidConnectServerUrl : (url): void => { seenInvalid.push(url); },
      });

      expect(doc).toBeUndefined();
      expect(seenInvalid).toEqual([`${ORIGIN}${WALLET_WELL_KNOWN_PATH}`]);
    }
  });

  it('resolves undefined without fetching when origin is invalid or contains control characters', async () => {
    const failFetch = async (): Promise<Response> => { throw new Error('unexpected fetch'); };
    for (const badOrigin of [
      'ftp://wallet.example.com',
      'javascript:alert(1)',
      'not-a-url',
      'https://wallet.example.com/co\nnnect',
    ]) {
      expect(await fetchWalletWellKnown(badOrigin, { fetchFn: failFetch })).toBeUndefined();
    }
  });

  it('rejects invalid timeoutMs values instead of silently returning undefined', async () => {
    const failFetch = async (): Promise<Response> => { throw new Error('unexpected fetch'); };
    for (const timeoutMs of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(fetchWalletWellKnown(ORIGIN, { timeoutMs, fetchFn: failFetch })).rejects.toThrow(TypeError);
    }
  });

  it('resolves undefined for malformed or non-JSON responses without invoking onInvalidConnectServerUrl', async () => {
    const invalidResponses: Response[] = [
      new Response('not valid json', { status: 200, headers: { 'content-type': 'application/json' } }),
      jsonResponse(null),
      jsonResponse([]),
      jsonResponse('string'),
      jsonResponse({ nope: true }),
      jsonResponse({ connectServerUrl: 42 }),
    ];

    for (const response of invalidResponses) {
      let called = false;
      const doc = await fetchWalletWellKnown(ORIGIN, {
        fetchFn                   : async (): Promise<Response> => response,
        onInvalidConnectServerUrl : (): void => { called = true; },
      });

      expect(doc).toBeUndefined();
      expect(called).toBe(false);
    }
  });

  it('resolves undefined for non-2xx responses and network errors', async () => {
    expect(await fetchWalletWellKnown(ORIGIN, {
      fetchFn: async (): Promise<Response> => new Response('not found', { status: 404 }),
    })).toBeUndefined();

    expect(await fetchWalletWellKnown(ORIGIN, {
      fetchFn: async (): Promise<Response> => { throw new TypeError('network error'); },
    })).toBeUndefined();
  });
});
