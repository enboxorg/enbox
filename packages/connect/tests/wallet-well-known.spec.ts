import { afterEach, describe, expect, it, spyOn } from 'bun:test';

import { fetchWalletWellKnown, WALLET_WELL_KNOWN_PATH } from '../src/wallet-well-known.js';

const ORIGIN = 'https://wallet.example.com';

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status  : 200,
    headers : { 'content-type': 'application/json' },
    ...init,
  });
}

describe('wallet well-known discovery', () => {
  let fetchSpy: ReturnType<typeof spyOn> | undefined;

  afterEach(() => {
    fetchSpy?.mockRestore();
    fetchSpy = undefined;
  });

  it('resolves the parsed document for valid https and http connectServerUrl values', async () => {
    fetchSpy = spyOn(globalThis, 'fetch').mockResolvedValue(
      jsonResponse({ connectServerUrl: 'https://relay.example.com/connect' }),
    );

    const httpsDoc = await fetchWalletWellKnown(`${ORIGIN}/connect/app`);
    expect(httpsDoc).toEqual({ connectServerUrl: 'https://relay.example.com/connect' });
    expect(String(fetchSpy.mock.calls[0][0])).toBe(`${ORIGIN}${WALLET_WELL_KNOWN_PATH}`);

    fetchSpy.mockResolvedValue(
      jsonResponse({ connectServerUrl: '  http://localhost:3000/connect  ' }),
    );
    const httpDoc = await fetchWalletWellKnown(ORIGIN);
    expect(httpDoc).toEqual({ connectServerUrl: 'http://localhost:3000/connect' });
  });

  it('rejects non-http(s) and malformed connectServerUrl values and invokes onInvalidConnectServerUrl', async () => {
    const invalidUrls = [
      'ftp://relay.example.com/connect',
      'javascript:alert(1)',
      'http://',
      'relay.example.com/connect',
      '   ',
    ];

    for (const badUrl of invalidUrls) {
      const seenInvalid: string[] = [];
      const doc = await fetchWalletWellKnown(ORIGIN, {
        fetchFn                   : async (): Promise<Response> => jsonResponse({ connectServerUrl: badUrl }),
        onInvalidConnectServerUrl : (url): void => { seenInvalid.push(url); },
      });

      expect(doc).toBeUndefined();
      expect(seenInvalid).toEqual([`${ORIGIN}${WALLET_WELL_KNOWN_PATH}`]);
    }
  });

  it('resolves undefined without fetching when origin is not an http(s) URL', async () => {
    fetchSpy = spyOn(globalThis, 'fetch');

    expect(await fetchWalletWellKnown('ftp://wallet.example.com')).toBeUndefined();
    expect(await fetchWalletWellKnown('javascript:alert(1)')).toBeUndefined();
    expect(await fetchWalletWellKnown('not-a-url')).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('resolves undefined for malformed JSON documents without invoking onInvalidConnectServerUrl', async () => {
    const invalidPayloads: unknown[] = [null, [], 'string', { nope: true }, { connectServerUrl: 42 }];

    for (const payload of invalidPayloads) {
      let called = false;
      const doc = await fetchWalletWellKnown(ORIGIN, {
        fetchFn                   : async (): Promise<Response> => jsonResponse(payload),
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
